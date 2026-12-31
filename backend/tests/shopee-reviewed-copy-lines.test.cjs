'use strict';

const { buildReviewedCopyLineResolver, reviewedCopyLineFingerprint, reviewedCopyProductDigest } =
  require('../src/modules/seamless/services/shopeeReviewedCopyLines');
const { buildAdaSmartCopyPlan } = require('../src/modules/seamless/services/shopeeAdaSmartCopyService');
const SC='sc-drug-store';
const master={companySku:'TEST-BASE',unit:'ขวด',name:'Synthetic base bottle'};
const part={companySku:'TEST-BASE',quantityPerSale:12,unit:'ขวด',productName:master.name,
  smallFactor:1,active:true,baseUnitBarcode:'1234567890123'};

function fixture({variant='12 bottles',factor=12,number='SYNTHETIC-REVIEW',sku='TEST-BASE',components}={}){
  const item={name:'Synthetic reviewed product',variant,quantity:2,unitPrice:120,
    copySourceIdentity:{sourceSku:sku},productMatch:{status:'unmapped'}};
  const order={shopCode:SC,orderNumber:number,orderedAt:'2026-11-05T00:00:00Z',paidAt:'2026-11-05T01:00:00Z',
    observedAt:'2026-11-06T01:00:00Z',sourceSha256:'b'.repeat(64),sourceFilename:'synthetic.xlsx',sourceRows:[2],
    itemSubtotal:240,sellerVoucher:0,shopeeProductDiscount:0,
    lineFinancials:[{netSale:240,shopeeProductDiscount:0}],items:[item]};
  const contract={contractId:'synthetic-reviewed-line',scope:'accounting_copy_only',shopCode:SC,
    productName:item.name,variant,sourceSku:sku,components:components||[{...part,quantityPerSale:factor}],
    evidence:{masterSourceSha256:'c'.repeat(64),reviewSourceSha256:'d'.repeat(64),reviewedAt:'2026-11-06T02:00:00Z'},
    bindings:[{fingerprint:reviewedCopyLineFingerprint(SC,item,order,0),sourceSha256:order.sourceSha256,sourceRow:2}]};
  return {item,order,contract,registry:{masters:[master],reviewedCopySourceContracts:[contract]}};
}

test('a reviewed order keeps its SKU and pack through rolling files without expanding to new orders',()=>{
  const {item,order,registry}=fixture();const resolve=buildReviewedCopyLineResolver(registry);
  expect(resolve(SC,item,order,0)).toMatchObject({sku:'TEST-BASE',factor:12,unit:'ขวด',
    matchingProvenance:{method:'reviewed_order_source_equivalence',reviewedSourceRow:2}});
  const rolled={...order,sourceSha256:'e'.repeat(64),sourceRows:[200],sourceFilename:'later.xlsx',observedAt:'2026-11-07T00:00:00Z'};
  expect(resolve(SC,item,rolled,0)).toMatchObject({sku:'TEST-BASE',factor:12,
    matchingProvenance:{reviewedSourceSha256:order.sourceSha256,reviewedSourceRow:2}});
  expect(resolve(SC,item,{...rolled,orderNumber:'SYNTHETIC-UNREVIEWED'},0)).toBeNull();
  expect(resolve('dr-morepen',item,order,0)).toBeNull();
});

test.each([
  ['quantity',(item)=>{item.quantity=1;}],['unit price',(item)=>{item.unitPrice=119;}],
  ['SKU',(item)=>{item.copySourceIdentity.sourceSku='OTHER';}],['invalid SKU',(item)=>{item.copySourceIdentity.invalid=true;}],
  ['name',(item)=>{item.name+=' changed';}],['pack',(item)=>{item.variant='10 bottles';}],
  ['native variation',(item)=>{item.copySourceIdentity.variationId='999';}],
  ['direct barcode',(item)=>{item.barcode='1234567890123';}],
  ['payment time',(_,order)=>{order.paidAt='2026-11-05T02:00:00Z';}],
  ['creation time',(_,order)=>{order.orderedAt='2026-11-04T00:00:00Z';}],
  ['line money',(_,order)=>{order.lineFinancials[0].netSale=239;}],
  ['Shopee support',(_,order)=>{order.shopeeProductDiscount=1;}],
])('changed %s cannot borrow an earlier reviewed order line',(_,change)=>{
  const {item,order,registry}=fixture();const resolve=buildReviewedCopyLineResolver(registry);
  change(item,order);expect(resolve(SC,item,order,0)).toBeNull();
});

test('one shared bottle SKU does not merge single, 10-bottle and 12-bottle quantity contracts',()=>{
  const fixtures=[1,10,12].map(factor=>fixture({variant:`${factor} bottles`,factor,number:`SYNTHETIC-${factor}`}));
  const resolve=buildReviewedCopyLineResolver({masters:[master],reviewedCopySourceContracts:fixtures.map(f=>f.contract)});
  for(const f of fixtures)expect(resolve(SC,f.item,f.order,0).factor).toBe(f.contract.components[0].quantityPerSale);
  expect(resolve(SC,{...fixtures[0].item,variant:'24 bottles'},fixtures[0].order,0)).toBeNull();
});

test.each([
  ['missing hash',c=>{c.evidence.masterSourceSha256='';}],
  ['wrong scope',c=>{c.scope='physical_stock';}],
  ['inactive POS',c=>{c.components[0].active=false;}],
  ['non-base POS factor',c=>{c.components[0].smallFactor=12;}],
  ['unknown barcode',c=>{c.components[0].baseUnitBarcode='';}],
  ['zero quantity',c=>{c.components[0].quantityPerSale=0;}],
  ['duplicate components',c=>{c.components.push({...c.components[0]});}],
])('a matched review still blocks %s',(_,change)=>{
  const {item,order,registry,contract}=fixture();change(contract);
  expect(buildReviewedCopyLineResolver(registry)(SC,item,order,0).reason).toBeTruthy();
});

test('conflicting ERP units, duplicate proofs and missing current source rows fail closed',()=>{
  const {item,order,registry,contract}=fixture();
  expect(buildReviewedCopyLineResolver({...registry,masters:[{...master,unit:'แผง'}]})(SC,item,order,0).reason).toBeTruthy();
  expect(buildReviewedCopyLineResolver({...registry,reviewedCopySourceContracts:[contract,contract]})(SC,item,order,0).reason).toBeTruthy();
  expect(buildReviewedCopyLineResolver(registry)(SC,item,{...order,sourceRows:[]},0).reason).toBeTruthy();
  expect(buildReviewedCopyLineResolver(registry)(SC,item,{...order,sourceSha256:'invalid'},0).reason).toBeTruthy();
});

test('reviewed kit identity needs its own approved allocation and keeps two needle boxes positive',()=>{
  const components=[{...part,companySku:'TEST-METER',quantityPerSale:1,unit:'กล่อง'},
    {...part,companySku:'TEST-STRIPS',quantityPerSale:1,unit:'กล่อง'},
    {...part,companySku:'TEST-NEEDLES',quantityPerSale:2,unit:'กล่อง'}];
  const f=fixture({variant:'reviewed 100-needle kit',components});
  f.contract.evidence.ownerContentsResponseSha256='f'.repeat(64);
  const resolve=buildReviewedCopyLineResolver({...f.registry,masters:[]});
  const filters={shopCode:SC,startDate:'2026-11-05',endDate:'2026-11-05'};
  const confirmed={...filters,status:'source_backed',salesTotal:240,orderCount:1,
    shops:[{shopCode:SC,sources:[{sourceSha256:'a'.repeat(64)}]}]};
  const context={copyVariationResolver:resolve};
  expect(buildAdaSmartCopyPlan([f.order],confirmed,filters,[],[],context)).toMatchObject({status:'review_required',columns:null});
  const policy={shopCode:SC,policyKey:'synthetic-kit-100',enabled:true,approvedBy:'synthetic-owner',
    approvedAt:'2026-11-06T03:00:00Z',approval:{kind:'user_confirmed_allocation',caseId:'synthetic-owner',responseSha256:'a'.repeat(64)},
    policy:{type:'bundle',method:'primary_component_with_nominal_secondary_lines',productName:f.item.name,
      variant:f.item.variant,primarySku:'TEST-METER',components:[{sku:'TEST-METER',factor:1,weight:1},
        {sku:'TEST-STRIPS',factor:1,weight:0,nominalLineCentsPerSale:10},
        {sku:'TEST-NEEDLES',factor:2,weight:0,nominalLineCentsPerSale:10}]}};
  const plan=buildAdaSmartCopyPlan([f.order],confirmed,filters,[],[],{...context,allocationPolicies:[policy]});
  expect(plan).toMatchObject({status:'ready',issues:[],totalCents:24000,targetCents:24000});
  expect(plan.rows.find(r=>r.sku==='TEST-NEEDLES')).toMatchObject({quantity:4,unitPrice:'0.05',amountCents:20});
  expect(plan.rows.reduce((sum,r)=>sum+r.amountCents,0)).toBe(24000);
  const missingOwner=structuredClone(f.registry);delete missingOwner.reviewedCopySourceContracts[0].evidence.ownerContentsResponseSha256;
  expect(buildReviewedCopyLineResolver(missingOwner)(SC,f.item,f.order,0).reason).toBeTruthy();
});

