const crypto = require('node:crypto');
const path = require('node:path');
const { unzipSync } = require('fflate');
const { moneyCents } = require('./shopeeSalesAccounting');
const { requireShopeeShopCode } = require('./shopeeShops');
const { sanitizeShopeeOrderItem } = require('../shopeeOrderValidation');

const HEADERS = Object.freeze({
  orderNumber: 'หมายเลขคำสั่งซื้อ', status: 'สถานะการสั่งซื้อ',
  orderedAt: 'วันที่ทำการสั่งซื้อ', paidAt: 'เวลาการชำระสินค้า',
  name: 'ชื่อสินค้า', variant: 'ชื่อตัวเลือก',
  quantity: 'จำนวน', unitPrice: 'ราคาขาย', itemSubtotal: 'ราคาขายสุทธิ',
  shopeeProductDiscount: 'ส่วนลดจาก Shopee', sellerVoucher: 'โค้ดส่วนลดชำระโดยผู้ขาย',
  voucherCodes: 'โค้ดส่วนลด',
  completedAt: 'เวลาที่ทำการสั่งซื้อสำเร็จ',
});
const PACKING_TRACKING_HEADER = '*หมายเลขติดตามพัสดุ';
const TRACKING_CODE = /^[A-Z0-9][A-Z0-9-]{5,63}$/u;

function readPackingTrackingCell(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return TRACKING_CODE.test(code) ? code : null;
}

const COPY_IDENTITY_HEADERS = {
  sourceSku: ['เลขอ้างอิง SKU (SKU Reference No.)', 'SKU Reference No.', 'เลขอ้างอิง SKU'],
  listingId: ['Product ID', 'Item ID', 'รหัสสินค้า', 'รหัสสินค้า (Product ID)', 'รหัสสินค้า (Item ID)'],
  variationId: ['Variation ID', 'Model ID', 'รหัสตัวเลือก', 'รหัสตัวเลือก (Variation ID)', 'รหัสตัวเลือก (Model ID)'],
};

function copyIdentityColumns(headers) {
  return Object.fromEntries(Object.entries(COPY_IDENTITY_HEADERS).map(([key, labels]) => [key,
    headers.flatMap((header, index) => labels.some(label => label.toLowerCase() === header.toLowerCase()) ? [index] : []),
  ]));
}

function readCopySourceIdentity(row, columns) {
  const identity = {};
  for (const [key, indices] of Object.entries(columns)) {
    for (const index of indices) {
      const cell = row[index];
      if (cell == null || cell === '' || cell === '-') continue;
      // Excel numbers with over 15 digits can already be rounded. Preserve
      // longer references only when the workbook supplies actual text.
      const value = typeof cell === 'string' ? cell.trim()
        : Number.isSafeInteger(cell) && cell >= 0 && cell < 1e15 ? String(cell) : null;
      if (value === '' || value === '-') continue;
      const pattern = key === 'sourceSku' ? /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u : /^\d{1,40}$/u;
      if (!value || !pattern.test(value) || (identity[key] && identity[key] !== value)) {
        identity.invalid = true;
      } else {
        identity[key] = value;
      }
    }
  }
  return Object.keys(identity).length ? identity : null;
}

function text(value) {
  if (value && typeof value === 'object') throw new Error('Formula/rich-text source cells are not supported.');
  // NFKC decomposes Thai sara-am (ำ), so use NFC for exact Thai labels.
  return String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function parseBangkokDate(value, label = 'Shopee date') {
  const raw = value instanceof Date ? value.toISOString().slice(0, 19).replace('T', ' ') : text(value);
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::(\d{2}))?$/u.exec(raw);
  if (!match) throw new Error(`Invalid ${label}.`);
  const clock = `${match[1]}T${match[2]}:${match[3] || '00'}`;
  const instant = new Date(`${clock}+07:00`);
  const roundTrip = new Date(instant.getTime() + 7 * 3600000).toISOString().slice(0, 19);
  if (roundTrip !== clock) throw new Error(`Invalid ${label} calendar date.`);
  return instant.toISOString();
}

function parseOptionalBangkokDate(value, label) {
  const normalized = text(value);
  if (!normalized || normalized === '-') return null;
  return parseBangkokDate(value, label);
}

function classifyStatus(value) {
  const status = text(value);
  if (status === 'ยกเลิกแล้ว') return { status, excluded: true };
  // Delivered orders contain explanatory return-policy text. Never classify an
  // actual return by searching the entire string for คืนเงิน/คืนสินค้า.
  if (/^(สำเร็จแล้ว|จัดส่งสำเร็จแล้ว|ผู้ซื้อได้รับสินค้าแล้ว|กำลังจัดส่ง|การจัดส่ง|ที่ต้องจัดส่ง|ยังไม่ชำระเงิน|ยังไม่ชำระ)(?:$|\s)/u.test(status)) {
    return { status, excluded: false };
  }
  throw new Error(`Unsupported Shopee order status: ${status.slice(0, 100)}`);
}

