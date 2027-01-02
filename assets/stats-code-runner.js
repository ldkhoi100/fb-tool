// Packaged Code Mode runner template for /stats-fanpage.
// Read this file, replace the five placeholders below with JSON values from the
// current run, and send the resulting code to the Code Mode `execute` tool.
// Do not edit the rest of the runner unless the skill's Code Mode contract changes.

const TAB_IDS = __FB_TOOL_TAB_IDS_JSON__;
const PAGES = __FB_TOOL_PAGES_JSON__;
const SOURCE_RUN_ID = __FB_TOOL_SOURCE_RUN_ID__;
const RUN_META = __FB_TOOL_RUN_META_JSON__;
const RULES = __FB_TOOL_RULES_JSON__;

const READER_URLS = [
  'https://raw.githubusercontent.com/ldkhoi100/fb-tool/main/assets/stats-code-reader.js',
  'https://cdn.jsdelivr.net/gh/ldkhoi100/fb-tool@main/assets/stats-code-reader.js'
];
let readerSource = '';
let readerError = null;
for (const base of READER_URLS) {
  try {
    const response = await fetch(base + '?cb=' + Date.now(), {cache: 'no-store'});
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const text = await response.text();
    if (!/function\s+readStatsGrid\s*\(/.test(text)) throw new Error('reader missing readStatsGrid');
    readerSource = text;
    readerError = null;
    break;
  } catch (error) {
    readerError = error;
  }
}
if (!readerSource) throw new Error('Could not load packaged stats reader: ' + String(readerError && readerError.message || readerError));

if (!Array.isArray(TAB_IDS)) throw new Error('Replace __FB_TOOL_TAB_IDS_JSON__ with an array of retained Facebook tab IDs (may be empty)');
const tabIds = [];
for (const raw of TAB_IDS) {
  const id = String(raw || '').trim();
  if (id && !tabIds.includes(id)) tabIds.push(id);
}
const pages = (Array.isArray(PAGES) ? PAGES : []).map(page => {
  const pageId = String(page && page.pageId || '').trim();
  if (!/^\d+$/.test(pageId)) throw new Error('Expected canonical numeric Page ID: ' + pageId);
  return {
    pageId,
    name: String(page && page.name || '').trim(),
    url: String(page && page.url || '').trim() || ('https://www.facebook.com/profile.php?id=' + pageId)
  };
});
if (!pages.length) throw new Error('Replace __FB_TOOL_PAGES_JSON__ with the selected Page list');
if (new Set(pages.map(page => page.pageId)).size !== pages.length) throw new Error('Pages must be unique by Page ID');
if (!SOURCE_RUN_ID) throw new Error('Replace __FB_TOOL_SOURCE_RUN_ID__ with the prepared sourceRunId (or "initial")');

const rules = Object.assign(
  {reelsPerPage: 5, reelCardScanLimit: 12, maxPageWorkers: 3, statsMaxPageWorkers: 2, statsAccessBlockWaitMs: 120000, statsAccessBlockWorkerLimit: 1, retryLimit: 1, statsActionPauseMs: 600,
    statsZeroGridWaitMs: 2000, gridOperationTimeoutMs: 10000, statsRecoveryDelayMs: 1000, statsRunnerRetryBudgetMs: 20000,
    pageSwitchSettleMs: 1500},
  RULES || {}
);
const actionPauseMs = Number(rules.statsActionPauseMs);
const zeroGridWaitMs = Number(rules.statsZeroGridWaitMs);
const gridWaitMs = Number.isFinite(Number(rules.gridOperationTimeoutMs)) ? Number(rules.gridOperationTimeoutMs) : 10000;
const pageSwitchSettleMs = Number.isFinite(Number(rules.pageSwitchSettleMs)) ? Math.max(0, Number(rules.pageSwitchSettleMs)) : 1500;
const localRereads = Math.max(0, Number(rules.retryLimit == null ? 1 : rules.retryLimit) || 0);
const recoveryDelayMs = Math.max(0, Number(rules.statsRecoveryDelayMs == null ? 1000 : rules.statsRecoveryDelayMs) || 0);
const retryBudgetMs = Math.max(0, Number(rules.statsRunnerRetryBudgetMs == null ? 20000 : rules.statsRunnerRetryBudgetMs) || 0);
const startedAt = Date.now();
const checkedAt = new Date().toISOString();

let metadata = null;
if (RUN_META && typeof RUN_META === 'object' && !Array.isArray(RUN_META)) {
  if (RUN_META.command !== '/stats-fanpage' || RUN_META.sourceRunId !== SOURCE_RUN_ID) {
    throw new Error('RUN_META does not match /stats-fanpage or sourceRunId');
  }
  if (!RUN_META.runKey || !Array.isArray(RUN_META.scope) || new Set(RUN_META.scope).size !== RUN_META.scope.length ||
      !RUN_META.pages || typeof RUN_META.pages !== 'object' || Array.isArray(RUN_META.pages)) {
    throw new Error('Invalid RUN_META; pass the previous runner metadata unchanged');
  }
  for (const page of pages) {
    if (!RUN_META.scope.includes(page.pageId)) throw new Error('Page outside RUN_META scope: ' + page.pageId);
  }
  metadata = RUN_META;
} else {
  metadata = {
    runKey: 'stats-code-' + Date.now(),
    command: '/stats-fanpage',
    sourceRunId: SOURCE_RUN_ID,
    scope: pages.map(page => page.pageId),
    checkedAt,
    pages: Object.fromEntries(pages.map(page => [page.pageId, {name: page.name, url: page.url}]))
  };
}
// /stats-fanpage worker tiers: <10 Pages => 1 worker, >=10 Pages => 2 workers; hard ceiling 2.
// A resumed call after an access warning passes rules.maxPageWorkers = 1 to cap that whole run.
const workerScopeCount = Math.max(1, Array.isArray(metadata.scope) && metadata.scope.length ? metadata.scope.length : pages.length);
const pageBasedWorkerLimit = workerScopeCount < 10 ? 1 : 2;
const statsCeiling = Math.max(1, Math.min(2, Number(rules.statsMaxPageWorkers) || 2));
const configuredWorkerLimit = Math.max(1, Math.min(statsCeiling, Number(rules.maxPageWorkers) || 3, pageBasedWorkerLimit, pages.length));
const tabsOpened = [];
if (tabIds.length < configuredWorkerLimit && tools.browser && tools.browser.tabs && typeof tools.browser.tabs.open === 'function') {
  while (tabIds.length < configuredWorkerLimit) {
    try {
      const opened = await tools.browser.tabs.open({url: 'about:blank', focus: false});
      const id = String(opened && opened.id || '').trim();
      if (!id || tabIds.includes(id)) break;
      tabIds.push(id);
      tabsOpened.push(id);
    } catch (error) {
      break;
    }
  }
}
if (!tabIds.length) throw new Error('No usable browser tab available and could not open a new tab');
const workerLimit = Math.max(1, Math.min(configuredWorkerLimit, tabIds.length));
const filename = 'fb-tool-stats-batch-' + Date.now() + '.json';

const pause = async (tabID, ms = actionPauseMs) => {
  if (Number.isFinite(ms) && ms > 0) await tools.browser.wait({tabID, delayMs: Math.round(ms)});
};
const unwrap = value => value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'value') ? value.value : value;
const evaluate = async (tabID, script) => unwrap(await tools.browser.evaluate({tabID, script}));

