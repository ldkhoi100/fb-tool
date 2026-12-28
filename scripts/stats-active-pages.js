'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const path = require('node:path');
const {updateSettings} = require('./profile-sync');
const {parseCsv, csvToObjects} = require('./auto-link-publish');

const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/i;
const ACTIVE_STATUS_KEY = 'dang lam';

function normalizeStatus(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function pageIdFromRow(row) {
  const link = String(row['Link page'] == null ? '' : row['Link page']).trim();
  const match = link.match(/[?&]id=(\d+)/i) || link.match(/\/profile\/(\d+)/i) || link.match(/\/pages\/[^/]+\/(\d+)/i);
  if (match) return match[1];
  const id = String(row['Id page'] == null ? '' : row['Id page']).trim();
  return /^\d+$/.test(id) ? id : '';
}

function extractActiveStatusPages(rows) {
  const pages = [];
  const skipped = [];
  const seen = new Set();
  let activeRows = 0;
  let duplicateRows = 0;
  for (const [index, row] of (rows || []).entries()) {
    if (normalizeStatus(row?.Status) !== ACTIVE_STATUS_KEY) continue;
    activeRows += 1;
    const pageId = pageIdFromRow(row);
    const name = String(row?.['Name page'] == null ? '' : row['Name page']).trim();
    const link = String(row?.['Link page'] == null ? '' : row['Link page']).trim();
    if (!/^\d+$/.test(pageId)) {
      skipped.push({row: index + 2, stt: String(row?.STT == null ? '' : row.STT).trim(), pageName: name, status: String(row?.Status == null ? '' : row.Status).trim(), reason: 'missing_page_id'});
      continue;
    }
    if (seen.has(pageId)) { duplicateRows += 1; continue; }
    seen.add(pageId);
    const url = /^https?:\/\//i.test(link) ? link : `https://www.facebook.com/profile.php?id=${pageId}`;
    pages.push({pageId, name, url});
  }
  return {pages, skipped, activeRows, duplicateRows};
}

async function fetchViaCsv(sheetId) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=Via&cb=${Date.now()}`;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(60000)});
      const text = await response.text();
      if (!response.ok || /^\s*</.test(text)) throw new Error(`Sheet Via is not readable over HTTPS (HTTP ${response.status})`);
      return text;
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
  throw lastError;
}

async function loadActiveStatusPages(conversation, options = {}) {
  let csv = options.viaCsvText == null ? null : String(options.viaCsvText);
  let sheetId = null;
  let source = 'via-csv';
  if (csv == null) {
    const {settings} = await updateSettings(conversation, '{}');
    const match = GOOGLE_SHEET.exec(settings?.excel || '');
    if (!match) throw new Error('Missing or invalid excel setting; save it with /setting');
    sheetId = match[1];
    csv = await fetchViaCsv(sheetId);
    source = 'gviz';
  }
  const rawRows = parseCsv(csv);
  if (!rawRows.length) throw new Error('Sheet Via is empty');
  const header = rawRows[0].map(name => name.trim());
  const required = ['Status', 'Id page', 'Name page', 'Link page'];
  const missing = required.filter(name => !header.includes(name));
  if (missing.length) throw new Error('Sheet Via is missing required columns: ' + missing.join(', '));
  const extracted = extractActiveStatusPages(csvToObjects(csv));
  return {ok: true, sheet: 'Via', source, ...(sheetId ? {sheetId} : {}), totalRows: Math.max(0, rawRows.length - 1), ...extracted};
}

if (require.main === module) {
  (async () => {
    const argv = process.argv.slice(2);
    const conversation = argv[0];
    let viaCsv = null;
    let json = false;
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--json') json = true;
      else if (argv[i] === '--via-csv' && argv[i + 1]) { viaCsv = argv[++i]; }
      else throw new Error('Unknown argument: ' + argv[i]);
    }
    if (!conversation) {
      throw new Error('Usage: node scripts/stats-active-pages.js CONVERSATION [--via-csv FILE] [--json]');
    }
    const result = await loadActiveStatusPages(conversation, viaCsv ? {viaCsvText: fs.readFileSync(path.resolve(viaCsv), 'utf8')} : {});
    const output = {...result, pageCount: result.pages.length};
    if (json) process.stdout.write(JSON.stringify(output) + '\n');
    else {
      process.stdout.write(`Via active pages (Status = Đang làm): ${output.pageCount}\n`);
      for (const page of output.pages) process.stdout.write(`- ${page.pageId} | ${page.name || '-'} | ${page.url}\n`);
      if (output.skipped.length) process.stdout.write(`Skipped invalid active rows: ${output.skipped.length}\n`);
    }
  })().catch(error => {
    console.error(error.message || String(error));
    process.exitCode = 1;
  });
}

module.exports = {normalizeStatus, extractActiveStatusPages, loadActiveStatusPages};
