const { badRequest, serviceUnavailable } = require("../errors");
const { records } = require("../data/shopeeProductCatalog.v1.json");

const catalogUrl = "https://paasrtsm-project.onrender.com/api/products/search";
const identityByCode = new Map();
for (const record of records) {
  const { companySku, status } = record.match || {};
  if (!companySku || status !== "matched") continue;
  const entry = identityByCode.get(companySku) || { names: new Set(), packs: new Set() };
  entry.names.add(record.productName.toLowerCase());
  if (/^\d+\s*(กระป๋อง|กล่อง|ขวด|หลอด|แผง|ซอง|แพ็ค|แพ็ก|ลัง|ชิ้น)(?:\s+\d+\s*(กระป๋อง|กล่อง|ขวด|หลอด|แผง|ซอง|ชิ้น))?$/u.test(record.variant)) {
    entry.packs.add(record.variant);
  }
  identityByCode.set(companySku, entry);
}

async function fetchRows(query, fetcher) {
  const response = await fetcher(catalogUrl + "?" + new URLSearchParams({ q: query }), {
    signal: AbortSignal.timeout(4500),
  });
  if (!response.ok) throw new Error("Catalog request failed");
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.length > 100) throw new Error("Unexpected catalog response");
  return rows;
}

async function searchClaimProducts(value, fetcher = globalThis.fetch) {
  const query = typeof value === "string" ? value.normalize("NFC").trim() : "";
  if (query.length < 2 || query.length > 120 || /[%_\\\u0000-\u001f]/u.test(query)) {
    throw badRequest("พิมพ์ชื่อหรือรหัสสินค้า 2–120 ตัวอักษร");
  }
  const term = query.replace(/^ic\s*-?\s*(\d+)$/iu, "IC-$1");
  // Seller listings provide English aliases for products whose ERP name is Thai.
  const aliases = [];
  if (/[a-z]{3}/iu.test(term)) {
    const lower = term.toLowerCase();
    for (const [code, data] of identityByCode) {
      if ([...data.names].some((name) => name.includes(lower))) aliases.push(code);
      if (aliases.length === 4) break;
    }
  }
  const batches = await Promise.allSettled([term, ...aliases].map((q) => fetchRows(q, fetcher)));
  if (!batches.some((batch) => batch.status === "fulfilled")) {
    throw serviceUnavailable("ค้นหาสินค้าไม่ได้ตอนนี้");
  }
  const results = new Map();
  for (const [i, batch] of batches.entries()) {
    if (batch.status !== "fulfilled") continue;
    for (const row of batch.value) {
      if (typeof row.productCode !== "string" || typeof row.productName !== "string" ||
          (i > 0 && row.productCode !== aliases[i - 1]) || results.has(row.productCode)) continue;
      const unit = row.unitName || row.unit || "";
      const packs = [...(identityByCode.get(row.productCode)?.packs || [])];
      const packages = [...new Set([unit, ...packs].filter(Boolean))];
      results.set(row.productCode, { companyCode: row.productCode, name: row.productName,
        barcode: row.barcode || "", unit, packages });
    }
  }
  const exact = (row) => [row.companyCode, row.barcode].some((key) => key.toLowerCase() === term.toLowerCase());
  return [...results.values()].sort((a, b) => Number(exact(b)) - Number(exact(a))).slice(0, 12);
}

module.exports = { searchClaimProducts };
