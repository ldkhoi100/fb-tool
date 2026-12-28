'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const {createHash, randomBytes} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {validateState} = require('./state-lib');

const {site: SITE} = require('../config/fbtool.json');
const CHAT_LINK_SECONDS = 600;
const CHAT_LINK_SCOPE = 'read-and-publish';
const CHAT_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CHAT_LINK_CODE = /^v2~([a-z0-9]{1,32})~(\d{10})~([A-Za-z0-9_-]{64})$/;

function validateProfile(profile) {
  if (typeof profile !== 'string' || !/^[a-z0-9]{1,32}$/.test(profile)) {
    throw new Error('Profile username must be 1–32 lowercase ASCII letters or digits');
  }
}

async function request(endpoint, parameters, key, options = {}) {
  const url = new URL('/api/' + endpoint + '.php', SITE);
  url.search = new URLSearchParams(parameters);
  const response = await fetch(url, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30000), ...options,
    headers: {...options.headers, 'X-FB-Profile-Key': key},
  });
  let reply;
  try {
    reply = await response.json();
  } catch {
    throw new Error('fbtool.site returned an invalid JSON response (HTTP ' + response.status + ')');
  }
  if (reply?.profile !== parameters.profile) throw new Error('fbtool.site response did not confirm the requested profile');
  return {code: response.status, reply};
}

function bindingPath(directory) {
  return path.join(path.resolve(directory), 'profile-binding.json');
}

function readBinding(directory) {
  const file = bindingPath(directory);
  try {
    const binding = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!/^[0-9a-f]{64}$/.test(binding.key || '')) throw new Error('Invalid conversation profile key');
    if (binding.profile !== null) validateProfile(binding.profile);
    if (binding.pending !== null) validateProfile(binding.pending);
    const link = binding.pendingLink;
    if (typeof link === 'string' && !/^[a-f0-9]{64}$/.test(link)) throw new Error('Invalid legacy profile link');
    if (link !== undefined && typeof link !== 'string') {
      validateProfile(link?.profile);
      const validRequest = /^[a-f0-9]{32}$/.test(link.recipientHash) && Number.isInteger(link.expiresAt);
      const priorInvite = CHAT_UUID.test(link.recipientId) && /^[a-f0-9]{64}$/.test(link.inviteHash);
      if (!validRequest && !priorInvite) throw new Error('Invalid pending profile link');
    }
    return binding;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function saveBinding(directory, binding) {
  const file = bindingPath(directory);
  const temp = file + '.' + randomBytes(8).toString('hex');
  try {
    fs.writeFileSync(temp, JSON.stringify(binding), {flag: 'wx', mode: 0o600});
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, {force: true});
  }
}

function profileStatus(directory) {
  const binding = readBinding(directory);
  return {
    profile: binding?.profile ?? null, pending: binding?.pending ?? null,
    ...(binding?.pendingLink ? {linkPending: true} : {}),
  };
}

function activeBinding(directory) {
  const binding = readBinding(directory);
  if (binding?.pendingLink) throw new Error('Retry the pending /link-profile operation before scanning.');
  if (binding?.pending) throw new Error('Retry the pending username operation before scanning.');
  if (!binding?.profile) throw new Error('Set a username for this conversation before scanning.');
  return binding;
}

function ownerDigest(binding) {
  return createHash('sha256').update(binding.key).digest('hex');
}

async function setUsername(profile, directory) {
  validateProfile(profile);
  fs.mkdirSync(directory, {recursive: true});
  let binding = readBinding(directory);
  if (!binding) {
    const fresh = {key: randomBytes(32).toString('hex'), profile: null, pending: profile};
    try {
      fs.writeFileSync(bindingPath(directory), JSON.stringify(fresh), {flag: 'wx', mode: 0o600});
      binding = fresh;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      binding = readBinding(directory);
    }
  }
  if (binding.pendingLink) throw new Error('Retry the pending /link-profile operation first.');
  if (binding.linked && binding.profile !== profile) throw new Error('Rename the profile in its owner chat.');
  if (binding.pending && binding.pending !== profile) {
    throw new Error('Resolve the pending username ' + binding.pending + ' before selecting a different one.');
  }
  if (binding.profile === profile) return {status: 'profile_already_set', profile};

  const previousProfile = binding.profile;
  saveBinding(directory, {...binding, pending: profile});
  const parameters = previousProfile
    ? {action: 'rename', profile: previousProfile, to: profile}
    : {action: 'create', profile};
  const {code, reply} = await request('profile', parameters, binding.key, {method: 'POST'});
  if (code === 409 && reply.status === 'profile_exists') {
    saveBinding(directory, {...binding, pending: null});
    return {status: 'profile_exists', profile: previousProfile, requested: profile};
  }
  if (code === 403 || code === 404) {
    saveBinding(directory, {...binding, pending: null});
    throw new Error('Profile action was rejected (HTTP ' + code + ')');
  }
  const accepted = previousProfile
    ? code === 200 && reply.status === 'profile_renamed' && reply.username === profile
    : (code === 201 && reply.status === 'profile_created') || (code === 200 && reply.status === 'already_owned');
  if (!accepted) throw new Error('Profile action was not acknowledged (HTTP ' + code + ')');
  saveBinding(directory, {...binding, profile, pending: null});
  return {status: previousProfile ? 'profile_renamed' : 'profile_created', profile, previousProfile};
}

