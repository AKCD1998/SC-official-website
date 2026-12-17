const { createHash, randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const { BRANCH, InputError, MANAGED_POSITIONS } = require("./validation");

function createPool(config) {
  return new Pool({ connectionString: config.dbUrl, max: 5, connectionTimeoutMillis: 5000,
    statement_timeout: 8000, application_name: "sc-jobs-005" });
}

async function transaction(pool, run) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function hiringSettings(db, config, lock = false) {
  const { rows: [saved] } = await db.query(
    `SELECT positions, revision FROM jobs005.hiring_settings WHERE singleton${lock ? " FOR SHARE" : ""}`);
  const positions = saved.positions === null ? config.positions : [
    ...saved.positions, ...config.positions.filter((key) => !MANAGED_POSITIONS.includes(key)),
  ];
  return {
    positions, revision: saved.revision,
    quickCv: config.quickCv && positions.some((key) => key.startsWith("pharm-")),
  };
}

async function save(pool, config, key, application, file, photo) {
  const digest = createHash("sha256");
  if (photo) digest.update("jobs005:photo:v1\0");
  digest.update(JSON.stringify(application));
  if (file) digest.update(file.bytes);
  if (photo) digest.update(photo.fingerprint);
  const fingerprint = digest.digest("hex");
  return transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 005))", [key]);
    const { rows: [previous] } = await db.query(
      "SELECT id, digest FROM jobs005.applications WHERE receipt_key = $1", [key]);
    if (previous) {
      if (previous.digest !== fingerprint) throw new InputError("Submission key conflict", 409);
      return { applicationId: previous.id, duplicate: true };
    }
    const hiring = config.accepting ? await hiringSettings(db, config, true) : null;
    if (!hiring || (application.source === "quick_cv"
      ? !hiring.quickCv : !hiring.positions.includes(application.position))) {
      throw new InputError("Recruitment is closed for this submission", 409);
    }

    const id = `005-${randomUUID()}`;
    await db.query(
      `INSERT INTO jobs005.applications (id, receipt_key, digest, branch, source, position, form, cv_name, cv, photo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, key, fingerprint, BRANCH, application.source, application.position, application.form,
        file?.name ?? null, file?.bytes ?? null, photo?.bytes ?? null]);
    const deliveries = [
      ["sheets", JSON.stringify([config.sheetId, config.sheetTab])],
      ["gmail", JSON.stringify([config.gmailFrom, config.gmailTo])],
      ...config.lineTargets.map((id) => ["line", id]),
    ].filter(([channel]) => config.deliveryChannels.includes(channel));
    await db.query(
      `INSERT INTO jobs005.deliveries (id, application_id, channel, target)
       SELECT id, $1, channel, target
       FROM unnest($2::uuid[], $3::text[], $4::text[]) AS d(id,channel,target)`,
      [id, deliveries.map(() => randomUUID()), deliveries.map(([channel]) => channel),
        deliveries.map(([, target]) => target)]);
    return { applicationId: id, duplicate: false };
  });
}

async function recordLineEvents(pool, events) {
  await transaction(pool, async (db) => {
    for (const event of events) {
      const { rowCount } = await db.query(
        "INSERT INTO jobs005.line_events (id) VALUES ($1) ON CONFLICT DO NOTHING", [event.eventId]);
      if (!rowCount) continue;
      await db.query(
        `INSERT INTO jobs005.line_contacts (id, kind, active, event_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO UPDATE SET active = excluded.active, event_at = excluded.event_at
         WHERE excluded.event_at > line_contacts.event_at OR
           (excluded.event_at = line_contacts.event_at AND NOT excluded.active)`,
        [event.id, event.kind, event.active, event.date]);
    }
  });
}

async function claim(pool, deliveryChannels) {
  if (deliveryChannels.includes("gmail")) {
    await pool.query(
      `UPDATE jobs005.deliveries SET status='needs_review', reason='gmail_lease_expired',
         lease=NULL, leased_until=NULL
       WHERE channel='gmail' AND status='sending' AND leased_until < now()`);
  }
  const { rows: [job] } = await pool.query(
    `WITH candidate AS (
       SELECT id, status FROM jobs005.deliveries
       WHERE channel = ANY($2::text[]) AND (
         (status IN ('pending','retry') AND next_at <= now()) OR
         (channel <> 'gmail' AND status='sending' AND leased_until < now())
       )
       ORDER BY next_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs005.deliveries d
     SET status='sending', attempts=attempts+1, leased_until=now()+interval '120 seconds',
       first_attempt_at=coalesce(first_attempt_at,now()), lease=$1
     FROM candidate WHERE d.id=candidate.id RETURNING d.*`, [randomUUID(), deliveryChannels]);
  return job;
}

async function finish(pool, job, result) {
  const delay = Math.min(3600, 30 * 2 ** Math.min(job.attempts - 1, 7));
  const status = result.status === "retry" && job.attempts >= 20 ? "blocked" : result.status;
  await pool.query(
    `UPDATE jobs005.deliveries SET status=$3, reason=$4, provider_ref=$5,
       next_at=now()+($6::int*interval '1 second'), lease=NULL, leased_until=NULL
     WHERE id=$1 AND lease=$2 AND status='sending'`,
    [job.id, job.lease, status, result.reason ?? null, result.ref ?? null, delay]);
}

module.exports = { createPool, transaction, hiringSettings, save, recordLineEvents, claim, finish };
