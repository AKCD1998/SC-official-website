const { createHash } = require('node:crypto');
const pool = require('../../../../db');
const { getTables } = require('../tables');
const { badRequest, conflict, forbidden, notFound } = require('../errors');
const { normalizeShopeeOrderNumber } = require('../shopeeOrderValidation');
const { readPackingTrackingCell, readSalesSourceBuffer } = require('../services/shopeeSalesSourceService');
const { getJob, loadOriginal } = require('../services/shopeeDocumentFileService');
const { savePackingReferences } = require('../db/shopeeSalesSourceRepository');
const { enrichOrderStockDisplay } = require('../services/shopeeOrderStockDisplay');
const { packingLines, replayPackingScans } = require('../services/shopeePackingScan');
const { readPackingSnapshot, applyPackingSnapshot } = require('../services/shopeePackingIntraday');

const shop = 'sc-drug-store';
const PAGE_SIZE = 30;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function latestQueue(tables, extraPredicate = '') {
  return `
    WITH daily AS (
      SELECT DISTINCT ON (f.order_number)
        f.order_number, f.source_sha256, NULL::text AS intraday_source_sha256, f.ordered_at,
        f.status ~ '^ที่ต้องจัดส่ง($|[[:space:]])' AND NOT f.excluded AS eligible,
        f.items, s.observed_at, r.tracking_number
      FROM ${tables.shopeeSalesOrderFacts} f
      JOIN ${tables.shopeeSalesSources} s USING (shop_code, source_sha256)
      LEFT JOIN ${tables.shopeePackingReferences} r USING (shop_code, source_sha256, order_number)
      WHERE f.shop_code = $1 AND f.ordered_at >= now() - interval '31 days' ${extraPredicate}
      ORDER BY f.order_number, s.observed_at DESC, f.source_sha256
    ), latest AS (
      SELECT DISTINCT ON (order_number) *
      FROM (
        SELECT * FROM daily
        UNION ALL
        SELECT f.order_number, NULL::text, f.source_sha256, f.ordered_at,
               f.eligible, f.items, f.observed_at, f.tracking_number
        FROM ${tables.shopeePackingIntradayOrders} f
        WHERE f.shop_code = $1 AND f.ordered_at >= now() - interval '31 days' ${extraPredicate}
      ) sources
      ORDER BY order_number, observed_at DESC, intraday_source_sha256 ASC NULLS FIRST
    ), queue AS (
      SELECT a.*, c.checked_at, t.checked_at AS trial_at
      FROM latest a
      LEFT JOIN ${tables.shopeeLiveOrders} l ON (l.shop_code,l.order_number) = ($1,a.order_number)
      LEFT JOIN ${tables.shopeeOrders} o ON (o.shop_code,o.order_number) = ($1,a.order_number)
      LEFT JOIN ${tables.shopeePackingChecks} c
        ON (c.shop_code,c.order_number,c.kind) = ($1,a.order_number,'pack')
      LEFT JOIN ${tables.shopeePackingChecks} t
        ON (t.shop_code,t.order_number,t.kind) = ($1,a.order_number,'label_trial')
      WHERE a.eligible
        AND NOT (
          COALESCE((l.snapshot->'fulfillment'->>'observedAt')::timestamptz >= a.observed_at, false)
          AND COALESCE(l.snapshot->'fulfillment'->>'value','to_ship') <> 'to_ship'
        )
        AND NOT (
          COALESCE((l.snapshot->'refund'->>'observedAt')::timestamptz >= a.observed_at, false)
          AND COALESCE(l.snapshot->'refund'->>'value','') IN ('requested','refunded','cancel_requested')
        )
        AND NOT (COALESCE(o.current_status,'')='order_cancelled' AND COALESCE(o.last_event_at >= a.observed_at,false))
    )
  `;
}

function publicOrder(row) {
  return { shopCode: shop, shopName: 'SC Drug Store', orderNumber: row.order_number,
    observedAt: row.observed_at, intraday: Boolean(row.intraday_source_sha256),
    trackingAvailable: Boolean(row.tracking_number),
    checkedAt: row.checked_at, trialAt: row.trial_at };
}

function parseOrderNumber(value) {
  const number = normalizeShopeeOrderNumber(value);
  if (!number) throw badRequest('หมายเลขคำสั่งซื้อไม่ถูกต้อง');
  return number;
}

function packingSearch(query) {
  const search = String(query?.orderNumber || '').trim().toUpperCase();
  const page = Number(query?.page || 1);
  if (!/^[A-Z0-9]{0,40}$/u.test(search) || !Number.isInteger(page) || page < 1 || page > 1000) {
    throw badRequest('ตัวกรองคิวแพ็กไม่ถูกต้อง');
  }
  return { search, page, offset: (page - 1) * PAGE_SIZE };
}