function reusableFixture() {
  const f=fixture();
  f.contract.productReuse={status:'verified',validFrom:'2026-11-05',sourceIdentity:{sourceSku:'TEST-BASE'}};
  f.contract.productReuse.approvalDigest=reviewedCopyProductDigest(f.contract);
  f.order={...f.order,orderNumber:'SYNTHETIC-NEW-ORDER',orderedAt:'2026-11-18T00:00:00Z',
    paidAt:'2026-11-18T01:00:00Z',observedAt:'2026-11-19T01:00:00Z',sourceSha256:'e'.repeat(64),sourceRows:[300]};
  return f;
}

test('an explicit product approval survives new orders and prices while keeping the pack and source amount',()=>{
  const f=reusableFixture();
  const item={...f.item,quantity:3,unitPrice:99};
  const order={...f.order,items:[item],itemSubtotal:297,lineFinancials:[{netSale:297,shopeeProductDiscount:0}]};
  const resolve=buildReviewedCopyLineResolver(f.registry);
  expect(resolve(SC,item,order,0)).toMatchObject({sku:'TEST-BASE',factor:12,unit:'ขวด',
    matchingProvenance:{method:'reviewed_product_option',contractId:f.contract.contractId}});
  const filters={shopCode:SC,startDate:'2026-11-18',endDate:'2026-11-18'};
  const confirmed={...filters,status:'source_backed',salesTotal:297,orderCount:1,
    shops:[{shopCode:SC,sources:[{sourceSha256:'a'.repeat(64)}]}]};
  const plan=buildAdaSmartCopyPlan([order],confirmed,filters,[],[],{copyVariationResolver:resolve});
  expect(plan).toMatchObject({status:'ready',totalQuantity:36,totalCents:29700,targetCents:29700,issues:[]});
  expect(plan.columns).not.toBeNull();
  expect(resolve('dr-morepen',item,{...order,shopCode:'dr-morepen'},0)).toBeNull();
  const prior=fixture();
  expect(resolve(SC,prior.item,prior.order,0).matchingProvenance.method).toBe('reviewed_order_source_equivalence');
});

test.each([
  ['SKU',f=>{f.item.copySourceIdentity.sourceSku='OTHER';}],
  ['missing source metadata',f=>{delete f.item.copySourceIdentity;}],
  ['invalid source metadata',f=>{f.item.copySourceIdentity.invalid=true;}],
  ['new native ID',f=>{f.item.copySourceIdentity.variationId='999';}],
  ['direct barcode',f=>{f.item.barcode='1234567890123';}],
  ['changed approved factor',f=>{f.contract.components[0].quantityPerSale=10;}],
  ['changed approved unit',f=>{f.contract.components[0].unit='กล่อง';}],
  ['changed effective date',f=>{f.contract.productReuse.validFrom='2026-11-01';}],
  ['disabled approval',f=>{f.contract.productReuse.status='revoked';}],
  ['missing reviewed source',f=>{f.contract.bindings[0].sourceSha256='';}],
  ['new conflict',f=>{f.registry.copyIdentityHolds=[{shopCode:SC,productName:f.item.name,variant:f.item.variant}];}],
  ['contradictory pack rule',f=>{f.registry.rules=[{shopCode:SC,productName:f.item.name,variant:f.item.variant,
    companySku:'TEST-BASE',quantityPerSale:10}];}],
])('a reusable approval blocks %s for a new order',(_,change)=>{
  const f=reusableFixture();change(f);
  const product=buildReviewedCopyLineResolver(f.registry)(SC,f.item,f.order,0);
  expect(product).toMatchObject({reason:expect.any(String),matchingReview:{status:'review'}});
  expect(product.sku).toBeUndefined();
});

test('changed names and options need their own evidence, and SKU-only or swapped-SKU reuse stays blocked',()=>{
  const f=reusableFixture(),resolve=buildReviewedCopyLineResolver(f.registry);
  expect(resolve(SC,{...f.item,name:'New unverified title'},f.order,0)).toBeNull();
  expect(resolve(SC,{...f.item,variant:'10 bottles'},f.order,0)).toBeNull();
  f.contract.sourceSku='OTHER';
  f.contract.productReuse.sourceIdentity.sourceSku='OTHER';
  f.item.copySourceIdentity.sourceSku='OTHER';
  f.contract.productReuse.approvalDigest=reviewedCopyProductDigest(f.contract);
  expect(buildReviewedCopyLineResolver(f.registry)(SC,f.item,f.order,0).reason).toBeTruthy();
});

test('an approved rename reuses the same option and pack on new orders while the original name still works',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const resolve=buildReviewedCopyLineResolver(data);
  const contract=data.reviewedCopySourceContracts.find(c=>c.contractId==='sc-copy-review-20261126-11');
  const [alias]=contract.productReuse.approvedLabels;
  const original={name:contract.productName,variant:contract.variant,copySourceIdentity:{sourceSku:'IC-000017'}};
  const renamed={...original,name:alias.productName,variant:alias.variant};
  const identifiers={sourceSku:'IC-000017',listingId:alias.listingId,variationId:alias.variationId};
  const before={...reusableFixture().order,orderedAt:'2026-12-02T16:59:59Z'};
  const after={...before,orderedAt:'2026-12-02T17:00:00Z'};
  const match={sku:'IC-000017',unit:'ชิ้น',factor:12};
  expect(resolve(SC,original,before,0)).toMatchObject(match);
  expect(resolve(SC,{...original,copySourceIdentity:identifiers},after,0)).toMatchObject(match);
  expect(resolve(SC,renamed,after,0)).toMatchObject(match);
  expect(resolve(SC,{...renamed,copySourceIdentity:identifiers},after,0)).toMatchObject(match);
  expect(resolve(SC,renamed,before,0)).toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...renamed,variant:'3 นิ้วConform 24ม้วน',copySourceIdentity:identifiers},after,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...renamed,copySourceIdentity:{...identifiers,sourceSku:'IC-000018'}},after,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...renamed,copySourceIdentity:{...identifiers,variationId:'999'}},after,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve('dr-morepen',renamed,{...after,shopCode:'dr-morepen'},0)).toBeNull();

  const altered=structuredClone(data);
  const changed=altered.reviewedCopySourceContracts.find(c=>c.contractId===contract.contractId);
  changed.productReuse.approvedLabels[0].validFrom='2026-12-02';
  expect(buildReviewedCopyLineResolver(altered)(SC,renamed,after,0)).toMatchObject({matchingReview:{status:'review'}});
});

test.each([
  ['23','IC-004872','ชิ้น',10],
  ['31','IC-005882','ซอง',3],
  ['39','630010028','ซอง',20],
  ['40','IC-005779','แผง',1],
])('December seller pack %s expands only to the confirmed POS base units', (suffix,sku,unit,factor)=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const rule=data.reviewedCopySourceContracts.find(c=>c.contractId==='sc-copy-review-20261209-'+suffix);
  const resolve=buildReviewedCopyLineResolver(data);
  const order={...reusableFixture().order,orderedAt:'2026-12-10T00:00:00Z'};
  const item={name:rule.productName,variant:rule.variant,copySourceIdentity:{sourceSku:sku}};
  expect(resolve(SC,item,order,0)).toMatchObject({sku,unit,factor});
});

