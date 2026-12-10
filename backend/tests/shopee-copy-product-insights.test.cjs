const { buildAdaSmartCopyPlan } = require('../src/modules/seamless/services/shopeeAdaSmartCopyService');
const { buildCopyProductInsightsResolver, readCopyProductInsights } = require('../src/modules/seamless/services/shopeeCopyProductInsights');
const registry = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');

const shopCode = 'sc-drug-store';
const reportDate = '2026-12-09';
const approved = registry.supplementalCopyIdentities.find(row => row.evidence?.variationId === '288066972861'
  && row.scope === 'accounting_copy_only' && row.quantityPerSale === 6);
const { listingId, variationId, sellerSku } = approved.evidence;
const offer = { shopCode, reportDate, listingId, variationId, sellerSku,
  title: `${approved.productName} พร้อมส่ง`, variationName: approved.variant,
  observedAt: '2026-12-10T02:15:00.000Z', sourceSha256: 'b'.repeat(64), sourceRow: 17,
  sourceFilename: 'parentskudetail.20261209_20261209.xlsx' };
const item = { name: `${approved.productName} ของแท้`, variant: offer.variationName, quantity: 2, unitPrice: 150,
  copySourceIdentity: { sourceSku: sellerSku } };
const order = { shopCode, orderNumber: 'FIXTURE-1', orderedAt: '2026-12-09T08:00:00Z', paidAt: '2026-12-09T08:01:00Z',
  observedAt: '2026-12-10T08:00:00Z', sourceSha256: 'a'.repeat(64), sourceFilename: 'Order.all.fixture.xlsx',
  sourceRows: [7], itemSubtotal: 300, sellerVoucher: 0, shopeeProductDiscount: 0, items: [item] };
const filters = { shopCode, startDate: reportDate, endDate: reportDate };
const confirmed = { ...filters, shops: [{ shopCode, sources: [{ sourceFilename: 'shop-stats.fixture.xlsx' }] }],
  status: 'source_backed', salesTotal: 300, orderCount: 1 };
const unresolved = { reason: 'ยังจับคู่รหัส IC/SKU ไม่สำเร็จ', matchingReview: { reasonCode: 'automatic_family_not_supported' } };
const masters = new Map(registry.masters.map(master => [master.companySku, master]));

test('an exact next-day report identifies a proven pack and copies the original order amount', () => {
  expect(buildAdaSmartCopyPlan([order], confirmed, filters)).toMatchObject({
    status: 'review_required', orderCount: 1, sourceLineCount: 1, totalCents: 0, cohortTotalCents: 30000,
  });
  const plan = buildAdaSmartCopyPlan([order], confirmed, filters, [], [],
    { productInsights: { status: 'available', rows: [offer] } });
  expect(plan).toMatchObject({ status: 'ready', productInsightsAssistedLineCount: 1,
    sourceLineCount: 1, orderCount: 1, totalQuantity: 12, totalCents: 30000, varianceCents: 0 });
  expect(plan.rows).toMatchObject([{ sku: sellerSku, unit: 'หลอด', quantity: 12, unitPrice: '25.00',
    sources: [{ matchingProvenance: { productInsights: { sourceRow: 17, reportDate, sourceSha256: offer.sourceSha256 } } }] }]);
});

test('keeps existing copy rows, prices and explicit holds intact', () => {
  const exact = { ...order, items: [{ ...item, name: approved.productName }] };
  const baseline = buildAdaSmartCopyPlan([exact], confirmed, filters);
  const trial = buildAdaSmartCopyPlan([exact], confirmed, filters, [], [], { productInsights: { status: 'available', rows: [offer] } });
  expect(baseline.status).toBe('ready');
  expect(trial.rows).toEqual(baseline.rows);
  expect(trial.issues).toEqual(baseline.issues);
  expect(trial.productInsightsAssistedLineCount).toBe(0);
  expect(buildCopyProductInsightsResolver([offer], masters)(shopCode, item, order, {
    ...unresolved, matchingReview: { reasonCode: 'outside_verified_pack_period' },
  })).toBeNull();
});

test.each([
  ['wrong shop', [{ ...offer, shopCode: 'dr-morepen' }], item],
  ['different day', [{ ...offer, reportDate: '2026-12-08' }], item],
  ['retroactive download', [{ ...offer, observedAt: '2026-12-11T02:15:00Z' }], item],
  ['parent row', [{ ...offer, variationId: null }], item],
  ['two offers even if one shares the SKU', [offer, { ...offer, variationId: '111', sellerSku: 'OTHER' }], item],
  ['different source SKU', [offer], { ...item, copySourceIdentity: { sourceSku: 'WRONG' } }],
  ['wrong native option', [offer], { ...item, copySourceIdentity: { sourceSku: sellerSku, variationId: '111' } }],
  ['invalid native data', [offer], { ...item, copySourceIdentity: { invalid: true } }],
  ['wrong barcode', [offer], { ...item, sourceBarcode: '8850000000000' }],
  ['changed package', [{ ...offer, variationName: '1 แผง 12 หลอด' }], { ...item, variant: '1 แผง 12 หลอด' }],
  ['changed size or contents in title', [{ ...offer, title: `${offer.title} 12 หลอด` }], { ...item, name: `${offer.title} 12 หลอด` }],
])('skips %s', (_label, records, candidate) => {
  expect(buildCopyProductInsightsResolver(records, masters)(shopCode, candidate, order, unresolved)).toBeNull();
});

test('the reader batches Bangkok order days for the selected shop', async () => {
  const readRows = jest.fn().mockResolvedValue([offer]);
  const result = await readCopyProductInsights(shopCode, [order, order, { ...order, orderedAt: '2026-12-08T17:00:01Z' }], readRows);
  expect(readRows).toHaveBeenCalledTimes(1);
  expect(readRows).toHaveBeenCalledWith({ shopCode, dates: [reportDate] });
  expect(result).toEqual({ status: 'available', rows: [offer] });
});
