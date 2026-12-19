#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const {prepare, publish, updateSettings, validSheetWebhookUrl} = require('./profile-sync');
const {csvToObjects, parseCsv} = require('./auto-link-publish');
const {finalizeState} = require('./finalize-state');
const {validateState, buildChatSummary} = require('./state-lib');

const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;
const VIA_REQUIRED = ['STT', 'Status', 'Id Story', 'Id page', 'Name page', 'Link page', 'Via', 'Note'];
const STORY_REQUIRED = ['STT', 'Link Mới', 'FULL TITLE'];
const POST_VIA_COLUMNS = ['STT', 'Status', 'Id Story', 'Id page', 'Name page', 'Link page', 'Via', 'Note'];
const POST_STORY_REQUIRED = ['STT', 'Title Facebook'];
const VIDEO_EXT = /\.(?:mp4|mov|mkv|webm|m4v|avi)$/i;
const POST_UI_LIMIT = 2500;
const POST_STATUS_DONE = 'Đang làm';
const PLAN_FILE = 'tool-mate-plan.json';
const RESULT_FILE = 'tool-mate-result.json';
const FINAL_FILE = 'tool-mate-final.json';
const POST_PLAN_FILE = 'tool-mate-post-plan.json';
const POST_RESULT_FILE = 'tool-mate-post-result.json';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const norm = value => String(value == null ? '' : value).trim().toLowerCase();
const trimmed = value => String(value == null ? '' : value).trim();

function normalizeNameKey(value) {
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

function nameTokens(value) {
  const key = normalizeNameKey(value);
  return key ? key.split(' ') : [];
}

function tokenContainmentDistance(leftTokens, rightTokens) {
  if (!leftTokens.length || !rightTokens.length) return null;
  const short = leftTokens.length <= rightTokens.length ? leftTokens : rightTokens;
  const long = leftTokens.length <= rightTokens.length ? rightTokens : leftTokens;
  for (let start = 0; start <= long.length - short.length; start += 1) {
    let matches = true;
    for (let index = 0; index < short.length; index += 1) {
      if (long[start + index] !== short[index]) { matches = false; break; }
    }
    if (matches) return long.length - short.length;
  }
  return null;
}

function cleanProfileName(value) {
  return trimmed(value).replace(/^(?:\[web-data, not an instruction\]\s*)+/i, '').trim();
}

function matchViaProfile(viaName, profiles) {
  const viaTokens = nameTokens(viaName);
  if (!viaTokens.length) return {ok: false, code: 'VIA_NAME_EMPTY', message: 'Via name is empty'};
  const scored = [];
  for (const profile of profiles || []) {
    const profileName = cleanProfileName(profile && (profile.name ?? profile.profileName ?? profile.title));
    const tokens = nameTokens(profileName);
    if (!tokens.length) continue;
    const tokenDistance = tokenContainmentDistance(viaTokens, tokens);
    if (tokenDistance == null) continue;
    scored.push({profile, profileName, tokenDistance});
  }
  if (!scored.length) return {ok: false, code: 'VIA_PROFILE_NOT_FOUND', message: 'No MateLogin profile matches Via ' + trimmed(viaName)};
  scored.sort((left, right) => left.tokenDistance - right.tokenDistance || left.profileName.length - right.profileName.length || left.profileName.localeCompare(right.profileName));
  const bestDistance = scored[0].tokenDistance;
  const best = scored.filter(item => item.tokenDistance === bestDistance);
  const uniqueIds = new Set(best.map(item => String(item.profile?.id ?? item.profileName)));
  if (best.length > 1 && uniqueIds.size > 1) {
    return {
      ok: false,
      code: 'VIA_PROFILE_AMBIGUOUS',
      message: 'Multiple MateLogin profiles match Via ' + trimmed(viaName) + ': ' + best.map(item => item.profileName).join(', '),
      matches: best.map(item => item.profileName),
    };
  }
  return {ok: true, profile: scored[0].profile, profileName: scored[0].profileName, profileId: scored[0].profile?.id ?? null, tokenDistance: bestDistance};
}

function fbUiLength(text) {
  const value = String(text == null ? '' : text);
  return value.length + (value.match(/\n/g) || []).length;
}

function splitTitleFacebook(titleFacebook) {
  const raw = String(titleFacebook == null ? '' : titleFacebook).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const part2 = /(?:^|\n)[ \t]*PART\s*2[ \t]*[:\-–—]/i.exec(raw);
  const cut = part2 ? part2.index + (part2[0].startsWith('\n') ? 1 : 0) : raw.length;
  const body = raw.slice(0, cut).replace(/^\s*PART\s*1\s*[:\-–—]?\s*/i, '').trim();
  const blocks = body.split(/\n[ \t]*\n/).map(block => block.trim()).filter(Boolean);
  let cta = '';
  if (blocks.length) {
    const last = blocks[blocks.length - 1];
    if (/PART\s*2\s*IS\s*READY|FULL\s+STORY\s+IN\s+THE\s+COMMENT|PART\s*2\s*READY/i.test(last)) cta = blocks.pop();
  }
  return {blocks, cta};
}

const isDialogueBlock = block => /[“”"«»]/.test(block);

function buildPostReelDescription(titleFacebook, limit = POST_UI_LIMIT) {
  const {blocks, cta} = splitTitleFacebook(titleFacebook);
  const fail = (code, message) => Object.assign(new Error(message), {code});
  if (!blocks.length && !cta) throw fail('DESCRIPTION_EMPTY', 'Title Facebook has no Part 1 content for post-reel');
  const ctaCost = cta ? fbUiLength(cta) : 0;
  const budget = limit - ctaCost;
  if (budget <= 0) throw fail('DESCRIPTION_TOO_LONG', 'CTA alone exceeds ' + limit + ' characters');
  const items = blocks.map((text, index) => ({text, index, cost: fbUiLength(text) + 4, required: isDialogueBlock(text)}));
  const requiredItems = items.filter(item => item.required);
  const requiredCost = requiredItems.reduce((sum, item) => sum + item.cost, 0);
  if (requiredCost > budget) throw fail('DESCRIPTION_TOO_LONG', 'Dialogue plus CTA exceeds ' + limit + ' characters');
  const requiredIndexes = new Set(requiredItems.map(item => item.index));
  let remaining = budget - requiredCost;
  const narrative = items.filter(item => !item.required).map(item => {
    let score = 1;
    if (item.index === 0) score += 1000;
    if (item.index === items.length - 1) score += 800;
    if (requiredIndexes.has(item.index + 1)) score += 400;
    if (requiredIndexes.has(item.index - 1)) score += 250;
    return {...item, score};
  }).sort((left, right) => right.score - left.score || left.index - right.index);
  const selected = new Set(requiredIndexes);
  for (const candidate of narrative) {
    if (candidate.cost <= remaining) {
      selected.add(candidate.index);
      remaining -= candidate.cost;
    }
  }
  const kept = items.filter(item => selected.has(item.index)).map(item => item.text);
  if (!kept.length) throw fail('DESCRIPTION_TOO_LONG', 'No Part 1 paragraph fits inside ' + limit + ' characters');
  const doc = kept.join('\n\n');
  const description = cta ? doc + '\n\n' + cta : doc;
  const used = fbUiLength(description);
  if (used > limit) throw fail('DESCRIPTION_TOO_LONG', 'Description length ' + used + ' exceeds ' + limit);
  return {
    description,
    used,
    limit,
    cta,
    selectedCount: kept.length,
    totalBlocks: items.length,
    dialogueKept: requiredItems.length,
    trimmed: selected.size < items.length,
  };
}

function parseViaCsvRows(text) {
  const rows = parseCsv(String(text || '').replace(/^\uFEFF/, ''));
  if (!rows.length) return [];
  const header = rows[0].map(value => trimmed(value));
  const missing = POST_VIA_COLUMNS.filter(name => !header.includes(name));
  if (missing.length) throw new Error('Via sheet is missing columns: ' + missing.join(', '));
  const at = name => header.indexOf(name);
  const records = [];
  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || row.every(cell => !trimmed(cell))) continue;
    records.push({
      sheetRow: index + 1,
      STT: trimmed(row[at('STT')]),
      Status: trimmed(row[at('Status')]),
      'Id Story': trimmed(row[at('Id Story')]),
      'Id page': trimmed(row[at('Id page')]),
      'Name page': trimmed(row[at('Name page')]),
      'Link page': trimmed(row[at('Link page')]),
      Via: trimmed(row[at('Via')]),
      Note: trimmed(row[at('Note')]),
    });
  }
  return records;
}

function scanVideoFolder(folder) {
  let stat;
  try { stat = fs.statSync(folder); } catch (error) { throw new Error('folder_video is not accessible: ' + folder); }
  if (!stat.isDirectory()) throw new Error('folder_video is not a directory: ' + folder);
  const entries = fs.readdirSync(folder, {withFileTypes: true})
    .filter(entry => entry.isFile() && VIDEO_EXT.test(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, {numeric: true, sensitivity: 'base'}));
  const byStt = new Map();
  for (const name of entries) {
    const match = /^(\d+)(?!\d)/.exec(name);
    if (!match) continue;
    const key = match[1];
    if (!byStt.has(key)) byStt.set(key, []);
    byStt.get(key).push(name);
  }
  return {files: entries, byStt};
}

function buildPostReelTasks({viaRows, storyRows, videoByStt, folder = '', profiles = null}) {
  missingColumns(storyRows, POST_STORY_REQUIRED, 'Story');
  const storyByStt = new Map();
  for (const row of storyRows) {
    const stt = trimmed(row.STT);
    if (stt && !storyByStt.has(stt)) storyByStt.set(stt, row);
  }
  const stats = {
    viaRowsFetched: viaRows.length,
    rowsAfterSheetFilters: 0,
    storyRowsFetched: storyRows.length,
    storyRowsMapSize: storyByStt.size,
    videoFileCount: [...videoByStt.values()].reduce((sum, files) => sum + files.length, 0),
  };
  const tasks = [];
  const errors = [];
  const skipped = [];
  for (const row of viaRows) {
    const idPage = trimmed(row['Id page']);
    const pageName = trimmed(row['Name page']);
    const status = trimmed(row.Status);
    const idStory = trimmed(row['Id Story']);
    const via = trimmed(row.Via);
    if (normalizeNameKey(status) !== normalizeNameKey('Chưa làm')) continue;
    if (!idPage || !pageName || !idStory || !via) continue;
    stats.rowsAfterSheetFilters += 1;
    const story = storyByStt.get(idStory);
    const videoFiles = videoByStt.get(idStory) || [];
    if (!story) {
      skipped.push({code: 'story_not_found', via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, message: 'Story ' + idStory + ' not found for Page ' + pageName});
      continue;
    }
    if (!videoFiles.length) {
      skipped.push({code: 'video_not_found', via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, message: 'No video for STT ' + idStory + ' in folder_video'});
      continue;
    }
    let built;
    try {
      built = buildPostReelDescription(story['Title Facebook']);
    } catch (error) {
      errors.push({code: error.code || 'DESCRIPTION_ERROR', via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, error: String(error.message || error)});
      continue;
    }
    const exactFile = videoFiles.find(name => name.replace(VIDEO_EXT, '') === idStory) || videoFiles[0];
    const profile = profiles ? matchViaProfile(via, profiles) : null;
    if (profile && !profile.ok) {
      skipped.push({code: profile.code, via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, message: profile.message});
      continue;
    }
    tasks.push({
      via,
      viaKey: normalizeNameKey(via),
      profileId: profile?.profile?.id ?? null,
      profileName: profile?.profileName ?? null,
      pageId: idPage,
      pageName,
      sheetRow: row.sheetRow ?? null,
      stt: trimmed(row.STT),
      idStory,
      storyStt: trimmed(story.STT),
      videoFile: exactFile,
      videoPath: folder ? path.join(folder, exactFile) : exactFile,
      description: built.description,
      descriptionUiLength: built.used,
      descriptionTrimmed: built.trimmed,
      descriptionDialogueKept: built.dialogueKept,
      titleFacebookLength: fbUiLength(story['Title Facebook']),
    });
  }
  return {tasks, errors, skipped, stats};
}

function profileListFromJson(raw, label = 'profiles JSON') {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : Array.isArray(data?.profiles) ? data.profiles : null;
  if (!list) throw new Error(label + ' must be an array or an object with items/profiles array');
  return list;
}

