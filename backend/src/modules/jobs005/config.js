const { POSITIONS, EMAIL, LINE_ID } = require("./validation");
const DELIVERY_CHANNELS = ["sheets", "gmail", "line"];

function readConfig(env) {
  const value = (key) => env[`JOBS005_${key}`]?.trim() || "";
  const list = (key) => [...new Set(value(key).split(",").map((x) => x.trim()).filter(Boolean))];
  const mode = value("MODE");
  if (!mode) return null;
  if (!["staging", "production"].includes(mode)) throw new Error("Invalid JOBS005_MODE");
  const positions = list("POSITIONS");
  if (positions.some((key) => !Object.hasOwn(POSITIONS, key))) throw new Error("Invalid JOBS005_POSITIONS");
  const deliveryChannels = value("DELIVERY_CHANNELS") ? list("DELIVERY_CHANNELS") : DELIVERY_CHANNELS;
  if (!deliveryChannels.length || deliveryChannels.some((channel) => !DELIVERY_CHANNELS.includes(channel))) {
    throw new Error("Invalid JOBS005_DELIVERY_CHANNELS");
  }
  const config = {
    mode,
    accepting: value("ACCEPTING") === "true",
    positions,
    deliveryChannels,
    quickCv: value("QUICK_CV") === "true",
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
    managerAccounts: JSON.parse(value("MANAGER_ACCOUNTS_JSON") || "{}"),
    managerOrigin: value("MANAGER_ORIGIN"),
    managerLineChannelId: value("MANAGER_LINE_CHANNEL_ID"),
    managerLineChannelSecret: value("MANAGER_LINE_CHANNEL_SECRET"),
    managerLineUsers: list("MANAGER_LINE_USERS"),
  };
  if (!config.dbUrl || !config.lineTargets.every((id) => LINE_ID.test(id)) ||
      !Object.entries(config.operators).every(([name, key]) => /^[a-zA-Z0-9_-]{2,48}$/.test(name) && typeof key === "string" && key.length >= 32) ||
      (config.gmailFrom && !EMAIL.test(config.gmailFrom)) || (config.gmailTo && !EMAIL.test(config.gmailTo))) {
    throw new Error("Invalid JOBS005 configuration");
  }
  const channelReady = {
    sheets: config.sheetId && config.sheetTab && config.sheetServiceAccountFile,
    gmail: config.gmailFrom && config.gmailTo && config.gmailClientId && config.gmailClientSecret && config.gmailRefreshToken,
    line: config.lineSecret && config.lineToken && config.lineTargets.length,
  };
  if ((config.worker || config.accepting) &&
      !(deliveryChannels.every((channel) => channelReady[channel]) &&
        config.origins.length && Object.keys(config.operators).length)) {
    throw new Error("Missing JOBS005 integration configuration");
  }
  if (config.mode === "staging" && config.accepting && config.stagingAccessKey.length < 32) {
    throw new Error("Missing JOBS005_STAGING_ACCESS_KEY");
  }
  if (!config.managerAccounts || Array.isArray(config.managerAccounts) || typeof config.managerAccounts !== "object" ||
      !Object.entries(config.managerAccounts).every(([user, account]) =>
        /^[a-z0-9][a-z0-9_.@-]{1,95}$/.test(user) && account &&
        typeof account.name === "string" && account.name.trim() && account.name.length <= 96 &&
        typeof account.passwordHash === "string" && /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(account.passwordHash) &&
        typeof account.canViewCv === "boolean" &&
        (account.canManageHiring === undefined || typeof account.canManageHiring === "boolean"))) {
    throw new Error("Invalid JOBS005_MANAGER_ACCOUNTS_JSON");
  }
  if (config.managerOrigin || Object.keys(config.managerAccounts).length) {
    const url = new URL(config.managerOrigin);
    const local = config.mode === "staging" && !config.renderWebService &&
      ["127.0.0.1", "localhost"].includes(url.hostname) && url.protocol === "http:";
    if (url.origin !== config.managerOrigin || (url.protocol !== "https:" && !local)) {
      throw new Error("Invalid JOBS005_MANAGER_ORIGIN");
    }
  }
  if (config.managerLineChannelId || config.managerLineChannelSecret || config.managerLineUsers.length) {
    if (!/^\d{8,16}$/.test(config.managerLineChannelId) || !/^[0-9a-f]{32}$/i.test(config.managerLineChannelSecret) ||
        !config.managerLineUsers.length || !config.managerLineUsers.every(user => Object.hasOwn(config.managerAccounts, user))) {
      throw new Error("Invalid JOBS005 manager LINE Login configuration");
    }
  }
  return config;
}

module.exports = { readConfig };
