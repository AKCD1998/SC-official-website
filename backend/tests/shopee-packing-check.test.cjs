const { HEADERS, parseSalesSourceRows } = require('../src/modules/seamless/services/shopeeSalesSourceService');
const { packingLines, replayPackingScans } = require('../src/modules/seamless/services/shopeePackingScan');
const { readPackingSnapshot } = require('../src/modules/seamless/services/shopeePackingIntraday');
const XLSX = require('xlsx');

const rowValues = {
  orderNumber: '261217PACKING1', status: 'ที่ต้องจัดส่ง', orderedAt: '2026-12-17 10:00',
  paidAt: '-', completedAt: '-', voucherCodes: '-', sellerVoucher: 0, variant: 'Single',
  name: 'Test product', quantity: 1, unitPrice: 10, itemSubtotal: 10, shopeeProductDiscount: 0,
};
const trackingHeader = '*หมายเลขติดตามพัสดุ';
const headers = [...Object.values(HEADERS)];
headers[14] = trackingHeader;

function row(code) {
  const values = Object.keys(HEADERS).map(key => rowValues[key]);
  values[14] = code;
  return values;
}

test('only imports SC packing tracking from the exact A/O layout and holds split labels', () => {
  const options = {
    shopCode: 'sc-drug-store', sourceFilename: 'Order.all.20261217_20261217.xlsx',
    sourceSha256: 'a'.repeat(64), observedAt: '2026-12-17T06:00:00Z',
  };
  expect(parseSalesSourceRows([headers, row('THPACK001'), row('THPACK001')], options).facts[0])
    .toMatchObject({ orderNumber: rowValues.orderNumber, packingTracking: 'THPACK001' });
  expect(parseSalesSourceRows([headers, row('THPACK001'), row('THPACK002')], options).facts[0].packingTracking)
    .toBeNull();
  expect(parseSalesSourceRows([[...headers, trackingHeader], row('THPACK001')], options).facts[0])
    .not.toHaveProperty('packingTracking');
  expect(parseSalesSourceRows([headers, row('THPACK001')], { ...options, shopCode: 'dr-morepen' }).facts[0])
    .not.toHaveProperty('packingTracking');
});

test('pack replay accepts exactly the scans for a verified physical unit', () => {
  const item = {
    name: 'Test product', variant: 'Single', quantity: 2,
    stockProductMatch: { status: 'verified', branchCode: '004', components: [
      { companySku: 'IC-UNIT', quantityPerSale: 1, quantityUnit: 'box' },
    ] },
  };
  const barcode = '0123456789';
  const lines = packingLines([item], () => barcode);
  expect(replayPackingScans(lines, [barcode, barcode])).toEqual([{ sku: 'IC-UNIT', unit: 'box', count: 2 }]);
  expect(replayPackingScans(lines, [barcode])).toBeNull();
  expect(replayPackingScans(lines, [barcode, '0123456788'])).toBeNull();
  expect(replayPackingScans(lines, [barcode, barcode, barcode])).toBeNull();
  expect(packingLines([item], () => null)).toBeNull();
  item.stockProductMatch.components[0].quantityPerSale = 6;
  expect(packingLines([item], () => barcode)).toBeNull();
});

test('an intraday file needs a same-day observation and preserves the exact tracking string', async () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers, row('00FLASH007')]), 'orders');
  const file = { originalname: 'Order.all.20261217_20261217.xlsx', buffer: XLSX.write(book, { type: 'buffer' }) };
  const now = new Date('2026-12-17T08:00:00Z');
  const source = await readPackingSnapshot({ file, observedAt: '2026-12-17T14:05+07:00', now });
  expect(source.observedAt).toBe('2026-12-17T07:05:00.000Z');
  expect(source.facts[0].packingTracking).toBe('00FLASH007');
  await expect(readPackingSnapshot({ file, observedAt: '2026-12-18T10:00+07:00',
    now: new Date('2026-12-18T08:00:00Z') })).rejects.toThrow('วันสุดท้าย');
  await expect(readPackingSnapshot({ file, observedAt: '2026-12-17T15:30+07:00', now }))
    .rejects.toThrow('ระบุวันและเวลา');
});
