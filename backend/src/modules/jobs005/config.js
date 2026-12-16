const { POSITIONS, EMAIL, LINE_ID } = require("./validation");

function readConfig(env) {
  const value = (key) => env[`JOBS005_${key}`]?.trim() || "";
  const list = (key) => [...new Set(value(key).split(",").map((x) => x.trim()).filter(Boolean))];
  const mode = value("MODE");
  if (!mode) return null;
  if (!["staging", "production"].includes(mode)) throw new Error("Invalid JOBS005_MODE");
  const positions = list("POSITIONS");
  if (positions.some((key) => !Object.hasOwn(POSITIONS, key))) throw new Error("Invalid JOBS005_POSITIONS");
  const config = {
    mode,
    accepting: value("ACCEPTING") === "true" && positions.length > 0,
    positions,
    quickCv: value("QUICK_CV") === "true" && positions.some((key) => key.startsWith("pharm-")),
    origins: list("ORIGINS"),
    dbUrl: value("DATABASE_URL"),
    lineSecret: value("LINE_CHANNEL_SECRET"),
    lineToken: value("LINE_CHANNEL_ACCESS_TOKEN"),
    lineTargets: list("LINE_TARGETS"),
    gmailClientId: value("GMAIL_CLIENT_ID"),
    gmailClientSecret: value("GMAIL_CLIENT_SECRET"),
    gmailRefreshToken: value("GMAIL_REFRESH_TOKEN"),
    gmailFrom: value("GMAIL_FROM"),
    gmailTo: value("GMAIL_TO"),
    sheetId: value("SHEETS_ID"),
    sheetTab: value("SHEETS_TAB"),
    sheetServiceAccountFile: value("SHEETS_CREDENTIALS_FILE"),
    operators: JSON.parse(value("ADMIN_KEYS_JSON") || "{}"),
    worker: value("WORKER_ENABLED") === "true",
    stagingAccessKey: mode === "staging" ? value("STAGING_ACCESS_KEY") : "",
    renderWebService: env.RENDER === "true" && env.RENDER_SERVICE_TYPE === "web",
  };
  if (!config.dbUrl || !config.lineTargets.every((id) => LINE_ID.test(id)) ||
      !Object.entries(config.operators).every(([name, key]) => /^[a-zA-Z0-9_-]{2,48}$/.test(name) && typeof key === "string" && key.length >= 32) ||
      (config.gmailFrom && !EMAIL.test(config.gmailFrom)) || (config.gmailTo && !EMAIL.test(config.gmailTo))) {
    throw new Error("Invalid JOBS005 configuration");
  }
  if ((config.worker || config.accepting) &&
      !(config.sheetId && config.sheetTab && config.sheetServiceAccountFile && config.lineSecret &&
        config.lineToken && config.lineTargets.length && config.gmailFrom && config.gmailTo &&
        config.gmailClientId && config.gmailClientSecret && config.gmailRefreshToken &&
        config.origins.length && Object.keys(config.operators).length)) {
    throw new Error("Missing JOBS005 integration configuration");
  }
  if (config.mode === "staging" && config.accepting && config.stagingAccessKey.length < 32) {
    throw new Error("Missing JOBS005_STAGING_ACCESS_KEY");
  }
  return config;
}

module.exports = { readConfig };
