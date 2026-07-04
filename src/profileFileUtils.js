'use strict';

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { parse: parseCsv } = require('csv-parse/sync');
const config = require('./config');
const logger = require('./logger');
const { normalizeProfileUrl } = require('./profileScraper');

const PROFILE_HEADERS = ['profile url', 'profile', 'url'];
const PROFILE_COLUMNS = [
  { key: 'profileUrl', header: 'Profile URL' },
  { key: 'username', header: 'Username' },
  { key: 'followers', header: 'Followers' },
  { key: 'totalLikes', header: 'Total Likes' },
  { key: 'totalViews', header: 'Total Views' },
  { key: 'totalComments', header: 'Total Comments' },
  { key: 'engagementRate', header: 'Engagement Rate (%)' },
  { key: 'weightedEngagement', header: 'Weighted Engagement (%)' },
  { key: 'postsAnalyzed', header: 'Posts Analyzed' },
  // { key: 'status', header: 'Status' },
];

function ensureExportsDir() {
  if (!fs.existsSync(config.paths.exports)) fs.mkdirSync(config.paths.exports, { recursive: true });
}

function readRows(filePath, originalName) {
  const ext = path.extname(originalName || filePath).toLowerCase();
  if (ext === '.txt') {
    const text = fs.readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return { kind: 'txt', headers: ['Profile URL'], rows: lines.map((line) => ({ 'Profile URL': line })) };
  }
  if (ext === '.csv') {
    const text = fs.readFileSync(filePath, 'utf8');
    const rows = parseCsv(text, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true });
    return { kind: 'sheet', headers: Object.keys(rows[0] || {}), rows };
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

function parseProfileFileToRecords(filePath, originalName) {
  const data = readRows(filePath, originalName);
  const headers = data.headers || [];
  if (data.kind === 'txt') {
    return {
      headers: ['Profile URL'],
      records: data.rows.map((row) => ({
        url: normalizeProfileUrl(String(row['Profile URL'] || '').trim()) || String(row['Profile URL'] || '').trim(),
        original: { 'Profile URL': String(row['Profile URL'] || '').trim() },
      })),
    };
  }

  const urlHeader = findHeader(headers, PROFILE_HEADERS);
  if (!urlHeader) {
    throw new Error('No profile URL column found. For profile analysis use one of: Profile URL, Profile, URL');
  }

  const records = data.rows.map((row) => {
    const original = {};
    for (const header of headers) original[header] = row[header] != null ? row[header] : '';
    const rawUrl = String(row[urlHeader] || '').trim();
    return { url: normalizeProfileUrl(rawUrl) || rawUrl, original };
  });
  logger.info(`Parsed ${records.length} profile row(s) from ${originalName || filePath} using column "${urlHeader}"`);
  return { headers, records };
}

function rowsToAoa(rows) {
  const originalHeaders = [];
  for (const row of rows) {
    if (row.original && typeof row.original === 'object') {
      for (const key of Object.keys(row.original)) {
        if (!originalHeaders.includes(key)) originalHeaders.push(key);
      }
    }
  }

  const header = [...originalHeaders, ...PROFILE_COLUMNS.map((c) => c.header)];
  const body = rows.map((row) => {
    const original = originalHeaders.map((key) => (row.original && row.original[key] != null ? row.original[key] : ''));
    const ours = PROFILE_COLUMNS.map((col) => (row[col.key] == null ? '' : row[col.key]));
    return [...original, ...ours];
  });
  return { aoa: [header, ...body], originalHeaders };
}

function postsToAoa(rows) {
  const header = ['Profile URL', 'Username', 'Post URL', 'Shortcode', 'Type', 'Pinned Skipped', 'Likes', 'Views', 'Comments', 'Engagement Rate (%)'];
  const body = [];
  for (const row of rows) {
    for (const post of row.posts || []) {
      body.push([
        row.profileUrl || '',
        row.username || '',
        post.url || '',
        post.shortcode || '',
        post.type || '',
        post.wasPinned ? 'yes' : 'no',
        post.likes ?? 0,
        post.views ?? 0,
        post.comments ?? 0,
        post.engagementRate ?? 0,
      ]);
    }
  }
  return [header, ...body];
}

function exportProfileXlsx(rows, baseName) {
  ensureExportsDir();
  const { aoa, originalHeaders } = rowsToAoa(rows);
  const postsAoa = postsToAoa(rows);
  const wb = XLSX.utils.book_new();
  const summary = XLSX.utils.aoa_to_sheet(aoa);
  summary['!cols'] = aoa[0].map((h) =>
    h === 'Profile URL' ? { wch: 36 } : originalHeaders.includes(h) ? { wch: 18 } : { wch: 16 }
  );
  XLSX.utils.book_append_sheet(wb, summary, 'Profiles');
  const posts = XLSX.utils.aoa_to_sheet(postsAoa);
  posts['!cols'] = postsAoa[0].map((h) => (h.includes('URL') ? { wch: 40 } : { wch: 16 }));
  XLSX.utils.book_append_sheet(wb, posts, 'Posts');
  const file = path.join(config.paths.exports, `${baseName}.xlsx`);
  XLSX.writeFile(wb, file);
  return file;
}

function exportProfileCsv(rows, baseName) {
  ensureExportsDir();
  const { aoa } = rowsToAoa(rows);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const csv = XLSX.utils.sheet_to_csv(ws);
  const file = path.join(config.paths.exports, `${baseName}.csv`);
  fs.writeFileSync(file, csv, 'utf8');
  return file;
}

module.exports = {
  PROFILE_HEADERS,
  PROFILE_COLUMNS,
  parseProfileFileToRecords,
  exportProfileXlsx,
  exportProfileCsv,
};
