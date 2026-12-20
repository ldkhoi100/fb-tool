// Packaged Code Mode runner template for /stats-fanpage.
// Read this file, replace the four placeholders below with JSON values from the
// current run, and send the resulting code to the Code Mode `execute` tool.
// Do not edit the rest of the runner unless the skill's Code Mode contract changes.

const TAB_ID = __FB_TOOL_TAB_ID__;
const PAGES = __FB_TOOL_PAGES_JSON__;
const SOURCE_RUN_ID = __FB_TOOL_SOURCE_RUN_ID__;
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

if (!TAB_ID) throw new Error('Replace __FB_TOOL_TAB_ID__ with a retained Facebook tab ID');
const pages = (Array.isArray(PAGES) ? PAGES : []).map(page => {
  const pageId = String(page && page.pageId || '').trim();
  if (!/^\d+$/.test(pageId)) throw new Error('Expected canonical numeric Page ID: ' + pageId);
  return {pageId, name: String(page && page.name || '').trim(), url: String(page && page.url || '').trim()};
});
if (!pages.length) throw new Error('Replace __FB_TOOL_PAGES_JSON__ with the selected Page list');
if (new Set(pages.map(page => page.pageId)).size !== pages.length) throw new Error('Pages must be unique by Page ID');
if (!SOURCE_RUN_ID) throw new Error('Replace __FB_TOOL_SOURCE_RUN_ID__ with the prepared sourceRunId (or "initial")');

const rules = Object.assign(
  {reelsPerPage: 5, reelCardScanLimit: 12, statsActionPauseMs: 600, statsZeroGridWaitMs: 2000, gridOperationTimeoutMs: 10000, retryLimit: 1},
  RULES || {}
);
const actionPauseMs = Number(rules.statsActionPauseMs);
const zeroGridWaitMs = Number(rules.statsZeroGridWaitMs);
const gridWaitMs = Number(rules.gridOperationTimeoutMs);
const localRereads = Math.max(0, Number(rules.retryLimit == null ? 1 : rules.retryLimit) || 0);
const checkedAt = new Date().toISOString();
const runKey = 'stats-code-' + Date.now();
const filename = 'fb-tool-stats-batch-' + Date.now() + '.json';
const metadata = {
  runKey,
  command: '/stats-fanpage',
  sourceRunId: SOURCE_RUN_ID,
  scope: pages.map(page => page.pageId),
  checkedAt,
  pages: Object.fromEntries(pages.map(page => [page.pageId, {name: page.name, url: page.url || ('https://www.facebook.com/profile.php?id=' + page.pageId)}]))
};
const pause = async (ms = actionPauseMs) => {
  if (Number.isFinite(ms) && ms > 0) await tools.browser.wait({tabID: TAB_ID, delayMs: Math.round(ms)});
};
const unwrap = value => value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'value') ? value.value : value;
const evaluate = async script => unwrap(await tools.browser.evaluate({tabID: TAB_ID, script}));

const readPage = async page => {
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
  const value = await evaluate(script);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid stats grid snapshot for Page ' + page.pageId);
  return value;
};

