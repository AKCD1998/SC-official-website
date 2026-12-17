const express = require("express");
const multer = require("jobs005-multer");
const cors = require("cors");
const { createHash, createHmac, randomUUID, timingSafeEqual } = require("node:crypto");
const { isIP } = require("node:net");
const { readConfig } = require("./config");
const { BRANCH, PDF_LIMIT, UUID, LINE_ID, InputError, validateFile, parseForm, parseQuick } = require("./validation");
const { validatePhoto } = require("./photo");
const { createPool, hiringSettings, save, recordLineEvents, transaction } = require("./store");
const { makeChannels } = require("./channels");
const { createWorker } = require("./worker");
const { createManagerRouter } = require("./manager");

const json = express.json({ limit: "8kb" });
const raw = express.raw({ limit: "256kb", type: () => true, inflate: false });
const upload = multer({ storage: multer.memoryStorage(), limits: {
  fileSize: PDF_LIMIT + 1, files: 2, fields: 1, fieldSize: 16384, parts: 4,
} });
const sha256 = (value) => createHash("sha256").update(value).digest();
const validApplicationId = (id) => id.startsWith("005-") && UUID.test(id.slice(4));

function lineEvent(event) {
  const type = event?.type;
  const kind = event?.source?.type;
  if (!((kind === "user" && ["follow", "unfollow"].includes(type)) ||
      (kind === "group" && ["join", "leave"].includes(type)))) return null;
  const id = event.source[`${kind}Id`];
  const date = new Date(event.timestamp);
  if (typeof event.webhookEventId !== "string" || !event.webhookEventId ||
      event.webhookEventId.length > 100 || typeof id !== "string" || !LINE_ID.test(id) ||
      !id.startsWith(kind === "user" ? "U" : "C") || Number.isNaN(date.getTime())) {
    throw new InputError("Invalid LINE event");
  }
  return { id, kind, active: type === "follow" || type === "join", date, eventId: event.webhookEventId };
}