function readCents(value, label) {
  const raw = typeof value === 'number' ? String(value) : text(value);
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(raw)) {
    throw new Error(`Missing or invalid ${label}.`);
  }
  const clean = raw.replace(/,/gu, '');
  const cents = moneyCents(clean);
  if (cents === null) throw new Error(`Missing or invalid ${label}.`);
  return cents;
}

function parseVoucherCodes(value) {
  const raw = text(value);
  if (!raw || raw === '-') return [];
  const codes = [...new Set(raw.split(/[;,]/u).map((part) => part.trim().toUpperCase()).filter(Boolean))].sort();
  if (!codes.length || codes.length > 20
    || codes.some((code) => !/^[A-Z0-9][A-Z0-9._-]{1,79}$/u.test(code))) {
    throw new Error('Invalid Shopee voucher code list.');
  }
  return codes;
}

function parseSalesSourceRows(rows, { shopCode, sourceFilename, sourceSha256, observedAt }) {
  requireShopeeShopCode(shopCode);
  if (!/^[a-f0-9]{64}$/u.test(sourceSha256 || '')) throw new Error('Source SHA-256 is required.');
  const observed = new Date(observedAt);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(observedAt || '') || Number.isNaN(observed.getTime())) {
    throw new Error('Explicit ISO snapshot observation time with timezone is required.');
  }
  // Date() normalizes impossible calendar dates such as September 31. Reject
  // those before they can silently alter snapshot precedence.
  parseBangkokDate(observedAt.slice(0, 19).replace('T', ' '));
  const filename = path.basename(sourceFilename);
  const period = /^Order\.all\.(\d{4})(\d{2})(\d{2})_(\d{4})(\d{2})(\d{2})(?:_part_\d+_of_\d+|\(\d+\)| \(\d+\))?\.(?:xlsx|zip)$/iu.exec(filename);
  if (!period) throw new Error('Expected an original Order.all.YYYYMMDD_YYYYMMDD.xlsx filename.');
  const startDate = `${period[1]}-${period[2]}-${period[3]}`;
  const endDate = `${period[4]}-${period[5]}-${period[6]}`;
  parseBangkokDate(`${startDate} 00:00`);
  parseBangkokDate(`${endDate} 00:00`);
  if (startDate > endDate) throw new Error('Invalid source period.');
  const headers = (rows[0] || []).map(text);
  const columns = Object.fromEntries(Object.entries(HEADERS).map(([key, header]) => {
    const indices = headers.flatMap((value, index) => value === header ? [index] : []);
    if (indices.length !== 1) throw new Error(`Missing/duplicate header: ${header}`);
    return [key, indices[0]];
  }));
  const identityColumns = shopCode === 'sc-drug-store' ? copyIdentityColumns(headers) : null;
  const hasPackingColumns = shopCode === 'sc-drug-store' && columns.orderNumber === 0
    && headers[14] === PACKING_TRACKING_HEADER
    && headers.filter(value => value === PACKING_TRACKING_HEADER).length === 1;
  const orders = new Map();
  rows.slice(1).forEach((row, index) => {
    if (row.every((value) => value === null || value === undefined || value === '')) return;
    const get = (key) => row[columns[key]];
    const id = text(get('orderNumber')).toUpperCase();
    if (!/^[A-Z0-9]{8,40}$/u.test(id)) throw new Error(`Invalid order number at row ${index + 2}.`);
    const orderedAt = parseBangkokDate(get('orderedAt'));
    const paidAt = parseOptionalBangkokDate(get('paidAt'), 'Shopee payment date');
    const completedAt = parseOptionalBangkokDate(get('completedAt'), 'Shopee completed date');
    const thaiDate = new Date(new Date(orderedAt).getTime() + 7 * 3600000).toISOString().slice(0, 10);
    if (thaiDate < startDate || thaiDate > endDate || [orderedAt, paidAt, completedAt]
      .filter(Boolean).some((value) => new Date(value) > observed)) {
      throw new Error(`Order creation date is outside the source period/snapshot: ${id}`);
    }
    if (paidAt && new Date(paidAt) < new Date(orderedAt)) {
      throw new Error(`Shopee payment date precedes order creation: ${id}`);
    }
    if (completedAt && new Date(completedAt) < new Date(orderedAt)) {
      throw new Error(`Shopee completed date precedes order creation: ${id}`);
    }
    const status = classifyStatus(get('status'));
    const sellerVoucherCents = readCents(get('sellerVoucher'), 'seller voucher');
    const voucherCodes = parseVoucherCodes(get('voucherCodes'));
    const quantity = Number(get('quantity'));
    if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error(`Invalid quantity: ${id}`);
    const name = text(get('name'));
    if (!name) throw new Error(`Missing product name: ${id}`);
    let order = orders.get(id);
    if (!order) {
      order = { shopCode, orderNumber: id, orderedAt, paidAt, completedAt, ...status,
        subtotalCents: 0, sellerVoucherCents, discountCents: 0, voucherCodes, items: [], lineFinancials: [], sourceRows: [] };
      if (hasPackingColumns) order.packingTracking = readPackingTrackingCell(row[14]);
      orders.set(id, order);
    } else if (order.status !== status.status || order.orderedAt !== orderedAt
      || order.paidAt !== paidAt || order.completedAt !== completedAt
      || order.sellerVoucherCents !== sellerVoucherCents
      || JSON.stringify(order.voucherCodes) !== JSON.stringify(voucherCodes)) {
      throw new Error(`Inconsistent order-level date/status/voucher: ${id}`);
    }
    if (hasPackingColumns && order.packingTracking !== readPackingTrackingCell(row[14])) {
      // Multiple parcel references do not establish one label for the whole order.
      order.packingTracking = null;
    }
    const lineNetCents = readCents(get('itemSubtotal'), 'net sale');
    const lineDiscountCents = readCents(get('shopeeProductDiscount'), 'Shopee product discount');
    order.subtotalCents += lineNetCents;
    order.discountCents += lineDiscountCents;
    const item = { name, variant: text(get('variant')), quantity, unitPrice: readCents(get('unitPrice'), 'unit price') / 100 };
    const safeItem = sanitizeShopeeOrderItem(item);
    if (!safeItem || safeItem.name !== item.name || safeItem.variant !== item.variant || order.items.length >= 100) {
      throw new Error(`Source product fields exceed the privacy/size contract: ${id}`);
    }
    const copySourceIdentity = identityColumns && readCopySourceIdentity(row, identityColumns);
    order.items.push(copySourceIdentity ? { ...safeItem, copySourceIdentity } : safeItem);
    // These are already separate source cells. Retaining them avoids losing
    // attribution when several products share one order; no allocation is made.
    order.lineFinancials.push({ netSale: lineNetCents / 100, shopeeProductDiscount: lineDiscountCents / 100 });
    order.sourceRows.push(index + 2);
  });
  const facts = [...orders.values()].map(({ subtotalCents, sellerVoucherCents, discountCents, ...order }) => {
    if (![subtotalCents, sellerVoucherCents, discountCents].every(Number.isSafeInteger) || sellerVoucherCents > subtotalCents) {
      throw new Error(`Invalid financial components: ${order.orderNumber}`);
    }
    return { ...order, itemSubtotal: subtotalCents / 100, sellerVoucher: sellerVoucherCents / 100, shopeeProductDiscount: discountCents / 100 };
  });
  return { shopCode, sourceFilename: filename, sourceSha256, observedAt: observed.toISOString(), startDate, endDate, facts };
}

