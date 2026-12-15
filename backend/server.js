const path = require("path");
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const dotenv = require("dotenv");
dotenv.config();
const sgMail = require("@sendgrid/mail");
const authRoutes = require("./routes/auth");
const sliderRoutes = require("./routes/slider");
const sccrmRoutes = require("./routes/sccrm");
const sccrmInternalRoutes = require("./routes/sccrmInternal");
const loyaltyRoutes       = require("./routes/loyalty");
const crmMembersRoutes    = require("./routes/crmMembers");
const { createPublicMemberRegistration } = require("./routes/publicMemberRegistration");
const seamlessProcessingRecordRoutes = require("./routes/seamlessProcessingRecords");
const seamlessAppRoutes = require("./src/modules/seamless/routes");
const { r2Configured } = require("./lib/r2Storage");
const rx1011Routes = require("./src/modules/rx1011/lazyRouter.cjs");
const reactNJobRoutes = require("./src/modules/reactnjob");
const { mountJobs005 } = require("./src/modules/jobs005");
const digitalPjkRoutes = require("./src/modules/digitalpjk/lazyRouter.cjs");
const scGlamLiffRoutes = require("./src/modules/scglamliff/lazyRouter.cjs");
const { runMigrations: runSeamlessMigrations } = require("./src/modules/seamless/db/migrate");
const { startServerAfterMigrations } = require("./src/startServerAfterMigrations");


// ==== ENV CHECK ====
console.log("ENV CHECK:", {
  CORS_ORIGIN: process.env.CORS_ORIGIN,
  MAIL_USER: process.env.MAIL_USER ? "SET" : "MISSING", // ใช้เป็น "from" ของเว็บ
  MAIL_TO: process.env.MAIL_TO ? "SET" : "MISSING",
  SENDGRID_API_KEY: process.env.SENDGRID_API_KEY ? "SET" : "MISSING",
});

// ==== SendGrid setup ====
if (!process.env.SENDGRID_API_KEY) {
  console.error("Missing SENDGRID_API_KEY");
}
sgMail.setApiKey(process.env.SENDGRID_API_KEY);

// (optional) quick sanity check (ไม่ยิงจริง แค่บอกให้รู้ว่า key มี)
console.log("SendGrid configured:", !!process.env.SENDGRID_API_KEY);

// ==== App ====
const app = express();
const port = process.env.PORT || 3000;
// Public QR form: scoped JSON limit, same-origin submissions and proxy handling.
app.use("/join", createPublicMemberRegistration({ pool: require("./db") }));
const memberPortal = require('./routes/memberPortal').createMemberPortal({
  pool: require('./db'), getHistory: require('./lib/memberPurchaseHistory').getMemberPurchaseHistory,
});
console.log('Member portal configuration:', memberPortal.locals.portalConfiguration);
app.use('/my-purchases', memberPortal);
app.use('/sccrm/promotions', require('./routes/promotionPortal'));
const clientBuildPath = process.env.CLIENT_BUILD_DIR
  ? path.resolve(process.env.CLIENT_BUILD_DIR)
  : path.join(__dirname, "..", "frontend-react", "dist");

const allowed = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const localOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
const allowedSet = new Set([...allowed, ...localOrigins].filter(Boolean));
const allowAll = allowedSet.size === 0;

const corsOptions = {
  origin: (origin, callBack) => {
    if (!origin || allowAll) return callBack(null, true);
    if (allowedSet.has(origin)) return callBack(null, true);
    return callBack(new Error("Not allowed by CORS"), false);
  },
  credentials: true,
};

// Recruitment 005 owns its CORS and raw LINE webhook parsing.
mountJobs005(app);

// Explicitly respond to OPTIONS preflight for all /api routes.
// Express 5 returns 405 for any method not defined on a matched route,
// so preflight must be caught before it reaches individual routers.
app.options('/api/*path', cors(corsOptions));
app.use('/api', cors(corsOptions));
// Only the seamless module's session-cookie login reads req.cookies today; parsing cookies
// globally here is inert for every other route that doesn't use them.
app.use(cookieParser());

