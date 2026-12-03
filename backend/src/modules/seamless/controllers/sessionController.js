const crypto = require("node:crypto");
const bcrypt = require("bcrypt");
const { SHOPEE_DOCUMENTS_ROLE, readAppAdminBasicCredentials, readShopeeDocumentsAccount, requireAppBasicCredentials } = require("../config");
const { ApiError, badRequest, unauthorized } = require("../errors");
const { clearSessionCookie, getSessionRole, setSessionCookie } = require("../middleware/session");

const DOCUMENT_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const DOCUMENT_LOGIN_ATTEMPT_LIMIT = 8;
let documentLoginAttempts = 0;
let documentLoginWindowEnd = 0;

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

async function loginToShopeeDocuments(res, account, password) {
  const now = Date.now();
  if (now >= documentLoginWindowEnd) {
    documentLoginAttempts = 0;
    documentLoginWindowEnd = now + DOCUMENT_LOGIN_WINDOW_MS;
  }
  if (documentLoginAttempts >= DOCUMENT_LOGIN_ATTEMPT_LIMIT) {
    res.set("Retry-After", String(Math.ceil((documentLoginWindowEnd - now) / 1000)));
    throw new ApiError(429, "ลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่", "TOO_MANY_ATTEMPTS");
  }
  documentLoginAttempts += 1;
  if (Buffer.byteLength(password) > 72 || !await bcrypt.compare(password, account.passwordHash)) {
    throw unauthorized("Incorrect username or password.");
  }
  documentLoginAttempts = 0;
  setSessionCookie(res, SHOPEE_DOCUMENTS_ROLE, account.username);
  res.json({ ok: true, role: SHOPEE_DOCUMENTS_ROLE });
}

async function login(req, res) {
  const { users: appBasicUsers, password: appBasicPassword } = requireAppBasicCredentials();
  const { user: appAdminUser, password: appAdminPassword } = readAppAdminBasicCredentials();
  const username = String((req.body && req.body.username) || "").trim();
  const password = String((req.body && req.body.password) || "");

  if (!username || !password) {
    throw badRequest("Username and password are required.");
  }

  const documentsAccount = readShopeeDocumentsAccount();
  if (documentsAccount && timingSafeEqualStrings(username, documentsAccount.username)) {
    return loginToShopeeDocuments(res, documentsAccount, password);
  }

  // Check the admin pair first — if it happens to be configured identically to the regular
  // pair (misconfiguration), admin still wins so nobody is silently under-privileged.
  if (
    appAdminUser &&
    appAdminPassword &&
    timingSafeEqualStrings(username, appAdminUser) &&
    timingSafeEqualStrings(password, appAdminPassword)
  ) {
    setSessionCookie(res, "admin", username);
    res.json({ ok: true, role: "admin" });
    return;
  }

  if (!matchesAnyUsername(username, appBasicUsers) || !timingSafeEqualStrings(password, appBasicPassword)) {
    throw unauthorized("Incorrect username or password.");
  }

  setSessionCookie(res, "user", username);
  res.json({ ok: true, role: "user" });
}

async function logout(req, res) {
  clearSessionCookie(res);
  res.json({ ok: true });
}

async function getSession(req, res) {
  requireAppBasicCredentials();

  const role = getSessionRole(req);

  res.json({
    authenticated: Boolean(role),
    role: role || undefined,
  });
}

module.exports = { getSession, login, logout };