async function readSalesSourceBuffer(buffer, {
  shopCode,
  observedAt,
  sourceFilename,
  sourceSha256 = null,
}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Original orders workbook buffer is required.');
  const computedSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (sourceSha256 && sourceSha256 !== computedSha256) throw new Error('Source SHA-256 does not match workbook bytes.');
  if (path.extname(sourceFilename).toLowerCase() === '.zip') {
    return readOrdersArchive(buffer, { shopCode, observedAt, sourceFilename, sourceSha256: computedSha256 });
  }
  // Native month-long exports can contain two large XLSX members. Avoid a
  // document workbook's per-cell/style object graph and parse only orders.
  // SheetJS also reads CSV/ODS; keep the original XLSX-only source contract.
  const workbookNames = new Set();
  unzipSync(new Uint8Array(buffer), { filter(file) { workbookNames.add(file.name); return false; } });
  if (!workbookNames.has('[Content_Types].xml') || !workbookNames.has('xl/workbook.xml')) {
    throw new Error('Original Orders XLSX workbook is required.');
  }
  const XLSX = require('xlsx');
  const workbook = XLSX.read(buffer, {
    type: 'buffer', dense: true, sheets: ['orders'], cellDates: true,
    cellFormula: true, cellHTML: false, cellStyles: false,
  });
  const sheet = workbook.Sheets.orders;
  if (!sheet) throw new Error('Original orders worksheet is required.');
  const rows = Array.from(sheet['!data'] || [], row => Array.from(row || [], cell => {
    if (!cell) return null;
    // Preserve the old strict rejection of structured/formula source values.
    if (Object.hasOwn(cell, 'f')) return { formula: cell.f, result: cell.v };
    if (cell.t === 'e') return { error: cell.v };
    if (cell.l) return { text: cell.v, hyperlink: cell.l.Target };
    if (cell.r && /<(?:[A-Za-z_][\w.-]*:)?r(?:\s|>)/u.test(cell.r)) return { richText: cell.r };
    return cell.v ?? null;
  }));
  // ExcelJS resolves merged-cell values through their master cell. Retain that
  // behavior and original row offsets without retaining the workbook model.
  for (const range of sheet['!merges'] || []) {
    const value = rows[range.s.r]?.[range.s.c] ?? null;
    for (let r = range.s.r; r <= range.e.r; r += 1) {
      while (rows.length <= r) rows.push([]);
      for (let c = range.s.c; c <= range.e.c; c += 1) rows[r][c] = value;
    }
  }
  return parseSalesSourceRows(rows, {
    shopCode,
    observedAt,
    sourceFilename,
    sourceSha256: computedSha256,
  });
}