test('pack versions use creation time, hold gaps or overlaps, and preserve older orders',()=>{
  const f=reusableFixture();
  f.contract.productReuse.validThrough='2026-11-18';
  f.contract.productReuse.approvalDigest=reviewedCopyProductDigest(f.contract);
  const later=structuredClone(f.contract);
  later.contractId='synthetic-repack';
  later.bindings=[];
  later.components[0].quantityPerSale=10;
  later.productReuse.validFrom='2026-11-19';
  later.productReuse.validThrough=null;
  later.bindings=[{fingerprint:'f'.repeat(64),sourceSha256:'a'.repeat(64),sourceRow:7}];
  later.productReuse.approvalDigest=reviewedCopyProductDigest(later);
  const registry={...f.registry,reviewedCopySourceContracts:[f.contract,later]};
  const resolve=buildReviewedCopyLineResolver(registry);
  expect(resolve(SC,f.item,{...f.order,orderedAt:'2026-11-18T16:59:59Z'},0).factor).toBe(12);
  expect(resolve(SC,f.item,{...f.order,orderedAt:'2026-11-18T17:00:00Z'},0).factor).toBe(10);
  expect(resolve(SC,f.item,{...f.order,orderedAt:'2026-11-04T16:59:59Z'},0)).toBeNull();
  later.productReuse.validFrom='2026-11-20';
  later.productReuse.approvalDigest=reviewedCopyProductDigest(later);
  expect(buildReviewedCopyLineResolver(registry)(SC,f.item,{...f.order,orderedAt:'2026-11-19T00:00:00Z'},0).reason).toBeTruthy();
  later.productReuse.validFrom='2026-11-18';
  later.productReuse.approvalDigest=reviewedCopyProductDigest(later);
  expect(buildReviewedCopyLineResolver(registry)(SC,f.item,f.order,0).reason).toBeTruthy();
  f.contract.productReuse.validThrough='invalid';
  expect(buildReviewedCopyLineResolver(registry)(SC,f.item,f.order,0).reason).toBeTruthy();
});

test('the promoted SC approvals retain their individually reviewed SKU, ERP unit and pack on new orders',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const promoted=data.reviewedCopySourceContracts.filter(c=>c.productReuse&&!c.productReuse.bundleAllocation
    &&c.contractId.startsWith('sc-copy-review-20261113-'));
  expect(promoted).toHaveLength(54);
  const resolve=buildReviewedCopyLineResolver(data);
  for(const c of promoted) {
    const item={name:c.productName,variant:c.variant,quantity:1,unitPrice:100,copySourceIdentity:{...c.productReuse.sourceIdentity}};
    const trustedDate=c.productReuse.validFrom;
    const order={...reusableFixture().order,orderedAt:trustedDate+'T05:00:00Z',
      paidAt:trustedDate+'T05:01:00Z',items:[item]};
    const part=c.components[0];
    expect(resolve(SC,item,order,0)).toMatchObject({sku:part.companySku,unit:part.unit,factor:part.quantityPerSale,
      matchingProvenance:{method:'reviewed_product_option',contractId:c.contractId}});
  }
});

test('all fifteen former order-only options resolve a new order through the confirmed current option',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const resolve=buildReviewedCopyLineResolver(data);
  const historicalSuffixes=['03','04','05','06','10','27','39','40','43','44','49','52','54','59','60'];
  for(const suffix of historicalSuffixes){
    const old=data.reviewedCopySourceContracts.find(row=>row.contractId==='sc-copy-review-20261113-'+suffix);
    const current=old.evidence.reuseContinuationContractId
      ? data.reviewedCopySourceContracts.find(row=>row.contractId===old.evidence.reuseContinuationContractId) : old;
    const labels=[current,...(current.productReuse.approvedLabels||[])];
    for(const label of labels){
      const order={...reusableFixture().order,orderNumber:'NEW-SC-ORDER-'+suffix,orderedAt:'2026-12-10T01:00:00Z'};
      const item={name:label.productName,variant:label.variant,copySourceIdentity:{sourceSku:current.sourceSku}};
      const {listingId,variationId}=current.evidence;
      const identified={...item,copySourceIdentity:{...item.copySourceIdentity,listingId,variationId}};
      const [{companySku,unit,quantityPerSale}]=current.components;
      const match={sku:companySku,unit,factor:quantityPerSale,
        matchingProvenance:{method:'reviewed_product_option',contractId:current.contractId}};
      expect(resolve(SC,item,order,0)).toMatchObject(match);
      expect(resolve(SC,identified,order,0)).toMatchObject(match);
      expect(resolve(SC,{...identified,variant:label.variant+' — แพ็กเปลี่ยน'},order,0))
        .toMatchObject({matchingReview:{status:'review'}});
      expect(resolve(SC,{...identified,copySourceIdentity:{sourceSku:'WRONG',listingId,variationId}},order,0))
        .toMatchObject({matchingReview:{status:'review'}});
    }
  }
});

test.each([
  ['sc-copy-review-20261113-27','sc-copy-review-20261113-62','2026-11-10','2026-11-11','2026-11-12',10,12,'ขวด'],
  ['sc-copy-review-20261113-44','sc-copy-review-20261203-orderall-pack-02','2026-11-26','2026-11-27','2026-12-01',1,1,'กระปุก'],
])('the confirmed versions for %s preserve separate source evidence and hold the gap',
  (oldId,currentId,lastOld,gap,firstCurrent,priorFactor,currentFactor,unit)=>{
    const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
    const resolve=buildReviewedCopyLineResolver(data);
    const old=data.reviewedCopySourceContracts.find(row=>row.contractId===oldId);
    const current=data.reviewedCopySourceContracts.find(row=>row.contractId===currentId);
    const order={...reusableFixture().order,orderNumber:'NEW-VERSION-REPLAY'};
    const itemFor=row=>({name:row.productName,variant:row.variant,barcode:row.evidence.sellerGtin,
      copySourceIdentity:{sourceSku:row.sourceSku,listingId:row.evidence.listingId,variationId:row.evidence.variationId}});
    const on=date=>({...order,orderedAt:date+'T01:00:00Z'});
    expect(resolve(SC,itemFor(old),on(lastOld),0)).toMatchObject({sku:old.sourceSku,unit,factor:priorFactor});
    expect(resolve(SC,itemFor(current),on(firstCurrent),0)).toMatchObject({sku:current.sourceSku,unit,factor:currentFactor});
    expect(resolve(SC,itemFor(old),on(gap),0)).toMatchObject({matchingReview:{status:'review'}});
    expect(resolve(SC,itemFor(old),on(firstCurrent),0)).toMatchObject({matchingReview:{status:'review'}});
  });

test('the reviewed Air-X mint blister stays separate from the 50-blister option with the same SKU',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contractId='sc-copy-review-20261201-air-x-mint-renamed';
  const {productName,variant}=data.reviewedCopySourceContracts.find(c=>c.contractId===contractId);
  const resolve=buildReviewedCopyLineResolver(data);
  const order={...reusableFixture().order,orderedAt:'2026-11-27T05:00:00Z',paidAt:'2026-11-27T05:01:00Z'};
  const item={name:productName,variant,copySourceIdentity:{sourceSku:'630010148'}};
  expect(resolve(SC,item,order,0)).toMatchObject({sku:'630010148',unit:'แผง',factor:1,
    matchingProvenance:{method:'reviewed_product_option',contractId}});
  expect(resolve(SC,{...item,copySourceIdentity:{sourceSku:'630010148',listingId:'51315697309',
    variationId:'366341634056'}},order,0)).toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,variant:'รสมิ้นต์ 1 กล่อง,1 กล่อง 50 แผง'},order,0)).toBeNull();
});

test('the 20 owner-confirmed SC options replay on new orders with their exact POS units and pack quantities',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const reviewed=data.reviewedCopySourceContracts.filter(c=>c.contractId.startsWith('sc-copy-review-20261201-owner-pack-'));
  expect(reviewed).toHaveLength(20);
  const resolve=buildReviewedCopyLineResolver(data);
  const order={...reusableFixture().order,orderedAt:'2026-12-02T05:00:00Z',paidAt:'2026-12-02T05:01:00Z'};
  const packSizes={
    'IC-006157':24,
    'IC-006159':24,
    '630010028':40,
    'IC-004749':12,
  };
  for(const contract of reviewed){
    const [part]=contract.components;
    const item={name:contract.productName,variant:contract.variant,quantity:1,unitPrice:100,
      copySourceIdentity:{sourceSku:contract.sourceSku}};
    expect(contract.evidence.ownerPackConfirmationSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(resolve(SC,item,order,0)).toMatchObject({sku:part.companySku,unit:part.unit,
      factor:packSizes[part.companySku]||1,matchingProvenance:{
        method:'reviewed_product_option',contractId:contract.contractId}});
    expect(resolve(SC,{...item,copySourceIdentity:{sourceSku:'OTHER-ITEM'}},order,0))
      .toMatchObject({matchingReview:{status:'review'}});
    expect(resolve(SC,{...item,variant:'Different unapproved pack'},order,0)).toBeNull();
  }
});

function missingSkuFixture() {
  const f=reusableFixture();
  delete f.item.copySourceIdentity;
  f.contract.sourceSku='';
  f.contract.productReuse.sourceIdentity={};
  f.contract.evidence.sourceIdentityLink={
    kind:'unique_seller_option_packaging_barcode_pos',uniqueSellerOption:true,sellerSku:'',
    listingId:'100',variationId:'200',sellerSourceRow:12,descriptionSourceRow:20,
    sellerSourceSha256:'1'.repeat(64),descriptionSourceSha256:'2'.repeat(64),
    packagingPhotoSha256:'3'.repeat(64),posSourceSha256:f.contract.evidence.masterSourceSha256,
    packagingBarcode:f.contract.components[0].baseUnitBarcode,
  };
  f.contract.productReuse.approvalDigest=reviewedCopyProductDigest(f.contract);
  return f;
}

