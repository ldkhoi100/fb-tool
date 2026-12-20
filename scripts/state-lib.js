'use strict';

const crypto = require('crypto');
const RULES = Object.freeze(require('../config/rules.json'));

const META_KEYS = [
  'checkedAt', 'comparisonText', 'completionText', 'pageCountText', 'pageCountDeltaText',
  'reelCountText', 'reelCountDeltaText', 'totalViewsText', 'totalViewsDeltaText',
  'totalViewsIcon', 'trendPageName', 'trendPageUrl', 'trendReelLabel', 'trendDetail',
  'followersPageName', 'followersPageUrl', 'followersDetail'
];
const STATUS = ['trend', 'fast', 'good', 'light', 'flat', 'down', 'new', 'nodata'];
const STATUS_ICONS = {trend: '🔥', fast: '🚀', good: '↗️', light: '↗️', flat: '—', down: '📉', new: '🆕', nodata: '⚠️'};
const SCHEMA_NAME = 'facebook_reel_stats';
const HISTORY_KEYS = ['full'];

function fail(path, reason) { throw new Error(`${path}: ${reason}`); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function exactObject(value, path, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected object');
  const actual = Object.keys(value).sort(); const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail(path, `expected exactly ${expected.join(', ')}`);
}
function string(value, path) { if (typeof value !== 'string') fail(path, 'expected string'); }
function deltaString(value, path) { string(value, path); if (/[()]/.test(value)) fail(path, 'store delta without parentheses'); }
function timestamp(value, path) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) || !Number.isFinite(Date.parse(value))) fail(path, 'expected ISO 8601 UTC timestamp');
}
function nonnegative(value, path, nullable = false, integer = false) {
  if (value === null && nullable) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) fail(path, 'expected nonnegative finite number');
}
function positiveInteger(value, path) { nonnegative(value, path, false, true); if (value < 1) fail(path, 'expected positive integer'); }
function metric(value, path) {
  exactObject(value, path, ['raw', 'text', 'deltaText', 'observedAt']); nonnegative(value.raw, `${path}.raw`, true); string(value.text, `${path}.text`); deltaString(value.deltaText, `${path}.deltaText`);
  if (value.observedAt !== null) timestamp(value.observedAt, `${path}.observedAt`); if (value.raw !== null && value.observedAt === null) fail(path, 'verified raw value needs observedAt');
}
function metricBaseline(value, path) {
  exactObject(value, path, ['raw', 'text', 'observedAt']); nonnegative(value.raw, `${path}.raw`, true); string(value.text, `${path}.text`);
  if (value.observedAt !== null) timestamp(value.observedAt, `${path}.observedAt`); if (value.raw !== null && value.observedAt === null) fail(path, 'verified raw value needs observedAt');
}
function validateOrderMap(order, map, orderPath, mapPath) {
  if (!Array.isArray(order)) fail(orderPath, 'expected array'); if (!map || typeof map !== 'object' || Array.isArray(map)) fail(mapPath, 'expected keyed object');
  if (new Set(order).size !== order.length) fail(orderPath, 'duplicate key'); if (Object.keys(map).length !== order.length || order.some(key => !Object.hasOwn(map, key))) fail(mapPath, 'keys must exactly match order array');
}
function validateBaseline(value, path) {
  exactObject(value, path, ['kind', 'checkedAt', 'pageOrder', 'pages']); if (value.kind !== 'full') fail(`${path}.kind`, 'expected full'); timestamp(value.checkedAt, `${path}.checkedAt`); validateOrderMap(value.pageOrder, value.pages, `${path}.pageOrder`, `${path}.pages`);
  value.pageOrder.forEach(pageId => {
    const p = `${path}.pages.${pageId}`; const page = value.pages[pageId]; if (!pageId) fail(p, 'empty Page ID'); exactObject(page, p, ['checkedAt', 'followers', 'reels']); timestamp(page.checkedAt, `${p}.checkedAt`); metricBaseline(page.followers, `${p}.followers`);
    if (!page.reels || typeof page.reels !== 'object' || Array.isArray(page.reels)) fail(`${p}.reels`, 'expected keyed object');
    for (const [reelId, reel] of Object.entries(page.reels)) { if (!/^\d+$/.test(reelId)) fail(`${p}.reels.${reelId}`, 'expected full numeric Reel ID key'); exactObject(reel, `${p}.reels.${reelId}`, ['views']); metricBaseline(reel.views, `${p}.reels.${reelId}.views`); }
  });
}
function validateCurrent(value, path) {
  exactObject(value, path, ['kind', 'checkedAt', 'comparisonText', 'rawTotals', 'meta', 'pageOrder', 'pages']); if (value.kind !== 'full') fail(`${path}.kind`, 'expected full'); timestamp(value.checkedAt, `${path}.checkedAt`); string(value.comparisonText, `${path}.comparisonText`);
  exactObject(value.rawTotals, `${path}.rawTotals`, ['pageCount', 'reelCount', 'totalViews']); nonnegative(value.rawTotals.pageCount, `${path}.rawTotals.pageCount`, false, true); nonnegative(value.rawTotals.reelCount, `${path}.rawTotals.reelCount`, false, true); nonnegative(value.rawTotals.totalViews, `${path}.rawTotals.totalViews`, true);
  exactObject(value.meta, `${path}.meta`, META_KEYS); META_KEYS.forEach(key => key.endsWith('DeltaText') ? deltaString(value.meta[key], `${path}.meta.${key}`) : string(value.meta[key], `${path}.meta.${key}`)); validateOrderMap(value.pageOrder, value.pages, `${path}.pageOrder`, `${path}.pages`);
  if (value.rawTotals.pageCount !== value.pageOrder.length) fail(path, 'pageCount mismatch'); let reelCount = 0;
  value.pageOrder.forEach((pageId, pageIndex) => {
    const p = `${path}.pages.${pageId}`; const page = value.pages[pageId]; if (!pageId) fail(p, 'empty Page ID'); exactObject(page, p, ['order', 'name', 'url', 'checkedAt', 'followers', 'reelCountText', 'reelOrder', 'reels', 'departedReels']);
    positiveInteger(page.order, `${p}.order`); if (page.order !== pageIndex + 1) fail(`${p}.order`, 'expected display order'); string(page.name, `${p}.name`); string(page.url, `${p}.url`); timestamp(page.checkedAt, `${p}.checkedAt`); metric(page.followers, `${p}.followers`); string(page.reelCountText, `${p}.reelCountText`); validateOrderMap(page.reelOrder, page.reels, `${p}.reelOrder`, `${p}.reels`); reelCount += page.reelOrder.length;
    page.reelOrder.forEach((reelKey, reelIndex) => {
      const q = `${p}.reels.${reelKey}`; const reel = page.reels[reelKey]; exactObject(reel, q, ['order', 'id', 'url', 'views', 'linked', 'velocity', 'status']); positiveInteger(reel.order, `${q}.order`); if (reel.order !== reelIndex + 1) fail(`${q}.order`, 'expected Page-local order');
      if (reel.id === null) { if (!/^_u\d+$/.test(reelKey)) fail(q, 'unresolved Reel needs _uN key'); } else { string(reel.id, `${q}.id`); if (!/^\d+$/.test(reel.id) || reel.id !== reelKey) fail(q, 'verified key must equal full Reel ID'); }
      string(reel.url, `${q}.url`); metric(reel.views, `${q}.views`); if (!['✅', '☣️', '❌'].includes(reel.linked)) fail(`${q}.linked`, 'invalid marker'); exactObject(reel.velocity, `${q}.velocity`, ['rawPerHour', 'text']);
      if (reel.velocity.rawPerHour !== null && (typeof reel.velocity.rawPerHour !== 'number' || !Number.isFinite(reel.velocity.rawPerHour))) fail(`${q}.velocity.rawPerHour`, 'expected finite number or null'); string(reel.velocity.text, `${q}.velocity.text`); exactObject(reel.status, `${q}.status`, ['kind', 'text']); if (!STATUS.includes(reel.status.kind)) fail(`${q}.status.kind`, 'invalid status'); string(reel.status.text, `${q}.status.text`);
    });
    if (!Array.isArray(page.departedReels)) fail(`${p}.departedReels`, 'expected array'); page.departedReels.forEach((item, index) => { const q = `${p}.departedReels[${index}]`; exactObject(item, q, ['order', 'id', 'url']); positiveInteger(item.order, `${q}.order`); string(item.id, `${q}.id`); if (!/^\d+$/.test(item.id)) fail(`${q}.id`, 'expected numeric Reel ID'); string(item.url, `${q}.url`); });
  });
  if (value.rawTotals.reelCount !== reelCount) fail(path, 'reelCount mismatch');
}
function emptyHistory() { return {full: []}; }

