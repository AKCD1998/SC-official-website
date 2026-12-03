const getShopeeDocumentSyncStatusMock = jest.fn();

jest.mock("../src/modules/seamless/services/shopeeDocumentSyncStatusService", () => ({
  getShopeeDocumentSyncStatus: (...args) => getShopeeDocumentSyncStatusMock(...args),
}));

const {
  getDocumentSyncStatus,
} = require("../src/modules/seamless/controllers/shopeeDocumentSyncStatusController");

function response() {
  return {
    headers: {},
    body: null,
    set(name, value) { this.headers[name] = value; return this; },
    json(value) { this.body = value; return this; },
  };
}

beforeEach(() => getShopeeDocumentSyncStatusMock.mockReset());

test("a regular staff role cannot read document sync status", async () => {
  await expect(getDocumentSyncStatus({ appRole: "user", query: {} }, response()))
    .rejects.toMatchObject({ statusCode: 403 });
  expect(getShopeeDocumentSyncStatusMock).not.toHaveBeenCalled();
});

test.each(["admin", "shopee_documents"])("the %s response is no-store and uses the selected history window", async (appRole) => {
  const payload = { days: 31, shops: [] };
  getShopeeDocumentSyncStatusMock.mockResolvedValue(payload);
  const res = response();
  await getDocumentSyncStatus({ appRole, query: { days: "31" } }, res);
  expect(getShopeeDocumentSyncStatusMock).toHaveBeenCalledWith({ days: 31 });
  expect(res.headers["Cache-Control"]).toBe("no-store");
  expect(res.body).toBe(payload);
});