const OPENCODE_RECIPIENT = /^opencode:([a-z0-9_-]{8,128})$/i;
function recipientId(chatUrl) {
  const value = String(chatUrl || '').trim();
  const token = OPENCODE_RECIPIENT.exec(value);
  if (token) return 'opencode:' + token[1];
  let url;
  try { url = new URL(value); } catch { throw new Error('Use the receiving chat link or opencode:SESSION_ID.'); }
  const match = url.pathname.match(/^(?:\/(?:g\/[^/]+(?:\/project)?|projects?\/[^/]+))?\/c\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i);
  if (url.origin !== 'https://chatgpt.com' || url.username || url.password || !match) {
    throw new Error('Use the receiving chat link or opencode:SESSION_ID.');
  }
  return match[1].toLowerCase();
}

function recipientFingerprint(id) {
  const canonical = String(id).startsWith('opencode:') ? String(id) : 'chatgpt.com/c/' + id;
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

function linkRequestCode(binding) {
  const {profile, expiresAt, recipientHash} = binding.pendingLink;
  const data = Buffer.from(ownerDigest(binding) + recipientHash, 'hex').toString('base64url');
  return `v2~${profile}~${expiresAt}~${data}`;
}

function requestChatLink(conversation, profile, recipientUrl) {
  validateProfile(profile);
  const id = recipientId(recipientUrl);
  const recipientHash = recipientFingerprint(id);
  const now = Math.floor(Date.now() / 1000);
  const file = bindingPath(conversation);
  fs.mkdirSync(conversation, {recursive: true});
  const fresh = {key: randomBytes(32).toString('hex'), profile: null, pending: null,
    pendingLink: {profile, recipientHash, expiresAt: now + CHAT_LINK_SECONDS}};
  let binding;
  try {
    fs.writeFileSync(file, JSON.stringify(fresh), {flag: 'wx', mode: 0o600});
    binding = fresh;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    binding = readBinding(conversation);
  }
  if (binding.profile === profile && !binding.pending) return {status: 'profile_already_set', profile};
  if (binding.profile || binding.pending) throw new Error('Use a receiving chat without an active or pending profile.');
  const pending = binding.pendingLink;
  const sameRecipient = pending?.profile === profile && (pending.recipientHash === recipientHash || pending.recipientId === id);
  if (binding !== fresh && pending?.expiresAt > now && !sameRecipient) {
    throw new Error('This chat has an active request for a different profile or recipient.');
  }
  if (binding !== fresh && (!sameRecipient || !pending.expiresAt || pending.expiresAt <= now)) {
    binding = {...fresh, key: sameRecipient ? binding.key : fresh.key};
    saveBinding(conversation, binding);
  }
  return {status: 'profile_link_requested', profile, code: linkRequestCode(binding),
    recipientUrl: 'https://chatgpt.com/c/' + id,
    expiresAt: binding.pendingLink.expiresAt};
}

async function approveChatLink(conversation, code, recipientUrl, scope) {
  if (scope !== CHAT_LINK_SCOPE) throw new Error('Explicitly confirm read-and-publish access for the receiving chat.');
  const recipientHash = recipientFingerprint(recipientId(recipientUrl));
  const match = CHAT_LINK_CODE.exec(String(code || '').trim());
  if (!match) throw new Error('Use the request code from the receiving chat.');
  const [, profile, expiry, encoded] = match;
  const data = Buffer.from(encoded, 'base64url').toString('hex');
  if (data.slice(64) !== recipientHash) throw new Error('The request code does not match the receiving chat link.');
  const expiresAt = Number(expiry), now = Math.floor(Date.now() / 1000);
  if (expiresAt <= now || expiresAt > now + CHAT_LINK_SECONDS + 60) throw new Error('The request code has expired or its time is invalid.');
  const owner = activeBinding(conversation);
  if (owner.linked || owner.profile !== profile) throw new Error('Approve the request in the chat that owns this profile.');
  const result = await request('profile', {action: 'approve-link', profile}, owner.key, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({recipientKeyDigest: data.slice(0, 64), recipientHash, expiresAt, scope}),
  });
  const {status} = result.reply;
  const detail = typeof status === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(status) ? ', ' + status : '';
  const failure = ' (HTTP ' + result.code + detail + ').';
  if (status === 'invalid_profile_action') throw new Error('fbtool.site needs the /link-profile API update' + failure);
  if (status === 'link_request_expired') throw new Error('Create a new request in the receiving chat because fbtool.site reports that the code expired' + failure);
  if (result.code !== 200 || status !== 'profile_link_approved' || result.reply.scope !== scope) {
    throw new Error('fbtool.site did not approve the profile link' + failure);
  }
  return {status, profile, scope};
}

