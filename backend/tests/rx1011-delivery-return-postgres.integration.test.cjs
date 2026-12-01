const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const express = require("express");
const jwt = require("jsonwebtoken");
const { Client } = require("pg");
const request = require("supertest");

const testDatabaseUrl = process.env.RX1011_RETURN_TEST_DATABASE_URL;
const describePostgres = testDatabaseUrl ? describe : describe.skip;

describePostgres("Rx1011 delivery return", () => {
  const schema = "rx1011_return_" + randomUUID().replaceAll("-", "");
  const jwtSecret = "rx1011-return-test-secret";
  const patientPid = "0000000000001";
  const branch = randomUUID();
  const otherBranch = randomUUID();
  const admin = randomUUID();
  const pharmacist = randomUUID();
  const header = randomUUID();
  const line = randomUUID();
  let db;
  let pool;
  let api;
  let schemaCreated = false;

  beforeAll(async () => {
    const url = new URL(testDatabaseUrl);
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
      throw new Error("Rx1011 integration test requires a loopback PostgreSQL URL");
    }
    db = new Client({ connectionString: url.toString() });
    await db.connect();
    await db.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    await db.query(`SET search_path TO "${schema}", public`);

    const migrations = path.join(__dirname, "../src/modules/rx1011/migrations");
    for (const filename of [
      "0001_ky1011_schema.sql",
      "0004_ky1011_report_groups.sql",
      "0006_auth_revoked_tokens.sql",
      "0007_unit_level_code_stability.sql",
      "0009_stock_movements_quantity_base_ssot.sql",
      "0016_product_unit_levels_is_active.sql",
      "0021_product_report_receive_unit_levels.sql",
      "0027_dispense_returns.sql",
    ]) {
      const sql = readFileSync(path.join(migrations, filename), "utf8");
      await db.query(sql.replace(/^\\set .*$/gm, ""));
    }

    await db.query(
      "INSERT INTO locations (id, code, name, location_type) VALUES ($1, '005', 'Branch 005', 'BRANCH'), ($2, '001', 'Branch 001', 'BRANCH')",
      [branch, otherBranch]
    );
    await db.query(
      "INSERT INTO users (id, username, password_hash, role) VALUES ($1, 'return-admin', 'unused', 'ADMIN'), ($2, 'return-pharmacist', 'unused', 'PHARMACIST')",
      [admin, pharmacist]
    );
    await db.query("INSERT INTO patients (pid, full_name) VALUES ($1, 'Test recipient')", [patientPid]);
    await db.query(`
      INSERT INTO dosage_forms (code, name_en, dosage_form_group) VALUES ('TABLET', 'Tablet', 'SOLID_ORAL');
      INSERT INTO unit_types (code, name_en, unit_kind) VALUES ('BLISTER', 'Blister', 'PACKAGE');
      INSERT INTO products (product_code, trade_name, dosage_form_id)
        SELECT 'TEST-RETURN', 'Test product', id FROM dosage_forms WHERE code = 'TABLET';
      INSERT INTO product_unit_levels (product_id, code, display_name, unit_type_id, is_base, unit_key)
        SELECT p.id, 'BLISTER', 'Blister', u.id, true, 'UL|qpb=1'
        FROM products p CROSS JOIN unit_types u WHERE p.product_code = 'TEST-RETURN' AND u.code = 'BLISTER';
      INSERT INTO product_lots (product_id, lot_no, exp_date)
        SELECT id, 'TEST-LOT', '2029-06-17' FROM products WHERE product_code = 'TEST-RETURN';
      INSERT INTO product_report_groups (product_id, report_group_id, effective_from)
        SELECT p.id, rg.id, '2026-01-01'
        FROM products p CROSS JOIN report_groups rg WHERE p.product_code = 'TEST-RETURN' AND rg.code = 'KY10';
    `);
    await db.query(
      `INSERT INTO dispense_headers (id, branch_id, patient_id, pharmacist_user_id, dispensed_at)
        SELECT $1, $2, id, $3, '2026-11-30T08:45:00+07:00' FROM patients WHERE pid = $4`,
      [header, branch, admin, patientPid]
    );
    await db.query(
      `INSERT INTO dispense_lines (id, header_id, line_no, product_id, lot_id, unit_level_id, quantity)
        SELECT $1, $2, 1, pl.product_id, pl.id, pul.id, 9
        FROM product_lots pl JOIN product_unit_levels pul ON pul.product_id = pl.product_id
        WHERE pl.lot_no = 'TEST-LOT'`,
      [line, header]
    );
    await db.query(
      `INSERT INTO stock_on_hand (branch_id, product_id, lot_id, base_unit_level_id, quantity_on_hand)
        SELECT $1, product_id, lot_id, unit_level_id, 27 FROM dispense_lines WHERE id = $2`,
      [branch, line]
    );

    url.searchParams.set("options", "-c search_path=" + schema + ",public");
    process.env.RX1011_DATABASE_URL = url.toString();
    process.env.RX1011_JWT_SECRET = jwtSecret;
    ({ pool } = await import("../src/modules/rx1011/db/pool.js"));
    const { createRx1011Router } = await import("../src/modules/rx1011/index.js");
    const app = express();
    app.use(express.json());
    app.use("/api/rx1011", createRx1011Router());
    api = request(app);
  }, 20000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (schemaCreated) await db.query(`DROP SCHEMA "${schema}" CASCADE`);
    if (db) await db.end();
  });

  function bearer(id, role, locationId) {
    return "Bearer " + jwt.sign({ id, role, location_id: locationId, jti: randomUUID() }, jwtSecret);
  }

  test("restores the original lot once and removes the fully returned sale from report activity", async () => {
    const endpoint = "/api/rx1011/deliveries/return";
    const reportEndpoint = "/api/rx1011/reports/organic-dispense-ledger/activity-products";
    const auth = bearer(admin, "ADMIN", null);
    const payload = {
      dispenseHeaderId: header,
      dispenseLineId: line,
      branchCode: "005",
      productCode: "TEST-RETURN",
      lotNo: "TEST-LOT",
      patientPid,
      returnedQuantity: 9,
    };
    const report = () => api.get(reportEndpoint).set("Authorization", auth)
      .query({ branchCode: "005", reportGroupCode: "KY10", dateFrom: "2026-11-30", dateTo: "2026-11-30" });

    await api.post(endpoint).send(payload).expect(401);
    await api.post(endpoint).set("Authorization", bearer(pharmacist, "PHARMACIST", otherBranch))
      .send(payload).expect(403);
    await api.post(endpoint).set("Authorization", auth)
      .send({ ...payload, lotNo: "OTHER-LOT" }).expect(409);
    const beforeReport = await report().expect(200);
    expect(beforeReport.body.items).toHaveLength(1);

    const attempts = await Promise.all([
      api.post(endpoint).set("Authorization", auth).send(payload),
      api.post(endpoint).set("Authorization", auth).send(payload),
    ]);
    expect(attempts.map((result) => result.status).sort()).toEqual([201, 409]);
    const returned = attempts.find((result) => result.status === 201).body;
    expect(returned).toMatchObject({
      branchCode: "005",
      lotNo: "TEST-LOT",
      returnedQuantity: 9,
      remainingQuantity: 0,
      returnStatus: "RETURNED",
    });

    const audit = await db.query(`
      SELECT so.quantity_on_hand::int AS stock, sm.quantity_base::int AS delta,
        dl.quantity::int AS original_quantity, dr.returned_by, sm.source_ref_id
      FROM dispense_returns dr
      JOIN dispense_lines dl ON dl.id = dr.dispense_line_id
      JOIN stock_movements sm ON sm.id = dr.stock_movement_id AND sm.source_ref_type = 'DISPENSE_RETURN'
      JOIN stock_on_hand so ON so.branch_id = sm.to_location_id AND so.lot_id = sm.lot_id
      WHERE dr.dispense_line_id = $1`, [line]);
    expect(audit.rows).toEqual([{
      stock: 36,
      delta: 9,
      original_quantity: 9,
      returned_by: admin,
      source_ref_id: returned.returnId,
    }]);
    const afterReport = await report().expect(200);
    expect(afterReport.body.items).toEqual([]);
  });
});
