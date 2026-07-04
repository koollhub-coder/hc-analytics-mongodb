'use strict';

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { parse: parseCsv } = require('csv-parse/sync');
const config = require('./config');
const logger = require('./logger');

const REEL_HEADERS = ['url', 'link', 'reel link', 'reel url'];
const REEL_COLUMNS = [
  { key: 'username', header: 'Username' },
  { key: 'followers', header: 'Followers' },
  { key: 'likes', header: 'Likes' },
  { key: 'views', header: 'Views' },
  { key: 'shares', header: 'Shares' },
  { key: 'comments', header: 'Comments' },
  { key: 'url', header: 'Reel Link' },
  // { key: 'status', header: 'Status' },
];

function ensureExportsDir() {
  if (!fs.existsSync(config.paths.exports)) fs.mkdirSync(config.paths.exports, { recursive: true });
}

function readWorkbookRows(filePath, originalName) {
  const ext = path.extname(originalName || filePath).toLowerCase();
  if (ext === '.txt') {
    const text = fs.readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return {
      kind: 'txt',
      headers: ['URL'],
      rows: lines.map((line) => ({ URL: line })),
    };
  }

  if (ext === '.csv') {
    const text = fs.readFileSync(filePath, 'utf8');
    const records = parseCsv(text, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true });
    const headers = Object.keys(records[0] || {});
    return { kind: 'sheet', headers, rows: records };
  }

  if (ext === '.xlsx' || ext === '.xls') {
    const wb = XLSX.readFile(filePath, { raw: false });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    if (!sheet) return { kind: 'sheet', headers: [], rows: [] };
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false, blankrows: false });
    const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, blankrows: false });
    const headers = (aoa[0] || []).map((h) => String(h == null ? '' : h).trim()).filter(Boolean);
    return { kind: 'sheet', headers, rows };
  }

  throw new Error(`Unsupported file type: ${ext}. Allowed: .xlsx, .xls, .csv, .txt`);
}

function findHeader(headers, accepted) {
  const normalized = headers.map((h) => ({ raw: h, norm: String(h).trim().toLowerCase() }));
  const match = normalized.find((h) => accepted.includes(h.norm));
  return match ? match.raw : null;
}

function parseReelFileToRecords(filePath, originalName) {
  const data = readWorkbookRows(filePath, originalName);
  const headers = data.headers || [];

  if (data.kind === 'txt') {
    return {
      headers: ['URL'],
      records: data.rows.map((row) => ({ url: String(row.URL || '').trim(), original: { URL: String(row.URL || '').trim() } })),
    };
  }

  const urlHeader = findHeader(headers, REEL_HEADERS);
  if (!urlHeader) {
    throw new Error('No URL column found. For reel analysis use one of: URL, Link, Reel Link, Reel URL');
  }

  const records = data.rows.map((row) => {
    const original = {};
    for (const header of headers) original[header] = row[header] != null ? row[header] : '';
    return {
      url: String(row[urlHeader] || '').trim(),
      original,
    };
  });

  logger.info(`Parsed ${records.length} reel row(s) from ${originalName || filePath} using column "${urlHeader}"`);
  return { headers, records };
}

function rowsToAoa(rows, columns) {
  const originalHeaders = [];
  for (const row of rows) {
    if (row.original && typeof row.original === 'object') {
      for (const key of Object.keys(row.original)) {
        if (!originalHeaders.includes(key)) originalHeaders.push(key);
      }
    }
  }

  const header = [...originalHeaders, ...columns.map((c) => c.header)];
  const body = rows.map((row) => {
    const original = originalHeaders.map((key) => (row.original && row.original[key] != null ? row.original[key] : ''));
    const ours = columns.map((col) => (row[col.key] == null ? '' : row[col.key]));
    return [...original, ...ours];
  });
  return { aoa: [header, ...body], originalHeaders };
}

function exportReelXlsx(rows, baseName) {
  ensureExportsDir();
  const { aoa, originalHeaders } = rowsToAoa(rows, REEL_COLUMNS);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = aoa[0].map((h) =>
    h === 'Reel Link' ? { wch: 42 } : originalHeaders.includes(h) ? { wch: 18 } : { wch: 14 }
  );
  XLSX.utils.book_append_sheet(wb, ws, 'Reels');
  const file = path.join(config.paths.exports, `${baseName}.xlsx`);
  XLSX.writeFile(wb, file);
  return file;
}

function exportReelCsv(rows, baseName) {
  ensureExportsDir();
  const { aoa } = rowsToAoa(rows, REEL_COLUMNS);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const csv = XLSX.utils.sheet_to_csv(ws);
  const file = path.join(config.paths.exports, `${baseName}.csv`);
  fs.writeFileSync(file, csv, 'utf8');
  return file;
}

module.exports = {
  REEL_HEADERS,
  REEL_COLUMNS,
  parseReelFileToRecords,
  exportReelXlsx,
  exportReelCsv,
};
