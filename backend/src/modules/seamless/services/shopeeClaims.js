const pool = require("../../../../db");
const { readSchemaName } = require("../config");
const { quoteIdentifier } = require("../tables");
const { badRequest, conflict, notFound } = require("../errors");
const { findSourceOrderForCopy } = require("../db/shopeeAdaSmartCopyRepository");
const { SHOP, readOrderNumber, orderEvidence, buildClaimReview } = require("./shopeeClaimManagement");
const { SHOPEE_SHOP_PROFILES } = require("./shopeeShops");

const statuses = ["เปิดเคส", "เช็กก่อนคีย์", "รอตรวจการคีย์", "รอลูกค้าตอบ", "รอรับคืน", "กำลังดำเนินการ", "ปิดแล้ว"];
const kinds = ["ส่งผิดขนาด", "ส่งผิดสินค้า", "ส่งผิดรุ่น", "ส่งเกิน", "ส่งขาด", "รับคืน", "ตรวจสอบ SKU / จำนวน", "อื่น ๆ"];
const schema = quoteIdentifier(readSchemaName(), "schema");
const cases = `${schema}.shopee_claims`;
const events = `${schema}.shopee_claim_events`;
const caseFields = `id, to_char(claim_date, 'YYYY-MM-DD') AS date, kind, product,
  order_ref AS "orderRef", summary, status, next_task AS task`;
const itemFields = 'ordered_item AS "orderedItem", sent_item AS "sentItem", additional_items AS "additionalItems"';
const costTotal = `(SELECT SUM(e.handling_cost_cents) FROM ${events} e WHERE e.claim_id = c.id)
  AS "handlingCostCents"`;

function handlingCost(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw badRequest("ค่าใช้จ่ายต้องเป็นตัวเลขตั้งแต่ 0 บาท ทศนิยมไม่เกิน 2 ตำแหน่ง");
  }
  const input = String(value).trim();
  if (!input) return null;
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(input)) {
    throw badRequest("ค่าใช้จ่ายต้องอยู่ระหว่าง 0 ถึง 9,999,999.99 บาท ทศนิยมไม่เกิน 2 ตำแหน่ง");
  }
  const [baht, fraction = ""] = input.split(".");
  return Number(baht) * 100 + Number(fraction.padEnd(2, "0"));
}

function text(value, label, limit, required = false) {
  if (value == null && !required) return "";
  if (typeof value !== "string" || value.length > limit || value.includes("\u0000") || (required && !value.trim())) {
    throw badRequest(`กรุณาตรวจช่อง${label} (สูงสุด ${limit} ตัวอักษร)`);
  }
  return value.trim();
}

function date(value) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
    throw badRequest("กรุณาระบุวันที่ให้ถูกต้อง");
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw badRequest("กรุณาระบุวันที่ให้ถูกต้อง");
  }
  return value;
}

function caseId(value) {
  if (!/^CS-\d{3,10}$/.test(value)) throw notFound("ไม่พบเคสนี้");
  const id = Number(value.slice(3));
  if (id < 1 || id > 2147483647) throw notFound("ไม่พบเคสนี้");
  return id;
}

function formatCaseId(id) {
  return `CS-${String(id).padStart(3, "0")}`;
}

function toCase({ additionalItems = [], ...row }) {
  return {
    ...row,
    id: formatCaseId(row.id),
    handlingCostCents: row.handlingCostCents == null ? null : Number(row.handlingCostCents),
    claimItems: [{ orderedItem: row.orderedItem || { name: row.product }, sentItem: row.sentItem || null }, ...additionalItems],
  };
}

function claimItem(value, nameLimit = 240) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw badRequest("กรุณาตรวจข้อมูลสินค้า");
  const name = text(value.name, "ชื่อสินค้า", nameLimit, true);
  const companyCode = text(value.companyCode, "รหัส IC", 64);
  const barcode = text(value.barcode, "บาร์โค้ด", 64);
  const packaging = text(value.packaging, "แพ็กหรือหน่วยสินค้า", 120);
  return { name, companyCode, barcode, packaging };
}

