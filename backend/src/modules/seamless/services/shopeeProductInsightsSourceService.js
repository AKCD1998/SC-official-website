const XLSX = require("xlsx");
const { unzipSync } = require("fflate");
const { requireShopeeShopCode, SHOPEE_SHOP_PROFILES } = require("./shopeeShops");

const PRODUCT_INSIGHTS_TYPE = "business-insights-products";
const PRODUCT_INSIGHTS_FILE = /^parentskudetail\.(\d{8})_(\d{8})(?: ?\(\d+\))?\.xlsx$/iu;
const ID_HEADERS = [
  "รหัสสินค้า", "ผลิตภัณฑ์", "สถานะสินค้าปัจจุบัน", "รหัสตัวเลือกสินค้า",
  "ชื่อตัวเลือกสินค้า", "สถานะตัวเลือกสินค้าปัจจุบัน", "SKU", "Parent SKU",
];
const SALES_HEADERS = ["ยอดขาย (ที่มีการสั่งซื้อทั้งหมด) (THB)", "ยอดขาย (ยืนยันแล้ว) (THB)"];
const MAX_ROWS = 20000;
const MAX_COLUMNS = 80;

function verifyProductInsightsIdentity({ shopCode, portalAccount, sourceFilename, startDate, endDate, observedAt }) {
  const profile = SHOPEE_SHOP_PROFILES[requireShopeeShopCode(shopCode)];
  const match = PRODUCT_INSIGHTS_FILE.exec(sourceFilename);
  const compactDate = startDate.replaceAll("-", "");
  if (!match || startDate !== endDate || match[1] !== compactDate || match[2] !== compactDate) {
    throw new Error("Missing or mismatched original Shopee product insights filename and exact daily period.");
  }
  if (profile.statisticsUsername !== portalAccount) {
    throw new Error("Shopee product insights portal account does not match this shop.");
  }
  const captureDay = new Date(Date.parse(observedAt) + 7 * 3600000).toISOString().slice(0, 10);
  if (endDate >= captureDay) throw new Error("Shopee product insights must be captured after the Bangkok reporting day closes.");
}

function cellText(value) {
  const text = String(value ?? "").trim();
  return text === "-" ? "" : text;
}

function sheetRows(buffer) {
  // Check the bounded workbook container before the spreadsheet reader expands it.
  let total = 0;
  let entries = 0;
  unzipSync(new Uint8Array(buffer), { filter(file) {
    total += file.originalSize;
    entries += 1;
    if (total > 80 * 1024 * 1024 || entries > 150) throw new Error("Product insights workbook exceeds supported size.");
    return false;
  } });
  const workbook = XLSX.read(buffer, { type: "buffer", sheets: ["สินค้าขายดี"], sheetRows: MAX_ROWS + 2 });
  const sheet = workbook.Sheets["สินค้าขายดี"];
  if (!sheet?.["!ref"]) throw new Error("Missing Shopee product insights best-selling product sheet.");
  const range = XLSX.utils.decode_range(sheet["!fullref"] || sheet["!ref"]);
  if (range.e.r > MAX_ROWS || range.e.c >= MAX_COLUMNS) throw new Error("Product insights sheet exceeds supported dimensions.");
  const [header, ...rows] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: null, blankrows: true });
  if (![...ID_HEADERS, ...SALES_HEADERS].every((value, index) => cellText(header?.[index]) === value)) {
    throw new Error("Missing Shopee product insights product, variation, or sales columns.");
  }
  return { header: header.slice(8).map(cellText), rows, sheetCount: workbook.SheetNames.length };
}

function readProductInsightsSourceBuffer(buffer, options) {
  const { shopCode, sourceFilename, sourceSha256, observedAt, startDate, endDate } = options;
  verifyProductInsightsIdentity(options);
  const { header, rows, sheetCount } = sheetRows(buffer);
  const keys = new Set();
  const facts = rows.flatMap((row, index) => {
    if (!row.some(cellText)) return [];
    const [listingId, title, listingStatus, variationId, variationName, variationStatus, sellerSku, parentSku] = row.map(cellText);
    if (!/^\d{1,30}$/u.test(listingId) || !title || (variationId && !/^\d{1,30}$/u.test(variationId))) {
      throw new Error("Invalid Shopee product insights product or variation identity.");
    }
    const key = `${listingId}:${variationId || ""}`;
    if (keys.has(key)) throw new Error("Duplicate Shopee product insights product or variation.");
    keys.add(key);
    return [{
      sourceRow: index + 2, listingId, title, listingStatus,
      variationId: variationId || null, variationName, variationStatus, sellerSku, parentSku,
      // Positional cells retain distinct Shopee columns even if headings repeat.
      metrics: header.map((_, offset) => cellText(row[offset + 8]) || null),
    }];
  });
  return {
    shopCode, reportType: PRODUCT_INSIGHTS_TYPE, sourceFilename, sourceSha256,
    observedAt: new Date(observedAt).toISOString(), startDate, endDate, facts,
    control: { metricHeaders: header, sheetCount, listingRows: facts.filter(fact => !fact.variationId).length },
  };
}

module.exports = { PRODUCT_INSIGHTS_TYPE, verifyProductInsightsIdentity, readProductInsightsSourceBuffer };