async function completeChatLink(conversation) {
  const binding = readBinding(conversation);
  if (binding?.profile && !binding.pending) return {status: 'profile_already_set', profile: binding.profile};
  const pending = binding?.pendingLink;
  if (!pending?.profile || binding.pending) throw new Error('Create a link request from this receiving chat first.');
  const {profile} = pending;
  const {code, reply} = await request('sync', {profile}, binding.key);
  if (code === 403 && reply.status === 'profile_key_invalid') return {status: 'profile_link_pending', profile};
  if (code !== 200) throw new Error('fbtool.site did not confirm the linked profile (HTTP ' + code + ').');
  const latest = readBinding(conversation);
  if (latest?.key === binding.key && latest.linked && latest.profile === profile) return {status: 'profile_linked', profile};
  if (latest?.key !== binding.key || JSON.stringify(latest.pendingLink) !== JSON.stringify(pending)) {
    throw new Error('Chat binding changed during linking.');
  }
  saveBinding(conversation, {profile, key: binding.key, pending: null, linked: true});
  return {status: 'profile_linked', profile};
}

const SETTING_FIELDS = new Set(['apiweb', 'excel', 'keyproxy', 'folder_video', 'sheet_webhook', 'sheet_secret']);
const SHEET_WEBHOOK_PATTERN = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9._-]+\/|macros\/)s\/[A-Za-z0-9_-]+\/exec$/;
function validSheetWebhookUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > 0 && text.length <= 2048 && SHEET_WEBHOOK_PATTERN.test(text);
}
function generateSheetSecret() {
  return randomBytes(32).toString('base64url');
}

const APPS_SCRIPT_TEMPLATE = path.join(__dirname, '..', 'assets', 'apps-script-webhook.gs');
function appsScriptTemplateForSecret(secret) {
  const template = fs.readFileSync(APPS_SCRIPT_TEMPLATE, 'utf8');
  const marker = 'const SECRET = __SECRET__;';
  if (!template.includes(marker)) throw new Error('Apps Script template is missing the SECRET placeholder');
  return template.split(marker).join('const SECRET = ' + JSON.stringify(String(secret)) + ';');
}