if (process.env.JOBS005_DISABLE_LEGACY_INTAKE === "true") {
  app.post([
    '/api/reactnjob/submit-application',
    '/api/reactnjob/apply/cv',
    '/api/reactnjob/resume',
    '/api/reactnjob/notify/line/job-application',
    '/api/reactnjob/line/notify',
  ], (_req, res) => res.status(410).json({ ok: false, error: "Legacy recruitment is closed" }));
}
app.use('/api/reactnjob', reactNJobRoutes());
app.use('/api/digitalpjk', digitalPjkRoutes);
app.use('/api/scglamliff', scGlamLiffRoutes);
// verify hook captures the raw request body for every route so the seamless module's LINE
// webhook can HMAC-verify x-line-signature — express.json() otherwise only exposes the
// already-parsed object, and the raw bytes can't be reconstructed identically afterwards.
app.use('/api/app/shopee/stock-commitments/plan', require('./src/modules/seamless/routes/shopee004StockRoutes').stockPlanJsonParser());
app.use('/api/app/shopee/stock-commitments/identity-evidence', require('./src/modules/seamless/routes/shopee004StockRoutes').stockEvidenceJsonParser());
app.use(express.json({
  verify(req, res, buf) {
    req.rawBody = buf;
  },
}));
app.use('/api/sccrm', sccrmRoutes);
app.use('/api/sccrm-fleet', require('./routes/sccrmFleet').createFleetRouter());
app.use('/internal', sccrmInternalRoutes);
app.use('/api/members', loyaltyRoutes);
app.use('/api/members', require('./routes/memberPreorders').createMemberPreorderRouter());
app.use('/api/loyalty', loyaltyRoutes);
app.use('/api/crm', crmMembersRoutes);
app.use('/api/processing-records', seamlessProcessingRecordRoutes);
// Seamless auto-print agent + workbook processing (docs/09-auto-print-agent-design.md and
// docs/10-print-agent-tasks.md in the ClaspSCxSeamless repo) — ported here so it runs on this
// already-paid Render service instead of a separate one. Mounts /api/agent/*, /api/app/*,
// /api/files/*, /api/line/webhook, /api/workbooks/*, /api/bootstrap. Only /api/app/*,
// /api/files/*, /api/workbooks/*, and /api/bootstrap sit behind appAuth (Basic or Bearer) —
// scoped per-router inside seamlessAppRoutes itself, never applied globally, so the rest of
// this backend's public routes are unaffected.
app.use('/api', seamlessAppRoutes);

// Slider image uploads — serve local disk fallback when R2 is not configured (dev)
if (!r2Configured) {
  app.use('/uploads/slider',
    express.static(path.join(__dirname, 'uploads', 'slider')));
}
app.use('/api/slider', sliderRoutes);

//=============AUTH SIGN UP================
app.use('/api/auth', authRoutes);
app.use('/api/rx1011', rx1011Routes);
app.get("/api/auth/ping", (req, res) => res.json({ ok: true }));
app.get("/api/health", (req, res) => res.json({ ok: true }));

//==============================================

// health checks
app.get("/health", (req, res) => res.json({ ok: true }));

// contact endpoint
app.post("/api/contact", async (req, res) => {
  try {
    const { name, email, message } = req.body;

    if (!name || !email || !message) {
      return res.status(400).json({ error: "All fields are required." });
    }

    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!emailOk) {
      return res.status(400).json({ error: "Invalid email." });
    }

    // IMPORTANT:
    // - SendGrid "from" ควรเป็นอีเมลที่คุณ verify ใน SendGrid (Single Sender หรือ Domain Auth)
    // - replyTo ใช้อีเมลผู้กรอกฟอร์มได้เหมือนเดิม
    const msg = {
  to: process.env.MAIL_TO,
  from: {
    email: process.env.MAIL_USER, // ต้องเป็น Single Sender ที่ verify แล้ว
    name: "SC official website",
  },
  replyTo: email, // อีเมลคนกรอกฟอร์ม
  subject: `[SC Website] Contact from ${name}`,
  text: `Name: ${name}\nEmail: ${email}\n\nMessage: ${message}`,
};


    // ส่งเมลผ่าน SendGrid
    const resp = await sgMail.send(msg);

    // log เบาๆ
    console.log("SendGrid send ok:", {
      statusCode: resp?.[0]?.statusCode,
      messageId: resp?.[0]?.headers?.["x-message-id"],
    });

    return res.json({ ok: true });
  } catch (error) {
    // SendGrid error จะมี response.body ช่วย debug
    console.error("Error sending email:", {
      message: error?.message,
      code: error?.code,
      statusCode: error?.response?.statusCode,
      body: error?.response?.body,
    });
    return res.status(500).json({ error: "Failed to send message." });
  }
});

if (process.env.NODE_ENV === "production") {
  // Serve hashed assets with default caching (content-hash names = safe to cache).
  // index.html itself must NOT be cached — after a redeploy, hashes change and
  // a stale cached index.html will request asset filenames that no longer exist.
  app.use(express.static(clientBuildPath, {
    setHeaders(res, filePath) {
      if (filePath.endsWith("index.html")) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      }
    },
  }));

  app.get(/\.[^/]+$/, (req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    res.status(404).send("Not found");
  });

  app.get(/.*/, (req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.sendFile(path.join(clientBuildPath, "index.html"));
  });
} else {
  app.get("/", (req, res) => res.send("Server is running"));
}

startServerAfterMigrations({
  app,
  port,
  runMigrations: runSeamlessMigrations,
}).then(() => {
  const stopSccrmReceiptSync = require('./lib/sccrmHistoryFirst').start(require('./db'));
  process.once('SIGTERM', stopSccrmReceiptSync);
  require("./src/modules/seamless/services/accountingPrintMaintenance").startAccountingPrintMaintenance();
  require("./src/modules/seamless/services/shopee004StockRuntime").startShopee004StockMaintenance();
}).catch((error) => {
  console.error("Server startup failed before listening:", error.message);
  process.exitCode = 1;
});
