const { searchClaimProducts } = require("../src/modules/seamless/services/shopeeClaimCatalog");

const products = [
  { productCode: "IC-003143", productName: "เอนทราซอล 400 กรัม", barcode: "8992802097017", unitName: "กระป๋อง", stockCurrent: 11 },
  { productCode: "IC-005014", productName: "เอนทราซอล 800 กรัม", barcode: "8992802101097", unitName: "กระป๋อง" },
];
const fetcher = async (url) => {
  const query = new URL(url).searchParams.get("q");
  return { ok: true, json: async () => products.filter((p) =>
    [p.productCode, p.productName, p.barcode].some((text) => text.includes(query))) };
};

test("finds by Thai name, company IC without a hyphen, and barcode", async () => {
  expect(await searchClaimProducts("เอนทราซอล", fetcher)).toHaveLength(2);
  expect(await searchClaimProducts("ic003143", fetcher)).toEqual([
    expect.objectContaining({ companyCode: "IC-003143", barcode: "8992802097017" }),
  ]);
  const [match] = await searchClaimProducts("8992802101097", fetcher);
  expect(match.companyCode).toBe("IC-005014");
  expect(match).not.toHaveProperty("stockCurrent");
});

test("uses approved listing aliases and offers verified-name pack choices", async () => {
  const matches = await searchClaimProducts("Entrasol", fetcher);
  expect(matches.map((p) => p.companyCode).sort()).toEqual(["IC-003143", "IC-005014"]);
  expect(matches[0].packages).toEqual(expect.arrayContaining(["กระป๋อง", "1 กระป๋อง", "2 กระป๋อง"]));
});

test("rejects wildcard-only lookups and reports an upstream failure", async () => {
  await expect(searchClaimProducts("%%", fetcher)).rejects.toMatchObject({ statusCode: 400 });
  await expect(searchClaimProducts("เอนทราซอล", async () => ({ ok: false }))).rejects.toMatchObject({ statusCode: 503 });
});
