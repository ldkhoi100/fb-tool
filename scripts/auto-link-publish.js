'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const path = require('node:path');

const {site: SITE} = require('../config/fbtool.json');
const {callSheetWebhook, requireSheetWebhookSettings} = require('./sheet-webhook');

const PROFILE_KEY = /^[0-9a-f]{64}$/;
const STORYIFY = 'https://storyify.thenineagency.com/api';
const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;
const DOC_LINK = /\/document\/d\/([A-Za-z0-9_-]+)/;
const DOC_TAB = /[?&]tab=([^&#]+)/;
const CHAPTER = /^(PART|CHAPTER)\s*(\d+)\s*[:.\-\u2013]?\s*(.*)$/i;
const IMAGE_JOB_TIMEOUT_MS = 60000;

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '\u201C', rdquo: '\u201D', lsquo: '\u2018', rsquo: '\u2019', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026'};

function decodeEntities(value) {
  return String(value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z][a-z0-9]*);/gi, (whole, name) => (ENTITIES[name.toLowerCase()] ?? whole));
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; }
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function csvToObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0].map(name => name.trim());
  return rows.slice(1)
    .filter(row => row.length > 1 || String(row[0] || '').trim() !== '')
    .map(row => {
      const object = {};
      header.forEach((name, index) => { object[name] = row[index] ?? ''; });
      return object;
    });
}

