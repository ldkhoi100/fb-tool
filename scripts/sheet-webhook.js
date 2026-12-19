'use strict';

const {validSheetWebhookUrl} = require('./profile-sync');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function requireSheetWebhookSettings(settings) {
  const webhook = String(settings?.sheet_webhook == null ? '' : settings.sheet_webhook).trim();
  if (!webhook) throw new Error('Missing sheet_webhook setting; deploy the Apps Script Web App and save it with /setting: sheet_webhook: <URL /exec>');
  if (!validSheetWebhookUrl(webhook)) throw new Error('sheet_webhook must be an https://script.google.com/macros/s/.../exec Apps Script Web App URL');
  const secret = String(settings?.sheet_secret ?? '').trim();
  if (!secret) throw new Error('Missing sheet_secret setting; save the Apps Script SECRET with /setting: sheet_secret: <secret>');
  if (secret.length < 8 || secret.length > 512 || /[\x00-\x1F\x7F]/.test(secret)) throw new Error('sheet_secret must be 8-512 printable characters');
  return {webhook, secret};
}

async function requestSheetWebhookOnce(webhookUrl, payload, timeoutMs = 30000, fetchImpl = fetch) {
  const body = JSON.stringify(payload);
  const headers = {'Content-Type': 'application/json'};
  const requestOptions = method => ({method, headers, body: method === 'POST' ? body : undefined, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)});
  let response = await fetchImpl(webhookUrl, requestOptions('POST'));
  for (let hop = 0; hop < 5; hop += 1) {
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    if (!location) {
      const error = new Error('Apps Script webhook redirect missing Location header');
      error.retryable = false;
      throw error;
    }
    const nextUrl = new URL(location, webhookUrl).toString();
    response = await fetchImpl(nextUrl, requestOptions(response.status === 307 || response.status === 308 ? 'POST' : 'GET'));
  }
  if (!response.ok) {
    const error = new Error('Apps Script webhook HTTP ' + response.status);
    error.status = response.status;
    error.retryable = response.status >= 500;
    throw error;
  }
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch {
    const error = new Error('Apps Script webhook returned non-JSON response; check deployment access is Anyone and URL ends with /exec');
    error.retryable = false;
    throw error;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const error = new Error('Apps Script webhook returned an invalid JSON object');
    error.retryable = false;
    throw error;
  }
  return data;
}

async function callSheetWebhook(webhookUrl, secret, payload, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const retries = options.retries === undefined ? 1 : Math.max(0, Number(options.retries) || 0);
  const attempts = retries + 1;
  const url = new URL(webhookUrl).toString();
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await requestSheetWebhookOnce(url, {...payload, secret}, options.timeoutMs || 30000, fetchImpl);
    } catch (error) {
      lastError = error;
      const retryable = error.retryable !== false && (error.status === undefined || error.status >= 500);
      if (attempt >= attempts || !retryable) break;
      await sleep(700);
    }
  }
  throw lastError;
}

async function pingSheetWebhook(settings, options = {}) {
  const {webhook, secret} = requireSheetWebhookSettings(settings);
  let body;
  try {
    body = await callSheetWebhook(webhook, secret, {action: 'ping', sheet: options.sheet || 'Via'}, options);
  } catch (error) {
    throw new Error('Apps Script webhook ping failed: ' + (error.message || error));
  }
  if (body.ok !== true) {
    const code = String(body.error || '').trim() || 'unknown';
    if (code === 'unauthorized') throw new Error('Apps Script webhook rejected sheet_secret (unauthorized).');
    if (code === 'sheet_not_found') throw new Error('Apps Script webhook could not open the requested sheet tab.');
    throw new Error('Apps Script webhook ping failed: ' + code);
  }
  const rows = Number(body.rows);
  return {ok: true, sheet: typeof body.sheet === 'string' ? body.sheet : (options.sheet || 'Via'), rows: Number.isFinite(rows) ? rows : null};
}

module.exports = {
  requireSheetWebhookSettings,
  requestSheetWebhookOnce,
  callSheetWebhook,
  pingSheetWebhook,
};
