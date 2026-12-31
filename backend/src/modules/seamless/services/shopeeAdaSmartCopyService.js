const { moneyCents } = require('./shopeeSalesAccounting');
const { enrichShopeeOrderItems } = require('./shopeeProductMatcher');
const rules = require('../data/shopeeAdaSmartCopyRules.v1.json');
const { selectCopyCohort } = require('./shopeeCopyBusinessDate');
const { applyCopyLineEvidence } = require('./shopeeCopyLineEvidence');
const { allocateCents, sellerAllocationPolicy, bundleAllocation, policyReference } = require('./shopeeCopyAllocation');
const { resolveCopySellerVoucher } = require('./shopeeCopySellerVoucher');
const { VERIFIED_COPY_MATCH_VERSION, getVerifiedCopyMatcherDigest, resolveVerifiedCopyMatch, sourceIdentifierConflict } = require('./shopeeVerifiedCopyMatcher');
const { datesInRange, summarizeConfirmedSales } = require('./shopeeConfirmedSalesService');
const {copyIdentityKey,readCopyIdentityEvidence,resolveCopyIdentityEvidence,resolveSupplementalCopyIdentity,copyIdentityHold}=require('./shopeeCopyIdentityEvidence');
const { resolveLiveCopyVariationProduct } = require('./shopeeCopyVariationMatcher');
const { resolveReviewedCopyLine } = require('./shopeeReviewedCopyLines');
const { PRODUCT_INSIGHTS_MATCH_VERSION, buildCopyProductInsightsResolver, readCopyProductInsights } = require('./shopeeCopyProductInsights');

// A matcher version alone cannot detect a reviewed registry left in a checkout.
// Reuse the existing evidence digest once per process, not once per order/day.
const verifiedCopyMatcherDigest = getVerifiedCopyMatcherDigest();

const masters = new Map(rules.masters.map(row => [row.companySku, row]));
const UNIT_LABELS = { bar: 'ก้อน', blister: 'แผง', box: 'กล่อง', can: 'กระป๋อง', jar: 'กระปุก',
  pack: 'แพ็ก', piece: 'ชิ้น', sachet: 'ซอง' };
const safeCode = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(value);
const priceText = cents => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
const optionId = value => typeof value === 'string' && /^\d{1,40}$/u.test(value);
const issueLabel = value => String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
const AUTOMATIC_REVIEW_LABELS = {
  automatic_attributes_or_pack_incomplete: 'ข้อมูลสูตร ขนาด หรือจำนวนต่อแพ็กยังไม่ครบหรือขัดกัน',
  automatic_attributes_or_pack_not_verified: 'ยังไม่มีหลักฐานยืนยันสูตร ขนาด และแพ็กที่ตรงกัน',
  automatic_evidence_conflict: 'หลักฐานจับคู่ระบุรหัสหรือจำนวนต่อแพ็กไม่ตรงกัน',
  automatic_bundle_or_special_authority_hold: 'ชุดหลายสินค้าหรือกฎเฉพาะต้องใช้การจับคู่ที่ยืนยันไว้',
};

function groupCopyIssues(issues, shopCode) {
  const byOption = new Map();
  const groups = [];
  for (const issue of issues) {
    const { productName, variant, option, reason, orderNumber, sourceRow } = issue;
    if (!productName || !orderNumber) {
      groups.push(issue);
      continue;
    }
    const key = JSON.stringify(option?.variationId ? [shopCode,option.variationId]
      : [shopCode,option?.listingId || '',issueLabel(productName),issueLabel(variant)]);
    let group = byOption.get(key);
    if (!group) {
      group = { productName, variant, option, reason, reasons:[], affectedLines:[] };
      byOption.set(key,group);
      groups.push(group);
    }
    if (!group.reasons.includes(reason)) group.reasons.push(reason);
    group.affectedLines.push({ orderNumber, sourceRow, reason, sku:issue.sku,
      ...(issue.components?.length ? { components:issue.components } : {}) });
  }
  return groups;
}