function parseSettingsChangesWithMeta(input) {
  let value;
  try { value = JSON.parse(String(input || '{}')); } catch { throw new Error('Settings must be a JSON object.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Settings must be a JSON object.');
  if (value.api !== undefined && value.apiweb === undefined) {
    value = {...value, apiweb: value.api};
    delete value.api;
  }
  const changes = {};
  const generated = {};
  for (const [field, raw] of Object.entries(value)) {
    if (!SETTING_FIELDS.has(field)) throw new Error('Unknown setting: ' + field);
    if (typeof raw !== 'string') throw new Error('Setting ' + field + ' must be a string.');
    const text = raw.trim();
    if (field === 'sheet_secret' && text.toLowerCase() === 'auto') {
      const secret = generateSheetSecret();
      changes.sheet_secret = secret;
      generated.sheet_secret = secret;
      continue;
    }
    if (field === 'apiweb' && text && (text.length < 8 || text.length > 512)) throw new Error('API web token must be 8-512 characters.');
    if (field === 'keyproxy' && text && (text.length < 8 || text.length > 512 || /[\x00-\x1F\x7F]/.test(text))) throw new Error('keyproxy must be 8-512 printable characters.');
    if (field === 'sheet_secret' && text && (text.length < 8 || text.length > 512 || /[\x00-\x1F\x7F]/.test(text))) throw new Error('sheet_secret must be 8-512 printable characters.');
    if (field === 'sheet_webhook' && text && !validSheetWebhookUrl(text)) throw new Error('sheet_webhook must be an https://script.google.com/macros/s/.../exec Apps Script Web App URL.');
    if (field === 'excel' && text && !/^https:\/\/docs\.google\.com\/spreadsheets\/d\//.test(text)) throw new Error('Excel must be an https://docs.google.com/spreadsheets/d/... link.');
    if (field === 'folder_video' && text && (text.length > 1024 || /[\x00-\x1F\x7F]/.test(text))) throw new Error('folder_video must be 1-1024 printable characters.');
    changes[field] = text;
  }
  return {changes, generated};
}

function parseSettingsChanges(input) {
  return parseSettingsChangesWithMeta(input).changes;
}

async function updateSettings(conversation, changesJson, options = {}) {
  const binding = activeBinding(conversation);
  const {profile} = binding;
  const {changes, generated} = parseSettingsChangesWithMeta(changesJson);
  let result;
  if (Object.keys(changes).length) {
    result = await request('settings', {profile}, binding.key, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(changes),
    });
    if (result.code !== 200 || result.reply.status !== 'settings_saved') {
      throw new Error('fbtool.site did not save settings (HTTP ' + result.code + ').');
    }
  } else {
    const parameters = {profile};
    if (options && options.reveal) parameters.reveal = '1';
    result = await request('settings', parameters, binding.key);
    if (result.code !== 200 || result.reply.status !== 'settings') {
      throw new Error('fbtool.site did not return settings (HTTP ' + result.code + ').');
    }
  }
  const output = {profile, status: result.reply.status, settings: result.reply.settings};
  if (Object.keys(generated).length) output.generated = generated;
  if (Object.prototype.hasOwnProperty.call(changes, 'sheet_secret')) {
    const scriptFile = path.join(path.resolve(conversation), 'apps-script-webhook.gs');
    if (changes.sheet_secret) {
      fs.writeFileSync(scriptFile, appsScriptTemplateForSecret(changes.sheet_secret), {mode: 0o600});
      try { fs.chmodSync(scriptFile, 0o600); } catch { /* Windows */ }
      output.scriptFile = scriptFile;
    } else {
      try { fs.rmSync(scriptFile, {force: true}); } catch { /* best effort */ }
    }
  }
  return output;
}

async function loadActiveReport(conversation, binding) {
  const {profile, key} = binding;
  const initial = await request('sync', {profile, report: '1'}, key);
  if (!binding.linked || ![403, 404, 409].includes(initial.code)) return {...initial, binding};
  const resolution = await request('profile', {action: 'resolve-link', profile}, key, {method: 'POST'});
  if (resolution.code !== 200 || resolution.reply.status !== 'profile_link_resolved') return {...initial, binding};

  const nextProfile = resolution.reply.username;
  validateProfile(nextProfile);
  const result = await request('sync', {profile: nextProfile, report: '1'}, key);
  const found = {...binding, profile: nextProfile};
  if (result.code === 200 && nextProfile !== profile) {
    const current = readBinding(conversation);
    if (current?.key !== key || current.pending || current.pendingLink) throw new Error('Chat binding changed during profile lookup.');
    saveBinding(conversation, found);
  }
  return {...result, binding: found};
}

function ensureRunDirectory(directory) {
  const base = path.resolve(directory);
  fs.mkdirSync(path.dirname(base), {recursive: true});
  for (let index = 1; index <= 10000; index += 1) {
    const candidate = index === 1 ? base : `${base}-${index}`;
    try {
      fs.mkdirSync(candidate);
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stat = null;
      try { stat = fs.statSync(candidate); } catch { continue; }
      if (stat.isDirectory() && fs.readdirSync(candidate).length === 0) return candidate;
    }
  }
  throw new Error('Could not allocate a fresh run directory for ' + base);
}

async function prepare(conversation, directory) {
  if (readBinding(conversation)?.pendingLink?.profile) {
    const link = await completeChatLink(conversation);
    if (link.status === 'profile_link_pending') throw new Error('The owner chat has not approved this profile link yet.');
  }
  const {code, reply, binding: owner} = await loadActiveReport(conversation, activeBinding(conversation));
  const {profile} = owner;
  if (code !== 200) throw new Error('Cannot load profile report (HTTP ' + code + ')');
  const previous = reply.report;
  if (previous !== null) {
    validateState(previous);
    if (!previous.current || reply.runId !== previous.integrity?.runId) {
      throw new Error('Profile report did not match the acknowledged run ID');
    }
  } else if (reply.runId !== null) {
    throw new Error('Profile returned a run ID without its report');
  }

  const runDirectory = ensureRunDirectory(directory);
  const source = previous ? path.join(runDirectory, 'fb_stats_data.json') : '-';
  if (previous) fs.writeFileSync(source, JSON.stringify(previous, null, 2) + '\n', {flag: 'wx'});
  const binding = {profile, baseRun: previous?.integrity.runId || 'initial', owner: ownerDigest(owner)};
  fs.writeFileSync(path.join(runDirectory, 'profile-source.json'), JSON.stringify(binding), {flag: 'wx'});
  return {profile, baseRun: binding.baseRun, source, runDir: runDirectory};
}

async function publish(conversation, filename) {
  const owner = activeBinding(conversation);
  const {profile} = owner;
  const file = path.resolve(filename);
  if (!/^fb_stats_data_\d{13}\.json$/.test(path.basename(file))) {
    throw new Error('Use the timestamped JSON delivery file');
  }
  const binding = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'profile-source.json'), 'utf8'));
  if (binding.profile !== profile || binding.owner !== ownerDigest(owner)) {
    throw new Error('The report was prepared for a different profile or conversation');
  }
  const body = fs.readFileSync(file);
  const state = validateState(JSON.parse(body));
  if (!state.current || !state.integrity?.runId) throw new Error('Report is not finalized');

  const start = await request('sync', {profile}, owner.key, {method: 'POST'});
  if (start.code !== 201 || !/^[0-9a-f]{32}$/.test(start.reply.syncId || '')) {
    throw new Error('Profile sync did not start (HTTP ' + start.code + ')');
  }
  const result = await request('report', {
    profile, sync_id: start.reply.syncId, base_run: binding.baseRun,
  }, owner.key, {method: 'POST', headers: {'Content-Type': 'application/json'}, body});
  if (result.code === 409 && result.reply.status === 'profile_changed') {
    throw new Error('Profile changed during the run. Reload its baseline before repeating the measurement.');
  }
  const accepted = (result.code === 201 && result.reply.status === 'published')
    || (result.code === 200 && result.reply.status === 'duplicate');
  if (!accepted || result.reply.runId !== state.integrity.runId) {
    throw new Error('Profile upload was not acknowledged (HTTP ' + result.code + ')');
  }
  return {profile, status: result.reply.status, runId: result.reply.runId};
}

