// Packaged Code Mode runner template for /auto-update-link.
// Read this file, replace the four placeholders below with JSON values from
// the current run, and send the resulting code to the Code Mode execute tool.
// Do not edit the rest of the runner unless the skill's Code Mode contract changes.

const TAB_IDS = __FB_TOOL_TAB_IDS_JSON__;
const CANDIDATES = __FB_TOOL_CANDIDATES_JSON__;
const PRIOR_CHECKPOINT = __FB_TOOL_CHECKPOINT_JSON__;
const RULES = __FB_TOOL_RULES_JSON__;

const READER_URLS = [
  'https://raw.githubusercontent.com/ldkhoi100/fb-tool/main/assets/link-code-reader.js',
  'https://cdn.jsdelivr.net/gh/ldkhoi100/fb-tool@main/assets/link-code-reader.js'
];
const URL_RULES_URLS = [
  'https://raw.githubusercontent.com/ldkhoi100/fb-tool/main/scripts/url-rules.js',
  'https://cdn.jsdelivr.net/gh/ldkhoi100/fb-tool@main/scripts/url-rules.js'
];

async function loadPackagedSource(urls, marker, label) {
  let lastError = null;
  for (const base of urls) {
    try {
      const response = await fetch(base + '?cb=' + Date.now(), {cache: 'no-store'});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      if (!marker.test(text)) throw new Error(label + ' missing expected function');
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error('Could not load packaged ' + label + ': ' + String(lastError && lastError.message || lastError));
}

const rules = Object.assign({
  linkMaxWorkers: 4,
  maxPageWorkers: 4,
  uiPollIntervalMs: 150,
  commentRenderTimeoutMs: 8000,
  linkActionPauseMs: 300,
  linkBlockBackoffMs: 2000,
  linkRunnerBatchReels: 8
}, RULES || {});
const pollIntervalMs = Math.max(10, Number(rules.uiPollIntervalMs) || 150);
const renderTimeoutMs = Math.max(pollIntervalMs, Number(rules.commentRenderTimeoutMs) || 8000);
const actionPauseMs = Math.max(0, Number(rules.linkActionPauseMs) || 0);
const workerLimit = Math.max(1, Math.min(Number(rules.linkMaxWorkers) || 4, Number(rules.maxPageWorkers) || 4));
const batchLimit = Math.max(1, Number(rules.linkRunnerBatchReels) || 8);

if (!Array.isArray(TAB_IDS) || !TAB_IDS.length) throw new Error('Replace __FB_TOOL_TAB_IDS_JSON__ with retained Facebook tab IDs');
const tabIds = [];
for (const raw of TAB_IDS) {
  const id = String(raw || '').trim();
  if (id && !tabIds.includes(id)) tabIds.push(id);
}
if (!tabIds.length) throw new Error('Expected at least one retained Facebook tab ID');
if (!Array.isArray(CANDIDATES)) throw new Error('Replace __FB_TOOL_CANDIDATES_JSON__ with stored eligible Reel candidates');

const normalizeCandidate = (raw, index) => {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid candidate at index ' + index);
  const pageId = String(raw.pageId == null ? '' : raw.pageId).trim();
  const reelId = String(raw.reelId == null ? '' : raw.reelId).trim();
  if (!/^\d+$/.test(pageId)) throw new Error('Expected canonical numeric pageId: ' + pageId);
  if (!/^\d+$/.test(reelId)) throw new Error('Expected full numeric reelId: ' + reelId);
  const reelUrl = String(raw.reelUrl || '').trim() || ('https://www.facebook.com/reel/' + reelId);
  const pageUrl = String(raw.pageUrl || '').trim() || ('https://www.facebook.com/profile.php?id=' + pageId);
  return {
    key: pageId + ':' + reelId,
    pageId,
    pageName: String(raw.pageName || '').trim(),
    pageUrl,
    reelId,
    reelUrl
  };
};
const candidates = [];
const seenKeys = new Set();
for (let index = 0; index < CANDIDATES.length; index += 1) {
  const candidate = normalizeCandidate(CANDIDATES[index], index);
  if (seenKeys.has(candidate.key)) continue;
  seenKeys.add(candidate.key);
  candidates.push(candidate);
}
if (!candidates.length) throw new Error('No eligible stored ☣️ Reels to scan');

const prior = PRIOR_CHECKPOINT && typeof PRIOR_CHECKPOINT === 'object' && !Array.isArray(PRIOR_CHECKPOINT)
  ? PRIOR_CHECKPOINT
  : null;
if (prior && prior.schema && prior.schema !== 'fb_tool_link_checkpoint') throw new Error('Unexpected link checkpoint schema');
const priorResolved = new Map();
if (prior && Array.isArray(prior.resolved)) {
  for (const record of prior.resolved) {
    if (!record || typeof record !== 'object') continue;
    const pageId = String(record.pageId || '').trim();
    const reelId = String(record.reelId || '').trim();
    const result = String(record.result || '');
    if (!/^\d+$/.test(pageId) || !/^\d+$/.test(reelId) || !['linked', 'preserved'].includes(result)) continue;
    const key = pageId + ':' + reelId;
    if (!priorResolved.has(key)) priorResolved.set(key, record);
  }
}
const blockedPages = [];
const blockedPageIds = new Set();
if (prior && Array.isArray(prior.blockedPages)) {
  for (const record of prior.blockedPages) {
    if (!record || typeof record !== 'object' || !record.pageId) continue;
    const pageId = String(record.pageId).trim();
    if (!pageId || blockedPageIds.has(pageId)) continue;
    blockedPageIds.add(pageId);
    blockedPages.push(record);
  }
}

const unresolvedAll = candidates.filter(candidate => !priorResolved.has(candidate.key) && !blockedPageIds.has(candidate.pageId));
const batchCandidates = unresolvedAll.slice(0, batchLimit);
const orderByKey = new Map(candidates.map((candidate, index) => [candidate.key, index]));
const startedAt = Date.now();

const buildCheckpoint = (resolvedMap) => ({
  schema: 'fb_tool_link_checkpoint',
  version: 1,
  command: '/auto-update-link',
  runKey: prior && prior.runKey ? String(prior.runKey) : ('link-' + startedAt),
  updatedAt: new Date().toISOString(),
  resolved: [...resolvedMap.values()].sort((left, right) => {
    const leftOrder = orderByKey.has(left.key) ? orderByKey.get(left.key) : Number.MAX_SAFE_INTEGER;
    const rightOrder = orderByKey.has(right.key) ? orderByKey.get(right.key) : Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder;
  }),
  blockedPages: blockedPages.slice()
});

if (!batchCandidates.length) {
  const checkpoint = buildCheckpoint(priorResolved);
  const pendingCount = candidates.filter(candidate => !priorResolved.has(candidate.key) && !blockedPageIds.has(candidate.pageId)).length;
  return {
    ok: true,
    stopped: null,
    results: [],
    pageErrors: blockedPages.slice(),
    checkpoint,
    summary: {
      candidateCount: candidates.length,
      workerCount: 0,
      batchLimit,
      processedThisCall: 0,
      linkedThisCall: 0,
      preservedThisCall: 0,
      skippedPageCount: blockedPages.length,
      pageCommentsScanned: 0,
      pendingCount,
      hasMore: pendingCount > 0,
      elapsedMs: Date.now() - startedAt
    }
  };
}

const readerSource = await loadPackagedSource(READER_URLS, /function\s+readActiveReel\s*\(/, 'link reader');
const urlRulesSource = await loadPackagedSource(URL_RULES_URLS, /function\s+pageCommentLinkDecision\s*\(/, 'URL rules');

const unwrap = value => value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'value') ? value.value : value;
const sleep = async (tabID, ms) => {
  const delay = Math.round(Number(ms) || 0);
  if (delay > 0) await tools.browser.wait({tabID, delayMs: Math.max(1, delay)});
};
const actionPause = tabID => sleep(tabID, actionPauseMs);
const evaluate = async (tabID, script) => unwrap(await tools.browser.evaluate({tabID, script}));

const stopError = (code, message, extra) => {
  const error = new Error(message || code);
  error.stopCode = code;
  if (extra) Object.assign(error, extra);
  return error;
};
const pageSkipError = (message, state) => {
  const error = new Error(message || 'Content unavailable');
  error.pageUnavailable = true;
  if (state) error.readerState = state;
  return error;
};

let stopped = null;
const assertActive = () => {
  if (stopped) throw stopError(stopped.code, stopped.message, stopped);
};

const validReaderState = value => Boolean(
  value && typeof value === 'object' && !Array.isArray(value) &&
  typeof value.url === 'string' && typeof value.reelId === 'string' &&
  value.commentControl && typeof value.commentControl === 'object' &&
  typeof value.commentControl.found === 'boolean' &&
  (value.commentControl.count === null || typeof value.commentControl.count === 'number') &&
  value.commentPanel && typeof value.commentPanel === 'object' &&
  typeof value.commentPanel.open === 'boolean' &&
  Array.isArray(value.commentPanel.comments)
);

async function readReel(tabID, candidate) {
  const args = {
    pageId: candidate.pageId,
    pageName: candidate.pageName,
    reelId: candidate.reelId,
    reelUrl: candidate.reelUrl
  };
  const script = '(() => {\n' + readerSource + '\nreturn readActiveReel(' + JSON.stringify(args) + ');\n})()';
  const value = await evaluate(tabID, script);
  if (!validReaderState(value)) throw new Error('Invalid link reader result for Reel ' + candidate.reelId);
  return value;
}

async function decideLink(tabID, candidate, comment, hasSeeMore) {
  const args = {
    authorQualified: true,
    text: comment.text || '',
    anchors: Array.isArray(comment.anchors) ? comment.anchors : [],
    previews: [],
    hasSeeMore: Boolean(hasSeeMore),
    currentReelUrl: candidate.reelUrl
  };
  const script = '(() => {\n' + urlRulesSource + '\nreturn pageCommentLinkDecision(' + JSON.stringify(args) + ');\n})()';
  const value = await evaluate(tabID, script);
  if (!value || typeof value !== 'object' || !['linked', 'expand', 'continue'].includes(value.action)) {
    throw stopError('UNRESOLVED_DECISION', 'Invalid URL decision for comment ' + (comment.commentId || comment.id));
  }
  return value;
}

const normalizeName = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').replace(/\s+/g, ' ').trim().toLowerCase();
const profileId = raw => {
  if (!raw) return '';
  try {
    const url = new URL(raw, 'https://www.facebook.com');
    if (!/(?:^|\.)facebook\.com$/i.test(url.hostname)) return '';
    if (url.pathname === '/profile.php') {
      const id = url.searchParams.get('id') || '';
      return /^\d+$/.test(id) ? id : '';
    }
    const match = url.pathname.match(/^\/profile\/(\d+)(?:\/|$)/i);
    return match ? match[1] : '';
  } catch (_) { return ''; }
};
const profilePath = raw => {
  if (!raw) return '';
  try {
    const url = new URL(raw, 'https://www.facebook.com');
    if (!/(?:^|\.)facebook\.com$/i.test(url.hostname)) return '';
    if (url.pathname === '/profile.php') {
      const id = url.searchParams.get('id') || '';
      return /^\d+$/.test(id) ? '/profile.php?id=' + id : '';
    }
    return url.pathname.replace(/\/+$/, '') || '/';
  } catch (_) { return ''; }
};
function authorQualified(candidate, comment) {
  if (!comment) return false;
  const commentAuthorId = String(comment.authorId || '');
  if (/^\d+$/.test(commentAuthorId) && commentAuthorId === candidate.pageId) return true;
  const hrefId = profileId(comment.authorProfileUrl);
  if (hrefId && hrefId === candidate.pageId) return true;
  const authorPath = profilePath(comment.authorProfileUrl);
  const pagePath = profilePath(candidate.pageUrl);
  if (authorPath && pagePath && authorPath === pagePath && candidate.pageUrl) {
    if (/^\/profile\.php\?id=\d+$/.test(pagePath) || !/^\/profile\.php/.test(pagePath)) return true;
  }
  if (comment.hasAuthorBadge && comment.authorName && candidate.pageName &&
      normalizeName(comment.authorName) === normalizeName(candidate.pageName)) return true;
  return false;
}

async function waitForState(tabID, candidate, predicate, timeoutMs = renderTimeoutMs) {
  const deadline = Date.now() + Math.max(pollIntervalMs, Number(timeoutMs) || renderTimeoutMs);
  let last = null;
  let lastError = null;
  while (true) {
    try {
      last = await readReel(tabID, candidate);
      lastError = null;
    } catch (error) {
      last = null;
      lastError = error;
    }
    if (last) {
      if (last.checkpointMessage) throw stopError('CHECKPOINT', last.checkpointMessage);
      if (last.accessBlockMessage) throw stopError('ACCESS_BLOCK', last.accessBlockMessage);
      if (last.unavailableMessage) throw pageSkipError(last.unavailableMessage, last);
      if (last.pageUnavailableMessage) {
        const error = new Error(last.pageUnavailableMessage);
        error.pageUnavailableTemp = true;
        error.readerState = last;
        throw error;
      }
      if (predicate(last)) return last;
    }
    if (Date.now() >= deadline) {
      if (last) return last;
      throw stopError('UNRESOLVED_READ', 'DOM reader failed: ' + String(lastError && lastError.message || lastError));
    }
    await sleep(tabID, pollIntervalMs);
  }
}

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

async function findClickable(tabID, queries, matcher) {
  for (const query of queries) {
    if (!query) continue;
    let found = null;
    try {
      found = await tools.browser.find({tabID, query, interactive: true, maxLines: 100, maxChars: 60000});
    } catch (_) {
      continue;
    }
    const items = parseRefLines(found && found.content).filter(item => !matcher || matcher(item));
    if (items.length) return items;
  }
  return [];
}

const commentControlMatcher = item => /button/i.test(item.role) &&
  /^(?:Bình luận|Comment|Comments)(?:$|[,\s])/i.test(item.label) &&
  !/^(?:Bình luận dưới tên|Comment by|Bình luận bằng|Comment with|Bình luận với tư cách|Comment as)/i.test(item.label);

async function loadCandidate(tabID, candidate) {
  const deadline = Date.now() + Math.max(renderTimeoutMs * 2, 4000);
  let lastMessage = '';
  while (true) {
    assertActive();
    await actionPause(tabID);
    let navigation = null;
    let navigationError = null;
    try {
      navigation = await tools.browser.navigate({tabID, url: candidate.reelUrl});
    } catch (error) {
      navigationError = error;
    }
    if (navigation && navigation.loadError) lastMessage = String(navigation.loadError);
    if (navigationError) lastMessage = String(navigationError.message || navigationError);
    try {
      const state = await waitForState(tabID, candidate, current =>
        current.documentReady !== 'loading' &&
        String(current.reelId || '') === String(candidate.reelId) &&
        !current.reelIdentityMismatch && !current.pageIdentityMismatch &&
        !current.pageUnavailableMessage && !current.unavailableMessage
      , renderTimeoutMs);
      if (state && String(state.reelId || '') === String(candidate.reelId) && !state.identityMismatch &&
          !state.pageUnavailableMessage && !state.unavailableMessage && state.documentReady !== 'loading') {
        return state;
      }
      lastMessage = 'Reel identity/page not ready: ' + JSON.stringify({
        url: state && state.url, reelId: state && state.reelId, pageId: state && state.pageId, mismatch: state && state.identityMismatch
      });
    } catch (error) {
      if (error.stopCode || error.pageUnavailable) throw error;
      if (!error.pageUnavailableTemp) {
        if (Date.now() >= deadline) throw stopError('UNRESOLVED_NAVIGATION', String(error.message || error));
        await sleep(tabID, pollIntervalMs);
        continue;
      }
      lastMessage = String(error.message || error);
    }
    if (Date.now() >= deadline) {
      throw stopError('UNRESOLVED_NAVIGATION', 'Could not load Reel ' + candidate.reelId + (lastMessage ? ': ' + lastMessage : ''));
    }
    await sleep(tabID, pollIntervalMs);
  }
}

async function openComments(tabID, candidate, state) {
  const queries = [];
  if (state.commentControl.ariaLabel) queries.push(state.commentControl.ariaLabel);
  for (const query of ['Bình luận,', 'Comment,', 'Bình luận', 'Comments']) if (!queries.includes(query)) queries.push(query);
  const deadline = Date.now() + Math.max(renderTimeoutMs * 2, 4000);
  let latest = state;
  while (true) {
    assertActive();
    await actionPause(tabID);
    const choices = await findClickable(tabID, queries, commentControlMatcher);
    if (choices.length) {
      await tools.browser.click({tabID, ref: choices[0].ref});
      latest = await waitForState(tabID, candidate, current =>
        Boolean(current.commentPanel && current.commentPanel.open && (current.commentPanel.loaded || current.commentPanel.emptyState))
      , renderTimeoutMs);
      if (latest.commentPanel && latest.commentPanel.open) return latest;
    }
    if (Date.now() >= deadline) throw stopError('UNRESOLVED_PANEL', 'Comment panel did not open for Reel ' + candidate.reelId);
    await sleep(tabID, pollIntervalMs);
  }
}

async function expandComment(tabID, candidate, state, target) {
  const targetId = target.id;
  const deadline = Date.now() + Math.max(renderTimeoutMs * 2, 4000);
  let latest = state;
  while (true) {
    assertActive();
    const comments = (latest.commentPanel && latest.commentPanel.comments) || [];
    const exists = comments.find(comment => comment.id === targetId) || (target.commentId ? comments.find(comment => comment.commentId === target.commentId) : null);
    if (exists && !exists.hasSeeMore) return {state: latest, comment: exists};
    const seeMore = comments.filter(comment => comment.hasSeeMore);
    let targetIndex = seeMore.findIndex(comment => comment.id === targetId);
    if (targetIndex < 0) targetIndex = 0;
    const label = target.seeMoreLabel || 'Xem thêm';
    await actionPause(tabID);
    const choices = await findClickable(tabID, [label, 'Xem thêm', 'See more'], item =>
      /button/i.test(item.role) && /^(?:Xem thêm|See more)$/i.test(item.label)
    );
    let pool = choices;
    const contextual = choices.filter(item =>
      /(?:heading|dialog|region)\s+"(?:Bình luận|Comments?)"/i.test(item.line) ||
      (/(?:Bình luận|Comments?)/i.test(item.line) && !/(?:Xem thêm bình luận|View more comments)/i.test(item.label))
    );
    if (contextual.length) pool = contextual;
    const chosen = pool[Math.min(Math.max(targetIndex, 0), pool.length - 1)];
    if (!chosen) {
      if (Date.now() >= deadline) throw stopError('UNRESOLVED_EXPANSION', 'See more control not found for Reel ' + candidate.reelId);
      await sleep(tabID, pollIntervalMs);
      latest = await waitForState(tabID, candidate, current => Boolean(current.commentPanel && current.commentPanel.open), renderTimeoutMs);
      continue;
    }
    await tools.browser.click({tabID, ref: chosen.ref});
    let loaded = null;
    try {
      loaded = await waitForState(tabID, candidate, current => {
        if (!current.commentPanel || !current.commentPanel.open) return false;
        const list = current.commentPanel.comments || [];
        const updated = list.find(comment => comment.id === targetId) ||
          (target.commentId ? list.find(comment => comment.commentId === target.commentId) : null) ||
          list[target.index];
        return Boolean(updated && !updated.hasSeeMore);
      }, renderTimeoutMs);
    } catch (error) {
      if (error.stopCode || error.pageUnavailable || error.pageUnavailableTemp) throw error;
    }
    latest = loaded || await waitForState(tabID, candidate, current => Boolean(current.commentPanel && current.commentPanel.open), renderTimeoutMs);
    const list = (latest.commentPanel && latest.commentPanel.comments) || [];
    const updated = list.find(comment => comment.id === targetId) ||
      (target.commentId ? list.find(comment => comment.commentId === target.commentId) : null) ||
      list[target.index];
    if (updated && !updated.hasSeeMore) return {state: latest, comment: updated};
    if (Date.now() >= deadline) throw stopError('UNRESOLVED_EXPANSION', 'See more did not expand comment ' + targetId + ' for Reel ' + candidate.reelId);
  }
}

async function trySwitchAllComments(tabID, candidate, state) {
  assertActive();
  if (!state || !state.commentPanel || !state.commentPanel.sortControlText) return false;
  await actionPause(tabID);
  const optionMatcher = item =>
    /button|menuitem|option|combobox|radio/i.test(item.role) &&
    /^(?:Tất cả bình luận|All comments)$/i.test(item.label);
  let options = await findClickable(tabID, ['Tất cả bình luận', 'All comments'], optionMatcher);
  if (!options.length) {
    const openers = await findClickable(tabID, ['Phù hợp nhất', 'Most relevant'], item =>
      /button|menuitem|option|combobox/i.test(item.role) &&
      /^(?:Phù hợp nhất|Most relevant)$/i.test(item.label)
    );
    if (!openers.length) return false;
    await tools.browser.click({tabID, ref: openers[0].ref});
    await sleep(tabID, pollIntervalMs);
    options = await findClickable(tabID, ['Tất cả bình luận', 'All comments'], optionMatcher);
    if (!options.length) return false;
  }
  assertActive();
  await actionPause(tabID);
  await tools.browser.click({tabID, ref: options[0].ref});
  return true;
}

async function loadMoreComments(tabID, candidate, state, beforeCount, beforeIds) {
  const deadline = Date.now() + Math.max(renderTimeoutMs * 2, 4000);
  const queries = [];
  if (state.commentPanel.moreControlText) queries.push(state.commentPanel.moreControlText);
  for (const query of ['Xem thêm bình luận', 'View more comments', 'Xem thêm', 'View more']) if (!queries.includes(query)) queries.push(query);
  const moreMatcher = item => {
    if (!/button|menuitem|option|combobox/i.test(item.role)) return false;
    const label = String(item.label || '');
    if (state.commentPanel.moreControlText && label === state.commentPanel.moreControlText) return true;
    return /^(?:Xem thêm(?:\s+\d+)?\s+bình luận|Xem thêm bình luận|View more comments|View \d+ more comments)$/i.test(label);
  };
  const hasAdvanced = current => {
    if (!current.commentPanel || !current.commentPanel.open) return false;
    const list = current.commentPanel.comments || [];
    if (list.length > beforeCount) return true;
    return list.some(comment => !beforeIds.has(comment.id || ('idx-' + comment.index)));
  };
  let latest = state;
  while (true) {
    assertActive();
    await actionPause(tabID);
    const choices = await findClickable(tabID, queries, moreMatcher);
    if (!choices.length) {
      if (Date.now() >= deadline) throw stopError('UNRESOLVED_COMMENTS', 'More-comments control not found for Reel ' + candidate.reelId);
      await sleep(tabID, pollIntervalMs);
      latest = await waitForState(tabID, candidate, current => Boolean(current.commentPanel && current.commentPanel.open), renderTimeoutMs);
      continue;
    }
    await tools.browser.click({tabID, ref: choices[0].ref});
    let loaded = null;
    try {
      loaded = await waitForState(tabID, candidate, current => Boolean(current.commentPanel && current.commentPanel.open) && hasAdvanced(current), renderTimeoutMs);
    } catch (error) {
      if (error.stopCode || error.pageUnavailable || error.pageUnavailableTemp) throw error;
    }
    if (loaded && hasAdvanced(loaded)) return loaded;
    if (loaded) latest = loaded;
    if (Date.now() >= deadline) throw stopError('UNRESOLVED_COMMENTS', 'Loading more comments did not advance for Reel ' + candidate.reelId);
  }
}

const makeResult = (candidate, result, method, batchCount, commentsScanned, expandedCount, extra = {}) => ({
  key: candidate.key,
  pageId: candidate.pageId,
  pageName: candidate.pageName,
  pageUrl: candidate.pageUrl,
  reelId: candidate.reelId,
  reelUrl: candidate.reelUrl,
  result,
  linked: result === 'linked' ? '✅' : '☣️',
  method,
  batchCount: Number(batchCount) || 0,
  commentsScanned: Number(commentsScanned) || 0,
  expandedCount: Number(expandedCount) || 0,
  ...(extra.pageCommentsScanned !== undefined ? {pageCommentsScanned: Number(extra.pageCommentsScanned) || 0} : {}),
  ...(extra.commentId ? {commentId: extra.commentId} : {}),
  observedAt: new Date().toISOString()
});

async function processCandidate(tabID, candidate) {
  let state = await loadCandidate(tabID, candidate);
  if (state.commentControl.found && state.commentControl.count === 0 &&
      !(state.commentPanel.open && state.commentPanel.comments.length)) {
    await sleep(tabID, pollIntervalMs);
    const confirmed = await waitForState(tabID, candidate, current => current.documentReady === 'complete' && current.commentControl.found, renderTimeoutMs);
    if (confirmed.commentControl.found && confirmed.commentControl.count === 0 &&
        !(confirmed.commentPanel.open && confirmed.commentPanel.comments.length)) {
      return makeResult(candidate, 'preserved', 'zero-comments', 0, 0, 0);
    }
    state = confirmed;
  }
  if (!state.commentPanel.open) state = await openComments(tabID, candidate, state);
  const panelReady = current => Boolean(current.commentPanel && current.commentPanel.open && (current.commentPanel.loaded || current.commentPanel.emptyState));
  if (!panelReady(state)) state = await waitForState(tabID, candidate, panelReady, renderTimeoutMs);
  if (state.commentPanel && state.commentPanel.emptyState && !(state.commentPanel.comments || []).length) {
    return makeResult(candidate, 'preserved', 'empty-comments', 0, 0, 0);
  }
  if (!state.commentPanel || !state.commentPanel.open || !(state.commentPanel.comments || []).length) {
    throw stopError('UNRESOLVED_COMMENTS', 'Comment list did not load for Reel ' + candidate.reelId);
  }

  const seen = new Set();
  let commentsScanned = 0;
  let pageCommentsScanned = 0;
  let batches = 0;
  let expandedCount = 0;
  let sortTried = false;
  let current = state;
  while (true) {
    const comments = (current.commentPanel && current.commentPanel.comments) || [];
    const unseen = comments.filter(comment => !seen.has(comment.id || ('idx-' + comment.index)));
    if (unseen.length) batches += 1;
    for (const original of unseen) {
      const seenId = original.id || ('idx-' + original.index);
      seen.add(seenId);
      commentsScanned += 1;
      if (!authorQualified(candidate, original)) continue;
      pageCommentsScanned += 1;
      let target = original;
      let decision = await decideLink(tabID, candidate, target, target.hasSeeMore);
      while (decision.action === 'expand' && target.hasSeeMore) {
        const expansion = await expandComment(tabID, candidate, current, target);
        current = expansion.state;
        target = expansion.comment;
        expandedCount += 1;
        decision = await decideLink(tabID, candidate, target, target.hasSeeMore);
        if (decision.action === 'expand' && !target.hasSeeMore) decision = {action: 'continue'};
      }
      if (decision.action === 'linked') {
        return makeResult(candidate, 'linked', target === original ? 'visible' : 'expanded', batches, commentsScanned, expandedCount, {
          pageCommentsScanned,
          commentId: target.commentId || original.commentId || ''
        });
      }
    }
    const loadedComments = (current.commentPanel && current.commentPanel.comments) || [];
    const pageAuthoredLoaded = loadedComments.some(comment => authorQualified(candidate, comment));
    if (!pageAuthoredLoaded && !sortTried) {
      sortTried = true;
      assertActive();
      const clicked = await trySwitchAllComments(tabID, candidate, current);
      if (clicked) {
        current = await waitForState(tabID, candidate, next =>
          Boolean(next.commentPanel && next.commentPanel.open && (next.commentPanel.loaded || next.commentPanel.emptyState))
        , renderTimeoutMs);
        continue;
      }
    }
    if (current.commentPanel && current.commentPanel.hasMoreComments) {
      const before = current.commentPanel.comments || [];
      const beforeIds = new Set(before.map(comment => comment.id || ('idx-' + comment.index)));
      current = await loadMoreComments(tabID, candidate, current, before.length, beforeIds);
      continue;
    }
    break;
  }
  return makeResult(candidate, 'preserved', 'complete-comments', batches, commentsScanned, expandedCount, {pageCommentsScanned});
}

const queue = batchCandidates.slice();
const results = [];
const resolvedMap = new Map(priorResolved);
const workerCount = Math.min(workerLimit, tabIds.length, queue.length);

async function runWorker(tabID) {
  while (!stopped) {
    const candidate = queue.shift();
    if (!candidate) return;
    if (blockedPageIds.has(candidate.pageId)) continue;
    try {
      const result = await processCandidate(tabID, candidate);
      if (result) {
        results.push(result);
        resolvedMap.set(result.key, result);
      }
    } catch (error) {
      if (error && error.pageUnavailable) {
        if (!blockedPageIds.has(candidate.pageId)) {
          blockedPageIds.add(candidate.pageId);
          blockedPages.push({
            command: '/auto-update-link',
            pageId: candidate.pageId,
            pageName: candidate.pageName,
            pageUrl: candidate.pageUrl || ('https://www.facebook.com/profile.php?id=' + candidate.pageId),
            reelId: candidate.reelId,
            reelUrl: candidate.reelUrl,
            message: String(error.message || (error.readerState && error.readerState.unavailableMessage) || ''),
            checkedAt: new Date().toISOString()
          });
        }
        continue;
      }
      if (error && error.stopCode) {
        if (!stopped) stopped = {code: error.stopCode, message: String(error.message || error.stopCode), reelId: candidate.reelId, reelUrl: candidate.reelUrl};
        return;
      }
      if (error && error.pageUnavailableTemp) {
        if (!stopped) stopped = {code: 'UNRESOLVED_NAVIGATION', message: String(error.message || error), reelId: candidate.reelId, reelUrl: candidate.reelUrl};
        return;
      }
      if (!stopped) stopped = {code: 'UNEXPECTED_ERROR', message: String(error && error.message || error), reelId: candidate.reelId, reelUrl: candidate.reelUrl};
      return;
    }
  }
}

const workers = [];
for (let index = 0; index < workerCount; index += 1) workers.push(runWorker(tabIds[index]));
await Promise.all(workers);
results.sort((left, right) => (orderByKey.get(left.key) || 0) - (orderByKey.get(right.key) || 0));

const checkpoint = buildCheckpoint(resolvedMap);
const pendingCount = candidates.filter(candidate => !resolvedMap.has(candidate.key) && !blockedPageIds.has(candidate.pageId)).length;
const linkedThisCall = results.filter(result => result.result === 'linked').length;
const preservedThisCall = results.filter(result => result.result === 'preserved').length;
const summary = {
  candidateCount: candidates.length,
  workerCount,
  batchLimit,
  processedThisCall: results.length,
  linkedThisCall,
  preservedThisCall,
  skippedPageCount: blockedPages.length,
  pageCommentsScanned: results.reduce((sum, result) => sum + (result.pageCommentsScanned || 0), 0),
  pendingCount,
  hasMore: pendingCount > 0,
  elapsedMs: Date.now() - startedAt
};
return {ok: !stopped, stopped, results, pageErrors: blockedPages.slice(), checkpoint, summary};
