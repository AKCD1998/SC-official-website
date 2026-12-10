const rules = require('../data/shopeeAdaSmartCopyRules.v1.json');
const { localDate, validDate } = require('./shopeeCopyBusinessDate');
const { formattingKey } = require('./shopeeVerifiedCopyMatcher');
const { copyIdentityHold, resolveSupplementalCopyIdentity } = require('./shopeeCopyIdentityEvidence');

const VERSION = 'daily-product-insights-copy-v3';
const identity = (shop, listing, variation) => JSON.stringify([shop, listing, variation]);
const label = value => String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
const optionId = value => typeof value === 'string' && /^\d{1,40}$/u.test(value);
const skuPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u;
const validSha = /^[a-f0-9]{64}$/u;
const signalCodes = new Set([
  'automatic_family_not_supported',
  'automatic_attributes_or_pack_incomplete',
  'automatic_attributes_or_pack_not_verified',
  'missing_or_invalid_order_identity',
  'unverified_order_pack_label',
]);
const supportedShops = new Set(rules.supplementalCopyIdentities.filter(rule =>
  rule.status === 'verified' && rule.scope === 'accounting_copy_only' && !rule.components)
  .map(rule => rule.shopCode));

// Restrict changes in title text to formatting and explicitly non-product words.
// Counts, units, brand, sizes, formulae and bundle markers survive this key.
const titleKey = value => formattingKey(value)
  .replace(/(?:^| )(?:พร้อมส่ง|จัดส่งไว|ของแท้|ส่งจากไทย)(?= |$)/gu, ' ')
  .replace(/\s+/gu, ' ').trim();
const optionKey = value => formattingKey(value).replace(/(\d)\s+(?=กล่อง|ชิ้น|ขวด|ซอง|กระป๋อง|แผง|แพ็ก|ลัง|หลอด|ก้อน)/gu, '$1');
const reportKey = (shop, date, name, variant) => JSON.stringify([shop, date, titleKey(name), optionKey(variant)]);

function labelMatches(approved, offer) {
  return optionKey(approved.variant) === optionKey(offer.variationName)
    && titleKey(approved.productName) === titleKey(offer.title);
}

function agreesWithCatalog(offer, approvedBarcode) {
  const catalog = offer.catalog;
  if (!catalog) return true;
  return catalog.sellerSku === offer.sellerSku
    && titleKey(catalog.title) === titleKey(offer.title)
    && optionKey(catalog.variationName) === optionKey(offer.variationName)
    && (!catalog.gtin || !approvedBarcode || catalog.gtin === approvedBarcode);
}

function approvedOfferLabel(rule, offer, day) {
  if (labelMatches(rule, offer)) return rule;
  return rule.evidence.productInsightsAliases?.find(alias =>
    validDate(alias.observedDate) && alias.observedDate <= day
    && Boolean(alias.gtin) && alias.gtin === rule.evidence.sellerPackBarcode
    && [alias.sellerSourceSha256, alias.descriptionSourceSha256].every(hash => validSha.test(hash || ''))
    && [alias.sellerSourceRow, alias.descriptionSourceRow].every(row => Number.isSafeInteger(row) && row > 1)
    && labelMatches(alias, offer));
}

function isNextDayReport(row) {
  return validDate(row.reportDate) && localDate(row.observedAt)
    === new Date(Date.parse(row.reportDate) + 86400000).toISOString().slice(0, 10);
}

function append(index, key, value) {
  const entries = index.get(key) || [];
  entries.push(value);
  index.set(key, entries);
}

