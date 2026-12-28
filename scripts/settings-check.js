#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const {updateSettings} = require('./profile-sync');
const {pingSheetWebhook} = require('./sheet-webhook');
const {parseCsv} = require('./auto-link-publish');

const STORYIFY = 'https://storyify.thenineagency.com/api';
const CLOUDSALE_ORDERS = 'https://cloudsale.vn/api/client/proxy/orders?page=1&pageSize=1';
const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;
const VIDEO_EXT = /\.(?:mp4|mov|mkv|webm|m4v|avi)$/i;
const ALL_FIELDS = ['apiweb', 'excel', 'keyproxy', 'folder_video', 'sheet_webhook', 'sheet_secret'];
const VIA_COLUMNS = ['STT', 'Status', 'Id Story', 'Id page', 'Name page', 'Link page', 'Via'];
const STORY_COLUMNS = ['STT', 'Title Facebook', 'Full story', 'Prompt image', 'Link Mới', 'FULL TITLE'];

const result = (field, status, message) => ({field, status, message: String(message || '')});

async function checkApiweb(settings, fetchImpl, timeoutMs) {
  const value = String(settings.apiweb || settings.api || '').trim();
  if (!value) return result('apiweb', 'skipped', 'Chưa đặt apiweb.');
  try {
    const response = await fetchImpl(STORYIFY + '/me', {headers: {Authorization: 'Bearer ' + value, Accept: 'application/json'}, signal: AbortSignal.timeout(timeoutMs)});
    if (response.status === 200) return result('apiweb', 'ok', 'Token OnePublish hoạt động.');
    if (response.status === 401 || response.status === 403) return result('apiweb', 'failed', 'Token OnePublish không hợp lệ hoặc đã hết hạn.');
    return result('apiweb', 'failed', 'Story API trả về lỗi khi kiểm tra token.');
  } catch {
    return result('apiweb', 'failed', 'Không kết nối được Story API để kiểm tra apiweb.');
  }
}

async function checkKeyproxy(settings, fetchImpl, timeoutMs) {
  const value = String(settings.keyproxy || '').trim();
  if (!value) return result('keyproxy', 'skipped', 'Chưa đặt keyproxy.');
  try {
    const response = await fetchImpl(CLOUDSALE_ORDERS, {headers: {'X-Api-Key': value, Accept: 'application/json'}, signal: AbortSignal.timeout(timeoutMs)});
    if (response.status === 200) return result('keyproxy', 'ok', 'Khóa CloudSale hoạt động.');
    if (response.status === 401 || response.status === 403) return result('keyproxy', 'failed', 'Khóa CloudSale không hợp lệ hoặc không đủ quyền.');
    return result('keyproxy', 'failed', 'CloudSale trả về lỗi khi kiểm tra khóa.');
  } catch {
    return result('keyproxy', 'failed', 'Không kết nối được CloudSale để kiểm tra keyproxy.');
  }
}

function checkFolder(settings) {
  const folder = String(settings.folder_video || '').trim();
  if (!folder) return result('folder_video', 'skipped', 'Chưa đặt folder_video.');
  try {
    const stat = fs.statSync(folder);
    if (!stat.isDirectory()) return result('folder_video', 'failed', 'Đường dẫn folder_video không phải thư mục.');
    const names = fs.readdirSync(folder);
    const videos = names.filter(name => VIDEO_EXT.test(name)).length;
    if (!videos) return result('folder_video', 'warn', 'Thư mục đọc được nhưng chưa có file video.');
    return result('folder_video', 'ok', 'Thư mục video hoạt động · ' + videos + ' video.');
  } catch (error) {
    if (error && error.code === 'ENOENT') return result('folder_video', 'failed', 'Thư mục video không tồn tại.');
    return result('folder_video', 'failed', 'Không đọc được thư mục video.');
  }
}

