jest.mock("../db", () => ({ query: jest.fn() }));

const pool = require("../db");
const { findCaseIdsByCustomerName } = require("../src/modules/seamless/services/shopeeClaims");

beforeEach(() => pool.query.mockReset());

test("queries for a literal case-insensitive substring and returns only case IDs", async () => {
  pool.query.mockResolvedValue({ rows: [{ id: 4 }, { id: 1007 }] });

  await expect(findCaseIdsByCustomerName("  ใจ%_A'  ")).resolves.toEqual(["CS-004", "CS-1007"]);
  const [[sql, params]] = pool.query.mock.calls;
  expect(sql).toMatch(/^SELECT id FROM .*\.shopee_claims\s+WHERE strpos\(lower\(customer_name\), lower\(\$1\)\) > 0$/);
  expect(params).toEqual(["ใจ%_A'"]);
});

test("returns an empty list when no customer name matches", async () => {
  pool.query.mockResolvedValue({ rows: [] });
  await expect(findCaseIdsByCustomerName("Fixture")).resolves.toEqual([]);
});

test.each([null, 17, "  ", "a".repeat(161), "A\u0000B"])("validates query %p before reading the database", async (query) => {
  await expect(findCaseIdsByCustomerName(query)).rejects.toThrow(/ชื่อลูกค้า/);
  expect(pool.query).not.toHaveBeenCalled();
});