function readClaimItems(value) {
  if (!Array.isArray(value) || value.length === 0) throw badRequest("กรุณาเพิ่มสินค้าที่เคลมอย่างน้อย 1 รายการ");
  return value.map((item) => {
    if (!item?.orderedItem || typeof item !== "object" || Array.isArray(item)) {
      throw badRequest("กรุณาระบุสินค้าที่ลูกค้าสั่งทุกรายการ");
    }
    const { orderLine, affectedQuantity } = item.orderedItem;
    const orderedItem = claimItem(item.orderedItem, orderLine == null ? 240 : 500);
    if (orderLine != null) orderedItem.orderLine = orderLine;
    if (affectedQuantity != null) {
      if (orderLine == null || !Number.isSafeInteger(affectedQuantity) || affectedQuantity < 1) {
        throw badRequest("จำนวนที่เคลมของสินค้าในออเดอร์ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป");
      }
      orderedItem.affectedQuantity = affectedQuantity;
    }
    return { orderedItem, sentItem: claimItem(item.sentItem) };
  });
}

async function transaction(run) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await run(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function listCases() {
  const { rows } = await pool.query(`SELECT ${caseFields}, ${itemFields}, ${costTotal} FROM ${cases} c
    ORDER BY (status = 'ปิดแล้ว'), updated_at DESC, id DESC`);
  return rows.map(toCase);
}

async function findCaseIdsByCustomerName(query) {
  const name = text(query, "ชื่อลูกค้า", 160, true);
  const { rows } = await pool.query(`SELECT id FROM ${cases}
    WHERE strpos(lower(customer_name), lower($1)) > 0`, [name]);
  return rows.map(({ id }) => formatCaseId(id));
}

async function detail(code) {
  const { rows } = await pool.query(`SELECT ${caseFields}, ${itemFields}, ${costTotal}, customer_name AS "customerName", original_notes AS notes,
    (SELECT COALESCE(json_agg(json_build_object(
      'id', e.id, 'date', to_char(e.event_date, 'YYYY-MM-DD'), 'time', left(e.event_time::text, 5),
      'title', e.title, 'result', e.result, 'status', e.status, 'task', e.next_task, 'actor', e.actor,
      'handlingCostCents', e.handling_cost_cents, 'review', e.review
    ) ORDER BY e.event_date ASC NULLS LAST, e.event_time ASC NULLS FIRST, e.id), '[]'::json)
    FROM ${events} e WHERE e.claim_id = c.id) AS events
    FROM ${cases} c WHERE id = $1`, [caseId(code)]);
  if (!rows.length) throw notFound("ไม่พบเคสนี้");
  return toCase(rows[0]);
}

async function recordEvent(client, id, { day, time = null, title, result, status, task, actor, handlingCostCents, review = null }) {
  try {
    await client.query(`INSERT INTO ${events}
      (claim_id, event_date, event_time, title, result, status, next_task, actor, handling_cost_cents, review)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, day, time, title, result, status || null, task, actor, handlingCostCents, review]);
  } catch (error) {
    if (error.code === "23505" && error.constraint === "shopee_claim_events_review_operation_idx") {
      throw conflict("เหตุการณ์นี้มีผลตรวจแล้ว เปิดประวัติการจัดการก่อนเตรียมไฟล์ซ้ำ");
    }
    throw error;
  }
}

async function findCaseForReview(code, client = pool, lock = false) {
  const { rows: [row] } = await client.query(`SELECT ${caseFields} FROM ${cases}
    WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [caseId(code)]);
  if (!row) throw notFound("ไม่พบเคสนี้");
  return toCase(row);
}

async function claimSourceOrder(claim, value, client = pool) {
  const orderNumber = readOrderNumber(value || claim.orderRef);
  if (claim.orderRef && readOrderNumber(claim.orderRef) !== orderNumber) {
    throw badRequest("เลขออเดอร์ขัดกับทะเบียนเคลม");
  }
  const order = await findSourceOrderForCopy({ shopCode: SHOP, orderNumber }, client);
  if (!order) throw notFound("ไม่พบออเดอร์ใน All Orders ของ SC Drug Store");
  return order;
}

async function getCaseOrderEvidence(code, orderRef) {
  return orderEvidence(await claimSourceOrder(await findCaseForReview(code), orderRef));
}

async function getClaimOrderProducts(orderRef) {
  const orderNumber = readOrderNumber(orderRef);
  const matches = (await Promise.all(Object.keys(SHOPEE_SHOP_PROFILES).map((shopCode) =>
    findSourceOrderForCopy({ shopCode, orderNumber }),
  ))).filter(Boolean);
  if (matches.length > 1) throw conflict("พบเลขออเดอร์นี้มากกว่าหนึ่งร้าน กรุณาตรวจสอบก่อนเลือกสินค้า");
  const order = orderEvidence(matches[0]);
  if (!order) return { orderNumber, shopName: null, products: [] };
  return {
    orderNumber,
    shopName: SHOPEE_SHOP_PROFILES[order.shopCode].displayName,
    products: order.lines.map(({ name, row, option, quantity, skuReference }, index) => ({
      name,
      orderLine: { shopCode: order.shopCode, orderNumber, sourceHash: order.sourceHash, index, row, option, quantity, skuReference },
    })),
  };
}

function bindClaimOrderLines(items, sourceProducts) {
  const selected = new Set();
  for (const { orderedItem } of items) {
    const ref = orderedItem?.orderLine;
    if (ref == null) continue;
    const source = sourceProducts.find(({ orderLine }) => orderLine
      && orderLine.shopCode === ref.shopCode && orderLine.orderNumber === ref.orderNumber
      && orderLine.sourceHash === ref.sourceHash && orderLine.index === ref.index);
    if (!source) throw conflict("ข้อมูลสินค้าในออเดอร์เปลี่ยนหรือไม่ตรงกับเคส กรุณาค้นหาและเลือกสินค้าใหม่");
    if (selected.has(source)) throw badRequest("เลือกสินค้าบรรทัดเดิมในออเดอร์ซ้ำ");
    selected.add(source);
    orderedItem.name = source.name;
    orderedItem.orderLine = source.orderLine;
    if (orderedItem.affectedQuantity == null && source.affectedQuantity != null) {
      orderedItem.affectedQuantity = source.affectedQuantity;
    }
  }
}

async function prepareEventReview(claim, review, client) {
  if (!review || typeof review !== "object" || Array.isArray(review)) {
    throw badRequest("กรุณาตรวจข้อมูลหลักฐานเคลม");
  }
  const order = await claimSourceOrder(claim, review.orderRef, client);
  return buildClaimReview(review, claim, order);
}

async function previewCaseReview(code, review) {
  return prepareEventReview(await findCaseForReview(code), review);
}

async function getEventReview(code, eventId) {
  if (!/^\d{1,10}$/u.test(eventId) || Number(eventId) < 1 || Number(eventId) > 2147483647) {
    throw notFound("ไม่พบผลตรวจนี้");
  }
  const { rows: [row] } = await pool.query(`SELECT review FROM ${events}
    WHERE claim_id = $1 AND id = $2 AND review IS NOT NULL`, [caseId(code), Number(eventId)]);
  if (!row) throw notFound("ไม่พบผลตรวจนี้");
  return row.review;
}

async function createCase(input = {}, actor = "") {
  const { kind, status } = input;
  if (!kinds.includes(kind) || !statuses.includes(status)) throw badRequest("กรุณาเลือกประเภทปัญหาและสถานะ");
  const day = date(input.date);
  const handlingCostCents = handlingCost(input.costBaht);
  const items = Object.hasOwn(input, "claimItems")
    ? readClaimItems(input.claimItems)
    : [{ orderedItem: claimItem(input.orderedItem), sentItem: claimItem(input.sentItem) }];
  const customerName = text(input.customerName, "ชื่อลูกค้า", 160);
  let orderRef = text(input.orderRef, "เลขออเดอร์", 80);
  const summary = text(input.summary, "สิ่งที่เกิดขึ้น", 3000, true);
  const task = text(input.task, "งานถัดไป", 500, true);
  if (items.some(({ orderedItem }) => orderedItem?.orderLine != null)) {
    const order = await getClaimOrderProducts(orderRef);
    bindClaimOrderLines(items, order.products);
    orderRef = order.orderNumber;
  }
  const [{ orderedItem, sentItem }, ...additionalItems] = items;
  const product = orderedItem?.name || text(input.product, "สินค้า", 240, true);
  return transaction(async (client) => {
    const { rows: [row] } = await client.query(`INSERT INTO ${cases}
      (claim_date, kind, product, order_ref, summary, status, next_task, customer_name, ordered_item, sent_item, additional_items)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) RETURNING ${caseFields}, ${itemFields}`,
    [day, kind, product, orderRef, summary, status, task, customerName, orderedItem, sentItem, JSON.stringify(additionalItems)]);
    await recordEvent(client, row.id, { day, title: "เปิดเคส", result: summary, status, task, actor, handlingCostCents });
    return toCase({ ...row, handlingCostCents });
  });
}

async function updateCaseDetails(code, input) {
  const id = caseId(code);
  const hasCustomer = Object.hasOwn(input, "customerName");
  const hasOrdered = Object.hasOwn(input, "orderedItem");
  const hasSent = Object.hasOwn(input, "sentItem");
  const hasItems = Object.hasOwn(input, "claimItems");
  if (!hasCustomer && !hasOrdered && !hasSent && !hasItems) throw badRequest("กรุณาระบุข้อมูลที่ต้องการแก้ไข");
  if (hasItems && (hasOrdered || hasSent)) throw badRequest("กรุณาส่งรายการสินค้าที่เคลมในรูปแบบเดียว");

  const customerName = hasCustomer ? text(input.customerName, "ชื่อลูกค้า", 160) : null;
  const items = hasItems
    ? readClaimItems(input.claimItems)
    : [{ orderedItem: hasOrdered ? claimItem(input.orderedItem) : null, sentItem: hasSent ? claimItem(input.sentItem) : null }];
  async function update(client) {
    const [{ orderedItem, sentItem }, ...additionalItems] = items;
    const { rows: [row] } = await client.query(`UPDATE ${cases} c
      SET customer_name = COALESCE($2, customer_name),
          ordered_item = CASE WHEN $3::boolean THEN $4::jsonb ELSE ordered_item END,
          sent_item = CASE WHEN $5::boolean THEN $6::jsonb ELSE sent_item END,
          additional_items = COALESCE($7::jsonb, additional_items),
          updated_at = now()
      WHERE id = $1 RETURNING ${caseFields}, ${itemFields}, ${costTotal}`,
    [id, customerName, hasOrdered || hasItems, orderedItem, hasSent || hasItems, sentItem,
      hasItems ? JSON.stringify(additionalItems) : null]);
    if (!row) throw notFound("ไม่พบเคสนี้");
    return toCase(row);
  }
  if (!items.some(({ orderedItem }) => orderedItem?.orderLine != null)) return update(pool);
  return transaction(async (client) => {
    const { rows: [current] } = await client.query(`SELECT ${itemFields} FROM ${cases} WHERE id = $1 FOR UPDATE`, [id]);
    if (!current) throw notFound("ไม่พบเคสนี้");
    const savedProducts = [current.orderedItem, ...current.additionalItems.map(({ orderedItem }) => orderedItem)].filter(Boolean);
    bindClaimOrderLines(items, savedProducts);
    return update(client);
  });
}

async function appendEvent(code, input = {}, actor = "") {
  const id = caseId(code);
  const day = date(input.date);
  const handlingCostCents = handlingCost(input.costBaht);
  const time = text(input.time, "เวลา", 5);
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw badRequest("กรุณาตรวจเวลา");
  const title = text(input.title, "เหตุการณ์", 160, true);
  const result = text(input.result, "สิ่งที่ทำหรือผลที่ได้", 3000, true);
  const status = text(input.status, "สถานะ", 60);
  if (status && !statuses.includes(status)) throw badRequest("กรุณาตรวจสถานะ");
  const task = text(input.task, "งานถัดไป", 500);
  return transaction(async (client) => {
    const review = input.review == null ? null
      : await prepareEventReview(await findCaseForReview(code, client, true), input.review, client);
    const { rows: [row] } = await client.query(`UPDATE ${cases}
      SET status = COALESCE(NULLIF($2,''), status), next_task = COALESCE(NULLIF($3,''), next_task),
          order_ref = COALESCE(NULLIF(order_ref,''), $4, ''), updated_at = now()
      WHERE id = $1 RETURNING ${caseFields}, ${itemFields}`, [id, status, task, review?.source.orderNumber ?? null]);
    if (!row) throw notFound("ไม่พบเคสนี้");
    await recordEvent(client, id, { day, time: time || null, title, result, status, task: row.task, actor, handlingCostCents, review });
    const { rows: [total] } = await client.query(
      `SELECT SUM(handling_cost_cents) AS "handlingCostCents" FROM ${events} WHERE claim_id = $1`, [id],
    );
    return toCase({ ...row, ...total });
  });
}

module.exports = { listCases, findCaseIdsByCustomerName, detail, createCase, updateCaseDetails, appendEvent,
  getClaimOrderProducts, getCaseOrderEvidence, previewCaseReview, getEventReview };
