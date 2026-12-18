#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const {prepare, publish, updateSettings} = require('./profile-sync');
const {csvToObjects} = require('./auto-link-publish');
const {finalizeState} = require('./finalize-state');
const {validateState, buildChatSummary} = require('./state-lib');

const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;
const VIA_REQUIRED = ['STT', 'Status', 'Id Story', 'Id page', 'Name page', 'Link page', 'Via', 'Note'];
const STORY_REQUIRED = ['STT', 'Link Mới', 'FULL TITLE'];
const PLAN_FILE = 'tool-mate-plan.json';
const RESULT_FILE = 'tool-mate-result.json';
const FINAL_FILE = 'tool-mate-final.json';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const norm = value => String(value == null ? '' : value).trim().toLowerCase();
const trimmed = value => String(value == null ? '' : value).trim();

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
  const evaluate = async expression => {
    const result = await client.call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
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
  const accountExpr = `document.querySelector('[aria-label="Tài khoản, trang cá nhân của bạn"]') || [...document.querySelectorAll('button,[role="button"]')].find(e => (e.getAttribute('aria-label') || '') === 'Tài khoản, trang cá nhân của bạn')`;
  const dialogExpr = `[...document.querySelectorAll('[role="dialog"]')].find(d => /Xem tất cả trang cá nhân|Trang cá nhân của bạn|Chọn trang cá nhân|Chuyển nhanh trang cá nhân/.test(d.innerText || ''))`;
  const chooserExpr = `[...document.querySelectorAll('[role="dialog"]')].find(d => /Chọn trang cá nhân|Trang & trang cá nhân của bạn|Tìm kiếm trang cá nhân và Trang/.test(d.innerText || ''))`;

  const ensurePage = async pageName => {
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
    const existingCheckExpr = `(() => {
      const arts = [...document.querySelectorAll('div[role="article"]')].map(a => (a.innerText || '').trim());
      const empty = /Chưa có bình luận nào|Hãy là người đầu tiên bình luận|No comments yet/i.test(document.body.innerText || '');
      const match = arts.find(t => t.includes(${JSON.stringify(titleSeed)}) && t.includes(${JSON.stringify(task.pageName)}) && (!${JSON.stringify(slug)} || t.includes(${JSON.stringify(slug)})));
      return {ok: arts.length > 0 || empty, count: arts.length, match: !!match};
    })()`;
    let existing = null;
    const existingDeadline = Date.now() + 2500;
    while (Date.now() < existingDeadline) {
      existing = await evaluate(existingCheckExpr);
      if (existing?.ok) break;
      await sleep(200);
    }
    if (existing?.match) {
      return {ok: true, via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, composerLabel: composer.label, alreadyCommented: true, beforeCount: existing.count, afterCount: existing.count, checks: {ok: true, existing: true, count: existing.count}};
    }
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

function resultSummary(result) {
  const lines = [];
  const results = result.results || [];
  const errors = result.errors || [];
  lines.push(`Đã bình luận ${results.length}/${result.taskCount ?? results.length + errors.length} Reel.`);
  if (results.length) {
    lines.push('Thành công:');
    for (const item of results) lines.push(`- ${item.pageName} — Reel ${item.reelId} (Via ${item.via})${item.alreadyCommented ? ' [đã có bình luận phù hợp, không đăng lặp]' : ''}`);
  }
  if (errors.length) {
    lines.push('Lỗi / bỏ qua:');
    for (const item of errors) lines.push(`- ${item.pageName || item.pageId || '?'} — Reel ${item.reelId || '?'}${item.via ? ' (Via ' + item.via + ')' : ''}: ${item.error || item.code}`);
  }
  if (result.stopped) lines.push(`Đã dừng: ${result.stopped.reason} tại ${result.stopped.pageName || ''} — giữ profile mở cho người dùng xử lý.`);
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
      throw new Error('Usage: node scripts/tool-mate.js <plan|comment|finalize> ...');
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
};