test('missing Order All SKU needs a unique Seller option and independent packaging-barcode/POS proof',()=>{
  const f=missingSkuFixture();
  expect(buildReviewedCopyLineResolver(f.registry)(SC,f.item,f.order,0)).toMatchObject({
    sku:'TEST-BASE',factor:12,unit:'ขวด',matchingProvenance:{method:'reviewed_product_option'},
  });
  const noApproval=structuredClone(f.registry);
  delete noApproval.reviewedCopySourceContracts[0].productReuse;
  expect(buildReviewedCopyLineResolver(noApproval)(SC,f.item,f.order,0)).toBeNull();
});

test.each([
  ['sc-copy-review-20261118-08','IC-001444','ถุง'],
  ['sc-copy-review-20261122-14','IC-004143','กล่อง'],
])('reviewed option %s accepts new corroborating fields in rolling Order All exports',(contractId,sku,unit)=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const c=data.reviewedCopySourceContracts.find(row=>row.contractId===contractId);
  const {listingId,variationId}=c.evidence.sourceIdentityLink;
  const resolve=buildReviewedCopyLineResolver(data);
  const {order}=reusableFixture();
  const item={name:c.productName,variant:c.variant};
  const late={...order,orderedAt:'2026-11-24T05:00:00Z'};
  for(const copySourceIdentity of [{sourceSku:sku},{listingId,variationId},{sourceSku:sku,listingId,variationId}]) {
    expect(resolve(SC,{...item,copySourceIdentity},late,0)).toMatchObject({sku,unit,factor:1,
      matchingProvenance:{listingId,variationId,contractId}});
  }
  expect(resolve(SC,{...item,copySourceIdentity:{sourceSku:sku,listingId:'999',variationId}},late,0))
    .toMatchObject({matchingReview:{status:'review',option:{listingId,variationId}}});
});

test('same shop and variation group pack, unit and SKU conflicts with their source rows',()=>{
  const f=missingSkuFixture();
  const option={listingId:'100',variationId:'200'};
  f.registry.rules=[{shopCode:SC,productName:'new title',variant:f.item.variant,companySku:'TEST-BASE',
    quantityPerSale:12,evidence:{erpUnit:'กล่อง'}}];
  const resolve=buildReviewedCopyLineResolver(f.registry);
  const variants=[
    {...f.item,name:'new title',copySourceIdentity:option},
    {...f.item,variant:'10 bottles',copySourceIdentity:option},
    {...f.item,copySourceIdentity:{...option,sourceSku:'OTHER'}},
  ];
  const orders=variants.map((item,index)=>({...f.order,orderNumber:`SYNTHETIC-${index}`,sourceRows:[300+index],items:[item]}));
  for (const order of orders) {
    const product=resolve(SC,order.items[0],order,0);
    expect(product).toMatchObject({matchingReview:{status:'review',option}});
    expect(product.sku).toBeUndefined();
  }
  expect(resolve('dr-morepen',orders[0].items[0],{...orders[0],shopCode:'dr-morepen'},0)).toBeNull();
  const filters={shopCode:SC,startDate:'2026-11-18',endDate:'2026-11-18'};
  const confirmed={...filters,status:'source_backed',salesTotal:720,orderCount:3,
    shops:[{shopCode:SC,sources:[{sourceSha256:'a'.repeat(64)}]}]};
  const plan=buildAdaSmartCopyPlan(orders,confirmed,filters,[],[],{copyVariationResolver:resolve});
  expect(plan).toMatchObject({status:'review_required',columns:null,rows:[],issues:Array(3).fill(expect.any(Object)),
    issueGroups:[{option,reasons:expect.arrayContaining([
      'ชื่อตัวเลือกหรือสินค้าเปลี่ยน ต้องยืนยันว่าแพ็กเดิมยังใช้ได้',
    ]),affectedLines:orders.map(order=>({orderNumber:order.orderNumber,sourceRow:order.sourceRows[0]}))}]});
});

test('stable IDs allow formatting changes and keep two pack options on the same SKU separate',()=>{
  const f=missingSkuFixture();
  const smaller=structuredClone(f.contract);
  smaller.contractId='synthetic-smaller-pack';
  smaller.variant='6 bottles';
  smaller.components[0].quantityPerSale=6;
  smaller.evidence.sourceIdentityLink.variationId='201';
  smaller.productReuse.approvalDigest=reviewedCopyProductDigest(smaller);
  f.registry.reviewedCopySourceContracts.push(smaller);
  const resolve=buildReviewedCopyLineResolver(f.registry);
  const item={...f.item,name:f.item.name.toUpperCase(),copySourceIdentity:{listingId:'100',variationId:'200'}};
  expect(resolve(SC,item,f.order,0)).toMatchObject({sku:'TEST-BASE',factor:12,unit:'ขวด'});
  expect(resolve(SC,{...item,variant:'6 bottles',copySourceIdentity:{listingId:'100',variationId:'201'}},f.order,0))
    .toMatchObject({sku:'TEST-BASE',factor:6,unit:'ขวด'});
  expect(resolve(SC,{...item,variant:'6 bottles'},f.order,0)).toMatchObject({matchingReview:{status:'review'}});
});

test.each([
  ['photograph',f=>{delete f.contract.evidence.sourceIdentityLink.packagingPhotoSha256;}],
  ['unique Seller option',f=>{f.contract.evidence.sourceIdentityLink.uniqueSellerOption=false;}],
  ['POS barcode',f=>{f.contract.evidence.sourceIdentityLink.packagingBarcode='9999999999999';}],
  ['POS evidence',f=>{f.contract.evidence.sourceIdentityLink.posSourceSha256='a'.repeat(64);}],
  ['Seller ID',f=>{f.contract.evidence.sourceIdentityLink.variationId='unknown';}],
  ['source SKU conflict',f=>{f.item.copySourceIdentity={sourceSku:'OTHER'};}],
  ['unexpected native ID',f=>{f.item.copySourceIdentity={variationId:'999'};}],
])('missing source SKU cannot borrow incomplete or conflicting %s proof',(_,change)=>{
  const f=missingSkuFixture();change(f);
  f.contract.productReuse.approvalDigest=reviewedCopyProductDigest(f.contract);
  expect(buildReviewedCopyLineResolver(f.registry)(SC,f.item,f.order,0).reason).toBeTruthy();
});

test('the newly evidenced packs retain five sachets, twenty sachets, one GEN-DM bag and three Kangaroo cans',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const resolve=buildReviewedCopyLineResolver(data);
  for(const [id,sku,unit,factor] of [
    ['02','IC-005328','ซอง',5],['08','IC-001444','ถุง',1],['12','IC-005480','กล่อง',1],
    ['18','IC-004647','ซอง',20],['21','630020333','กระป๋อง',3],
  ]) {
    const c=data.reviewedCopySourceContracts.find(c=>c.contractId==='sc-copy-review-20261118-'+id);
    const item={name:c.productName,variant:c.variant,quantity:1,unitPrice:100,copySourceIdentity:{...c.productReuse.sourceIdentity}};
    expect(resolve(SC,item,{...reusableFixture().order,items:[item]},0)).toMatchObject({sku,unit,factor});
  }
});

test.each([
  ['01','630020316','ชิ้น',1],['02','IC-005616','กล่อง',1],
  ['03','IC-000426','กล่อง',1],['04','IC-000605','กล่อง',1],
  ['05','IC-002635','ซอง',1],['06','630010042','ซอง',20],
  ['07','IC-003484','กล่อง',1],['08','IC-004754','ซอง',1],
  ['09','IC-004755','ซอง',1],['10','IC-001334','ขวด',1],
  ['11','IC-006071','กล่อง',1],['12','IC-003483','กล่อง',1],
  ['13','IC-002952','กล่อง',1],['15','IC-003003','เครื่อง',1],
  ['16','630020333','กระป๋อง',2],['17','630010225','ขวด',6],
  ['18','IC-003482','กล่อง',1],
])('22 November reviewed option %s preserves the independently checked base unit and pack on later orders',(id,sku,unit,factor)=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const c=data.reviewedCopySourceContracts.find(c=>c.contractId==='sc-copy-review-20261122-'+id);
  const resolve=buildReviewedCopyLineResolver(data),f=fixture();
  Object.assign(f.item,{name:c.productName,variant:c.variant,copySourceIdentity:{sourceSku:sku}});
  Object.assign(f.order,{orderNumber:'SYNTHETIC-LATER-'+id,orderedAt:'2026-11-20T00:00:00Z',paidAt:'2026-11-20T01:00:00Z'});
  expect(resolve(SC,f.item,f.order,0)).toMatchObject({sku,unit,factor,
    matchingProvenance:{method:'reviewed_product_option',contractId:c.contractId}});
  f.item.copySourceIdentity.sourceSku='UNAPPROVED-SKU';
  expect(resolve(SC,f.item,f.order,0).reason).toBeTruthy();
});

