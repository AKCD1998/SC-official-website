const pool = require('../../../../db');
const { getTables } = require('../tables');
const { requireShopeeShopCode } = require('../services/shopeeShops');

async function listPaidOrdersForCopy({ shopCode, startDate, endDate }) {
  requireShopeeShopCode(shopCode);
  const tables = getTables();
  const { rows } = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (f.shop_code, f.order_number) f.*, s.source_filename, s.observed_at
      FROM ${tables.shopeeSalesOrderFacts} f
      JOIN ${tables.shopeeSalesSources} s USING (shop_code, source_sha256)
      WHERE f.shop_code = $1
      ORDER BY f.shop_code, f.order_number, s.observed_at DESC, f.source_sha256 ASC
    )
    SELECT * FROM latest
    WHERE paid_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Bangkok')
      AND paid_at < (($3::date::timestamp + INTERVAL '1 day') AT TIME ZONE 'Asia/Bangkok')
    ORDER BY paid_at, order_number
  `, [shopCode, startDate, endDate]);
  // Source items, including cancelled paid orders, are authoritative here.
  // Do not merge email products or apply the created-date summary's exclusions.
  return rows.map(mapSourceOrder);
}

function mapSourceOrder(row) {
  return { shopCode: row.shop_code, orderNumber: row.order_number,
    paidAt: row.paid_at, orderedAt: row.ordered_at, status: row.status, excluded: row.excluded,
    itemSubtotal: row.item_subtotal, sellerVoucher: row.seller_voucher,
    voucherCodes: row.voucher_codes,
    shopeeProductDiscount: row.shopee_product_discount, items: row.items, lineFinancials: row.source_line_components,
    sourceRows: row.source_rows, sourceSha256: row.source_sha256,
    sourceFilename: row.source_filename, observedAt: row.observed_at };
}

async function findSourceOrderForCopy({ shopCode, orderNumber }, client = pool) {
  requireShopeeShopCode(shopCode);
  const tables = getTables();
  const { rows: [row] } = await client.query(`
    SELECT f.*, s.source_filename, s.observed_at
    FROM ${tables.shopeeSalesOrderFacts} f
    JOIN ${tables.shopeeSalesSources} s USING (shop_code, source_sha256)
    WHERE f.shop_code = $1 AND f.order_number = $2
    ORDER BY s.observed_at DESC, f.source_sha256 ASC
    LIMIT 1
  `, [shopCode, orderNumber]);
  return row ? mapSourceOrder(row) : null;
}

// Load source orders AND the private correction ledger in one statement so
// selector and builder see the same snapshot. Fetch both sides of a correction,
// including orders now paid outside the range, to detect drift or missing facts.
async function getOrdersForCopyCohort({ shopCode, startDate, endDate }) {
  requireShopeeShopCode(shopCode);
  const tables = getTables();
  const { rows } = await pool.query(`
    WITH corrections AS (
      SELECT * FROM ${tables.shopeeCopyBusinessDates}
      WHERE shop_code = $1 AND enabled
        AND (business_date BETWEEN $2::date AND $3::date
          OR paid_business_date BETWEEN $2::date AND $3::date)
    ), allocations AS (
      SELECT * FROM ${tables.shopeeCopyLineEvidence}
      WHERE shop_code = $1 AND enabled
        AND (business_date BETWEEN $2::date AND $3::date
          OR paid_business_date BETWEEN $2::date AND $3::date)
    ), latest AS (
      SELECT DISTINCT ON (f.shop_code, f.order_number) f.*, s.source_filename, s.observed_at
      FROM ${tables.shopeeSalesOrderFacts} f
      JOIN ${tables.shopeeSalesSources} s USING (shop_code, source_sha256)
      WHERE f.shop_code = $1
      ORDER BY f.shop_code, f.order_number, s.observed_at DESC, f.source_sha256 ASC
    ), candidates AS (
      SELECT * FROM latest
      WHERE (paid_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Bangkok')
        AND paid_at < (($3::date::timestamp + INTERVAL '1 day') AT TIME ZONE 'Asia/Bangkok'))
        OR order_number IN (SELECT order_number FROM corrections)
        OR order_number IN (SELECT order_number FROM allocations)
    ), history AS (
      SELECT f.shop_code, f.order_number, f.paid_at, f.ordered_at, f.status, f.excluded,
        f.item_subtotal, f.seller_voucher, f.shopee_product_discount, f.voucher_codes,
        f.items, f.source_rows, f.source_sha256, s.source_filename, s.observed_at
      FROM ${tables.shopeeSalesOrderFacts} f
      JOIN ${tables.shopeeSalesSources} s USING (shop_code, source_sha256)
      -- Copy history is used only by resolveCopySellerVoucher, whose entry
      -- gate is a cancelled latest snapshot with seller voucher zero. Keep
      -- EVERY historical snapshot for those orders, including earlier paid
      -- ones; other candidates never consult history. Avoid serializing the
      -- same product arrays across all rolling exports for a month-long copy.
      WHERE f.shop_code = $1 AND f.order_number IN (
        SELECT order_number FROM candidates WHERE excluded AND seller_voucher = 0
      )
    )
    SELECT COALESCE((SELECT jsonb_agg(to_jsonb(candidates) ORDER BY paid_at, order_number)
      FROM candidates), '[]'::jsonb) AS orders,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'shopCode', shop_code, 'orderNumber', order_number,
        'paidBusinessDate', to_char(paid_business_date, 'YYYY-MM-DD'),
        'businessDate', to_char(business_date, 'YYYY-MM-DD'),
        'sourceFactFingerprint', source_fact_fingerprint, 'evidence', evidence,
        'verifiedBy', verified_by, 'verifiedAt', verified_at, 'enabled', enabled
      ) ORDER BY order_number) FROM corrections), '[]'::jsonb) AS corrections,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'shopCode', shop_code, 'orderNumber', order_number,
        'paidBusinessDate', to_char(paid_business_date, 'YYYY-MM-DD'),
        'businessDate', to_char(business_date, 'YYYY-MM-DD'),
        'sourceFactFingerprint', source_fact_fingerprint, 'lineFinancials', line_financials,
        'evidence', evidence, 'verifiedBy', verified_by, 'verifiedAt', verified_at, 'enabled', enabled
      ) ORDER BY order_number) FROM allocations), '[]'::jsonb) AS allocations,
      COALESCE((SELECT jsonb_agg(to_jsonb(history) ORDER BY observed_at, source_sha256)
        FROM history), '[]'::jsonb) AS history,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'shopCode', shop_code, 'voucherId', voucher_id, 'voucherName', voucher_name,
        'validFrom', valid_from, 'validTo', valid_to, 'discountRate', discount_rate,
        'maxDiscount', max_discount, 'minSpend', min_spend, 'appliesToAllProducts', applies_to_all_products,
        'sourceUrl', source_url, 'sourceObservedAt', source_observed_at,
        'sourceObservedPrecision', source_observed_precision, 'sourceNotes', source_notes,
        'recordedBy', recorded_by, 'recordedAt', recorded_at
      ) ORDER BY voucher_id) FROM ${tables.shopeeSellerVoucherEvidence} WHERE shop_code = $1), '[]'::jsonb) AS campaigns,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'shopCode', shop_code, 'policyKey', policy_key, 'policy', policy, 'approval', approval,
        'approvedBy', approved_by, 'approvedAt', approved_at, 'enabled', enabled
      ) ORDER BY policy_key) FROM ${tables.shopeeCopyAllocationPolicies} WHERE shop_code = $1 AND enabled), '[]'::jsonb) AS policies
  `, [shopCode, startDate, endDate]);
  return { orders: rows[0].orders.map(mapSourceOrder), businessDateCorrections: rows[0].corrections,
    lineFinancialEvidence: rows[0].allocations,
    orderSnapshots: (rows[0].history || []).map(mapSourceOrder),
    sellerVoucherEvidence: rows[0].campaigns || [], allocationPolicies: rows[0].policies || [] };
}

async function listCopyProductInsights({ shopCode, dates }, client = pool) {
  requireShopeeShopCode(shopCode);
  if (!dates.length) return [];
  const tables = getTables();
  const { rows } = await client.query(`
    WITH daily_sources AS (
      SELECT DISTINCT ON (start_date) start_date, source_sha256, source_filename, observed_at
      FROM ${tables.shopeeOfficialDocumentSources}
      WHERE shop_code = $1 AND report_type = 'business-insights-products'
        AND start_date = ANY($2::date[]) AND end_date = start_date
        AND (observed_at AT TIME ZONE 'Asia/Bangkok')::date = start_date + 1
      ORDER BY start_date, observed_at, source_sha256
    )
    SELECT $1::text AS "shopCode", to_char(ds.start_date, 'YYYY-MM-DD') AS "reportDate",
      ds.source_sha256 AS "sourceSha256", ds.source_filename AS "sourceFilename",
      ds.observed_at AS "observedAt", f.source_row AS "sourceRow",
      f.listing_id AS "listingId", f.variation_id AS "variationId",
      f.product_row->>'title' AS title, f.product_row->>'variationName' AS "variationName",
      f.product_row->>'sellerSku' AS "sellerSku",
      CASE WHEN catalog.source_sha256 IS NOT NULL THEN jsonb_build_object(
        'captureDate', catalog.capture_date, 'captureSha256', catalog.source_sha256,
        'title', cv.title, 'variationName', cv.variation_name, 'sellerSku', cv.seller_sku, 'gtin', cv.gtin,
        'sourceSha256', cv.source_sha256, 'sourceRow', cv.source_row
      ) END AS catalog
    FROM daily_sources ds
    JOIN ${tables.shopeeProductInsightsFacts} f ON f.shop_code = $1 AND f.source_sha256 = ds.source_sha256
    LEFT JOIN ${tables.shopeeCatalogGtinCaptures} catalog
      ON catalog.shop_code = $1 AND catalog.capture_date = ds.start_date + 1
    LEFT JOIN ${tables.shopeeCatalogGtinVersions} cv
      ON cv.shop_code = catalog.shop_code AND cv.listing_id = f.listing_id AND cv.variation_id = f.variation_id
      AND cv.valid_from <= catalog.capture_date AND (cv.valid_until IS NULL OR cv.valid_until > catalog.capture_date)
    WHERE f.variation_id IS NOT NULL
  `, [shopCode, dates]);
  return rows;
}

module.exports = { listPaidOrdersForCopy, findSourceOrderForCopy, getOrdersForCopyCohort, listCopyProductInsights };