function validateHistoryEntry(value, path) {
  const hasPageViews = value && Object.hasOwn(value, 'pageViews');
  exactObject(value, path, ['checkedAt', 'totalViews', ...(hasPageViews ? ['pageViews'] : [])]);
  timestamp(value.checkedAt, `${path}.checkedAt`);
  nonnegative(value.totalViews, `${path}.totalViews`);
  if (!hasPageViews) return;
  if (!value.pageViews || typeof value.pageViews !== 'object' || Array.isArray(value.pageViews)) fail(`${path}.pageViews`, 'expected Page Views map');
  for (const [pageId, views] of Object.entries(value.pageViews)) {
    if (!pageId) fail(`${path}.pageViews`, 'empty Page ID');
    nonnegative(views, `${path}.pageViews.${pageId}`);
  }
}
function validateHistory(value, path) { exactObject(value, path, HISTORY_KEYS); if (!Array.isArray(value.full)) fail(`${path}.full`, 'expected array'); if (value.full.length > RULES.chartHistoryLimit) fail(`${path}.full`, `expected at most ${RULES.chartHistoryLimit} entries`); value.full.forEach((entry, index) => validateHistoryEntry(entry, `${path}.full[${index}]`)); }
const UNCONFIRMED_GRID_COMPLETION = 'Hoàn tất, có Page chưa xác nhận đủ Reel';
function isLegacyGridComparison(text) {
  return text === 'Tổng đo được: chưa xác nhận đủ Reel để so sánh'
    || text === 'Không so sánh tổng vì có Page chưa xác nhận đủ Reel';
}
function isLegacyGridWarning(state, error) {
  return error.command === '/stats-fanpage' && Object.hasOwn(state.current?.pages || {}, error.pageId)
    && /^Đã ghi \d+ Reel hiển thị\. Chưa xác nhận cuối danh sách\.$/.test(error.message);
}
function reportAccessErrors(state) {
  return (state?.runErrors || []).filter(error => !isLegacyGridWarning(state, error));
}
function hasUnconfirmedGrid(state) {
  return state?.current?.meta?.completionText === UNCONFIRMED_GRID_COMPLETION
    || Boolean(state?.runErrors?.some(error => isLegacyGridWarning(state, error)));
}
function measurementSkipped(state) {
  return reportAccessErrors(state).some(error => error.command !== '/auto-update-link');
}
function validateRunErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) fail('root.runErrors', 'expected nonempty array');
  const seen = new Set();
  errors.forEach((error, index) => {
    const p = `root.runErrors[${index}]`;
    exactObject(error, p, ['command', 'pageId', 'pageName', 'pageUrl', 'reelId', 'reelUrl', 'message', 'checkedAt']);
    // Historical error metadata may name a retired command; it cannot enable a workflow.
    if (typeof error.command !== 'string' || !/^\/[a-z]+(?:-[a-z]+)*$/.test(error.command)) fail(p, 'invalid command');
    for (const key of ['pageId', 'pageName', 'pageUrl', 'message']) string(error[key], `${p}.${key}`);
    if (!error.pageId || !error.pageUrl || !error.message) fail(p, 'Page identity, URL and message required');
    if (seen.has(error.pageId)) fail(p, 'duplicate skipped Page'); seen.add(error.pageId);
    if (error.reelId !== null && (typeof error.reelId !== 'string' || !/^\d+$/.test(error.reelId))) fail(p, 'expected full Reel ID or null');
    if (error.reelUrl !== null) string(error.reelUrl, `${p}.reelUrl`);
    timestamp(error.checkedAt, `${p}.checkedAt`);
  });
}
function validateStatsScope(scope) {
  exactObject(scope, 'root.statsScope', ['checkedAt', 'pageOrder', 'pages']);
  timestamp(scope.checkedAt, 'root.statsScope.checkedAt');
  validateOrderMap(scope.pageOrder, scope.pages, 'root.statsScope.pageOrder', 'root.statsScope.pages');
  if (!scope.pageOrder.length) fail('root.statsScope', 'expected nonempty stats-fanpage Page list');
  for (const pageId of scope.pageOrder) {
    if (typeof pageId !== 'string' || !pageId) fail('root.statsScope', 'expected canonical Page ID');
    const page = scope.pages[pageId];
    exactObject(page, `root.statsScope.pages.${pageId}`, ['name', 'url']);
    string(page.name, 'root.statsScope.name'); string(page.url, 'root.statsScope.url');
    if (!/^https?:\/\//.test(page.url)) fail('root.statsScope.url', 'expected Page URL');
  }
  return scope;
}
function validateState(state) {
  exactObject(state, 'root', ['schema', 'current', 'baselines', 'history', 'integrity', ...(Object.hasOwn(state, 'runErrors') ? ['runErrors'] : []), ...(Object.hasOwn(state, 'statsScope') ? ['statsScope'] : [])]); if (Object.hasOwn(state, 'statsScope')) validateStatsScope(state.statsScope); if (Object.hasOwn(state, 'runErrors')) validateRunErrors(state.runErrors); if (state.schema !== SCHEMA_NAME) fail('root.schema', `expected ${SCHEMA_NAME}`); exactObject(state.baselines, 'root.baselines', ['full']); if (state.current !== null) validateCurrent(state.current, 'root.current'); validateHistory(state.history, 'root.history'); if (state.baselines.full !== null) validateBaseline(state.baselines.full, 'root.baselines.full');
  if (state.current === null) { if (state.integrity !== null) fail('root.integrity', 'expected null without current report'); } else { exactObject(state.integrity, 'root.integrity', ['runId', 'payloadHash']); string(state.integrity.runId, 'root.integrity.runId'); string(state.integrity.payloadHash, 'root.integrity.payloadHash'); if (!/^[a-f0-9]{64}$/.test(state.integrity.payloadHash)) fail('root.integrity.payloadHash', 'expected SHA-256 hex'); const expected = calculatePayloadHash(state); if (state.integrity.payloadHash !== expected) fail('root.integrity.payloadHash', 'does not match state payload'); if (!state.integrity.runId.endsWith(expected.slice(0, 12))) fail('root.integrity.runId', 'does not match payload'); }
  return state;
}
function normalizeDeltaTexts(value) {
  if (Array.isArray(value)) return value.map(normalizeDeltaTexts); if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => { if (/deltaText$/i.test(key) && typeof child === 'string') { const text = child.trim(); return [key, /^\([^()]*\)$/.test(text) ? text.slice(1, -1).trim() : text]; } return [key, normalizeDeltaTexts(child)]; }));
}

function normalizeHistoryEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (typeof value.checkedAt !== 'string' && !Object.hasOwn(value, 'totalViewsText')) return value;
  return {
    checkedAt: value.checkedAt,
    totalViews: value.totalViews,
    ...(Object.hasOwn(value, 'pageViews') ? {pageViews: value.pageViews} : {})
  };
}
function normalizeHistoryList(value) {
  if (!Array.isArray(value)) return value;
  const entries = value.map(normalizeHistoryEntry);
  if (!entries.every(entry => entry && typeof entry.checkedAt === 'string' && Number.isFinite(Date.parse(entry.checkedAt))
    && typeof entry.totalViews === 'number' && Number.isFinite(entry.totalViews) && entry.totalViews >= 0)) return entries;
  const unique = new Map();
  for (const entry of entries) if (!unique.has(entry.checkedAt)) unique.set(entry.checkedAt, entry);
  return [...unique.values()].sort((left, right) => Date.parse(right.checkedAt) - Date.parse(left.checkedAt)).slice(0, RULES.chartHistoryLimit);
}
function normalizeLegacyReel(reel) { if (!reel || typeof reel !== 'object' || Array.isArray(reel)) return reel; const next = clone(reel); delete next.comments; delete next.shares; return next; }
function normalizeLegacyCurrent(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return report; const next = clone(report); next.kind = 'full'; if (next.rawTotals && typeof next.rawTotals === 'object') delete next.rawTotals.totalInteractions; if (next.meta && typeof next.meta === 'object') { delete next.meta.interactionsText; delete next.meta.interactionsDeltaText; }
  for (const page of Object.values(next.pages || {})) for (const [key, reel] of Object.entries(page?.reels || {})) page.reels[key] = normalizeLegacyReel(reel); return next;
}
function normalizeLegacyBaseline(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) return value; const next = clone(value); next.kind = 'full'; return next; }
function upgradeStateShape(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state; const sourceBaselines = state.baselines && typeof state.baselines === 'object' ? state.baselines : {}; const sourceHistory = state.history && typeof state.history === 'object' ? state.history : {}; const history = normalizeHistoryList([...(Array.isArray(sourceHistory.full) ? sourceHistory.full : []), ...(Array.isArray(sourceHistory.views) ? sourceHistory.views : [])]);
  return {schema: state.schema, current: normalizeLegacyCurrent(state.current), baselines: {full: normalizeLegacyBaseline(sourceBaselines.full || sourceBaselines.views || null)}, history: {full: Array.isArray(history) ? history : []}, integrity: Object.hasOwn(state, 'integrity') ? state.integrity : null, ...(Object.hasOwn(state, 'runErrors') ? {runErrors: clone(state.runErrors)} : {}), ...(Object.hasOwn(state, 'statsScope') ? {statsScope: clone(state.statsScope)} : {})};
}
function calculatePayloadHash(state) { return crypto.createHash('sha256').update(JSON.stringify({schema: state.schema, current: state.current, baselines: state.baselines, history: state.history, ...(Object.hasOwn(state, 'runErrors') ? {runErrors: state.runErrors} : {}), ...(Object.hasOwn(state, 'statsScope') ? {statsScope: state.statsScope} : {})})).digest('hex'); }
function sealState(input, options = {}) {
  const state = normalizeCompactMetricDisplays(upgradeStateShape(normalizeDeltaTexts(input)));
  if (!state.current) return {...state, integrity: null};
  if (!options.preserveLinked) {
    const {linkedMarkerForViews} = require('./report-rules');
    for (const page of Object.values(state.current.pages || {})) for (const reel of Object.values(page.reels || {})) {
      if (reel.linked === '❌' || reel.linked === '☣️') reel.linked = linkedMarkerForViews(reel.views);
    }
  }
  const payloadHash = calculatePayloadHash(state);
  return {...state, integrity: {runId: `${state.current.checkedAt}-${payloadHash.slice(0, 12)}`, payloadHash}};
}
function displayMetric(value) { return value.deltaText ? `${value.text} (${value.deltaText})` : value.text; }
function isZeroText(value) { return /^(?:≈)?[+\-−]?0(?:[.,]0+)?(?:[KMBT])?(?:\/H)?$/i.test(String(value || '').trim().replace(/\s+/g, '')); }
function velocityIsUnchanged(reel, baselineReel) {
  const currentViews = reel?.views?.raw; const previousViews = baselineReel?.views?.raw;
  const sameRawViews = typeof currentViews === 'number' && Number.isFinite(currentViews) && typeof previousViews === 'number' && Number.isFinite(previousViews) && currentViews === previousViews;
  // A stale/placeholder velocity of `0` must not override a real positive or
  // negative Views change. Zero K/H is valid only when Views itself is proven
  // unchanged (exact raw values or a verified zero Views delta).
  return sameRawViews || isZeroText(reel?.views?.deltaText);
}
function derivedVelocity(reel, baselineReel) {
  const currentViews = reel?.views; const previousViews = baselineReel?.views;
  const currentRaw = currentViews?.raw; const previousRaw = previousViews?.raw;
  const currentAt = Date.parse(currentViews?.observedAt || ''); const previousAt = Date.parse(previousViews?.observedAt || '');
  if (![currentRaw, previousRaw].every(value => typeof value === 'number' && Number.isFinite(value)) || !Number.isFinite(currentAt) || !Number.isFinite(previousAt)) return null;
  const elapsedHours = (currentAt - previousAt) / 3600000; if (!(elapsedHours > 0)) return null;
  const rawPerHour = (currentRaw - previousRaw) / elapsedHours;
  return {rawPerHour, text: `${dashboardCompactNumber(rawPerHour)}/H`};
}
function normalizeUnchangedVelocity(current, baseline) {
  const next = clone(current); if (!next) return next;
  for (const pageId of next.pageOrder || []) {
    const page = next.pages?.[pageId]; const baselinePage = baseline?.pages?.[pageId]; if (!page) continue;
    for (const reelKey of page.reelOrder || []) {
      const reel = page.reels?.[reelKey]; const baselineReel = reel?.id === null ? null : baselinePage?.reels?.[reel.id];
      if (velocityIsUnchanged(reel, baselineReel)) reel.velocity = {rawPerHour: 0, text: '0'};
      else if (isZeroText(reel?.velocity?.text) || reel?.velocity?.text === '?') {
        const derived = derivedVelocity(reel, baselineReel);
        reel.velocity = derived || {rawPerHour: null, text: '?'};
      }
    }
  }
  return next;
}
function normalizeCompactMetric(metricValue) {
  if (!metricValue || typeof metricValue !== 'object' || Array.isArray(metricValue)) return metricValue;
  const next = {...metricValue};
  if (typeof next.raw === 'number' && Number.isFinite(next.raw)) next.text = dashboardCompactNumber(next.raw);
  else if (typeof next.text === 'string') next.text = canonicalCompactText(next.text);
  if (typeof next.deltaText === 'string') next.deltaText = canonicalCompactText(next.deltaText);
  return next;
}
function normalizeCompactMetricDisplays(state) {
  const next = clone(state); const current = next?.current; if (!current) return next;
  const metaFields = ['pageCountText', 'pageCountDeltaText', 'reelCountText', 'reelCountDeltaText', 'totalViewsText', 'totalViewsDeltaText'];
  for (const field of metaFields) if (typeof current.meta?.[field] === 'string') current.meta[field] = canonicalCompactText(current.meta[field]);
  for (const pageId of current.pageOrder || []) {
    const page = current.pages?.[pageId]; if (!page) continue;
    page.followers = normalizeCompactMetric(page.followers);
    for (const reelKey of page.reelOrder || []) {
      const reel = page.reels?.[reelKey]; if (!reel) continue;
      reel.views = normalizeCompactMetric(reel.views);
      if (reel.velocity && typeof reel.velocity.text === 'string') reel.velocity = {...reel.velocity, text: canonicalCompactText(reel.velocity.text)};
    }
  }
  return next;
}
function followerDisplay(value) { return String(value || '').replace(/\s*(?:người theo dõi|followers?)\b/giu, '').replace(/\s*·\s*/g, ' · ').replace(/\s{2,}/g, ' ').trim(); }
function statusDisplay(kind, value) { const normalizedKind = STATUS.includes(kind) ? kind : 'nodata'; const text = String(value || '').trim().replace(/^(?:🔥|🚀|↗️?|—|📉|🆕|⚠️)\s*/u, ''); return text ? `${STATUS_ICONS[normalizedKind]} ${text}` : STATUS_ICONS[normalizedKind]; }
function dashboardTotalViewsIcon(value) { const icon = String(value || '').trim(); return icon === '💎' || icon === '📈' ? '🏆' : icon || '👁️'; }
const COMPACT_UNITS = [{suffix: 'T', value: 1e12}, {suffix: 'B', value: 1e9}, {suffix: 'M', value: 1e6}, {suffix: 'K', value: 1e3}];
function dashboardCompactNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const format = (number, suffix) => `${Number(number.toFixed(2)).toString().replace('.', ',')}${suffix}`;
  const absolute = Math.abs(value);
  let unitIndex = COMPACT_UNITS.findIndex(unit => absolute >= unit.value);
  if (unitIndex === -1) return Math.round(value).toLocaleString('vi-VN');
  let unit = COMPACT_UNITS[unitIndex]; let scaled = value / unit.value;
  // Promote values that round to 1000 of the current unit (for example 1000K → 1M).
  while (unitIndex > 0 && Math.abs(Number(scaled.toFixed(2))) >= 1000) {
    unitIndex -= 1; unit = COMPACT_UNITS[unitIndex]; scaled = value / unit.value;
  }
  return format(scaled, unit.suffix);
}
function canonicalCompactText(value) {
  const original = String(value ?? '').trim(); if (!original) return original;
  const match = original.match(/^(≈)?\s*([+−-])?\s*(\d+(?:[.,]\d+)?)\s*([KMBT])?\s*(\/H)?$/i);
  if (!match) return original;
  const magnitude = Number(match[3].replace(',', '.')) * ({K: 1e3, M: 1e6, B: 1e9, T: 1e12}[String(match[4] || '').toUpperCase()] || 1);
  if (!Number.isFinite(magnitude)) return original;
  const sign = match[2] === '-' || match[2] === '−' ? '-' : match[2] === '+' ? '+' : '';
  const formatted = dashboardCompactNumber(sign === '-' ? -magnitude : magnitude);
  const unsigned = sign === '-' && formatted.startsWith('-') ? formatted.slice(1) : formatted;
  return `${match[1] || ''}${sign}${unsigned}${match[5] || ''}`;
}
function dashboardDeltaNumber(value) { const match = String(value || '').trim().replace(',', '.').match(/^([+-])\s*(\d+(?:\.\d+)?)([KMBT])?$/i); if (!match) return null; const multiplier = {K: 1e3, M: 1e6, B: 1e9, T: 1e12}[String(match[3] || '').toUpperCase()] || 1; return (match[1] === '-' ? -1 : 1) * Number(match[2]) * multiplier; }
function baselineViewsTotal(baseline) { if (!baseline) return null; let total = 0; let count = 0; for (const pageId of baseline.pageOrder || []) for (const reel of Object.values(baseline.pages?.[pageId]?.reels || {})) if (typeof reel.views?.raw === 'number' && Number.isFinite(reel.views.raw)) { total += reel.views.raw; count += 1; } return count ? total : null; }
function dashboardElapsedLabel(currentAt, previousAt) { const elapsedMinutes = Math.max(0, (Date.parse(currentAt) - Date.parse(previousAt)) / 60000); if (!Number.isFinite(elapsedMinutes) || elapsedMinutes <= 0) return 'Mốc trước'; if (elapsedMinutes < 60) return `${Math.max(1, Math.round(elapsedMinutes))}m`; if (elapsedMinutes < 1440) { const hours = Math.floor(elapsedMinutes / 60); const minutes = Math.round(elapsedMinutes % 60); return minutes ? `${hours}h${minutes}m` : `${hours}h`; } const days = Math.floor(elapsedMinutes / 1440); const hours = Math.round((elapsedMinutes % 1440) / 60); return hours ? `${days}d${hours}h` : `${days}d`; }
function dashboardElapsedHuman(currentAt, previousAt) { const elapsedMinutes = (Date.parse(currentAt) - Date.parse(previousAt)) / 60000; if (!Number.isFinite(elapsedMinutes) || elapsedMinutes <= 0) return ''; const totalMinutes = Math.max(1, Math.round(elapsedMinutes)); const days = Math.floor(totalMinutes / 1440); const hours = Math.floor((totalMinutes % 1440) / 60); const minutes = totalMinutes % 60; if (days) return hours && minutes ? `${days} ngày ${hours} giờ ${minutes} phút` : hours ? `${days} ngày ${hours} giờ` : minutes ? `${days} ngày ${minutes} phút` : `${days} ngày`; if (hours) return minutes ? `${hours} giờ ${minutes} phút` : `${hours} giờ`; return `${minutes} phút`; }
function dashboardHistoryEntries(state) {
  const current = state.current; const currentAt = Date.parse(current.checkedAt); const entries = new Map(); for (const entry of Array.isArray(state.history?.full) ? state.history.full : []) { const checkedAt = Date.parse(entry?.checkedAt); if (!Number.isFinite(checkedAt) || checkedAt >= currentAt || typeof entry.totalViews !== 'number' || !Number.isFinite(entry.totalViews)) continue; if (!entries.has(entry.checkedAt)) entries.set(entry.checkedAt, {...entry}); }
  const baseline = state.baselines?.full;
  const baselineAt = Date.parse(baseline?.checkedAt);
  const totalViews = baselineViewsTotal(baseline);
  if (baselineAt < currentAt && totalViews !== null && !entries.has(baseline.checkedAt)) {
    const pageViews = Object.fromEntries(baseline.pageOrder.flatMap(id => {
      const values = Object.values(baseline.pages[id]?.reels || {}).map(reel => reel.views?.raw);
      return values.length && values.every(Number.isFinite) ? [[id, values.reduce((sum, value) => sum + value, 0)]] : [];
    }));
    entries.set(baseline.checkedAt, {checkedAt: baseline.checkedAt, totalViews, pageViews});
  }
  return [...entries.values()].sort((left, right) => Date.parse(right.checkedAt) - Date.parse(left.checkedAt)).slice(0, RULES.chartHistoryLimit);
}
function aggregateComparisonNote(state) {
  const supplied = state?.current?.meta?.comparisonText;
  const subtotal = isLegacyGridComparison(supplied) ? '' : supplied || '';
  if (/^Cùng \d+ Page|^Tổng đo được:/.test(subtotal)) return subtotal;
  if (measurementSkipped(state)) return 'Không so sánh tổng do có Page bỏ qua';
  // This sealed measurement note survives later link-only runs that clear runErrors.
  return /^Không so sánh tổng do (?:có Page bỏ qua|danh sách Page thay đổi)$/.test(subtotal) ? subtotal : '';
}