test('a renamed missing-SKU GHP option cannot borrow another product packaging proof',()=>{
  const data=structuredClone(require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json'));
  data.reviewedCopySourceContracts=data.reviewedCopySourceContracts.filter(c=>c.contractId!=='sc-copy-review-20261122-14');
  const f=fixture();
  Object.assign(f.item,{name:'GHP NasiCare Nasal Washer ขวดล้างจมูก ชนิดอัตโนมัติ ปุ่มกด On/Off ขนาด 300ml ใช้ได้กับน้ำเกลือ',variant:'ขวดล้าง 1 ชิ้น'});
  delete f.item.copySourceIdentity;
  f.order.orderedAt='2026-11-20T00:00:00Z';
  expect(buildReviewedCopyLineResolver(data)(SC,f.item,f.order,0)).toBeNull();
});

function priorCatalogueFixture(){
  const data=structuredClone(require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json'));
  const contract=data.reviewedCopySourceContracts.find(c=>c.contractId==='sc-copy-review-20261122-14');
  const prior=data.rules.find(r=>r.shopCode===SC&&r.productName===contract.productName&&r.variant==='1 ขวด');
  const f=fixture();Object.assign(f.item,{name:contract.productName,variant:contract.variant});delete f.item.copySourceIdentity;
  Object.assign(f.order,{orderNumber:'SYNTHETIC-GHP-LATER',orderedAt:'2026-11-20T00:00:00Z',paidAt:'2026-11-20T01:00:00Z'});
  return {...f,data,contract,prior};
}

test('the uniquely linked GHP rename reuses its independently verified prior retail box',()=>{
  const f=priorCatalogueFixture();
  expect(buildReviewedCopyLineResolver(f.data)(SC,f.item,f.order,0)).toMatchObject({sku:'IC-004143',unit:'กล่อง',factor:1,
    matchingProvenance:{method:'reviewed_product_option',contractId:f.contract.contractId}});
});

test.each([
  ['pack',f=>{f.prior.quantityPerSale=2;}],
  ['unit',f=>{f.prior.evidence.erpUnit='ขวด';}],
  ['barcode',f=>{f.prior.evidence.erpBarcode='9999999999999';}],
  ['unverified authority',f=>{f.prior.authority='proposed';}],
  ['disabled approval',f=>{f.prior.enabled=false;}],
  ['revoked approval',f=>{f.prior.status='revoked';}],
  ['ambiguous prior option',f=>{f.data.rules.push(structuredClone(f.prior));}],
  ['missing fresh package proof',f=>{delete f.contract.evidence.sourceIdentityLink.packagingPhotoSha256;}],
  ['new conflicting source SKU',f=>{f.item.copySourceIdentity={sourceSku:'OTHER'};}],
  ['new unreviewed native ID',f=>{f.item.copySourceIdentity={variationId:'999'};}],
])('the GHP prior-catalogue path holds conflicting %s evidence',(_,change)=>{
  const f=priorCatalogueFixture();change(f);
  f.contract.evidence.sourceIdentityLink.priorRuleDigest=require('node:crypto').createHash('sha256').update(JSON.stringify(f.prior)).digest('hex');
  f.contract.productReuse.approvalDigest=reviewedCopyProductDigest(f.contract);
  expect(buildReviewedCopyLineResolver(f.data)(SC,f.item,f.order,0).reason).toBeTruthy();
});

test('SC can reuse the verified Siribuncha 180 mL carton without borrowing the 450 mL barcode', () => {
  const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const resolve = buildReviewedCopyLineResolver(data);
  const { item, order } = fixture();
  Object.assign(item, {
    name: 'ศิริบัญชา แอลกอฮอล์ 70% ยกลัง 180 มล. 48 ขวด / 450 มล. 24 ขวด Siribuncha',
    variant: '180มล.x48ขวด',
    copySourceIdentity: { sourceSku: 'IC-000455' },
  });
  Object.assign(order, { orderedAt: '2026-11-28T03:00:00Z', paidAt: '2026-11-28T03:01:00Z',
    observedAt: '2026-11-29T00:00:00Z' });
  const filters = { shopCode: SC, startDate: '2026-11-28', endDate: '2026-11-28' };
  const confirmed = { ...filters, status: 'source_backed', salesTotal: 240, orderCount: 1,
    shops: [{ shopCode: SC, sources: [{ sourceSha256: 'a'.repeat(64) }] }] };
  const plan = buildAdaSmartCopyPlan([order], confirmed, filters);
  expect(plan).toMatchObject({ status: 'ready', issues: [], totalQuantity: 96, totalCents: 24000 });
  expect(plan.rows.every(row => row.sku === 'IC-000455' && row.unit === 'ขวด')).toBe(true);
  expect(resolve(SC, { ...item, sourceBarcode: '8851124101805' }, order, 0)).toMatchObject({
    sku: 'IC-000455', factor: 48,
  });
  for (const conflicting of [
    { ...item, sourceBarcode: '8851124104592' },
    { ...item, copySourceIdentity: { ...item.copySourceIdentity, variationId: '311519389376' } },
    { ...item, copySourceIdentity: { sourceSku: 'IC-000270' } },
  ]) {
    expect(resolve(SC, conflicting, order, 0)).toMatchObject({
      matchingReview: { status: 'review', reasonCode: 'reviewed_copy_source_conflict' },
    });
  }
});


test('SC December Order All options preserve base units and exact carton quantities', () => {
  const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contracts = data.reviewedCopySourceContracts.filter(c =>
    c.contractId.startsWith('sc-copy-review-20261203-orderall-pack-'));
  expect(contracts).toHaveLength(15);
  expect(contracts.flatMap(c => c.bindings)).toHaveLength(23);
  const expectedCartons = new Map([
    ['IC-000016', {factor:12,unit:'ชิ้น'}],
    ['IC-000572', {factor:12,unit:'ชิ้น'}],
    ['IC-006239', {factor:12,unit:'ชิ้น'}],
    ['IC-005365', {factor:20,unit:'ซอง'}],
  ]);
  const resolve = buildReviewedCopyLineResolver(data);
  const { order } = fixture({number:'SYNTHETIC-DECEMBER-PACK'});
  Object.assign(order, {
    orderedAt:'2026-12-03T03:00:00Z', paidAt:'2026-12-03T03:30:00Z',
    observedAt:'2026-12-04T03:00:00Z',
  });
  for (const contract of contracts) {
    const item = {
      name:contract.productName, variant:contract.variant, quantity:1, unitPrice:100,
      copySourceIdentity:{sourceSku:contract.sourceSku},
    };
    const expected = expectedCartons.get(contract.sourceSku) ?? {factor:1,unit:contract.components[0].unit};
    expect(resolve(SC,item,order,0)).toMatchObject({
      sku:contract.sourceSku,...expected,
      matchingProvenance:{method:'reviewed_product_option',contractId:contract.contractId},
    });
    expect(resolve(SC,{...item,copySourceIdentity:{sourceSku:'WRONG'}},order,0))
      .toMatchObject({matchingReview:{status:'review'}});
    expect(resolve(SC,{...item,variant:'unreviewed pack'},order,0)).toBeNull();
    expect(resolve('dr-morepen',item,{...order,shopCode:'dr-morepen'},0)).toBeNull();
    expect(resolve(SC,item,{...order,orderedAt:'2026-11-30T03:00:00Z'},0)).toBeNull();
  }
});


test.each([
  ['421822338412', '1 กล่อง 3 หลอด', 'IC-006156', 'หลอด', 3],
  ['308144753756', '100 มล. × 6 ขวด', 'IC-005465', 'ขวด', 6],
  ['406558669090', 'เซ็นเซชั่น 1 กล่อง', 'IC-000129', 'ชิ้น', 1],
  ['346499848010', '2 กระป๋อง', 'IC-002100', 'กระป๋อง', 2],
  ['302952462459', '2 กระป๋อง', 'IC-003317', 'กระป๋อง', 2],
  ['391695027964', 'ซีมอลแดง 50แผง', '630010104', 'แผง', 50],
  ['441780876314', 'ไม่ใส่น้ำตาล เขียว', 'IC-005973', 'ขวด', 1],
])('SC reviewed variation %s reuses its evidenced package on a new order', (variationId, variant, sku, unit, factor) => {
  const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contract = data.reviewedCopySourceContracts.find(row => row.evidence?.variationId === variationId);
  const { item, order } = fixture({ number: 'SYNTHETIC-DEC14-' + variationId });
  Object.assign(order, { orderedAt:'2026-12-14T03:00:00Z', paidAt:'2026-12-14T03:01:00Z' });
  Object.assign(item, { name:contract.productName, variant, copySourceIdentity:{ sourceSku:sku } });
  const resolve = buildReviewedCopyLineResolver(data);

  expect(resolve(SC,item,order,0)).toMatchObject({ sku, unit, factor,
    matchingProvenance:{ method:'reviewed_product_option', contractId:contract.contractId } });
  expect(resolve(SC,{ ...item, copySourceIdentity:{ sourceSku:'WRONG', variationId } },order,0))
    .toMatchObject({ matchingReview:{ status:'review' } });
});

test.each([
  ['321824200790', '391695027964', 'ซีมอลแดง 10 แผง', 'ซีมอลแดง 50แผง', '630010104', '8852978010343'],
  ['321824200791', '321824200792', 'ซีมอลน้ำเงิน 10 แผง', 'ซีมอล 50 แผง', 'IC-006284', '8852978010732'],
])('the reviewed ten-strip option %s stays distinct from its 50-strip carton', (smallId, cartonId, rename, cartonName, sku, barcode) => {
  const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const small = data.reviewedCopySourceContracts.find(row => row.evidence?.variationId === smallId);
  const { item, order } = fixture({ number: 'SYNTHETIC-DEC14-CEMOL-' + smallId });
  Object.assign(order, { orderedAt:'2026-12-14T03:00:00Z', paidAt:'2026-12-14T03:01:00Z' });
  const resolve = buildReviewedCopyLineResolver(data);
  const product = { ...item, name:small.productName, barcode };
  const ten = { ...product, variant:rename, copySourceIdentity:{ sourceSku:sku, variationId:smallId } };
  const fifty = { ...product, variant:cartonName, copySourceIdentity:{ sourceSku:sku, variationId:cartonId } };

  expect(resolve(SC,ten,order,0)).toMatchObject({ sku, factor:10, unit:'แผง' });
  expect(resolve(SC,{ ...ten, variant:small.variant, copySourceIdentity:{ sourceSku:sku } },order,0))
    .toMatchObject({ sku, factor:10, unit:'แผง' });
  expect(resolve(SC,fifty,order,0)).toMatchObject({ sku, factor:50, unit:'แผง' });
  expect(resolve(SC,{ ...ten, copySourceIdentity:fifty.copySourceIdentity },order,0))
    .toMatchObject({ matchingReview:{ status:'review' } });
  expect(resolve(SC,{ ...fifty, copySourceIdentity:ten.copySourceIdentity },order,0))
    .toMatchObject({ matchingReview:{ status:'review' } });
});

test.each([
  ['321824200792', 'ซีมอลน้ำเงิน 50 แผง', 'IC-006284', 'แผง', 50, '2026-12-14', '321824200791'],
  ['446826921670', 'วานิลลา', 'IC-001104', 'กระป๋อง', 1, '2026-12-15', '446826921671'],
  ['446826921671', 'ธัญพืช', 'IC-000988', 'กระป๋อง', 1, '2026-12-15', '446826921670'],
  ['356827278725', 'L - 10 ห่อ', '630010215', 'ซอง', 10, '2026-12-16', '356827278724'],
])('SC option %s reuses the verified POS quantity without borrowing a nearby option',
  (variationId, variant, sku, unit, factor, date, otherVariationId) => {
    const registry = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
    const contract = registry.reviewedCopySourceContracts.find(row => row.evidence.variationId === variationId);
    const approval = contract.productReuse.approvedLabels?.find(row => row.variant === variant);
    const { item, order } = fixture({ number:`SYNTHETIC-DEC17-${variationId}` });
    Object.assign(item, { name:approval?.productName || contract.productName, variant,
      copySourceIdentity:{ sourceSku:sku } });
    Object.assign(order, { orderedAt:`${date}T03:00:00Z`, paidAt:`${date}T03:05:00Z` });
    const resolve = buildReviewedCopyLineResolver(registry);

    expect(resolve(SC,item,order,0)).toMatchObject({ sku, unit, factor });
    for (const conflict of [{ sourceSku:'WRONG' }, { sourceSku:sku, variationId:otherVariationId }]) {
      expect(resolve(SC,{...item,copySourceIdentity:conflict },order,0))
        .toMatchObject({ matchingReview:{ status:'review' } });
    }
  });
test.each([
  ['179204051610', 'ไลท์ 1 กล่อง 10 ซอง', 'IC-005322', 'ซอง', 10, '2026-12-17'],
  ['436848289273', 'สูตรเย็น Cool 4 แผ่น', 'IC-004165', 'ซอง', 1, '2026-12-17'],
  ['436848289274', 'สูตรร้อน Warm 4 แผ่น', 'IC-004164', 'ซอง', 1, '2026-12-17'],
  ['331765609612', 'กันแดด 50 มล.', 'IC-006035', 'หลอด', 1, '2026-12-17'],
  ['308143126585', 'ซีมอล แดง 1 แผง', '630010104', 'แผง', 1, '2026-12-17'],
  ['283157982569', 'สูตร 1 เขียว 12 หลอด', 'IC-003920', 'หลอด', 12, '2026-12-17'],
  ['441634395238', 'OTC มินต์ 20×8', 'IC-002092', 'ซอง', 20, '2026-12-17'],
  ['326849476428', 'ใหญ่ Glycinate', 'IC-006170', 'กระปุก', 1, '2026-12-17'],
  ['441634395239', 'OTC มะนาว 20×8', 'IC-004509', 'ซอง', 20, '2026-12-17'],
  ['356676062439', 'เหลือง,3 ซอง', 'IC-001849', 'ซอง', 3, '2026-12-17'],
  ['356676062440', 'ขาว ชิววี่,3 ซอง', 'IC-002786', 'ซอง', 3, '2026-12-17'],
  ['421848622310', 'สูตรร้อน Warm 10 ซอง', 'IC-004164', 'ซอง', 10, '2026-12-18'],
  ['431618932445', 'ซอฟท์เมด 3x3 นิ้ว', 'IC-004390', 'ห่อ', 1, '2026-12-18'],
  ['431618932447', 'ซอฟท์เมด 4x4 นิ้ว', 'IC-006119', 'ห่อ', 1, '2026-12-18'],
  ['431618932446', 'ซอฟท์เมด 3x4 นิ้ว', 'IC-006118', 'ห่อ', 1, '2026-12-18'],
  ['283157982570', 'ผสมพิมเสนฟ้า 12 หลอด', 'IC-006276', 'หลอด', 12, '2026-12-18'],
  ['431618932444', 'ซอฟท์เมด 2x2 นิ้ว', 'IC-004443', 'ห่อ', 1, '2026-12-18'],
  ['386349549384', 'ออริด้า กล่อง 10 ซอง', 'IC-004371', 'ซอง', 10, '2026-12-18'],
  ['346860475387', 'คลีนเมด 2x2 นิ้ว', 'IC-006278', 'ห่อ', 1, '2026-12-18'],
  ['278038308969', '1 กล่อง 10 ซอง', 'IC-001692', 'กล่อง', 1, '2026-12-18'],
  ['308143126584', 'ซีมอล น้ำเงิน 1 แผง', 'IC-006284', 'แผง', 1, '2026-12-18'],
])('SC 17–18 December option %s resolves a fresh order with the correct pack',
  (variationId, variant, sku, unit, factor, date) => {
    const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
    const contract = data.reviewedCopySourceContracts.find(row => row.evidence?.variationId === variationId);
    const alias = contract.productReuse.approvedLabels?.find(row => row.variant === variant);
    const { item, order } = fixture({ number: 'SYNTHETIC-DEC20-' + variationId });
    Object.assign(order, { orderedAt: date + 'T03:00:00Z', paidAt: date + 'T03:05:00Z' });
    Object.assign(item, { name: alias?.productName || contract.productName, variant, quantity: 7,
      unitPrice: 123.45, copySourceIdentity: { sourceSku: sku } });
    const resolve = buildReviewedCopyLineResolver(data);
    expect(resolve(SC, item, order, 0)).toMatchObject({ sku, unit, factor });
    const identity = { sourceSku: sku, listingId: contract.evidence.listingId, variationId };
    expect(resolve(SC, { ...item, copySourceIdentity: identity }, order, 0)).toMatchObject({ sku, unit, factor });
    expect(resolve(SC, { ...item, copySourceIdentity: { ...identity, sourceSku: 'WRONG' } }, order, 0))
      .toMatchObject({ matchingReview: { status: 'review' } });
    expect(resolve(SC, { ...item, copySourceIdentity: { ...identity, variationId: '999999999999' } }, order, 0))
      .toMatchObject({ matchingReview: { status: 'review' } });
    expect(resolve(SC, { ...item, variant: variant + ' x 99', copySourceIdentity: identity }, order, 0))
      .toMatchObject({ matchingReview: { status: 'review' } });
  });

test('Counterpain Warm 4 plasters and 10 packets share a GTIN but preserve distinct quantities', () => {
  const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const single = data.reviewedCopySourceContracts.find(row => row.evidence?.variationId === '436848289274');
  const carton = data.reviewedCopySourceContracts.find(row => row.evidence?.variationId === '421848622310');
  expect(single.evidence.sellerGtin).toBe(carton.evidence.sellerGtin);
  const { item, order } = fixture({ number: 'SYNTHETIC-DEC20-WARM' });
  Object.assign(order, { orderedAt: '2026-12-18T03:00:00Z', paidAt: '2026-12-18T03:05:00Z' });
  const resolve = buildReviewedCopyLineResolver(data);
  const toItem = c => ({ ...item, name: c.productName, variant: c.variant,
    sourceBarcode: c.evidence.sellerGtin, copySourceIdentity: { sourceSku: c.sourceSku, variationId: c.evidence.variationId } });
  expect(resolve(SC, toItem(single), order, 0)).toMatchObject({ sku: 'IC-004164', factor: 1, unit: 'ซอง' });
  expect(resolve(SC, toItem(carton), order, 0)).toMatchObject({ sku: 'IC-004164', factor: 10, unit: 'ซอง' });
  expect(resolve(SC, { ...toItem(carton), copySourceIdentity: toItem(single).copySourceIdentity }, order, 0))
    .toMatchObject({ matchingReview: { status: 'review' } });
});


test.each([
  ['303164728956', 'กล่อง มินเนี่ยน', 'IC-004730', 'กล่อง', 1],
  ['366862010619', 'ออริด้า กล่อง 50 ซอง', 'IC-005564', 'ซอง', 50],
  ['331715743875', 'Blue Dot B-HA01', 'IC-001062', 'ชุด', 1],
  ['263030676997', 'น้ำผึ้งมะนาว 10', 'IC-004647', 'ซอง', 1],
  ['401764042389', '14 Fr กล่อง 10 เส้น', 'IC-004871', 'ชิ้น', 10],
  ['391861021787', 'สูตร1 กระปุก 8 ซีซี', 'IC-005663', 'กระปุก', 1],
  ['391861021788', 'พิมเสนน้ำ 8 ซีซี', 'IC-003582', 'ขวด', 1],
  ['391861021789', 'เหลือง 5 กรัม', 'IC-003581', 'ขวด', 1],
])('SC December 19 verified option %s is reusable without changing its pack',
  (variationId, variant, sku, unit, factor) => {
    const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
    const contract = data.reviewedCopySourceContracts.find(row => row.evidence?.variationId === variationId);
    const { item, order } = fixture({ number: 'SYNTHETIC-DEC21-' + variationId });
    Object.assign(order, { orderedAt:'2026-12-19T03:00:00Z', paidAt:'2026-12-19T03:05:00Z' });
    Object.assign(item, { name:contract.productName, variant, quantity:7, unitPrice:123.45,
      copySourceIdentity:{ sourceSku:sku } });
    const resolve = buildReviewedCopyLineResolver(data);
    const identity = { sourceSku:sku, listingId:contract.evidence.listingId, variationId };
    expect(resolve(SC,item,order,0)).toMatchObject({ sku, unit, factor });
    expect(resolve(SC,{...item,copySourceIdentity:identity},order,0)).toMatchObject({ sku, unit, factor });
    expect(resolve(SC,{...item,copySourceIdentity:{...identity,sourceSku:'WRONG'}},order,0))
      .toMatchObject({ matchingReview:{status:'review'} });
    expect(resolve(SC,{...item,copySourceIdentity:{...identity,variationId:'999999999999'}},order,0))
      .toMatchObject({ matchingReview:{status:'review'} });
    expect(resolve(SC,{...item,variant:variant+' x 99',copySourceIdentity:identity},order,0))
      .toMatchObject({ matchingReview:{status:'review'} });
  });

test('Honey-lemon expiry label is accepted only in its verified date interval', () => {
  const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contract = data.reviewedCopySourceContracts.find(row=>row.evidence?.variationId==='263030676997');
  const { item, order } = fixture({ number:'SYNTHETIC-DEC21-MYBACIN' });
  Object.assign(order, { orderedAt:'2026-12-19T12:00:00Z', paidAt:'2026-12-19T12:05:00Z' });
  const renamed = { ...item, name:contract.productName, variant:'น้ำผึ้ง exp.02/27',
    copySourceIdentity:{sourceSku:'IC-004647',variationId:'263030676997'} };
  const resolve = buildReviewedCopyLineResolver(data);
  expect(resolve(SC,renamed,order,0)).toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,renamed,{...order,orderedAt:'2026-12-20T03:00:00Z',paidAt:'2026-12-20T03:05:00Z'},0))
    .toMatchObject({sku:'IC-004647',factor:1,unit:'ซอง'});
});