function resolveLegacyCopyProduct(shopCode, item) {
  let override = rules.rules.find(row => row.shopCode === shopCode
    && row.productName === item.name && row.variant === (item.variant || ''));
  const originalMatch = item.productMatch;
  let automaticMatch;
  // Exact catalog results (including unit holds and bundles) keep precedence.
  // Automatic reuse is only for an otherwise unmapped item.
  if (!override && (!originalMatch || originalMatch.status === 'unmapped')) {
    automaticMatch = resolveVerifiedCopyMatch(shopCode, item);
    if (automaticMatch.status === 'matched') override = automaticMatch.rule;
    else return { reason: AUTOMATIC_REVIEW_LABELS[automaticMatch.reasonCode]
      ? `ยังจับคู่รหัส IC/SKU ไม่สำเร็จ: ${AUTOMATIC_REVIEW_LABELS[automaticMatch.reasonCode]}`
      : 'ยังจับคู่รหัส IC/SKU ไม่สำเร็จ', matchingReview: automaticMatch };
  }
  if (override?.companySku || originalMatch?.companySku) {
    const conflict = sourceIdentifierConflict(shopCode, item, override || originalMatch);
    if (conflict) return { reason: 'รหัสต้นทางหรือบาร์โค้ดยังไม่ตรงกับหลักฐานสินค้าและแพ็ก',
      matchingReview: { status: 'review', reasonCode: conflict, candidates: [] } };
  }
  // Component identity and quantity can be verified independently of price.
  // Keep the owner's bundle price review in place until a separate allocation
  // rule is approved; never assign the whole price to each component.
  if (override?.components) {
    const components = override.components.map(row => {
      const master = masters.get(row.companySku);
      return { sku: row.companySku, factor: row.quantityPerSale, unit: master?.unit, name: master?.name };
    });
    if (!components.length || components.some(row => !safeCode(row.sku) || !row.unit
      || !Number.isSafeInteger(row.factor) || row.factor < 1)) {
      return { reason: 'หลักฐาน SKU หรือจำนวนส่วนประกอบ Bundle ไม่ครบ' };
    }
    return { components, authority: override.authority, originalMatch,
      reason: `Bundle จับคู่แล้ว (${components.map(row => `${row.sku} ×${row.factor}`).join(' + ')}) ยังต้องตรวจสอบราคาแยกแต่ละสินค้า` };
  }
  let sku = override?.companySku || originalMatch?.companySku;
  let factor = override?.quantityPerSale || originalMatch?.quantityPerSale || 1;
  if (!override && originalMatch?.status === 'bundle') {
    const components = originalMatch.components || [];
    const skus = [...new Set(components.map(row => row.companySku))];
    if (originalMatch.quantityRuleStatus !== 'verified' || skus.length !== 1 || !skus[0]) {
      return { reason: 'Bundle หลาย SKU ยังไม่มีราคาที่ระบุแยกแต่ละสินค้า' };
    }
    sku = skus[0];
    factor = components.reduce((sum, row) => sum + row.quantityPerSale, 0);
  } else if (!override && originalMatch?.status !== 'matched') {
    return { reason: 'ยังจับคู่รหัส IC/SKU ไม่สำเร็จ' };
  }
  if (!safeCode(sku)) return { reason: 'รหัส IC/SKU ไม่ถูกต้อง' };
  const master = masters.get(sku);
  if (!master) return { sku, reason: 'ยังไม่มีหลักฐานหน่วยฐานของ SKU นี้ใน ERP' };
  const unitReview = rules.unitReviews.find(row => row.companySku === sku && row.variant === item.variant);
  // An evidenced exact shop/product/variant correction resolves its old unit hold.
  // Keep the hold for other identities that happen to share the same SKU/variant.
  if (unitReview && !override) return { sku, reason: unitReview.reason };
  if (!Number.isSafeInteger(factor) || factor < 1 || (!override && (
    originalMatch.quantityRuleStatus === 'requires_validation'
    || (factor > 1 && originalMatch.quantityRuleStatus !== 'verified')
  ))) return { sku, reason: 'ยังไม่ยืนยันตัวคูณจำนวนสินค้าและหน่วยฐาน' };
  const unit = UNIT_LABELS[originalMatch?.quantityUnit] || originalMatch?.quantityUnit;
  const equivalent = rules.unitEquivalences.some(row => row.companySku === sku
    && row.sourceQuantityUnit === originalMatch?.quantityUnit && row.erpUnit === master.unit);
  if (!override && !equivalent && unit && unit !== master.unit) {
    return { sku, packUnitMismatch:true, reason: `หน่วยชุดขาย ${unit} ยังไม่ตรงกับหน่วย ERP ${master.unit}` };
  }
  return { sku, factor, unit: master.unit, name: master.name,
    authority: override?.authority || 'existing_verified_catalog', originalMatch,
    ...(automaticMatch?.provenance ? { matchingProvenance: automaticMatch.provenance } : {}) };
}

