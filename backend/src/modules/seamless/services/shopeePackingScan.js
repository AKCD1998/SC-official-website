const { getPrimaryBarcode } = require('./shopeePrimaryBarcodeRegistry');

const MAX_SCANS = 1000;

function packingLines(items, barcodeFor = getPrimaryBarcode) {
  const lines = new Map();
  if (!Array.isArray(items) || !items.length) return null;
  for (const item of items) {
    const match = item.stockProductMatch;
    const component = match?.components?.[0];
    if (match?.status !== 'verified' || match.branchCode !== '004' || match.components.length !== 1
      || component.quantityPerSale !== 1 || !component.quantityUnit
      || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return null;
    const barcode = barcodeFor(component.companySku);
    if (!barcode) return null;
    const existing = lines.get(barcode);
    if (existing && (existing.sku !== component.companySku || existing.unit !== component.quantityUnit)) return null;
    if (existing) {
      existing.quantity += item.quantity;
    } else {
      lines.set(barcode, { sku: component.companySku, barcode, name: item.name, variant: item.variant,
        unit: component.quantityUnit, quantity: item.quantity });
    }
  }
  const result = [...lines.values()];
  return result.reduce((sum, line) => sum + line.quantity, 0) <= MAX_SCANS ? result : null;
}

function replayPackingScans(lines, scanned) {
  if (!lines || !Array.isArray(scanned) || scanned.length > MAX_SCANS) return null;
  const counts = new Map(lines.map(line => [line.barcode, { ...line, count: 0 }]));
  for (const code of scanned) {
    const line = typeof code === 'string' && counts.get(code.trim());
    if (!line || line.count >= line.quantity) return null;
    line.count++;
  }
  if ([...counts.values()].some(line => line.count !== line.quantity)) return null;
  return [...counts.values()].map(({ sku, unit, count }) => ({ sku, unit, count }));
}

module.exports = { packingLines, replayPackingScans };
