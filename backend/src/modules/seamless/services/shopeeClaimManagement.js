const { createHash } = require("node:crypto");
const ExcelJS = require("exceljs");
const { badRequest, conflict } = require("../errors");

const SHOP = "sc-drug-store";
const BRANCH = "004";
const MAX_QUANTITY = 1000000;
const MAX_CENTS = 99999999999;
const CREDIT_SCHEMAS = ["sc-connect-004-credit-note/v1", "sc-connect-004-return-credit-note/v1"];
const SR = /^SR004\d{2}-\d{6}$/u;
const SKU = /^[A-Z0-9][A-Z0-9_.-]{0,63}$/u;
const UNIT = /^[A-Z0-9]{1,12}$/u;

function requireThat(check, message) {
  if (!check) throw badRequest(message);
}

function clean(value, label, limit = 200) {
  requireThat(typeof value === "string" && value.trim().length > 0 && value.length <= limit
    && !/[\u0000-\u001f\u007f]/u.test(value), label);
  return value.trim();
}

function identifier(value, pattern, label) {
  const id = clean(value, label, 80).toUpperCase();
  requireThat(pattern.test(id), label);
  return id;
}

function readOrderNumber(value) {
  return identifier(value, /^[A-Z0-9]{8,40}$/u, "ระบุเลขออเดอร์ Shopee ให้ถูกต้อง");
}

function quantity(value, label, min = 0) {
  const n = typeof value === "string" && /^\d{1,7}$/u.test(value) ? Number(value) : value;
  requireThat(Number.isSafeInteger(n) && n >= min && n <= MAX_QUANTITY, label);
  return n;
}