function resolveCopyProduct(shopCode,item,identityRecord) {
  const original=resolveLegacyCopyProduct(shopCode,item);
  // A verified exact pack can express the same product in its POS base units.
  // Identifier conflicts and explicit review holds never reach this branch.
  if(original.packUnitMismatch)return copyIdentityHold(shopCode,item)
    || resolveSupplementalCopyIdentity(shopCode,item,masters,original.sku) || original;
  // Existing supported copy lines and explicit financial/unit conflicts keep
  // their precedence. Canonical evidence only fills missing identity/pack data.
  if(!original.reason || !original.reason.startsWith('ยังจับคู่รหัส IC/SKU ไม่สำเร็จ'))return original;
  return copyIdentityHold(shopCode,item) || resolveSupplementalCopyIdentity(shopCode,item,masters)
    || resolveCopyIdentityEvidence(shopCode,item,identityRecord,masters) || original;
}

// Financial amounts stay tied to their source line. Old immutable imports have
// unit prices but no net-sale column per item: use them only when their exact
// total equals the recorded order subtotal and no order discount needs splitting.
function resolveLineAmounts(order, { sellerCents = null, allocationPolicies = [] } = {}) {
  const merchandise = moneyCents(order.itemSubtotal);
  const support = moneyCents(order.shopeeProductDiscount);
  const seller = sellerCents == null ? moneyCents(order.sellerVoucher) : sellerCents;
  if ([merchandise, support, seller].some(value => value == null || !Number.isSafeInteger(value) || value < 0) || seller > merchandise) {
    return { reason: 'องค์ประกอบค่าสินค้าของออเดอร์ไม่ครบหรือไม่ถูกต้อง' };
  }
  const items = order.items || [];
  if (!items.length) return { reason: 'ไม่มีรายการสินค้าในไฟล์คำสั่งซื้อ' };
  const orderTotal = merchandise - seller + support;
  if (!Number.isSafeInteger(orderTotal)) return { reason: 'ยอดเงินเกินความละเอียดที่รองรับ' };
  const financials = order.lineFinancials;
  let sourceAmounts; let sourceNet;
  if (financials != null) {
    if (!Array.isArray(financials) || financials.length !== items.length) return { merchandise, support, seller, orderTotal,
      reason: 'ยอดรายสินค้าต้นทางไม่ตรงกับองค์ประกอบทั้งออเดอร์' };
    const net = financials.map(row => moneyCents(row?.netSale));
    const discounts = financials.map(row => moneyCents(row?.shopeeProductDiscount));
    if (net.every(value => value != null) && discounts.every(value => value != null)
      && net.reduce((sum, value) => sum + value, 0) === merchandise
      && discounts.reduce((sum, value) => sum + value, 0) === support) {
      sourceNet = net;
      sourceAmounts = net.map((value, index) => value + discounts[index]);
    } else {
      return { merchandise, support, seller, orderTotal, reason: 'ยอดรายสินค้าต้นทางไม่ตรงกับองค์ประกอบทั้งออเดอร์' };
    }
  }
  if (items.length === 1) return { merchandise, support, seller, orderTotal,
    amounts: [orderTotal], basis: 'single_source_product_order_components' };
  if (seller) {
    const record = sellerAllocationPolicy(allocationPolicies, order.shopCode);
    if (!record) return { merchandise, support, seller, orderTotal,
      reason: 'ส่วนลดผู้ขายของออเดอร์หลายสินค้า ยังไม่มีหลักฐานแยกแต่ละรายการ' };
    if (!sourceNet && !support) {
      const prices = items.map(item => moneyCents(item.unitPrice) * item.quantity);
      if (items.every(item => moneyCents(item.unitPrice) != null) && prices.every(Number.isSafeInteger)
        && prices.reduce((sum, value) => sum + value, 0) === merchandise) {
        sourceNet = prices; sourceAmounts = prices;
      }
    }
    if (!sourceNet) return { merchandise, support, seller, orderTotal,
      reason: 'ไม่มีค่าสินค้ารายรายการที่ตรวจยอดได้สำหรับแบ่งส่วนลดร้านค้าตามสัดส่วน' };
    const allocatedSellerCents = allocateCents(seller, sourceNet);
    if (!allocatedSellerCents || allocatedSellerCents.some((value, index) => value > sourceNet[index])) {
      return { merchandise, support, seller, orderTotal, reason: 'แบ่งส่วนลดร้านค้าเป็นสตางค์ไม่ได้ ต้องตรวจสอบ' };
    }
    return { merchandise, support, seller, orderTotal,
      amounts: sourceAmounts.map((value, index) => value - allocatedSellerCents[index]),
      basis: 'user_approved_proportional_seller_voucher', sellerAllocation: record, allocatedSellerCents };
  }
  if (sourceAmounts) return { merchandise, support, seller, orderTotal,
    amounts: sourceAmounts, basis: 'source_line_components' };
  if (support) return { merchandise, support, seller, orderTotal,
    reason: 'ส่วนลดสินค้าที่ Shopee สนับสนุน ยังไม่มีหลักฐานแยกแต่ละสินค้าในออเดอร์' };
  const amounts = items.map(item => {
    const cents = moneyCents(item.unitPrice);
    const value = cents == null ? null : cents * item.quantity;
    return Number.isSafeInteger(value) ? value : null;
  });
  if (amounts.some(value => value == null) || amounts.reduce((sum, value) => sum + value, 0) !== merchandise) {
    return { merchandise, support, seller, orderTotal,
      reason: 'ราคาต้นทางรายสินค้าไม่รวมเป็นค่าสินค้าทั้งออเดอร์ ต้องตรวจราคาขายสุทธิรายรายการ' };
  }
  return { merchandise, support, seller, orderTotal, amounts, basis: 'source_unit_prices_exact_subtotal' };
}

