jest.mock("../db", () => ({ connect: jest.fn() }));
jest.mock("../src/modules/seamless/db/shopeeAdaSmartCopyRepository", () => ({
  findSourceOrderForCopy: jest.fn(),
}));

const pool = require("../db");
const { findSourceOrderForCopy } = require("../src/modules/seamless/db/shopeeAdaSmartCopyRepository");
const { createCase, getClaimOrderProducts } = require("../src/modules/seamless/services/shopeeClaims");

const orderNumber = "261217MOCKORDER";
const sourceSha256 = "a".repeat(64);
const fixture = {
  orderNumber,
  shopCode: "sc-drug-store",
  sourceSha256,
  sourceRows: [12, 13, 14],
  items: [
    { name: "Sample item", variant: "Single", quantity: 2, unitPrice: 25 },
    { name: "Sample item", variant: "Pack", quantity: 1, unitPrice: 100 },
    { name: "Unselected item", variant: "", quantity: 3, unitPrice: 15 },
  ],
};
const fields = {
  kind: "ส่งขาด", status: "เปิดเคส", date: "2026-12-17",
  summary: "Sample case", task: "Review affected items",
};

beforeEach(() => {
  jest.resetAllMocks();
  findSourceOrderForCopy.mockImplementation(async ({ orderNumber: reference, shopCode }) =>
    reference === orderNumber && shopCode === fixture.shopCode ? fixture : null,
  );
});

test("looks up exact order number in both shops and preserves separate variants", async () => {
  const result = await getClaimOrderProducts(`  ${orderNumber.toLowerCase()}  `);

  expect(findSourceOrderForCopy.mock.calls.map(([scope]) => scope)).toEqual([
    { shopCode: "sc-drug-store", orderNumber },
    { shopCode: "dr-morepen", orderNumber },
  ]);
  expect(result).toMatchObject({
    orderNumber, shopName: "SC Drug Store",
    products: [
      { name: "Sample item", orderLine: { index: 0, row: 12, option: "Single", quantity: 2 } },
      { name: "Sample item", orderLine: { index: 1, row: 13, option: "Pack", quantity: 1 } },
      { name: "Unselected item", orderLine: { index: 2, row: 14, quantity: 3 } },
    ],
  });
  expect(Object.keys(result.products[0])).toEqual(["name", "orderLine"]);
  expect(result.products[0].orderLine).not.toHaveProperty("unitPrice");
});

test("returns DR.Morepen products or an empty lookup without guessing a shop", async () => {
  findSourceOrderForCopy.mockImplementation(async ({ shopCode }) =>
    shopCode === "dr-morepen" ? { ...fixture, shopCode } : null,
  );
  await expect(getClaimOrderProducts(orderNumber)).resolves.toMatchObject({
    shopName: "DR.Morepen", products: [{ orderLine: { shopCode: "dr-morepen" } }, {}, {}],
  });
  findSourceOrderForCopy.mockResolvedValue(null);
  await expect(getClaimOrderProducts(orderNumber)).resolves.toEqual({ orderNumber, shopName: null, products: [] });
});

test("rejects ambiguous and invalid order numbers", async () => {
  findSourceOrderForCopy.mockImplementation(async ({ shopCode }) => ({ ...fixture, shopCode }));
  await expect(getClaimOrderProducts(orderNumber)).rejects.toMatchObject({ statusCode: 409 });
  findSourceOrderForCopy.mockClear();
  await expect(getClaimOrderProducts("bad order")).rejects.toMatchObject({ statusCode: 400 });
  expect(findSourceOrderForCopy).not.toHaveBeenCalled();
});

test("uses canonical values when saving only the selected lines", async () => {
  const query = jest.fn(async (sql, params) => {
    if (!sql.startsWith("INSERT INTO") || !sql.includes("ordered_item")) return { rows: [] };
    return { rows: [{ id: 1, orderRef: params[3], orderedItem: params[8],
      sentItem: params[9], additionalItems: JSON.parse(params[10]) }] };
  });
  pool.connect.mockResolvedValue({ query, release: jest.fn() });
  const { products } = await getClaimOrderProducts(orderNumber);
  const picked = [products[0], products[1]].map(({ orderLine }) => ({
    orderedItem: { name: "Modified by client", orderLine: { ...orderLine, quantity: 100 } },
  }));

  const claim = await createCase({ ...fields, orderRef: orderNumber.toLowerCase(), claimItems: picked });

  expect(claim.orderRef).toBe(orderNumber);
  expect(claim.claimItems.map(({ orderedItem }) => [orderedItem.name, orderedItem.orderLine])).toEqual(
    products.slice(0, 2).map(({ name, orderLine }) => [name, orderLine]),
  );
});

test("rejects stale, mismatched, and duplicated selections before inserting a claim", async () => {
  const { products } = await getClaimOrderProducts(orderNumber);
  const selected = { orderedItem: products[0] };
  const outdated = { orderedItem: { ...products[0], orderLine: { ...products[0].orderLine, sourceHash: "b".repeat(64) } } };

  await expect(createCase({ ...fields, orderRef: orderNumber, claimItems: [outdated] }))
    .rejects.toMatchObject({ statusCode: 409 });
  await expect(createCase({ ...fields, orderRef: "261217MOCKOTHER", claimItems: [selected] }))
    .rejects.toMatchObject({ statusCode: 409 });
  await expect(createCase({ ...fields, orderRef: orderNumber, claimItems: [selected, selected] }))
    .rejects.toMatchObject({ statusCode: 400 });
  expect(pool.connect).not.toHaveBeenCalled();
});