async function readOrdersArchive(buffer, options) {
  const archivePeriod = /^Order\.all\.(\d{8})_(\d{8})(?: ?\(\d+\))?\.zip$/iu.exec(options.sourceFilename);
  if (!archivePeriod) throw new Error('Expected an original Order.all archive filename.');
  let count = 0;
  let expandedBytes = 0;
  const entries = unzipSync(new Uint8Array(buffer), { filter(file) {
    count += 1;
    expandedBytes += file.originalSize;
    if (count > 20 || file.name.length > 255 || /[\\/]/u.test(file.name)
      || file.originalSize < 1 || file.originalSize > 20 * 1024 * 1024
      || expandedBytes > 80 * 1024 * 1024) {
      throw new Error('Unsafe or oversized Orders ZIP entry.');
    }
    return true;
  } });
  const names = Object.keys(entries);
  if (!count || names.length !== count
    || new Set(names.map((name) => name.toLowerCase())).size !== count) {
    throw new Error('Orders ZIP is empty or contains duplicate members.');
  }
  const parts = names.map((name) => {
    const match = /^Order\.all\.(\d{8})_(\d{8})_part_(\d+)_of_(\d+)\.xlsx$/iu.exec(name);
    if (!match || match[1] !== archivePeriod[1] || match[2] !== archivePeriod[2]) {
      throw new Error('Orders ZIP member filename/period does not match the native archive.');
    }
    return { name, part: Number(match[3]), totalParts: Number(match[4]) };
  }).sort((a, b) => a.part - b.part);
  if (parts.some((part, index) => part.part !== index + 1 || part.totalParts !== count)) {
    throw new Error('Orders ZIP part sequence is incomplete or inconsistent.');
  }
  const memberSources = [];
  const archiveMembers = [];
  const orderNumbers = new Set();
  for (const part of parts) {
    const bytes = Buffer.from(entries[part.name]);
    // Bound the second ZIP layer before ExcelJS decompresses any workbook XML.
    let workbookEntryCount = 0;
    let workbookExpandedBytes = 0;
    const workbookNames = new Set();
    unzipSync(new Uint8Array(bytes), { filter(file) {
      workbookEntryCount += 1;
      workbookExpandedBytes += file.originalSize;
      if (workbookEntryCount > 1000 || workbookExpandedBytes > 80 * 1024 * 1024
        || workbookNames.has(file.name)) throw new Error('Orders ZIP workbook exceeds supported structure limits.');
      workbookNames.add(file.name);
      return false;
    } });
    if (!workbookNames.has('[Content_Types].xml') || !workbookNames.has('xl/workbook.xml')) {
      throw new Error('Orders ZIP member is not an XLSX workbook.');
    }
    const source = await readSalesSourceBuffer(bytes, { ...options, sourceFilename: part.name, sourceSha256: null });
    for (const fact of source.facts) {
      if (orderNumbers.has(fact.orderNumber)) throw new Error('Orders ZIP has duplicate or split orders across members.');
      orderNumbers.add(fact.orderNumber);
    }
    memberSources.push(source);
    archiveMembers.push({ originalFilename: part.name, sha256: source.sourceSha256,
      bytes: bytes.length, part: part.part, totalParts: part.totalParts, orderCount: source.facts.length });
  }
  return { ...memberSources[0], ...options,
    observedAt: memberSources[0].observedAt,
    facts: memberSources.flatMap((source) => source.facts), memberSources, archiveMembers };
}

async function readSalesSource(filePath, { shopCode, observedAt }) {
  const fs = require('node:fs/promises');
  const buffer = await fs.readFile(filePath);
  return readSalesSourceBuffer(buffer, {
    shopCode,
    observedAt,
    sourceFilename: path.basename(filePath),
  });
}

module.exports = {
  HEADERS,
  readPackingTrackingCell,
  classifyStatus,
  parseBangkokDate,
  parseOptionalBangkokDate,
  parseVoucherCodes,
  parseSalesSourceRows,
  readSalesSource,
  readSalesSourceBuffer,
};