function buildAdaSmartCopyPlan(orders, confirmedSales, filters, businessDateCorrections = [], lineFinancialEvidence = [], context = {}) {
  const { shopCode, startDate, endDate } = filters;
  const issues = [];
  const groups = new Map();
  const evidence = new Map();
  const keys = new Set();
  const allocationPolicies = context.allocationPolicies || [];
  const copyIdentities=new Map((context.copyIdentityEvidence?.records||[]).map(r=>[r.key,r]));
  const resolveFromProductInsights = context.resolveFromProductInsights
    || buildCopyProductInsightsResolver(context.productInsights?.rows || [], masters);
  let productInsightsAssistedLineCount = 0;
  const usedPolicies = new Map(); const voucherRestorations = [];
  let merchandiseCents = 0; let supportCents = 0; let sellerCents = 0;
  let cohortCents = 0; let financialComplete = true; let sourceLineCount = 0;
  const addIssue = (reason, order, item, index, sku, components, matchingReview) => {
    const source = item?.copySourceIdentity;
    const option = matchingReview?.option || (!source?.invalid && {
      listingId: optionId(source?.listingId) ? source.listingId : null,
      variationId: optionId(source?.variationId) ? source.variationId : null,
    });
    issues.push({ reason, sku: sku || null,
      ...(components?.length ? { components } : {}),
      ...(matchingReview ? { matchingReview } : {}),
      ...(option && (option.listingId || option.variationId) ? { option } : {}),
      orderNumber: order?.orderNumber || null, sourceRow: order?.sourceRows?.[index] || null,
      productName: item?.name || null, variant: item?.variant || null, listingQuantity: item?.quantity || null });
  };
  if (shopCode === 'all') {
    addIssue('เลือกหนึ่งร้านสำหรับคัดลอกเข้า AdaSmart');
  }
  const dates = datesInRange(startDate, endDate);
  const lineEvidence = applyCopyLineEvidence(orders, lineFinancialEvidence, filters);
  lineEvidence.issues.forEach(issue => addIssue(issue.reason, issue.order));
  const cohort = selectCopyCohort(lineEvidence.orders, businessDateCorrections, filters);
  cohort.issues.forEach(issue => addIssue(issue.reason, issue.order));
  for (const order of cohort.orders) {
    const key = `${order.shopCode}:${order.orderNumber}`;
    if (keys.has(key)) { addIssue('พบออเดอร์ซ้ำในกลุ่มที่ใช้คำนวณ', order); continue; }
    keys.add(key);
    const items = order.items || [];
    sourceLineCount += items.length;
    if (!/^[a-f0-9]{64}$/u.test(order.sourceSha256 || '') || !order.sourceFilename
      || !Number.isFinite(Date.parse(order.observedAt)) || Date.parse(order.paidAt) > Date.parse(order.observedAt)
      || order.sourceRows?.length !== items.length) {
      addIssue('หลักฐานไฟล์คำสั่งซื้อหรือแถวต้นทางไม่ครบ', order);
    }
    evidence.set(order.sourceSha256, { sourceFilename: order.sourceFilename,
      sourceSha256: order.sourceSha256, observedAt: order.observedAt });
    const voucher = resolveCopySellerVoucher(order, context.orderSnapshots, context.sellerVoucherEvidence);
    if (voucher.reason) addIssue(voucher.reason, order);
    if (voucher.sellerCents != null) voucherRestorations.push({ orderNumber: order.orderNumber,
      ...voucher.restoration });
    const money = resolveLineAmounts(order, { sellerCents: voucher.sellerCents, allocationPolicies });
    if (money.sellerAllocation) usedPolicies.set(money.sellerAllocation.policyKey, policyReference(money.sellerAllocation));
    if (money.orderTotal == null) financialComplete = false;
    else {
      cohortCents += money.orderTotal;
      merchandiseCents += money.merchandise; supportCents += money.support; sellerCents += money.seller;
    }
    if (money.reason) { addIssue(money.reason, order); continue; }
    items.forEach((item, index) => {
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
        addIssue('จำนวนสินค้าในไฟล์ไม่ถูกต้อง', order, item, index); return;
      }
      const previous = resolveReviewedCopyLine(shopCode, item, order, index)
        || context.copyVariationResolver?.(shopCode, item, order, index)
        || resolveCopyProduct(shopCode, item,copyIdentities.get(copyIdentityKey(shopCode,item)));
      const product = resolveFromProductInsights(shopCode, item, order, previous, index) || previous;
      if (product.matchingProvenance?.productInsights) productInsightsAssistedLineCount++;
      const bundle = product.components && bundleAllocation(allocationPolicies, shopCode, item, product.components,
        money.amounts[index], product.bundleApproval);
      if (product.reason && !bundle) { addIssue(product.reason, order, item, index, product.sku, product.components, product.matchingReview); return; }
      if (bundle) usedPolicies.set(bundle.record.policyKey, policyReference(bundle.record));
      const parts = bundle?.components || [{ ...product, amountCents: money.amounts[index] }];
      for (const part of parts) {
        const quantity = item.quantity * part.factor;
        if (!Number.isSafeInteger(quantity)) { addIssue('จำนวนหน่วยเกินที่รองรับ', order, item, index); continue; }
        // Do not average gifts into paid sales of the same ERP SKU.
        const groupKey = `${part.sku}:${part.freeGift ? 'gift' : 'paid'}`;
        const group = groups.get(groupKey) || { sku: part.sku, productName: part.name, unit: part.unit,
          ...(part.freeGift ? { freeGift: true } : {}), quantity: 0, amountCents: 0, sources: [] };
        group.quantity += quantity; group.amountCents += part.amountCents;
        group.sources.push({ orderNumber: order.orderNumber, sourceRow: order.sourceRows?.[index],
          sourceSha256: order.sourceSha256, listingQuantity: item.quantity, quantityPerSale: part.factor,
          productName: item.name, variant: item.variant, amountCents: part.amountCents,
          priceBasis: bundle ? 'user_approved_bundle_allocation' : money.basis,
          ...(bundle ? { bundleAllocationPolicyKey: bundle.record.policyKey } : {}),
          ...(part.allocationRole ? { bundleAllocationRole: part.allocationRole } : {}),
          ...(money.sellerAllocation ? { sellerAllocationPolicyKey: money.sellerAllocation.policyKey,
            sourceLineSellerDiscountCents: money.allocatedSellerCents[index] } : {}),
          ...(voucher.sellerCents != null ? { sellerVoucherBasis: 'restored_from_explicit_campaign_evidence',
            voucherId: voucher.restoration.campaignEvidence.voucherId } : {}),
          authority: product.authority, originalMatch: product.originalMatch,
          ...(product.matchingProvenance ? { matchingProvenance: product.matchingProvenance } : {}),
          businessDate: order.copyBusinessDate, dateBasis: order.copyDateBasis,
          ...(order.copyDateCorrection ? { dateCorrectionCaseId: order.copyDateCorrection.evidence.caseId } : {}),
          ...(order.copyLineEvidenceCaseId ? { lineFinancialCaseId: order.copyLineEvidenceCaseId } : {}) });
        groups.set(groupKey, group);
      }
    });
  }
  const rows = [];
  for (const group of [...groups.values()].sort((a, b) => a.sku.localeCompare(b.sku) || Number(Boolean(a.freeGift)) - Number(Boolean(b.freeGift)))) {
    if (!Number.isSafeInteger(group.quantity) || !Number.isSafeInteger(group.amountCents)) {
      addIssue('ยอดรวม SKU เกินที่รองรับ', null, null, null, group.sku); continue;
    }
    const low = Math.floor(group.amountCents / group.quantity);
    const highQuantity = group.amountCents % group.quantity;
    for (const [quantity, cents] of [[highQuantity, low + 1], [group.quantity - highQuantity, low]]) {
      if (quantity) rows.push({ sku: group.sku, productName: group.productName, unit: group.unit,
        quantity, unitPrice: priceText(cents), amountCents: quantity * cents,
        ...(group.freeGift ? { freeGift: true } : {}),
        splitPrice: highQuantity > 0, sources: group.sources });
    }
  }
  const readyTotalCents = rows.reduce((sum, row) => sum + row.amountCents, 0);
  const targetCents = confirmedSales?.status === 'source_backed'
    ? moneyCents(confirmedSales.salesTotal) : null;
  if (targetCents == null || confirmedSales.startDate !== startDate || confirmedSales.endDate !== endDate
    || confirmedSales.shops?.length !== 1 || confirmedSales.shops[0].shopCode !== shopCode
    || !confirmedSales.shops[0].sources?.length) addIssue('Business Insights ของร้านและวันที่เลือกยังไม่ครบ');
  if (targetCents != null && (cohortCents !== targetCents || !financialComplete)) {
    addIssue('ค่าสินค้ารวมส่วนลดที่ Shopee สนับสนุน ยังไม่ตรงกับ Business Insights');
  }
  if (confirmedSales?.orderCount !== keys.size) addIssue('จำนวนออเดอร์ที่ใช้คำนวณไม่ตรงกับ Business Insights');
  // Reuse the proven single-day builder, including private date corrections,
  // line evidence and approved allocations. A matching range total cannot hide
  // opposite daily differences or an absent BI day (distinct from an explicit 0).
  let dailyReconciliation;
  if (dates.length > 1 && shopCode !== 'all') {
    dailyReconciliation = dates.map(date => {
      const dailyFilters = { ...filters, startDate: date, endDate: date };
      const facts = (confirmedSales?.daily || []).filter(row => row.shopCode === shopCode && row.date === date);
      const dailyConfirmed = summarizeConfirmedSales(facts, dailyFilters);
      const dailyPlan = buildAdaSmartCopyPlan(orders, dailyConfirmed, dailyFilters,
        businessDateCorrections, lineFinancialEvidence, { ...context, resolveFromProductInsights });
      return { date, status: dailyPlan.status, orderCount: dailyPlan.orderCount,
        confirmedOrderCount: dailyConfirmed.orderCount, sourceLineCount: dailyPlan.sourceLineCount,
        totalQuantity: dailyPlan.totalQuantity, totalCents: dailyPlan.totalCents,
        cohortTotalCents: dailyPlan.cohortTotalCents, targetCents: dailyPlan.targetCents,
        varianceCents: dailyPlan.varianceCents, issueCount: dailyPlan.issues.length,
        reasons: [...new Set(dailyPlan.issues.map(issue => issue.reason))] };
    });
    for (const day of dailyReconciliation.filter(day => day.status !== 'ready')) {
      issues.push({ reason: 'ข้อมูลหรือยอด Business Insights รายวันยังไม่ผ่านการตรวจ',
        date: day.date, sku: null, orderNumber: null, sourceRow: null, productName: null,
        variant: null, listingQuantity: null });
    }
    if (dailyReconciliation.every(day => day.targetCents != null)
      && (dailyReconciliation.reduce((sum, day) => sum + day.targetCents, 0) !== targetCents
        || dailyReconciliation.reduce((sum, day) => sum + day.confirmedOrderCount, 0) !== confirmedSales?.orderCount)) {
      addIssue('ยอดหรือจำนวนออเดอร์ Business Insights รายวันรวมไม่ตรงกับช่วงวันที่เลือก');
    }
  }
  if (![readyTotalCents, cohortCents, merchandiseCents, supportCents, sellerCents].every(Number.isSafeInteger)) {
    throw new Error('Copy-plan totals exceed supported precision.');
  }
  const ready = issues.length === 0 && financialComplete && targetCents === readyTotalCents;
  return { ...filters, matchingAlgorithmVersion: VERIFIED_COPY_MATCH_VERSION, verifiedCopyMatcherDigest,
    productInsightsMatchVersion: PRODUCT_INSIGHTS_MATCH_VERSION,
    productInsightsReadStatus: context.productInsights?.status || 'not_requested',
    productInsightsAssistedLineCount,
    copyIdentityVersion:`canonical-copy-identity-v1+${rules.supplementalCopyIdentityVersion || 'none'}`,
    copyIdentityReadStatus:context.copyIdentityEvidence?.status || 'not_requested',
    timezone: 'Asia/Bangkok', dateBasis: cohort.corrections.length ? 'verified_business_date' : 'paid_at',
    businessDateCorrections: cohort.corrections, lineFinancialEvidence: lineEvidence.evidence, policyVersion: rules.policyVersion,
    allocationPolicies: [...usedPolicies.values()], sellerVoucherRestorations: voucherRestorations,
    status: ready ? 'ready' : 'review_required', orderCount: keys.size, sourceLineCount,
    skuCount: new Set(rows.map(row => row.sku)).size, rowCount: rows.length, totalQuantity: rows.reduce((sum, row) => sum + row.quantity, 0),
    merchandiseCents, supportCents, sellerCents, cohortTotalCents: financialComplete ? cohortCents : null,
    totalCents: readyTotalCents, targetCents, varianceCents: targetCents == null ? null : readyTotalCents - targetCents,
    rows, issues, issueGroups:groupCopyIssues(issues,shopCode), confirmedSales,
    ...(dailyReconciliation ? { dailyReconciliation } : {}),
    sourceEvidence: [...evidence.values()], masterEvidence: rules.masterEvidence,
    additionalMasterEvidence: rules.additionalMasterEvidence || [],
    columns: ready ? { sku: rows.map(row => row.sku).join('\n'),
      quantity: rows.map(row => String(row.quantity)).join('\n'),
      unitPrice: rows.map(row => row.unitPrice).join('\n') } : null };
}

