#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const {updateSettings} = require('./profile-sync');
const {verifyChangedSettings} = require('./settings-check');

const READY_FILE = 'setting-form-ready.json';
const RESULT_FILE = 'setting-form-result.json';
const FORM_FIELDS = ['apiweb', 'excel', 'keyproxy', 'folder_video', 'sheet_webhook', 'sheet_secret'];
const NON_SECRET_FIELDS = ['excel', 'folder_video', 'sheet_webhook'];
const SECRET_FIELDS = ['apiweb', 'keyproxy', 'sheet_secret'];
const TEMPLATE_FILE = path.join(__dirname, '..', 'assets', 'setting-form.html');
const SHEET_WEBHOOK_PATTERN = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9._-]+\/|macros\/)s\/[A-Za-z0-9_-]+\/exec$/;
const DEFAULT_TIMEOUT_MS = 600000;

function trimValue(value) {
  return String(value == null ? '' : value).trim();
}

function validateSettingValue(field, value) {
  const text = trimValue(value);
  if (!text) return '';
  if (field === 'apiweb' && (text.length < 8 || text.length > 512)) return 'Token OnePublish phải dài 8–512 ký tự.';
  if (field === 'keyproxy' && (text.length < 8 || text.length > 512 || /[\x00-\x1F\x7F]/.test(text))) return 'Khóa CloudSale phải dài 8–512 ký tự in được.';
  if (field === 'sheet_secret' && text.toLowerCase() !== 'auto' && (text.length < 8 || text.length > 512 || /[\x00-\x1F\x7F]/.test(text))) return 'Secret Apps Script phải dài 8–512 ký tự in được hoặc chọn tạo tự động.';
  if (field === 'sheet_webhook' && !SHEET_WEBHOOK_PATTERN.test(text)) return 'URL Apps Script phải là Web App kết thúc bằng /exec (https://script.google.com/macros/s/.../exec).';
  if (field === 'excel' && !/^https:\/\/docs\.google\.com\/spreadsheets\/d\//.test(text)) return 'Link Google Sheets phải bắt đầu bằng https://docs.google.com/spreadsheets/d/.';
  if (field === 'folder_video' && (text.length > 1024 || /[\x00-\x1F\x7F]/.test(text))) return 'Thư mục video tối đa 1024 ký tự in được.';
  return '';
}

function friendlySettingError(error) {
  const raw = String(error && error.message || error || '');
  if (/API web token|apiweb/i.test(raw)) return {field: 'apiweb', message: 'Token OnePublish phải dài 8–512 ký tự.'};
  if (/keyproxy/i.test(raw)) return {field: 'keyproxy', message: 'Khóa CloudSale phải dài 8–512 ký tự in được.'};
  if (/sheet_secret|Apps Script secret/i.test(raw)) return {field: 'sheet_secret', message: 'Secret Apps Script phải dài 8–512 ký tự in được hoặc chọn tạo tự động.'};
  if (/sheet_webhook|Apps Script Web App/i.test(raw)) return {field: 'sheet_webhook', message: 'URL Apps Script phải là Web App kết thúc bằng /exec.'};
  if (/Excel|spreadsheets/i.test(raw)) return {field: 'excel', message: 'Link Google Sheets phải bắt đầu bằng https://docs.google.com/spreadsheets/d/.'};
  if (/folder_video/i.test(raw)) return {field: 'folder_video', message: 'Thư mục video tối đa 1024 ký tự in được.'};
  if (/profile_key_invalid|HTTP 401|HTTP 403/i.test(raw)) return {field: null, message: 'Không có quyền lưu cấu hình cho profile này; kiểm tra lại kết nối profile.'};
  if (/profile_not_found|HTTP 404/i.test(raw)) return {field: null, message: 'Chưa tìm thấy profile; hãy đặt tên profile trước bằng /set-username.'};
  if (/invalid_settings|HTTP 400/i.test(raw)) return {field: null, message: 'fbtool.site không chấp nhận giá trị cấu hình; kiểm tra lại các trường đã nhập.'};
  if (/settings_unavailable|HTTP 5\d\d/i.test(raw)) return {field: null, message: 'fbtool.site tạm thời chưa sẵn sàng; thử lại sau.'};
  if (/fetch failed|aborted|timeout|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(raw)) return {field: null, message: 'Không kết nối được fbtool.site; kiểm tra mạng rồi thử lại.'};
  return {field: null, message: 'Chưa lưu được cấu hình lên fbtool.site; thử lại sau.'};
}

function initialFormState(settings) {
  const source = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const initial = {excel: '', folder_video: '', sheet_webhook: '', hasApiweb: false, hasKeyproxy: false, hasSheetSecret: false};
  for (const field of NON_SECRET_FIELDS) {
    if (typeof source[field] === 'string') initial[field] = source[field];
  }
  initial.hasApiweb = typeof source.apiweb === 'string' && source.apiweb.trim().length > 0;
  initial.hasKeyproxy = typeof source.keyproxy === 'string' && source.keyproxy.trim().length > 0;
  initial.hasSheetSecret = typeof source.sheet_secret === 'string' && source.sheet_secret.trim().length > 0;
  return initial;
}

function renderSettingFormHtml(template, bootstrap) {
  const marker = '__FORM_BOOTSTRAP_JSON__';
  if (!String(template).includes(marker)) throw new Error('Setting form template is missing the bootstrap placeholder.');
  const json = JSON.stringify(bootstrap).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return String(template).split(marker).join(json);
}

function resultBase(ok, outcome, message, extra = {}) {
  return {
    schema: 'fb_tool_setting_form_result',
    version: 1,
    ok: Boolean(ok),
    outcome,
    message: String(message || ''),
    field: extra.field || null,
    changedFields: extra.changedFields || [],
    secretAction: extra.secretAction || null,
    generatedSheetSecret: extra.generatedSheetSecret || null,
    scriptFile: extra.scriptFile || null,
    verification: extra.verification || null,
    completedAt: new Date().toISOString(),
  };
}

function failureResult(message, field = null, detail = '') {
  return {...resultBase(false, 'failed', message, {field}), detail: detail ? String(detail).slice(0, 300) : ''};
}

function normalizeSaveFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {error: failureResult('Dữ liệu gửi lên không hợp lệ.')};
  const changes = {};
  for (const [field, raw] of Object.entries(input)) {
    if (!FORM_FIELDS.includes(field)) return {error: failureResult('Trường cấu hình không hợp lệ.')};
    if (typeof raw !== 'string') return {error: failureResult('Giá trị cấu hình không hợp lệ.', field)};
    const text = trimValue(raw);
    if (field === 'sheet_secret' && text.toLowerCase() === 'auto') {
      changes[field] = 'auto';
      continue;
    }
    if (text) {
      const error = validateSettingValue(field, text);
      if (error) return {error: failureResult(error, field)};
    }
    changes[field] = text;
  }
  if (!Object.keys(changes).length) return {error: failureResult('Không có thay đổi nào để lưu.')};
  return {changes};
}

