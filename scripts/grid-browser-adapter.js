'use strict';

const {readConfirmedPageName} = require('./read-page-name');

// Facebook Vietnamese Reel-card input only; dashboard output uses K/M/B/T.
// Keep self-contained so the exact function can also be loaded in browser orchestration.
function parseFacebookReelCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const text = String(value ?? '').normalize('NFC').trim().toUpperCase()
    .replace(/\u00a0/g, ' ').replace(/\s*(?:LƯỢT XEM|VIEWS?)\s*$/, '').trim();
  const match = text.match(/^(\d[\d.,]*)(?:\s*(NGHÌN|NGÀN|TRIỆU|TỶ|TỈ|K|M|B|T))?$/u);
  if (!match) return null;
  let number = match[1];
  if (match[2]) {
    if ((number.match(/[.,]/g) || []).length > 1) return null;
    number = number.replace(',', '.');
  } else if (/^\d{1,3}(?:[.,]\d{3})+$/.test(number)) number = number.replace(/[.,]/g, '');
  else if (/[.,]/.test(number)) return null;
  const scale = {K: 1e3, NGHÌN: 1e3, NGÀN: 1e3, T: 1e6, M: 1e6, TRIỆU: 1e6, B: 1e9, TỶ: 1e9, TỈ: 1e9}[match[2]] || 1;
  const result = Number(number) * scale;
  return Number.isFinite(result) && result >= 0 ? Math.round(result) : null;
}

// No external dependencies: load these two shared factories together in browser orchestration.
function createDirectDomReader({tab, rules, evaluateTimeoutSupported = true}) {
  if (typeof tab?.playwright?.evaluate !== 'function') throw new Error('Selected tab does not expose direct DOM evaluation');
  if (!(rules?.gridOperationTimeoutMs > 0)) throw new Error('Pass the current configured DOM timeout');
  return async function readDom(reader, args) {
    if (typeof reader !== 'function') throw new TypeError('DOM reader must be a direct function, not source text');
    const result = evaluateTimeoutSupported
      ? await tab.playwright.evaluate(reader, args, {timeoutMs: rules.gridOperationTimeoutMs})
      : await tab.playwright.evaluate(reader, args);
    if (result === undefined) throw new Error('DOM reader returned undefined; pass a direct function with an explicit return');
    return result;
  };
}

function createDirectGridAdapter({tab, rules, readGrid, readArgs = {}, navigatePage, waitForUnresolvedGrid, evaluateTimeoutSupported = true}) {
  if (typeof readGrid !== 'function') throw new TypeError('readGrid must be a direct function, not source text');
  const readDom = createDirectDomReader({tab, rules, evaluateTimeoutSupported});
  if (!(rules?.gridOperationTimeoutMs > 0) || !(rules?.reelsPerPage > 0) || !(rules?.reelCardScanLimit > 0)) throw new Error('Pass the current configured grid rules');
  if (navigatePage !== undefined && typeof navigatePage !== 'function') throw new TypeError('navigatePage must be a function');
  if (waitForUnresolvedGrid !== undefined && typeof waitForUnresolvedGrid !== 'function') throw new TypeError('waitForUnresolvedGrid must be a function');
  let lastSnapshot = null;

  function canonicalPage(page) {
    const pageId = String(typeof page === 'string' ? page : page?.pageId || '');
    if (!/^\d+$/.test(pageId)) throw new Error('Expected canonical numeric Page identity');
    const url = new URL(typeof page === 'string' ? `https://www.facebook.com/profile.php?id=${pageId}` : page.url);
    url.searchParams.set('sk', 'reels_tab');
    return {pageId, url: url.href};
  }

  return {
    readDom,
    async navigate(page) {
      lastSnapshot = null;
      const target = canonicalPage(page);
      if (navigatePage) await navigatePage(target);
      else await tab.goto(target.url);
    },
    async read(page, request) {
      const target = canonicalPage(page);
      const excluded = request.excludeSlots || [];
      const unresolved = lastSnapshot && !lastSnapshot.unavailableMessage && !lastSnapshot.identityMismatch && (
        !Array.isArray(lastSnapshot.cards) ||
        (!lastSnapshot.cards.length && !lastSnapshot.explicitEmpty) ||
        lastSnapshot.cards.some(card => card.views === null && !excluded.includes(card.slot))
      );
      // Only an actual missing grid/card field may trigger a semantic selector wait.
      if (!request.initial && unresolved && waitForUnresolvedGrid) await waitForUnresolvedGrid(target, request, lastSnapshot);
      const args = {...readArgs, ...target, ...request, excludeSlots: [...excluded], followersOptional: true, waitForFollowers: false,
        reelsPerPage: rules.reelsPerPage, reelCardScanLimit: rules.reelCardScanLimit, observedAt: new Date().toISOString()};
      const snapshot = await readDom(readGrid, args);
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Grid reader must return a snapshot object; use {} for a genuinely uninitialized grid');
      lastSnapshot = snapshot;
      return snapshot;
    }
  };
}