if (require.main === module) {
  const [, , action, ...args] = process.argv;
  const operations = {
    status: {arity: 1, run: profileStatus},
    set: {arity: 2, run: setUsername},
    'link-request': {arity: 3, run: requestChatLink},
    'link-approve': {arity: 4, run: approveChatLink},
    'link-complete': {arity: 1, run: completeChatLink},
    prepare: {arity: 2, run: prepare},
    publish: {arity: 2, run: publish},
    settings: {
      arity: 2,
      run: async (conversation, changesJson) => {
        const parsed = parseSettingsChangesWithMeta(changesJson);
        const result = await updateSettings(conversation, changesJson);
        const changedFields = Object.keys(parsed.changes);
        if (changedFields.length) {
          try {
            const {verifyChangedSettings} = require('./settings-check');
            result.verification = await verifyChangedSettings({conversation, changedFields});
          } catch {
            result.verification = {ok: false, needsFix: true, checkedAt: new Date().toISOString(), results: changedFields.map(field => ({field, status: 'failed', message: 'Không kiểm tra được cấu hình sau khi lưu.'}))};
          }
        }
        return result;
      },
    },
  };
  if (!Object.hasOwn(operations, action) || args.length !== operations[action].arity || args.some(value => !value)) {
    console.error('Usage: profile-sync.js status CONVERSATION | set USERNAME CONVERSATION | prepare CONVERSATION RUN_DIR | publish CONVERSATION JSON | settings CONVERSATION JSON | link-request CONVERSATION PROFILE CHAT_URL_OR_OPENCODE_ID | link-approve CONVERSATION CODE CHAT_URL_OR_OPENCODE_ID read-and-publish | link-complete CONVERSATION');
    process.exitCode = 2;
  } else {
    Promise.resolve().then(() => operations[action].run(...args))
      .then(result => console.log(action === 'publish'
        ? (result.status === 'duplicate' ? 'Báo cáo đã có trên fbtool.site.' : 'Đã cập nhật báo cáo lên fbtool.site.')
        : JSON.stringify(result)))
      .catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}

module.exports = {profileStatus, setUsername, prepare, publish, requestChatLink, approveChatLink, completeChatLink, updateSettings, parseSettingsChanges, parseSettingsChangesWithMeta, generateSheetSecret, appsScriptTemplateForSecret, validSheetWebhookUrl, recipientId, recipientFingerprint, ensureRunDirectory};