function normalize(value) {
  return String(value == null ? '' : value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stripChapterPrefixes(value) {
  let text = String(value || '').trim();
  for (let index = 0; index < 4; index += 1) {
    const next = text.replace(/^(?:PART|CHAPTER|PHAN)\s*\d+\s*[:.\-\u2013]?\s*/i, '').trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

function matchViaPage(viaRows, pageName) {
  const target = normalize(pageName);
  if (!target) return {matched: false, reason: 'empty_page_name'};
  const hits = [];
  (viaRows || []).forEach((row, index) => {
    if (normalize(row && row['Name page']) !== target) return;
    hits.push({
      viaRow: index + 2,
      viaStt: String(row && row.STT || '').trim(),
      status: String(row && row.Status || '').trim(),
      pageName: String(row && row['Name page'] || '').trim(),
      idStory: String(row && row['Id Story'] == null ? '' : row['Id Story']).trim(),
      via: String(row && row.Via || '').trim(),
    });
  });
  if (!hits.length) return {matched: false, reason: 'page_not_found', pageName: String(pageName == null ? '' : pageName).trim()};
  if (hits.length > 1) return {matched: false, reason: 'multiple_via_rows', pageName: hits[0].pageName, candidates: hits.slice(0, 5)};
  const hit = hits[0];
  if (!hit.idStory) return {matched: false, reason: 'missing_id_story', pageName: hit.pageName, viaRow: hit.viaRow, viaStt: hit.viaStt, via: hit.via};
  if (!/^\d+$/.test(hit.idStory)) return {matched: false, reason: 'invalid_id_story', pageName: hit.pageName, viaRow: hit.viaRow, viaStt: hit.viaStt, idStory: hit.idStory};
  return {matched: true, pageName: hit.pageName, stt: hit.idStory, idStory: hit.idStory, viaRow: hit.viaRow, viaStt: hit.viaStt, status: hit.status, via: hit.via};
}

function parseDocument(html) {
  const blocks = [];
  const pattern = /<p[^>]*>([\s\S]*?)<\/p>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const text = stripTags(match[1]);
    if (text) blocks.push(text);
  }
  const parts = [];
  const glued = [];
  let current = null;
  for (const text of blocks) {
    const occurrence = /(?:CHAPTER|PART|PHAN)\s+\d+\s*[:.\-\u2013]/i.exec(text);
    if (!occurrence) {
      if (current) current.body.push(text);
      continue;
    }
    const at = occurrence.index;
    const tail = text.slice(at);
    const breakAt = tail.search(/\.\s/);
    const headingText = (breakAt >= 0 ? tail.slice(0, breakAt + 1) : tail).trim();
    const before = text.slice(0, at).trim() !== '';
    const after = breakAt >= 0 && tail.slice(breakAt + 1).trim() !== '';
    if (!before && !after) {
      const title = stripChapterPrefixes(headingText);
      current = {number: Number(/\d+/.exec(headingText)[0]), title, body: []};
      parts.push(current);
      continue;
    }
    glued.push({
      number: Number(/\d+/.exec(headingText)[0]),
      heading: headingText.slice(0, 120),
      headingText,
      before,
      after,
      reason: before && after ? 'text_before_and_after' : before ? 'text_before_heading' : 'text_after_title',
    });
    current = null;
  }
  const steps = [];
  const seen = new Set();
  for (const entry of glued) {
    const queue = [];
    if (entry.before) queue.push({find: entry.headingText, collapse: 'start'});
    if (entry.after) queue.push({find: entry.headingText, collapse: 'end'});
    for (const step of queue) {
      const key = step.find + '|' + step.collapse;
      if (seen.has(key)) continue;
      seen.add(key);
      steps.push(step);
    }
  }
  return {blocks, parts, glued, steps};
}

function buildContent(parts) {
  const out = [];
  for (const part of parts) {
    out.push('<p>PART ' + part.number + ' - ' + escapeHtml(part.title) + '</p>');
    for (const paragraph of part.body) out.push('<p>' + escapeHtml(paragraph) + '</p>');
  }
  return out.join('\n');
}

function readBinding(conversation) {
  const file = path.join(path.resolve(conversation), 'profile-binding.json');
  const binding = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!PROFILE_KEY.test(binding.key || '')) throw new Error('Invalid conversation profile key');
  if (!/^[a-z0-9]{1,32}$/.test(binding.profile || '')) throw new Error('Conversation has no active profile');
  return binding;
}

async function requestJson(url, options, timeout) {
  const response = await fetch(url, {...options, signal: AbortSignal.timeout(timeout)});
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = {raw: text.slice(0, 300)}; }
  return {status: response.status, body, text};
}

async function requestText(url, timeout, allowHtml = false) {
  const response = await fetch(url, {signal: AbortSignal.timeout(timeout)});
  const text = await response.text();
  const looksLikeHtml = /^\s*</.test(text);
  if (!response.ok || (looksLikeHtml && !allowHtml)) {
    throw new Error('Source not readable (' + response.status + '): ' + url.slice(0, 90));
  }
  if (allowHtml && (/accounts\.google\.com\/ServiceLogin/.test(text) || !/<body/i.test(text))) {
    throw new Error('Document is not link-shared: ' + url.slice(0, 90));
  }
  return text;
}

async function retryOnce(run) {
  try {
    return await run();
  } catch (error) {
    if (error && error.noRetry) throw error;
    return run();
  }
}

async function loadSettings(profile, key) {
  const url = new URL('/api/settings.php', SITE);
  url.searchParams.set('profile', profile);
  url.searchParams.set('reveal', '1');
  const {status, body} = await requestJson(url, {headers: {'X-FB-Profile-Key': key}}, 30000);
  if (status !== 200 || body.status !== 'settings') throw new Error('Settings unavailable (HTTP ' + status + ')');
  const settings = body.settings || {};
  const sheetId = GOOGLE_SHEET.exec(settings.excel || '');
  const apiweb = settings.apiweb || settings.api;
  if (!apiweb) throw new Error('Missing apiweb setting');
  if (!sheetId) throw new Error('Missing or invalid excel setting');
  return {
    token: apiweb,
    sheetId: sheetId[1],
    sheetName: 'Story',
    sheetWebhook: typeof settings.sheet_webhook === 'string' ? settings.sheet_webhook.trim() : '',
    sheetSecret: typeof settings.sheet_secret === 'string' ? settings.sheet_secret.trim() : '',
    updatedAt: settings.updatedAt || null,
  };
}

async function sheetQuery(sheetId, sheetName, query) {
  const url = 'https://docs.google.com/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&sheet=' +
    encodeURIComponent(sheetName) + '&tq=' + encodeURIComponent(query) + '&cb=' + Date.now();
  return csvToObjects(await requestText(url, 60000));
}

async function rowForStt(sheetId, sheetName, stt) {
  const rows = await sheetQuery(sheetId, sheetName, 'select A,C,D,G,K where A = ' + Number(stt));
  return rows.length ? rows[0] : null;
}

function buildLinkUpdatePayload(sheetName, links) {
  return {
    action: 'update_links',
    sheet: String(sheetName || '').trim(),
    links: (links || []).map(item => ({stt: String(item.stt).trim(), link: String(item.link || '').trim()})),
  };
}

async function verifyLinksViaGviz(sheetId, sheetName, links) {
  const list = (links || []).map(item => ({stt: String(item.stt).trim(), link: String(item.link || '').trim()})).filter(item => item.stt && item.link);
  if (!list.length) return new Map();
  const clauses = list.map(item => /^\d+$/.test(item.stt) ? 'A = ' + Number(item.stt) : "A = '" + item.stt.replace(/'/g, "\\'") + "'");
  const query = 'select A,K where ' + clauses.join(' or ');
  let lastError = null;
  let lastMap = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const rows = await sheetQuery(sheetId, sheetName, query);
      const map = new Map();
      for (const row of rows) {
        const key = String(row.STT == null ? '' : row.STT).trim();
        if (key && !map.has(key)) map.set(key, String(row['Link Mới'] == null ? '' : row['Link Mới']).trim());
      }
      lastMap = map;
      lastError = null;
      if (list.every(item => map.get(item.stt) === item.link)) return map;
    } catch (error) {
      lastError = error;
    }
    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!lastMap && lastError) throw lastError;
  return lastMap || new Map();
}

async function writeLinksViaWebhook(settings, links, options = {}) {
  const list = (links || []).map(item => ({stt: String(item.stt).trim(), link: String(item.link || '').trim()})).filter(item => item.stt && item.link);
  if (!list.length) return {mode: 'apps-script', ok: true, results: [], errors: []};
  const failAll = (code, message) => {
    const results = list.map(item => ({...item, ok: false, verified: false, code, error: message}));
    return {mode: 'apps-script', ok: false, results, errors: results.map(item => ({...item}))};
  };
  let credentials;
  try {
    credentials = options.webhookUrl && options.secret
      ? {webhook: options.webhookUrl, secret: options.secret}
      : requireSheetWebhookSettings({sheet_webhook: settings?.sheetWebhook, sheet_secret: settings?.sheetSecret});
  } catch (error) {
    return failAll('LINK_UPDATE_NOT_CONFIGURED', String(error.message || error));
  }
  const sheetName = String(settings?.sheetName || '').trim();
  if (!sheetName) return failAll('LINK_UPDATE_SHEET_MISSING', 'Missing Story sheet name');
  let body;
  try {
    body = await callSheetWebhook(credentials.webhook, credentials.secret, buildLinkUpdatePayload(sheetName, list), options);
  } catch (error) {
    return failAll('LINK_UPDATE_FAILED', 'Apps Script webhook update_links failed: ' + (error.message || error));
  }
  if (!body || (!body.ok && !Array.isArray(body.results))) {
    const code = String(body?.error || '').trim() || 'unknown';
    if (code === 'unauthorized') return failAll('LINK_UPDATE_UNAUTHORIZED', 'Apps Script webhook rejected sheet_secret (unauthorized).');
    if (code === 'sheet_not_found') return failAll('LINK_UPDATE_SHEET_NOT_FOUND', 'Apps Script webhook could not open sheet ' + sheetName + '.');
    if (code === 'no_links') return failAll('LINK_UPDATE_FAILED', 'Apps Script webhook rejected empty links list.');
    return failAll('LINK_UPDATE_FAILED', 'Apps Script webhook update_links failed: ' + code);
  }
  const byStt = new Map((body.results || []).map(item => [String(item.stt), item]));
  const results = [];
  const errors = [];
  for (const item of list) {
    const response = byStt.get(item.stt);
    if (!response) {
      const failed = {...item, ok: false, verified: false, code: 'LINK_UPDATE_FAILED', error: 'Apps Script webhook response is missing STT ' + item.stt};
      results.push(failed);
      errors.push({...failed});
      continue;
    }
    if (!response.ok) {
      const codeMap = {
        link_present: 'LINK_UPDATE_LINK_PRESENT',
        row_not_found: 'LINK_UPDATE_ROW_NOT_FOUND',
        invalid_link: 'LINK_UPDATE_INVALID_LINK',
        unauthorized: 'LINK_UPDATE_UNAUTHORIZED',
      };
      const code = codeMap[response.error] || 'LINK_UPDATE_FAILED';
      const message = response.error === 'link_present'
        ? 'Link Mới already has a value; not overwritten'
        : response.error === 'row_not_found'
          ? 'STT ' + item.stt + ' not found in sheet ' + sheetName
          : response.error === 'invalid_link'
            ? 'Invalid link URL for STT ' + item.stt
            : 'Apps Script update_links failed: ' + (String(response.error || '').trim() || 'unknown error');
      const failed = {...item, ok: false, verified: false, code, error: message};
      results.push(failed);
      errors.push({...failed});
      continue;
    }
    results.push({...item, ok: true, verified: false, row: response.row ?? null});
  }
  const successful = results.filter(item => item.ok);
  if (successful.length) {
    let linkMap = null;
    let verifyError = null;
    try {
      const verify = options.verifyLinks || (items => verifyLinksViaGviz(settings.sheetId, sheetName, items));
      linkMap = await verify(successful.map(item => ({stt: item.stt, link: item.link})));
    } catch (error) {
      verifyError = error;
    }
    for (const item of successful) {
      if (verifyError || !(linkMap instanceof Map) || linkMap.get(item.stt) !== item.link) {
        item.ok = false;
        item.verified = false;
        item.code = 'LINK_UPDATE_VERIFY_FAILED';
        item.error = verifyError ? 'Could not verify Link Mới via gviz: ' + (verifyError.message || verifyError) : 'Link Mới in sheet does not match published link after webhook update';
        errors.push({...item});
      } else {
        item.verified = true;
      }
    }
  }
  return {mode: 'apps-script', ok: errors.length === 0, results, errors};
}

function hashPrompt(prompt) {
  return require('node:crypto').createHash('sha256').update(String(prompt)).digest('hex').slice(0, 32);
}

async function startImageJob(profile, key, prompt) {
  const url = new URL('/api/image.php', SITE);
  url.searchParams.set('profile', profile);
  const job = require('node:crypto').randomBytes(16).toString('hex');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {'X-FB-Profile-Key': key, 'Content-Type': 'application/json'},
      body: JSON.stringify({prompt, aspect_ratio: '16:9', resolution: '1k', async: true, job}),
      signal: controller.signal,
    });
    if (response.status >= 400 && response.status !== 202) {
      const text = await response.text();
      const error = new Error('Image job rejected (HTTP ' + response.status + '): ' + text.slice(0, 120));
      error.noRetry = true;
      throw error;
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  } finally {
    clearTimeout(timer);
  }
  return job;
}

