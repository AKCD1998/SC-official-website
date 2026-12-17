const { basename } = require('node:path');
const { unzipSync } = require('fflate');
const pool = require('../../../../db');
const { getTables } = require('../tables');
const { badRequest, conflict } = require('../errors');
const { readSalesSourceBuffer } = require('./shopeeSalesSourceService');

const PACKING_REPORT_MAX_BYTES = 20 * 1024 * 1024;
const shop = 'sc-drug-store';

function bangkokDay(value) {
  return new Date(value.getTime() + 7 * 3600_000).toISOString().slice(0, 10);
}

async function readPackingSnapshot({ file, observedAt, now = new Date() }) {
  const observed = new Date(observedAt);
  if (typeof observedAt !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|\+07:00)$/u.test(observedAt)
    || !Number.isFinite(observed.getTime()) || observed > now) {
    throw badRequest('ระบุวันและเวลาที่ออกรายงานตามเวลาไทย');
  }
  const sourceFilename = file?.originalname;
  if (!sourceFilename || basename(sourceFilename) !== sourceFilename || /[\\/]/u.test(sourceFilename)
    || !Buffer.isBuffer(file.buffer) || file.buffer.length > PACKING_REPORT_MAX_BYTES
    || !/^Order\.all\.\d{8}_\d{8}(?: ?\(\d+\))?\.(?:xlsx|zip)$/iu.test(sourceFilename)) {
    throw badRequest('ใช้ไฟล์ Order.all ต้นฉบับ (.zip หรือ .xlsx) ไม่เกิน 20 MB');
  }
  let source;
  try {
    if (sourceFilename.toLowerCase().endsWith('.xlsx')) {
      let expanded = 0;
      let entries = 0;
      unzipSync(new Uint8Array(file.buffer), { filter(entry) {
        expanded += entry.originalSize;
        if (++entries > 1000 || expanded > 80 * 1024 * 1024) throw new Error('Workbook exceeds packing limits');
        return false;
      } });
    }
    source = await readSalesSourceBuffer(file.buffer, {
      shopCode: shop, observedAt: observed.toISOString(), sourceFilename,
    });
  } catch {
    throw badRequest('อ่านไฟล์ All Orders ต้นฉบับไม่ได้ · ตรวจชื่อไฟล์ โครงสร้าง และเวลาที่ออกรายงาน');
  }
  if (source.endDate !== bangkokDay(observed)) {
    throw badRequest('วันสุดท้ายของรายงานรอบระหว่างวันต้องตรงกับวันที่ออกรายงาน');
  }
  if (!source.facts.length || source.facts.some(fact => !Object.hasOwn(fact, 'packingTracking'))) {
    throw badRequest('รายงานต้องมีหมายเลขคำสั่งซื้อคอลัมน์ A และเลขติดตามพัสดุคอลัมน์ O ทุกส่วน');
  }
  return source;
}

async function applyPackingSnapshot(source, actor) {
  const tables = getTables();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`shopee-sales-source:${shop}`]);
    const existing = await client.query(`
      SELECT observed_at FROM ${tables.shopeePackingIntradaySources}
      WHERE shop_code=$1 AND source_sha256=$2
    `, [shop, source.sourceSha256]);
    if (existing.rowCount) {
      await client.query('COMMIT');
      return { duplicate: true, observedAt: existing.rows[0].observed_at, queued: 0, tracked: 0 };
    }

    const ids = source.facts.map(fact => fact.orderNumber);
    const { rows: shops } = await client.query(`
      SELECT shop_code FROM ${tables.shopeeSalesOrderFacts}
      WHERE shop_code IN ('sc-drug-store','dr-morepen') AND order_number=ANY($1::text[])
      GROUP BY shop_code
    `, [ids]);
    if (shops.length !== 1 || shops[0].shop_code !== shop) {
      throw conflict('ยืนยันไม่ได้ว่าไฟล์นี้เป็น All Orders ของ SC Drug Store');
    }
    const clash = await client.query(`
      SELECT 1 FROM ${tables.shopeePackingIntradayOrders}
      WHERE shop_code=$1 AND observed_at=$2 AND order_number=ANY($3::text[]) LIMIT 1
    `, [shop, source.observedAt, ids]);
    if (clash.rowCount) throw conflict('พบไฟล์คนละชุดสำหรับออเดอร์เดียวกันในเวลาเดียวกัน');

    await client.query(`
      INSERT INTO ${tables.shopeePackingIntradaySources}
        (shop_code,source_sha256,source_filename,observed_at,loaded_by,order_count)
      VALUES ($1,$2,$3,$4,$5,$6)
    `, [shop, source.sourceSha256, source.sourceFilename, source.observedAt, actor, source.facts.length]);

    const rows = source.facts.map(fact => {
      const eligible = !fact.excluded && /^ที่ต้องจัดส่ง(?:$|\s)/u.test(fact.status);
      return { order_number: fact.orderNumber, ordered_at: fact.orderedAt, eligible,
        tracking_number: eligible ? fact.packingTracking : null,
        items: eligible ? fact.items.map(({ name, variant, quantity, copySourceIdentity }) =>
          ({ name, variant, quantity, copySourceIdentity })) : [] };
    });
    const updated = await client.query(`
      INSERT INTO ${tables.shopeePackingIntradayOrders} AS saved
        (shop_code,order_number,source_sha256,ordered_at,observed_at,eligible,tracking_number,items)
      SELECT $1,f.order_number,$2,f.ordered_at,$3,f.eligible,f.tracking_number,f.items
      FROM jsonb_to_recordset($4::jsonb) AS f(
        order_number text,ordered_at timestamptz,eligible boolean,tracking_number text,items jsonb)
      ON CONFLICT (shop_code,order_number) DO UPDATE SET
        source_sha256=excluded.source_sha256, ordered_at=excluded.ordered_at, observed_at=excluded.observed_at,
        eligible=excluded.eligible, tracking_number=excluded.tracking_number, items=excluded.items
      WHERE saved.observed_at < excluded.observed_at
      RETURNING eligible, tracking_number
    `, [shop, source.sourceSha256, source.observedAt, JSON.stringify(rows)]);
    await client.query('COMMIT');
    return { duplicate: false, observedAt: source.observedAt,
      queued: updated.rows.filter(row => row.eligible).length,
      tracked: updated.rows.filter(row => row.eligible && row.tracking_number).length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { PACKING_REPORT_MAX_BYTES, readPackingSnapshot, applyPackingSnapshot };