const downloadBatch = async payload => {
  const download = await evaluate(`(() => {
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
    const list = await tools.browser.files.list({tabID: TAB_ID});
    const candidate = ((list && list.files) || []).find(file => file && file.name === filename) || null;
    found = candidate && (!candidate.state || candidate.state === 'completed') ? candidate : null;
    if (!found) await tools.browser.wait({tabID: TAB_ID, delayMs: 250});
  }
  if (!found) throw new Error('Downloaded batch file not found or not completed: ' + filename);
  let got = null;
  let getError = null;
  for (let attempt = 0; attempt < 5 && !got; attempt += 1) {
    try { got = await tools.browser.files.get({tabID: TAB_ID, fileID: found.id}); }
    catch (error) { getError = error; await tools.browser.wait({tabID: TAB_ID, delayMs: 250}); }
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

for (const page of pages) {
  try {
  await pause();
  await tools.browser.navigate({tabID: TAB_ID, url: 'https://www.facebook.com/profile.php?id=' + encodeURIComponent(page.pageId) + '&sk=reels_tab'});
  await tools.browser.wait({tabID: TAB_ID, selector: '[role="main"]', timeout: Number.isFinite(gridWaitMs) ? gridWaitMs : 10000});
  let snap = await readPage(page);
  const zeroStarted = Date.now();
  while ((!snap.cards || snap.cards.length === 0) && !snap.explicitEmpty && !snap.unavailableMessage && !snap.temporaryUnavailableMessage && !snap.accessBlockMessage && !snap.checkpointMessage) {
    const elapsed = Date.now() - zeroStarted;
    if (elapsed >= zeroGridWaitMs) break;
    await pause();
    await tools.browser.wait({tabID: TAB_ID, delayMs: Math.max(0, Math.min(500, zeroGridWaitMs - elapsed))});
    snap = await readPage(page);
  }
  if (snap.cards && snap.cards.length > 0 && snap.cards.some(card => !cardComplete(card))) {
    for (let retry = 0; retry < localRereads && snap.cards.some(card => !cardComplete(card)); retry += 1) {
      await pause();
      snap = await readPage(page);
    }
  }
  if (snap.checkpointMessage) { stopped = {code: 'CHECKPOINT', message: snap.checkpointMessage, pageId: page.pageId}; break; }
  if (snap.accessBlockMessage) { stopped = {code: 'ACCESS_BLOCK', message: snap.accessBlockMessage, pageId: page.pageId}; break; }
  if (snap.identityMismatch) { stopped = {code: 'IDENTITY_MISMATCH', message: 'Page identity mismatch for ' + page.pageId, pageId: page.pageId}; break; }
  if (snap.temporaryUnavailableMessage) { stopped = {code: 'PAGE_NOT_AVAILABLE', message: snap.temporaryUnavailableMessage, pageId: page.pageId}; break; }
  if (snap.unavailableMessage) {
    const result = {page: {pageId: page.pageId}, kind: 'skipped', reason: 'unavailable', message: snap.unavailableMessage, observedAt: snap.observedAt || new Date().toISOString()};
    results.push(result);
    pageSummaries.push(summarize(result));
    continue;
  }
  if (!snap.cards || snap.cards.length === 0) {
    if (snap.explicitEmpty) {
      const result = {page: {pageId: page.pageId}, kind: 'committed', reason: 'empty', pageName: snap.pageName || '', followers: Number.isFinite(snap.followers) ? snap.followers : null, cards: [], observedAt: snap.observedAt || new Date().toISOString()};
      results.push(result);
      pageSummaries.push(summarize(result));
      continue;
    }
    stopped = {code: 'UNRESOLVED_GRID', message: 'No readable Reel cards or explicit empty state for Page ' + page.pageId};
    break;
  }
  if (!snap.cards.every(cardComplete)) {
    stopped = {code: 'UNRESOLVED_GRID', message: 'Incomplete Reel ID/Views fields for Page ' + page.pageId};
    break;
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
  results.push(result);
  pageSummaries.push(summarize(result));
  } catch (error) {
    if (!stopped) stopped = {code: error && error.code ? error.code : 'PAGE_ERROR', message: 'Page ' + page.pageId + ': ' + String(error && error.message || error), pageId: page.pageId};
    break;
  }
}

const summary = {
  pageCount: pages.length,
  processed: results.length,
  committed: results.filter(result => result.kind === 'committed').length,
  skipped: results.filter(result => result.kind === 'skipped').length,
  viewsSubtotal: results.filter(result => result.kind === 'committed').reduce((sum, result) => sum + (result.cards || []).reduce((s, card) => s + card.views, 0), 0),
  pages: pageSummaries
};
let batch = null;
if (results.length) {
  const payload = JSON.stringify({metadata, results});
  try {
    batch = await downloadBatch(payload);
  } catch (error) {
    if (!stopped) throw error;
    return {ok: false, stopped, metadata, summary, batch: null, error: 'Batch download failed: ' + String(error.message || error)};
  }
}
if (stopped) return {ok: false, stopped, metadata, summary, batch};
return {ok: true, metadata, summary, batch};
