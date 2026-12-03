const { createHash } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const XLSX = require('xlsx');
const { strToU8, unzipSync, zipSync } = require('fflate');

jest.mock('../src/modules/seamless/db/shopeeDocumentSyncStatusRepository', () => ({
  findJob: jest.fn(),
  findStoredOriginal: jest.fn(),
}));
jest.mock('../src/modules/seamless/services/accountingOriginalPrintService', () => ({ getFile: jest.fn() }));

const repository = require('../src/modules/seamless/db/shopeeDocumentSyncStatusRepository');
const { getDocumentFile, getDocumentJob } = require('../src/modules/seamless/controllers/shopeeDocumentSyncStatusController');
const { asyncHandler } = require('../src/modules/seamless/utils/asyncHandler');

const app = express();
app.use((req, res, next) => { req.appRole = req.get('x-test-role'); next(); });
app.get('/jobs/:jobId', asyncHandler(getDocumentJob));
app.get('/jobs/:jobId/file', asyncHandler(getDocumentFile));
app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));

const sample = { jobId: 'job-original', shopCode: 'dr-morepen', dateFrom: '2026-12-02', dateTo: '2026-12-02' };
const admin = (url) => request(app).get(url).set('x-test-role', 'admin');

beforeEach(() => {
  jest.clearAllMocks();
  repository.findStoredOriginal.mockResolvedValue(null);
});

test('a no-file observation is addressable and has no file endpoint', async () => {
  repository.findJob.mockResolvedValue({ ...sample, reportType: 'etax-receipt-invoice', resultStatus: 'no_file' });
  const result = await admin('/jobs/job-original').expect(200);
  expect(result.body).toMatchObject({ shopName: 'DR.Morepen', resultStatus: 'no_file', file: null });
  expect(result.headers['cache-control']).toBe('no-store');
  await admin('/jobs/job-original/file').expect(404);
  await request(app).get('/jobs/job-original').set('x-test-role', 'user').expect(403);
  await request(app).get('/jobs/job-original/file').set('x-test-role', 'user').expect(403);
  expect(repository.findStoredOriginal).not.toHaveBeenCalled();
});

test('a retained ZIP opens the exact PDF and returns the original ZIP as an attachment', async () => {
  const pdf = Buffer.from('%PDF-1.7\nsynthetic document\n%%EOF\n');
  const buffer = Buffer.from(zipSync({ 'report.pdf': pdf }));
  const sourceSha256 = createHash('sha256').update(buffer).digest('hex');
  repository.findJob.mockResolvedValue({ ...sample, reportType: 'etax-receipt-invoice', sourceFilename: 'original.zip', sourceSha256 });
  const previousUrl = process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_URL;
  const previousToken = process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_TOKEN;
  process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_URL = 'https://archive.example.test/shopee';
  process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_TOKEN = 'mock-key';
  const remote = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) =>
    new Response(options.method === 'HEAD' ? null : buffer, { status: 200 }));
  try {
    const preview = await admin('/jobs/job-original?preview=1').expect(200);
    expect(preview.body.file.kind).toBe('zip');
    expect(remote).not.toHaveBeenCalled();
    const detail = await admin('/jobs/job-original').expect(200);
    expect(detail.body.file.kind).toBe('zip');
    expect(remote.mock.calls[0][0].searchParams.get('sha256')).toBe(sourceSha256);
    const [listing] = await Promise.all([
      admin('/jobs/job-original/file?mode=members').expect(200),
      admin('/jobs/job-original/file?mode=pdf&member=0').expect(200).expect('Content-Type', /application\/pdf/u),
    ]);
    expect(listing.body.members).toEqual([{ index: 0, filename: 'report.pdf', kind: 'pdf', canPreview: true }]);
    await admin('/jobs/job-original/file').expect(200).expect('Content-Disposition', /^attachment;/u);
    await request(app).get('/jobs/job-original/file').set('x-test-role', 'user').expect(403);
    expect(remote.mock.calls.map(([, { method }]) => method)).toEqual(['HEAD', 'GET']);

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 181000);
    try {
      remote.mockResolvedValueOnce(new Response('different bytes'));
      await admin('/jobs/job-original/file').expect(503);
      await admin('/jobs/job-original/file').expect(200);
      expect(remote.mock.calls.map(([, { method }]) => method)).toEqual(['HEAD', 'GET', 'GET', 'GET']);
    } finally {
      clock.mockRestore();
    }
  } finally {
    remote.mockRestore();
    if (previousUrl === undefined) delete process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_URL;
    else process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_URL = previousUrl;
    if (previousToken === undefined) delete process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_TOKEN;
    else process.env.SEAMLESS_SHOPEE_ARCHIVE_DR_TOKEN = previousToken;
  }
});

test('spreadsheet preview selects the requested sheet and reports a truncated table', () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['summary']]), 'Summary');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(Array.from({ length: 201 }, (_, i) => [i + 1])), 'Data');
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  const { previewSheet } = require('../src/modules/seamless/services/shopeeDocumentFileService');
  const table = previewSheet(buffer, 1);
  expect(table.sheets).toEqual(['Summary', 'Data']);
  expect(table.rows).toHaveLength(200);
  expect(table.rows.at(0)).toEqual(['1']);
  expect(table.truncated).toBe(true);
  const insights = previewSheet(buffer, 1, 'business-insights');
  expect(insights.rows).toHaveLength(201);
  expect(insights.truncated).toBe(false);
});

test('spreadsheet print metadata carries the original workbook header fill', async () => {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Shopee');
  sheet.addRows([['วันที่', 'ยอดขายทั้งหมด'], ['01-12-2026 00:00', 100]]);
  sheet.getRow(1).eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF808080' } };
  });
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const { previewSheet } = require('../src/modules/seamless/services/shopeeDocumentFileService');
  const result = previewSheet(buffer, 0, 'business-insights');
  expect(result.rowFills).toEqual(['#808080', null]);
  expect(result.rows[1]).toEqual(['01-12-2026 00:00', '100']);
});

test('an incomplete source theme still allows the worksheet values to be previewed', () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['วันที่', 'ยอดขาย'], ['02-12-2026', 100]]), 'Shopee');
  const parts = unzipSync(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  expect(parts['xl/theme/theme1.xml']).toBeDefined();
  parts['xl/theme/theme1.xml'] = strToU8('<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Shopee"/>');
  const buffer = Buffer.from(zipSync(parts));
  const { previewSheet } = require('../src/modules/seamless/services/shopeeDocumentFileService');
  const result = previewSheet(buffer, 0);
  expect(result.rows).toEqual([['วันที่', 'ยอดขาย'], ['02-12-2026', '100']]);
});

test('the private SSH connection distinguishes archive misses, probes, and binary downloads', () => {
  const { decodeArchiveReply } = require('../src/modules/seamless/services/shopeeArchiveSsh');
  expect(decodeArchiveReply(Buffer.from('404\n'), 'GET')).toBeNull();
  expect(decodeArchiveReply(Buffer.from('200\n'), 'HEAD')).toBe(true);
  expect(decodeArchiveReply(Buffer.from([50, 48, 48, 10, 0, 255]), 'GET')).toEqual(Buffer.from([0, 255]));
  expect(() => decodeArchiveReply(Buffer.from('200\n'), 'GET')).toThrow();
  expect(() => decodeArchiveReply(Buffer.from('200\nnoise'), 'HEAD')).toThrow();
});
