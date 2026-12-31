'use strict';

// Read an authenticated Copy Table response exported by the operator. Do not
// print customer/order data or need credentials, database access or a browser.
const fs = require('node:fs');
const { VERIFIED_COPY_MATCH_VERSION, getVerifiedCopyMatcherDigest } = require('../src/modules/seamless/services/shopeeVerifiedCopyMatcher');
const { PRODUCT_INSIGHTS_MATCH_VERSION } = require('../src/modules/seamless/services/shopeeCopyProductInsights');
const { datesInRange } = require('../src/modules/seamless/services/shopeeConfirmedSalesService');
const { moneyCents } = require('../src/modules/seamless/services/shopeeSalesAccounting');
const { validDate } = require('../src/modules/seamless/services/shopeeCopyBusinessDate');

function alignedDays(plan, dates) {
  if (dates.length === 1) return true;
  const days = plan.dailyReconciliation;
  return Array.isArray(days) && days.length === dates.length
    && days.every((day, i) => day.date === dates[i] && day.status === 'ready' && day.issueCount === 0
      && Number.isSafeInteger(day.totalCents) && day.totalCents === day.targetCents
      && day.cohortTotalCents === day.targetCents && day.varianceCents === 0
      && Number.isSafeInteger(day.orderCount) && day.orderCount === day.confirmedOrderCount)
    && days.reduce((sum, day) => sum + day.totalCents, 0) === plan.totalCents
    && days.reduce((sum, day) => sum + day.orderCount, 0) === plan.orderCount;
}

function alignedRows(plan) {
  return plan.rows.every(row => {
    const cents = moneyCents(row.unitPrice);
    return row.sku && row.unit && Number.isSafeInteger(row.quantity) && row.quantity > 0
      && cents != null && Number.isSafeInteger(row.amountCents) && cents * row.quantity === row.amountCents;
  }) && plan.rows.reduce((sum, row) => sum + row.amountCents, 0) === plan.totalCents
    && ['sku','quantity','unitPrice'].every(key => plan.columns?.[key] === plan.rows.map(row => row[key]).join('\n'));
}

function checkCopyRelease(plan, shop, from, through) {
  if (!['sc-drug-store', 'dr-morepen'].includes(shop) || !validDate(from) || !validDate(through)
    || from > through || plan?.shopCode !== shop || plan.startDate !== from || plan.endDate !== through
    || !Array.isArray(plan.issues) || !Array.isArray(plan.rows)) throw new Error('Unexpected copy scope or response.');
  const expected = getVerifiedCopyMatcherDigest();
  const actual = /^[a-f0-9]{64}$/u.test(plan.verifiedCopyMatcherDigest || '') ? plan.verifiedCopyMatcherDigest : null;
  const sameVersion = plan.matchingAlgorithmVersion === VERIFIED_COPY_MATCH_VERSION
    && plan.productInsightsMatchVersion === PRODUCT_INSIGHTS_MATCH_VERSION;
  const productLines = plan.issues.filter(entry => entry.productName && entry.orderNumber);
  const distinctLabels = new Set(productLines.map(i => JSON.stringify([i.productName, i.variant]))).size;
  const ready = plan.status === 'ready' && plan.issues.length === 0 && plan.rows.length > 0
    && plan.rows.length === plan.rowCount && plan.columns?.sku && plan.columns.quantity && plan.columns.unitPrice
    && Number.isSafeInteger(plan.targetCents) && plan.targetCents === plan.totalCents
    && plan.cohortTotalCents === plan.targetCents && plan.varianceCents === 0
    && plan.confirmedSales?.status === 'source_backed'
    && plan.confirmedSales.orderCount === plan.orderCount
    && plan.confirmedSales.startDate === from && plan.confirmedSales.endDate === through
    && plan.confirmedSales.shops?.length === 1 && plan.confirmedSales.shops[0].shopCode === shop
    && moneyCents(plan.confirmedSales.salesTotal) === plan.targetCents
    && alignedDays(plan, datesInRange(from, through)) && alignedRows(plan);
  return {
    shop, from, through, expected, actual,
    rules: !actual || !plan.productInsightsMatchVersion ? 'unverified'
      : actual === expected && sameVersion ? 'same' : 'different',
    productLines: productLines.length, distinctLabels, otherWarnings: plan.issues.length - productLines.length,
    copyReady: Boolean(ready),
  };
}

if (require.main === module) {
  try {
    const [, , file, shop, from, through] = process.argv;
    const result = checkCopyRelease(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')), shop, from, through);
    console.log(JSON.stringify(result, null, 2));
    if (result.rules !== 'same') process.exitCode = 2;
    else if (!result.copyReady) process.exitCode = 3;
  } catch {
    console.error('Expected a Copy Table JSON file, shop code, start date and end date for the same request.');
    process.exitCode = 1;
  }
}
module.exports = { checkCopyRelease };
