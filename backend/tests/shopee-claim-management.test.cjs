const ExcelJS = require("exceljs");
const { buildClaimReview, claimReviewWorkbook, orderEvidence } = require("../src/modules/seamless/services/shopeeClaimManagement");

const order = {
  orderNumber: "261211SYNTHETIC", shopCode: "sc-drug-store", sourceSha256: "a".repeat(64),
  sourceFilename: "All-Orders.xlsx", sourceRows: [7],
  items: [{ name: "Original", variant: "One", quantity: 1, unitPrice: 100, copySourceIdentity: { sourceSku: "630020297" } }],
  lineFinancials: [{ netSale: 100 }],
};
const claim = { id: "CS-901", status: "เปิดเคส", orderRef: order.orderNumber };
const base = () => ({
  mode: "swap", orderRef: order.orderNumber, sourceHash: order.sourceSha256, sourceRow: "7", confirmed: true,
  physical: { shipmentRef: "PARCEL-10", sku: "630020295", unit: "004", shipped: "3", kept: "2",
    returned: "1", keptRef: "Customer confirms 2", returnRef: "WH-R1", warehouse: "001" },
  original: { documentNumber: "SR00426-000001", sequence: "5", sku: "630020297", unit: "004",
    evidenceRef: "Warehouse movement readback", allocationRef: "Original SR line allocated to this order",
    orderedPosQuantity: "1", posUnitsPerPack: "1", appliedQuantity: "0", appliedGross: "0",
    appliedSku: "630020295", appliedUnit: "004", quantityBasis: "stock_movement" },
  grossBaht: "0", moneyRef: "No extra payment confirmed", stockPrice: "41.20",
});

function surplus() {
  const input = base();
  return {
    ...input, mode: "overage", grossBaht: "220", moneyRef: "Bank receipt",
    physical: { ...input.physical, sku: "630020297", shipped: "22", kept: "20", returned: "2" },
    original: { ...input.original, appliedSku: "630020297", quantityBasis: "sales_document" },
  };
}

function creditInput(type) {
  const input = base();
  const returnToStock = type === "5";
  const originalLine = { sequence: 5, sku: "630020297", unitCode: "004" };
  return {
    ...input, mode: "credit", creditType: type, creditSequence: "5", returnLine: "2",
    grossBaht: returnToStock ? "3.33" : "20", vatBaht: returnToStock ? "0.22" : "1.31", moneyRef: "Refund evidence",
    physical: { ...input.physical, sku: returnToStock ? originalLine.sku : input.physical.sku,
      shipped: "3", kept: returnToStock ? "2" : "3", returned: returnToStock ? "1" : "0" },
    creditSource: {
      schemaVersion: returnToStock ? "sc-connect-004-return-credit-note/v1" : "sc-connect-004-credit-note/v1",
      branchCode: "004", shopCode: "sc-drug-store", orderNumber: order.orderNumber, caseId: claim.id,
      originalDocumentNumber: input.original.documentNumber,
      readback: {
        originalDocumentNumber: input.original.documentNumber, customerCode: "AR004-000118",
        approvedActiveSale: true, originalTotal: { grossCents: 16667, vatCents: 1090 },
        originalLines: [{
          originalLine, originalAmount: { grossCents: 16667, vatCents: 1090 }, quantity: 5,
          orderAllocation: {
            orderNumber: order.orderNumber, amount: returnToStock ? { grossCents: 1000, vatCents: 65 } : { grossCents: 6000, vatCents: 393 },
            quantity: 3, evidenceRef: "Order-to-SR allocation",
          },
        }],
        priorCredits: [], completePriorCreditReadback: true, caseLookupComplete: true, existingCase: null,
        evidenceRef: "SC004 original document and history readback",
      },
    },
  };
}

function plan(input, source = order) {
  return buildClaimReview(input, claim, source);
}

async function sheetRows(review) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await claimReviewWorkbook(review));
  expect(workbook.worksheets).toHaveLength(1);
  const [sheet] = workbook.worksheets;
  expect(sheet.columnCount).toBe(3);
  expect(sheet.getRow(1).values.slice(1)).toEqual(["รหัส IC/SKU", "ราคาต่อหน่วย", "จำนวน"]);
  return sheet.getRows(2, sheet.rowCount - 1).map(row => row.values.slice(1));
}