async function listPackingOrders(req, res) {
  const { search, page, offset } = packingSearch(req.query);
  const tables = getTables();
  const { rows } = await pool.query(
    latestQueue(tables, "AND f.order_number LIKE $2 || '%'") +
      ' SELECT order_number,observed_at,intraday_source_sha256,tracking_number,checked_at,trial_at FROM queue' +
      ' ORDER BY checked_at IS NOT NULL, ordered_at, order_number LIMIT $3 OFFSET $4',
    [shop, search, PAGE_SIZE + 1, offset],
  );
  res.set('Cache-Control', 'no-store').json({ orders: rows.slice(0, PAGE_SIZE).map(publicOrder),
    page, hasMore: rows.length > PAGE_SIZE });
}

async function listPackingChecks(req, res) {
  const { search, page, offset } = packingSearch(req.query);
  const { shopeePackingChecks } = getTables();
  const { rows } = await pool.query(`
    SELECT order_number AS "orderNumber", kind, lines, intraday_source_sha256 IS NOT NULL AS intraday,
           checked_at AS "checkedAt", checked_by AS "checkedBy"
    FROM ${shopeePackingChecks}
    WHERE shop_code=$1 AND order_number LIKE $2 || '%'
    ORDER BY checked_at DESC, order_number, kind LIMIT $3 OFFSET $4
  `, [shop, search, PAGE_SIZE + 1, offset]);
  res.set('Cache-Control', 'no-store').json({
    checks: rows.slice(0, PAGE_SIZE), page, hasMore: rows.length > PAGE_SIZE,
  });
}

async function readOrder(client, tables, number) {
  const { rows } = await client.query(latestQueue(tables, 'AND f.order_number = $2') + ' SELECT * FROM queue', [shop, number]);
  if (!rows.length) throw notFound('ไม่พบออเดอร์ในคิวแพ็กของ SC Drug Store');
  return rows[0];
}

async function physicalLines(row) {
  const [order] = await enrichOrderStockDisplay([{ shopCode: shop, items: row.items }]);
  return packingLines(order.items);
}

const rowSource = row => row.intraday_source_sha256 || row.source_sha256;

async function getPackingOrder(req, res) {
  const row = await readOrder(pool, getTables(), parseOrderNumber(req.params.orderNumber));
  const lines = await physicalLines(row);
  res.set('Cache-Control', 'no-store').json({
    ...publicOrder(row), lines, version: digest([rowSource(row), row.tracking_number, lines]),
    labelVersion: digest([rowSource(row), row.tracking_number]),
    sourceLines: row.items.map(({ name, variant, quantity }) => ({ name, variant, quantity })),
  });
}

async function validateLabel(client, tables, row, label) {
  const code = readPackingTrackingCell(label);
  if (!code) throw badRequest('อ่านรหัสใบปะหน้าไม่ได้');
  if (!row.tracking_number) throw conflict('ไม่มีเลขติดตามพัสดุที่ยืนยันได้สำหรับออเดอร์นี้');
  if (row.tracking_number !== code) throw conflict('ใบปะหน้าไม่ตรงกับออเดอร์ที่เลือก');
  const { rows } = await client.query(latestQueue(tables, `AND f.order_number IN (
    SELECT order_number FROM ${tables.shopeePackingReferences} WHERE shop_code=$1 AND tracking_number=$2
    UNION
    SELECT order_number FROM ${tables.shopeePackingIntradayOrders} WHERE shop_code=$1 AND tracking_number=$2
  )`) +
    ' SELECT order_number FROM queue WHERE tracking_number=$2 LIMIT 2', [shop, code]);
  if (rows.length !== 1 || rows[0].order_number !== row.order_number) {
    throw conflict('เลขติดตามพัสดุตรงกับหลายออเดอร์ในคิว');
  }
}

async function verifyPackingLabel(req, res) {
  const tables = getTables();
  const row = await readOrder(pool, tables, parseOrderNumber(req.params.orderNumber));
  await validateLabel(pool, tables, row, req.body?.label);
  res.set('Cache-Control', 'no-store').json({ verified: true, orderNumber: row.order_number });
}

function requirePackingAdmin(req, _res, next) {
  if (req.appRole !== 'admin' || !req.appActor || req.appActor.length > 200) {
    return next(forbidden('เฉพาะผู้ดูแลระบบเท่านั้น'));
  }
  return next();
}

async function uploadPackingSnapshot(req, res) {
  const source = await readPackingSnapshot({ file: req.file, observedAt: req.body?.observedAt });
  const receipt = await applyPackingSnapshot(source, req.appActor);
  res.set('Cache-Control', 'no-store').json(receipt);
}

