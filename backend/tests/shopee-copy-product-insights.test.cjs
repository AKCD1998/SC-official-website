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

const reviewedOptions = [
  ['401690297096', 'IC-005082', 'ขวด', 1, false],
  ['401690297097', 'IC-005939', 'ขวด', 1, false],
  ['311555660540', 'IC-000645', 'กล่อง', 1, false],
  ['119623913728', 'IC-004806', 'ซอง', 12, false],
  ['436685946234', '630020333', 'กระป๋อง', 1, true],
  ['381685694461', '630010147', 'แผง', 1, true],
  ['381685694462', 'IC-000023', 'แผง', 1, true],
  ['381685694463', 'IC-005779', 'แผง', 1, true],
  ['381685694464', '630010148', 'แผง', 1, true],
  ['421695473786', 'IC-004881', 'แผง', 1, true],
  ['421695473787', 'IC-005345', 'แผง', 1, true],
  ['416682175239', '630010170', 'ม้วน', 1, true],
  ['416682175240', '630010169', 'ม้วน', 1, true],
  ['416682175241', 'IC-000572', 'ชิ้น', 1, true],
  ['351660865989', '630010024', 'หลอด', 1, true],
];

test.each(reviewedOptions)('reuses option %s for a new order with SKU %s', (id, sku, unit, factor, usesAlias) => {
  const rule = registry.supplementalCopyIdentities.find(row => row.evidence?.variationId === id
    && row.scope === 'accounting_copy_only' && !row.variationReusePeriods?.length && row.companySku === sku);
  const approvedLabel = usesAlias ? rule.evidence.productInsightsAliases[0] : rule;
  const day = '2026-12-12';
  const row = { ...offer, reportDate: day, observedAt: '2026-12-13T02:15:00Z',
    listingId: rule.evidence.listingId, variationId: id, sellerSku: sku,
    title: approvedLabel.productName, variationName: approvedLabel.variant };
  const line = { ...item, name: `${row.title} พร้อมส่ง`, variant: row.variationName,
    copySourceIdentity: { sourceSku: sku } };
  const newOrder = { ...order, orderNumber: `NEW-OPTION-${id}`, orderedAt: `${day}T08:00:00Z`,
    paidAt: `${day}T08:01:00Z`, observedAt: row.observedAt, items: [line] };
  const period = { ...filters, startDate: day, endDate: day };
  const plan = buildAdaSmartCopyPlan([newOrder], { ...confirmed, ...period }, period, [], [],
    { productInsights: { status: 'available', rows: [row] } });
  expect(plan).toMatchObject({ status: 'ready', productInsightsAssistedLineCount: 1,
    orderCount: 1, totalQuantity: 2 * factor, totalCents: 30000, varianceCents: 0, issues: [] });
  const part = plan.rows[0];
  expect(part).toMatchObject({ sku, unit, quantity: 2 * factor });
  if (usesAlias) expect(part.sources[0].matchingProvenance.productInsights.approvedAlias).toEqual(approvedLabel);
});

test('does not use a renamed option for an older order or a changed pack with the same SKU and IDs', () => {
  const rule = registry.supplementalCopyIdentities.find(row => row.evidence?.variationId === '436685946234'
    && row.evidence.productInsightsAliases);
  const approvedLabel = rule.evidence.productInsightsAliases[0];
  const variant = approvedLabel.variant;
  const sku = rule.companySku;
  const row = { ...offer, listingId: rule.evidence.listingId, variationId: rule.evidence.variationId,
    sellerSku: sku, title: approvedLabel.productName, variationName: variant };
  const line = { ...item, name: row.title, variant, copySourceIdentity: { sourceSku: sku } };
  const incomplete = { ...unresolved, matchingReview: { reasonCode: 'automatic_attributes_or_pack_incomplete' } };
  const oldDate = '2026-12-08';
  const oldReport = { ...row, reportDate: oldDate, observedAt: '2026-12-09T02:15:00Z' };
  const oldOrder = { ...order, orderedAt: `${oldDate}T08:00:00Z` };
  expect(buildCopyProductInsightsResolver([oldReport], masters)(shopCode, line, oldOrder, incomplete)).toBeNull();
  const caseVariant = 'จิงโจ้ 3 กระป๋อง';
  expect(buildCopyProductInsightsResolver([{ ...row, variationName: caseVariant }], masters)
    (shopCode, { ...line, variant: caseVariant }, order, incomplete)).toBeNull();
});

test('uses each verified pack independently when its seller SKU and GTIN are shared', () => {
  const sku = 'IC-002516';
  const gtin = '8856513000127';
  const packs = ['386673747977', '386673747981', '262972841231'].map(id =>
    registry.supplementalCopyIdentities.find(rule => rule.scope === 'accounting_copy_only'
      && !rule.variationReusePeriods?.length && rule.evidence.variationId === id && rule.companySku === sku));
  const entries = packs.map(rule => ({ ...offer, listingId: rule.evidence.listingId, variationId: rule.evidence.variationId,
    sellerSku: sku, title: rule.productName, variationName: rule.variant, catalog: {
      captureDate: '2026-12-10', captureSha256: 'c'.repeat(64), title: rule.productName,
      variationName: rule.variant, sellerSku: sku, gtin, sourceSha256: 'd'.repeat(64), sourceRow: 10,
    } }));
  const join = buildCopyProductInsightsResolver(entries, masters);
  expect(entries.map(row => join(shopCode, { name: row.title, variant: row.variationName,
    copySourceIdentity: { sourceSku: sku } }, order, unresolved)?.factor)).toEqual([1, 3, 25]);
  const single = entries[0];
  const singleOrderLine = { name: single.title, variant: single.variationName, copySourceIdentity: { sourceSku: sku } };
  expect(buildCopyProductInsightsResolver([{ ...single, catalog: { ...single.catalog, gtin: '8856513000004' } }], masters)
    (shopCode, singleOrderLine, order, unresolved)).toBeNull();
  expect(buildCopyProductInsightsResolver([{ ...single, catalog: { ...single.catalog, variationName: entries[1].variationName } }], masters)
    (shopCode, singleOrderLine, order, unresolved)).toBeNull();
});
