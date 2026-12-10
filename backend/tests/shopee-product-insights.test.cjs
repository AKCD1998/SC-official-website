const { createHash } = require("node:crypto");
const { Pool } = require("pg");
const XLSX = require("xlsx");
const { SHOPEE_SHOP_PROFILES } = require("../src/modules/seamless/services/shopeeShops");
const { readProductInsightsSourceBuffer } = require("../src/modules/seamless/services/shopeeProductInsightsSourceService");

const reportType = "business-insights-products";
const day = "2026-12-09";
const originalFilename = "parentskudetail.20261209_20261209.xlsx";
const observedAt = "2026-12-10T02:15:00.000Z";
const now = new Date("2026-12-10T04:30:00Z");
const sc = "sc-drug-store";
const dr = "dr-morepen";

function fixture(shopCode) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["รหัสสินค้า", "ผลิตภัณฑ์", "สถานะสินค้าปัจจุบัน", "รหัสตัวเลือกสินค้า", "ชื่อตัวเลือกสินค้า",
      "สถานะตัวเลือกสินค้าปัจจุบัน", "SKU", "Parent SKU", "ยอดขาย (ที่มีการสั่งซื้อทั้งหมด) (THB)", "ยอดขาย (ยืนยันแล้ว) (THB)"],
    ["100000001", "Sample product", "เปิด", "-", "-", "-", "-", "000100", "100.00", "100.00"],
    ["100000001", "Sample product", "เปิด", "000200", "กล่อง", "เปิด", "000100-1", "000100", "100.00", "100.00"],
  ]), "สินค้าขายดี");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const portalAccount = SHOPEE_SHOP_PROFILES[shopCode].statisticsUsername;
  return {
    buffer, sha256, shopCode, portalAccount,
    input: { shopCode, portalAccount, observedAt, sourceFilename: originalFilename, sourceSha256: sha256, startDate: day, endDate: day },
  };
}

test("preserves parent and variant rows, literal SKU and sales cells, and requires a closed date and matching shop", () => {
  const { buffer, input } = fixture(sc);
  const source = readProductInsightsSourceBuffer(buffer, input);
  expect(source.control).toMatchObject({ listingRows: 1, sheetCount: 1 });
  expect(source.facts).toMatchObject([
    { sourceRow: 2, variationId: null, parentSku: "000100", metrics: ["100.00", "100.00"] },
    { sourceRow: 3, variationId: "000200", sellerSku: "000100-1", metrics: ["100.00", "100.00"] },
  ]);
  expect(() => readProductInsightsSourceBuffer(buffer, { ...input, observedAt: "2026-12-09T16:59:59Z" })).toThrow(/closes/);
  expect(() => readProductInsightsSourceBuffer(buffer, { ...input, shopCode: dr })).toThrow(/portal account/);
  expect(() => readProductInsightsSourceBuffer(buffer, { ...input, sourceFilename: "parentskudetail.20261208_20261209.xlsx" })).toThrow(/exact daily period/);
});

const postgresTest = process.env.SEAMLESS_MIGRATION_SMOKE === "1" ? test : test.skip;
postgresTest("reports downloads until ingest, persists both shops and keeps replays idempotent", async () => {
  const connectionString = process.env.SEAMLESS_MIGRATION_TEST_DATABASE_URL;
  const target = new URL(connectionString);
  if (!["localhost", "127.0.0.1", "::1"].includes(target.hostname) ||
    !/_(test|ci)$/u.test(target.pathname) || !/_(test|ci)$/u.test(process.env.SEAMLESS_DB_SCHEMA || "")) {
    throw new Error("Requires isolated PostgreSQL on localhost.");
  }
  const localPool = new Pool({ connectionString, ssl: false });
  jest.doMock("../db", () => localPool);
  const { ingestShopeeSalesSource } = require("../src/modules/seamless/services/shopeeSalesIngestService");
  const { recordDocumentObservation } = require("../src/modules/seamless/services/shopeeDocumentObservationService");
  const { getShopeeDocumentSyncStatus } = require("../src/modules/seamless/services/shopeeDocumentSyncStatusService");
  const { listCopyProductInsights } = require("../src/modules/seamless/db/shopeeAdaSmartCopyRepository");
  const { getTables } = require("../src/modules/seamless/tables");
  const tables = getTables();
  const uploads = [sc, dr].map(fixture).map(source => ({
    body: { shopCode: source.shopCode, reportType, dateFrom: day, dateTo: day, observedAt, originalFilename,
      portalAccount: source.portalAccount, sha256: source.sha256, jobId: `product-ci-${process.pid}-${Date.now()}-${source.shopCode}` },
    file: { originalname: originalFilename, buffer: source.buffer, size: source.buffer.length,
      mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  }));
  try {
    for (const { body: { shopCode, jobId, portalAccount, sha256 } } of uploads) {
      const body = { shopCode, reportType, dateFrom: day, dateTo: day, portalAccount, jobId: jobId + "-download", observedAt,
        resultStatus: "downloaded", reasonCode: "SHOPEE_PRODUCT_INSIGHTS_DOWNLOADED",
        sourceValidation: { sourceFilename: originalFilename, sourceSha256: sha256 } };
      expect((await recordDocumentObservation({ body, now })).status).toBe("recorded");
      expect((await recordDocumentObservation({ body, now })).status).toBe("already_recorded");
    }
    const productRows = async () => (await getShopeeDocumentSyncStatus({ days: 2, now })).shops
      .map(shop => shop.rows.find(row => row.reportType === reportType));
    for (const row of await productRows()) {
      expect(row).toMatchObject({ latestImportedAt: null, ingestedCount: 0,
        cells: [{ status: "processing", evidence: { resultStatus: "downloaded", sourceFilename: originalFilename } }, { status: "not_due" }] });
    }
    for (const upload of uploads) {
      expect((await ingestShopeeSalesSource(upload)).status).toBe("imported");
      expect((await ingestShopeeSalesSource(upload)).status).toBe("unchanged");
      const result = await localPool.query(`SELECT variation_id FROM ${tables.shopeeProductInsightsFacts}
        WHERE shop_code=$1 AND source_sha256=$2 ORDER BY source_row`, [upload.body.shopCode, upload.body.sha256]);
      expect(result.rows.map(row => row.variation_id)).toEqual([null, "000200"]);
      await expect(listCopyProductInsights({ shopCode: upload.body.shopCode, dates: ["2026-12-08", day] }))
        .resolves.toMatchObject([{ shopCode: upload.body.shopCode, reportDate: day, sourceRow: 3,
          sourceSha256: upload.body.sha256, listingId: "100000001", variationId: "000200", sellerSku: "000100-1" }]);
    }
    for (const row of await productRows()) {
      expect(row).toMatchObject({ ingestedCount: 1, sourceCount: 1, cells: [{ status: "ingested" }, { status: "not_due" }] });
    }
  } finally {
    for (const { body } of uploads) {
      await localPool.query(`DELETE FROM ${tables.shopeeSalesIngestJobs} WHERE job_id=$1`, [body.jobId]);
      await localPool.query(`DELETE FROM ${tables.shopeeProductInsightsFacts} WHERE shop_code=$1 AND source_sha256=$2`, [body.shopCode, body.sha256]);
      await localPool.query(`DELETE FROM ${tables.shopeeOfficialDocumentSources} WHERE shop_code=$1 AND source_sha256=$2`, [body.shopCode, body.sha256]);
      await localPool.query(`DELETE FROM ${tables.shopeeDocumentObservations} WHERE job_id=$1`, [body.jobId + "-download"]);
    }
    await localPool.end();
  }
});