async function refreshPackingReferences(_req, res) {
  const tables = getTables();
  const { rows: [latest] } = await pool.query(`
    SELECT job_id FROM ${tables.shopeeSalesIngestJobs}
    WHERE shop_code=$1 AND report_type='orders'
    ORDER BY observed_at DESC, imported_at DESC, job_id DESC LIMIT 1
  `, [shop]);
  if (!latest) throw notFound('ยังไม่มีรายงาน All Orders ของ SC Drug Store ในคลัง');
  const job = await getJob(latest.job_id);
  const original = await loadOriginal(job);
  const source = await readSalesSourceBuffer(original.buffer, {
    shopCode: shop, sourceFilename: original.filename, sourceSha256: job.sourceSha256, observedAt: job.observedAt,
  });
  const parts = source.memberSources || [source];
  if (!source.facts.some(fact => Object.hasOwn(fact, 'packingTracking'))) {
    throw conflict('คอลัมน์ A และ O ในรายงานล่าสุดไม่ตรงกับรูปแบบตรวจแพ็ก');
  }
  const client = await pool.connect();
  let added = 0;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`shopee-sales-source:${shop}`]);
    // Foreign keys keep this replay tied to already-ingested originals. The
    // refresh fills packing references without rewriting sales facts.
    for (const part of parts) added += await savePackingReferences(client, tables, part);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23503') throw conflict('ไฟล์ต้นฉบับไม่ตรงกับรายงานที่นำเข้าแล้ว');
    throw error;
  } finally {
    client.release();
  }
  res.set('Cache-Control', 'no-store').json({ added, observedAt: source.observedAt });
}

async function savePackingCheck(req, res) {
  const actor = String(req.appActor || '').trim();
  if (!actor || actor.length > 200) throw forbidden('ต้องเข้าสู่ระบบด้วยบัญชีพนักงาน');
  const number = parseOrderNumber(req.params.orderNumber);
  const { label, version, scans, kind } = req.body || {};
  if (!['pack', 'label_trial'].includes(kind) || !/^[a-f0-9]{64}$/u.test(version || '')
    || (kind === 'label_trial' && scans !== undefined)) throw badRequest('ข้อมูลผลตรวจไม่ถูกต้อง');
  const tables = getTables();
  // Resolve physical units before taking a transaction connection. The read
  // uses the same pool and must finish even if other pack saves are queued.
  const before = kind === 'pack' ? await readOrder(pool, tables, number) : null;
  const lines = before ? await physicalLines(before) : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`shopee-sales-source:${shop}`]);
    const row = await readOrder(client, tables, number);
    await validateLabel(client, tables, row, label);
    const versionFields = [rowSource(row), row.tracking_number];
    if (kind === 'pack') versionFields.push(lines);
    if ((before && rowSource(before) !== rowSource(row)) || version !== digest(versionFields)) {
      throw conflict('ข้อมูลออเดอร์เปลี่ยนแล้ว · โหลดคิวใหม่ก่อนตรวจ');
    }
    const result = kind === 'label_trial' ? [] : replayPackingScans(lines, scans);
    if (!result) throw conflict('ต้องสแกนสินค้าให้ครบและตรงทุกหน่วยก่อนบันทึกผล');
    const evidence = digest([row.tracking_number, result]);
    await client.query(`
      INSERT INTO ${tables.shopeePackingChecks}
        (shop_code,order_number,kind,source_sha256,intraday_source_sha256,evidence_sha256,lines,checked_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
      ON CONFLICT (shop_code,order_number,kind) DO NOTHING
    `, [shop, number, kind, row.source_sha256, row.intraday_source_sha256, evidence, JSON.stringify(result), actor]);
    const { rows: [receipt] } = await client.query(`
      SELECT order_number AS "orderNumber", kind, lines, intraday_source_sha256 IS NOT NULL AS intraday,
        checked_at AS "checkedAt",
        checked_by AS "checkedBy", evidence_sha256 AS evidence
      FROM ${tables.shopeePackingChecks} WHERE shop_code=$1 AND order_number=$2 AND kind=$3
    `, [shop, number, kind]);
    if (!receipt || receipt.evidence !== evidence) throw conflict('ออเดอร์นี้มีผลตรวจที่บันทึกไว้แล้วและรายละเอียดต่างกัน');
    await client.query('COMMIT');
    const { evidence: _internal, ...visible } = receipt;
    res.set('Cache-Control', 'no-store').json(visible);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  listPackingOrders, getPackingOrder, verifyPackingLabel, savePackingCheck, refreshPackingReferences, listPackingChecks,
  uploadPackingSnapshot, requirePackingAdmin,
};
