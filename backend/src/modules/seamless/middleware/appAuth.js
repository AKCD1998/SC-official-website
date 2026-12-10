const crypto = require("node:crypto");
const { SHOPEE_DOCUMENTS_ROLE, readAppAdminBasicCredentials, requireAppBasicCredentials,
  readInternalApiToken, readShopeeDocumentsAccount } = require("../config");
const { forbidden, unauthorized } = require("../errors");
const { getSessionIdentity } = require("./session");

// Unlike ClaspSCxSeamless's own appAuth (which wraps the ENTIRE standalone app), this shared
// backend serves many public, unrelated features. This middleware must only be mounted on the
// specific seamless-app routers that need it
// (/api/app/*, /api/files/*, /api/bootstrap, /api/workbooks/*) — never globally — so the rest
// of sc-official-website stays reachable with no login prompt.

function normalizeBearerToken(value) {
  const text = String(value || "").trim();
  const match = text.match(/^Bearer\s+(.+)$/i);

  return match ? match[1].trim() : "";
}

function parseBasicCredentials(value) {
  const text = String(value || "").trim();
  const match = text.match(/^Basic\s+(.+)$/i);

  if (!match) {
    return null;
  }

  let decoded;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch (error) {
    return null;
  }

  const separatorIndex = decoded.indexOf(":");

  if (separatorIndex === -1) {
    return null;
  }

  return {
    username: decoded.slice(0, separatorIndex),
    password: decoded.slice(separatorIndex + 1),
  };
}

function timingSafeEqualStrings(a, b) {
  const bufferA = Buffer.from(String(a));
  const bufferB = Buffer.from(String(b));

  if (bufferA.length !== bufferB.length) {
    return false;
  }

  return crypto.timingSafeEqual(bufferA, bufferB);
}

function matchesAnyUsername(candidate, usernames) {
  return usernames.some((username) => timingSafeEqualStrings(candidate, username));
}

function authenticate(req, res, next, allowShopeeDocuments) {
  const { users: appBasicUsers, password: appBasicPassword } = requireAppBasicCredentials();

  const sessionIdentity = getSessionIdentity(req);
  if (sessionIdentity) {
    if (sessionIdentity.role === SHOPEE_DOCUMENTS_ROLE && !allowShopeeDocuments) {
      next(forbidden("บัญชีนี้เข้าถึงได้เฉพาะสถานะเอกสาร Shopee และศูนย์เคลม"));
      return;
    }
    req.appRole = sessionIdentity.role;
    req.appAuthSource = "session";
    req.appActor = sessionIdentity.actor;
    next();
    return;
  }

  const internalApiToken = readInternalApiToken();
  const bearerToken = normalizeBearerToken(req.headers.authorization);

  if (internalApiToken && bearerToken && timingSafeEqualStrings(bearerToken, internalApiToken)) {
    // Internal server-to-server callers (print-agent, cron scripts) are trusted, not
    // role-restricted — they don't hit the admin-gated UI routes anyway.
    req.appRole = "admin";
    req.appAuthSource = "internal_token";
    req.appActor = "";
    next();
    return;
  }

  const basicCredentials = parseBasicCredentials(req.headers.authorization);
  if (basicCredentials && basicCredentials.username === readShopeeDocumentsAccount()?.username) {
    next(unauthorized("Authentication required."));
    return;
  }
  const { user: appAdminUser, password: appAdminPassword } = readAppAdminBasicCredentials();

  if (
    basicCredentials &&
    appAdminUser &&
    appAdminPassword &&
    timingSafeEqualStrings(basicCredentials.username, appAdminUser) &&
    timingSafeEqualStrings(basicCredentials.password, appAdminPassword)
  ) {
    req.appRole = "admin";
    req.appAuthSource = "admin_basic";
    req.appActor = basicCredentials.username;
    next();
    return;
  }

  if (
    basicCredentials &&
    matchesAnyUsername(basicCredentials.username, appBasicUsers) &&
    timingSafeEqualStrings(basicCredentials.password, appBasicPassword)
  ) {
    req.appRole = "user";
    req.appAuthSource = "basic_user";
    req.appActor = basicCredentials.username;
    next();
    return;
  }

  res.set("WWW-Authenticate", 'Basic realm="ClaspSCxSeamless"');
  next(unauthorized("Authentication required."));
}

function appAuth(req, res, next) {
  return authenticate(req, res, next, false);
}

function shopeeDocumentsAuth(req, res, next) {
  // The scoped Shopee account also works on the dedicated Claims Center router.
  return authenticate(req, res, next, true);
}

module.exports = { appAuth, shopeeDocumentsAuth };