// Opt-in wrapper: existing /full-check and /auto-update-link paths are unchanged.
function createStatsPacedGridAdapter({pacer, waitForStatsGrid, nameCheckSelectors, ...options}) {
  if (typeof pacer?.run !== 'function' || typeof pacer.stop !== 'function' || typeof pacer.assertActive !== 'function') throw new Error('Share the stats action pacer across workers');
  if (typeof waitForStatsGrid !== 'function') throw new Error('Supply a bounded condition wait for unresolved stats fields');
  if (nameCheckSelectors !== undefined) {
    const grounded = selectors => selectors?.header && selectors?.heading;
    if (!grounded(nameCheckSelectors?.reels)
        || (nameCheckSelectors.profile && !grounded(nameCheckSelectors.profile))) {
      throw new Error('Pass grounded profile-header and name selectors for check-name');
    }
  }
  const navigate = options.navigatePage || (target => options.tab.goto(target.url));
  // Readiness waits belong to this worker, never inside the shared action lock.
  const base = createDirectGridAdapter({...options, waitForUnresolvedGrid: undefined,
    navigatePage: target => pacer.run(() => navigate(target))});
  async function readStatsPageName(page) {
    const pageId = String(typeof page === 'string' ? page : page.pageId);
    const read = async selectors => {
      const result = await pacer.run(() => base.readDom(readConfirmedPageName, {pageId, selectors}));
      if (result?.kind === 'blocked') {
        const error = Object.assign(new Error(result.reason), {accessBlocked: true});
        pacer.stop(error);
        throw error;
      }
      if (result?.pageId !== pageId || !['verified', 'unverified', 'unavailable'].includes(result.kind)) {
        throw new Error('Invalid Page name check result');
      }
      return result;
    };
    try {
      const initial = await read(nameCheckSelectors.reels);
      if (initial.kind !== 'unverified' || !nameCheckSelectors.profile) return initial;
      const url = 'https://www.facebook.com/profile.php?id=' + pageId;
      await pacer.run(() => navigate({pageId, url}));
      return await read(nameCheckSelectors.profile);
    } catch (error) {
      pacer.assertActive();
      if (error.operationUnsettled || error.accessBlocked) throw error;
      return {pageId, kind: 'unverified', reason: String(error.message || error)};
    }
  }
  return {...base, completeStatsPage: true,
    ...(nameCheckSelectors && {readStatsPageName}),
    stopStatsRun: error => pacer.stop(error),
    waitForStatsGrid: (page, request) => waitForStatsGrid(page, request),
    read(page, request) {
    pacer.assertActive();
    const read = async () => {
      const snapshot = await base.read(page, request);
      if (Array.isArray(snapshot.cards)) for (const card of snapshot.cards) {
        // Prefer the visible card text so a reader's generic T=trillion parser
        // cannot corrupt stats. Null remains unresolved and follows readiness.
        if (Object.hasOwn(card, 'viewsText') || typeof card.views === 'string') {
          card.views = parseFacebookReelCount(card.viewsText ?? card.views);
        }
      }
      return snapshot;
    };
    return request.initial ? read() : pacer.run(read);
  }};
}

if (typeof module !== 'undefined' && module.exports) module.exports = {parseFacebookReelCount, createDirectDomReader, createDirectGridAdapter, createStatsPacedGridAdapter};