test('Oreda orange box of ten and X-L box of fifty remain distinct POS products and quantities', () => {
  const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const small = data.reviewedCopySourceContracts.find(row=>row.evidence?.variationId==='386349549384');
  const large = data.reviewedCopySourceContracts.find(row=>row.evidence?.variationId==='366862010619');
  const { item,order } = fixture({number:'SYNTHETIC-DEC21-OREDA'});
  Object.assign(order,{orderedAt:'2026-12-19T03:00:00Z',paidAt:'2026-12-19T03:05:00Z'});
  const resolve = buildReviewedCopyLineResolver(data);
  const toItem = c=>({...item,name:c.productName,variant:c.variant,
    copySourceIdentity:{sourceSku:c.sourceSku,variationId:c.evidence.variationId}});
  expect(resolve(SC,toItem(small),order,0)).toMatchObject({sku:'IC-004371',factor:10,unit:'ซอง'});
  expect(resolve(SC,toItem(large),order,0)).toMatchObject({sku:'IC-005564',factor:50,unit:'ซอง'});
  expect(resolve(SC,{...toItem(large),copySourceIdentity:toItem(small).copySourceIdentity},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
});


test.each([
  ['391861021785', 'สูตร1 หลอด 3 มล.', 'IC-003920', 'หลอด', 1, '2026-12-20'],
  ['391861021786', 'ผสมพิมเสน 3 มล.', 'IC-006276', 'หลอด', 1, '2026-12-20'],
  ['326849476427', 'เล็ก Magnesium', 'IC-005340', 'กระปุก', 1, '2026-12-20'],
  ['441634395240', 'OTC ส้ม 20×8', 'IC-004646', 'ซอง', 20, '2026-12-20'],
  ['346860475387', 'เมดคลีน 2x2 นิ้ว', 'IC-006278', 'ห่อ', 1, '2026-12-20'],
  ['351684848743', 'ครรภ์ ปากกา', 'IC-000339', 'กล่อง', 1, '2026-12-21'],
  ['366690524617', 'FastClix 24 เข็ม', 'IC-000411', 'กล่อง', 1, '2026-12-21'],
])('SC December 20–21 option %s preserves its evidenced POS quantity',
  (variationId, variant, sku, unit, factor, date) => {
    const data = require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
    const contract = data.reviewedCopySourceContracts.find(row=>row.contractId==='sc-copy-review-20261222-'+variationId);
    const {item, order}=fixture({number:'SYNTHETIC-DEC22-'+variationId});
    Object.assign(order,{orderedAt:date+'T03:00:00Z',paidAt:date+'T03:05:00Z'});
    Object.assign(item,{name:contract.productName,variant,quantity:9,unitPrice:76.54,copySourceIdentity:{sourceSku:sku}});
    const resolve=buildReviewedCopyLineResolver(data);
    const identity={sourceSku:sku,listingId:contract.evidence.listingId,variationId};
    expect(resolve(SC,item,order,0)).toMatchObject({sku,unit,factor});
    expect(resolve(SC,{...item,copySourceIdentity:identity},order,0)).toMatchObject({sku,unit,factor});
    expect(resolve(SC,{...item,copySourceIdentity:{...identity,sourceSku:'WRONG'}},order,0))
      .toMatchObject({matchingReview:{status:'review'}});
    expect(resolve(SC,{...item,copySourceIdentity:{...identity,variationId:'999999999999'}},order,0))
      .toMatchObject({matchingReview:{status:'review'}});
    expect(resolve(SC,{...item,variant:variant+' x 99',copySourceIdentity:identity},order,0))
      .toMatchObject({matchingReview:{status:'review'}});
  });

test('MedKlean 2x2 label versions preserve the reviewed pack without overlapping approval windows',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const versions=data.reviewedCopySourceContracts.filter(r=>r.evidence?.variationId==='346860475387');
  expect(versions).toHaveLength(2);
  const [old,current]=versions;
  expect(old.productReuse.validThrough).toBe('2026-12-18');
  expect(current.productReuse.validFrom).toBe('2026-12-19');
  const {item,order}=fixture({number:'SYNTHETIC-DEC22-MEDKLEAN'});
  const resolve=buildReviewedCopyLineResolver(data);
  const makeItem=c=>({...item,name:c.productName,variant:c.variant,
    copySourceIdentity:{sourceSku:c.sourceSku,variationId:c.evidence.variationId}});
  const makeOrder=date=>({...order,orderedAt:date+'T03:00:00Z',paidAt:date+'T03:05:00Z'});
  expect(resolve(SC,makeItem(old),makeOrder('2026-12-18'),0)).toMatchObject({sku:'IC-006278',unit:'ห่อ',factor:1});
  expect(resolve(SC,makeItem(current),makeOrder('2026-12-20'),0)).toMatchObject({sku:'IC-006278',unit:'ห่อ',factor:1});
  expect(resolve(SC,makeItem(old),makeOrder('2026-12-20'),0)).toMatchObject({matchingReview:{status:'review'}});
});


test('MedKlean 3x3 normalizes the catalog whitespace while preserving its distinct 100-piece 004 unit',()=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contract=data.reviewedCopySourceContracts.find(r=>r.evidence?.variationId==='346860475384');
  const {item,order}=fixture({number:'SYNTHETIC-DEC23-MEDKLEAN'});
  Object.assign(order,{orderedAt:'2026-12-20T03:00:00Z',paidAt:'2026-12-20T03:05:00Z'});
  Object.assign(item,{name:contract.productName,variant:'เมดคลีน 3x3 นิ้ว',quantity:9,unitPrice:76.54,
    copySourceIdentity:{sourceSku:'IC-006279'}});
  const resolve=buildReviewedCopyLineResolver(data);
  const identity={sourceSku:'IC-006279',listingId:'54773304541',variationId:'346860475384'};
  expect(resolve(SC,item,order,0)).toMatchObject({sku:'IC-006279',unit:'ห่อ',factor:1});
  expect(resolve(SC,{...item,variant:'เมดคลีน  3x3 นิ้ว',copySourceIdentity:identity},order,0))
    .toMatchObject({sku:'IC-006279',unit:'ห่อ',factor:1});
  for(const conflict of [
    {...item,copySourceIdentity:{...identity,sourceSku:'IC-006278'}},
    {...item,copySourceIdentity:{...identity,variationId:'346860475387'}},
    {...item,variant:'เมดคลีน 3x3 นิ้ว 2 ห่อ',copySourceIdentity:identity},
  ]) expect(resolve(SC,conflict,order,0)).toMatchObject({matchingReview:{status:'review'}});
});


