'use strict';
const rules = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
const { buildAdaSmartCopyPlan } = require('../src/modules/seamless/services/shopeeAdaSmartCopyService');
const { resolveLiveCopyVariationProduct } = require('../src/modules/seamless/services/shopeeCopyVariationMatcher');
const { buildCopyProductInsightsResolver } = require('../src/modules/seamless/services/shopeeCopyProductInsights');
const { resolveReviewedCopyLine } = require('../src/modules/seamless/services/shopeeReviewedCopyLines');
const { checkCopyRelease } = require('../scripts/check-shopee-copy-release.cjs');
const shopCode = 'sc-drug-store';
const reportDate = '2026-12-30';
const approved = id => rules.reviewedCopySourceContracts.find(c =>
  c.evidence.variationId === id && c.productReuse && !c.productReuse.validThrough);
const options = [
  ['89283403632', 'IC-006311', 'กล่อง', 1],
  ['346860475385', 'IC-006280', 'ห่อ', 1],
  ['441895426407', 'IC-003142', 'ชิ้น', 1],
  ['431618932445', 'IC-004390', 'ห่อ', 1],
  ['386349549384', 'IC-004371', 'ซอง', 10],
  ['366862010619', 'IC-005564', 'ซอง', 50],
  ['431071039897', 'IC-005014', 'กระป๋อง', 1],
  ['431071039898', 'IC-005014', 'กระป๋อง', 2],
  ['431071039899', 'IC-005014', 'กระป๋อง', 3],
  ['371847914670', 'IC-005141', 'กล่อง', 1],
  ['441871408948', 'IC-006211', 'ขวด', 1],
];
const denied = { reason:'unresolved', matchingReview:{ reasonCode:'automatic_family_not_supported' } };

function fixture(id = '431071039898', selected) {
  const c = approved(id);
  const { listingId, variationId, sellerGtin:gtin } = c.evidence;
  const { productName:title, variant:variationName } = selected || c;
  const sellerSku = c.sourceSku;
  const item = { name:title + ' พร้อมส่ง', variant:variationName, quantity:7, unitPrice:112.35,
    productMatch:{ status:'unmapped' }, copySourceIdentity:{ sourceSku:sellerSku } };
  const order = { shopCode, orderNumber:'TEST-NEW-' + id, items:[item],
    orderedAt:reportDate + 'T03:00:00Z', paidAt:reportDate + 'T04:00:00Z', observedAt:'2026-12-31T03:00:00Z',
    sourceFilename:'synthetic.xlsx', sourceSha256:'a'.repeat(64), sourceRows:[3],
    lineFinancials:[{netSale:786.45,shopeeProductDiscount:0}], itemSubtotal:786.45, sellerVoucher:0, shopeeProductDiscount:0 };
  const offer = { shopCode, reportDate, observedAt:'2026-12-31T01:00:00Z', listingId, variationId, sellerSku,
    sourceRow:5, sourceSha256:'c'.repeat(64), sourceFilename:'synthetic-product.xlsx', title, variationName,
    catalog:{ title, variationName, sellerSku, gtin, captureDate:'2026-12-31', captureSha256:'d'.repeat(64),
      sourceSha256:'e'.repeat(64), sourceRow:22 } };
  const filters = { shopCode, startDate:reportDate, endDate:reportDate };
  const confirmed = { ...filters, status:'source_backed', orderCount:1, salesTotal:786.45,
    shops:[{ shopCode, sources:[{ sourceFilename:'synthetic-stats.xlsx' }] }] };
  const plan = rows => buildAdaSmartCopyPlan([order], confirmed, filters, [], [], {
    copyVariationResolver:resolveLiveCopyVariationProduct, productInsights:{ status:'available',rows } });
  return { c, item, order, offer, plan };
}

