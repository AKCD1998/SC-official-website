const { claim, finish } = require("./store");

function createWorker(pool, channels, deliveryChannels) {
  let current;
  async function run() {
    for (let count = 0; count < 8; count += 1) {
      const job = await claim(pool, deliveryChannels);
      if (!job) return;
      const { rows: [app] } = await pool.query(
        `SELECT id, branch, source, position, form, sheet_row, received_at, cv_name IS NOT NULL AS has_cv
         FROM jobs005.applications WHERE id=$1`, [job.application_id]);
      let result;
      try {
        result = await channels[job.channel](job, app, pool);
      } catch {
        result = {
          status: job.channel === "gmail" ? "needs_review" : "retry",
          reason: "unexpected_channel_error",
        };
      }
      await finish(pool, job, result);
    }
  }

  function tick() {
    current ??= run().finally(() => { current = undefined; });
    return current;
  }
  function start() {
    const interval = setInterval(() => void tick().catch(() => console.error("[jobs005] delivery tick failed")), 3000);
    interval.unref();
    return () => clearInterval(interval);
  }
  return { tick, start };
}

module.exports = { createWorker };