const readPage = async (tabID, page) => {
  const args = {
    pageId: page.pageId,
    url: page.url,
    reelsPerPage: Number(rules.reelsPerPage),
    reelCardScanLimit: Number(rules.reelCardScanLimit),
    followersOptional: true,
    waitForFollowers: false,
    observedAt: new Date().toISOString()
  };
  const script = '(() => {\n' + readerSource + '\nreturn readStatsGrid(' + JSON.stringify(args) + ');\n})()';
  const value = await evaluate(tabID, script);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid stats grid snapshot for Page ' + page.pageId);
  return value;
};

function parseRefLines(content) {
  const items = [];
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^@?(e\d+)\s+\[([^\]]+)\]\s+"((?:\\.|[^"])*)"/);
    if (!match) continue;
    let label = match[3];
    try { label = JSON.parse('"' + match[3] + '"'); } catch (_) { label = match[3]; }
    items.push({ref: match[1], role: match[2], label, line});
  }
  return items;
}

const forcedSwitchState = async tabID => {
  try {
    const value = await evaluate(tabID, `(() => {
      const href = location.href || '';
      const body = (document.body && document.body.innerText) || '';
      const forced = /\\/forced_account_switch(?:\\/|\\?|$)/i.test(href) || (/(?:Chuyển tài khoản|Switch account)/i.test(body) && /(?:Bạn cần chuyển sang|You need to switch to)/i.test(body) && /(?:Tiếp tục|Continue)/i.test(body));
      return {forced, href};
    })()`);
    return value && value.forced ? value : null;
  } catch (_) {
    return null;
  }
};

