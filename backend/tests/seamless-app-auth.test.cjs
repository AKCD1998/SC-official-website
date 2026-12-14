const express = require("express");
const bcrypt = require("bcrypt");
const cookieParser = require("cookie-parser");
const request = require("supertest");
const workbookRoutes = require("../src/modules/seamless/routes/workbookRoutes");
const sessionRoutes = require("../src/modules/seamless/routes/sessionRoutes");
const { errorHandler } = require("../src/modules/seamless/middleware/errorHandler");
const {
  createAdaSmartShopeeController,
} = require("../src/modules/seamless/controllers/adaSmartShopeeController");

jest.mock("../src/modules/seamless/services/shopeeClaims", () => ({
  listCases: jest.fn(),
  findCaseIdsByCustomerName: jest.fn(),
  detail: jest.fn(),
  createCase: jest.fn(),
  updateCaseDetails: jest.fn(),
  appendEvent: jest.fn(),
}));
jest.mock("../src/modules/seamless/services/shopeeClaimCatalog", () => ({ searchClaimProducts: jest.fn() }));
const claimServices = require("../src/modules/seamless/services/shopeeClaims");
const claimCatalog = require("../src/modules/seamless/services/shopeeClaimCatalog");

describe("seamless appAuth middleware", () => {
  function buildApp() {
    // Re-require fresh each time so env var changes between tests actually take effect —
    // config.js/appAuth.js read process.env live on every call, no module-level caching.
    delete require.cache[require.resolve("../src/modules/seamless/middleware/appAuth")];
    const { appAuth } = require("../src/modules/seamless/middleware/appAuth");

    const app = express();
    app.use(appAuth);
    app.get("/protected", (req, res) => res.json({ ok: true }));
    app.use(errorHandler);
    return app;
  }

  function buildWorkbookApp() {
    const app = express();
    app.use("/api/workbooks", workbookRoutes);
    app.use(errorHandler);
    return app;
  }

  function buildSessionApp() {
    delete require.cache[require.resolve("../src/modules/seamless/middleware/appAuth")];
    const { appAuth, shopeeDocumentsAuth } = require("../src/modules/seamless/middleware/appAuth");

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api/app/session", sessionRoutes);
    app.get("/protected", appAuth, (req, res) => res.json({
      actor: req.appActor,
      authSource: req.appAuthSource,
      ok: true,
      role: req.appRole,
    }));
    app.get("/documents", shopeeDocumentsAuth, (req, res) => res.json({ role: req.appRole }));
    app.use("/api/app/shopee/claims", require("../src/modules/seamless/routes/shopeeClaimsRoutes"));
    app.use(errorHandler);
    return app;
  }

  afterEach(() => {
    delete process.env.SEAMLESS_APP_BASIC_USER;
    delete process.env.SEAMLESS_APP_BASIC_PASSWORD;
    delete process.env.SEAMLESS_APP_ADMIN_BASIC_USER;
    delete process.env.SEAMLESS_APP_ADMIN_BASIC_PASSWORD;
    delete process.env.SEAMLESS_SHOPEE_DOCUMENTS_ACCOUNT;
    delete process.env.SEAMLESS_INTERNAL_API_TOKEN;
    delete process.env.INTERNAL_API_TOKEN;
  });

  test.each([
    ["both missing", "", ""],
    ["staff username missing", " , ", "staff-test-password"],
    ["staff password missing", "staff", "   "],
  ])("rejects protected requests and session access when configuration is incomplete (%s)", async (_label, user, password) => {
    process.env.SEAMLESS_APP_BASIC_USER = user;
    process.env.SEAMLESS_APP_BASIC_PASSWORD = password;
    process.env.SEAMLESS_APP_ADMIN_BASIC_USER = "operator";
    process.env.SEAMLESS_APP_ADMIN_BASIC_PASSWORD = "operator-test-password";
    const app = buildSessionApp();

    await request(app).get("/protected").expect(503);
    await request(app).get("/api/app/session").expect(503);
    const login = await request(app)
      .post("/api/app/session/login")
      .send({ username: "operator", password: "operator-test-password" })
      .expect(503);
    expect(login.headers["set-cookie"]).toBeUndefined();
  });

  test("with credentials configured, requests without any auth are rejected with WWW-Authenticate", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildApp();

    const response = await request(app).get("/protected");
    expect(response.status).toBe(401);
    expect(response.headers["www-authenticate"]).toMatch(/Basic/);
  });

  test("correct Basic credentials pass auth", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildApp();

    const response = await request(app).get("/protected").auth("admin", "secret");
    expect(response.status).toBe(200);
  });

  test("incorrect Basic credentials are rejected", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildApp();

    const response = await request(app).get("/protected").auth("admin", "wrong");
    expect(response.status).toBe(401);
  });

  test("a valid Bearer SEAMLESS_INTERNAL_API_TOKEN also passes auth (print-agent keeps working)", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    process.env.SEAMLESS_INTERNAL_API_TOKEN = "agent-token";
    const app = buildApp();

    const response = await request(app)
      .get("/protected")
      .set("Authorization", "Bearer agent-token");
    expect(response.status).toBe(200);
  });

  test("internal Bearer auth cannot call either AdaSmart human review endpoint", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "staff";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "staff-secret";
    process.env.SEAMLESS_INTERNAL_API_TOKEN = "agent-token";
    delete require.cache[require.resolve("../src/modules/seamless/middleware/appAuth")];
    const { appAuth } = require("../src/modules/seamless/middleware/appAuth");
    const service = {
      confirmDryRunQueue: jest.fn(),
      createValidationPreview: jest.fn(),
    };
    const controller = createAdaSmartShopeeController(service);
    const app = express();
    app.use(express.json());
    app.use(appAuth);
    app.post("/api/app/shopee/adasmart/validation-preview", controller.createValidationPreview);
    app.post("/api/app/shopee/adasmart/confirm", controller.confirmDryRunQueue);
    app.use(errorHandler);

    const preview = await request(app)
      .post("/api/app/shopee/adasmart/validation-preview")
      .set("Authorization", "Bearer agent-token")
      .send({ processingRecordId: "11111111-1111-4111-8111-111111111111" });
    const confirm = await request(app)
      .post("/api/app/shopee/adasmart/confirm")
      .set("Authorization", "Bearer agent-token")
      .send({
        planDigest: "a".repeat(64),
        processingRecordId: "11111111-1111-4111-8111-111111111111",
      });

    expect(preview.status).toBe(403);
    expect(confirm.status).toBe(403);
    expect(service.createValidationPreview).not.toHaveBeenCalled();
    expect(service.confirmDryRunQueue).not.toHaveBeenCalled();
  });

  test("POST /api/workbooks/process rejects requests without credentials before upload handling", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildWorkbookApp();

    const response = await request(app).post("/api/workbooks/process");

    expect(response.status).toBe(401);
    expect(response.headers["www-authenticate"]).toMatch(/Basic/);
    expect(response.body.error.code).toBe("UNAUTHORIZED");
  });

  test("POST /api/workbooks/process accepts correct Basic credentials", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildWorkbookApp();

    const response = await request(app)
      .post("/api/workbooks/process")
      .auth("admin", "secret");

    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe("At least one workbook file is required.");
  });

  test("POST /api/workbooks/process accepts the internal Bearer credential", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    process.env.SEAMLESS_INTERNAL_API_TOKEN = "agent-token";
    const app = buildWorkbookApp();

    const response = await request(app)
      .post("/api/workbooks/process")
      .set("Authorization", "Bearer agent-token");

    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe("At least one workbook file is required.");
  });

  test("GET /api/app/session reports unauthenticated with no cookie", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildSessionApp();

    const response = await request(app).get("/api/app/session");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ authenticated: false });
  });

  test("POST /api/app/session/login rejects incorrect credentials", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildSessionApp();

    const response = await request(app)
      .post("/api/app/session/login")
      .send({ username: "admin", password: "wrong" });

    expect(response.status).toBe(401);
  });

  test("a session cookie from a successful login lets appAuth-protected routes through", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildSessionApp();

    const loginResponse = await request(app)
      .post("/api/app/session/login")
      .send({ username: "admin", password: "secret" });
    expect(loginResponse.status).toBe(200);

    const cookie = loginResponse.headers["set-cookie"];
    expect(cookie).toBeTruthy();

    const protectedResponse = await request(app).get("/protected").set("Cookie", cookie);
    expect(protectedResponse.status).toBe(200);
    expect(protectedResponse.body).toMatchObject({
      actor: "admin",
      authSource: "session",
      role: "user",
    });

    const sessionResponse = await request(app).get("/api/app/session").set("Cookie", cookie);
    expect(sessionResponse.body).toEqual({ authenticated: true, role: "user" });
  });

  test("logging in with the admin credential pair grants the admin role", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    process.env.SEAMLESS_APP_ADMIN_BASIC_USER = "root";
    process.env.SEAMLESS_APP_ADMIN_BASIC_PASSWORD = "root-secret";
    const app = buildSessionApp();

    const loginResponse = await request(app)
      .post("/api/app/session/login")
      .send({ username: "root", password: "root-secret" });
    expect(loginResponse.status).toBe(200);
    expect(loginResponse.body).toEqual({ ok: true, role: "admin" });

    const cookie = loginResponse.headers["set-cookie"];
    const sessionResponse = await request(app).get("/api/app/session").set("Cookie", cookie);
    expect(sessionResponse.body).toEqual({ authenticated: true, role: "admin" });

    delete process.env.SEAMLESS_APP_ADMIN_BASIC_USER;
    delete process.env.SEAMLESS_APP_ADMIN_BASIC_PASSWORD;
  });

  test("the scoped Shopee account can work in Claims Center and document status, and rotation revokes its session", async () => {
    const username = "documents-fixture";
    const password = "fixture-password-for-documents";
    process.env.SEAMLESS_APP_BASIC_USER = `staff,${username}`;
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "shared-test-only";
    process.env.SEAMLESS_SHOPEE_DOCUMENTS_ACCOUNT = `${username}:${await bcrypt.hash(password, 12)}`;
    const app = buildSessionApp();

    await request(app).post("/api/app/session/login").send({ username, password: "shared-test-only" }).expect(401);
    await request(app).get("/protected").auth(username, "shared-test-only").expect(401);
    const scopedLogin = await request(app).post("/api/app/session/login").send({ username, password }).expect(200);
    expect(scopedLogin.body).toEqual({ ok: true, role: "shopee_documents" });
    const cookie = scopedLogin.headers["set-cookie"];
    await request(app).get("/api/app/session").set("Cookie", cookie).expect(200, { authenticated: true, role: "shopee_documents" });
    await request(app).get("/documents").set("Cookie", cookie).expect(200, { role: "shopee_documents" });
    await request(app).get("/protected").set("Cookie", cookie).expect(403);
    const claims = "/api/app/shopee/claims";
    const id = "CS-001";
    const caseFixture = { id };
    const create = { product: "Fixture product" };
    const edit = { customerName: "Fixture customer" };
    const event = { title: "Fixture event" };
    claimServices.listCases.mockResolvedValue([caseFixture]);
    claimServices.findCaseIdsByCustomerName.mockResolvedValue([id]);
    claimServices.detail.mockResolvedValue(caseFixture);
    claimServices.createCase.mockResolvedValue(caseFixture);
    claimServices.updateCaseDetails.mockResolvedValue(caseFixture);
    claimServices.appendEvent.mockResolvedValue(caseFixture);
    claimCatalog.searchClaimProducts.mockResolvedValue([]);
    await request(app).get(claims).expect(401);
    const list = await request(app).get(claims).set("Cookie", cookie).expect(200, { cases: [caseFixture] });
    expect(list.headers["cache-control"]).toBe("private, no-store");
    const customerSearch = claims + "/customer-name-search";
    await request(app).post(customerSearch).send({ query: "สม" }).expect(401);
    expect(claimServices.findCaseIdsByCustomerName).not.toHaveBeenCalled();
    const matches = await request(app).post(customerSearch).set("Cookie", cookie).send({ query: "สม" })
      .expect(200, { caseIds: [id] });
    expect(matches.headers["cache-control"]).toBe("private, no-store");
    expect(claimServices.findCaseIdsByCustomerName).toHaveBeenCalledWith("สม");
    await request(app).get(claims + "/products?q=fixture").set("Cookie", cookie).expect(200, { products: [] });
    await request(app).get(claims + "/" + id).set("Cookie", cookie).expect(200, caseFixture);
    await request(app).post(claims).set("Cookie", cookie).send(create).expect(201, caseFixture);
    await request(app).patch(claims + "/" + id).set("Cookie", cookie).send(edit).expect(200, caseFixture);
    await request(app).post(claims + "/" + id + "/events").set("Cookie", cookie).send(event).expect(201, caseFixture);
    expect(claimServices.createCase).toHaveBeenCalledWith(create, username);
    expect(claimServices.updateCaseDetails).toHaveBeenCalledWith(id, edit);
    expect(claimServices.appendEvent).toHaveBeenCalledWith(id, event, username);

    process.env.SEAMLESS_SHOPEE_DOCUMENTS_ACCOUNT = `${username}:${await bcrypt.hash("rotated-fixture-password", 12)}`;
    await request(app).get("/api/app/session").set("Cookie", cookie).expect(200, { authenticated: false });
    await request(app).get(claims).set("Cookie", cookie).expect(401);
  });

  test("SEAMLESS_APP_BASIC_USER accepts a comma-separated list of usernames sharing one password", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "staff000,staff001,staff003,staff004,staff005";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "seamless-staff-test-fixture-only";
    delete require.cache[require.resolve("../src/modules/seamless/middleware/appAuth")];
    const { appAuth } = require("../src/modules/seamless/middleware/appAuth");

    const app = express();
    app.use(appAuth);
    app.get("/protected", (req, res) => res.json({ role: req.appRole }));

    const staff003Response = await request(app).get("/protected").auth("staff003", "seamless-staff-test-fixture-only");
    expect(staff003Response.status).toBe(200);
    expect(staff003Response.body).toEqual({ role: "user" });

    const staff000Response = await request(app).get("/protected").auth("staff000", "seamless-staff-test-fixture-only");
    expect(staff000Response.status).toBe(200);

    const unknownStaffResponse = await request(app).get("/protected").auth("staff999", "seamless-staff-test-fixture-only");
    expect(unknownStaffResponse.status).toBe(401);
  });

  test("Basic auth with the admin credential pair attaches req.appRole = 'admin'", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    process.env.SEAMLESS_APP_ADMIN_BASIC_USER = "root";
    process.env.SEAMLESS_APP_ADMIN_BASIC_PASSWORD = "root-secret";
    delete require.cache[require.resolve("../src/modules/seamless/middleware/appAuth")];
    const { appAuth } = require("../src/modules/seamless/middleware/appAuth");

    const app = express();
    app.use(appAuth);
    app.get("/protected", (req, res) => res.json({
      actor: req.appActor,
      authSource: req.appAuthSource,
      role: req.appRole,
    }));

    const adminResponse = await request(app).get("/protected").auth("root", "root-secret");
    expect(adminResponse.status).toBe(200);
    expect(adminResponse.body).toEqual({
      actor: "root",
      authSource: "admin_basic",
      role: "admin",
    });

    const userResponse = await request(app).get("/protected").auth("admin", "secret");
    expect(userResponse.status).toBe(200);
    expect(userResponse.body).toEqual({
      actor: "admin",
      authSource: "basic_user",
      role: "user",
    });

    delete process.env.SEAMLESS_APP_ADMIN_BASIC_USER;
    delete process.env.SEAMLESS_APP_ADMIN_BASIC_PASSWORD;
  });

  test("POST /api/app/session/logout clears the cookie so appAuth-protected routes reject again", async () => {
    process.env.SEAMLESS_APP_BASIC_USER = "admin";
    process.env.SEAMLESS_APP_BASIC_PASSWORD = "secret";
    const app = buildSessionApp();

    const loginResponse = await request(app)
      .post("/api/app/session/login")
      .send({ username: "admin", password: "secret" });
    const cookie = loginResponse.headers["set-cookie"];

    const logoutResponse = await request(app).post("/api/app/session/logout").set("Cookie", cookie);
    const clearedCookie = logoutResponse.headers["set-cookie"];

    const protectedResponse = await request(app).get("/protected").set("Cookie", clearedCookie);
    expect(protectedResponse.status).toBe(401);
  });
});
