const { badRequest, forbidden } = require("../errors");
const { SHOPEE_DOCUMENTS_ROLE } = require("../config");
const {
  getShopeeDocumentSyncStatus,
} = require("../services/shopeeDocumentSyncStatusService");
const files = require("../services/shopeeDocumentFileService");

const ALLOWED_DAYS = new Set([14, 31, 90]);

function parseDays(value) {
  if (value === undefined || value === "") return 14;
  const parsed = Number(value);
  if (!ALLOWED_DAYS.has(parsed)) {
    throw badRequest("days must be 14, 31, or 90.");
  }
  return parsed;
}

function requireDocumentAccess(req, res) {
  if (req.appRole !== "admin" && req.appRole !== SHOPEE_DOCUMENTS_ROLE) {
    throw forbidden("This account has no access to Shopee document status.");
  }
  res.set("Cache-Control", "no-store");
}

async function getDocumentSyncStatus(req, res) {
  requireDocumentAccess(req, res);
  res.json(await getShopeeDocumentSyncStatus({ days: parseDays(req.query?.days) }));
}

async function getDocumentJob(req, res) {
  requireDocumentAccess(req, res);
  res.json(await files.getJobDetail(req.params.jobId, { forPreview: req.query?.preview === '1' }));
}

function parseIndex(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{1,3}$/u.test(value)) throw badRequest("เลขลำดับไฟล์หรือชีตไม่ถูกต้อง");
  return Number(value);
}

async function getDocumentFile(req, res) {
  requireDocumentAccess(req, res);
  const { mode = 'download' } = req.query;
  if (!['download', 'members', 'sheet', 'pdf', 'print'].includes(mode)) throw badRequest("ประเภทพรีวิวไม่ถูกต้อง");
  const member = parseIndex(req.query.member);
  const sheet = parseIndex(req.query.sheet) ?? 0;
  const job = await files.getJob(req.params.jobId);
  const original = await files.loadOriginal(job, { printPdf: mode === 'print' });
  if (mode === 'members' || member !== undefined) {
    if (files.fileType(original.filename).kind !== 'zip') throw badRequest("งานนี้ไม่มีไฟล์ ZIP");
    if (mode === 'members') return res.json({ members: files.readZip(original.buffer) });
  }
  const file = member === undefined ? original : files.readZip(original.buffer, member);
  const { kind } = files.fileType(file.filename);
  if (mode === 'sheet') {
    if (kind !== 'sheet') throw badRequest("ไฟล์นี้ไม่ใช่ Excel");
    return res.json(files.previewSheet(file.buffer, sheet, job.reportType));
  }
  if ((mode === 'pdf' || mode === 'print') && kind !== 'pdf') throw badRequest("ไฟล์นี้ไม่ใช่ PDF");
  res.type(file.mimeType);
  res.set('X-Content-Type-Options', 'nosniff');
  const disposition = mode === 'download' ? 'attachment' : 'inline';
  const encoded = encodeURIComponent(file.filename).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16)}`);
  res.set('Content-Disposition', `${disposition}; filename*=UTF-8''${encoded}`);
  return res.send(file.buffer);
}

module.exports = { getDocumentFile, getDocumentJob, getDocumentSyncStatus, parseDays };