function savedResult(conversation, changes, saved) {
  let secretAction = null;
  if (Object.prototype.hasOwnProperty.call(changes, 'sheet_secret')) {
    if (String(changes.sheet_secret).toLowerCase() === 'auto') secretAction = 'auto';
    else if (!changes.sheet_secret) secretAction = 'cleared';
    else secretAction = 'manual';
  }
  const generated = saved && saved.generated && typeof saved.generated.sheet_secret === 'string' ? saved.generated.sheet_secret : null;
  return resultBase(true, 'saved', 'Đã lưu cấu hình lên fbtool.site.', {
    changedFields: Object.keys(changes),
    secretAction,
    generatedSheetSecret: generated,
    scriptFile: saved && saved.scriptFile ? path.resolve(saved.scriptFile) : (secretAction === 'manual' || secretAction === 'auto' ? path.join(path.resolve(conversation), 'apps-script-webhook.gs') : null),
  });
}

function completionSummary(result, resultFile = null) {
  const safe = result && typeof result === 'object' ? result : {};
  const verification = safe.verification && typeof safe.verification === 'object'
    ? {
        ok: Boolean(safe.verification.ok),
        needsFix: Boolean(safe.verification.needsFix),
        results: Array.isArray(safe.verification.results)
          ? safe.verification.results.map(item => ({field: String(item.field || ''), status: String(item.status || 'skipped'), message: String(item.message || '')}))
          : [],
      }
    : null;
  return {
    ok: Boolean(safe.ok),
    outcome: typeof safe.outcome === 'string' ? safe.outcome : 'failed',
    message: String(safe.message || ''),
    field: safe.field || null,
    changedFields: Array.isArray(safe.changedFields) ? safe.changedFields.slice() : [],
    secretAction: safe.secretAction || null,
    scriptFile: safe.scriptFile || null,
    hasGeneratedSecret: Boolean(safe.generatedSheetSecret),
    verification,
    resultFile: resultFile || null,
  };
}

function readRequestBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > limit) {
        reject(new Error('request_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(text);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  });
  res.end(html);
}

async function startSettingForm({
  conversation,
  updateSettingsImpl = updateSettings,
  verifySettingsImpl = verifyChangedSettings,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  successDisplayMs = 3000,
  failureDisplayMs = 5000,
  cancelDisplayMs = 2000,
  host = '127.0.0.1',
  port = 0,
} = {}) {
  if (!conversation) throw new Error('Conversation directory is required.');
  const conversationDir = path.resolve(conversation);
  const loaded = await updateSettingsImpl(conversationDir, '{}');
  const initial = initialFormState(loaded && loaded.settings);
  const template = fs.readFileSync(TEMPLATE_FILE, 'utf8');
  const token = crypto.randomBytes(24).toString('hex');
  const html = renderSettingFormHtml(template, {token, initial});

  let locked = false;
  let activeSubmit = false;
  let resolveResult = null;
  let timeoutTimer = null;
  const resultPromise = new Promise(resolve => { resolveResult = resolve; });

  const finish = (result, displayMs) => {
    if (locked) return false;
    locked = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    const delay = Math.max(0, Number(displayMs) || 0);
    setTimeout(() => {
      try { server.close(); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* best effort */ }
      resolveResult(result);
    }, delay);
    return true;
  };

  const tokenMatches = url => {
    const got = url.searchParams.get('token') || '';
    const a = Buffer.from(got);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`);
      if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (!tokenMatches(url)) { sendJson(res, 403, {ok: false, message: 'Phiên nhập không hợp lệ hoặc đã kết thúc.'}); return; }
      if (req.method === 'GET' && url.pathname === '/form') {
        if (locked) { sendHtml(res, 410, '<!doctype html><html lang="vi"><meta charset="utf-8"><body>Phiên nhập đã kết thúc.</body></html>'); return; }
        sendHtml(res, 200, html);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/cancel') {
        if (locked) { sendJson(res, 409, {ok: false, message: 'Phiên nhập đã kết thúc.'}); return; }
        const result = resultBase(false, 'cancelled', 'Đã huỷ nhập cấu hình; không có thay đổi nào được lưu.');
        sendJson(res, 200, {ok: false, outcome: 'cancelled', message: result.message, changedFields: [], field: null, closeAfterMs: cancelDisplayMs});
        finish(result, cancelDisplayMs);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/save') {
        if (locked || activeSubmit) { sendJson(res, 409, {ok: false, message: 'Phiên nhập đã kết thúc.'}); return; }
        activeSubmit = true;
        let result;
        let displayMs = failureDisplayMs;
        try {
          const rawBody = await readRequestBody(req);
          let payload = null;
          try { payload = JSON.parse(rawBody || '{}'); } catch { payload = null; }
          const normalized = payload && typeof payload === 'object' && !Array.isArray(payload) ? normalizeSaveFields(payload.fields) : {error: failureResult('Dữ liệu gửi lên không hợp lệ.')};
          if (normalized.error) {
            result = normalized.error;
          } else {
            try {
              const saved = await updateSettingsImpl(conversationDir, JSON.stringify(normalized.changes));
              result = savedResult(conversationDir, normalized.changes, saved);
              try {
                result.verification = await verifySettingsImpl({conversation: conversationDir, changedFields: result.changedFields});
              } catch {
                result.verification = {ok: false, needsFix: true, checkedAt: new Date().toISOString(), results: result.changedFields.map(field => ({field, status: 'failed', message: 'Không kiểm tra được cấu hình sau khi lưu.'}))};
              }
              displayMs = result.verification && result.verification.needsFix ? failureDisplayMs : successDisplayMs;
            } catch (error) {
              const friendly = friendlySettingError(error);
              result = failureResult(friendly.message, friendly.field, String(error && error.message || error));
            }
          }
        } catch (error) {
          result = failureResult('Không nhận được dữ liệu từ form; thử lại.', null, String(error && error.message || error));
        }
        const clientPayload = {
          ok: result.ok,
          outcome: result.outcome,
          message: result.message,
          field: result.field || null,
          changedFields: result.changedFields || [],
          autoSecretCreated: result.outcome === 'saved' && result.secretAction === 'auto' && !!result.generatedSheetSecret,
          verification: result.verification ? {
            ok: Boolean(result.verification.ok),
            needsFix: Boolean(result.verification.needsFix),
            results: (result.verification.results || []).map(item => ({field: String(item.field || ''), status: String(item.status || 'skipped'), message: String(item.message || '')})),
          } : null,
          closeAfterMs: displayMs,
        };
        if (locked) { sendJson(res, 409, {ok: false, message: 'Phiên nhập đã kết thúc.'}); return; }
        sendJson(res, 200, clientPayload);
        finish(result, displayMs);
        return;
      }
      sendJson(res, 404, {ok: false, message: 'Không tìm thấy.'});
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, {ok: false, message: 'Lỗi xử lý form.'});
      else try { res.end(); } catch { /* best effort */ }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  const url = `http://${host}:${actualPort}/form?token=${token}`;
  timeoutTimer = setTimeout(() => {
    finish(resultBase(false, 'expired', 'Phiên nhập cấu hình đã hết hạn; chưa lưu thay đổi nào.'), 0);
  }, Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
  return {url, port: actualPort, token, wait: resultPromise, conversationDir};
}

function writePrivateJson(file, data) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  return file;
}

function parseCliArgs(argv) {
  const options = {conversation: null, timeoutMs: DEFAULT_TIMEOUT_MS};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--timeout-ms') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value < 1000) throw new Error('--timeout-ms must be a number >= 1000');
      options.timeoutMs = value;
    } else if (!options.conversation && !arg.startsWith('--')) options.conversation = arg;
    else throw new Error('Unknown argument: ' + arg);
  }
  if (!options.conversation) throw new Error('Usage: node scripts/setting-form.js CONVERSATION [--timeout-ms MS]');
  return options;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const conversationDir = path.resolve(options.conversation);
  const readyFile = path.join(conversationDir, READY_FILE);
  const resultFile = path.join(conversationDir, RESULT_FILE);
  try {
    fs.rmSync(readyFile, {force: true});
    fs.rmSync(resultFile, {force: true});
    const session = await startSettingForm({conversation: conversationDir, timeoutMs: options.timeoutMs});
    writePrivateJson(readyFile, {schema: 'fb_tool_setting_form_ready', version: 1, url: session.url, startedAt: new Date().toISOString()});
    process.stdout.write('READY\n');
    const result = await session.wait;
    writePrivateJson(resultFile, result);
    fs.rmSync(readyFile, {force: true});
    process.stdout.write(JSON.stringify(completionSummary(result, resultFile)) + '\n');
    return result;
  } catch (error) {
    const friendly = friendlySettingError(error);
    const failed = failureResult(friendly.message, friendly.field, String(error && error.message || error));
    try { writePrivateJson(resultFile, failed); } catch { /* best effort */ }
    try { fs.rmSync(readyFile, {force: true}); } catch { /* best effort */ }
    process.stdout.write(JSON.stringify(completionSummary(failed, resultFile)) + '\n');
    process.exitCode = 1;
    return failed;
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write('Lỗi: ' + String(error && error.message || error) + '\n');
    process.exitCode = 1;
  });
}

module.exports = {
  READY_FILE,
  RESULT_FILE,
  FORM_FIELDS,
  validateSettingValue,
  friendlySettingError,
  initialFormState,
  renderSettingFormHtml,
  normalizeSaveFields,
  savedResult,
  completionSummary,
  startSettingForm,
  main,
};