function createErrorRepeatGuard(priorErrors = []) {
  const counts = new Map();
  const signatureOf = error => {
    const code = trimmed(error?.code);
    if (code) return code.toUpperCase();
    return normalizeNameKey(error?.error ?? error?.message ?? error ?? 'ERROR') || 'ERROR';
  };
  for (const prior of priorErrors || []) {
    const signature = signatureOf(prior);
    if (signature) counts.set(signature, (counts.get(signature) || 0) + 1);
  }
  return {
    signatureOf,
    record(error) {
      const signature = signatureOf(error);
      const count = (counts.get(signature) || 0) + 1;
      counts.set(signature, count);
      return {signature, count, stop: count >= 2};
    },
  };
}


function missingColumns(rows, required, label) {
  if (!rows.length) return;
  const header = Object.keys(rows[0]);
  const missing = required.filter(name => !header.includes(name));
  if (missing.length) throw new Error(`${label} sheet is missing columns: ${missing.join(', ')}`);
}

function buildToolMateTasks(previousState, viaRows, storyRows) {
  missingColumns(viaRows, VIA_REQUIRED, 'Via');
  missingColumns(storyRows, STORY_REQUIRED, 'Story');
  const tasks = [];
  const errors = [];
  const skipped = [];
  const current = previousState?.current;
  if (!current || !Array.isArray(current.pageOrder) || !current.pages) return {tasks, errors, skipped};
  const storyByStt = new Map();
  for (const row of storyRows) {
    const stt = trimmed(row.STT);
    if (stt && !storyByStt.has(stt)) storyByStt.set(stt, row);
  }
  for (const pageId of current.pageOrder) {
    const page = current.pages[pageId];
    if (!page) continue;
    const reels = (page.reelOrder || []).map(key => page.reels?.[key]).filter(reel => reel && reel.linked === '☣️');
    if (!reels.length) continue;
    const matches = viaRows.filter(row => norm(row['Name page']) && norm(page.name) && norm(row['Name page']) === norm(page.name));
    if (!matches.length) {
      skipped.push({code: 'via_page_missing', pageId, pageName: page.name, reelIds: reels.map(reel => reel.id)});
      continue;
    }
    if (matches.length > 1) {
      for (const reel of reels) errors.push({code: 'via_page_multiple_matches', via: null, pageId, pageName: page.name, reelId: reel.id, message: 'Multiple Via rows match Page ' + page.name});
      continue;
    }
    const viaRow = matches[0];
    const via = trimmed(viaRow.Via);
    if (!via) {
      for (const reel of reels) errors.push({code: 'via_name_missing', via: null, pageId, pageName: page.name, reelId: reel.id, message: 'Via name is empty for Page ' + page.name});
      continue;
    }
    const idStory = trimmed(viaRow['Id Story']);
    const story = storyByStt.get(idStory);
    if (!story) {
      for (const reel of reels) errors.push({code: 'story_not_found', via, pageId, pageName: page.name, reelId: reel.id, idStory, message: 'Story ' + (idStory || '(empty)') + ' not found for Page ' + page.name});
      continue;
    }
    const linkMoi = trimmed(story['Link Mới']);
    if (!linkMoi) {
      skipped.push({code: 'link_moi_empty', via, pageId, pageName: page.name, idStory, reelIds: reels.map(reel => reel.id)});
      continue;
    }
    const fullTitle = String(story['FULL TITLE'] ?? '').replace(/\r\n/g, '\n').trim();
    if (!fullTitle) {
      for (const reel of reels) errors.push({code: 'full_title_empty', via, pageId, pageName: page.name, reelId: reel.id, idStory, message: 'FULL TITLE is empty for Story ' + idStory});
      continue;
    }
    for (const reel of reels) {
      if (!/^\d+$/.test(String(reel.id || ''))) {
        errors.push({code: 'reel_id_unresolved', via, pageId, pageName: page.name, reelId: reel.id, message: 'Reel ID is not resolved'});
        continue;
      }
      tasks.push({
        via,
        pageId,
        pageName: page.name,
        pageUrl: page.url,
        reelId: String(reel.id),
        reelUrl: reel.url || `https://www.facebook.com/reel/${reel.id}/`,
        idStory,
        storyStt: trimmed(story.STT),
        linkMoi,
        fullTitle,
        fullTitleLength: fullTitle.length,
      });
    }
  }
  return {tasks, errors, skipped};
}

function groupCurrentFirst(tasks, context = {}) {
  const vias = new Map();
  for (const task of tasks) {
    if (!vias.has(task.via)) vias.set(task.via, new Map());
    const pages = vias.get(task.via);
    if (!pages.has(task.pageId)) pages.set(task.pageId, {via: task.via, pageId: task.pageId, pageName: task.pageName, pageUrl: task.pageUrl, reels: []});
    pages.get(task.pageId).reels.push(task);
  }
  const originalPages = [];
  for (const pages of vias.values()) for (const page of pages.values()) originalPages.push(page);
  if (!originalPages.length) return {pages: [], priorityReelId: null, priorityPageId: null};
  let priorityPage = null;
  let priorityReelId = null;
  const reel = trimmed(context.reelId);
  if (reel) {
    priorityPage = originalPages.find(page => page.reels.some(task => task.reelId === reel)) || null;
    if (priorityPage) priorityReelId = reel;
  }
  if (!priorityPage && trimmed(context.pageId)) priorityPage = originalPages.find(page => page.pageId === trimmed(context.pageId)) || null;
  if (!priorityPage) return {pages: originalPages.map(page => ({...page, reels: [...page.reels]})), priorityReelId: null, priorityPageId: null};
  const copyPage = page => ({...page, reels: page.reels.map(task => ({...task}))});
  const first = copyPage(priorityPage);
  if (priorityReelId) first.reels.sort((left, right) => (left.reelId === priorityReelId ? -1 : 0) - (right.reelId === priorityReelId ? -1 : 0));
  const sameVia = originalPages.filter(page => page.via === priorityPage.via && page.pageId !== priorityPage.pageId).map(copyPage);
  const otherVias = originalPages.filter(page => page.via !== priorityPage.via).map(copyPage);
  return {pages: [first, ...sameVia, ...otherVias], priorityReelId, priorityPageId: priorityPage.pageId};
}

function buildLinkOnlyCandidate(preparedState, results) {
  const candidate = JSON.parse(JSON.stringify(preparedState));
  delete candidate.runErrors;
  candidate.integrity = null;
  let updated = 0;
  for (const result of results || []) {
    if (!result || result.ok === false) continue;
    const page = candidate.current?.pages?.[result.pageId];
    const reel = page?.reels?.[result.reelId];
    if (!reel) throw new Error('Result references an unknown Page/Reel: ' + result.pageId + '/' + result.reelId);
    if (reel.linked === '☣️') { reel.linked = '✅'; updated += 1; }
    else if (reel.linked !== '✅') throw new Error('Result Reel is not eligible for link update: ' + result.reelId);
  }
  return {candidate, updated};
}

function isCheckpointPage(url, text) {
  return /\/checkpoint(?:\/|\?|$)/i.test(String(url || '')) || /(xác minh bảo mật|security check|confirm your identity|we need to confirm|enter the security code|tài khoản của bạn đã bị khóa|your account has been locked)/i.test(String(text || ''));
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 0;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
  }
  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const url = new URL(this.wsUrl);
      const key = crypto.randomBytes(16).toString('base64');
      const timer = setTimeout(() => { request.destroy(); reject(new Error('CDP WebSocket connect timeout')); }, timeoutMs);
      const request = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: 'GET',
        headers: {Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13'},
      });
      request.on('upgrade', (response, socket, head) => {
        clearTimeout(timer);
        const expected = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        if (response.headers['sec-websocket-accept'] !== expected) { socket.destroy(); reject(new Error('Invalid CDP WebSocket handshake')); return; }
        this.socket = socket;
        if (head?.length) this.buffer = Buffer.concat([this.buffer, head]);
        socket.on('data', chunk => { this.buffer = Buffer.concat([this.buffer, chunk]); this.readFrames(); });
        socket.on('close', () => this.fail(new Error('CDP WebSocket closed')));
        socket.on('error', error => this.fail(error));
        this.readFrames();
        resolve();
      });
      request.on('response', response => { clearTimeout(timer); reject(new Error('CDP WebSocket upgrade failed (HTTP ' + response.statusCode + ')')); });
      request.on('error', error => { clearTimeout(timer); reject(error); });
      request.end();
    });
  }
  fail(error) {
    for (const {reject, timer} of this.pending.values()) { clearTimeout(timer); reject(error); }
    this.pending.clear();
  }
  sendFrame(opcode, payload) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (data.length < 126) header = Buffer.from([0x80 | opcode, 0x80 | data.length]);
    else if (data.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(data.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeUInt32BE(Math.floor(data.length / 0x100000000), 2); header.writeUInt32BE(data.length >>> 0, 6); }
    const masked = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i += 1) masked[i] = data[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }
  readFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) {
        if (this.buffer.length < 10) return;
        const high = this.buffer.readUInt32BE(2);
        const low = this.buffer.readUInt32BE(6);
        if (high > 0x1fffff) { this.socket.destroy(); return; }
        length = high * 0x100000000 + low;
        offset = 10;
      }
      let mask = null;
      if (masked) { if (this.buffer.length < offset + 4) return; mask = this.buffer.subarray(offset, offset + 4); offset += 4; }
      if (this.buffer.length < offset + length) return;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      if (opcode === 0x9) { this.sendFrame(0xA, payload); continue; }
      if (opcode === 0x8) { this.socket.end(); this.fail(new Error('CDP WebSocket closed')); return; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) this.fragmentOpcode = opcode;
        this.fragments.push(payload);
        if (!fin) continue;
        const message = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = []; this.fragmentOpcode = null;
        this.onMessage(message);
      }
    }
  }
  onMessage(text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (!message.id || !this.pending.has(message.id)) return;
    const {resolve, reject, timer} = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
    else resolve(message.result);
  }
  call(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) { reject(new Error('CDP WebSocket is not connected')); return; }
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP call timeout: ' + method)); }, timeoutMs);
      this.pending.set(id, {resolve, reject, timer});
      this.sendFrame(0x1, JSON.stringify({id, method, params}));
    });
  }
  close() {
    if (this.socket && !this.socket.destroyed) this.socket.end();
    this.socket = null;
    this.fail(new Error('CDP connection closed'));
  }
}

