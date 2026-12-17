const express = require("express");
const path = require("node:path");
const { createHash, randomBytes, scrypt, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");
const { UUID, POSITIONS, MANAGED_POSITIONS } = require("./validation");
const { hiringSettings, transaction } = require("./store");
const { applicationSheet, positionName } = require("./manager-forms");
const { managerLineLogin } = require("./manager-line-login");

const passwordHash = promisify(scrypt);
const scryptOptions = { N: 16384, r: 8, p: 5, maxmem: 32 * 1024 * 1024 };
const cookiePath = "/api/reactnjob/005/manager";
const sessionHours = 8;
const userPattern = /^[a-z0-9][a-z0-9_.@-]{1,95}$/;
const tokenPattern = /^[a-zA-Z0-9_-]{43}$/;
const assets = path.join(__dirname, "manager-ui");
const pdfPackage = path.dirname(require.resolve("jobs005-pdfjs/package.json"));
const pdfBuild = path.join(pdfPackage, "legacy", "build");
const json = express.json({ limit: "2kb" });
const digest = (value) => createHash("sha256").update(value).digest("hex");
const inactiveAccount = "0".repeat(32) + ":" + "0".repeat(128);
const applicationId = (id) => typeof id === "string" && id.startsWith("005-") && UUID.test(id.slice(4));
const pageSize = 24;

async function credentialMatches(password, stored) {
  const [salt, hash] = stored.split(":");
  const derived = await passwordHash(password, Buffer.from(salt, "hex"), 64, scryptOptions);
  return timingSafeEqual(derived, Buffer.from(hash, "hex"));
}

async function takeLoginSlot(pool, user) {
  const { rows } = await pool.query(
    `INSERT INTO jobs005.manager_login_limits (bucket, window_end, attempts)
     VALUES ('all', now() + interval '10 minutes', 1), ($1, now() + interval '10 minutes', 1)
     ON CONFLICT (bucket) DO UPDATE
     SET attempts=CASE WHEN jobs005.manager_login_limits.window_end <= now() THEN 1
         ELSE least(jobs005.manager_login_limits.attempts + 1, 61) END,
         window_end=CASE WHEN jobs005.manager_login_limits.window_end <= now() THEN excluded.window_end
         ELSE jobs005.manager_login_limits.window_end END
     RETURNING bucket, attempts`, [user ? `account:${user}` : "unknown"]);
  return rows.every((row) => row.attempts <= (row.bucket === "all" ? 60 : 8));
}

function createManagerRouter({ config, pool, logAdminEvent, lineLoginFetch = fetch }) {
  const router = express.Router();
  const secure = config.renderWebService || config.managerOrigin?.startsWith("https:");
  const cookieName = secure ? "__Secure-jobs005-manager" : "jobs005-manager-local";
  const cookieOptions = { httpOnly: true, secure: Boolean(secure), sameSite: "strict", path: cookiePath };
  const accounts = config.managerAccounts || {};

  function getToken(req) {
    const prefix = `${cookieName}=`;
    const cookie = (req.get("Cookie") || "").split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
    const token = cookie?.slice(prefix.length);
    return tokenPattern.test(token || "") ? token : null;
  }

  function accountResult(user, account) {
    return { user, name: account.name, canViewCv: account.canViewCv,
      canManageHiring: account.canManageHiring === true, mode: config.mode };
  }

  function writeAudit(db, user, action, reference) {
    return db.query("INSERT INTO jobs005.admin_audit (operator, action, reference) VALUES ($1,$2,$3)",
      [user, action, reference]);
  }

  async function audit(req, action, reference) {
    await writeAudit(pool, req.jobs005Operator, action, reference);
    logAdminEvent(req, action, 200, reference);
  }

  async function issueSession(req, res, user, account, action) {
    const token = randomBytes(32).toString("base64url");
    const previous = getToken(req);
    await transaction(pool, async (db) => {
      await db.query("DELETE FROM jobs005.manager_sessions WHERE expires_at <= now() OR token_digest=$1",
        [previous ? digest(previous) : null]);
      await db.query(
        `INSERT INTO jobs005.manager_sessions (token_digest,operator,credential_version,expires_at)
         VALUES ($1,$2,$3,now() + make_interval(hours => $4::integer))`,
        [digest(token), user, digest(account.passwordHash), sessionHours]);
      await writeAudit(db, user, action, "manager");
    });
    req.jobs005Operator = user;
    logAdminEvent(req, action, 200);
    res.cookie(cookieName, token, { ...cookieOptions, maxAge: sessionHours * 3600000 });
  }

  const line = managerLineLogin({ config, pool, managerPath: cookiePath, secure, applicationId,
    issueSession, writeAudit, logAdminEvent, fetcher: lineLoginFetch });

  async function requireManager(req, res, next) {
    const token = getToken(req);
    if (token) {
      const { rows: [session] } = await pool.query(
        `SELECT operator, credential_version FROM jobs005.manager_sessions
         WHERE token_digest=$1 AND expires_at > now()`, [digest(token)]);
      const account = session && Object.hasOwn(accounts, session.operator) ? accounts[session.operator] : null;
      if (account && session.credential_version === digest(account.passwordHash)) {
        req.jobs005Operator = session.operator;
        req.jobs005Manager = account;
        req.jobs005Session = digest(token);
        return next();
      }
      res.clearCookie(cookieName, cookieOptions);
    }
    logAdminEvent(req, "manager_authorization_denied", 401);
    return res.status(401).json({ error: "sign_in_required" });
  }

  function sameOriginPost(req, res, next) {
    if (req.get("Origin") !== config.managerOrigin || !req.is("application/json")) {
      return res.status(403).json({ error: "origin_rejected" });
    }
    return next();
  }

  router.use((_req, res, next) => {
    res.set({
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self' blob:; worker-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    next();
  });
  router.get("/", (req, res) => {
    if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(308, cookiePath + "/");
    return res.sendFile("index.html", { root: assets });
  });
  router.get("/line/callback", line.finish);
  router.get(["/styles.css", "/dashboard.js"], (req, res) => res.sendFile(path.basename(req.path), { root: assets }));
  router.get(["/pdf/pdf.mjs", "/pdf/pdf.worker.mjs"], (req, res) => res.sendFile(path.basename(req.path), { root: pdfBuild }));
  router.use("/pdf/cmaps", express.static(path.join(pdfPackage, "cmaps"), { index: false, redirect: false }));
  router.use("/pdf/fonts", express.static(path.join(pdfPackage, "standard_fonts"), { index: false, redirect: false }));

  router.use("/api", (req, res, next) => {
    if (!Object.keys(accounts).length) return res.status(503).json({ error: "manager_access_pending" });
    if (["cross-site", "same-site"].includes(req.get("Sec-Fetch-Site"))) {
      return res.status(403).json({ error: "origin_rejected" });
    }
    return next();
  });

  router.get("/api/line/options", line.options);
  router.post("/api/line/start", sameOriginPost, json, async (req, res) => {
    if (!config.managerLineChannelId) return res.sendStatus(404);
    if (!await takeLoginSlot(pool, null)) return res.status(429).set("Retry-After", "600").json({ error: "try_later" });
    return line.start(req, res, false);
  });

  router.post("/api/login", sameOriginPost, json, async (req, res) => {
    const user = typeof req.body?.user === "string" ? req.body.user.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (!userPattern.test(user) || typeof password !== "string" || !password || password.length > 128) {
      logAdminEvent(req, "manager_login_denied", 401);
      return res.status(401).json({ error: "invalid_credentials" });
    }
    const account = Object.hasOwn(accounts, user) ? accounts[user] : null;
    if (!await takeLoginSlot(pool, account ? user : null)) {
      logAdminEvent(req, "manager_login_throttled", 429);
      return res.status(429).set("Retry-After", "600").json({ error: "try_later" });
    }
    const matches = await credentialMatches(password, account?.passwordHash || inactiveAccount);
    if (!account || !matches) {
      logAdminEvent(req, "manager_login_denied", 401);
      return res.status(401).json({ error: "invalid_credentials" });
    }

    await issueSession(req, res, user, account, "manager_login");
    return res.json(accountResult(user, account));
  });

  router.use("/api", requireManager);
  router.get("/api/session", (req, res) => res.json(accountResult(req.jobs005Operator, req.jobs005Manager)));
  router.get("/api/line/status", line.status);
  router.post("/api/line/link", sameOriginPost, json, async (req, res) => {
    if (!config.managerLineChannelId) return res.sendStatus(404);
    return line.start(req, res, true);
  });
  router.post("/api/logout", sameOriginPost, async (req, res) => {
    await transaction(pool, async (db) => {
      await db.query("DELETE FROM jobs005.manager_sessions WHERE token_digest=$1", [req.jobs005Session]);
      await writeAudit(db, req.jobs005Operator, "manager_logout", "manager");
    });
    logAdminEvent(req, "manager_logout", 204);
    return res.clearCookie(cookieName, cookieOptions).sendStatus(204);
  });

  function requireHiringManager(req, res, next) {
    if (req.jobs005Manager.canManageHiring === true) return next();
    logAdminEvent(req, "manager_hiring_denied", 403, "005");
    return res.sendStatus(403);
  }

  function hiringResult({ positions, revision }) {
    return { revision, acceptanceEnabled: config.accepting,
      positions: MANAGED_POSITIONS.map(id => ({ id, name: POSITIONS[id], selected: positions.includes(id) })) };
  }

  router.get("/api/hiring-settings", requireHiringManager, async (_req, res) => {
    res.json(hiringResult(await hiringSettings(pool, config)));
  });

  router.put("/api/hiring-settings", requireHiringManager, sameOriginPost, json, async (req, res) => {
    const { positions, revision } = req.body || {};
    if (!Number.isInteger(revision) || revision < 0 || revision >= 2147483647 || !Array.isArray(positions) ||
        positions.length > MANAGED_POSITIONS.length || new Set(positions).size !== positions.length ||
        !positions.every(id => MANAGED_POSITIONS.includes(id))) {
      return res.status(400).json({ error: "invalid_hiring_settings" });
    }
    const selected = MANAGED_POSITIONS.filter(id => positions.includes(id));
    const saved = await transaction(pool, async db => {
      const { rows: [row] } = await db.query(
        `UPDATE jobs005.hiring_settings SET positions=$1, revision=revision+1
         WHERE singleton AND revision=$2 RETURNING positions, revision`, [selected, revision]);
      if (!row) return null;
      await db.query(`INSERT INTO jobs005.admin_audit (operator, action, reference, evidence)
        VALUES ($1,'manager_update_hiring','005',$2)`, [req.jobs005Operator, JSON.stringify(row)]);
      return row;
    });
    if (!saved) return res.status(409).json({ error: "hiring_settings_changed" });
    logAdminEvent(req, "manager_update_hiring", 200, "005");
    return res.json(hiringResult(saved));
  });

  router.get("/api/applications", async (req, res) => {
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const before = req.query.before;
    if (search.length > 80 || (before !== undefined && !applicationId(before))) return res.sendStatus(400);
    const { rows } = await pool.query(
      `SELECT a.id, a.source, a.position, a.form->>'fullName' AS name,
              a.received_at AS "receivedAt", a.cv_name IS NOT NULL AS "hasCv"
       FROM jobs005.applications a
       WHERE a.branch='005'
         AND ($1='' OR strpos(lower(coalesce(a.form->>'fullName','')), lower($1)) > 0 OR strpos(a.id, lower($1)) > 0)
         AND ($2::text IS NULL OR (a.received_at, a.id) <
           (SELECT received_at,id FROM jobs005.applications WHERE id=$2 AND branch='005'))
       ORDER BY a.received_at DESC, a.id DESC LIMIT $3`, [search, before || null, pageSize + 1]);
    const records = rows.slice(0, pageSize).map((row) => ({ ...row, position: positionName(row.position) }));
    logAdminEvent(req, "manager_list_applications", 200);
    return res.json({ records, next: rows.length > pageSize ? records.at(-1).id : null });
  });

  router.get("/api/applications/:id", async (req, res) => {
    if (!applicationId(req.params.id)) return res.sendStatus(404);
    const { rows: [application] } = await pool.query(
      `SELECT id, branch, source, position, form, received_at, cv_name IS NOT NULL AS has_cv,
              photo IS NOT NULL AS has_photo
       FROM jobs005.applications WHERE id=$1 AND branch='005'`, [req.params.id]);
    if (!application) return res.sendStatus(404);
    await audit(req, "manager_read_application", application.id);
    return res.json(applicationSheet(application, req.jobs005Manager.canViewCv));
  });

  router.get("/api/applications/:id/photo", async (req, res) => {
    const { id } = req.params;
    if (!applicationId(id)) return res.sendStatus(404);
    if (!req.jobs005Manager.canViewCv) {
      logAdminEvent(req, "manager_photo_denied", 403, id);
      return res.sendStatus(403);
    }
    const { rows: [application] } = await pool.query(
      "SELECT photo FROM jobs005.applications WHERE id=$1 AND branch='005'", [id]);
    if (!application?.photo) return res.sendStatus(404);
    await audit(req, "manager_open_photo", id);
    return res.type("image/jpeg").send(application.photo);
  });

  router.get("/api/applications/:id/cv/:action", async (req, res) => {
    const { id, action } = req.params;
    if (!applicationId(id) || !["open", "download"].includes(action)) return res.sendStatus(404);
    if (!req.jobs005Manager.canViewCv) {
      logAdminEvent(req, "manager_cv_denied", 403, id);
      return res.sendStatus(403);
    }
    const { rows: [application] } = await pool.query(
      "SELECT cv FROM jobs005.applications WHERE id=$1 AND branch='005' AND cv_name IS NOT NULL", [id]);
    if (!application?.cv) return res.sendStatus(404);
    await audit(req, action === "download" ? "manager_download_cv" : "manager_open_cv", id);
    return res.set("Content-Security-Policy", "sandbox; default-src 'none'; frame-ancestors 'none'")
      .attachment(`CV-${id}.pdf`).send(application.cv);
  });
  router.use((_req, res) => res.sendStatus(404));
  return router;
}

module.exports = { createManagerRouter, scryptOptions };