function buildCopyProductInsightsResolver(rows, masters) {
  if (!rows.length) return () => null;
  const byOffer = new Map();
  for (const rule of rules.supplementalCopyIdentities) {
    const offer = rule.evidence;
    if (rule.status !== 'verified' || rule.scope !== 'accounting_copy_only' || rule.components
      || !optionId(offer?.listingId) || !optionId(offer.variationId)) continue;
    append(byOffer, identity(rule.shopCode, offer.listingId, offer.variationId), rule);
  }
  const byReportLabel = new Map();
  for (const row of rows) {
    if (!supportedShops.has(row.shopCode) || !isNextDayReport(row) || !validSha.test(row.sourceSha256 || '')
      || !optionId(row.listingId) || !optionId(row.variationId) || !label(row.variationName)
      || !Number.isSafeInteger(row.sourceRow) || row.sourceRow < 2) continue;
    append(byReportLabel, reportKey(row.shopCode, row.reportDate, row.title, row.variationName), row);
  }
  if (!byReportLabel.size) return () => null;

  return function resolve(shopCode, item, order, previous) {
    if (!previous?.reason || previous.components || item.copySourceIdentity?.invalid
      || !signalCodes.has(previous.matchingReview?.reasonCode)) return null;
    const day = localDate(order.orderedAt);
    const source = item.copySourceIdentity || {};
    const candidates = (byReportLabel.get(reportKey(shopCode, day, item.name, item.variant)) || [])
      .filter(row => [source.listingId, item.productId, item.listingProductId].every(value => !value || String(value) === row.listingId)
        && [source.variationId, item.variationId, item.listingVariationId].every(value => !value || String(value) === row.variationId));
    if (candidates.length !== 1) return null;
    const [offer] = candidates;
    if (!skuPattern.test(offer.sellerSku || '') || [source.sourceSku, item.sourceSku, item.variantSku]
      .some(value => value && value !== offer.sellerSku)) return null;
    const matched = (byOffer.get(identity(shopCode, offer.listingId, offer.variationId)) || []).flatMap(rule => {
      const periods = rule.variationReusePeriods || [];
      if (rule.evidence.sellerSku !== offer.sellerSku || rule.companySku !== offer.sellerSku
        || !agreesWithCatalog(offer, rule.evidence.sellerPackBarcode)
        || (periods.length && !periods.some(period => day >= period.validFrom && day <= period.validThrough))) return [];
      const approvedLabel = approvedOfferLabel(rule, offer, day);
      return approvedLabel ? [{ rule, approvedLabel }] : [];
    });
    if (matched.length !== 1) return null;
    const [{ rule, approvedLabel }] = matched;
    if ([rule, approvedLabel].some(entry => copyIdentityHold(shopCode, { name: entry.productName, variant: entry.variant }))) return null;
    const product = resolveSupplementalCopyIdentity(shopCode, {
      ...item, name: rule.productName, variant: rule.variant,
      listingProductId: offer.listingId, listingVariationId: offer.variationId, sourceSku: offer.sellerSku,
    }, masters);
    if (!product) return null;
    return { ...product, matchingProvenance: { ...product.matchingProvenance, productInsights: {
      version: VERSION, reportDate: offer.reportDate, observedAt: offer.observedAt,
      sourceFilename: offer.sourceFilename, sourceSha256: offer.sourceSha256, sourceRow: offer.sourceRow,
      ...(offer.catalog ? { catalog: {
        captureDate: offer.catalog.captureDate, captureSha256: offer.catalog.captureSha256,
        sourceSha256: offer.catalog.sourceSha256, sourceRow: offer.catalog.sourceRow, gtin: offer.catalog.gtin,
      } } : {}),
      ...(approvedLabel !== rule ? { approvedAlias: approvedLabel } : {}),
    } } };
  };
}

async function readCopyProductInsights(shopCode, orders, readRows) {
  if (!supportedShops.has(shopCode)) return { status: 'not_requested', rows: [] };
  const dates = [...new Set(orders.map(order => localDate(order.orderedAt)).filter(Boolean))];
  if (!dates.length) return { status: 'not_requested', rows: [] };
  try {
    const rows = await readRows({ shopCode, dates });
    return { status: rows.length ? 'available' : 'no_daily_report', rows };
  } catch (error) {
    console.warn('[shopee copy] product insights unavailable:', error?.code || 'read_failed');
    return { status: 'unavailable', rows: [] };
  }
}

module.exports = { buildCopyProductInsightsResolver, readCopyProductInsights };