function measuredPageViews(report, excluded = new Set()) {
  const totals = new Map();
  for (const id of report.pageOrder) {
    if (excluded.has(id)) continue;
    const page = report.pages[id];
    const values = page.reelOrder.map(key => page.reels[key]?.views?.raw);
    if (values.every(Number.isFinite)) totals.set(id, values.reduce((sum, value) => sum + value, 0));
  }
  return totals;
}
function compareMeasuredPages(current, previous) {
  const previousViews = previous ? measuredPageViews(previous) : new Map();
  let count = 0, before = 0, after = 0;
  for (const [id, views] of measuredPageViews(current)) {
    if (!previousViews.has(id)) continue;
    count++; after += views; before += previousViews.get(id);
  }
  const delta = after - before;
  const deltaText = count ? (delta === 0 ? '0' : `${delta > 0 ? '+' : '-'}${dashboardCompactNumber(Math.abs(delta))}`) : '';
  const change = delta === 0 ? 'Không đổi' : `${delta > 0 ? 'Tăng' : 'Giảm'} ${dashboardCompactNumber(Math.abs(delta))}`;
  const note = count ? `Cùng ${count} Page có dữ liệu ở hai lần: ${change} Views (so với ${dashboardCheckedAt(previous.checkedAt)}); tổng hiện tại chỉ gồm ${current.pageOrder.length} Page đã đo` : `Tổng đo được: ${current.pageOrder.length} Page; chưa có Page chung để so sánh`;
  return {note, deltaText};
}
function chatViewsChange(state) {
  if (/^Cùng \d+ Page/.test(aggregateComparisonNote(state))) {
    const supplied = state.current.meta.totalViewsDeltaText;
    return supplied === '0' ? 'Không đổi trên cùng nhóm Page' : `${supplied.startsWith('-') ? 'Giảm' : 'Tăng'} ${supplied.replace(/^[+-]/, '')} trên cùng nhóm Page`;
  }
  if (aggregateComparisonNote(state)) return aggregateComparisonNote(state);
  const current = state.current;
  const supplied = canonicalCompactText(current.meta?.totalViewsDeltaText || '').replace(/\s+/g, '');
  const signed = supplied.match(/^(≈)?([+-])(.+)$/);
  if (signed) return `${signed[2] === '+' ? 'Tăng' : 'Giảm'} ${signed[1] || ''}${signed[3]}`;
  if (/^0(?:[.,]0+)?(?:[KMBT])?$/i.test(supplied)) return 'Không đổi';
  const previous = dashboardHistoryEntries(state)[0];
  const currentTotal = current.rawTotals?.totalViews;
  if (previous && typeof currentTotal === 'number' && Number.isFinite(currentTotal)) {
    const delta = currentTotal - previous.totalViews;
    if (delta === 0) return 'Không đổi';
    return `${delta > 0 ? 'Tăng' : 'Giảm'} ${dashboardCompactNumber(Math.abs(delta))}`;
  }
  return 'Chưa có dữ liệu so sánh';
}
function chatComparison(state) {
  if (aggregateComparisonNote(state)) return `So với lần trước: ${aggregateComparisonNote(state)}`;
  const current = state.current;
  const previous = dashboardHistoryEntries(state)[0];
  if (!previous || typeof current.rawTotals?.totalViews !== 'number' || typeof previous.totalViews !== 'number') return 'So với lần trước: Chưa có dữ liệu so sánh';
  const delta = current.rawTotals.totalViews - previous.totalViews;
  const change = delta === 0 ? 'Không đổi Views' : `${delta > 0 ? 'Tăng' : 'Giảm'} ${dashboardCompactNumber(Math.abs(delta))} Views`;
  const previousAt = dashboardCheckedAt(previous.checkedAt);
  const elapsed = dashboardElapsedHuman(current.checkedAt, previous.checkedAt);
  return `So với lần trước (${previousAt}${elapsed ? `, cách ${elapsed}` : ''}): ${change}`;
}
function buildChatSummary(state) {
  if (!state?.current) fail('root.current', 'chat summary requires current report');
  const current = state.current; const linked = {'✅': 0, '❌': 0, '☣️': 0};
  for (const pageId of current.pageOrder) for (const reelKey of current.pages[pageId].reelOrder) linked[current.pages[pageId].reels[reelKey].linked] += 1;
  const totalViews = current.meta?.totalViewsText || dashboardCompactNumber(current.rawTotals.totalViews) || 'Không có dữ liệu';
  const errors = reportAccessErrors(state);
  const completion = hasUnconfirmedGrid(state)
    ? `Đã ghi số liệu ${current.rawTotals.pageCount} Page${errors.length ? `, bỏ qua ${errors.length} Page` : ''}:`
    : !errors.length ? `Đã quét đủ ${current.rawTotals.pageCount} Page:` : measurementSkipped(state) ? `Đã đo ${current.rawTotals.pageCount} Page; bỏ qua ${errors.length} Page:` : `Số liệu đã lưu: ${current.rawTotals.pageCount} Page; lượt kiểm tra link bỏ qua ${errors.length} Page:`;
  const errorText = errors.length ? '\n\nPage bỏ qua / Lỗi truy cập:\n' + errors.map(error => {
    const label = error.pageName || error.pageUrl || 'Page không xác định';
    const where = error.pageName && error.pageUrl ? `: ${error.pageUrl}` : '';
    const reel = error.reelUrl ? ` · Reel: ${error.reelUrl}` : '';
    return `- ${label}${where}${reel} — ${error.message} (${dashboardCheckedAt(error.checkedAt)}, giờ Việt Nam)`;
  }).join('\n') : '';
  return `Cập nhật: ${dashboardCheckedAt(current.checkedAt)} (giờ Việt Nam)\n${chatComparison(state)}\n\n${completion}\n\n- ${current.rawTotals.reelCount} Reel · ${totalViews} Views (${chatViewsChange(state)})\n- Linked: ${linked['✅']} ✅ · ${linked['❌']} ❌ · ${linked['☣️']} ☣️${errorText}`;
}
function dashboardComparisonText(state) { const current = state.current; const note = String(current.meta?.comparisonText || current.comparisonText || '').trim(); const supplied = isLegacyGridComparison(note) ? '' : note; const previous = dashboardHistoryEntries(state)[0]; const duration = previous ? dashboardElapsedHuman(current.checkedAt, previous.checkedAt) : ''; const generic = !supplied || (/so\s*với\s*lần\s*trước/i.test(supplied) && !/\d/.test(supplied)); return duration && generic ? `So với lần trước: ${duration}` : supplied; }
function dashboardCheckedAt(value, fallback) { const candidate = String(value || '').trim() || String(fallback || '').trim(); const parsed = Date.parse(candidate); if (!Number.isFinite(parsed)) return candidate; const parts = new Intl.DateTimeFormat('vi-VN', {timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric', hourCycle: 'h23'}).formatToParts(new Date(parsed)); const values = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value])); return `${values.hour}:${values.minute} ${values.day}-${values.month}-${values.year}`; }

function legacyChartComparison(current, pageCount, totalViews) {
  // Older reports recorded the comparison date and rounded delta, but no Page-level history.
  const note = current.meta.comparisonText || current.comparisonText || '';
  const match = note.match(/^Cùng (\d+) Page có dữ liệu ở hai lần: .*?\(so với (\d{2}:\d{2}) (\d{2})-(\d{2})-(\d{4})\)/);
  if (!match || Number(match[1]) !== pageCount) return null;
  const deltaText = current.meta.totalViewsDeltaText;
  const delta = deltaText === '0' ? 0 : dashboardDeltaNumber(deltaText);
  const checkedAt = `${match[5]}-${match[4]}-${match[3]}T${match[2]}:00+07:00`;
  if (delta === null || totalViews - delta < 0 || !(Date.parse(checkedAt) < Date.parse(current.checkedAt))) return null;
  return {checkedAt, totalViews: totalViews - delta, approximate: true};
}

function dashboardChart(state) {
  const current = state.current;
  const errors = (state.runErrors || []).filter(error => error.command !== '/auto-update-link'
    && !/^Đã ghi \d+ Reel hiển thị\. Chưa xác nhận cuối danh sách\.$/.test(error.message));
  const currentViews = measuredPageViews(current, new Set(errors.map(error => error.pageId)));
  const currentTotal = current.rawTotals.totalViews;
  if (!Number.isFinite(currentTotal) || !current.pageOrder.length || (errors.length && !currentViews.size)) {
    return {points: [], currentText: current.meta.totalViewsText, deltaText: ''};
  }

  const note = aggregateComparisonNote(state);
  const scopeChanged = /danh sách Page thay đổi$/.test(note);
  const history = scopeChanged ? [] : dashboardHistoryEntries(state);
  let pageIds = [...currentViews.keys()];
  const measuredEntries = [];
  for (const entry of history) {
    if (!entry.pageViews) continue;
    const shared = pageIds.filter(id => Number.isFinite(entry.pageViews[id]));
    if (!shared.length) continue;
    pageIds = shared;
    measuredEntries.push(entry);
  }

  const sum = lookUp => pageIds.reduce((total, id) => total + lookUp(id), 0);
  const sameScope = !note && !errors.length && pageIds.length === current.pageOrder.length
    && measuredEntries.every(entry => Object.keys(entry.pageViews).length === pageIds.length);
  const usable = sameScope ? history.filter(entry => !entry.pageViews || measuredEntries.includes(entry)) : measuredEntries;
  const currentValue = measuredEntries.length || errors.length ? sum(id => currentViews.get(id)) : currentTotal;
  const entries = usable.map(entry => ({
    checkedAt: entry.checkedAt,
    totalViews: entry.pageViews ? sum(id => entry.pageViews[id]) : entry.totalViews
  }));
  if (!scopeChanged && pageIds.length === currentViews.size && pageIds.length === current.pageOrder.length) {
    const legacy = legacyChartComparison(current, pageIds.length, currentValue);
    if (legacy && !entries.some(entry => Math.floor(Date.parse(entry.checkedAt) / 60000) === Math.floor(Date.parse(legacy.checkedAt) / 60000))) {
      entries.push(legacy);
    }
  }

  entries.sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
  const latest = entries[0];
  const delta = latest ? currentValue - latest.totalViews : null;
  const deltaText = delta === null ? '' : `${latest.approximate ? '≈' : ''}${delta > 0 ? '+' : ''}${dashboardCompactNumber(delta)}`;
  const currentText = currentValue === currentTotal && current.meta.totalViewsText
    ? current.meta.totalViewsText : dashboardCompactNumber(currentValue);
  const points = entries.slice(0, RULES.chartHistoryLimit).reverse().map(entry => ({
    label: dashboardElapsedLabel(current.checkedAt, entry.checkedAt),
    text: `${entry.approximate ? '≈' : ''}${dashboardCompactNumber(entry.totalViews)}`,
    value: entry.totalViews,
    checkedAt: entry.checkedAt
  }));
  points.push({label: 'Hiện tại', text: currentText, value: currentValue, checkedAt: current.checkedAt});
  const coverageText = latest && (note || errors.length || !sameScope) ? `Cùng ${pageIds.length} Page ở các mốc` : '';
  return {points, currentText, deltaText, coverageText};
}

function appendHistory(history, previousCurrent, nextCurrent) {
  const existing = history?.full || [];
  if (!previousCurrent || !nextCurrent || previousCurrent.checkedAt === nextCurrent.checkedAt) return {full: existing};
  const totalViews = previousCurrent.rawTotals?.totalViews;
  if (!Number.isFinite(totalViews) || totalViews < 0) return {full: existing};
  const pageViews = Object.fromEntries(measuredPageViews(previousCurrent));
  const entry = {checkedAt: previousCurrent.checkedAt, totalViews, pageViews};
  return {full: normalizeHistoryList([entry, ...existing])};
}
function dashboardFollowerSummary(current) { let total = 0; let count = 0; let delta = 0; let deltaCount = 0; for (const pageId of current.pageOrder) { const followers = current.pages[pageId].followers; if (typeof followers.raw === 'number' && Number.isFinite(followers.raw)) { total += followers.raw; count += 1; } const signedDelta = dashboardDeltaNumber(followers.deltaText); if (signedDelta !== null) { delta += signedDelta; deltaCount += 1; } } return {followersText: count > 0 && count === current.pageOrder.length ? dashboardCompactNumber(total) : '', followersDeltaText: deltaCount === current.pageOrder.length && delta !== 0 ? dashboardCompactNumber(delta).replace(/^(-?)/, match => match === '-' ? '-' : '+') : ''}; }
function dashboardVelocityUnchanged(reel, baselineReel) {
  const baselineIsCurrent = baselineReel && reel?.views?.raw === baselineReel.views?.raw && reel?.views?.observedAt === baselineReel.views?.observedAt;
  // A baseline captured from the same current report is a storage baseline, not
  // a previous observation. In that case use the persisted delta/velocity;
  // otherwise the equal raw values would incorrectly force every K/H to zero.
  if (baselineIsCurrent) return isZeroText(reel?.views?.deltaText) || (!String(reel?.views?.deltaText || '').trim() && isZeroText(reel?.velocity?.text));
  return velocityIsUnchanged(reel, baselineReel);
}
function toDashboard(state) {
  if (!state.current) fail('root.current', 'dashboard requires current report');
  const current = state.current;
  const errors = reportAccessErrors(state);
  return {integrity: state.integrity, runErrors: errors, warningThresholdViews: RULES.warningFilterDefaultViews || RULES.linkedWarningViewsExclusive, meta: {...current.meta, checkedAt: dashboardCheckedAt(current.meta.checkedAt, current.checkedAt), comparisonText: aggregateComparisonNote(state) || dashboardComparisonText(state), completionText: errors.length ? 'Hoàn tất, có Page bỏ qua' : hasUnconfirmedGrid(state) ? UNCONFIRMED_GRID_COMPLETION : current.meta.completionText, followersDetail: followerDisplay(current.meta.followersDetail), totalViewsIcon: dashboardTotalViewsIcon(current.meta.totalViewsIcon)}, summary: dashboardFollowerSummary(current), chart: dashboardChart(state), pages: current.pageOrder.map(pageId => { const page = current.pages[pageId]; const baselinePage = state.baselines?.full?.pages?.[pageId]; return {order: page.order, name: page.name, pageId, url: page.url, followersText: followerDisplay(page.followers.text), followersDeltaText: page.followers.deltaText, reelCountText: page.reelCountText, reels: page.reelOrder.map(reelKey => { const reel = page.reels[reelKey]; const unchanged = dashboardVelocityUnchanged(reel, reel.id === null ? null : baselinePage?.reels?.[reel.id]); const velocityText = unchanged ? '0' : (isZeroText(reel.velocity?.text) ? '?' : reel.velocity.text); return {order: reel.order, label: `Reel ${reel.order}`, url: reel.url, linkedKind: {'✅': 'linked', '☣️': 'warning', '❌': 'unlinked'}[reel.linked], viewsRaw: reel.views.raw, viewsText: displayMetric(reel.views), viewsValueText: reel.views.text, viewsDeltaText: reel.views.deltaText, velocityText, velocityUnchanged: unchanged, statusKind: reel.status.kind, statusText: statusDisplay(reel.status.kind, reel.status.text)}; })}; })};
}
function compactMetric(value) { return {raw: value.raw, text: value.text, observedAt: value.observedAt}; }
function baselineFromCurrent(current) { const pages = {}; current.pageOrder.forEach(pageId => { const source = current.pages[pageId]; const reels = {}; source.reelOrder.forEach(key => { const reel = source.reels[key]; if (reel.id !== null) reels[reel.id] = {views: compactMetric(reel.views)}; }); pages[pageId] = {checkedAt: source.checkedAt, followers: compactMetric(source.followers), reels}; }); return {kind: 'full', checkedAt: current.checkedAt, pageOrder: [...current.pageOrder], pages}; }

module.exports = {UNCONFIRMED_GRID_COMPLETION, isLegacyGridComparison, hasUnconfirmedGrid, reportAccessErrors, META_KEYS, SCHEMA_NAME, RULES, normalizeDeltaTexts, upgradeStateShape, calculatePayloadHash, sealState, validateState, toDashboard, baselineFromCurrent, emptyHistory, appendHistory, dashboardCheckedAt, normalizeUnchangedVelocity, velocityIsUnchanged, dashboardCompactNumber, canonicalCompactText, normalizeCompactMetricDisplays, buildChatSummary, measurementSkipped, validateStatsScope, compareMeasuredPages};