const handleForcedAccountSwitch = async tabID => {
  let saw = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const state = await forcedSwitchState(tabID);
    if (!state) return saw;
    saw = true;
    let clicked = false;
    for (const query of ['Tiếp tục', 'Continue']) {
      let found = null;
      try { found = await tools.browser.find({tabID, query, interactive: true, maxLines: 60, maxChars: 8000}); } catch (_) { found = null; }
      const items = parseRefLines(found && found.content).filter(item => /button|link/i.test(item.role) && /^(?:Tiếp tục|Continue)$/i.test(item.label));
      if (items.length) {
        await tools.browser.click({tabID, ref: items[0].ref});
        clicked = true;
        break;
      }
    }
    if (!clicked) { await pause(tabID); continue; }
    await pause(tabID);
    for (let wait = 0; wait < 30; wait += 1) {
      await tools.browser.wait({tabID, delayMs: 250});
      if (!(await forcedSwitchState(tabID))) return true;
    }
  }
  return saw;
};

const downloadBatch = async (payload, tabID) => {
  const download = await evaluate(tabID, `(() => {
    const data = ${JSON.stringify(payload)};
    const blob = new Blob([data], {type: 'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = ${JSON.stringify(filename)};
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return {ok: true, bytes: blob.size, filename: a.download};
  })()`);
  if (!download || !download.ok) throw new Error('Could not start batch download');
  let found = null;
  for (let attempt = 0; attempt < 20 && !found; attempt += 1) {
    const list = await tools.browser.files.list({tabID});
    const candidate = ((list && list.files) || []).find(file => file && file.name === filename) || null;
    found = candidate && (!candidate.state || candidate.state === 'completed') ? candidate : null;
    if (!found) await tools.browser.wait({tabID, delayMs: 250});
  }
  if (!found) throw new Error('Downloaded batch file not found or not completed: ' + filename);
  let got = null;
  let getError = null;
  for (let attempt = 0; attempt < 5 && !got; attempt += 1) {
    try { got = await tools.browser.files.get({tabID, fileID: found.id}); }
    catch (error) { getError = error; await tools.browser.wait({tabID, delayMs: 250}); }
  }
  if (!got) throw getError || new Error('Could not read completed batch file: ' + filename);
  const files = (got && got.files) || [];
  const file = files.find(item => item && item.id === found.id) || files.find(item => item && item.path);
  const path = (file && file.path) || (got && got.path) || '';
  if (!path) throw new Error('Browser file API did not return a server path for ' + filename);
  return {filename, fileID: found.id, path, bytes: Number(found.bytes || (download && download.bytes) || 0)};
};