test("swap uses the replacement SKU and warehouse readback, and exports the exact three cells", async () => {
  const draft = base();
  const review = plan(draft);
  expect(review.original.sku).toBe("630020297");
  expect(review.physical.returned).toBe(1);
  expect(review.quantity).toBe(2);
  expect(await sheetRows(review)).toEqual([["630020295", 41.2, 2]]);
  draft.original.appliedQuantity = "1";
  expect(plan(draft).quantity).toBe(1);
  expect(plan(draft).operationKey).toBe(review.operationKey);
});

test("paid surplus uses only the net kept excess and splits two prices to preserve ฿220", async () => {
  const draft = surplus();
  const review = plan(draft);
  expect(review.quantity).toBe(19);
  expect(review.totalCents).toBe(22000);
  expect(await sheetRows(review)).toEqual([["630020297", 11.58, 17], ["630020297", 11.57, 2]]);
  draft.original.appliedQuantity = "4";
  draft.original.appliedGross = "50";
  expect(plan(draft)).toMatchObject({ quantity: 15, totalCents: 17000 });
});

test("free surplus requires movements and permits an attested zero price", async () => {
  const draft = surplus();
  draft.grossBaht = "0";
  expect(() => plan(draft)).toThrow(/เคลื่อนไหวคลัง/u);
  draft.original.quantityBasis = "stock_movement";
  draft.stockPrice = "0";
  expect(await sheetRows(plan(draft))).toEqual([["630020297", 0, 19]]);
  draft.original.appliedQuantity = "19";
  const complete = plan(draft);
  expect(complete.rows).toEqual([]);
  await expect(claimReviewWorkbook(complete)).rejects.toMatchObject({ statusCode: 400 });
});

test("missing or contradictory evidence cannot produce a plan", () => {
  const variations = [
    input => { input.confirmed = false; },
    input => { input.sourceRow = "99"; },
    input => { input.physical.returned = ""; },
    input => { input.physical.warehouse = ""; },
    input => { input.physical.kept = "3"; },
    input => { input.original.posUnitsPerPack = "2"; },
    input => { input.original.appliedQuantity = "3"; },
    input => { input.original.appliedUnit = "008"; },
    input => { input.stockPrice = ""; },
    input => { input.grossBaht = "5"; },
  ];
  for (const change of variations) {
    const input = base();
    change(input);
    expect(() => plan(input)).toThrow();
  }
  expect(() => plan(base(), { ...order, sourceSha256: "b".repeat(64) })).toThrow(/รอบใหม่/u);
  expect(() => plan(base(), { ...order, shopCode: "dr-morepen" })).toThrow(/SC Drug Store/u);
  expect(orderEvidence(order).lines[0]).toMatchObject({ row: 7, skuReference: "630020297", quantity: 1, netSale: 100 });
});

test("money-only credit uses the original SR line and one monetary Excel row", async () => {
  const input = creditInput("6");
  const review = plan(input);
  expect(review).toMatchObject({ creditType: 6, quantity: null, totalCents: 2000, actual: { vatCents: 131 } });
  expect(await sheetRows(review)).toEqual([["630020297", 20, 1]]);
  input.moneyRef = "Corrected refund proof reference";
  expect(plan(input).operationKey).toBe(review.operationKey);
  input.creditSource.readback.originalLines[0].orderAllocation.orderNumber = "261211OTHER";
  expect(() => plan(input)).toThrow(/จัดสรร/u);
});

test("returned credit requires the original SKU and the exact proportional gross and VAT", async () => {
  const input = creditInput("5");
  const review = plan(input);
  expect(review).toMatchObject({ creditType: 5, quantity: 1, actual: { vatCents: 22 } });
  expect(await sheetRows(review)).toEqual([["630020297", 3.33, 1]]);
  input.vatBaht = "0.23";
  expect(() => plan(input)).toThrow(/สัดส่วน/u);
  input.vatBaht = "0.22";
  input.physical.sku = "630020295";
  expect(() => plan(input)).toThrow(/ชนิดใบลดหนี้/u);
});

test("unapproved prior credit consumes the order cap, and incomplete history blocks export", () => {
  const input = creditInput("6");
  const info = input.creditSource.readback;
  const previous = { grossCents: 5000, vatCents: 327 };
  info.priorCredits = [{ documentNumber: "SC00426-000007", state: "unapproved", documentType: 6,
    total: previous, lines: [{ originalLine: info.originalLines[0].originalLine, orderNumber: order.orderNumber, credit: previous }] }];
  expect(() => plan(input)).toThrow(/ยอดคงเหลือ/u);
  info.priorCredits[0].state = "voided";
  expect(plan(input).totalCents).toBe(2000);
  info.completePriorCreditReadback = false;
  expect(() => plan(input)).toThrow(/ประวัติใบลดหนี้ครบ/u);
});
