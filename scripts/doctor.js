'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const path = require('node:path');

const {site: SITE} = require('../config/fbtool.json');
const {parseDocument} = require('./auto-link-publish');

const STORYIFY = 'https://storyify.thenineagency.com/api';
const PROFILE_KEY = /^[0-9a-f]{64}$/;
const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;
const DOC_LINK = /\/document\/d\/([A-Za-z0-9_-]+)/;
const DOC_TAB = /[?&]tab=([^&#]+)/;
const REQUIRED_COLUMNS = ['STT', 'Title', 'Full story', 'Prompt image', 'Link Mới'];
const VIA_REQUIRED_COLUMNS = ['STT', 'Status', 'Id Story', 'Name page', 'Via'];
const STAMP_NAME = 'doctor-state.json';

function maskSecret(value) {
  const text = String(value || '');
  if (text.length <= 8) return '*'.repeat(Math.max(4, text.length));
  return text.slice(0, 4) + '*'.repeat(Math.max(4, text.length - 8)) + text.slice(-4);
}

function missingColumns(header) {
  return REQUIRED_COLUMNS.filter(name => !header.includes(name));
}

function missingViaColumns(header) {
  return VIA_REQUIRED_COLUMNS.filter(name => !header.includes(name));
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function request(url, options = {}, timeout = 30000) {
  const response = await fetch(url, {...options, signal: AbortSignal.timeout(timeout)});
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return {status: response.status, body, text};
}

async function requestCsv(url, timeout = 60000) {
  const response = await fetch(url, {signal: AbortSignal.timeout(timeout)});
  const text = await response.text();
  if (!response.ok || /^\s*</.test(text)) throw new Error('HTTP ' + response.status + ' hoặc nội dung không phải CSV');
  return text;
}

function parseArgs(argv) {
  const args = {conversation: argv[0], stt: null, json: false, deep: false, expectIp: null, force: false};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--stt') args.stt = String(argv[++i] || '').trim();
    else if (token === '--json') args.json = true;
    else if (token === '--deep') args.deep = true;
    else if (token === '--expect-ip') args.expectIp = String(argv[++i] || '').trim();
    else if (token === '--force') args.force = true;
  }
  return args;
}

function stampPath(conversation) {
  return path.join(path.resolve(conversation), STAMP_NAME);
}

function readStamp(conversation) {
  try {
    return JSON.parse(fs.readFileSync(stampPath(conversation), 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const checks = [];
  const started = Date.now();
  const add = (name, status, detail, ms) => checks.push({name, status, detail, ms: ms === undefined ? null : ms});
  const time = async (fn) => {
    const begin = Date.now();
    try { return {ok: true, value: await fn(), ms: Date.now() - begin}; }
    catch (error) { return {ok: false, error, ms: Date.now() - begin}; }
  };

  if (!args.conversation) throw new Error('Usage: doctor.js CONVERSATION [--stt N] [--json] [--deep] [--expect-ip IP] [--force]');

  if (!args.force) {
    const existing = readStamp(args.conversation);
    const age = existing && existing.at ? Date.now() - Date.parse(existing.at) : Infinity;
    if (existing && existing.ok && age >= 0 && age < 6 * 3600 * 1000) {
      const seconds = 0;
      if (args.json) console.log(JSON.stringify({ok: true, skipped: true, at: existing.at, seconds, checks: []}, null, 2));
      else console.log('→ Đã kiểm tra lúc ' + existing.at + ' (còn hiệu lực 6 giờ). Dùng --force để chạy lại.');
      return {ok: true, skipped: true, seconds};
    }
  }

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('Node', nodeMajor >= 18 ? 'ok' : 'fail', 'v' + process.versions.node);

  const bindingFile = path.join(path.resolve(args.conversation), 'profile-binding.json');
  let binding = null;
  try {
    binding = JSON.parse(fs.readFileSync(bindingFile, 'utf8'));
  } catch {
    add('Profile', 'fail', 'Thiếu profile-binding.json — chạy /set-username trước');
  }
  if (binding) {
    if (!PROFILE_KEY.test(binding.key || '')) add('Profile', 'fail', 'Key profile không hợp lệ');
    else if (!/^[a-z0-9]{1,32}$/.test(binding.profile || '')) add('Profile', 'fail', 'Profile chưa được đặt tên');
    else add('Profile', 'ok', binding.profile + ' · key hợp lệ');
  }
  const profile = binding && binding.profile;
  const key = binding && binding.key;
  if (!profile || !PROFILE_KEY.test(key || '')) return finish(args, checks, started, null);

  const diag = await time(async () => {
    const url = new URL('/api/diagnostics.php', SITE);
    url.searchParams.set('profile', profile);
    const result = await request(url, {headers: {'X-FB-Profile-Key': key}});
    if (result.status !== 200) throw new Error('HTTP ' + result.status);
    return result.body || {};
  });
  let websiteVersion = null;
  if (!diag.ok) add('Website', 'fail', 'diagnostics lỗi: ' + diag.error.message, diag.ms);
  else {
    websiteVersion = diag.value.version || null;
    const caps = Array.isArray(diag.value.capabilities) ? diag.value.capabilities : [];
    const jobs = caps.includes('image-jobs');
    add('Website', jobs || !websiteVersion ? 'ok' : 'warn', 'PHP ' + (diag.value.phpVersion || '?') + ' · version ' + (websiteVersion || 'chưa rõ') + ' · outbound ' + (diag.value.outboundIp || '?'), diag.ms);
    if (websiteVersion && !jobs) add('Website capability', 'warn', 'Thiếu image-jobs — cần upload zip mới');
    if (args.expectIp && diag.value.outboundIp && diag.value.outboundIp !== args.expectIp) {
      add('IP allowlist', 'warn', 'outbound ' + diag.value.outboundIp + ' ≠ mong đợi ' + args.expectIp);
    }
  }

  const settings = await time(async () => {
    const url = new URL('/api/settings.php', SITE);
    url.searchParams.set('profile', profile);
    url.searchParams.set('reveal', '1');
    const result = await request(url, {headers: {'X-FB-Profile-Key': key}});
    if (result.status !== 200 || result.body?.status !== 'settings') throw new Error('HTTP ' + result.status);
    return result.body.settings || {};
  });
  if (!settings.ok) add('Settings', 'fail', 'Không đọc được /setting: ' + settings.error.message, settings.ms);
  else {
    const value = settings.value;
    const sheetMatch = GOOGLE_SHEET.exec(value.excel || '');
    const apiweb = value.apiweb || value.api;
    const missing = [];
    if (!apiweb) missing.push('apiweb');
    if (!sheetMatch) missing.push('excel');
    add('Settings', missing.length ? 'fail' : 'ok', missing.length ? 'Thiếu: ' + missing.join(', ') : 'apiweb ' + maskSecret(apiweb) + ' · sheet "Story"/"Via" (cố định) · keyproxy ' + (value.keyproxy ? maskSecret(value.keyproxy) : 'chưa đặt (tuỳ chọn)'), settings.ms);
  }
  const settingsUpdatedAt = settings.ok ? (settings.value.updatedAt || null) : null;
  const sheetMatch = settings.ok ? GOOGLE_SHEET.exec(settings.value.excel || '') : null;
  const token = settings.ok ? (settings.value.apiweb || settings.value.api) : null;

  if (token) {
    const me = await time(async () => {
      const result = await request(STORYIFY + '/me', {headers: {Authorization: 'Bearer ' + token, Accept: 'application/json'}});
      if (result.status !== 200) throw new Error('HTTP ' + result.status);
      return result.body || {};
    });
    add('Story token', me.ok ? 'ok' : 'fail', me.ok ? (me.value.name || me.value.username || 'hợp lệ') : 'Token sai hoặc hết hạn', me.ms);
  }

  let sampleRow = null;
  if (sheetMatch && settings.ok) {
    const sheetId = sheetMatch[1];
    const sheetName = 'Story';
    const count = await time(async () => {
      const csv = await requestCsv('https://docs.google.com/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&sheet=' + encodeURIComponent(sheetName) + '&tq=' + encodeURIComponent('select count(A)') + '&cb=' + Date.now());
      const rows = parseCsv(csv);
      return Number(rows[1]?.[0] || 0);
    });
    if (!count.ok) add('Sheet', 'fail', 'Không đọc được tab "' + sheetName + '": ' + count.error.message, count.ms);
    else add('Sheet', 'ok', count.value + ' dòng · tab "' + sheetName + '"', count.ms);

    if (count.ok) {
      const sample = await time(async () => {
        const query = args.stt
          ? 'select A,C,D,G,K where A = ' + Number(args.stt)
          : 'select A,C,D,G,K limit 50';
        const csv = await requestCsv('https://docs.google.com/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&sheet=' + encodeURIComponent(sheetName) + '&tq=' + encodeURIComponent(query) + '&cb=' + Date.now());
        const rows = parseCsv(csv);
        const data = rows.slice(1).filter(row => String(row[0] || '').trim() !== '');
        const pending = data.find(row => String(row[4] || '').trim() === '');
        return {header: rows[0].map(value => value.trim()), row: (args.stt ? data[0] : pending || data[0]) || null, pending: Boolean(pending)};
      });
      if (!sample.ok) add('Sheet columns', 'fail', 'Không đọc hàng mẫu: ' + sample.error.message, sample.ms);
      else {
        const missing = missingColumns(sample.value.header);
        add('Sheet columns', missing.length ? 'warn' : 'ok', missing.length ? 'Thiếu cột: ' + missing.join(', ') : 'đủ cột bắt buộc', sample.ms);
        sampleRow = sample.value.row;
      }
    }
    const viaHeader = await time(async () => {
      const csv = await requestCsv('https://docs.google.com/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&sheet=Via&tq=' + encodeURIComponent('select A,B,C,E,G limit 1') + '&cb=' + Date.now());
      const rows = parseCsv(csv);
      return (rows[0] || []).map(value => value.trim());
    });
    if (!viaHeader.ok) add('Sheet Via columns', 'fail', 'Không đọc tab "Via": ' + viaHeader.error.message, viaHeader.ms);
    else {
      const missingVia = missingViaColumns(viaHeader.value);
      add('Sheet Via columns', missingVia.length ? 'warn' : 'ok', missingVia.length ? 'Thiếu cột: ' + missingVia.join(', ') : 'đủ cột bắt buộc', viaHeader.ms);
    }
  }

  if (sampleRow) {
    const stt = String(sampleRow[0] || '').trim();
    const link = sampleRow[2] || '';
    const docId = (DOC_LINK.exec(link) || [])[1];
    const tabId = (DOC_TAB.exec(link) || [])[1];
    if (!docId || !tabId) add('Document', 'warn', 'STT ' + stt + ' thiếu docId hoặc tab=');
    else {
      const doc = await time(async () => {
        const url = 'https://docs.google.com/document/d/' + docId + '/export?format=html&tab=' + encodeURIComponent(tabId) + '&cb=' + Date.now();
        const result = await request(url, {}, 120000);
        if (result.status !== 200 || !/<body/i.test(result.text)) throw new Error('Không đọc được Doc (chưa share link?)');
        return result.text;
      });
      if (!doc.ok) add('Document', 'warn', 'STT ' + stt + ': ' + doc.error.message, doc.ms);
      else {
        const parsed = parseDocument(doc.value);
        const status = parsed.glued.length ? 'warn' : 'ok';
        const detail = parsed.glued.length
          ? 'STT ' + stt + ' · ' + parsed.parts.length + ' part · ' + parsed.glued.length + ' CHAPTER dính (sẽ tự sửa)'
          : 'STT ' + stt + ' · ' + parsed.parts.length + ' part · sạch';
        add('Document', status, detail, doc.ms);
      }
    }
  }

  const image = await time(async () => {
    const url = new URL('/api/image.php', SITE);
    url.searchParams.set('profile', profile);
    const result = await request(url, {method: 'POST', headers: {'X-FB-Profile-Key': key, 'Content-Type': 'application/json'}, body: '{}'});
    return result;
  });
  if (!image.ok) add('Image key', 'fail', 'Không gọi được /api/image.php: ' + image.error.message, image.ms);
  else if (image.value.status === 409 || image.value.body?.status === 'image_key_missing') add('Image key', 'fail', 'Chưa lưu khóa Argolink — mở dashboard → Cấu hình API', image.ms);
  else if (image.value.status === 400) add('Image key', 'ok', 'đã lưu khóa', image.ms);
  else add('Image key', 'warn', 'Phản hồi bất thường HTTP ' + image.value.status, image.ms);

  if (args.deep) {
    const deep = await time(async () => {
      const job = require('node:crypto').randomBytes(16).toString('hex');
      const url = new URL('/api/image.php', SITE);
      url.searchParams.set('profile', profile);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        await fetch(url, {method: 'POST', headers: {'X-FB-Profile-Key': key, 'Content-Type': 'application/json'}, body: JSON.stringify({prompt: 'Doctor probe: a plain white cup on a wooden table, daylight', aspect_ratio: '16:9', resolution: '1k', async: true, job}), signal: controller.signal});
      } catch { /* aborted after queueing */ } finally { clearTimeout(timer); }
      const begin = Date.now();
      for (;;) {
        const statusUrl = new URL('/api/image.php', SITE);
        statusUrl.searchParams.set('profile', profile);
        statusUrl.searchParams.set('job', job);
        const state = await request(statusUrl, {headers: {'X-FB-Profile-Key': key}});
        if (state.status !== 200) throw new Error('GET job HTTP ' + state.status);
        if (state.body?.state === 'ready') return state.body.url;
        if (state.body?.state === 'failed') throw new Error('Job failed: ' + JSON.stringify(state.body).slice(0, 120));
        if (Date.now() - begin > 120000) throw new Error('Timeout job');
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    });
    add('Image deep test', deep.ok ? 'ok' : 'fail', deep.ok ? deep.value : deep.error.message, deep.ms);
  }

  const cacheWritable = (() => {
    const begin = Date.now();
    try {
      const file = path.join(path.resolve(args.conversation), 'auto-link-image-cache.write-test');
      fs.writeFileSync(file, 'ok');
      fs.rmSync(file, {force: true});
      return {ok: true, ms: Date.now() - begin};
    } catch (error) {
      return {ok: false, ms: Date.now() - begin, error};
    }
  })();
  add('Cache', cacheWritable.ok ? 'ok' : 'fail', cacheWritable.ok ? 'ghi được' : 'không ghi được: ' + cacheWritable.error.message, cacheWritable.ms);

  const stamp = {profile, at: new Date().toISOString(), settingsUpdatedAt, websiteVersion, ok: !checks.some(check => check.status === 'fail')};
  if (stamp.ok) {
    try { fs.writeFileSync(stampPath(args.conversation), JSON.stringify(stamp, null, 2)); } catch { /* best effort */ }
  }
  return finish(args, checks, started, stamp);
}

function finish(args, checks, started, stamp) {
  const failures = checks.filter(check => check.status === 'fail').length;
  const warnings = checks.filter(check => check.status === 'warn').length;
  const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  if (args.json) {
    console.log(JSON.stringify({ok: failures === 0, seconds, checks, stamp}, null, 2));
  } else {
    for (const check of checks) {
      const label = check.status === 'ok' ? 'OK  ' : check.status === 'warn' ? 'WARN' : 'FAIL';
      const ms = check.ms === null ? '' : ' (' + check.ms + 'ms)';
      console.log('[' + label + '] ' + check.name + ': ' + check.detail + ms);
    }
    console.log(failures ? '→ Có ' + failures + ' lỗi, chưa chạy auto-link được (' + seconds + 's)' : warnings ? '→ Sẵn sàng, có ' + warnings + ' cảnh báo (' + seconds + 's)' : '→ Sẵn sàng chạy auto-link (' + seconds + 's)');
  }
  process.exitCode = failures ? 1 : 0;
  return {ok: failures === 0, failures, warnings, seconds, checks};
}

module.exports = {maskSecret, missingColumns, missingViaColumns, parseCsv};

if (require.main === module) {
  main().catch(error => {
    console.error(JSON.stringify({status: 'failed', detail: error.message}));
    process.exit(1);
  });
}