async function checkSheetTab(fetchImpl, sheetId, tab, timeoutMs) {
  const url = 'https://docs.google.com/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&sheet=' + encodeURIComponent(tab) + '&tq=' + encodeURIComponent('select * limit 1') + '&cb=' + Date.now();
  const response = await fetchImpl(url, {cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)});
  const text = await response.text();
  if (!response.ok || /^\s*</.test(text)) throw new Error('tab_unreadable');
  const rows = parseCsv(text);
  return (rows[0] || []).map(value => String(value || '').trim());
}

async function checkExcel(settings, fetchImpl, timeoutMs) {
  const value = String(settings.excel || '').trim();
  if (!value) return result('excel', 'skipped', 'Chưa đặt excel.');
  const match = GOOGLE_SHEET.exec(value);
  if (!match) return result('excel', 'failed', 'Link Google Sheets không hợp lệ.');
  const sheetId = match[1];
  try {
    const [viaHeader, storyHeader] = await Promise.all([
      checkSheetTab(fetchImpl, sheetId, 'Via', timeoutMs),
      checkSheetTab(fetchImpl, sheetId, 'Story', timeoutMs),
    ]);
    const missingVia = VIA_COLUMNS.filter(name => !viaHeader.includes(name));
    const missingStory = STORY_COLUMNS.filter(name => !storyHeader.includes(name));
    if (missingVia.length || missingStory.length) {
      const parts = [];
      if (missingVia.length) parts.push('Via thiếu: ' + missingVia.join(', '));
      if (missingStory.length) parts.push('Story thiếu: ' + missingStory.join(', '));
      return result('excel', 'failed', 'Google Sheets thiếu cột bắt buộc (' + parts.join('; ') + ').');
    }
    return result('excel', 'ok', 'Google Sheets hoạt động · đủ tab Story/Via và cột bắt buộc.');
  } catch {
    return result('excel', 'failed', 'Không đọc được Google Sheets hoặc tab Story/Via (kiểm tra quyền truy cập/link).');
  }
}

async function checkWebhookPair(settings, fields, options) {
  const webhook = String(settings.sheet_webhook || '').trim();
  const secret = String(settings.sheet_secret || '').trim();
  const make = (status, message) => Object.fromEntries(fields.map(field => [field, result(field, status, message)]));
  if (!webhook && !secret) return make('skipped', 'Chưa cấu hình webhook/secret.');
  if (webhook && !secret) return make('failed', 'Thiếu sheet_secret nên webhook chưa hoạt động.');
  if (!webhook && secret) return make('warn', 'Chưa có sheet_webhook để kiểm tra sheet_secret.');
  try {
    const ping = options.pingImpl
      ? await options.pingImpl(settings, {fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs})
      : await pingSheetWebhook(settings, {fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs});
    const detail = ping && ping.sheet ? ' · tab ' + ping.sheet + (Number.isFinite(ping.rows) ? ' · ' + ping.rows + ' dòng' : '') : '';
    return make('ok', 'Webhook Apps Script hoạt động' + detail + '.');
  } catch (error) {
    const raw = String(error && error.message || error || '');
    let message = 'Webhook Apps Script chưa hoạt động; kiểm tra URL /exec, quyền truy cập và deployment.';
    if (/unauthorized/i.test(raw)) message = 'Secret Apps Script không khớp với deployment.';
    else if (/sheet_not_found|could not open/i.test(raw)) message = 'Webhook không mở được tab sheet (kiểm tra deployment và Sheet).';
    else if (/non-JSON|invalid JSON/i.test(raw)) message = 'Webhook trả về không phải JSON (kiểm tra quyền truy cập Anyone và URL /exec).';
    else if (/fetch failed|timeout|aborted|HTTP 5/i.test(raw)) message = 'Không gọi được webhook Apps Script (kiểm tra mạng/URL deployment).';
    return make('failed', message);
  }
}

function normalizeFields(changedFields) {
  const input = Array.isArray(changedFields)
    ? changedFields
    : String(changedFields == null ? '' : changedFields).split(',');
  const fields = [];
  for (const item of input) {
    const field = String(item == null ? '' : item).trim();
    if (field && !fields.includes(field)) fields.push(field);
  }
  return fields;
}