async function getAdaSmartCopyPlan(filters) {
  const { getOrdersForCopyCohort, listCopyProductInsights } = require('../db/shopeeAdaSmartCopyRepository');
  const { getConfirmedSalesSummary } = require('./shopeeConfirmedSalesService');
  const [cohort, confirmed] = await Promise.all([getOrdersForCopyCohort(filters), getConfirmedSalesSummary(filters)]);
  const { orders, businessDateCorrections, lineFinancialEvidence } = cohort;
  const enriched = orders.map(order => ({ ...order, items: enrichShopeeOrderItems(order.shopCode, order.items) }));
  const [copyIdentityEvidence, productInsights] = await Promise.all([
    readCopyIdentityEvidence(enriched),
    readCopyProductInsights(filters.shopCode, enriched, listCopyProductInsights),
  ]);
  return buildAdaSmartCopyPlan(enriched, confirmed, filters, businessDateCorrections, lineFinancialEvidence, {
    ...cohort,copyIdentityEvidence,productInsights,
    ...(filters.shopCode === 'sc-drug-store' ? { copyVariationResolver:resolveLiveCopyVariationProduct } : {}),
  });
}

module.exports = { buildAdaSmartCopyPlan, getAdaSmartCopyPlan, resolveCopyProduct, resolveLineAmounts };