test.each(options)('new order and promotional title for %s preserve only the verified retail pack', (id, sku, unit, factor) => {
  const { item, offer, order, plan } = fixture(id);
  const original = JSON.stringify(order);
  expect(plan([]).status).toBe('review_required');
  const p = plan([offer]);
  expect(p).toMatchObject({status:'ready', totalQuantity:7*factor, totalCents:78645,
    productInsightsAssistedLineCount:1, varianceCents:0, issues:[]});
  expect(p.rows.every(r => r.sku === sku && r.unit === unit)).toBe(true);
  expect(p.rows[0].sources[0]).toMatchObject({ productName:item.name, quantityPerSale:factor,
    matchingProvenance:{ method:'reviewed_product_option', variationId:id, productInsights:{
      sourceRow:5,catalog:{gtin:offer.catalog.gtin,sourceRow:22} } } });
  expect(JSON.stringify(order)).toBe(original);
  expect(plan([offer]).rows).toEqual(p.rows);
});

describe.each([
  ['371847914670', 'IC-005141', '8859243307689', '003', 'กล่อง', '2026-12-17', 'seller_pack_confirmed'],
  ['441871408948', 'IC-006211', '8850138021734', '004', 'ขวด', '2026-12-27', 'seller_identity_for_accounting_only'],
])('SC accounting decision for %s', (id, sku, gtin, unitCode, unit, validFrom, ownerDecision) => {
  function exact() {
    const f = fixture(id);
    f.item.name = f.offer.title;
    return f;
  }

  test('a new order uses one POS retail unit, not the number of pieces in the container', () => {
    const f = exact();
    expect(f.c.evidence).toMatchObject({ requireDailyOptionProof:true, sellerGtin:gtin, ownerDecision,
      ownerDecisionSha256:expect.stringMatching(/^[a-f0-9]{64}$/), posBaseUnitCode:unitCode });
    expect(f.c.productReuse.validFrom).toBe(validFrom);
    const p = f.plan([f.offer]);
    expect(p).toMatchObject({status:'ready', totalQuantity:7, totalCents:78645, varianceCents:0, issues:[]});
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0]).toMatchObject({ sku, unit, quantity:7, amountCents:78645 });
    expect(p.rows[0].sources[0].matchingProvenance).toMatchObject({
      variationId:id, productInsights:{ reportDate, catalog:{gtin} } });
    expect(f.plan([f.offer]).columns).toEqual(p.columns);
  });

  test.each([
    ['no report', () => []],
    ['duplicate', o => [o, {...o, sourceRow:42}]],
    ['same variation with a conflicting pack', o => [o, {...o,sourceRow:44,variationName:o.variationName+' × 2'}]],
    ['missing barcode', o => [{...o,catalog:{...o.catalog, gtin:null}}]],
    ['another barcode', o => [{...o,catalog:{...o.catalog, gtin:'8850138021543'}}]],
    ['another listing', o => [{...o, listingId:'999999'}]],
    ['another option', o => [{...o, variationId:'441871408949'}]],
    ['another SKU', o => [{...o,sellerSku:'IC-006210'}]],
    ['old capture', o => [{...o,catalog:{...o.catalog,captureDate:o.reportDate}}]],
    ['missing catalog', o => [{...o,catalog:null}]],
    ['changed pack', o => [{...o,catalog:{...o.catalog,variationName:o.variationName+' แพ็ก 2'}}]],
    ['another shop', o => [{...o,shopCode:'dr-morepen'}]],
  ])('exact order title and SKU remain blocked with %s', (_reason, change) => {
    const f = exact();
    const p = f.plan(change(f.offer));
    expect(p.status).toBe('review_required');
    expect(p.rows).toHaveLength(0);
    expect(p.columns).toBeFalsy();
  });

  test('even a native option ID needs consistent daily evidence for a renamed order', () => {
    const f = fixture(id);
    Object.assign(f.item.copySourceIdentity, {listingId:f.offer.listingId, variationId:id});
    expect(f.plan([f.offer]).rows[0]).toMatchObject({sku,unit,quantity:7});
    const conflict = {...f.offer,sourceRow:43,variationName:f.offer.variationName+' 2 กล่อง'};
    expect(f.plan([f.offer,conflict]).columns).toBeFalsy();
    expect(f.plan([]).columns).toBeFalsy();
    const label = f.item.name;
    f.item.name = label + ' 2 กล่อง';
    expect(f.plan([f.offer]).columns).toBeFalsy();
    f.item.name = label;
    f.item.copySourceIdentity.sourceSku = 'IC-006210';
    expect(f.plan([f.offer]).columns).toBeFalsy();
  });

  test('a conflicting pack cannot be ignored on the promotional label fallback', () => {
    const f = fixture(id);
    const conflict = {...f.offer,sourceRow:46,variationName:f.offer.variationName+' × 2'};
    expect(f.plan([conflict,f.offer]).columns).toBeFalsy();
    expect(f.plan([f.offer,{...conflict,shopCode:'dr-morepen'}]).status).toBe('ready');
  });
});

