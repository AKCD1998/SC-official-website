const { createHash } = require("node:crypto");
const { extname } = require("node:path");
const { unzipSync } = require("fflate");
const XLSX = require("xlsx");
const pool = require("../../../../db");
const repository = require("../db/shopeeDocumentSyncStatusRepository");
const accounting = require("./accountingOriginalPrintService");
const { badRequest, notFound, serviceUnavailable } = require("../errors");
const { REPORTS } = require("./shopeeDocumentSyncStatusService");
const { SHOPEE_SHOP_PROFILES } = require("./shopeeShops");
const { fetchOverSsh } = require("./shopeeArchiveSsh");

const MAX_BYTES = 20 * 1024 * 1024;
const CACHE_BYTES = 48 * 1024 * 1024;
const CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 3 * 60 * 1000;
const archiveCache = new Map();
const archiveReads = new Map();
let archiveCacheBytes = 0;
const MAX_ROWS = 200;
const MAX_INSIGHTS_ROWS = 1000;
const MAX_COLUMNS = 35;
const FILE_TYPES = {
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
  '.xlsx': { kind: 'sheet', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.xls': { kind: 'sheet', mime: 'application/vnd.ms-excel' },
  '.zip': { kind: 'zip', mime: 'application/zip' },
};

function fileType(filename) {
  return FILE_TYPES[extname(filename).toLowerCase()] || { kind: 'file', mime: 'application/octet-stream' };
}

async function getJob(jobId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(jobId)) throw badRequest("รหัสงานไม่ถูกต้อง");
  const job = await repository.findJob(pool, jobId);
  if (!job) throw notFound("ไม่พบงานนี้ในระบบนำเข้า Shopee");
  return job;
}

function archiveConfig(shopCode, env = process.env) {
  const shop = { 'sc-drug-store': 'SC', 'dr-morepen': 'DR' }[shopCode];
  if (!shop) return null;
  const origin = env[`SEAMLESS_SHOPEE_ARCHIVE_${shop}_URL`];
  const token = env[`SEAMLESS_SHOPEE_ARCHIVE_${shop}_TOKEN`];
  if (!origin && token && env.SEAMLESS_SHOPEE_ARCHIVE_SSH_TARGET) {
    const target = env.SEAMLESS_SHOPEE_ARCHIVE_SSH_TARGET;
    const identity = env.SEAMLESS_SHOPEE_ARCHIVE_SSH_IDENTITY;
    const knownHosts = env.SEAMLESS_SHOPEE_ARCHIVE_SSH_HOST_KEYS;
    if (!/^[a-z][a-z0-9-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/u.test(target) || !identity || !knownHosts) {
      throw serviceUnavailable("ยังตั้งค่าการเชื่อมต่อคลังต้นฉบับไม่ครบ");
    }
    return { target, identity, knownHosts, token };
  }
  if (!origin && !token) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !token) throw new Error();
    return { url, token };
  } catch {
    throw serviceUnavailable("ยังตั้งค่าการเชื่อมต่อคลังต้นฉบับไม่ครบ");
  }
}