const results = [];
const pageSummaries = [];
let stopped = null;
let retryLater = false;
let pending = pages.slice();
let retryStartedAt = null;
const diagnostics = [];
const attempts = new Map();
const order = new Map(pages.map((page, index) => [page.pageId, index]));
const cardComplete = card => card && /^\d+$/.test(String(card.id || '')) && typeof card.views === 'number' && Number.isFinite(card.views) && card.views >= 0;
const summarize = result => {
  const cards = result.cards || [];
  return {
    pageId: result.page.pageId,
    kind: result.kind,
    reason: result.reason || null,
    pageName: result.pageName || '',
    followers: Number.isFinite(result.followers) ? result.followers : null,
    cardCount: cards.length,
    viewsSubtotal: cards.reduce((sum, card) => sum + card.views, 0),
    observedAt: result.observedAt || null
  };
};
const recordFailure = (page, failure) => {
  const attempt = (attempts.get(page.pageId) || 0) + 1;
  attempts.set(page.pageId, attempt);
  diagnostics.push({pageId: page.pageId, attempt, code: failure.code || 'PAGE_ERROR', message: String(failure.message || failure), outcome: 'deferred'});
};

const scanPage = async (tabID, page) => {
  const targetUrl = 'https://www.facebook.com/profile.php?id=' + encodeURIComponent(page.pageId) + '&sk=reels_tab';
  await pause(tabID);
  await tools.browser.navigate({tabID, url: targetUrl});
  if (await handleForcedAccountSwitch(tabID)) {
    await tools.browser.navigate({tabID, url: targetUrl});
    await handleForcedAccountSwitch(tabID);
  }
  await tools.browser.wait({tabID, selector: '[role="main"]', timeout: gridWaitMs});
  await pause(tabID, pageSwitchSettleMs);
  let snap = await readPage(tabID, page);
  const loginWallBlocks = state => Boolean(state && state.loginWallMessage && (!state.cards || state.cards.length === 0) &&
    !state.explicitEmpty && !state.unavailableMessage && !state.temporaryUnavailableMessage && !state.accessBlockMessage && !state.checkpointMessage);
  // Public /stats-fanpage must not force a Facebook login. If a dismissible login prompt covers an otherwise public Page, close it and keep reading.
  if (loginWallBlocks(snap)) {
    try {
      if (typeof tools.browser.press === 'function') {
        await tools.browser.press({tabID, key: 'Escape'});
        await pause(tabID);
        await tools.browser.wait({tabID, delayMs: 300});
        snap = await readPage(tabID, page);
      }
    } catch (_) { /* best effort; public content may still be readable */ }
  }
  if (loginWallBlocks(snap)) {
    try {
      const mobileUrl = 'https://m.facebook.com/profile.php?id=' + encodeURIComponent(page.pageId) + '&sk=reels_tab';
      await tools.browser.navigate({tabID, url: mobileUrl});
      await tools.browser.wait({tabID, selector: '[role="main"]', timeout: gridWaitMs});
      await pause(tabID, pageSwitchSettleMs);
      const mobileSnap = await readPage(tabID, page);
      if (mobileSnap && (!mobileSnap.loginWallMessage || (mobileSnap.cards && mobileSnap.cards.length))) snap = mobileSnap;
    } catch (_) { /* keep the original snapshot when the public mobile fallback fails */ }
  }
  const zeroStarted = Date.now();
  while ((!snap.cards || snap.cards.length === 0) && !snap.explicitEmpty && !snap.unavailableMessage &&
         !snap.temporaryUnavailableMessage && !snap.accessBlockMessage && !snap.checkpointMessage && !snap.loginWallMessage) {
    const elapsed = Date.now() - zeroStarted;
    if (elapsed >= zeroGridWaitMs) break;
    await pause(tabID);
    await tools.browser.wait({tabID, delayMs: Math.max(0, Math.min(500, zeroGridWaitMs - elapsed))});
    snap = await readPage(tabID, page);
  }
  if (snap.cards && snap.cards.length > 0 && snap.cards.some(card => !cardComplete(card))) {
    for (let retry = 0; retry < localRereads && snap.cards.some(card => !cardComplete(card)); retry += 1) {
      await pause(tabID);
      snap = await readPage(tabID, page);
    }
  }
  if (snap.checkpointMessage) return {fatal: {code: 'CHECKPOINT', message: snap.checkpointMessage}};
  if (snap.accessBlockMessage) return {fatal: {code: 'ACCESS_BLOCK', message: snap.accessBlockMessage}};
  if (snap.identityMismatch) return {retry: {code: 'IDENTITY_MISMATCH', message: 'Page identity mismatch for ' + page.pageId}};
  if (snap.temporaryUnavailableMessage) return {retry: {code: 'PAGE_NOT_AVAILABLE', message: snap.temporaryUnavailableMessage}};
  if (snap.unavailableMessage) {
    return {result: {page: {pageId: page.pageId}, kind: 'skipped', reason: 'unavailable', message: snap.unavailableMessage, observedAt: snap.observedAt || new Date().toISOString()}};
  }
  if (!snap.cards || snap.cards.length === 0) {
    if (snap.explicitEmpty) {
      return {result: {page: {pageId: page.pageId}, kind: 'committed', reason: 'empty', pageName: snap.pageName || '', followers: Number.isFinite(snap.followers) ? snap.followers : null, cards: [], observedAt: snap.observedAt || new Date().toISOString()}};
    }
    if (snap.loginWallMessage) {
      return {retry: {code: 'LOGIN_WALL', message: snap.loginWallMessage + '; public Reels grid is not visible for Page ' + page.pageId}};
    }
    return {retry: {code: 'UNRESOLVED_GRID', message: 'No readable Reel cards or explicit empty state for Page ' + page.pageId}};
  }
  if (!snap.cards.every(cardComplete)) {
    return {retry: {code: 'UNRESOLVED_GRID', message: 'Incomplete Reel ID/Views fields for Page ' + page.pageId}};
  }
  const cards = snap.cards.map(card => ({
    id: card.id,
    url: card.url,
    views: card.views,
    viewsText: card.viewsText,
    observedAt: card.observedAt,
    slot: card.slot,
    domOrder: card.domOrder
  }));
  const result = {
    page: {pageId: page.pageId},
    kind: 'committed',
    reason: cards.length >= Number(rules.reelsPerPage) ? undefined : 'short-grid-unconfirmed',
    pageName: snap.pageName || '',
    followers: Number.isFinite(snap.followers) ? snap.followers : null,
    cards,
    observedAt: snap.observedAt || new Date().toISOString()
  };
  if (!result.reason) delete result.reason;
  return {result};
};