test('the Plus option retains its own box and does not inherit the standard bottle decision', () => {
  const f = fixture('441871408949');
  f.item.name = f.offer.title;
  expect(f.plan([f.offer]).rows[0]).toMatchObject({sku:'IC-006210',unit:'กล่อง',quantity:7});
  const plain = fixture('441871408948');
  plain.item.name = plain.offer.title;
  expect(plain.plan([f.offer]).columns).toBeFalsy();
});

test('same Entrasol SKU and GTIN do not authorize a different option or pack', () => {
  const a = fixture('431071039898'), b = fixture('431071039899');
  expect(a.offer.sellerSku).toEqual(b.offer.sellerSku);
  expect(a.offer.catalog.gtin).toEqual(b.offer.catalog.gtin);
  expect(a.plan([b.offer]).status).toBe('review_required');
  expect(a.plan([{ ...a.offer, variationId:b.offer.variationId }]).status).toBe('review_required');
  expect(a.plan([a.offer, { ...a.offer, variationId:b.offer.variationId }]).status).toBe('review_required');
});

test.each([
  ['missing catalog', f => { delete f.offer.catalog; }],
  ['stale catalog', f => { f.offer.catalog.captureDate = f.offer.reportDate; }],
  ['missing source', f => { delete f.offer.catalog.sourceSha256; }],
  ['different barcode', f => { f.offer.catalog.gtin = '9999999999999'; }],
  ['wrong source barcode', f => { f.item.sourceBarcode = '9999999999999'; }],
  ['different seller option', f => { f.offer.catalog.variationName += ' x 9'; }],
  ['changed quantity in all labels', f => { f.offer.catalog.variationName = f.offer.variationName = f.item.variant = '800 กรัม 9 กระป๋อง'; }],
  ['changed size in all titles', f => { f.offer.catalog.title = f.offer.title = f.item.name += ' 900 กรัม'; }],
  ['new SKU in order', f => { f.item.copySourceIdentity.sourceSku = 'IC-999999'; }],
  ['missing order SKU', f => { delete f.item.copySourceIdentity.sourceSku; }],
  ['invalid identity', f => { f.item.copySourceIdentity.invalid = true; }],
  ['different order option', f => { f.item.copySourceIdentity.variationId = '123456789'; }],
  ['different shop', f => { f.offer.shopCode = 'dr-morepen'; }],
  ['different listing', f => { f.offer.listingId = '123456789'; }],
  ['wrong report date', f => { f.offer.reportDate = '2026-12-25'; }],
  ['no order row', f => { f.order.sourceRows = []; }],
])('hold the new lookup for %s', (_why, mutate) => {
  const f = fixture(); mutate(f);
  const p = f.plan([f.offer]);
  expect(p.status).toBe('review_required');
  expect(p.columns).toBeFalsy();
  expect(p.productInsightsAssistedLineCount).toBe(0);
});

test('uses a dated approved alias and honors holds, even with evidence', () => {
  const id = '308143126584';
  const f = fixture(id, approved(id).productReuse.approvedLabels[0]);
  expect(f.plan([f.offer]).rows[0]).toMatchObject({sku:'IC-006284', quantity:7,unit:'แผง'});
  const resolve = buildCopyProductInsightsResolver([f.offer], new Map());
  for (const reasonCode of ['automatic_bundle_or_special_authority_hold','reviewed_copy_source_conflict',
    'copy_pack_evidence_conflict','seller_pos_pack_evidence_conflict','outside_verified_pack_period']) {
    expect(resolve(shopCode, f.item, f.order, {...denied,matchingReview:{reasonCode}}, 0)).toBeNull();
  }
});