test.each([
  ['391861021785','สูตร1 หลอด 3 มล.','IC-003920','หลอด'],
  ['391861021786','ผสมพิมเสน 3 มล.','IC-006276','หลอด'],
  ['391861021787','สูตร1 กระปุก 8 ซีซี','IC-005663','กระปุก'],
  ['391861021788','พิมเสนน้ำ 8 ซีซี','IC-003582','ขวด'],
  ['391861021789','เหลือง 5 กรัม','IC-003581','ขวด'],
])('Hong Thai parent-title rename keeps prior SKU and pack for option %s',
 (variationId,variant,sku,unit)=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contract=data.reviewedCopySourceContracts.find(r=>r.evidence?.variationId===variationId);
  const alias=contract.productReuse.approvedLabels.find(r=>r.productName.endsWith(' รุ่นหัวพลอย'));
  const {item,order}=fixture({number:'SYNTHETIC-DEC24-'+variationId});
  Object.assign(order,{orderedAt:'2026-12-22T03:00:00Z',paidAt:'2026-12-22T03:05:00Z'});
  Object.assign(item,{name:alias.productName,variant,quantity:11,unitPrice:47.25,
   copySourceIdentity:{sourceSku:sku,listingId:'47723314657',variationId}});
  const resolve=buildReviewedCopyLineResolver(data);
  expect(resolve(SC,item,order,0)).toMatchObject({sku,unit,factor:1});
  expect(resolve(SC,{...item,copySourceIdentity:{sourceSku:sku}},order,0)).toMatchObject({sku,unit,factor:1});
  const before={...order,orderedAt:'2026-12-20T03:00:00Z',paidAt:'2026-12-20T03:05:00Z'};
  expect(resolve(SC,item,before,0)).toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,name:contract.productName},before,0)).toMatchObject({sku,unit,factor:1});
  expect(resolve(SC,{...item,copySourceIdentity:{...item.copySourceIdentity,sourceSku:'IC-999999'}},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,copySourceIdentity:{...item.copySourceIdentity,variationId:'436870160080'}},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,variant:variant+' x 12'},order,0)).toMatchObject({matchingReview:{status:'review'}});
});