while (pending.length && !stopped) {
  if (retryStartedAt != null) {
    const elapsed = Date.now() - retryStartedAt;
    const remaining = retryBudgetMs - elapsed;
    if (remaining <= 0) { retryLater = true; break; }
    const delay = Math.min(recoveryDelayMs, remaining);
    if (delay > 0) await pause(tabIds[0], delay);
    if (Date.now() - retryStartedAt >= retryBudgetMs && recoveryDelayMs > 0) { retryLater = true; break; }
  }
  const roundPages = pending;
  pending = [];
  let cursor = 0;
  const workerCount = Math.min(workerLimit, tabIds.length, roundPages.length);
  const workers = [];
  for (let index = 0; index < workerCount; index += 1) {
    const tabID = tabIds[index];
    workers.push((async () => {
      while (!stopped) {
        const pageIndex = cursor++;
        const page = roundPages[pageIndex];
        if (!page) return;
        try {
          const outcome = await scanPage(tabID, page);
          if (outcome.fatal) {
            if (!stopped) stopped = {code: outcome.fatal.code, message: outcome.fatal.message, pageId: page.pageId};
            diagnostics.push({pageId: page.pageId, attempt: (attempts.get(page.pageId) || 0) + 1, code: outcome.fatal.code, message: outcome.fatal.message, outcome: 'stopped'});
            return;
          }
          if (outcome.retry) {
            recordFailure(page, outcome.retry);
            pending.push(page);
            continue;
          }
          if (outcome.result) {
            results.push(outcome.result);
            pageSummaries.push(summarize(outcome.result));
            if (attempts.has(page.pageId)) {
              diagnostics.push({pageId: page.pageId, attempt: attempts.get(page.pageId), code: 'RECOVERED', message: '', outcome: outcome.result.kind});
            }
          }
        } catch (error) {
          const failure = {code: error && error.code ? error.code : 'PAGE_ERROR', message: 'Page ' + page.pageId + ': ' + String(error && error.message || error)};
          recordFailure(page, failure);
          pending.push(page);
        }
      }
    })());
  }
  await Promise.all(workers);
  if (stopped) break;
  if (!pending.length) break;
  pending.sort((left, right) => (order.get(left.pageId) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.pageId) ?? Number.MAX_SAFE_INTEGER));
  if (retryStartedAt == null) retryStartedAt = Date.now();
}
if (retryLater && !stopped) {
  pending.sort((left, right) => (order.get(left.pageId) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.pageId) ?? Number.MAX_SAFE_INTEGER));
  stopped = {code: 'RETRY_LATER', message: 'Recovery budget reached with ' + pending.length + ' Page(s) unresolved', pageId: null, pendingCount: pending.length};
}
results.sort((left, right) => (order.get(left.page.pageId) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.page.pageId) ?? Number.MAX_SAFE_INTEGER));
pageSummaries.sort((left, right) => (order.get(left.pageId) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.pageId) ?? Number.MAX_SAFE_INTEGER));
const accessBlock = Boolean(stopped && stopped.code === 'ACCESS_BLOCK');
let retryPages = retryLater ? pending.slice() : [];
let retryAfterMs = null;
let reducedWorkerLimit = null;
if (accessBlock) {
  // Return every Page that has not produced a final snapshot yet so the agent can wait
  // statsAccessBlockWaitMs and resume the SAME run with max 1 worker.
  const finishedIds = new Set(results.map(result => result.page.pageId));
  retryPages = pages.filter(page => !finishedIds.has(page.pageId))
    .sort((left, right) => (order.get(left.pageId) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.pageId) ?? Number.MAX_SAFE_INTEGER));
  retryAfterMs = Number.isFinite(Number(rules.statsAccessBlockWaitMs)) ? Math.max(0, Number(rules.statsAccessBlockWaitMs)) : 120000;
  reducedWorkerLimit = Math.max(1, Math.min(1, Number(rules.statsAccessBlockWorkerLimit) || 1));
  stopped = {...stopped, retryAfterMs, reducedWorkerLimit, pendingCount: retryPages.length};
}
const summary = {
  pageCount: pages.length,
  scopePageCount: metadata.scope.length,
  workerTarget: configuredWorkerLimit,
  workerCount: Math.min(workerLimit, tabIds.length, pages.length),
  tabsOpened: tabsOpened.length,
  wallMs: Date.now() - startedAt,
  processed: results.length,
  committed: results.filter(result => result.kind === 'committed').length,
  skipped: results.filter(result => result.kind === 'skipped').length,
  viewsSubtotal: results.filter(result => result.kind === 'committed').reduce((sum, result) => sum + (result.cards || []).reduce((total, card) => total + card.views, 0), 0),
  pages: pageSummaries
};
let batch = null;
if (results.length) {
  const payload = JSON.stringify({metadata, results});
  try {
    batch = await downloadBatch(payload, tabIds[0]);
  } catch (error) {
    if (!stopped) throw error;
    return {ok: false, stopped, metadata, summary, batch: null, diagnostics, retryPages, ...(accessBlock ? {retryAfterMs, reducedWorkerLimit} : {}), tabIds: tabIds.slice(), error: 'Batch download failed: ' + String(error.message || error)};
  }
}
if (stopped) return {ok: false, stopped, metadata, summary, batch, diagnostics, retryPages, ...(accessBlock ? {retryAfterMs, reducedWorkerLimit} : {}), tabIds: tabIds.slice()};
return {ok: true, stopped: null, metadata, summary, batch, diagnostics, retryPages, ...(accessBlock ? {retryAfterMs, reducedWorkerLimit} : {}), tabIds: tabIds.slice()};