async function fetchArchive(job, config, method) {
  try {
    if (config.target) return await fetchOverSsh(config, job, method, MAX_BYTES);
    const url = new URL(`${config.url.pathname.replace(/\/$/u, '')}/documents`, config.url.origin);
    url.search = new URLSearchParams({ job: job.jobId, shop: job.shopCode, sha256: job.sourceSha256 });
    const response = await fetch(url, {
      method, headers: { Authorization: `Bearer ${config.token}` },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error();
    if (method === 'HEAD') return true;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new Error();
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, bytes);
  } catch {
    throw serviceUnavailable("เปิดไฟล์จากคลังต้นฉบับไม่ได้ในขณะนี้");
  }
}

async function getJobDetail(jobId, { forPreview = false } = {}) {
  const job = await getJob(jobId);
  const detail = {
    ...job,
    shopName: SHOPEE_SHOP_PROFILES[job.shopCode]?.displayName,
    reportLabel: REPORTS.find((report) => report.key === job.reportType)?.label,
    file: null,
  };
  if (!job.sourceFilename) return detail;
  const stored = await repository.findStoredOriginal(pool, job);
  if (stored) return { ...detail, file: { ...fileType(job.sourceFilename), printPdf: stored.has_preview } };
  try {
    const config = archiveConfig(job.shopCode);
    // The viewer confirms archive availability with the file request it makes next.
    if (config && (forPreview || await fetchArchive(job, config, 'HEAD'))) return { ...detail, file: fileType(job.sourceFilename) };
  } catch (error) {
    if (error.statusCode !== 503) throw error;
    return { ...detail, archiveUnavailable: true };
  }
  return detail;
}

function discardArchive(key) {
  archiveCacheBytes -= archiveCache.get(key).buffer.length;
  archiveCache.delete(key);
}

function cacheVerifiedArchive(job, key) {
  const pending = readVerifiedArchive(job).then((buffer) => {
    const now = Date.now();
    for (const [entryKey, entry] of archiveCache) {
      if (entry.expiresAt <= now) discardArchive(entryKey);
    }
    if (buffer.length <= CACHE_BYTES) {
      while (archiveCacheBytes + buffer.length > CACHE_BYTES || archiveCache.size >= CACHE_ENTRIES) {
        discardArchive(archiveCache.keys().next().value);
      }
      archiveCache.set(key, { buffer, expiresAt: now + CACHE_TTL_MS });
      archiveCacheBytes += buffer.length;
    }
    return buffer;
  }).finally(() => archiveReads.delete(key));
  archiveReads.set(key, pending);
  return pending;
}

async function readVerifiedArchive(job) {
  const stored = await repository.findStoredOriginal(pool, job);
  let buffer;
  if (stored) {
    buffer = (await accounting.getFile(stored.batch_id, stored.id, 'original')).buffer;
  } else {
    const config = archiveConfig(job.shopCode);
    if (config) buffer = await fetchArchive(job, config, 'GET');
  }
  if (!buffer) throw notFound("ไม่พบไฟล์ต้นฉบับในคลังที่เชื่อมต่อ");
  if (createHash('sha256').update(buffer).digest('hex') !== job.sourceSha256) {
    throw serviceUnavailable("ไฟล์ในคลังไม่ตรงกับหลักฐานการนำเข้า");
  }
  return buffer;
}

async function loadOriginal(job, { printPdf = false } = {}) {
  if (!job.sourceSha256) throw notFound("งานนี้ไม่มีไฟล์ต้นฉบับ");
  if (printPdf) {
    const stored = await repository.findStoredOriginal(pool, job);
    if (!stored?.has_preview) throw notFound("งานนี้ไม่มีไฟล์ PDF สำหรับพิมพ์");
    return accounting.getFile(stored.batch_id, stored.id, 'preview');
  }
  const key = JSON.stringify([job.shopCode, job.jobId, job.sourceSha256]);
  const cached = archiveCache.get(key);
  let buffer;
  if (cached?.expiresAt > Date.now()) {
    archiveCache.delete(key);
    archiveCache.set(key, cached);
    buffer = cached.buffer;
  } else {
    if (cached) discardArchive(key);
    buffer = await (archiveReads.get(key) || cacheVerifiedArchive(job, key));
  }
  return { buffer, filename: job.sourceFilename, mimeType: fileType(job.sourceFilename).mime };
}

function readZip(buffer, selectedIndex) {
  const files = [];
  let selected;
  let extracted;
  try {
    extracted = unzipSync(buffer, { filter(entry) {
      if (entry.name.endsWith('/')) return false;
      if (files.length >= 100) throw new Error();
      const filename = entry.name.split('/').at(-1);
      if (!filename || filename.length > 255 || /[\\\x00-\x1f]/u.test(filename)) throw new Error();
      const { kind } = fileType(filename);
      const index = files.length;
      const canPreview = entry.originalSize > 0 && entry.originalSize <= MAX_BYTES && ['pdf', 'sheet'].includes(kind);
      files.push({ index, filename, kind, canPreview });
      if (index !== selectedIndex || !canPreview) return false;
      selected = { filename, entryName: entry.name, bytes: entry.originalSize };
      return true;
    } });
  } catch {
    throw badRequest("เปิดพรีวิวไฟล์ ZIP นี้ไม่ได้");
  }
  if (selectedIndex === undefined) return files;
  if (!selected) throw notFound("ไม่พบไฟล์ย่อยที่เปิดได้ใน ZIP");
  const bytes = extracted[selected.entryName];
  if (!bytes?.length || bytes.length !== selected.bytes) throw badRequest("ไฟล์ย่อยใน ZIP ไม่สมบูรณ์");
  return { buffer: Buffer.from(bytes), filename: selected.filename, mimeType: fileType(selected.filename).mime };
}

function getRowFill(cells, values) {
  const populated = cells.filter((cell, index) => values[index] !== '');
  if (populated.length < 2) return null;
  const counts = new Map();
  for (const cell of populated) {
    const style = cell?.s;
    const rgb = style?.fgColor?.rgb;
    if (style?.patternType !== 'solid' || !/^(?:[A-F0-9]{2})?[A-F0-9]{6}$/iu.test(rgb || '')) continue;
    const fill = `#${rgb.slice(-6).toUpperCase()}`;
    const count = (counts.get(fill) || 0) + 1;
    if (count >= Math.ceil(populated.length * .6)) return fill;
    counts.set(fill, count);
  }
  return null;
}

function previewSheet(buffer, index, reportType) {
  try {
    const maxRows = ['business-insights', 'business-insights-products'].includes(reportType) ? MAX_INSIGHTS_ROWS : MAX_ROWS;
    const maxColumns = reportType === 'business-insights-products' ? 80 : MAX_COLUMNS;
    const options = {
      type: 'buffer', sheets: index, sheetRows: maxRows, cellStyles: true, cellFormula: false, cellHTML: false,
    };
    let workbook;
    try {
      workbook = XLSX.read(buffer, options);
    } catch (error) {
      // Some Shopee exports include a theme stub without the required theme elements.
      if (error.message !== 'themeElements not found in theme') throw error;
      workbook = XLSX.read(buffer, { ...options, cellStyles: false });
    }
    const sheets = workbook.SheetNames;
    if (!sheets[index]) throw notFound("ไม่พบชีตที่เลือก");
    const sheet = workbook.Sheets[sheets[index]];
    const limits = { rows: maxRows, columns: maxColumns };
    if (!sheet?.['!ref']) return { sheets, rows: [], rowFills: [], truncated: false, limits };
    const range = XLSX.utils.decode_range(sheet['!ref']);
    const full = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
    const lastRow = Math.min(range.e.r, range.s.r + maxRows - 1);
    const lastCol = Math.min(range.e.c, range.s.c + maxColumns - 1);
    const rowFills = [];
    const rows = Array.from({ length: Math.max(0, lastRow - range.s.r + 1) }, (_, row) => {
      const cells = Array.from({ length: lastCol - range.s.c + 1 }, (_, col) => (
        sheet[XLSX.utils.encode_cell({ r: row + range.s.r, c: col + range.s.c })]
      ));
      const values = cells.map((cell) => cell ? String(cell.w ?? cell.v ?? '').slice(0, 200) : '');
      rowFills.push(getRowFill(cells, values));
      return values;
    });
    return { sheets, rows, rowFills, limits, truncated: full.e.r > lastRow || full.e.c > lastCol };
  } catch (error) {
    if (error.statusCode) throw error;
    throw badRequest("อ่านตัวอย่างไฟล์ Excel นี้ไม่ได้");
  }
}

module.exports = { fileType, getJob, getJobDetail, loadOriginal, previewSheet, readZip };