test.each([
  ['263030676994','ส้ม 10 เม็ด','630010042','ซอง',1],
  ['346860475386','เมดคลีน  4x4 นิ้ว','IC-006281','ห่อ',1],
  ['446796005100','B5+ 100 มล.','IC-005608','หลอด',1],
  ['346781396095','มะขามป้อม 24ซอง','IC-006157','ซอง',24],
])('SC December 23 verified option %s retains its exact pack on later orders',
 (variationId,variant,sku,unit,factor)=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contract=data.reviewedCopySourceContracts.find(r=>r.evidence?.variationId===variationId);
  const {item,order}=fixture({number:'SYNTHETIC-DEC25-'+variationId});
  Object.assign(order,{orderedAt:'2026-12-24T03:00:00Z',paidAt:'2026-12-24T03:05:00Z'});
  Object.assign(item,{name:contract.productName,variant,quantity:8,unitPrice:83.51,copySourceIdentity:{sourceSku:sku}});
  const resolve=buildReviewedCopyLineResolver(data);
  const identity={sourceSku:sku,listingId:contract.evidence.listingId,variationId};
  expect(resolve(SC,item,order,0)).toMatchObject({sku,unit,factor});
  expect(resolve(SC,{...item,copySourceIdentity:identity},order,0)).toMatchObject({sku,unit,factor});
  expect(resolve(SC,{...item,copySourceIdentity:{...identity,sourceSku:'IC-999999'}},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,copySourceIdentity:{...identity,variationId:'999999999999'}},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,variant:variant+' x 99',copySourceIdentity:identity},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
});


test.each([
  ['263030676991','เชอร์รี่ 10 เม็ด','IC-005365','ซอง'],
  ['401875185390','ยาอมมะขามป้อม','IC-006158','ซอง'],
  ['401875185391','ลูกอมน้ำผึ้งมะนาว','IC-005666','ซอง'],
  ['431071039897','800 กรัม 1 กระป๋อง','IC-005014','กระป๋อง'],
  ['426871248105','กลิ่นมินต์ (เขียว)','IC-000164','กล่อง'],
])('SC December 24 option %s resolves exactly one POS retail unit on a new order',
 (variationId,variant,sku,unit)=>{
  const data=require('../src/modules/seamless/data/shopeeAdaSmartCopyRules.v1.json');
  const contract=data.reviewedCopySourceContracts.find(r=>r.evidence?.variationId===variationId);
  const {item,order}=fixture({number:'SYNTHETIC-DEC26-'+variationId});
  Object.assign(order,{orderedAt:'2026-12-25T03:00:00Z',paidAt:'2026-12-25T03:05:00Z'});
  Object.assign(item,{name:contract.productName,variant,quantity:12,unitPrice:61.32,copySourceIdentity:{sourceSku:sku}});
  const resolve=buildReviewedCopyLineResolver(data);
  const identity={sourceSku:sku,listingId:contract.evidence.listingId,variationId};
  expect(resolve(SC,item,order,0)).toMatchObject({sku,unit,factor:1});
  expect(resolve(SC,{...item,copySourceIdentity:identity},order,0)).toMatchObject({sku,unit,factor:1});
  expect(resolve(SC,{...item,copySourceIdentity:{...identity,sourceSku:'IC-999999'}},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,copySourceIdentity:{...identity,variationId:'999999999999'}},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
  expect(resolve(SC,{...item,variant:variant+' x 99',copySourceIdentity:identity},order,0))
    .toMatchObject({matchingReview:{status:'review'}});
});