async function verifySettings(settings, changedFields, options = {}) {
  const source = settings && typeof settings === 'object' ? settings : {};
  const fields = normalizeFields(changedFields);
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 20000);
  const checkedAt = new Date().toISOString();
  if (!fields.length) return {ok: true, needsFix: false, results: [], checkedAt};
  const results = new Map();
  const promises = [];
  const webhookFields = fields.filter(field => field === 'sheet_webhook' || field === 'sheet_secret');
  if (webhookFields.length) {
    promises.push((async () => {
      const pair = await checkWebhookPair(source, webhookFields, {fetchImpl, timeoutMs, pingImpl: options.pingImpl});
      for (const field of webhookFields) results.set(field, pair[field]);
    })());
  }
  for (const field of fields) {
    if (webhookFields.includes(field)) continue;
    if (field === 'apiweb') promises.push(checkApiweb(source, fetchImpl, timeoutMs).then(entry => results.set(field, entry)));
    else if (field === 'keyproxy') promises.push(checkKeyproxy(source, fetchImpl, timeoutMs).then(entry => results.set(field, entry)));
    else if (field === 'excel') promises.push(checkExcel(source, fetchImpl, timeoutMs).then(entry => results.set(field, entry)));
    else if (field === 'folder_video') promises.push(Promise.resolve().then(() => results.set(field, checkFolder(source))));
    else results.set(field, result(field, 'skipped', 'Không hỗ trợ kiểm tra trường này.'));
  }
  await Promise.all(promises);
  const ordered = fields.map(field => results.get(field) || result(field, 'skipped', 'Không kiểm tra được.'));
  const needsFix = ordered.some(entry => entry.status === 'failed' || entry.status === 'warn');
  return {ok: !needsFix, needsFix, results: ordered, checkedAt};
}

async function verifyChangedSettings({conversation, changedFields, updateSettingsImpl = updateSettings, ...options} = {}) {
  const fields = normalizeFields(changedFields);
  if (!fields.length) return {ok: true, needsFix: false, results: [], checkedAt: new Date().toISOString()};
  const loaded = await updateSettingsImpl(conversation, '{}', {reveal: true});
  return verifySettings((loaded && loaded.settings) || {}, fields, options);
}

function parseArgs(argv) {
  const args = {conversation: null, fields: null, json: false};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') args.json = true;
    else if (token === '--fields') args.fields = normalizeFields(argv[++i]);
    else if (!args.conversation && !token.startsWith('--')) args.conversation = token;
    else throw new Error('Unknown argument: ' + token);
  }
  if (!args.conversation) throw new Error('Usage: node scripts/settings-check.js CONVERSATION [--fields f1,f2] [--json]');
  if (!args.fields || !args.fields.length) args.fields = ALL_FIELDS.slice();
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const verification = await verifyChangedSettings({conversation: args.conversation, changedFields: args.fields});
  if (args.json) process.stdout.write(JSON.stringify(verification) + '\n');
  else {
    for (const entry of verification.results) {
      const mark = entry.status === 'ok' ? '✅' : entry.status === 'warn' ? '⚠️' : entry.status === 'failed' ? '❌' : '⏭️';
      process.stdout.write(mark + ' ' + entry.field + ': ' + entry.message + '\n');
    }
  }
  process.exitCode = verification.needsFix ? 1 : 0;
  return verification;
}

if (require.main === module) {
  main().catch(error => { process.stderr.write(String(error && error.message || error) + '\n'); process.exitCode = 1; });
}

module.exports = {
  ALL_FIELDS,
  VIA_COLUMNS,
  STORY_COLUMNS,
  checkApiweb,
  checkKeyproxy,
  checkFolder,
  checkExcel,
  checkWebhookPair,
  verifySettings,
  verifyChangedSettings,
  main,
};
