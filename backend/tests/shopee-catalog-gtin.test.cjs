const { createHash } = require("node:crypto");
const { Pool } = require("pg");
const XLSX = require("xlsx");
const { readCatalogGtinSource } = require("../src/modules/seamless/services/shopeeCatalogGtinSource");

const shopCode = "sc-drug-store";
const sameGtin = "8856513000127";
const one = ["1000", "Vita C", "1111", "1 sachet", "", "IC-002516", "20", sameGtin, "100"];
const three = ["1000", "Vita C", "2222", "3 sachets", "", "IC-002516", "60", sameGtin, "20"];
const extra = ["1000", "Vita C", "3333", "12 sachets", "", "IC-002516", "240", sameGtin, "3"];

function upload(day, rows = [one, three], filters = {}) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ["et_title_product_id", "et_title_product_name", "et_title_variation_id", "et_title_variation_name",
      "et_title_parent_sku", "et_title_variation_sku", "et_title_variation_price", "ps_gtin_code"],
    ["sales_info", "export", "0", "1763530749", JSON.stringify({ search_condition: filters })],
    ["รหัสสินค้า", "ชื่อสินค้า"],
    ["", "", "", "", "", "", "Required"],
    ["", "", "", "", "", "", "Set sales price"],
    ...rows,
  ]), "Sheet1");
  const buffer = XLSX.write(book, { type: "buffer", bookType: "xlsx" });
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const originalFilename = `mass_update_sales_info_1763530749_${day.replaceAll("-", "")}091500.xlsx`;
  return { body: { shopCode, reportType: "catalog-gtin", dateFrom: day, dateTo: day, originalFilename,
    observedAt: `${day}T02:15:00Z`, sha256, jobId: `gtin-ci-${day}`, portalAccount: "142wuxqhgi" },
  file: { originalname: originalFilename, buffer, size: buffer.length,
    mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } };
}

function parse({ body, file }) {
  return readCatalogGtinSource(file.buffer, { ...body, startDate: body.dateFrom, endDate: body.dateTo,
    sourceFilename: body.originalFilename, sourceSha256: body.sha256 });
}

test("keeps the distinct variants with the same SKU and GTIN", () => {
  expect(parse(upload("2026-12-11")).facts).toMatchObject([
    { variation_id: "1111", gtin: sameGtin, source_row: 6 },
    { variation_id: "2222", gtin: sameGtin, source_row: 7 },
  ]);
});

test("rejects filtered snapshots and duplicate variant identifiers", () => {
  expect(() => parse(upload("2026-12-11", [one, three], { product_status: "active" }))).toThrow(/unfiltered/u);
  expect(() => parse(upload("2026-12-11", [one, one]))).toThrow(/duplicate/u);
  const current = upload("2026-12-11");
  expect(() => parse({ ...current, body: { ...current.body, observedAt: "2026-12-12T02:15:00Z" } })).toThrow(/capture date/u);
});

const postgresTest = process.env.SEAMLESS_MIGRATION_SMOKE === "1" ? test : test.skip;
postgresTest("stores zero new versions for identical evidence and keeps as-of pack changes and removals", async () => {
  const connectionString = process.env.SEAMLESS_MIGRATION_TEST_DATABASE_URL;
  const target = new URL(connectionString);
  if (!["localhost", "127.0.0.1", "::1"].includes(target.hostname)
    || !/_(?:test|ci)$/u.test(target.pathname) || !/_(?:test|ci)$/u.test(process.env.SEAMLESS_DB_SCHEMA || "")) {
    throw new Error("Requires isolated PostgreSQL on localhost.");
  }
  const pool = new Pool({ connectionString, ssl: false });
  jest.doMock("../db", () => pool);
  const { ingestShopeeSalesSource } = require("../src/modules/seamless/services/shopeeSalesIngestService");
  const { getTables } = require("../src/modules/seamless/tables");
  const { shopeeCatalogGtinVersions: variants, shopeeCatalogGtinCaptures: sources, shopeeSalesIngestJobs: jobs } = getTables();
  const first = upload("2026-12-11");
  const second = upload("2026-12-12", [[...one.slice(0, 6), "99", sameGtin, "2"], three]);
  const third = upload("2026-12-13", [[...one.slice(0, 3), "2 sachets", ...one.slice(4)], extra]);
  const identical = upload("2026-12-14");
  identical.body.sha256 = third.body.sha256;
  identical.file.buffer = third.file.buffer;
  identical.file.size = third.file.size;
  try {
    expect((await ingestShopeeSalesSource(first)).status).toBe("imported");
    expect((await ingestShopeeSalesSource(second)).status).toBe("imported");
    expect((await ingestShopeeSalesSource(second)).status).toBe("unchanged");
    expect((await pool.query(`SELECT count(*)::int AS count FROM ${variants}`)).rows[0].count).toBe(2);
    expect((await ingestShopeeSalesSource(third)).status).toBe("imported");
    expect((await ingestShopeeSalesSource(identical)).status).toBe("imported");
    const stored = await pool.query(`SELECT variation_id, variation_name, valid_until::text, gtin FROM ${variants}
      ORDER BY variation_id, valid_from`);
    expect(stored.rows).toEqual([
      { variation_id: "1111", variation_name: "1 sachet", valid_until: "2026-12-13", gtin: sameGtin },
      { variation_id: "1111", variation_name: "2 sachets", valid_until: null, gtin: sameGtin },
      { variation_id: "2222", variation_name: "3 sachets", valid_until: "2026-12-13", gtin: sameGtin },
      { variation_id: "3333", variation_name: "12 sachets", valid_until: null, gtin: sameGtin },
    ]);
    const activity = await pool.query(`SELECT control FROM ${sources} ORDER BY capture_date`);
    expect(activity.rows.map(({ control }) => [control.upserts, control.removals])).toEqual([[2, 0], [0, 0], [2, 1], [0, 0]]);
  } finally {
    await pool.query(`DELETE FROM ${variants} WHERE shop_code=$1`, [shopCode]);
    await pool.query(`DELETE FROM ${sources} WHERE shop_code=$1`, [shopCode]);
    await pool.query(`DELETE FROM ${jobs} WHERE job_id=ANY($1::text[])`, [[first, second, third, identical].map(x => x.body.jobId)]);
    await pool.end();
  }
});
