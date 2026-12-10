const fs = require("node:fs/promises");
const path = require("node:path");
const pool = require("../db");
const { getTables } = require("../src/modules/seamless/tables");
const { runMigrations } = require("../src/modules/seamless/db/migrate");

const migration = "039_shopee_product_insights.sql";

async function main() {
  const directory = path.resolve(__dirname, "../src/modules/seamless/db/migrations");
  const files = (await fs.readdir(directory)).filter(filename => filename.endsWith(".sql"));
  const tables = getTables();
  const applied = async () => new Set((await pool.query(`SELECT filename FROM ${tables.schemaMigrations}`))
    .rows.map(row => row.filename));
  const before = await applied();
  const otherPending = files.filter(filename => filename !== migration && !before.has(filename));
  if (!files.includes(migration) || otherPending.length) {
    throw new Error(`Product insights migration prerequisite check failed (${otherPending.join(", ")}).`);
  }
  await runMigrations();
  const result = await pool.query("SELECT to_regclass($1) AS product_facts", [tables.shopeeProductInsightsFacts]);
  if (!(await applied()).has(migration) || !result.rows[0].product_facts) {
    throw new Error("Product insights migration did not verify.");
  }
  console.log("Shopee product insights migration verified.");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