function createJobs005({ config, pool = createPool(config), channels = makeChannels(config), lineLoginFetch }) {
  const router = express.Router();
  const worker = createWorker(pool, channels, config.deliveryChannels);
  pool.on("error", () => console.error("[jobs005] database connection failed"));

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });
  router.get("/health", (_req, res) => res.json({ ok: true, branch: BRANCH, mode: config.mode }));
  router.use("/manager", createManagerRouter({ config, pool, logAdminEvent, lineLoginFetch }));
  router.post("/line/webhook", raw, async (req, res) => {
    if (!config.lineSecret) return res.status(503).json({ ok: false });
    const signature = req.get("x-line-signature") || "";
    const expected = createHmac("sha256", config.lineSecret)
      .update(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)).digest("base64");
    if (!timingSafeEqual(sha256(signature), sha256(expected))) {
      return res.status(401).json({ ok: false, error: "Invalid signature" });
    }
    let body;
    try {
      body = JSON.parse(req.body.toString("utf8"));
    } catch {
      throw new InputError("Invalid webhook JSON");
    }
    if (!Array.isArray(body?.events) || body.events.length > 100) throw new InputError("Invalid events");
    const events = body.events.map(lineEvent).filter(Boolean);
    if (events.length) await recordLineEvents(pool, events);
    res.json({ ok: true });
  });

  router.use((req, res, next) => {
    const origin = req.get("Origin");
    if (origin && !config.origins.includes(origin)) return res.status(403).json({ ok: false });
    next();
  });
  router.use(cors({ origin: config.origins, methods: ["GET", "POST"], maxAge: 600 }));
  const hasStagingAccess = (req) => config.mode !== "staging" ||
    (config.stagingAccessKey && timingSafeEqual(sha256(req.get("X-Jobs005-Staging-Key") || ""),
      sha256(config.stagingAccessKey)));
  router.get("/config", async (req, res) => {
    const hiring = hasStagingAccess(req) && config.accepting ? await hiringSettings(pool, config) : null;
    res.json({
      branch: BRANCH, mode: config.mode, accepting: Boolean(hiring?.positions.length),
      positions: hiring?.positions ?? [], quickCv: hiring?.quickCv ?? false,
    });
  });

  let uploadsInFlight = 0;
  function prepareUpload(req, res, next) {
    if (config.mode === "staging" && config.accepting && !hasStagingAccess(req)) {
      return res.status(403).json({ ok: false });
    }
    if (!UUID.test(req.get("Idempotency-Key") || "")) throw new InputError("Missing or invalid submission key");
    if (!req.is("multipart/form-data")) throw new InputError("Expected multipart/form-data", 415);
    if (uploadsInFlight >= 6) return res.status(429).set("Retry-After", "10").json({ ok: false });
    uploadsInFlight += 1;
    res.once("close", () => { uploadsInFlight -= 1; });
    next();
  }

  async function submit(req, res, application, file, photo) {
    const receiptKey = req.get("Idempotency-Key").toLowerCase();
    const receipt = await save(pool, config, receiptKey, application, file, photo);
    res.status(receipt.duplicate ? 200 : 201).json({ ok: true, ...receipt });
  }

  router.post("/submit-application", prepareUpload, upload.fields([
    { name: "resume", maxCount: 1 }, { name: "photo", maxCount: 1 },
  ]), async (req, res) => {
    const application = parseForm(req.body);
    const file = validateFile(req.files.resume?.[0], false);
    const photo = await validatePhoto(req.files.photo?.[0]);
    await submit(req, res, application, file, photo);
  });
  router.post("/apply/cv", prepareUpload, upload.single("cv"), async (req, res) => {
    await submit(req, res, parseQuick(req.body), validateFile(req.file, true));
  });

  function logAdminEvent(req, action, status, reference = null) {
    const peer = req.socket.remoteAddress;
    const edge = config.renderWebService && /^[0-9a-f]+-[a-z0-9]+$/i.test(req.get("CF-Ray") || "")
      ? req.get("CF-Connecting-IP")
      : null;
    const renderRequest = config.renderWebService ? req.get("Rndr-Id") : null;
    const event = {
      audit: "jobs005_admin",
      time: new Date().toISOString(),
      requestId: randomUUID(),
      operator: req.jobs005Operator || null,
      action,
      status,
      reference,
      peerIp: peer && isIP(peer) ? peer : null,
      edgeReportedIp: edge && isIP(edge) ? edge : null,
      renderRequestId: renderRequest && /^[a-z0-9_-]{8,80}$/i.test(renderRequest) ? renderRequest : null,
    };
    if (status >= 400) console.warn(JSON.stringify(event));
    else console.info(JSON.stringify(event));
  }

  router.use("/admin", (req, res, next) => {
    const match = /^Bearer ([A-Za-z0-9_-]+)\.([^\s]+)$/.exec(req.get("Authorization") || "");
    if (!match || !Object.hasOwn(config.operators, match[1]) ||
        !timingSafeEqual(sha256(config.operators[match[1]]), sha256(match[2]))) {
      logAdminEvent(req, "authorization_denied", 401);
      return res.status(401).json({ ok: false });
    }
    req.jobs005Operator = match[1];
    next();
  });

  router.get("/admin/line-targets", async (req, res) => {
    const { rows } = await pool.query("SELECT id, kind, active, event_at FROM jobs005.line_contacts ORDER BY event_at DESC LIMIT 100");
    logAdminEvent(req, "list_line_targets", 200);
    res.json(rows.map((row) => ({ ...row, approved: config.lineTargets.includes(row.id) })));
  });
  router.get("/admin/deliveries", async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, application_id, channel, status, attempts, next_at, reason
       FROM jobs005.deliveries WHERE status <> 'sent' ORDER BY next_at LIMIT 100`);
    logAdminEvent(req, "list_open_deliveries", 200);
    res.json(rows);
  });
  router.get("/admin/applications/:id", async (req, res) => {
    const id = req.params.id;
    if (!validApplicationId(id)) return res.sendStatus(404);
    const { rows: [app] } = await pool.query(
      "SELECT id, branch, source, position, form, cv_name, received_at FROM jobs005.applications WHERE id=$1", [id]);
    if (!app) return res.sendStatus(404);
    const { rows: deliveries } = await pool.query(
      `SELECT id, channel, status, attempts, provider_ref, reason
       FROM jobs005.deliveries WHERE application_id=$1 ORDER BY channel, id`, [id]);
    await pool.query("INSERT INTO jobs005.admin_audit (operator, action, reference) VALUES ($1,'read',$2)",
      [req.jobs005Operator, id]);
    logAdminEvent(req, "read_application", 200, id);
    res.json({ ...app, deliveries });
  });
  router.get("/admin/applications/:id/cv", async (req, res) => {
    const id = req.params.id;
    if (!validApplicationId(id)) return res.sendStatus(404);
    const { rows: [app] } = await pool.query("SELECT cv, cv_name FROM jobs005.applications WHERE id=$1", [id]);
    if (!app?.cv) return res.sendStatus(404);
    await pool.query("INSERT INTO jobs005.admin_audit (operator, action, reference) VALUES ($1,'download',$2)",
      [req.jobs005Operator, id]);
    logAdminEvent(req, "download_cv", 200, id);
    res.set("Content-Security-Policy", "sandbox").attachment(app.cv_name).send(app.cv);
  });

  router.post("/admin/deliveries/:id/resolve", json, async (req, res) => {
    const id = req.params.id;
    const { decision, evidence } = req.body || {};
    if (!UUID.test(id) || !["confirm_sent", "confirm_not_sent", "retry_blocked"].includes(decision) ||
        typeof evidence !== "string" || !evidence.trim() || evidence.length > 300) {
      throw new InputError("Decision and verification evidence required");
    }
    await transaction(pool, async (db) => {
      const { rows: [job] } = await db.query("SELECT status, channel FROM jobs005.deliveries WHERE id=$1 FOR UPDATE", [id]);
      const expected = decision === "retry_blocked" ? "blocked" : "needs_review";
      if (job?.status !== expected) throw new InputError("Delivery is not awaiting this decision", 409);
      const status = decision === "confirm_sent" ? "sent" : "retry";
      const resetWindow = decision === "confirm_not_sent";
      await db.query(
        `UPDATE jobs005.deliveries SET status=$2, attempts=CASE WHEN $2='retry' THEN 0 ELSE attempts END,
         first_attempt_at=CASE WHEN $3 THEN NULL ELSE first_attempt_at END,
         next_at=now(), reason=NULL WHERE id=$1`, [id, status, resetWindow]);
      await db.query("INSERT INTO jobs005.admin_audit (operator, action, reference, evidence) VALUES ($1,$2,$3,$4)",
        [req.jobs005Operator, decision, id, evidence.trim()]);
    });
    logAdminEvent(req, decision, 200, id);
    res.json({ ok: true });
  });

  router.use((error, _req, res, _next) => {
    if (error instanceof InputError) return res.status(error.status).json({ ok: false, error: error.message });
    if (error instanceof multer.MulterError) {
      return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ ok: false, error: "Invalid upload" });
    }
    if (error.status >= 400 && error.status < 500) {
      return res.status(error.status).json({ ok: false, error: "Invalid request" });
    }
    console.error("[jobs005] request failed");
    res.status(503).json({ ok: false, error: "Temporarily unavailable" });
  });

  return { router, worker, pool };
}

function mountJobs005(app, env = process.env) {
  const prefix = "/api/reactnjob/005";
  try {
    const config = readConfig(env);
    if (!config) return;
    const jobs = createJobs005({ config });
    app.use(prefix, jobs.router);
    app.use(prefix, (_req, res) => res.sendStatus(404));
    if (config.worker) jobs.worker.start();
    return jobs;
  } catch {
    console.error("[jobs005] configuration unavailable");
    app.use(prefix, (_req, res) => res.sendStatus(503));
  }
}

module.exports = { createJobs005, mountJobs005 };