test('new orders recheck the digest of the deployed rules separately from copy readiness', () => {
  const f = fixture(), p = f.plan([f.offer]);
  const check = x => checkCopyRelease(x, shopCode, reportDate, reportDate);
  expect(check(p)).toMatchObject({rules:'same', copyReady:true});
  expect(check({...p,verifiedCopyMatcherDigest:undefined}).rules).toBe('unverified');
  expect(check({...p,verifiedCopyMatcherDigest:'1'.repeat(64)}).rules).toBe('different');
  expect(check({...p,productInsightsMatchVersion:'old'}).rules).toBe('different');
  expect(check({...p,confirmedSales:{...p.confirmedSales,salesTotal:null}}).copyReady).toBe(false);
  expect(check({...p,columns:{...p.columns,quantity:'999'}}).copyReady).toBe(false);
  expect(check({...p,rows:p.rows.map(r=>({...r,amountCents:r.amountCents+1}))}).copyReady).toBe(false);
  expect(check(f.plan([]))).toMatchObject({rules:'same',copyReady:false,productLines:1});
  expect(() => check({...p, shopCode:'dr-morepen'})).toThrow();
  expect(() => check({...p, endDate:'2027-01-01'})).toThrow();
});

test('review check requires the entire selected date range even when totals match', () => {
  const f = fixture(), p = f.plan([f.offer]);
  const endDate = '2026-12-31';
  const plan = { ...p, endDate, confirmedSales:{...p.confirmedSales,endDate} };
  const check = dailyReconciliation => checkCopyRelease({...plan,dailyReconciliation},shopCode,reportDate,endDate);
  const day = { date:reportDate, status:'ready', issueCount:0, totalCents:p.totalCents, targetCents:p.targetCents,
    varianceCents:0, cohortTotalCents:p.cohortTotalCents, orderCount:1, confirmedOrderCount:1 };
  const zero = { ...day,date:endDate,totalCents:0,targetCents:0,cohortTotalCents:0,orderCount:0,confirmedOrderCount:0 };
  expect(check([day,zero]).copyReady).toBe(true);
  expect(check(undefined).copyReady).toBe(false);
  expect(check([day]).copyReady).toBe(false);
  expect(check([day,{...zero,date:reportDate}]).copyReady).toBe(false);
  expect(check([day,{...zero,targetCents:null}]).copyReady).toBe(false);
  expect(check([day,{...zero,issueCount:1}]).copyReady).toBe(false);
  expect(check([{...day,varianceCents:-1},{...zero,varianceCents:1}]).copyReady).toBe(false);
});

// Catalog labels in this batch changed within the fortnight. Test reusable
// approvals independently of the evidence fingerprints of the original buyers.
const batch = rules.reviewedCopySourceContracts.filter(c => c.productReuse
  && /^sc-copy-review-202612(?:2\d|3[01])-/.test(c.contractId));
test('the daily reviewed batches are present', () => { expect(batch.length).toBeGreaterThanOrEqual(68); });
test.each(batch.map(c=>[c.contractId,c]))('%s handles a different order and rejects conflicting evidence', (id,c) => {
  const item = { name:c.productName, variant:c.variant, quantity:11, unitPrice:17.52,
    copySourceIdentity:{ sourceSku:c.sourceSku } };
  const date = c.productReuse.validFrom;
  const order = { ...fixture().order,orderNumber:'REPEAT-' + id,items:[item], orderedAt:date+'T02:00:00Z',
    paidAt:date+'T02:30:00Z',itemSubtotal:192.72, lineFinancials:[{netSale:192.72,shopeeProductDiscount:0}] };
  const [part] = c.components;
  const native = { sourceSku:c.sourceSku,listingId:c.evidence.listingId,variationId:c.evidence.variationId };
  const resolve = line => resolveReviewedCopyLine(shopCode, line, {...order,items:[line]}, 0);
  for (const source of [item.copySourceIdentity,native]) {
    expect(resolve({...item,copySourceIdentity:source})).toMatchObject({ sku:c.sourceSku,unit:part.unit,
      factor:part.quantityPerSale,matchingProvenance:{ method:'reviewed_product_option',contractId:id } });
  }
  for (const change of [{sourceSku:'WRONG'},{listingId:'111111111'},{variationId:'222222222'}]) {
    expect(resolve({...item,copySourceIdentity:{...native,...change}})?.sku).toBeUndefined();
  }
  expect(resolve({...item,copySourceIdentity:native,variant:c.variant+' x 99'})?.sku).toBeUndefined();
});