async function imageJobState(profile, key, job) {
  const url = new URL('/api/image.php', SITE);
  url.searchParams.set('profile', profile);
  url.searchParams.set('job', job);
  const result = await requestJson(url, {headers: {'X-FB-Profile-Key': key}}, 30000);
  return result.status === 200 ? result.body : {state: 'unknown', status: result.status};
}

async function awaitImageJob(profile, key, job, timeoutMs = IMAGE_JOB_TIMEOUT_MS) {
  const started = Date.now();
  for (;;) {
    const state = await imageJobState(profile, key, job);
    if (state.state === 'ready' && state.url) return state.url;
    if (state.state === 'unknown' && state.status === 404) {
      const error = new Error('Image job not found; the website needs the /api/image.php async update');
      error.noRetry = true;
      throw error;
    }
    if (state.state === 'failed') {
      const error = new Error('Image job failed' + (state.upstreamStatus ? ' (HTTP ' + state.upstreamStatus + ')' : ''));
      error.noRetry = true;
      throw error;
    }
    if (Date.now() - started > timeoutMs) {
      const error = new Error('Image job timed out after ' + Math.round(timeoutMs / 1000) + 's');
      error.code = 'IMAGE_JOB_TIMEOUT';
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

async function imageAlive(url) {
  try {
    const response = await fetch(url, {method: 'HEAD', signal: AbortSignal.timeout(10000)});
    return response.ok && String(response.headers.get('content-type') || '').startsWith('image/');
  } catch {
    return false;
  }
}

function imageCachePath(conversation) {
  return path.join(path.resolve(conversation), 'auto-link-image-cache.json');
}

function readImageCache(conversation) {
  try {
    const value = JSON.parse(fs.readFileSync(imageCachePath(conversation), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeImageCache(context) {
  try {
    fs.writeFileSync(context.cachePath, JSON.stringify(context.imageCache, null, 2));
  } catch {
    /* cache is best effort */
  }
}

function rememberImageJob(context, stt, promptHash, jobId) {
  if (!jobId || !context || !context.imageCache) return false;
  context.imageCache[String(stt)] = {promptHash, job: jobId, at: new Date().toISOString()};
  writeImageCache(context);
  return true;
}

async function publishStory(token, story, content, imageUrl) {
  const call = async () => {
    const result = await requestJson(STORYIFY + '/stories', {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json'},
      body: JSON.stringify({title: story, content, status: 'published', image_url: imageUrl}),
    }, 240000);
    if (result.status === 201) return result.body;
    const error = new Error('Publish failed (HTTP ' + result.status + ')');
    if (result.status < 500) error.noRetry = true;
    throw error;
  };
  return retryOnce(call);
}

async function publishOne(context, stt) {
  const timings = {};
  const row = context.rows ? context.rows.get(String(stt)) : null;
  const record = row || await rowForStt(context.sheetId, context.sheetName, stt);
  if (!record) return {stt, status: 'row_not_found'};
  const linkMoi = String(record['Link Mới'] || '').trim();
  if (linkMoi) return {stt, status: 'skipped_link_present', linkMoi};
  const docId = (DOC_LINK.exec(record['Full story'] || '') || [])[1];
  const tabId = (DOC_TAB.exec(record['Full story'] || '') || [])[1];
  if (!docId || !tabId) return {stt, status: 'doc_link_invalid'};

  const started = Date.now();
  const prompt = String(record['Prompt image'] || '');
  const promptHash = hashPrompt(prompt);
  let cachedImage = null;

  let jobId = null;
  let jobStartedAt = 0;

  if (!context.dryRun) {
    const entry = context.imageCache ? context.imageCache[String(stt)] : null;
    if (entry && entry.promptHash === promptHash) {
      if (entry.url && await imageAlive(entry.url)) {
        cachedImage = entry.url;
        timings.imageCache = true;
      } else if (entry.job) {
        const state = await imageJobState(context.profile, context.key, entry.job);
        if (state.state === 'ready' && state.url) {
          cachedImage = state.url;
          timings.imageCache = true;
        } else if (state.state === 'pending') {
          jobId = entry.job;
          jobStartedAt = Date.now();
          timings.imageJobReused = true;
        }
      }
    }
  }
  if (!cachedImage && !jobId && !context.dryRun && !context.validateFirst) {
    jobStartedAt = Date.now();
    jobId = await startImageJob(context.profile, context.key, prompt);
  }

  let html;
  if (context.docDir) {
    const file = path.join(context.docDir, String(stt) + '.html');
    try { html = fs.readFileSync(file, 'utf8'); } catch { throw new Error('Document HTML not found: ' + file); }
  } else {
    html = await requestText('https://docs.google.com/document/d/' + docId + '/export?format=html&tab=' + encodeURIComponent(tabId), 120000, true);
  }
  timings.doc = Number(((Date.now() - started) / 1000).toFixed(1));
  const parsed = parseDocument(html);
  if (parsed.glued.length) {
    if (jobId) rememberImageJob(context, stt, promptHash, jobId);
    return {
      stt,
      status: 'doc_chapter_fix_required',
      docId,
      tabId,
      glued: parsed.glued,
      repair: {docId, tabId, steps: parsed.steps},
      imageJob: jobId,
      imageCached: Boolean(cachedImage),
      detail: 'Repair this document tab with repair.steps while the cover image finishes, then run publish again. The image job is reused.',
    };
  }
  if (!parsed.parts.length) {
    return {stt, status: 'no_chapters', docId, tabId, imageJob: jobId};
  }
  const content = buildContent(parsed.parts);
  if (context.dryRun) {
    return {
      stt,
      status: 'dry_run',
      docId,
      tabId,
      parts: parsed.parts.length,
      partTitles: parsed.parts.map(part => part.number + '. ' + part.title),
      paragraphs: parsed.blocks.length,
      contentBytes: Buffer.byteLength(content, 'utf8'),
      timings,
    };
  }

  let imageUrl = cachedImage;
  if (!imageUrl) {
    try {
      if (!jobId) {
        jobStartedAt = Date.now();
        jobId = await startImageJob(context.profile, context.key, prompt);
      }
      imageUrl = await awaitImageJob(context.profile, context.key, jobId);
    } catch (error) {
      if (error.code === 'IMAGE_JOB_TIMEOUT') rememberImageJob(context, stt, promptHash, jobId);
      return {stt, status: 'image_failed', detail: error.message, ...(jobId ? {imageJob: jobId} : {})};
    }
    timings.image = Number(((Date.now() - jobStartedAt) / 1000).toFixed(1));
  }
  let story;
  try { story = await publishStory(context.token, record.Title, content, imageUrl); } catch (error) { return {stt, status: 'publish_failed', detail: error.message}; }

  const part2 = (story.parts || []).find(part => Number(part.number) === 2) || (story.parts || [])[0];
  if (context.imageCache && context.imageCache[String(stt)]) {
    delete context.imageCache[String(stt)];
    writeImageCache(context);
  }
  return {
    stt,
    status: 'published',
    storyId: story.id,
    parts: (story.parts || []).length,
    partNumber: part2 ? Number(part2.number) : null,
    partUrl: part2 ? part2.url : null,
    partFallback: Boolean(part2 && Number(part2.number) !== 2),
    imageUrl,
    imageCached: Boolean(cachedImage),
    title: record.Title,
    docId,
    tabId,
    contentBytes: Buffer.byteLength(content, 'utf8'),
    timings,
  };
}

function parseArgs(argv) {
  const args = {mode: argv[0], conversation: argv[1], value: argv[2], concurrency: 3, sheetCsv: null, viaCsv: null, json: null, dryRun: false, validateFirst: false, docDir: null};
  for (let i = 3; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--concurrency') args.concurrency = Math.max(1, Math.min(3, Number(argv[++i]) || 3));
    else if (token === '--sheet-csv') args.sheetCsv = argv[++i];
    else if (token === '--via-csv') args.viaCsv = argv[++i];
    else if (token === '--json') args.json = argv[++i];
    else if (token === '--dry-run') args.dryRun = true;
    else if (token === '--validate-first') args.validateFirst = true;
    else if (token === '--doc-dir') args.docDir = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mode || !args.conversation || !args.value) {
    throw new Error('Usage: auto-link-publish.js <match|publish> CONVERSATION "<page name|STT,STT>" [--concurrency N] [--sheet-csv FILE] [--via-csv FILE] [--json FILE]');
  }
  const binding = readBinding(args.conversation);
  const settings = await loadSettings(binding.profile, binding.key);

  if (args.mode === 'match') {
    const viaRows = args.viaCsv
      ? csvToObjects(fs.readFileSync(args.viaCsv, 'utf8'))
      : await sheetQuery(settings.sheetId, 'Via', 'select A,B,C,E,G');
    const result = matchViaPage(viaRows, args.value);
    console.log(JSON.stringify({profile: binding.profile, ...result}, null, 2));
    return;
  }

  if (args.mode !== 'publish') throw new Error('Unknown mode: ' + args.mode);

  const stts = String(args.value).split(',').map(value => value.trim()).filter(Boolean);
  if (!stts.length) throw new Error('At least one STT is required');
  let rows = null;
  if (args.sheetCsv) {
    rows = new Map();
    csvToObjects(fs.readFileSync(args.sheetCsv, 'utf8')).forEach(row => rows.set(String(row.STT || '').trim(), row));
  }

  const cachePath = imageCachePath(args.conversation);
  const context = {
    profile: binding.profile,
    key: binding.key,
    token: settings.token,
    sheetId: settings.sheetId,
    sheetName: settings.sheetName,
    rows,
    dryRun: args.dryRun,
    validateFirst: args.validateFirst,
    docDir: args.docDir,
    cachePath,
    imageCache: readImageCache(args.conversation),
  };
  const started = Date.now();
  const results = [];
  const queue = stts.slice();
  const worker = async () => {
    while (queue.length) {
      const stt = queue.shift();
      results.push(await publishOne(context, stt));
    }
  };
  await Promise.all(Array.from({length: Math.min(args.concurrency, stts.length)}, worker));
  results.sort((a, b) => stts.indexOf(String(a.stt)) - stts.indexOf(String(b.stt)));

  const output = {profile: binding.profile, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), results};
  const publishedLinks = args.dryRun ? [] : results.filter(item => item.status === 'published' && item.partUrl).map(item => ({stt: item.stt, link: item.partUrl}));
  if (publishedLinks.length) {
    if (settings.sheetWebhook && settings.sheetSecret) {
      const sheetWrite = await writeLinksViaWebhook(settings, publishedLinks);
      for (const item of sheetWrite.results) {
        const target = results.find(result => String(result.stt) === String(item.stt));
        if (!target) continue;
        target.linkWritten = Boolean(item.ok && item.verified);
        if (item.row != null) target.linkRow = item.row;
        if (item.code) target.linkWriteCode = item.code;
        if (item.error) target.linkWriteError = item.error;
      }
      output.sheetWrite = sheetWrite;
      if (!sheetWrite.ok) {
        const sheetWarning = 'Sheet webhook: ' + sheetWrite.errors.map(item => item.code || item.error).join(', ');
        output.warning = output.warning ? output.warning + ' | ' + sheetWarning : sheetWarning;
      }
    } else {
      output.sheetWrite = {mode: 'browser-dom', ok: false, reason: 'sheet_webhook or sheet_secret not configured', results: [], errors: []};
    }
  }
  const doctorFile = path.join(path.resolve(args.conversation), 'doctor-state.json');
  let doctor = null;
  try { doctor = JSON.parse(fs.readFileSync(doctorFile, 'utf8')); } catch { doctor = null; }
  if (!doctor || !doctor.ok || doctor.profile !== binding.profile || (settings.updatedAt && doctor.settingsUpdatedAt !== settings.updatedAt)) {
    const doctorWarning = 'Chưa chạy scripts/doctor.js cho cấu hình hiện tại. Chạy doctor trước khi dùng thật.';
    output.warning = output.warning ? output.warning + ' | ' + doctorWarning : doctorWarning;
  }
  const text = JSON.stringify(output, null, 2);
  if (args.json) fs.writeFileSync(args.json, text);
  console.log(text);
}

if (require.main === module) {
  main().catch(error => {
    console.error(JSON.stringify({status: 'failed', detail: error.message}));
    process.exit(1);
  });
}

module.exports = {parseCsv, csvToObjects, normalize, stripChapterPrefixes, matchViaPage, parseDocument, buildContent, hashPrompt, imageCachePath, readImageCache, rememberImageJob, IMAGE_JOB_TIMEOUT_MS, buildLinkUpdatePayload, verifyLinksViaGviz, writeLinksViaWebhook};
