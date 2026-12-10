const XLSX = require("xlsx");
const { unzipSync } = require("fflate");
const { SHOPEE_SHOP_PROFILES } = require("./shopeeShops");
const { localDate, validDate } = require("./shopeeCopyBusinessDate");

const CATALOG_GTIN_TYPE = "catalog-gtin";
const FILENAME = /^mass_update_sales_info_(\d{1,20})_(\d{4})(\d{2})(\d{2})\d{6}(?: ?\(\d+\))?\.xlsx$/iu;
const SKU_ID = /^\d{1,30}$/u;
const GTIN = /^(?:\d{8}|\d{12,14})$/u;
const HEADER = ["et_title_product_id", "et_title_product_name", "et_title_variation_id", "et_title_variation_name",
  "et_title_parent_sku", "et_title_variation_sku", "et_title_variation_price", "ps_gtin_code"];

function text(value) {
  const cell = String(value ?? "").normalize("NFC").trim();
  return cell === "-" ? "" : cell;
}

function readCatalogGtinSource(buffer, input) {
  const { shopCode, sourceFilename, sourceSha256, observedAt, startDate, endDate, portalAccount } = input;
  const match = FILENAME.exec(sourceFilename);
  if (!match || !validDate(startDate) || startDate !== endDate || startDate !== match.slice(2, 5).join("-")
    || localDate(observedAt) !== startDate) throw new Error("Catalog filename and capture date differ from the selected date.");
  if (portalAccount !== SHOPEE_SHOP_PROFILES[shopCode]?.statisticsUsername
    || (shopCode === "sc-drug-store") !== (match[1] === "1763530749")) {
    throw new Error("Catalog filename does not identify the selected shop.");
  }
  let bytes = 0;
  let entries = 0;
  unzipSync(new Uint8Array(buffer), { filter(entry) {
    bytes += entry.originalSize;
    if (++entries > 150 || bytes > 80 * 1024 * 1024) throw new Error("Catalog workbook exceeds supported size.");
    return false;
  } });
  const workbook = XLSX.read(buffer, { type: "buffer", sheets: 0, sheetRows: 20005 });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet?.["!ref"]) throw new Error("Missing catalog worksheet.");
  const range = XLSX.utils.decode_range(sheet["!fullref"] || sheet["!ref"]);
  if (range.e.r >= 20004 || range.e.c >= 60) throw new Error("Catalog worksheet exceeds supported dimensions.");
  const [header, metadata, , , ...lines] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "", blankrows: true });
  if (!HEADER.every((label, i) => header?.[i] === label)) throw new Error("Missing variation or GTIN catalog columns.");
  if (metadata?.[0] !== "sales_info" || metadata[3] !== match[1]) throw new Error("Catalog workbook does not identify the selected shop.");
  const filters = JSON.parse(metadata[4]);
  if (JSON.stringify(filters) !== '{"search_condition":{}}') throw new Error("Catalog workbook must be an unfiltered export.");
  const firstProduct = lines.findIndex(line => SKU_ID.test(text(line[0])));
  // Shopee puts translated field instructions above the first listing.
  if (firstProduct < 0 || firstProduct > 8) throw new Error("Catalog workbook has no product data after its header.");
  const keys = new Set();
  const facts = lines.slice(firstProduct).flatMap((line, index) => {
    if (!line.some(text)) return [];
    const [listingId, title, variationId, variationName, , sellerSku, , gtin] = line.map(text);
    if (!SKU_ID.test(listingId) || !title || title.length > 600) throw new Error("Invalid product identity in catalog.");
    if (!variationId) return [];
    const key = `${listingId}:${variationId}`;
    if (!SKU_ID.test(variationId) || variationName.length > 360 || sellerSku.length > 160 || keys.has(key)) {
      throw new Error("Invalid or duplicate variation identity in catalog.");
    }
    keys.add(key);
    return [{ listing_id: listingId, variation_id: variationId, title, variation_name: variationName,
      seller_sku: sellerSku || null, gtin: GTIN.test(gtin) ? gtin : null, source_row: firstProduct + index + 5 }];
  });
  if (!facts.length) throw new Error("Catalog workbook contains no usable variations.");
  return { reportType: CATALOG_GTIN_TYPE, shopCode, sourceFilename, sourceSha256, observedAt, startDate, endDate,
    facts, control: { sellerExportId: match[1] } };
}

module.exports = { CATALOG_GTIN_TYPE, readCatalogGtinSource };