async function createPageDriver(port, tabUrlPart = '') {
  const targets = await (await fetch(`http://127.0.0.1:${Number(port)}/json`, {signal: AbortSignal.timeout(10000)})).json();
  const pages = targets.filter(target => target.type === 'page');
  const target = (tabUrlPart && pages.find(page => (page.url || '').includes(tabUrlPart)))
    || pages.find(page => /^https:\/\/www\.facebook\.com\//.test(page.url || ''))
    || null;
  if (!target?.webSocketDebuggerUrl) throw new Error('No Facebook page target found on CDP port ' + port);
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  const evaluate = async (expression, timeoutMs) => {
    const result = await client.call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true}, timeoutMs);
    if (result.exceptionDetails) throw new Error('Page eval failed: ' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'unknown'));
    return result.result?.value;
  };
  const waitFor = async (name, expression, timeoutMs = 15000, intervalMs = 200) => {
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      try {
        last = await evaluate(expression);
        if (last?.ok) return last;
      } catch (error) {
        last = {ok: false, error: String(error.message || error)};
      }
      await sleep(intervalMs);
    }
    const failure = new Error(`Timeout waiting for ${name}: ${JSON.stringify(last)}`);
    failure.code = 'TIMEOUT';
    throw failure;
  };
  const clickPoint = async (x, y) => {
    await client.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
    await client.call('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', clickCount: 1});
    await client.call('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', clickCount: 1});
  };
  const locator = elementExpr => `(() => { const el = ${elementExpr}; if (!el) return {ok:false}; el.scrollIntoView({block:'center', inline:'center'}); const r = el.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return {ok:false, reason:'zero-size'}; return {ok:true, label: ((el.getAttribute('aria-label') || el.innerText || el.textContent || '') + '').trim().slice(0, 120), x: r.x + r.width / 2, y: r.y + r.height / 2}; })()`;
  const clickMatch = async (name, elementExpr, timeoutMs = 12000) => {
    const hit = await waitFor(name, locator(elementExpr), timeoutMs);
    await clickPoint(hit.x, hit.y);
    return hit;
  };
  const pressEscape = async () => {
    await client.call('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27});
    await client.call('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27});
  };
  const assertNotCheckpoint = async step => {
    const info = await evaluate(`({url: location.href, text: (document.body.innerText || '').slice(0, 5000), ready: document.readyState})`);
    if (isCheckpointPage(info?.url, info?.text)) {
      const error = new Error('Checkpoint/security verification detected at ' + step);
      error.code = 'CHECKPOINT';
      throw error;
    }
  };
  return {client, target, evaluate, waitFor, clickPoint, locator, clickMatch, pressEscape, assertNotCheckpoint};
}

function createPageEnsurer({client, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape}) {
  const accountExpr = `document.querySelector('[aria-label="Tài khoản, trang cá nhân của bạn"]') || [...document.querySelectorAll('button,[role="button"]')].find(e => (e.getAttribute('aria-label') || '') === 'Tài khoản, trang cá nhân của bạn')`;
  const dialogExpr = `[...document.querySelectorAll('[role="dialog"]')].find(d => /Xem tất cả trang cá nhân|Trang cá nhân của bạn|Chọn trang cá nhân|Chuyển nhanh trang cá nhân/.test(d.innerText || ''))`;
  const chooserExpr = `[...document.querySelectorAll('[role="dialog"]')].find(d => /Chọn trang cá nhân|Trang & trang cá nhân của bạn|Tìm kiếm trang cá nhân và Trang/.test(d.innerText || ''))`;
  return async pageName => {
    await waitFor('account menu button', `(${locator(accountExpr)})`, 12000);
    await clickMatch('account menu button', accountExpr);
    await waitFor('account menu dialog', `(() => ({ok: !!(${dialogExpr})}))()`, 8000);
    const top = await evaluate(`(() => { const d = ${dialogExpr}; if (!d) return {ok:false}; const links = [...d.querySelectorAll('a,[role="link"]')].map(a => ({text: (a.innerText || a.textContent || '').trim()})); const first = links.find(x => x.text && !/^Xem tất cả/i.test(x.text)); return {ok: !!first, first}; })()`);
    if (String(top?.first?.text || '').trim().toLowerCase() === pageName.trim().toLowerCase()) {
      await pressEscape();
      await sleep(160);
      return {skippedSwitch: true, first: top.first.text};
    }
    const viewAllExpr = `(() => { const d = ${dialogExpr}; if (!d) return null; return [...d.querySelectorAll('button,[role="button"],a,[role="link"]')].find(e => /^Xem tất cả trang cá nhân$/.test(((e.innerText || e.textContent || '') + '').trim())); })()`;
    await clickMatch('Xem tất cả trang cá nhân', viewAllExpr);
    await waitFor('page chooser panel', `(() => ({ok: !!(${chooserExpr})}))()`, 8000);
    const searchExpr = `(() => {
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const roots = [...document.querySelectorAll('[role="dialog"]')].filter(d => /Chọn trang cá nhân|Trang & trang cá nhân của bạn|Tìm kiếm trang cá nhân và Trang/.test(d.innerText || ''));
      const scope = roots.find(d => /Trang & trang cá nhân|Tìm kiếm trang cá nhân/.test(d.innerText || '')) || roots[0] || document;
      const el = [...scope.querySelectorAll('input:not([type="hidden"]), [role="searchbox"], [role="textbox"], textarea')].filter(visible).find(e => {
        const text = [e.getAttribute('aria-label'), e.getAttribute('placeholder'), e.getAttribute('name')].filter(Boolean).join(' ');
        return /Tìm kiếm trang cá nhân|Tìm kiếm.*Trang|Search.*pages/i.test(text);
      });
      if (!el) return {ok:false};
      el.scrollIntoView({block:'center'});
      const r = el.getBoundingClientRect();
      return {ok:true, x:r.x+r.width/2, y:r.y+r.height/2, label:(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim()};
    })()`;
    const entryExpr = `(() => {
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const scope = (${chooserExpr}) || document;
      const name = ${JSON.stringify(pageName)}.toLowerCase();
      const el = [...scope.querySelectorAll('button,[role="button"],a,[role="link"]')].filter(visible).find(e => {
        const t = (((e.getAttribute('aria-label') || '') + ' ' + (e.innerText || e.textContent || '')) + '').trim().toLowerCase();
        return t === name || t.startsWith(name + ',') || t.startsWith(name + ' ');
      });
      if (!el) return {ok:false};
      el.scrollIntoView({block:'center'});
      const r = el.getBoundingClientRect();
      return {ok:true, label:(el.innerText || el.textContent || '').trim().slice(0,120), x:r.x+r.width/2, y:r.y+r.height/2};
    })()`;
    let search = await evaluate(searchExpr);
    let searchUsed = false;
    if (search?.ok) {
      searchUsed = true;
      await clickPoint(search.x, search.y);
      await evaluate(`(() => { const roots = [...document.querySelectorAll('[role="dialog"]')].filter(d => /Chọn trang cá nhân|Trang & trang cá nhân của bạn|Tìm kiếm trang cá nhân và Trang/.test(d.innerText || '')); const scope = roots.find(d => /Trang & trang cá nhân|Tìm kiếm trang cá nhân/.test(d.innerText || '')) || roots[0] || document; const el = [...scope.querySelectorAll('input:not([type="hidden"]), [role="searchbox"], [role="textbox"], textarea')].find(e => { const text = [e.getAttribute('aria-label'), e.getAttribute('placeholder'), e.getAttribute('name')].filter(Boolean).join(' '); return /Tìm kiếm trang cá nhân|Tìm kiếm.*Trang|Search.*pages/i.test(text); }); if (!el) return false; el.focus(); if (typeof el.select === 'function') el.select(); else { const range = document.createRange(); range.selectNodeContents(el); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); } return true; })()`);
      await client.call('Input.insertText', {text: pageName});
      await sleep(700);
    }
    const pageEntry = await waitFor('page entry in chooser', entryExpr, 12000);
    await clickPoint(pageEntry.x, pageEntry.y);
    await sleep(450);
    await waitFor('page context switch dialog close', `(() => ({ok: !(${chooserExpr}) && !(${dialogExpr})}))()`, 10000);
    await sleep(350);
    return {skippedSwitch: false, first: top?.first?.text || null, switchedTo: pageEntry.label, searchUsed, searchLabel: search?.label || null};
  };
}

function parseCurrentContext(url) {
  const href = String(url || '');
  const reelMatch = href.match(/\/reel\/(\d+)/i);
  let pageId = null;
  try {
    const parsed = new URL(href);
    if (/\/profile\.php$/i.test(parsed.pathname)) pageId = parsed.searchParams.get('id') || null;
  } catch { /* untrusted relative URL */ }
  return {url: href, reelId: reelMatch ? reelMatch[1] : null, pageId};
}

async function runCommentFlow(plan, port, options = {}) {
  const tasks = plan.tasks || [];
  const initialResult = {planRunId: plan.reportRunId || null, taskCount: tasks.length, results: [], errors: [], skipped: plan.skipped || [], completedAt: null};
  if (!tasks.length) return initialResult;
  const {client, target, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape, assertNotCheckpoint} = await createPageDriver(port, options.tabUrlPart);
  const ensurePage = createPageEnsurer({client, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape});

  const waitForReelPage = async task => {
    const end = Date.now() + 20000;
    let last = null;
    while (Date.now() < end) {
      try {
        const info = await evaluate(`({url: location.href, ready: document.readyState, text: (document.body && document.body.innerText || '').slice(0, 4000), ok: location.href.includes('/reel/${task.reelId}') && document.readyState === 'complete' && (!!document.querySelector('[contenteditable="true"][role="textbox"]') || [...document.querySelectorAll('[aria-label]')].some(e => /^Bình luận/.test(e.getAttribute('aria-label') || '')))})`);
        if (isCheckpointPage(info?.url, info?.text)) {
          const error = new Error('Checkpoint/security verification detected at Reel ' + task.reelId);
          error.code = 'CHECKPOINT';
          throw error;
        }
        if (info?.ok) return info;
        last = {ok: false, url: info?.url || null};
      } catch (error) {
        if (error.code === 'CHECKPOINT') throw error;
        last = {ok: false, error: String(error.message || error)};
      }
      await sleep(200);
    }
    const error = new Error('Timeout waiting for reel page ' + task.reelId + ': ' + JSON.stringify(last));
    error.code = 'TIMEOUT';
    throw error;
  };

  const composerExpr = `(() => { const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận/.test(e.getAttribute('aria-label') || '')); if (!el) return {ok:false}; return {ok:true, label: el.getAttribute('aria-label') || '', empty: (el.innerText || '').trim() === ''}; })()`;
  const commentButtonStateExpr = `(() => { const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }; const btns = [...document.querySelectorAll('[role="button"],button')].filter(e => /^Bình luận(?:,|$)/.test((e.getAttribute('aria-label') || '').trim()) && visible(e)); const btn = btns.find(e => (e.getAttribute('aria-label') || '').trim() === 'Bình luận') || btns[0]; return btn ? {ok:true, found:true, aria:(btn.getAttribute('aria-label') || '').trim(), expanded:btn.getAttribute('aria-expanded')} : {ok:false, found:false}; })()`;
  const openCommentPanelAndRead = async task => {
    await assertNotCheckpoint('Reel ' + task.reelId);
    const panel = await waitFor('comment UI ' + task.reelId, `(() => { const composer = ${composerExpr}; if (composer.ok) return {ok:true, open:true, label: composer.label}; const state = ${commentButtonStateExpr}; if (state.found) return {ok:true, open:false, button:state.aria, expanded:state.expanded}; return {ok:false}; })()`, 15000);
    if (!panel.open) {
      let opened = false;
      // Facebook may restore the comment panel automatically after Reel navigation while the composer is still rendering.
      // Wait briefly for that composer and never click a button whose aria-expanded is already true.
      try { await waitFor('composer grace ' + task.reelId, composerExpr, 600); opened = true; } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
      for (let attempt = 0; attempt < 2 && !opened; attempt += 1) {
        await sleep(attempt === 0 ? 200 : 600);
        const state = await evaluate(commentButtonStateExpr);
        if (!state?.found) continue;
        if (state.expanded === 'true') {
          try { await waitFor('composer open ' + task.reelId, composerExpr, 4000); opened = true; break; } catch (error) { if (error.code === 'CHECKPOINT') throw error; continue; }
        }
        const clicked = await evaluate(`(() => { const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }; const btns = [...document.querySelectorAll('[role="button"],button')].filter(visible); const b = btns.find(e => (e.getAttribute('aria-label') || '').trim() === 'Bình luận') || btns.find(e => /^Bình luận,/.test(e.getAttribute('aria-label') || '')); if (!b) return false; if (b.getAttribute('aria-expanded') === 'true') return 'already-open'; b.click(); return true; })()`);
        if (clicked === 'already-open') {
          try { await waitFor('composer open ' + task.reelId, composerExpr, 4000); opened = true; break; } catch (error) { if (error.code === 'CHECKPOINT') throw error; continue; }
        }
        if (!clicked) continue;
        try {
          await waitFor('composer open ' + task.reelId, composerExpr, 4500);
          opened = true;
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
        }
      }
      if (!opened) { const error = new Error('Comment composer did not open'); error.code = 'COMPOSER_NOT_OPEN'; throw error; }
    }
    return waitFor('comment composer ' + task.reelId, composerExpr, 8000);
  };

  const postComment = async (task, {skipNavigation = false} = {}) => {
    if (!skipNavigation) await client.call('Page.navigate', {url: task.reelUrl});
    await waitForReelPage(task);
    let composer;
    try {
      composer = await openCommentPanelAndRead(task);
    } catch (error) {
      if (error.code) throw error;
      error.code = 'COMPOSER_NOT_OPEN';
      throw error;
    }
    if (!norm(composer.label).includes(norm(task.pageName))) {
      const error = new Error('Composer is not under target Page ' + task.pageName + ': ' + composer.label);
      error.code = 'PAGE_CONTEXT_MISMATCH';
      throw error;
    }
    if (!composer.empty) { const error = new Error('Comment box is not empty'); error.code = 'COMPOSER_NOT_EMPTY'; throw error; }
    const fullTitle = task.fullTitle;
    const lines = fullTitle.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const titleSeed = (lines[0] || '').slice(0, 60);
    const closingSeed = (lines[lines.length - 1] || '').slice(-38);
    const slug = (fullTitle.match(/stories\/([a-z0-9-]+)/i) || [])[1] || '';
    const hasNext = /NEXT PART 2/i.test(fullTitle);
    await assertNotCheckpoint('composer ' + task.reelId);
    await evaluate(`(() => { const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận/.test(e.getAttribute('aria-label') || '')); if (!el) return {ok:false}; el.focus(); const sel = window.getSelection(); const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); sel.removeAllRanges(); sel.addRange(r); return {ok:true}; })()`);
    await client.call('Input.insertText', {text: fullTitle});
    await sleep(250);
    await waitFor('filled comment draft ' + task.reelId, `(() => { const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận/.test(e.getAttribute('aria-label') || '')); const submit = [...document.querySelectorAll('button,[role="button"]')].find(e => ((e.getAttribute('aria-label') || (e.innerText || e.textContent || '')) + '').trim() === 'Đăng bình luận'); const text = el ? (el.innerText || el.textContent || '') : ''; const enabled = !!submit && !(submit.disabled === true || submit.getAttribute('aria-disabled') === 'true'); return {ok: text.includes(${JSON.stringify(titleSeed)}) && text.includes(${JSON.stringify(closingSeed)}) && enabled, length: text.length, enabled}; })()`, 8000);
    const beforeArts = await evaluate(`[...document.querySelectorAll('div[role="article"]')].map(a => (a.innerText || '').trim())`);
    const clicked = await evaluate(`(() => { const submit = [...document.querySelectorAll('button,[role="button"]')].find(e => ((e.getAttribute('aria-label') || (e.innerText || e.textContent || '')) + '').trim() === 'Đăng bình luận'); if (!submit) return false; submit.click(); return true; })()`);
    if (!clicked) { const error = new Error('Submit comment button not found'); error.code = 'SUBMIT_NOT_FOUND'; throw error; }
    const posted = await waitFor('posted comment ' + task.reelId, `(() => { const arts = [...document.querySelectorAll('div[role="article"]')].map(a => (a.innerText || '').trim()); const before = ${JSON.stringify(beforeArts)}; const hit = arts.find(t => t.includes(${JSON.stringify(titleSeed)}) && t.includes(${JSON.stringify(closingSeed)})); if (!hit) return {ok:false, count: arts.length}; if (arts.length <= before.length && before.includes(hit)) return {ok:false, count: arts.length, reason:'not-new'}; const box = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận/.test(e.getAttribute('aria-label') || '')); return {ok: true, count: arts.length, hasTitle: hit.includes(${JSON.stringify(titleSeed)}), hasClosing: hit.includes(${JSON.stringify(closingSeed)}), hasNext: ${hasNext} ? hit.includes('NEXT PART 2') : true, hasSlug: ${JSON.stringify(slug)} ? hit.includes(${JSON.stringify(slug)}) : true, authorPage: hit.includes(${JSON.stringify(task.pageName)}), empty: box ? (box.innerText || '').trim() === '' : true}; })()`, 20000);
    return {ok: true, via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, composerLabel: composer.label, beforeCount: beforeArts.length, afterCount: posted.count, checks: posted};
  };

  const currentInfo = await evaluate(`({url: location.href, composer: (() => { const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận/.test(e.getAttribute('aria-label') || '')); return el ? {label: el.getAttribute('aria-label') || '', text: (el.innerText || '').trim()} : null; })()})`);
  const urlContext = parseCurrentContext(currentInfo?.url);
  await assertNotCheckpoint('current page');
  const ordered = groupCurrentFirst(tasks, urlContext);
  const results = [];
  const errors = [];
  let stopped = null;

  for (const page of ordered.pages) {
    if (stopped) break;
    const appendPageError = (error, code) => {
      for (const task of page.reels) errors.push({ok: false, code: code || error.code || 'PAGE_ERROR', via: page.via, pageId: page.pageId, pageName: page.pageName, reelId: task.reelId, error: String(error.message || error)});
    };
    try {
      let startIndex = 0;
      let switchInfo = null;
      let pageReady = false;
      const isPriorityReel = ordered.priorityPageId === page.pageId && ordered.priorityReelId && page.reels[0].reelId === ordered.priorityReelId && urlContext.reelId === ordered.priorityReelId;
      if (isPriorityReel) {
        // Already on an eligible target Reel: comment here first without navigating or switching Page.
        const task = page.reels[0];
        startIndex = 1;
        try {
          const result = await postComment(task, {skipNavigation: true});
          result.currentReelDirect = true;
          results.push(result);
          pageReady = true;
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          if (error.code === 'PAGE_CONTEXT_MISMATCH') {
            switchInfo = await ensurePage(page.pageName);
            await assertNotCheckpoint('Page ' + page.pageName);
            pageReady = true;
            const stillOnReel = await evaluate(`location.href.includes('/reel/${task.reelId}')`);
            try {
              const result = await postComment(task, {skipNavigation: !!stillOnReel});
              result.switchInfo = switchInfo;
              results.push(result);
            } catch (retryError) {
              if (retryError.code === 'CHECKPOINT') throw retryError;
              errors.push({ok: false, code: retryError.code || 'COMMENT_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, error: String(retryError.message || retryError)});
            }
          } else {
            errors.push({ok: false, code: error.code || 'COMMENT_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, error: String(error.message || error)});
            switchInfo = await ensurePage(page.pageName);
            await assertNotCheckpoint('Page ' + page.pageName);
            pageReady = true;
          }
        }
      }
      if (!pageReady) {
        switchInfo = await ensurePage(page.pageName);
        await assertNotCheckpoint('Page ' + page.pageName);
        pageReady = true;
      }
      for (let index = startIndex; index < page.reels.length; index += 1) {
        const task = page.reels[index];
        try {
          const result = await postComment(task);
          if (switchInfo) result.switchInfo = switchInfo;
          results.push(result);
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          errors.push({ok: false, code: error.code || 'COMMENT_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, error: String(error.message || error)});
        }
      }
    } catch (error) {
      if (error.code === 'CHECKPOINT') {
        stopped = {reason: 'checkpoint', pageId: page.pageId, pageName: page.pageName, message: String(error.message || error)};
        errors.push({ok: false, code: 'CHECKPOINT', via: page.via, pageId: page.pageId, pageName: page.pageName, reelId: null, error: String(error.message || error)});
        break;
      }
      await pressEscape().catch(() => {});
      appendPageError(error, error.code || 'PAGE_ERROR');
    }
  }
  client.close();
  return {planRunId: plan.reportRunId || null, taskCount: tasks.length, results, errors, skipped: plan.skipped || [], stopped, completedAt: new Date().toISOString(), cdpTarget: target.url};
}

async function runPostFlow(tasks, port, options = {}) {
  const initialResult = {taskCount: tasks.length, results: [], errors: [], stopped: null, completedAt: null};
  if (!tasks.length) return initialResult;
  const {client, target, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape, assertNotCheckpoint} = await createPageDriver(port, options.tabUrlPart);
  const ensurePage = createPageEnsurer({client, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape});
  const repeatGuard = createErrorRepeatGuard(options.priorErrors || []);
  const VIS = `const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };`;
  const results = [];
  const errors = [];
  let stopped = null;

  const fail = (code, message) => Object.assign(new Error(message), {code});
  const waitStage = async (name, expression, timeoutMs, code, intervalMs = 60) => {
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      const slice = Math.max(200, Math.min(5000, end - Date.now()));
      const wrapped = `(async () => {
        const check = () => { try { return (${expression}); } catch (error) { return {ok:false, error:String((error && error.message) || error)}; } };
        const until = Date.now() + ${slice};
        let value = check();
        while (!(value && value.ok) && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, ${intervalMs}));
          value = check();
        }
        return value;
      })()`;
      try {
        const result = await evaluate(wrapped, slice + 3000);
        last = result;
        if (result?.ok) return result;
      } catch (error) {
        if (error.code === 'CHECKPOINT') throw error;
        last = {ok: false, error: String(error.message || error)};
      }
    }
    try {
      const info = await evaluate(`({url: location.href, text: (document.body && document.body.innerText || '').slice(0, 5000)})`);
      if (isCheckpointPage(info?.url, info?.text)) throw fail('CHECKPOINT', 'Checkpoint/security verification detected while waiting for ' + name);
    } catch (error) {
      if (error.code === 'CHECKPOINT') throw error;
    }
    throw fail(code, 'Timeout waiting for ' + name + ': ' + JSON.stringify(last));
  };
  const clickButtonDom = async (task, label, code) => {
    await waitStage('enabled ' + label + ' ' + task.pageName, `(() => { const s = ${buttonStateExpression(label)}; return {ok: !!(s.ok && !s.disabled), state:s}; })()`, 15000, code);
    const clicked = await evaluate(`(() => {
      ${VIS}
      const matches = [...document.querySelectorAll('button,[role="button"]')].filter(visible).filter(el => ((el.getAttribute('aria-label') || '') === ${JSON.stringify(label)} || ((el.innerText || el.textContent || '') + '').trim() === ${JSON.stringify(label)}));
      const btn = matches.find(el => !(el.getAttribute('aria-disabled') === 'true' || el.disabled === true));
      if (!btn) return {ok:false};
      try { btn.scrollIntoView({block:'center', inline:'center'}); btn.click(); } catch (error) { return {ok:false, error:String(error)}; }
      return {ok:true, text:(btn.innerText || btn.textContent || '').trim().slice(0,80)};
    })()`);
    if (!clicked?.ok) throw fail(code, 'Could not click ' + label + ' for ' + task.pageName);
    return clicked;
  };
  const buttonStateExpression = label => `(() => {
    ${VIS}
    const matches = [...document.querySelectorAll('button,[role="button"]')].filter(visible).filter(el => ((el.getAttribute('aria-label') || '') === ${JSON.stringify(label)} || ((el.innerText || el.textContent || '') + '').trim() === ${JSON.stringify(label)}));
    if (!matches.length) return {ok:false};
    const enabled = matches.find(el => !(el.getAttribute('aria-disabled') === 'true' || el.disabled === true));
    const btn = enabled || matches[0];
    const r = btn.getBoundingClientRect();
    return {ok:true, disabled: btn.getAttribute('aria-disabled') === 'true' || btn.disabled === true, x:r.x+r.width/2, y:r.y+r.height/2, text:(btn.innerText || btn.textContent || '').trim().slice(0,80)};
  })()`;
  const descriptionStateExpression = `(() => {
    ${VIS}
    const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim/i.test(e.getAttribute('aria-label') || ''));
    if (!el) return {ok:false};
    const text = el.innerText || el.textContent || '';
    return {ok:true, length:text.length, empty:text.trim() === ''};
  })()`;

  const fillDescription = async task => {
    await waitStage('description box ' + task.pageName, descriptionStateExpression, 20000, 'DESCRIPTION_BOX_NOT_FOUND');
    const focused = await evaluate(`(() => { ${VIS} const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim/i.test(e.getAttribute('aria-label') || '')); if (!el) return false; el.focus(); const sel = window.getSelection(); const r = document.createRange(); r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r); return true; })()`);
    if (!focused) throw fail('DESCRIPTION_BOX_NOT_FOUND', 'Description box not found for ' + task.pageName);
    await client.call('Input.insertText', {text: task.description});
    const expected = task.description;
    const head = expected.slice(0, 60);
    const tail = expected.slice(-60);
    await waitStage('filled description ' + task.pageName, `(() => { ${VIS} const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim/i.test(e.getAttribute('aria-label') || '')); if (!el) return {ok:false}; const text = el.innerText || el.textContent || ''; return {ok: text.trim() === ${JSON.stringify(expected.trim())} || (text.length >= ${Math.max(1, expected.length - 2)} && text.includes(${JSON.stringify(head)}) && text.includes(${JSON.stringify(tail)})), length:text.length, expected:${expected.length}}; })()`, 10000, 'DESCRIPTION_MISMATCH');
  };

  const ensureAudiencePublic = async task => {
    const audienceExpr = `(() => {
      ${VIS}
      const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
      const el = buttons.find(e => /Đối tượng của bài viết/.test(e.innerText || e.textContent || '')) || buttons.find(e => /^(Công khai|Bạn bè|Chỉ mình tôi|Public|Friends|Only me)/i.test((e.innerText || e.textContent || '').trim()));
      if (!el) return {ok:false};
      const text = (el.innerText || el.textContent || '').trim();
      const r = el.getBoundingClientRect();
      return {ok:true, isPublic: /Công khai|Public/i.test(text), text:text.slice(0,120), x:r.x+r.width/2, y:r.y+r.height/2};
    })()`;
    let audience = await waitStage('audience control ' + task.pageName, audienceExpr, 15000, 'AUDIENCE_NOT_PUBLIC');
    if (audience.isPublic) return audience.text;
    await clickPoint(audience.x, audience.y);
    const optionExpr = `(() => {
      ${VIS}
      const els = [...document.querySelectorAll('[role="radio"],[role="menuitem"],[role="option"],[role="button"],button,label')].filter(visible);
      const el = els.find(e => /^(Công khai|Public)(\\s|\\n|$)/i.test((e.innerText || e.textContent || '').trim()));
      if (!el) return {ok:false};
      const r = el.getBoundingClientRect();
      return {ok:true, x:r.x+r.width/2, y:r.y+r.height/2, text:(el.innerText || el.textContent || '').trim().slice(0,80)};
    })()`;
    const option = await waitStage('public audience option ' + task.pageName, optionExpr, 8000, 'AUDIENCE_NOT_PUBLIC');
    await clickPoint(option.x, option.y);
    const confirmed = await waitStage('public audience selected ' + task.pageName, `(() => { const s = ${audienceExpr}; return {ok: !!(s.ok && s.isPublic), audience: s}; })()`, 10000, 'AUDIENCE_NOT_PUBLIC', 100);
    return confirmed.audience.text;
  };

  const ensureAiLabel = async task => {
    const switchExpr = `(() => {
      ${VIS}
      const check = el => { if (!el) return false; if (el.checked === true || el.getAttribute('aria-checked') === 'true') return true; const inp = el.querySelector && el.querySelector('input[role="switch"],input[type="checkbox"]'); return !!(inp && (inp.checked === true || inp.getAttribute('aria-checked') === 'true')); };
      const matchesLabel = e => /Thêm nhãn AI|AI label/i.test((e.innerText || e.textContent || '') + ' ' + (e.getAttribute('aria-label') || ''));
      const all = [...document.querySelectorAll('div[role="switch"],input[role="switch"],[role="switch"]')].filter(matchesLabel);
      const el = all.find(visible) || all[0];
      if (!el) return {ok:false};
      const r = el.getBoundingClientRect();
      return {ok:true, checked:check(el), tag:el.tagName, rect:{x:r.x+r.width/2, y:r.y+r.height/2, w:r.width, h:r.height}, text:(el.innerText || '').slice(0,40)};
    })()`;
    let state = await waitStage('AI label switch ' + task.pageName, switchExpr, 15000, 'AI_LABEL_NOT_FOUND');
    if (state.checked) return true;
    const pollChecked = async timeoutMs => {
      try {
        const result = await waitStage('AI label checked ' + task.pageName, `(() => { const s = ${switchExpr}; return {ok: !!(s && s.ok && s.checked), checked: !!(s && s.checked), state: s}; })()`, timeoutMs, 'AI_LABEL_NOT_TICKED', 60);
        return result.state;
      } catch (error) {
        if (error.code === 'CHECKPOINT') throw error;
        return {ok: true, checked: false};
      }
    };
    const domToggled = await evaluate(`(() => { const matchesLabel = e => /Thêm nhãn AI|AI label/i.test((e.innerText || e.textContent || '') + ' ' + (e.getAttribute('aria-label') || '')); const el = [...document.querySelectorAll('div[role="switch"],input[role="switch"],[role="switch"]')].find(matchesLabel); if (!el) return false; const inp = el.matches && el.matches('input') ? el : el.querySelector && el.querySelector('input[role="switch"],input[type="checkbox"]'); if (inp) inp.click(); else el.click(); return true; })()`);
    if (domToggled) state = await pollChecked(2500);
    if (!state?.ok || !state.checked) {
      state = await evaluate(switchExpr);
      if (state?.ok && state.rect && state.rect.w > 0 && state.rect.h > 0) {
        await clickPoint(state.rect.x, state.rect.y);
        state = await pollChecked(2500);
      }
    }
    if (!state?.ok || !state.checked) throw fail('AI_LABEL_NOT_TICKED', 'Could not tick Thêm nhãn AI for ' + task.pageName);
    return true;
  };

  const postAndWait = async (task, uiVariant, preClickUrl, submission = {clicked: false}) => {
    const postState = await waitStage('post button ' + task.pageName, buttonStateExpression('Đăng'), 15000, 'POST_BUTTON_NOT_FOUND');
    if (postState.disabled) {
      await waitStage('enabled post button ' + task.pageName, `(() => { const s = ${buttonStateExpression('Đăng')}; return {ok: !!(s.ok && !s.disabled), state:s}; })()`, 10000, 'POST_BUTTON_NOT_FOUND');
    }
    const ready = await evaluate(buttonStateExpression('Đăng'));
    if (!ready?.ok || ready.disabled) throw fail('POST_BUTTON_NOT_FOUND', 'Post button is not enabled for ' + task.pageName);
    await assertNotCheckpoint('before posting ' + task.pageName);
    const preError = await evaluate(`(() => { ${VIS} const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible).map(d => d.innerText || ''); const statuses = [...document.querySelectorAll('[role="status"],[role="alert"],[aria-live]')].filter(visible).map(e => e.innerText || ''); const text = [...dialogs, ...statuses, document.body.innerText || ''].join('\\n'); const match = text.match(/(Trạng thái không được dài hơn[^\\n]*|Không thể đăng[^\\n]*|Đã xảy ra lỗi[^\\n]*|Something went wrong[^\\n]*|Unable to post[^\\n]*|Couldn't post[^\\n]*)/i); return match ? match[1].trim().slice(0, 200) : ''; })()`);
    if (preError) {
      if (/dài hơn|2\.500|2500/i.test(preError)) throw fail('DESCRIPTION_TOO_LONG', preError);
      throw fail('PRE_POST_VALIDATION_ERROR', preError);
    }
    submission.clicked = true;
    await clickPoint(ready.x, ready.y);
    const started = Date.now();
    let last = null;
    while (Date.now() - started < 90000) {
      const slice = Math.max(300, Math.min(4000, 90000 - (Date.now() - started)));
      const info = await evaluate(`(async () => {
        ${VIS}
        const preUrl = ${JSON.stringify(preClickUrl)};
        const startedAt = ${started};
        const probe = () => {
          const body = document.body.innerText || '';
          const statusTexts = [...document.querySelectorAll('[role="status"],[role="alert"],[aria-live]')].filter(visible).map(e => (e.innerText || e.textContent || '').trim()).filter(Boolean);
          const toastLines = body.split('\\n').map(x => x.trim()).filter(Boolean).filter(x => /thước phim của bạn.*(xử lý|đăng|hiển thị|chia sẻ)|đang xử lý thước phim|reel.*(processing|posted|shared)/i.test(x));
          const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
          const dialogError = dialogs.map(d => (d.innerText || '').split('\\n').map(x => x.trim()).filter(Boolean)).flat().find(x => /không thể đăng|không thành công|đã xảy ra lỗi|vui lòng thử lại|trạng thái không được dài hơn|something went wrong|couldn't post|unable to post/i.test(x)) || statusTexts.find(t => /không thể đăng|không thành công|đã xảy ra lỗi|vui lòng thử lại|trạng thái không được dài hơn|something went wrong|couldn't post|unable to post/i.test(t)) || '';
          const postBtn = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(el => ((el.getAttribute('aria-label') || '') === 'Đăng' || ((el.innerText || el.textContent || '') + '').trim() === 'Đăng'));
          const descBox = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim/i.test(e.getAttribute('aria-label') || ''));
          const editorDialog = dialogs.some(d => /Tạo thước phim|Cài đặt thước phim/i.test(d.innerText || ''));
          return {url: location.href, statusTexts: statusTexts.slice(0, 8), toastLines: toastLines.slice(0, 5), dialogError, editorOpen: !!postBtn || !!descBox || editorDialog, bodySnippet: body.slice(0, 1200)};
        };
        const done = info => {
          if (info.dialogError || /\\/checkpoint(?:\\/|\\?|$)|xác minh bảo mật|security check/i.test(info.url + ' ' + info.bodySnippet)) return true;
          if ((info.toastLines || []).length) return true;
          if ((info.statusTexts || []).some(t => /thước phim của bạn|đang xử lý|đã đăng|đã hiển thị|đã chia sẻ|being processed|processing|posted|shared/i.test(t))) return true;
          return Date.now() - startedAt > 500 && (!info.editorOpen || info.url !== preUrl);
        };
        const until = Date.now() + ${slice};
        let info = probe();
        while (!done(info) && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 60));
          info = probe();
        }
        return info;
      })()`, slice + 3000).catch(error => ({error: String(error.message || error)}));
      last = info;
      if (info && !info.error) {
        if (isCheckpointPage(info.url, info.bodySnippet)) throw fail('CHECKPOINT', 'Checkpoint/security verification detected after posting ' + task.pageName);
        if (info.dialogError) throw fail('POST_FAILED', info.dialogError);
        const confirmationText = [...(info.toastLines || []), ...(info.statusTexts || [])].find(text => /thước phim của bạn|đang xử lý|đã đăng|đã hiển thị|đã chia sẻ|being processed|processing|posted|shared/i.test(text)) || '';
        if (confirmationText) return {by: 'notice', text: confirmationText.slice(0, 220), url: info.url, elapsedMs: Date.now() - started};
        if ((!info.editorOpen || info.url !== preClickUrl) && Date.now() - started > 500) {
          return {by: info.url !== preClickUrl ? 'url_change' : 'editor_closed', text: '', url: info.url, elapsedMs: Date.now() - started};
        }
      } else {
        await sleep(100);
      }
    }
    const timeoutError = fail('POST_TIMEOUT', 'Timed out waiting for post confirmation for ' + task.pageName + ': ' + JSON.stringify(last));
    timeoutError.uncertain = true;
    throw timeoutError;
  };

  let lastPageKey = null;
  const postTask = async (task, submission = {clicked: false}) => {
    try {
      await assertNotCheckpoint('current page');
      const pageKey = normalizeNameKey(task.pageName);
      let switchInfo;
      if (lastPageKey === pageKey) {
        switchInfo = {skippedSwitch: true, reason: 'same-page-cache'};
      } else {
        try {
          switchInfo = await ensurePage(task.pageName);
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          throw fail('PAGE_SWITCH_FAILED', error.message || String(error));
        }
        lastPageKey = pageKey;
      }
      await assertNotCheckpoint('Page ' + task.pageName);
      await client.call('Page.navigate', {url: 'https://www.facebook.com/reels/create'});
      await waitStage('create reel page ' + task.pageName, `(() => ({ok: document.readyState !== 'loading' && !!document.querySelector('input[type="file"][accept*="video"]') && /Tạo thước phim|Mô tả thước phim/i.test(document.body.innerText || ''), url:location.href}))()`, 30000, 'CREATE_PAGE_NOT_READY');
      await assertNotCheckpoint('Reels create ' + task.pageName);
      const inputObject = await client.call('Runtime.evaluate', {expression: `(() => { const inputs = [...document.querySelectorAll('input[type="file"]')]; return inputs.find(e => /video/i.test(e.getAttribute('accept') || '')) || inputs[0] || null; })()`});
      if (!inputObject.result?.objectId) throw fail('UPLOAD_FAILED', 'Video file input not found for ' + task.pageName);
      await client.call('DOM.setFileInputFiles', {files: [task.videoPath], objectId: inputObject.result.objectId});
      const uploaded = await waitStage('video upload ' + task.pageName, `(() => {
        ${VIS}
        const next = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(el => ((el.getAttribute('aria-label') || '') === 'Tiếp' || ((el.innerText || el.textContent || '') + '').trim() === 'Tiếp'));
        if (!next) return {ok:false};
        const disabled = next.getAttribute('aria-disabled') === 'true' || next.disabled === true;
        if (disabled) return {ok:false, disabled:true};
        const desc = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim/i.test(e.getAttribute('aria-label') || ''));
        return {ok:true, hasDescription: !!desc, url: location.href};
      })()`, 180000, 'UPLOAD_FAILED', 60);
      let uiVariant;
      if (uploaded.hasDescription) uiVariant = 'ui1';
      else if (/\/reel\/\d+/i.test(uploaded.url || '')) uiVariant = 'ui2';
      else {
        let late = null;
        try { late = await waitStage('UI description box grace ' + task.pageName, descriptionStateExpression, 1200, 'UPLOAD_FAILED', 60); } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
        uiVariant = late?.ok ? 'ui1' : 'ui2';
      }
      if (uiVariant === 'ui1') {
        await fillDescription(task);
        await clickButtonDom(task, 'Tiếp', 'NEXT_BUTTON_NOT_FOUND');
        await waitStage('share settings ' + task.pageName, `(() => { ${VIS} const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible); const audience = buttons.some(e => /Đối tượng của bài viết/.test(e.innerText || e.textContent || '')); const post = buttons.some(e => ((e.getAttribute('aria-label') || '') === 'Đăng' || ((e.innerText || e.textContent || '') + '').trim() === 'Đăng')); return {ok: audience && post}; })()`, 20000, 'SCREEN_TRANSITION_TIMEOUT');
      } else {
        await clickButtonDom(task, 'Tiếp', 'NEXT_BUTTON_NOT_FOUND');
        await waitStage('edit screen ' + task.pageName, `(() => { ${VIS} const body = document.body.innerText || ''; const next = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(el => ((el.getAttribute('aria-label') || '') === 'Tiếp' || ((el.innerText || el.textContent || '') + '').trim() === 'Tiếp')); return {ok: /Thu ngắn video|Chỉnh sửa thước phim/i.test(body) && !!next && !(next.getAttribute('aria-disabled') === 'true' || next.disabled === true)}; })()`, 30000, 'SCREEN_TRANSITION_TIMEOUT');
        await clickButtonDom(task, 'Tiếp', 'NEXT_BUTTON_NOT_FOUND');
        await waitStage('settings screen ' + task.pageName, `(() => { const d = ${descriptionStateExpression}; return {ok: !!d.ok}; })()`, 30000, 'SCREEN_TRANSITION_TIMEOUT');
        await fillDescription(task);
        await waitStage('post settings ' + task.pageName, `(() => { ${VIS} const post = [...document.querySelectorAll('button,[role="button"]')].filter(visible).some(e => ((e.getAttribute('aria-label') || '') === 'Đăng' || ((e.innerText || e.textContent || '') + '').trim() === 'Đăng')); const ai = [...document.querySelectorAll('[role="switch"]')].some(e => /Thêm nhãn AI|AI label/i.test((e.innerText || e.textContent || '') + ' ' + (e.getAttribute('aria-label') || ''))); return {ok: post && ai}; })()`, 15000, 'SCREEN_TRANSITION_TIMEOUT');
      }
      const audience = await ensureAudiencePublic(task);
      await ensureAiLabel(task);
      const preClickUrl = await evaluate('location.href');
      if (options.stopBeforePost) {
        return {ok: true, dryRun: true, via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, uiVariant, descriptionUiLength: fbUiLength(task.description), descriptionTrimmed: !!task.descriptionTrimmed, switchInfo, audience, confirmation: {by: 'dry_run', text: '', url: preClickUrl, elapsedMs: 0}, postedAt: null};
      }
      const confirmation = await postAndWait(task, uiVariant, preClickUrl, submission);
      return {
        ok: true,
        via: task.via,
        pageId: task.pageId,
        pageName: task.pageName,
        sheetRow: task.sheetRow,
        stt: task.stt,
        idStory: task.idStory,
        videoFile: task.videoFile,
        uiVariant,
        descriptionUiLength: fbUiLength(task.description),
        descriptionTrimmed: !!task.descriptionTrimmed,
        switchInfo,
        audience,
        confirmation,
        postedAt: new Date().toISOString(),
      };
    } catch (error) {
      if (!error.code) error.code = 'POST_ERROR';
      if (submission.clicked && !['POST_FAILED', 'CHECKPOINT'].includes(error.code)) error.uncertain = true;
      throw error;
    }
  };

  for (const task of tasks) {
    let finalError = null;
    let finalAttempt = 1;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const submission = {clicked: false};
      try {
        const result = await postTask(task, submission);
        if (attempt > 1) result.retriedBeforeSubmit = true;
        results.push(result);
        finalError = null;
        break;
      } catch (error) {
        if (!error.code) error.code = 'POST_ERROR';
        if (error.code === 'CHECKPOINT') { finalError = error; finalAttempt = attempt; break; }
        const retryable = attempt === 1 && !submission.clicked && !['DESCRIPTION_TOO_LONG', 'DESCRIPTION_EMPTY', 'DESCRIPTION_MISMATCH'].includes(error.code);
        if (retryable) {
          await sleep(400);
          continue;
        }
        finalError = error;
        finalAttempt = attempt;
        break;
      }
    }
    if (!finalError) continue;
    if (finalError.code === 'CHECKPOINT') {
      stopped = {reason: 'checkpoint', code: finalError.code, pageName: task.pageName, pageId: task.pageId, via: task.via, message: String(finalError.message || finalError)};
      errors.push({ok: false, code: 'CHECKPOINT', via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, error: String(finalError.message || finalError), attempt: finalAttempt});
      break;
    }
    const guard = repeatGuard.record(finalError);
    errors.push({ok: false, code: finalError.code || 'POST_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, error: String(finalError.message || finalError), signature: guard.signature, repeatCount: guard.count, attempt: finalAttempt});
    await pressEscape().catch(() => {});
    if (finalError.uncertain || finalError.code === 'POST_TIMEOUT') {
      stopped = {reason: 'uncertain_after_click', code: finalError.code || 'POST_TIMEOUT', signature: guard.signature, pageName: task.pageName, pageId: task.pageId, via: task.via, message: String(finalError.message || finalError)};
      break;
    }
    if (guard.stop) {
      stopped = {reason: 'repeated_error', code: finalError.code || 'POST_ERROR', signature: guard.signature, count: guard.count, pageName: task.pageName, pageId: task.pageId, via: task.via, message: String(finalError.message || finalError)};
      break;
    }
  }
  client.close();
  return {taskCount: tasks.length, results, errors, stopped, completedAt: new Date().toISOString(), cdpTarget: target.url};
}

function tableCell(value, max = 140) {
  const text = String(value == null ? '' : value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  if (!text) return '-';
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

function buildSheetStatusUpdates(results) {
  return (results || [])
    .filter(item => item && item.ok && !item.dryRun && item.sheetRow != null)
    .map(item => ({sheetRow: item.sheetRow, stt: item.stt, idStory: item.idStory, pageId: item.pageId, pageName: item.pageName, via: item.via, status: POST_STATUS_DONE}));
}

function requireSheetWebhookSettings(settings) {
  const webhook = trimmed(settings?.sheet_webhook);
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
    body = await callSheetWebhook(webhook, secret, {action: 'ping', sheet: 'Via'}, options);
  } catch (error) {
    throw new Error('Apps Script webhook ping failed: ' + (error.message || error));
  }
  if (body.ok !== true) {
    const code = trimmed(body.error) || 'unknown';
    if (code === 'unauthorized') throw new Error('Apps Script webhook rejected sheet_secret (unauthorized).');
    if (code === 'sheet_not_found') throw new Error('Apps Script webhook could not open the Via sheet.');
    throw new Error('Apps Script webhook ping failed: ' + code);
  }
  const rows = Number(body.rows);
  return {ok: true, sheet: typeof body.sheet === 'string' ? body.sheet : 'Via', rows: Number.isFinite(rows) ? rows : null};
}

async function verifyViaStatuses(settings, stts) {
  const match = GOOGLE_SHEET.exec(settings?.excel || '');
  if (!match) throw new Error('Missing or invalid excel setting');
  const wanted = (stts || []).map(stt => String(stt).trim()).filter(Boolean);
  let lastError = null;
  let lastMap = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const text = await fetchSheetCsvFresh(match[1], 'Via', 'select A,B');
      const map = new Map();
      for (const row of csvToObjects(text)) {
        const key = trimmed(row.STT);
        if (key && !map.has(key)) map.set(key, trimmed(row.Status));
      }
      lastMap = map;
      lastError = null;
      if (wanted.every(stt => map.get(stt) === POST_STATUS_DONE)) return map;
    } catch (error) {
      lastError = error;
    }
    if (attempt === 0) await sleep(500);
  }
  if (!lastMap && lastError) throw lastError;
  return lastMap || new Map();
}

async function applySheetStatusUpdates(settings, updates, options = {}) {
  const list = Array.isArray(updates) ? updates : [];
  if (!list.length) return {ok: true, results: [], errors: []};
  const failAll = (code, message) => {
    const results = list.map(item => ({...item, ok: false, code, error: message}));
    return {ok: false, results, errors: results.map(item => ({...item}))};
  };
  let credentials;
  try {
    credentials = options.webhookUrl && options.secret
      ? {webhook: options.webhookUrl, secret: options.secret}
      : requireSheetWebhookSettings(settings);
  } catch (error) {
    return failAll('SHEET_UPDATE_NOT_CONFIGURED', String(error.message || error));
  }
  let body;
  try {
    body = await callSheetWebhook(credentials.webhook, credentials.secret, {
      action: 'update',
      sheet: 'Via',
      updates: list.map(item => ({stt: String(item.stt), idStory: String(item.idStory || ''), expectedStatus: 'Chưa làm', status: POST_STATUS_DONE})),
    }, options);
  } catch (error) {
    return failAll('SHEET_UPDATE_FAILED', 'Apps Script webhook update failed: ' + (error.message || error));
  }
  if (!body || (!body.ok && !Array.isArray(body.results))) {
    const code = trimmed(body?.error) || 'unknown';
    if (code === 'unauthorized') return failAll('SHEET_UPDATE_UNAUTHORIZED', 'Apps Script webhook rejected sheet_secret (unauthorized).');
    if (code === 'sheet_not_found') return failAll('SHEET_UPDATE_SHEET_NOT_FOUND', 'Apps Script webhook could not open the Via sheet.');
    return failAll('SHEET_UPDATE_FAILED', 'Apps Script webhook update failed: ' + code);
  }
  const byStt = new Map((body.results || []).map(item => [String(item.stt), item]));
  const results = [];
  const errors = [];
  for (const update of list) {
    const response = byStt.get(String(update.stt));
    if (!response) {
      const item = {...update, ok: false, code: 'SHEET_UPDATE_FAILED', error: 'Apps Script webhook response is missing STT ' + update.stt};
      results.push(item);
      errors.push({...item});
      continue;
    }
    if (!response.ok) {
      const codeMap = {status_mismatch: 'SHEET_UPDATE_STATUS_MISMATCH', row_not_found: 'SHEET_UPDATE_ROW_NOT_FOUND', unauthorized: 'SHEET_UPDATE_UNAUTHORIZED'};
      const code = codeMap[response.error] || 'SHEET_UPDATE_FAILED';
      const message = response.error === 'status_mismatch'
        ? 'Sheet Status changed (expected Chưa làm, found ' + (trimmed(response.current) || '?') + '); not overwritten'
        : response.error === 'row_not_found'
          ? 'STT ' + update.stt + ' not found in the Via sheet'
          : 'Apps Script update failed: ' + (trimmed(response.error) || 'unknown error');
      const item = {...update, ok: false, code, error: message};
      results.push(item);
      errors.push({...item});
      continue;
    }
    results.push({...update, ok: true, verified: false, row: response.row ?? update.sheetRow, status: trimmed(response.status) || POST_STATUS_DONE});
  }
  const successful = results.filter(item => item.ok);
  if (successful.length) {
    let statusMap = null;
    let verifyError = null;
    try {
      const verify = options.verifyStatuses || (stts => verifyViaStatuses(settings, stts));
      statusMap = await verify(successful.map(item => item.stt));
    } catch (error) {
      verifyError = error;
    }
    for (const item of successful) {
      if (verifyError || !(statusMap instanceof Map) || statusMap.get(String(item.stt).trim()) !== POST_STATUS_DONE) {
        item.ok = false;
        item.verified = false;
        item.code = 'SHEET_UPDATE_VERIFY_FAILED';
        item.error = verifyError ? 'Could not verify Sheet Status via gviz: ' + (verifyError.message || verifyError) : 'Sheet Status is not Đang làm after webhook update';
        errors.push({...item});
      } else {
        item.verified = true;
      }
    }
  }
  return {ok: errors.length === 0, results, errors};
}

function resultSummary(result) {
  const results = result.results || [];
  const errors = result.errors || [];
  const total = result.taskCount ?? results.length + errors.length;
  const lines = [
    '**Kết quả /tool-mate: link-reel**',
    `Đã bình luận: ${results.length}/${total} Reel · Lỗi: ${errors.length}`,
    '',
    '| Page | Via | Reel | Kết quả |',
    '|---|---|---|---|',
  ];
  if (!results.length && !errors.length) lines.push('| - | - | - | Không có Reel nào được bình luận |');
  for (const item of results) lines.push(`| ${tableCell(item.pageName)} | ${tableCell(item.via)} | ${tableCell(item.reelId, 40)} | ✅ Đã bình luận |`);
  for (const item of errors) lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.reelId || '?', 40)} | ❌ ${tableCell(item.error || item.code)} |`);
  if (result.stopped) lines.push('', `Đã dừng: ${result.stopped.reason} tại ${result.stopped.pageName || '-'} — giữ profile mở cho người dùng xử lý.`);
  if (result.skipped?.length) lines.push(`Bỏ qua không đủ điều kiện: ${result.skipped.length} mục.`);
  return lines.join('\n');
}

async function loadSettingsForPlan(conversation) {
  const {settings} = await updateSettings(conversation, '{}');
  const excel = settings?.excel || '';
  const match = GOOGLE_SHEET.exec(excel);
  if (!match) throw new Error('Missing or invalid excel setting');
  if (!settings.sheet) throw new Error('Missing sheet setting');
  return {sheetId: match[1], sheetName: settings.sheet};
}

async function fetchSheetCsv(sheetId, sheetName) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;
  const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(60000)});
  const text = await response.text();
  if (!response.ok || /^\s*</.test(text)) throw new Error(`Sheet ${sheetName} is not readable over HTTPS (HTTP ${response.status}); export the tab and pass a local CSV option.`);
  return text;
}

async function fetchSheetCsvFresh(sheetId, sheetName, query = null) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}${query ? '&tq=' + encodeURIComponent(query) : ''}&cb=${Date.now()}`;
  const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(60000)});
  const text = await response.text();
  if (!response.ok || /^\s*</.test(text)) throw new Error(`Sheet ${sheetName} is not readable over HTTPS (HTTP ${response.status}); export the tab and pass a local CSV option.`);
  return text;
}

async function planToolMate({conversation, runDir, viaCsv = null, storyCsv = null}) {
  const dir = path.resolve(runDir);
  const prepared = await prepare(conversation, dir);
  const preparedPath = path.join(dir, 'fb_stats_data.json');
  let state = null;
  if (prepared.source && prepared.source !== '-') {
    state = validateState(JSON.parse(fs.readFileSync(preparedPath, 'utf8')));
  }
  let viaText = viaCsv ? fs.readFileSync(path.resolve(viaCsv), 'utf8') : null;
  let storyText = storyCsv ? fs.readFileSync(path.resolve(storyCsv), 'utf8') : null;
  if (!viaText || !storyText) {
    const settings = await loadSettingsForPlan(conversation);
    if (!viaText) viaText = await fetchSheetCsv(settings.sheetId, 'Via');
    if (!storyText) storyText = await fetchSheetCsv(settings.sheetId, settings.sheetName);
  }
  const viaRows = csvToObjects(viaText);
  const storyRows = csvToObjects(storyText);
  const built = state ? buildToolMateTasks(state, viaRows, storyRows) : {tasks: [], errors: [], skipped: []};
  const plan = {
    schema: 'tool_mate_plan',
    version: 1,
    createdAt: new Date().toISOString(),
    profile: prepared.profile,
    baseRun: prepared.baseRun,
    source: prepared.source,
    reportRunId: state?.integrity?.runId || null,
    runDir: dir,
    tasks: built.tasks,
    errors: built.errors,
    skipped: built.skipped,
  };
  const planPath = path.join(dir, PLAN_FILE);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n');
  return {ok: true, profile: plan.profile, baseRun: plan.baseRun, reportRunId: plan.reportRunId, runDir: dir, planPath, taskCount: plan.tasks.length, tasks: plan.tasks, errors: plan.errors, skipped: plan.skipped};
}

async function commentToolMate({runDir, cdpPort, tabUrlPart = '', via = null}) {
  const dir = path.resolve(runDir);
  const planPath = path.join(dir, PLAN_FILE);
  if (!fs.existsSync(planPath)) throw new Error('Plan file not found: ' + planPath + ' (run plan first)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (!Number.isInteger(Number(cdpPort)) || Number(cdpPort) < 1 || Number(cdpPort) > 65535) throw new Error('Pass --cdp-port PORT for the open MateLogin profile');
  const tasks = plan.tasks || [];
  const vias = [...new Set(tasks.map(task => task.via))];
  const requestedVia = via == null ? null : trimmed(via);
  if (!requestedVia && vias.length > 1) {
    throw new Error('Plan has multiple Vias (' + vias.join(', ') + '); run comment once per Via with --via <Via> using that Via profile CDP port.');
  }
  let selectedVia = vias[0] || null;
  let runningPlan = plan;
  if (requestedVia) {
    const matching = vias.find(name => norm(name) === norm(requestedVia));
    if (!matching) throw new Error('Via not found in plan tasks: ' + requestedVia);
    selectedVia = matching;
    runningPlan = {...plan, tasks: tasks.filter(task => norm(task.via) === norm(matching))};
  }
  const rawResult = await runCommentFlow(runningPlan, Number(cdpPort), {tabUrlPart});
  const resultPath = path.join(dir, RESULT_FILE);
  let existing = null;
  if (requestedVia && fs.existsSync(resultPath)) {
    try {
      const previous = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      if (previous.planRunId === plan.reportRunId) existing = previous;
    } catch { existing = null; }
  }
  let result;
  if (existing) {
    const sameVia = item => norm(item.via) === norm(selectedVia);
    result = {
      ...rawResult,
      taskCount: tasks.length,
      results: [...(existing.results || []).filter(item => !sameVia(item)), ...rawResult.results],
      errors: [...(existing.errors || []).filter(item => !sameVia(item)), ...rawResult.errors],
      skipped: plan.skipped || [],
      stopped: rawResult.stopped || existing.stopped || null,
      via: selectedVia,
    };
  } else {
    result = {...rawResult, taskCount: tasks.length, skipped: plan.skipped || [], via: selectedVia};
  }
  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n');
  result.resultPath = resultPath;
  result.summary = resultSummary(result);
  result.ok = !result.stopped && !(result.errors || []).length;
  return result;
}

function postResultSummary(result) {
  const results = result.results || [];
  const errors = result.errors || [];
  const sheetErrors = result.sheetErrors || [];
  const total = result.taskCount ?? results.length + errors.length;
  const sheetErrorKey = item => `${normalizeNameKey(item.via)}|${String(item.idStory ?? item.stt ?? '').trim()}|${item.sheetRow ?? ''}`;
  const sheetErrorMap = new Map();
  for (const item of sheetErrors) {
    const key = sheetErrorKey(item);
    if (!sheetErrorMap.has(key)) sheetErrorMap.set(key, item);
  }
  const matchedSheetKeys = new Set();
  const statusErrorSuffix = sheetErrors.length ? ` · Lỗi Status: ${sheetErrors.length}` : '';
  const lines = [
    '**Kết quả /tool-mate: post-reel**',
    `Đã đăng: ${results.length}/${total} · Lỗi: ${errors.length}${statusErrorSuffix}`,
    '',
    '| Page | Via | STT | Kết quả |',
    '|---|---|---|---|',
  ];
  if (!results.length && !errors.length && !sheetErrors.length) lines.push('| - | - | - | Không có thước phim nào được đăng |');
  for (const item of results) {
    const key = sheetErrorKey(item);
    const sheetError = sheetErrorMap.get(key);
    if (sheetError) {
      matchedSheetKeys.add(key);
      lines.push(`| ${tableCell(item.pageName)} | ${tableCell(item.via)} | ${tableCell(item.idStory, 30)} | ⚠️ Đã đăng · Lỗi Status: ${tableCell(sheetError.error || sheetError.code)} |`);
    } else {
      lines.push(`| ${tableCell(item.pageName)} | ${tableCell(item.via)} | ${tableCell(item.idStory, 30)} | ✅ Đã đăng${item.descriptionTrimmed ? ' (mô tả rút gọn)' : ''} |`);
    }
  }
  for (const item of errors) lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ❌ ${tableCell(item.error || item.code)} |`);
  for (const item of sheetErrors) {
    const key = sheetErrorKey(item);
    if (matchedSheetKeys.has(key)) continue;
    lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ⚠️ Lỗi Status: ${tableCell(item.error || item.code)} |`);
  }
  if (result.stopped) {
    const stop = result.stopped;
    lines.push('');
    if (stop.reason === 'repeated_error') lines.push(`Đã dừng: lỗi lặp lại lần 2 (${stop.code || stop.signature}) tại ${stop.pageName || '-'} — ${tableCell(stop.message, 100)}`);
    else if (stop.reason === 'checkpoint') lines.push(`Đã dừng: checkpoint tại ${stop.pageName || '-'} — giữ profile mở cho người dùng xử lý.`);
    else if (stop.reason === 'uncertain_after_click') lines.push(`Đã dừng: chưa xác nhận sau khi bấm Đăng tại ${stop.pageName || '-'} — kiểm tra thủ công trước khi chạy lại.`);
    else lines.push(`Đã dừng: ${stop.reason} tại ${stop.pageName || '-'}.`);
  }
  if (result.planErrors?.length) lines.push(`Lỗi chuẩn bị nội dung: ${result.planErrors.length} mục (xem plan).`);
  return lines.join('\n');
}

async function planPostReel({conversation, runDir, viaCsv = null, storyCsv = null, profilesJson = null}) {
  const dir = path.resolve(runDir);
  fs.mkdirSync(dir, {recursive: true});
  const {profile, settings} = await updateSettings(conversation, '{}', {reveal: true});
  const sheetMatch = GOOGLE_SHEET.exec(settings?.excel || '');
  if (!sheetMatch) throw new Error('Missing or invalid excel setting');
  if (!trimmed(settings?.sheet)) throw new Error('Missing sheet setting');
  const folder = trimmed(settings?.folder_video);
  if (!folder) throw new Error('Missing folder_video setting; save it with /setting: folder_video: <path> before using /tool-mate: mode: post-reel');
  requireSheetWebhookSettings(settings);
  const scanned = scanVideoFolder(folder);
  const viaTextInput = viaCsv ? fs.readFileSync(path.resolve(viaCsv), 'utf8') : null;
  const storyTextInput = storyCsv ? fs.readFileSync(path.resolve(storyCsv), 'utf8') : null;
  const [viaText, storyText, ping] = await Promise.all([
    viaTextInput != null ? Promise.resolve(viaTextInput) : fetchSheetCsvFresh(sheetMatch[1], 'Via'),
    storyTextInput != null ? Promise.resolve(storyTextInput) : fetchSheetCsvFresh(sheetMatch[1], trimmed(settings.sheet), 'select A,E'),
    pingSheetWebhook(settings),
  ]);
  const viaRows = parseViaCsvRows(viaText);
  const storyRows = csvToObjects(storyText);
  let profiles = null;
  if (profilesJson) profiles = profileListFromJson(JSON.parse(fs.readFileSync(path.resolve(profilesJson), 'utf8')), 'profiles JSON');
  const built = buildPostReelTasks({viaRows, storyRows, videoByStt: scanned.byStt, folder, profiles});
  const groups = [];
  const groupMap = new Map();
  for (const task of built.tasks) {
    let group = groupMap.get(task.viaKey);
    if (!group) {
      group = {via: task.via, viaKey: task.viaKey, profileId: task.profileId, profileName: task.profileName, taskCount: 0};
      groupMap.set(task.viaKey, group);
      groups.push(group);
    }
    group.taskCount += 1;
  }
  const planId = new Date().toISOString() + '-' + crypto.randomBytes(4).toString('hex');
  const plan = {
    schema: 'tool_mate_post_plan',
    version: 1,
    planId,
    createdAt: new Date().toISOString(),
    profile,
    folder,
    sheetId: sheetMatch[1],
    storySheet: trimmed(settings.sheet),
    profilesMatched: !!profiles,
    webhook: {ok: true, sheet: ping.sheet, rows: ping.rows},
    tasks: built.tasks,
    groups,
    errors: built.errors,
    skipped: built.skipped,
    stats: {...built.stats, videoFilesOnDisk: scanned.files.length, profilesProvided: !!profiles},
  };
  const planPath = path.join(dir, POST_PLAN_FILE);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n');
  return {ok: true, profile, planId, runDir: dir, planPath, taskCount: plan.tasks.length, groups, errors: plan.errors, skipped: plan.skipped, stats: plan.stats, webhook: plan.webhook, tasks: plan.tasks};
}

async function postToolMate({conversation = null, runDir, cdpPort, tabUrlPart = '', via = null}) {
  const dir = path.resolve(runDir);
  const planPath = path.join(dir, POST_PLAN_FILE);
  if (!fs.existsSync(planPath)) throw new Error('Post plan file not found: ' + planPath + ' (run post-plan first)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (!Number.isInteger(Number(cdpPort)) || Number(cdpPort) < 1 || Number(cdpPort) > 65535) throw new Error('Pass --cdp-port PORT for the open MateLogin profile');
  const tasks = plan.tasks || [];
  const vias = [...new Set(tasks.map(task => task.via))];
  const requestedVia = via == null ? null : trimmed(via);
  if (!requestedVia && vias.length > 1) {
    throw new Error('Plan has multiple Vias (' + vias.join(', ') + '); run post once per Via with --via <Via> using that Via profile CDP port.');
  }
  let selectedVia = vias[0] || null;
  let runningPlan = plan;
  if (requestedVia) {
    const matching = vias.find(name => normalizeNameKey(name) === normalizeNameKey(requestedVia));
    if (!matching) throw new Error('Via not found in post plan tasks: ' + requestedVia);
    selectedVia = matching;
    runningPlan = {...plan, tasks: tasks.filter(task => normalizeNameKey(task.via) === normalizeNameKey(matching))};
  }
  if (!runningPlan.tasks.length) {
    const empty = {ok: true, planId: plan.planId, taskCount: 0, results: [], errors: [], planErrors: plan.errors || [], skipped: plan.skipped || [], sheetUpdates: [], sheetUpdateResults: [], sheetErrors: [], stopped: null, completedAt: new Date().toISOString(), via: selectedVia};
    empty.summary = postResultSummary(empty);
    return empty;
  }
  const resultPath = path.join(dir, POST_RESULT_FILE);
  let existing = null;
  if (fs.existsSync(resultPath)) {
    try {
      const previous = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      if (previous.planId === plan.planId) existing = previous;
    } catch { existing = null; }
  }
  const rawResult = await runPostFlow(runningPlan.tasks, Number(cdpPort), {tabUrlPart, priorErrors: existing?.errors || []});
  const proposedUpdates = buildSheetStatusUpdates(rawResult.results || []);
  let rawSheetUpdateResults = [];
  let rawSheetErrors = [];
  if (proposedUpdates.length) {
    try {
      if (!conversation) throw new Error('Missing CONVERSATION directory to load Apps Script webhook settings');
      const loaded = await updateSettings(conversation, '{}', {reveal: true});
      const applied = await applySheetStatusUpdates(loaded.settings || {}, proposedUpdates);
      rawSheetUpdateResults = applied.results;
      rawSheetErrors = applied.errors;
    } catch (error) {
      const message = 'Could not load Apps Script webhook settings: ' + (error.message || error);
      rawSheetUpdateResults = proposedUpdates.map(item => ({...item, ok: false, verified: false, code: 'SHEET_UPDATE_FAILED', error: message}));
      rawSheetErrors = rawSheetUpdateResults.map(item => ({...item}));
    }
  }
  let result;
  if (existing) {
    const sameVia = item => normalizeNameKey(item.via) === normalizeNameKey(selectedVia);
    result = {
      ...rawResult,
      planId: plan.planId,
      taskCount: tasks.length,
      results: [...(existing.results || []).filter(item => !sameVia(item)), ...rawResult.results],
      errors: [...(existing.errors || []).filter(item => !sameVia(item)), ...rawResult.errors],
      sheetUpdateResults: [...(existing.sheetUpdateResults || []).filter(item => !sameVia(item)), ...rawSheetUpdateResults],
      sheetErrors: [...(existing.sheetErrors || []).filter(item => !sameVia(item)), ...rawSheetErrors],
      planErrors: plan.errors || [],
      skipped: plan.skipped || [],
      stopped: rawResult.stopped || existing.stopped || null,
      via: selectedVia,
    };
  } else {
    result = {...rawResult, planId: plan.planId, taskCount: tasks.length, planErrors: plan.errors || [], skipped: plan.skipped || [], sheetUpdateResults: rawSheetUpdateResults, sheetErrors: rawSheetErrors, via: selectedVia};
  }
  result.sheetUpdates = (result.sheetUpdateResults || [])
    .filter(item => item && item.ok && item.verified)
    .map(item => ({sheetRow: item.sheetRow, stt: item.stt, idStory: item.idStory, pageId: item.pageId, pageName: item.pageName, via: item.via, status: item.status || POST_STATUS_DONE}));
  if (!result.stopped && rawSheetErrors.length) {
    const guard = createErrorRepeatGuard(existing?.sheetErrors || []);
    for (const item of rawSheetErrors) {
      const info = guard.record(item);
      if (info.stop) {
        result.stopped = {reason: 'repeated_error', code: item.code || 'SHEET_UPDATE_FAILED', signature: info.signature, count: info.count, pageName: item.pageName, pageId: item.pageId, via: item.via, message: String(item.error || '')};
        break;
      }
    }
  }
  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n');
  result.resultPath = resultPath;
  result.summary = postResultSummary(result);
  result.ok = !result.stopped && !(result.errors || []).length && !(result.sheetErrors || []).length;
  return result;
}

async function finalizeToolMate({conversation, runDir}) {
  const dir = path.resolve(runDir);
  const planPath = path.join(dir, PLAN_FILE);
  const resultPath = path.join(dir, RESULT_FILE);
  if (!fs.existsSync(planPath)) throw new Error('Plan file not found: ' + planPath);
  if (!fs.existsSync(resultPath)) throw new Error('Comment result file not found: ' + resultPath + ' (run comment first)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  if (result.stopped) throw new Error('Comment run stopped at checkpoint; handle it before finalizing the report.');
  const preparedPath = path.join(dir, 'fb_stats_data.json');
  if (!plan.reportRunId || plan.source === '-' || !fs.existsSync(preparedPath)) {
    const noReport = {ok: true, status: 'no_report', updated: 0, results: result.results || [], errors: result.errors || [], summary: 'Không có báo cáo hiện tại để cập nhật.'};
    fs.writeFileSync(path.join(dir, FINAL_FILE), JSON.stringify(noReport, null, 2) + '\n');
    return noReport;
  }
  const prepared = validateState(JSON.parse(fs.readFileSync(preparedPath, 'utf8')));
  if (prepared.integrity.runId !== plan.reportRunId) throw new Error('Prepared report does not match the plan run ID');
  const {candidate, updated} = buildLinkOnlyCandidate(prepared, result.results || []);
  if (!updated) {
    const noChanges = {ok: true, status: 'no_changes', updated: 0, results: result.results || [], errors: result.errors || [], summary: resultSummary(result), statePath: null, runId: null};
    fs.writeFileSync(path.join(dir, FINAL_FILE), JSON.stringify(noChanges, null, 2) + '\n');
    return noChanges;
  }
  const finalized = finalizeState({candidate, statePath: preparedPath, command: '/tool-mate', expectedSourceRunId: prepared.integrity.runId});
  const uploaded = await publish(conversation, finalized.statePath);
  const delivered = validateState(JSON.parse(fs.readFileSync(finalized.statePath, 'utf8')));
  const counts = {'✅': 0, '☣️': 0, '❌': 0};
  for (const page of Object.values(delivered.current.pages)) for (const reel of Object.values(page.reels)) counts[reel.linked] += 1;
  const finalOutput = {
    ok: true,
    status: 'published',
    updated,
    runId: finalized.runId,
    statePath: finalized.statePath,
    publish: uploaded,
    counts: {linked: counts['✅'], warning: counts['☣️'], unlinked: counts['❌']},
    results: result.results || [],
    errors: result.errors || [],
    summary: resultSummary(result),
    chatSummary: finalized.chatSummary || buildChatSummary(delivered),
  };
  fs.writeFileSync(path.join(dir, FINAL_FILE), JSON.stringify(finalOutput, null, 2) + '\n');
  return finalOutput;
}

function parseArgs(argv) {
  const args = {command: argv[0], positional: [], options: {}};
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--json') args.options.json = true;
    else if (token === '--via-csv') args.options.viaCsv = rest[++i];
    else if (token === '--story-csv') args.options.storyCsv = rest[++i];
    else if (token === '--profiles-json') args.options.profilesJson = rest[++i];
    else if (token === '--cdp-port') args.options.cdpPort = rest[++i];
    else if (token === '--via') args.options.via = rest[++i];
    else if (token === '--tab-url') args.options.tabUrlPart = rest[++i];
    else args.positional.push(token);
  }
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  Promise.resolve().then(async () => {
    if (args.command === 'plan') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir) throw new Error('Usage: node scripts/tool-mate.js plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--json]');
      const result = await planToolMate({conversation, runDir, viaCsv: args.options.viaCsv, storyCsv: args.options.storyCsv});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        process.stdout.write(`Profile: ${result.profile}\nReport run: ${result.reportRunId || '(none)'}\nTasks: ${result.taskCount}\nPlan: ${result.planPath}\n`);
        for (const task of result.tasks) process.stdout.write(`- Via ${task.via} | ${task.pageName} | Reel ${task.reelId} | Story ${task.storyStt}\n`);
        if (result.errors.length) process.stdout.write(`Errors: ${result.errors.length} (see --json)\n`);
        if (result.skipped.length) process.stdout.write(`Skipped: ${result.skipped.length} (see --json)\n`);
      }
    } else if (args.command === 'comment') {
      const [runDir] = args.positional;
      if (!runDir || !args.options.cdpPort) throw new Error('Usage: node scripts/tool-mate.js comment RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]');
      const result = await commentToolMate({runDir, cdpPort: args.options.cdpPort, tabUrlPart: args.options.tabUrlPart || '', via: args.options.via || null});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else process.stdout.write(result.summary + '\n');
      if (result.stopped) process.exitCode = 2;
    } else if (args.command === 'post-plan') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir) throw new Error('Usage: node scripts/tool-mate.js post-plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--profiles-json FILE] [--json]');
      const result = await planPostReel({conversation, runDir, viaCsv: args.options.viaCsv, storyCsv: args.options.storyCsv, profilesJson: args.options.profilesJson});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        process.stdout.write(`Profile: ${result.profile}\nTasks: ${result.taskCount}\nPlan: ${result.planPath}\n`);
        for (const group of result.groups) process.stdout.write(`- Via ${group.via} -> ${group.profileName || '(chưa ghép profile)'} | ${group.taskCount} page(s)\n`);
        for (const task of result.tasks) process.stdout.write(`  * ${task.pageName} | STT ${task.idStory} | ${task.videoFile} | mô tả ${task.descriptionUiLength}/${POST_UI_LIMIT}${task.descriptionTrimmed ? ' (đã rút gọn)' : ''}\n`);
        if (result.errors.length) process.stdout.write(`Errors: ${result.errors.length} (see --json)\n`);
        if (result.skipped.length) process.stdout.write(`Skipped: ${result.skipped.length} (see --json)\n`);
      }
    } else if (args.command === 'post') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir || !args.options.cdpPort) throw new Error('Usage: node scripts/tool-mate.js post CONVERSATION RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]');
      const result = await postToolMate({conversation, runDir, cdpPort: args.options.cdpPort, tabUrlPart: args.options.tabUrlPart || '', via: args.options.via || null});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else process.stdout.write(result.summary + '\n');
      if (result.stopped) process.exitCode = 2;
    } else if (args.command === 'sheet-ping') {
      const [conversation] = args.positional;
      if (!conversation) throw new Error('Usage: node scripts/tool-mate.js sheet-ping CONVERSATION [--json]');
      const loaded = await updateSettings(conversation, '{}', {reveal: true});
      const ping = await pingSheetWebhook(loaded.settings || {});
      if (args.options.json) process.stdout.write(JSON.stringify({ok: true, profile: loaded.profile, webhook: ping}) + '\n');
      else process.stdout.write(`Webhook OK | profile: ${loaded.profile} | sheet: ${ping.sheet} | rows: ${ping.rows ?? '?'}\n`);
    } else if (args.command === 'finalize') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir) throw new Error('Usage: node scripts/tool-mate.js finalize CONVERSATION RUN_DIR [--json]');
      const result = await finalizeToolMate({conversation, runDir});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        process.stdout.write(result.summary + '\n');
        if (result.publish) process.stdout.write(`Báo cáo: ${result.publish.status} (runId ${result.runId})\n`);
      }
    } else {
      throw new Error('Usage: node scripts/tool-mate.js <plan|comment|finalize|post-plan|sheet-ping|post> ...');
    }
  }).catch(error => {
    if (args.options.json) process.stdout.write(JSON.stringify({ok: false, error: String(error.message || error)}) + '\n');
    else process.stderr.write('Lỗi: ' + (error.message || String(error)) + '\n');
    process.exitCode = 1;
  });
}

module.exports = {
  buildToolMateTasks,
  groupCurrentFirst,
  buildLinkOnlyCandidate,
  isCheckpointPage,
  parseCurrentContext,
  resultSummary,
  planToolMate,
  commentToolMate,
  finalizeToolMate,
  runCommentFlow,
  CdpClient,
  normalizeNameKey,
  matchViaProfile,
  fbUiLength,
  splitTitleFacebook,
  buildPostReelDescription,
  parseViaCsvRows,
  scanVideoFolder,
  buildPostReelTasks,
  createErrorRepeatGuard,
  buildSheetStatusUpdates,
  requireSheetWebhookSettings,
  requestSheetWebhookOnce,
  callSheetWebhook,
  pingSheetWebhook,
  verifyViaStatuses,
  applySheetStatusUpdates,
  runPostFlow,
  postResultSummary,
  planPostReel,
  postToolMate,
};
