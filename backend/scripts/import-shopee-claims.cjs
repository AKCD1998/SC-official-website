const fs = require("node:fs/promises");
const pool = require("../db");
const { readSchemaName } = require("../src/modules/seamless/config");
const { quoteIdentifier } = require("../src/modules/seamless/tables");

async function main(file) {
  if (!file || process.argv.length !== 3) throw new Error("Usage: node scripts/import-shopee-claims.cjs <reviewed-claims.json>");
  const { cases, events } = JSON.parse(await fs.readFile(file, "utf8"));
  if (!Array.isArray(cases) || !Array.isArray(events)) throw new Error("Expected cases and events arrays");
  const refs = new Set(cases.map((row) => row.sourceKey));
  const ids = new Set(cases.map((row) => row.id));
  if (refs.size !== cases.length || ids.size !== cases.length || cases.some((row) => !/^Sheet[12]:\d+$/.test(row.sourceKey))
    || events.some((row) => !ids.has(row.caseId))) throw new Error("Invalid source references");

  const schema = quoteIdentifier(readSchemaName(), "schema");
  const client = await pool.connect();
  let imported = 0;
  try {
    await client.query("BEGIN");
    for (const row of cases) {
      const { rows: [saved] } = await client.query(`INSERT INTO ${schema}.shopee_claims
        (source_key, claim_date, kind, product, summary, status, next_task, original_notes, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($2::date, DATE '1970-01-01')::timestamptz)
        ON CONFLICT (source_key) DO NOTHING RETURNING id`,
      [row.sourceKey, row.date || null, row.kind, row.product, row.summary, row.status, row.task, JSON.stringify(row.notes)]);
      if (!saved) continue;
      for (const event of events.filter((entry) => entry.caseId === row.id)) {
        await client.query(`INSERT INTO ${schema}.shopee_claim_events
          (claim_id, event_date, event_time, title, result, status, next_task)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [saved.id, event.date || null, event.time || null, event.title, event.result, event.status || null, event.task]);
      }
      imported += 1;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  console.log(`Imported ${imported} of ${cases.length} cases`);
}

main(process.argv[2]).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
