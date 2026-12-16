const { createHash, randomBytes } = require("node:crypto");
const { LINE_ID } = require("./validation");
const { transaction } = require("./store");

const randomToken = () => randomBytes(32).toString("base64url");
const digest = (value, encoding = "hex") => createHash("sha256").update(value).digest(encoding);
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const authorizeUrl = "https://access.line.me/oauth2/v2.1/authorize";
const tokenUrl = "https://api.line.me/oauth2/v2.1/token";
const verifyUrl = "https://api.line.me/oauth2/v2.1/verify";

function managerLineLogin({ config, pool, managerPath, secure, applicationId, issueSession, writeAudit, logAdminEvent, fetcher }) {
  const enabled = Boolean(config.managerLineChannelId);
  const users = config.managerLineUsers ?? [];
  const canLink = user => enabled && users.includes(user) && Object.hasOwn(config.managerAccounts, user);
  const browserCookie = secure ? "__Secure-jobs005-line-flow" : "jobs005-line-flow-local";
  const cookieOptions = { httpOnly: true, secure: Boolean(secure), sameSite: "lax", path: managerPath };
  const callback = `${config.managerOrigin}${managerPath}/line/callback`;

  const options = (_req, res) => res.json({ enabled });

  async function status(req, res) {
    if (!canLink(req.jobs005Operator)) return res.json({ canLink: false, linked: false });
    const { rowCount } = await pool.query("SELECT 1 FROM jobs005.manager_line_bindings WHERE operator=$1", [req.jobs005Operator]);
    return res.json({ canLink: true, linked: rowCount > 0 });
  }

  async function start(req, res, link) {
    if (!enabled) return res.sendStatus(404);
    if (link && !canLink(req.jobs005Operator)) return res.sendStatus(403);
    const id = req.body?.applicationId;
    const openHiring = req.body?.openHiring ?? false;
    if (typeof openHiring !== "boolean" || (id != null && (!applicationId(id) || openHiring))) {
      return res.sendStatus(400);
    }

    const state = randomToken();
    const browser = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    await transaction(pool, async db => {
      await db.query("DELETE FROM jobs005.manager_line_flows WHERE expires_at <= now()");
      await db.query(
        `INSERT INTO jobs005.manager_line_flows
           (state_digest,browser_digest,nonce,verifier,operator,session_digest,application_id,open_hiring,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now() + interval '5 minutes')`,
        [digest(state), digest(browser), nonce, verifier, link ? req.jobs005Operator : null,
          link ? req.jobs005Session : null, id ?? null, openHiring]);
    });
    res.cookie(browserCookie, browser, { ...cookieOptions, maxAge: 5 * 60000 });
    const destination = new URL(authorizeUrl);
    destination.search = new URLSearchParams({
      response_type: "code", client_id: config.managerLineChannelId,
      redirect_uri: callback, state, scope: "openid", nonce,
      code_challenge: digest(verifier, "base64url"), code_challenge_method: "S256",
      // During linking, confirm the LINE account even if the browser has an existing LINE session.
      ...(link ? { prompt: "consent" } : {}),
    }).toString();
    return res.json({ url: destination.href });
  }

  async function provider(url, fields) {
    const response = await fetcher(url, {
      method: "POST", body: new URLSearchParams(fields),
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("line_oauth_rejected");
    return response.json();
  }

  async function lineSubject(code, flow) {
    const clientId = config.managerLineChannelId;
    const tokens = await provider(tokenUrl, {
      grant_type: "authorization_code", code, redirect_uri: callback, client_id: clientId,
      client_secret: config.managerLineChannelSecret, code_verifier: flow.verifier,
    });
    if (typeof tokens.id_token !== "string" || !tokens.id_token) throw new Error("line_id_token_missing");
    const identity = await provider(verifyUrl, { id_token: tokens.id_token, client_id: clientId, nonce: flow.nonce });
    if (identity.iss !== "https://access.line.me" || identity.aud !== clientId || identity.nonce !== flow.nonce ||
        !Number.isFinite(identity.exp) || identity.exp <= Date.now() / 1000 ||
        typeof identity.sub !== "string" || !LINE_ID.test(identity.sub) || !identity.sub.startsWith("U")) {
      throw new Error("line_identity_rejected");
    }
    return digest(`${clientId}:${identity.sub}`);
  }

  async function finish(req, res) {
    if (!enabled) return res.sendStatus(404);
    const back = (result, flow) => {
      const hash = flow?.open_hiring ? "#/hiring" : flow?.application_id ? `#/application/${flow.application_id}` : "";
      return res.redirect(303, `${managerPath}/${result ? `?line=${result}` : ""}${hash}`);
    };
    const prefix = `${browserCookie}=`;
    const browser = (req.get("Cookie") || "").split(";").map(item => item.trim())
      .find(item => item.startsWith(prefix))?.slice(prefix.length);
    const { state, code } = req.query;
    if (typeof state !== "string" || !tokenPattern.test(state) || !tokenPattern.test(browser || "")) {
      return back("failed");
    }
    res.clearCookie(browserCookie, cookieOptions);
    const { rows: [flow] } = await pool.query(
      `DELETE FROM jobs005.manager_line_flows WHERE state_digest=$1 AND browser_digest=$2 AND expires_at > now()
       RETURNING nonce,verifier,operator,session_digest,application_id,open_hiring`, [digest(state), digest(browser)]);
    if (!flow || typeof code !== "string" || !code || code.length > 1024) return back("failed", flow);

    let subject;
    try {
      subject = await lineSubject(code, flow);
    } catch {
      return back("failed", flow);
    }
    if (flow.operator) {
      if (!canLink(flow.operator)) return back("failed", flow);
      const linked = await transaction(pool, async db => {
        const account = config.managerAccounts[flow.operator];
        const { rowCount } = await db.query(
          `INSERT INTO jobs005.manager_line_bindings (operator, subject_digest)
           SELECT operator, $4 FROM jobs005.manager_sessions
           WHERE token_digest=$1 AND operator=$2 AND credential_version=$3 AND expires_at > now()
           ON CONFLICT DO NOTHING`,
          [flow.session_digest, flow.operator, digest(account.passwordHash), subject]);
        if (!rowCount) return false;
        await writeAudit(db, flow.operator, "manager_line_link", "manager");
        return true;
      });
      if (!linked) return back("link_unavailable", flow);
      req.jobs005Operator = flow.operator;
      logAdminEvent(req, "manager_line_link", 200);
      return back("linked", flow);
    }

    const { rows: [binding] } = await pool.query("SELECT operator FROM jobs005.manager_line_bindings WHERE subject_digest=$1", [subject]);
    if (!binding || !canLink(binding.operator)) {
      logAdminEvent(req, "manager_line_login_denied", 401);
      return back("unlinked", flow);
    }
    await issueSession(req, res, binding.operator, config.managerAccounts[binding.operator], "manager_line_login");
    return back(null, flow);
  }

  return { options, status, start, finish };
}

module.exports = { managerLineLogin };