function baht(value, label) {
  requireThat(typeof value === "string" && /^\d{1,9}(?:\.\d{1,2})?$/u.test(value), label);
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

function money(value, label = "ยอดและ VAT ในหลักฐานใบเดิมไม่ครบ") {
  requireThat(value && Number.isSafeInteger(value.grossCents) && Number.isSafeInteger(value.vatCents)
    && value.grossCents >= 0 && value.grossCents <= MAX_CENTS
    && value.vatCents >= 0 && value.vatCents <= value.grossCents, label);
  return { grossCents: value.grossCents, vatCents: value.vatCents };
}

function covers(balance, used) {
  return balance.grossCents >= used.grossCents && balance.vatCents >= used.vatCents
    && balance.grossCents - balance.vatCents >= used.grossCents - used.vatCents;
}

function addMoney(a, b) {
  return { grossCents: a.grossCents + b.grossCents, vatCents: a.vatCents + b.vatCents };
}

function prorate(cents, count, total) {
  return Number((BigInt(cents) * BigInt(count) + BigInt(Math.floor(total / 2))) / BigInt(total));
}

function orderEvidence(order) {
  if (!order) return null;
  return {
    orderNumber: order.orderNumber, shopCode: order.shopCode, sourceHash: order.sourceSha256,
    sourceFilename: order.sourceFilename, observedAt: order.observedAt, paidAt: order.paidAt, status: order.status,
    lines: order.items.map((item, index) => ({
      row: order.sourceRows?.[index] ?? null,
      name: item.name, option: item.variant, quantity: item.quantity, price: item.unitPrice,
      netSale: order.lineFinancials?.[index]?.netSale ?? null,
      skuReference: item.copySourceIdentity?.sourceSku ?? null,
      identityConflict: item.copySourceIdentity?.invalid === true,
    })),
  };
}

function previousSale(input) {
  return {
    documentNumber: identifier(input.documentNumber, SR, "ระบุเลขใบ SR สาขา 004 ที่ตรวจแล้ว"),
    sequence: quantity(input.sequence, "ระบุลำดับบรรทัดในใบเดิม", 1),
    sku: identifier(input.sku, SKU, "ระบุรหัส IC/SKU ในใบเดิม"),
    unit: identifier(input.unit, UNIT, "ระบุรหัสหน่วย POS ในใบเดิม"),
    evidenceRef: clean(input.evidenceRef, "ระบุหลักฐานอ่านกลับใบเดิมและรายการที่เคยลง"),
    allocationRef: clean(input.allocationRef, "ระบุหลักฐานที่ผูกบรรทัดใบเดิมกับออเดอร์"),
    orderedPosQuantity: quantity(input.orderedPosQuantity, "ระบุจำนวนหน่วย POS ของออเดอร์ในใบเดิม", 1),
  };
}

function identifySource(line, originalSku) {
  requireThat(!line.identityConflict, "รหัสตัวเลือกใน All Orders ขัดกัน");
  const reference = line.skuReference?.toUpperCase();
  requireThat(!/^(?:IC-\d+|630\d+)$/u.test(reference || "") || reference === originalSku,
    "SKU ใน All Orders ขัดกับใบเดิม ตรวจตัวเลือกหรือการจัดสรรของชุดก่อน");
}

function confirmedPhysical(facts) {
  const shipped = quantity(facts.shipped, "ระบุจำนวนที่ส่งจริงในหน่วย POS", 1);
  const kept = quantity(facts.kept, "ยืนยันจำนวนที่ลูกค้าเก็บจริง");
  const returned = quantity(facts.returned, "ยืนยันจำนวนที่คลังรับจริง ใส่ 0 เมื่อยืนยันว่าไม่มีรับคืน");
  requireThat(shipped === kept + returned, "จำนวนที่ส่งต้องเท่ากับจำนวนที่ลูกค้าเก็บบวกจำนวนที่คลังรับจริง");
  return {
    shipmentRef: clean(facts.shipmentRef, "ระบุเลขพัสดุหรืออ้างอิงเหตุการณ์ส่ง"),
    sku: identifier(facts.sku, SKU, "ระบุรหัสสินค้าที่ส่งจริง"),
    unit: identifier(facts.unit, UNIT, "ระบุรหัสหน่วย POS ของสินค้าที่ส่งจริง"),
    shipped, kept, returned,
    keptRef: clean(facts.keptRef, "ระบุหลักฐานยืนยันว่าลูกค้าเก็บกี่หน่วย"),
    returnRef: clean(facts.returnRef, "ระบุหลักฐานรับคืนหรือหลักฐานยืนยันว่าไม่มีคืน"),
    warehouse: returned ? clean(facts.warehouse, "ระบุคลังที่รับคืนจริง", 30) : null,
  };
}

function priceRows(sku, count, total) {
  if (!count) return [];
  const low = Math.floor(total / count);
  const remainder = total % count;
  return [
    ...(remainder ? [{ sku, priceCents: low + 1, quantity: remainder }] : []),
    { sku, priceCents: low, quantity: count - remainder },
  ];
}

function stockOrSurplus(mode, input, line, physical, amount) {
  const original = previousSale(input.original || {});
  identifySource(line, original.sku);
  const sameItem = original.sku === physical.sku && original.unit === physical.unit;
  const paid = mode === "overage" && amount.grossCents > 0;
  const recorded = quantity(input.original.appliedQuantity, "ระบุจำนวนที่ลงเพิ่มแล้ว ใช้ 0 เมื่ออ่านกลับแล้วว่าไม่มี");
  const recordedGross = baht(input.original.appliedGross, "ระบุยอดเงินส่วนที่เคยลง ใช้ 0 เมื่อยืนยันแล้ว");
  const factor = quantity(input.original.posUnitsPerPack, "ระบุจำนวนหน่วย POS ต่อแพ็ก Shopee ตามหลักฐาน", 1);
  requireThat(line.quantity * factor === original.orderedPosQuantity,
    "จำนวนแพ็ก All Orders คูณหน่วยต่อแพ็กไม่เท่ากับจำนวนที่ผูกในใบเดิม");
  requireThat(input.original.quantityBasis === (paid ? "sales_document" : "stock_movement"),
    paid ? "ใช้รายการขายเพิ่มที่อ่านกลับเพื่อตรวจยอดลงซ้ำ" : "ใช้รายการเคลื่อนไหวคลังที่อ่านกลับเพื่อตรวจยอดตัดซ้ำ");
  requireThat(identifier(input.original.appliedSku, SKU, "ระบุ SKU ที่ตรวจยอดลงไว้แล้ว") === physical.sku
    && identifier(input.original.appliedUnit, UNIT, "ระบุหน่วย POS ที่ตรวจยอดลงไว้แล้ว") === physical.unit,
    "ยอดที่เคยลงต้องอ้าง SKU และหน่วยเดียวกับสินค้าที่ส่งจริง");
  requireThat(mode === "swap" ? original.sku !== physical.sku : sameItem,
    mode === "swap" ? "การส่งสลับต้องระบุ SKU คนละรหัสกับใบเดิม" : "ส่วนเกินต้องตรง SKU และหน่วยของใบเดิม");
  requireThat(mode !== "swap" || amount.grossCents === 0,
    "รายการส่งสลับที่มีเงินเพิ่มหรือคืนต้องแยกผลเงินออกจากงานตัดสต็อก");
  requireThat(paid || recordedGross === 0, "ยอดเงินในประวัติขัดกับงานตัดสต็อกอย่างเดียว");
  const keptForAction = mode === "swap" ? physical.kept : physical.kept - original.orderedPosQuantity;
  requireThat(keptForAction >= recorded, "จำนวนที่ลูกค้าเก็บหรือจำนวนที่เคยลงขัดกับใบเดิม");
  const remaining = keptForAction - recorded;
  let total;
  let unitPrice = null;
  if (paid) {
    total = amount.grossCents - recordedGross;
    requireThat(remaining ? total >= remaining : total === 0, "ยอดรับสุทธิและจำนวนหลังหักรายการเดิมไม่สอดคล้องกัน");
  } else {
    unitPrice = remaining || input.stockPrice ? baht(input.stockPrice, "ระบุราคาต่อหน่วยที่บัญชียืนยันสำหรับงานคลัง") : null;
    total = (unitPrice ?? 0) * remaining;
    requireThat(total <= MAX_CENTS, "มูลค่ารวมเกินขอบเขตของไฟล์");
  }
  return {
    original: { ...original, factor, appliedQuantity: recorded, appliedGrossCents: recordedGross,
      appliedSku: physical.sku, appliedUnit: physical.unit, quantityBasis: input.original.quantityBasis },
    rows: priceRows(physical.sku, remaining, total),
    sourceType: paid ? "ขายเพิ่ม" : "ตัดสต็อก",
    quantity: remaining, totalCents: total, stockUnitPriceCents: unitPrice,
  };
}

function credit(input, orderNumber, caseId, line, physical, amount) {
  const file = input.creditSource;
  const original = file?.readback;
  const documentNumber = identifier(file?.originalDocumentNumber, SR, "ใช้ไฟล์หลักฐานใบเดิม SC004 ที่ตรวจแล้ว");
  requireThat(CREDIT_SCHEMAS.includes(file.schemaVersion) && file.branchCode === BRANCH && file.shopCode === SHOP
    && file.orderNumber === orderNumber && file.caseId === caseId && original?.originalDocumentNumber === documentNumber
    && original.customerCode === "AR004-000118" && original.approvedActiveSale === true,
  "ไฟล์ใบเดิมต้องตรงเคส ร้าน ออเดอร์ ใบ SR ที่ใช้งานอยู่ และคู่ค้ารวม Shopee สาขา 004");
  requireThat(original.completePriorCreditReadback === true && original.caseLookupComplete === true
    && Object.hasOwn(original, "existingCase") && original.existingCase === null && Array.isArray(original.priorCredits),
  "ต้องมีประวัติใบลดหนี้ครบและยืนยันว่าเคสนี้ยังไม่มีใบลดหนี้เดิม");
  const sequence = quantity(input.creditSequence, "เลือกบรรทัดใบ SR ที่จะลด", 1);
  requireThat(Array.isArray(original.originalLines), "ไม่มีรายการบรรทัดในหลักฐานใบเดิม");
  const matches = original.originalLines.filter(row => row?.originalLine?.sequence === sequence);
  requireThat(matches.length === 1, "ลำดับบรรทัดใบเดิมไม่พบหรือพบซ้ำ");
  const sale = matches[0];
  const sku = identifier(sale.originalLine.sku, SKU, "SKU ในใบเดิมไม่ถูกต้อง");
  const unit = identifier(sale.originalLine.unitCode, UNIT, "หน่วย POS ในใบเดิมไม่ถูกต้อง");
  const allocation = sale.orderAllocation;
  requireThat(allocation?.orderNumber === orderNumber, "ใบเดิมยังไม่มีหลักฐานจัดสรรบรรทัดนี้ให้กับออเดอร์");
  identifySource(line, sku);
  const allocationRef = clean(allocation.evidenceRef, "ใบเดิมขาดหลักฐานจัดสรรตามออเดอร์");
  const evidenceRef = clean(original.evidenceRef, "ขาดหลักฐานอ่านกลับใบเดิม");
  const docTotal = money(original.originalTotal);
  const lineTotal = money(sale.originalAmount);
  const orderTotal = money(allocation.amount);
  requireThat(covers(docTotal, lineTotal) && covers(lineTotal, orderTotal), "ยอดใบเดิม บรรทัด และออเดอร์ขัดกัน");
  const kind = input.creditType;
  requireThat(kind === "5" || kind === "6", "เลือกชนิดใบลดหนี้ที่บัญชียืนยัน");
  const returnToStock = kind === "5";
  const sameItem = sku === physical.sku && unit === physical.unit;
  requireThat(returnToStock ? sameItem && physical.returned > 0 : !(sameItem && physical.returned > 0),
    "ชนิดใบลดหนี้ขัดกับ SKU หน่วย หรือจำนวนสินค้าตามใบเดิมที่คลังรับจริง");
  const returnLine = returnToStock ? quantity(input.returnLine, "ระบุลำดับบรรทัดใบรับคืน", 1) : null;
  let usedDoc = money({ grossCents: 0, vatCents: 0 });
  let usedLine = usedDoc;
  let usedOrder = usedDoc;
  let priorLineUnits = 0;
  let priorOrderUnits = 0;
  const priorNumbers = new Set();
  for (const prior of original.priorCredits) {
    requireThat(prior && ["unapproved", "issued", "voided"].includes(prior.state)
      && Array.isArray(prior.lines) && prior.lines.length > 0, "ประวัติใบลดหนี้ไม่ครบ");
    const priorNumber = clean(prior.documentNumber, "ขาดเลขใบลดหนี้เดิม", 80).toUpperCase();
    requireThat(!priorNumbers.has(priorNumber), "พบเลขใบลดหนี้เดิมซ้ำ");
    priorNumbers.add(priorNumber);
    let rowTotal = { grossCents: 0, vatCents: 0 };
    const priorSequences = new Set();
    for (const entry of prior.lines) {
      const entryAmount = money(entry?.credit);
      const key = entry?.originalLine;
      requireThat(key && !priorSequences.has(key.sequence) && original.originalLines.some(row =>
        row?.originalLine?.sequence === key.sequence && row.originalLine.sku === key.sku
        && row.originalLine.unitCode === key.unitCode), "บรรทัดใบลดหนี้เดิมขัดกับใบขาย");
      priorSequences.add(key.sequence);
      rowTotal = addMoney(rowTotal, entryAmount);
      if (prior.state === "voided") continue;
      const returned = entry.warehouseReturn;
      requireThat(!returnToStock || returned?.receiptReference !== physical.returnRef || returned.receiptLine !== returnLine,
        "บรรทัดใบรับคืนนี้เคยใช้แล้ว");
      if (key.sequence !== sequence) continue;
      requireThat(typeof entry.orderNumber === "string" && entry.orderNumber.length > 0,
        "ยังแยกยอดใบลดหนี้ก่อนหน้าตามออเดอร์ไม่ได้");
      usedLine = addMoney(usedLine, entryAmount);
      const isOrder = entry.orderNumber === orderNumber;
      if (isOrder) usedOrder = addMoney(usedOrder, entryAmount);
      if (returnToStock && prior.documentType !== 6) {
        requireThat(returned?.sku === sku && returned?.unitCode === unit, "ประวัติใบรับคืนเดิมขาด SKU หรือหน่วย");
        const units = quantity(returned.receivedQuantity, "จำนวนในใบรับคืนเดิมไม่ถูกต้อง", 1);
        priorLineUnits += units;
        if (isOrder) priorOrderUnits += units;
      }
    }
    const priorTotal = money(prior.total);
    requireThat(priorTotal.grossCents === rowTotal.grossCents && priorTotal.vatCents === rowTotal.vatCents,
      "ยอดหัวใบลดหนี้เดิมไม่ตรงกับรายการ");
    if (prior.state !== "voided") usedDoc = addMoney(usedDoc, priorTotal);
  }
  requireThat(amount.grossCents > 0 && covers(docTotal, addMoney(usedDoc, amount))
    && covers(lineTotal, addMoney(usedLine, amount)) && covers(orderTotal, addMoney(usedOrder, amount)),
  "ยอดลดหรือ VAT เกินยอดคงเหลือของใบเดิม บรรทัด หรือออเดอร์");
  const units = returnToStock ? physical.returned : 1;
  if (returnToStock) {
    const sold = quantity(sale.quantity, "ขาดจำนวนหน่วย POS ในใบเดิม", 1);
    const allocated = quantity(allocation.quantity, "ขาดจำนวนหน่วย POS ที่จัดสรรให้ออเดอร์", 1);
    requireThat(allocated <= sold && priorLineUnits + units <= sold && priorOrderUnits + units <= allocated,
      "จำนวนรับคืนเกินจำนวนคงเหลือในใบเดิมหรือออเดอร์");
    const expected = cents => prorate(cents, priorOrderUnits + units, allocated) - prorate(cents, priorOrderUnits, allocated);
    requireThat(amount.grossCents === expected(orderTotal.grossCents)
      && amount.vatCents === expected(orderTotal.vatCents), "ยอดลดและ VAT ไม่ตรงกับสัดส่วนสินค้าที่รับคืนจริง");
  }
  return {
    original: { documentNumber, sequence, sku, unit, evidenceRef, allocationRef, docTotal, lineTotal,
      orderTotal, usedDoc, usedLine, usedOrder, priorLineUnits, priorOrderUnits,
      priorDocuments: [...priorNumbers], returnLine },
    rows: priceRows(sku, units, amount.grossCents),
    sourceType: returnToStock ? "ลดหนี้รับคืน (ชนิด 5)" : "ลดเฉพาะมูลค่า (ชนิด 6)",
    quantity: returnToStock ? units : null,
    totalCents: amount.grossCents,
    creditType: Number(kind),
  };
}

function buildClaimReview(input, claim, order) {
  requireThat(input && ["swap", "overage", "credit"].includes(input.mode), "เลือกวิธีจัดการเคลม");
  if (claim.status === "ปิดแล้ว") throw conflict("เคสปิดแล้ว เปิดเคสก่อนบันทึกผลตรวจใหม่");
  const orderNumber = readOrderNumber(input.orderRef);
  requireThat(!claim.orderRef || readOrderNumber(claim.orderRef) === orderNumber, "เลขออเดอร์ขัดกับทะเบียนเคลม");
  const evidence = orderEvidence(order);
  requireThat(evidence?.orderNumber === orderNumber && evidence.shopCode === SHOP, "ไม่พบออเดอร์ใน All Orders ของ SC Drug Store");
  if (evidence.sourceHash !== input.sourceHash) throw conflict("All Orders มีรอบใหม่ กรุณาดึงออเดอร์และตรวจอีกครั้ง");
  const sourceRow = quantity(input.sourceRow, "เลือกบรรทัด All Orders", 2);
  const line = evidence.lines.find(item => item.row === sourceRow);
  requireThat(line, "ไม่พบบรรทัดที่เลือกใน All Orders");
  requireThat(input.confirmed === true, "ยืนยันหน่วย จำนวน ยอดเงินจริง และรายการที่เคยลงก่อนบันทึก");
  const physical = confirmedPhysical(input.physical || {});
  const isCredit = input.mode === "credit";
  const actual = {
    grossCents: baht(input.grossBaht, "ระบุยอดเงินจริง ใส่ 0 เมื่อยืนยันว่าไม่มีเงินเพิ่มหรือคืน"),
    vatCents: isCredit ? baht(input.vatBaht, "ระบุ VAT ที่ลดตามหลักฐาน") : null,
    evidenceRef: clean(input.moneyRef, "ระบุหลักฐานยืนยันเงินที่รับ คืน หรือไม่มีการเคลื่อนไหว"),
  };
  if (isCredit) money(actual, "ยอด VAT สูงกว่ายอดเงินจริง");
  const plan = isCredit ? credit(input, orderNumber, claim.id, line, physical, actual)
    : stockOrSurplus(input.mode, input, line, physical, actual);
  const identity = plan.creditType === 5
    ? [BRANCH, "returned-credit-line", physical.returnRef.toUpperCase(), plan.original.returnLine]
    : [BRANCH, SHOP, orderNumber, plan.original.documentNumber, plan.original.sequence,
      input.mode, physical.shipmentRef.toUpperCase()];
  const operationKey = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const { lines, ...source } = evidence;
  return { operationKey, mode: input.mode, source: { ...source, line }, physical, actual, ...plan };
}

async function claimReviewWorkbook(review) {
  requireThat(review?.rows?.length > 0, "ไม่มีจำนวนหรือยอดที่ต้องทำเพิ่ม");
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(review.sourceType);
  sheet.columns = [
    { header: "รหัส IC/SKU", key: "sku", width: 22, style: { numFmt: "@" } },
    { header: "ราคาต่อหน่วย", key: "price", width: 20, style: { numFmt: "#,##0.00" } },
    { header: "จำนวน", key: "qty", width: 12, style: { numFmt: "0" } },
  ];
  sheet.getRow(1).font = { bold: true };
  for (const row of review.rows) sheet.addRow([row.sku, row.priceCents / 100, row.quantity]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

module.exports = { SHOP, readOrderNumber, orderEvidence, buildClaimReview, claimReviewWorkbook };
