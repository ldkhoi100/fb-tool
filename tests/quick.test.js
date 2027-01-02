'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {META_KEYS, RULES, sealState, validateState, toDashboard, baselineFromCurrent, appendHistory, normalizeUnchangedVelocity, dashboardCompactNumber, canonicalCompactText, buildChatSummary} = require('../scripts/state-lib');
const {applyLinkedMarkers, linkedMarkerForViews, totalViewsIcon, selectNewestUniqueCards, gridSnapshotAction} = require('../scripts/report-rules');
const {collectQualifyingUrls, pageCommentLinkDecision} = require('../scripts/url-rules');
const {countVisibleLinked} = require('../assets/dashboard-runtime');
const {buildHtml, verifyHtmlState} = require('../scripts/render-dashboard');
const {readLatestState} = require('../scripts/state-files');

const at = '2026-10-04T02:00:00Z';
const metric = (raw, text, deltaText = '') => ({raw, text, deltaText, observedAt: raw === null ? null : at});
function meta(overrides = {}) { return {...Object.fromEntries(META_KEYS.map(key => [key, ''])), checkedAt: at, completionText: 'Đã hoàn tất', ...overrides}; }
function reel(order, id, views, linked = '❌') { return {order, id, url: 'https://www.facebook.com/reel/' + id, views, linked, velocity: {rawPerHour: null, text: '?'}, status: {kind: 'flat', text: '— Chững'}}; }
function current(reels, overrides = {}) {
  const reelOrder = reels.map(item => item.id); const reelMap = Object.fromEntries(reels.map(item => [item.id, item]));
  return {kind: 'full', checkedAt: at, comparisonText: '', rawTotals: {pageCount: 1, reelCount: reels.length, totalViews: reels.reduce((sum, item) => sum + (item.views.raw || 0), 0)}, meta: meta(), pageOrder: ['p1'], pages: {p1: {order: 1, name: 'Page', url: 'https://www.facebook.com/p1', checkedAt: at, followers: metric(1000, '1K'), reelCountText: reels.length + '/5', reelOrder, reels: reelMap, departedReels: []}}, ...overrides};
}
function state(report, extra = {}) { return validateState(sealState({schema: 'facebook_reel_stats', current: report, baselines: {full: null}, history: {full: []}, integrity: null, ...extra})); }

test('sealing synchronizes default JSON HTML and chat markers and rejects altered HTML data', () => {
  const saved = state(current([
    reel(1, '101', metric(7400, '7,4K'), '❌'),
    reel(2, '102', metric(5000, '5K'), '☣️'),
    reel(3, '103', metric(20000, '20K'), '✅')
  ]));
  assert.deepEqual(Object.values(saved.current.pages.p1.reels).map(r => r.linked), ['☣️', '❌', '✅']);
  assert.match(buildChatSummary(saved), /1 ✅ · 1 ❌ · 1 ☣️/);
  const html = buildHtml(saved);
  assert.equal(verifyHtmlState(saved, html), true);
  // Retaining the original integrity labels must not conceal changed data.
  assert.throws(() => verifyHtmlState(saved, html.replace('"viewsRaw":7400', '"viewsRaw":8400')), /data mismatch/);
  assert.throws(() => verifyHtmlState(saved, html.replace('"linkedKind":"warning"', '"linkedKind":"unlinked"')), /data mismatch/);
});

test('fixed schema contains only Followers, Views, Linked, and Status metrics', () => {
  const report = current([reel(1, '101', metric(6001, '6K'), '☣️')]);
  const saved = state(report); const storedReel = saved.current.pages.p1.reels['101'];
  assert.deepEqual(Object.keys(saved.current.rawTotals).sort(), ['pageCount', 'reelCount', 'totalViews']);
  assert.deepEqual(Object.keys(storedReel).sort(), ['id', 'linked', 'order', 'status', 'url', 'velocity', 'views']);
  assert.deepEqual(Object.keys(saved.baselines).sort(), ['full']);
  assert.deepEqual(Object.keys(saved.history).sort(), ['full']);
  assert.doesNotMatch(JSON.stringify(saved), /comments|shares|interactions/i);
  assert.equal(toDashboard(saved).pages[0].reels[0].velocityText, '?');
});

test('unchanged Reel Views become zero K/H with a distinct dashboard state', () => {
  const previous = current([reel(1, '101', metric(12000, '12K'), '☣️')], {checkedAt: '2026-10-04T01:00:00Z'});
  const next = current([reel(1, '101', metric(12000, '12K', '0'), '☣️')], {checkedAt: '2026-10-04T02:00:00Z'});
  next.pages.p1.reels['101'].velocity = {rawPerHour: 850, text: '850/H'};
  const normalized = normalizeUnchangedVelocity(next, baselineFromCurrent(previous));
  assert.deepEqual(normalized.pages.p1.reels['101'].velocity, {rawPerHour: 0, text: '0'});
  const dashboard = toDashboard(state(next, {baselines: {full: baselineFromCurrent(previous)}}));
  assert.equal(dashboard.pages[0].reels[0].velocityText, '0');
  assert.equal(dashboard.pages[0].reels[0].velocityUnchanged, true);
});

test('a stale zero K/H cannot hide a real Views increase', () => {
  const previous = current([reel(1, '101', metric(12000, '12K'), '☣️')], {checkedAt: '2026-10-04T02:00:00Z'});
  previous.pages.p1.checkedAt = previous.checkedAt;
  previous.pages.p1.reels['101'].views.observedAt = previous.checkedAt;
  const next = current([reel(1, '101', metric(13000, '13K'), '☣️')], {checkedAt: '2026-10-04T03:00:00Z'});
  next.pages.p1.checkedAt = next.checkedAt;
  next.pages.p1.reels['101'].views.observedAt = next.checkedAt;
  next.pages.p1.reels['101'].velocity = {rawPerHour: 0, text: '0'};
  const normalized = normalizeUnchangedVelocity(next, baselineFromCurrent(previous));
  assert.deepEqual(normalized.pages.p1.reels['101'].velocity, {rawPerHour: 1000, text: '1K/H'});
  const dashboard = toDashboard(state(normalized, {baselines: {full: baselineFromCurrent(previous)}}));
  assert.equal(dashboard.pages[0].reels[0].velocityText, '1K/H');
  assert.equal(dashboard.pages[0].reels[0].velocityUnchanged, false);
});

test('current storage baseline does not force an increased Reel back to zero K/H', () => {
  const next = current([reel(1, '101', metric(13000, '13K', '+1K'), '☣️')]);
  next.pages.p1.reels['101'].velocity = {rawPerHour: 1500, text: '1,5K/H'};
  const dashboard = toDashboard(state(next, {baselines: {full: baselineFromCurrent(next)}}));
  assert.equal(dashboard.pages[0].reels[0].velocityText, '1,5K/H');
  assert.equal(dashboard.pages[0].reels[0].velocityUnchanged, false);
});

test('only the current slash workflows remain active', () => {
  assert.deepEqual(fs.readdirSync(path.join(__dirname, '..', 'slash')).sort(), ['auto-update-link.md', 'help.md', 'set-username.md', 'setting.md', 'stats-fanpage.md', 'tool-mate.md']);
  const skill = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'slash', 'stats-view.md')), false);
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'slash', 'update-link.md')), false);
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'slash', 'full-check.md')), false);
  assert.ok(skill.includes('/stats-fanpage')); assert.ok(skill.includes('/auto-update-link')); assert.ok(skill.includes('/tool-mate')); assert.ok(skill.includes('/set-username')); assert.ok(skill.includes('/setting'));
  assert.equal(skill.includes('/full-check'), false);
  assert.equal(skill.includes('/stats-view'), false); assert.equal(skill.includes('/update-link'), false);
});

test('stats-fanpage exposes active-status and multi-mode ordering without check-name', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const skill = read('SKILL.md'), stats = read('slash/stats-fanpage.md'), tool = read('slash/tool-mate.md');
  const help = read('slash/help.md'), command = read('commands/stats-fanpage.md'), profiles = read('references/profiles.md');
  for (const text of [skill, stats, tool, help, command, profiles]) assert.doesNotMatch(text, /check-name/);
  for (const text of [skill, stats, help, command, profiles]) assert.match(text, /active-status/);
  assert.match(skill, /Multiple modes/);
  assert.match(stats, /Multiple modes/i);
  assert.match(stats, /Ignore all separately supplied Page links/i);
  assert.match(tool, /Multiple modes may appear in one invocation/i);
  assert.match(help, /Nhiều mode/);
});

test('stats Code Mode runner assets are packaged and referenced for every stats mode', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const skill = read('SKILL.md'), stats = read('slash/stats-fanpage.md'), direct = read('references/direct-dom-reading.md'), pipeline = read('references/stats-pipeline.md');
  const guide = read('references/stats-code-mode-runner.md');
  const runner = read('assets/stats-code-runner.js'), reader = read('assets/stats-code-reader.js');
  for (const text of [skill, stats, direct, pipeline]) assert.match(text, /stats-code-mode-runner\.md/);
  assert.match(stats, /for \*\*every mode\*\*/);
  assert.match(guide, /default, `active-status`, `auto-link`, and multi-mode/);
  for (const token of ['__FB_TOOL_TAB_IDS_JSON__', '__FB_TOOL_PAGES_JSON__', '__FB_TOOL_SOURCE_RUN_ID__', '__FB_TOOL_RUN_META_JSON__', '__FB_TOOL_RULES_JSON__']) {
    assert.ok(runner.includes(token));
    assert.ok(guide.includes(token));
  }
  assert.match(runner, /assets\/stats-code-reader\.js/);
  assert.match(reader, /function readStatsGrid\(args\)/);
  assert.match(reader, /function parseFacebookReelCount\(value\)/);
  assert.match(reader, /temporaryUnavailableMessage/);
  assert.match(reader, /pageNameSource/);
});

test('all slash output rules forbid internal metadata in user-facing replies', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const state = read('references/state-and-output.md');
  assert.match(state, /User-facing reply hygiene/);
  assert.match(state, /Never include internal metadata/);
  for (const token of ['runId', 'runKey', 'payloadHash', 'statePath', 'deliveryPaths', 'error codes/slugs', 'HTTP/API status codes']) assert.ok(state.includes(token), token);
  for (const file of ['SKILL.md', 'slash/stats-fanpage.md', 'slash/auto-update-link.md', 'slash/tool-mate.md', 'slash/setting.md', 'references/profiles.md', 'references/auto-link-publishing.md']) {
    const text = read(file);
    assert.match(text, /runId|internal metadata|plain Vietnamese|plain-language|không in|never print/i, file);
  }
  const tool = read('slash/tool-mate.md');
  assert.doesNotMatch(tool, /publish run ID\/status/);
  assert.match(tool, /never print `runId`/);
});

test('link Code Mode runner assets are packaged and referenced for auto-update-link', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const skill = read('SKILL.md'), auto = read('slash/auto-update-link.md'), direct = read('references/direct-dom-reading.md');
  const guide = read('references/link-code-mode-runner.md');
  const runner = read('assets/link-code-runner.js'), reader = read('assets/link-code-reader.js');
  for (const text of [skill, auto, direct]) assert.match(text, /link-code-mode-runner\.md/);
  for (const token of ['__FB_TOOL_TAB_IDS_JSON__', '__FB_TOOL_CANDIDATES_JSON__', '__FB_TOOL_CHECKPOINT_JSON__', '__FB_TOOL_RULES_JSON__']) {
    assert.ok(runner.includes(token));
    assert.ok(guide.includes(token));
  }
  assert.match(runner, /assets\/link-code-reader\.js/);
  assert.match(runner, /scripts\/url-rules\.js/);
  assert.match(reader, /function readActiveReel\(args\)/);
  assert.match(guide, /linkRunnerBatchReels/);
});

test('measurement and link-scan commands always stay in the OpenCode browser', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const skill = read('SKILL.md');
  const stats = read('slash/stats-fanpage.md');
  const auto = read('slash/auto-update-link.md');
  const toolMate = read('slash/tool-mate.md');
  assert.match(skill, /OpenCode browser only/);
  for (const text of [skill, stats, auto]) assert.match(text, /Never substitute MateLogin\/CDP/i);
  for (const text of [stats, auto]) assert.match(text, /Always run this command.*OpenCode browser/i);
  assert.match(toolMate, /MateLogin profile CDP session|CDP session/);
});

test('configured-worker scan accepts the first simple Page link with task tab cleanup', () => {
  const auto = fs.readFileSync(path.join(__dirname, '..', 'slash', 'auto-update-link.md'), 'utf8');
  const stats = fs.readFileSync(path.join(__dirname, '..', 'slash', 'stats-fanpage.md'), 'utf8');
  const skill = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  const stateOutput = fs.readFileSync(path.join(__dirname, '..', 'references', 'state-and-output.md'), 'utf8');
  assert.match(auto, /Xem thêm.*See more/); assert.match(auto, /first obvious URL is enough/i); assert.match(auto, /If no URL is visible.*expand it once/i);
  assert.match(auto, /Do not inspect previews.*validate the link's landing page/i);
  assert.match(auto, /working state at once/); assert.doesNotMatch(auto, /fallback pass|First pass/);
  assert.equal(RULES.maxPageWorkers, 3);
  assert.equal(RULES.statsMaxPageWorkers, 2);
  assert.equal(RULES.statsAccessBlockWaitMs, 120000);
  assert.equal(RULES.statsAccessBlockWorkerLimit, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(RULES, 'linkMaxWorkers'), false);
  assert.doesNotMatch(auto, /linkMaxWorkers/);
  const linkRunner = fs.readFileSync(path.join(__dirname, '..', 'assets', 'link-code-runner.js'), 'utf8');
  assert.doesNotMatch(linkRunner, /linkMaxWorkers/);
  assert.match(linkRunner, /const workerLimit = Math\.max\(1, Math\.min\(3, Number\(rules\.maxPageWorkers\) \|\| 3\)\);/);
  assert.equal(RULES.statsZeroGridWaitMs, 2000);
  assert.match(auto, /maxPageWorkers/);
  assert.match(stats, /references\/grid-readiness\.md/);
  assert.match(skill, /references\/grid-readiness\.md/);
  assert.match(stateOutput, /browser-tabs\.md/);
  for (const text of [skill, auto, stats, stateOutput]) assert.match(text, /browser-tabs\.md/);
});

test('measurement command routes browser behavior to the shared runtime contract', () => {
  const slash = fs.readFileSync(path.join(__dirname, '..', 'slash', 'stats-fanpage.md'), 'utf8');
  assert.ok(slash.includes('references/grid-readiness.md'));
  assert.ok(slash.includes('createStatsPacedGridAdapter'));
  assert.ok(slash.includes('waitForStatsGrid'));
  const grid = fs.readFileSync(path.join(__dirname, '..', 'references', 'grid-readiness.md'), 'utf8');
  assert.ok(grid.includes('scripts/grid-scan-runtime.js'));
  assert.ok(grid.includes('scripts/grid-browser-adapter.js'));
});

test('auto-update-link shares direct DOM reading without adopting the measurement workflow', () => {
  const auto = fs.readFileSync(path.join(__dirname, '..', 'slash', 'auto-update-link.md'), 'utf8');
  const skill = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  const shared = fs.readFileSync(path.join(__dirname, '..', 'references', 'direct-dom-reading.md'), 'utf8');
  assert.ok(auto.includes('references/direct-dom-reading.md'));
  assert.ok(auto.includes('createDirectDomReader'));
  assert.ok(skill.includes('For all commands'));
  for (const command of ['/stats-fanpage', '/auto-update-link']) assert.ok(shared.includes(command));
  assert.match(auto, /Do not instantiate the grid adapter/);
  assert.match(auto, /missing\/unrendered control.*not a loaded no-number result/);
  assert.match(auto, /first qualified visible body URL.*✅ immediately/);
});

test('all commands use the sealed-state conversation summary', () => {
  const report = current([
    reel(1, '101', metric(6000, '6K'), '✅'),
    reel(2, '102', metric(5000, '5K'), '❌'),
    reel(3, '103', metric(7000, '7K'), '☣️')
  ], {rawTotals: {pageCount: 1, reelCount: 3, totalViews: 18000}, meta: meta({totalViewsText: '18K', totalViewsDeltaText: '+3,5K'})});
  assert.equal(buildChatSummary(state(report)), 'Cập nhật: 09:00 04-10-2026 (giờ Việt Nam)\nSo với lần trước: Chưa có dữ liệu so sánh\n\nĐã quét đủ 1 Page:\n\n- 3 Reel · 18K Views (Tăng 3,5K)\n- Linked: 1 ✅ · 1 ❌ · 1 ☣️');
  for (const file of ['stats-fanpage.md', 'auto-update-link.md']) {
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'slash', file), 'utf8'), /finalizer's exact `chatSummary`/);
  }
});

test('Linked marker uses the shared strict 5K threshold and keeps confirmed Linked', () => {
  assert.equal(linkedMarkerForViews(metric(5000, '5K')), '❌');
  assert.equal(linkedMarkerForViews(metric(5001, '5K')), '☣️');
  assert.deepEqual([totalViewsIcon(999999), totalViewsIcon(1000000), totalViewsIcon(2000000), totalViewsIcon(5000000), totalViewsIcon(10000001)], ['👁️', '🥉', '🥈', '🥇', '🏆']);
  const previous = current([reel(1, '101', metric(4000, '4K'), '✅')]);
  const next = current([reel(1, '101', metric(6001, '6K'), '❌'), reel(2, '102', metric(6000, '6K'), '❌')]);
  const refreshed = applyLinkedMarkers(previous, next);
  assert.equal(refreshed.pages.p1.reels['101'].linked, '✅');
  assert.equal(refreshed.pages.p1.reels['102'].linked, '☣️');
});

test('compact Views promote rounded 1000K/1000M values to the next unit', () => {
  assert.equal(dashboardCompactNumber(1000000), '1M');
  assert.equal(dashboardCompactNumber(999999.99), '1M');
  assert.equal(dashboardCompactNumber(1000000000), '1B');
  assert.equal(canonicalCompactText('1000K'), '1M');
  assert.equal(canonicalCompactText('+1000K'), '+1M');
  assert.equal(canonicalCompactText('1000M/H'), '1B/H');
  const report = current([reel(1, '101', metric(1000000, '1000K', '+1000K'), '☣️')], {meta: meta({totalViewsText: '1000K', totalViewsDeltaText: '+1000K'})});
  const saved = state(report);
  assert.equal(saved.current.pages.p1.reels['101'].views.text, '1M');
  assert.equal(saved.current.pages.p1.reels['101'].views.deltaText, '+1M');
  assert.equal(saved.current.meta.totalViewsText, '1M');
  assert.equal(saved.current.meta.totalViewsDeltaText, '+1M');
});

test('pinned and duplicate cards resolve to natural unique order', () => {
  const result = selectNewestUniqueCards([{id: '101', pinned: true, domOrder: 0}, {id: '102', pinned: false, domOrder: 1}, {id: '101', pinned: false, domOrder: 2}, {id: '102', pinned: false, domOrder: 3}, {id: '103', pinned: true, domOrder: 4}, {id: '104', pinned: false, domOrder: 5}], 3);
  assert.deepEqual(result.cards.map(card => card.id), ['102', '101', '104']);
  assert.deepEqual(result.duplicateIds.sort(), ['101', '102']);
  assert.deepEqual(result.pinnedOnlyIds, ['103']);
  assert.equal(result.orderConfirmed, true);
});

test('URL detection handles hidden characters, redirects, previews, and short links', () => {
  const urls = collectQualifyingUrls({text: 'Xem https://exa\u200bmple.com/deal.', anchors: ['https://l.facebook.com/l.php?u=https%3A%2F%2Fshop.example%2Fp%3Fa%3D1', 'https://bit.ly/abc'], previews: ['https://preview.example/item'], currentReelUrl: 'https://www.facebook.com/reel/101'});
  assert.deepEqual(urls, ['https://example.com/deal', 'https://shop.example/p?a=1', 'https://bit.ly/abc', 'https://preview.example/item']);
});

test('simple Page-authored Facebook links qualify without deep validation', () => {
  const urls = collectQualifyingUrls({text: 'Link: https://www.facebook.com/groups/deals/posts/123', currentReelUrl: 'https://www.facebook.com/reel/101'});
  assert.deepEqual(urls, ['https://www.facebook.com/groups/deals/posts/123']);
  assert.deepEqual(collectQualifyingUrls({text: 'https://www.facebook.com/reel/101', currentReelUrl: 'https://www.facebook.com/reel/101'}), []);
});

test('HTML filtered badge helper counts only visible rows', () => {
  assert.deepEqual(countVisibleLinked([{hidden: false, dataset: {linked: 'warning'}}, {hidden: true, dataset: {linked: 'warning'}}, {hidden: false, dataset: {linked: 'linked'}}, {hidden: false, dataset: {linked: 'unlinked'}}]), {linked: 1, warning: 1, unlinked: 1});
});

test('JSON and HTML embed the same run integrity', () => {
  const saved = state(current([reel(1, '101', metric(6001, '6K'), '☣️')])); const html = buildHtml(saved);
  assert.ok(html.includes(saved.integrity.runId)); assert.ok(html.includes(saved.integrity.payloadHash));
});

test('chart renders seven newest histories left-to-right, then current', () => {
  const report = current([reel(1, '101', metric(5000, '5K'), '☣️')], {checkedAt: '2026-10-04T08:00:00Z', meta: meta({totalViewsText: '5K'})});
  const history = {full: Array.from({length: 7}, (_, index) => ({checkedAt: '2026-10-04T' + String(index).padStart(2, '0') + ':30:00Z', totalViews: (index + 1) * 1000}))};
  const chart = toDashboard(state(report, {history})).chart;
  assert.equal(chart.points.length, 8); assert.equal(chart.points.at(-1).label, 'Hiện tại'); assert.equal(RULES.chartHistoryLimit, 7);
});

test('dashboard derives a human comparison duration from the compatible prior point', () => {
  const report = current([reel(1, '101', metric(5000, '5K'), '❌')], {checkedAt: '2026-10-04T01:30:00Z', comparisonText: 'So với lần trước', meta: meta({checkedAt: '2026-10-04T01:30:00Z', comparisonText: 'So với lần trước', totalViewsText: '5K'})});
  const previous = current([reel(1, '101', metric(4000, '4K'), '❌')], {checkedAt: '2026-10-04T00:00:00Z'});
  const dashboard = toDashboard(state(report, {baselines: {full: baselineFromCurrent(previous)}, history: {full: [{checkedAt: previous.checkedAt, totalViews: 4000}]}}));
  assert.equal(dashboard.meta.comparisonText, 'So với lần trước: 1 giờ 30 phút'); assert.deepEqual(dashboard.chart.points.map(point => point.text), ['4K', '5K']);
});

test('history keeps newest seven measurement snapshots and ignores same-time link-only rewrites', () => {
  let history = {full: []}; let previous = current([reel(1, '101', metric(1000, '1K'))], {checkedAt: '2026-10-04T00:00:00Z'});
  for (let index = 1; index <= 8; index += 1) { const next = current([reel(1, '101', metric((index + 1) * 1000, (index + 1) + 'K'))], {checkedAt: '2026-10-04T0' + index + ':00:00Z'}); history = appendHistory(history, previous, next); previous = next; }
  assert.equal(history.full.length, RULES.chartHistoryLimit); assert.deepEqual(history.full.map(entry => entry.totalViews), [8000, 7000, 6000, 5000, 4000, 3000, 2000]);
  const linkOnly = {...previous, pages: {...previous.pages, p1: {...previous.pages.p1, reels: {...previous.pages.p1.reels, '101': {...previous.pages.p1.reels['101'], linked: '✅'}}}}};
  assert.deepEqual(appendHistory(history, previous, linkOnly), history);
});

test('legacy state is stripped to the fixed schema before validation', () => {
  const report = current([reel(1, '101', metric(11000, '11K'), '❌')], {kind: 'views', rawTotals: {pageCount: 1, reelCount: 1, totalViews: 11000, totalInteractions: 9}, meta: meta({interactionsText: '9', interactionsDeltaText: '+1', totalViewsText: '11K'})});
  report.pages.p1.reels['101'].comments = metric(1, '1'); report.pages.p1.reels['101'].shares = metric(2, '2');
  const entries = Array.from({length: 10}, (_, index) => ({checkedAt: '2026-10-04T' + String(index).padStart(2, '0') + ':00:00Z', totalViews: (index + 1) * 1000, totalViewsText: (index + 1) + 'K'}));
  const saved = state(report, {baselines: {full: null, views: null}, history: {full: [], views: entries}});
  assert.equal(saved.current.kind, 'full'); assert.equal(saved.history.full.length, 7); assert.deepEqual(Object.keys(saved.current.pages.p1.reels['101']).sort(), ['id', 'linked', 'order', 'status', 'url', 'velocity', 'views']);
});

test('Indigo dashboard uses four KPIs and separate Views, K/H, Status columns', () => {
  const report = current([reel(1, '101', metric(6001, '6K', '+1K'), '☣️')], {meta: meta({totalViewsText: '6K', totalViewsDeltaText: '+1K', totalViewsIcon: '💎'})});
  report.pages.p1.reels['101'].status = {kind: 'trend', text: '🔥 Đang xu hướng'};
  const html = buildHtml(state(report));
  assert.match(html, /grid-template-columns: repeat\(4/); assert.match(html, /grid-template-columns: 208px minmax\(0, 1fr\)/); assert.match(html, /\.indigo-side \{ grid-column: 1; grid-row: 1;/); assert.match(html, /\.indigo-content \{ grid-column: 2; grid-row: 1;/); assert.match(html, /\.indigo-side, \.indigo-content \{ grid-column: auto; grid-row: auto;/); assert.match(html, /\.indigo-board \{ display: grid; grid-template-columns: minmax\(0, 1fr\)/); assert.match(html, /\.indigo-board\.is-two-column \{ grid-template-columns: repeat\(2/); assert.match(html, /data-role="layout-toggle"/); assert.match(html, /data-layout-icon="layout-one"/); assert.match(html, /layout-one/); assert.match(html, /layout-two/); assert.match(html, /state\.twoColumns \? 'Lưới 2 cột/); assert.match(html, /\.indigo-layout-toggle \{ display: grid; position: static;/); assert.doesNotMatch(html, /alignLayoutToggle/); assert.match(html, /grid-template-columns: 15% 14% 30% 14% 27%/); assert.match(html, /\['👁️', 'Views'\], \['⏱️', 'K\/H'\], \['📊', 'Status'\]/); assert.match(html, /meta\.totalViewsIcon === '💎' \|\| meta\.totalViewsIcon === '📈' \? '🏆'/); assert.match(html, /select-menu/); assert.match(html, /select-trigger/); assert.match(html, /data-role="custom-filter"/); assert.match(html, /data-icon="🎛️">Filter Custom/); assert.match(html, /data-icon="↕️">Tăng\/Giảm<\/option>/); assert.match(html, /const customFilters =/); assert.match(html, /row\.dataset\.change = deltaClass\(reel\.viewsDeltaText\)/); assert.doesNotMatch(html, /Tổng lượt xem.*💎/);
  assert.match(html, /indigo-view-cell/); assert.match(html, /indigo-kh-cell/); assert.match(html, /indigo-kh-cell\.is-unchanged/); assert.match(html, /indigo-status-cell/); assert.match(html, /\.indigo-board\.is-two-column \.indigo-column-head, \.indigo-board\.is-two-column \.indigo-reel \{ grid-template-columns: 15% 14% 27% 14% 30%/); assert.match(html, /\.indigo-status-cell \{[^}]*font-size: 15px/); assert.match(html, /\.indigo-board:not\(.is-two-column\) \.indigo-status-cell \{ font-size: 16px; \}/); assert.match(html, /\.indigo-view-chart \{[^}]*min-height: 190px/); assert.match(html, /\.chart-plot > svg \{[^}]*min-height: 155px/);
  assert.match(html, /animateBoardReflow/); assert.match(html, /scaleX = Math\.max/); assert.match(html, /duration: 720/); assert.match(html, /\.indigo-board:not\(.is-two-column\) \.indigo-reel \{ font-size: 16px; \}/); assert.match(html, /min-height: 190px/); assert.match(html, /\.select-option \{[^}]*gap: 9px/); assert.match(html, /\.rail-label \{[^}]*font-weight: 750/); assert.match(html, /\.rail-label\.summary-label \{[^}]*font-weight: 750/);
  assert.doesNotMatch(html, /Comments|Shares|Tổng tương tác|interactionsText|totalInteractions/);
});

test('presentation formats time, themes, warning filter, and chart animation', () => {
  const report = current([reel(1, '101', metric(6001, '6K'), '☣️')], {checkedAt: '2026-10-04T15:23:47.937Z', meta: meta({checkedAt: '2026-10-04T15:23:47.937Z', totalViewsText: '6K'})});
  const saved = state(report); const dashboard = toDashboard(saved); const html = buildHtml(saved);
  assert.equal(dashboard.meta.checkedAt, '22:23 04-10-2026'); assert.equal(dashboard.warningThresholdViews, 5000); assert.equal(RULES.warningFilterDefaultViews, 5000); assert.match(html, /Search anything/); assert.match(html, /warningSummary\.hidden = warningMatches === 0/); assert.match(html, /formatWarningThreshold\(state\.warningThreshold\)/); assert.match(html, /syncWarningRows/); assert.match(html, /data-role="reset-filters"/); assert.match(html, /data-ui-icon="reset-filters"/); assert.match(html, /defaultFilters/); assert.match(html, /role\('reset-filters'\)\.addEventListener\('click'/); assert.match(html, /data-role="warning-threshold-input"/); assert.match(html, /data-role="warning-threshold-value"/); assert.match(html, /data-role="warning-threshold-input"[^>]*min="1000"[^>]*max="10000"[^>]*step="1000"[^>]*value="5000"/); assert.match(html, /5K Views/); assert.match(html, /Ngưỡng☣️/); assert.doesNotMatch(html, /Ngưỡng cảnh báo ☣️/); assert.match(html, /Views vượt ngưỡng sẽ chuyển từ ❌ sang ☣️\./); assert.ok(html.indexOf('data-role="collapse-all"') < html.indexOf('data-role="warning-threshold"')); assert.match(html, /\.indigo-top \{[^}]*padding: 11px 18px/); assert.match(html, /\.indigo-kpi \{[^}]*padding: 10px 11px/); assert.match(html, /\.indigo-side \{[^}]*padding: 15px 12px/); assert.match(html, /\.indigo-content \{[^}]*padding: 16px/); assert.match(html, /row\.dataset\.baseLinked/); assert.match(html, /☣️ Có ' \+ warningMatches \+ ' Reel vượt ' \+ formatWarningThreshold/); assert.match(html, /const hasHistory = points\.length > 1/); assert.match(html, /theme-dark select\.control/); assert.match(html, /Asia\/Ho_Chi_Minh/); assert.match(html, /scheduledTheme/); assert.match(html, /theme-toggle\.is-dark \.theme-track/); assert.match(html, /setInterval\(syncThemeSchedule, 30000\)/); assert.match(html, /background: #dfe4ef/); assert.match(html, /duration: 1600/); assert.match(html, /duration: 1750/); assert.match(html, /let chartCollapsed = .*matchMedia\('\(max-width: 650px\)'\)\.matches/); assert.match(html, /plot.hidden = chartCollapsed/); assert.match(html, /\.chart-delta\.down \{ color: #a53043/); assert.match(html, /\.filters > \.warning-threshold \{ grid-column: 1 \/ -1/); assert.doesNotMatch(html, /font-weight:\s*(?:800|850|900|950)/);
});

test('finalizer delivers JSON and the summary by default', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-json-test-'));
  try {
    const input = path.join(directory, 'candidate.json');
    const base = path.join(directory, 'fb_stats_data.json');
    const saved = state(current([reel(1, '101', metric(6000, '6K'), '☣️')]));
    fs.writeFileSync(input, JSON.stringify(saved));
    const finalize = path.join(__dirname, '../scripts/finalize-state.js');
    const output = JSON.parse(execFileSync(process.execPath, [finalize, input, base, '/stats-fanpage'], {encoding: 'utf8'}));
    assert.deepEqual(output.deliveryPaths, {statePath: output.statePath});
    assert.equal(output.htmlPath, undefined);
    assert.equal(output.htmlBytes, undefined);
    assert.equal(fs.readdirSync(directory).some(name => name.endsWith('.html')), false);
    const delivered = validateState(JSON.parse(fs.readFileSync(output.statePath, 'utf8')));
    assert.equal(output.payloadHash, delivered.integrity.payloadHash);
    assert.match(output.chatSummary, /1 Reel · 6K Views/);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('finalizer writes one matching JSON/HTML pair on request', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-test-'));
  try {
    const previous = sealState({schema: 'facebook_reel_stats', current: current([reel(1, '101', metric(4000, '4K'), '❌')], {checkedAt: '2026-10-04T02:00:00Z'}), baselines: {full: null}, history: {full: []}, integrity: null});
    const next = current([reel(1, '101', metric(6001, '6K'), '☣️')], {checkedAt: '2026-10-04T03:00:00Z', meta: meta({checkedAt: '2026-10-04T03:00:00Z', totalViewsText: '6K'})});
    const candidatePath = path.join(directory, 'candidate.json'); const statePath = path.join(directory, 'fb_stats_data.json'); const htmlPath = path.join(directory, 'fb_stats_html.html');
    const legacyText = JSON.stringify(previous); fs.writeFileSync(candidatePath, JSON.stringify({schema: 'facebook_reel_stats', current: next, baselines: {full: null}, history: {full: []}, integrity: null})); fs.writeFileSync(statePath, legacyText);
    const finalizeOutput = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), candidatePath, statePath, htmlPath], {encoding: 'utf8'}));
    const saved = validateState(JSON.parse(fs.readFileSync(finalizeOutput.statePath, 'utf8'))); const html = fs.readFileSync(finalizeOutput.htmlPath, 'utf8');
    assert.deepEqual(saved.history.full.map(entry => entry.totalViews), [4000]); assert.equal(toDashboard(saved).chart.points.length, 2); assert.ok(html.includes(saved.integrity.runId)); assert.ok(html.includes(saved.integrity.payloadHash));
    assert.equal(finalizeOutput.chatSummary, 'Cập nhật: 10:00 04-10-2026 (giờ Việt Nam)\nSo với lần trước (09:00 04-10-2026, cách 1 giờ): Tăng 2K Views\n\nĐã quét đủ 1 Page:\n\n- 1 Reel · 6K Views (Tăng 2K)\n- Linked: 0 ✅ · 0 ❌ · 1 ☣️');
    assert.match(path.basename(finalizeOutput.deliveryPaths.statePath), /^fb_stats_data_\d{13}\.json$/); assert.match(path.basename(finalizeOutput.deliveryPaths.htmlPath), /^fb_stats_html_\d{13}\.html$/); assert.equal(finalizeOutput.deliveryPaths.statePath.replace(/.*_(\d+)\.json$/, '$1'), finalizeOutput.deliveryPaths.htmlPath.replace(/.*_(\d+)\.html$/, '$1'));
    assert.equal(fs.readFileSync(statePath, 'utf8'), legacyText); assert.ok(fs.readFileSync(finalizeOutput.deliveryPaths.htmlPath, 'utf8').includes(saved.integrity.runId)); assert.ok(fs.readFileSync(finalizeOutput.deliveryPaths.htmlPath, 'utf8').includes(saved.integrity.payloadHash));
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('finalizer creates a fresh delivery pair on every rerun', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-rerun-test-'));
  try {
    const candidatePath = path.join(directory, 'candidate.json'); const statePath = path.join(directory, 'fb_stats_data.json'); const htmlPath = path.join(directory, 'fb_stats_html.html');
    const first = current([reel(1, '101', metric(6001, '6K'), '☣️')], {checkedAt: '2026-10-04T03:00:00Z', meta: meta({checkedAt: '2026-10-04T03:00:00Z', totalViewsText: '6K'})});
    fs.writeFileSync(candidatePath, JSON.stringify({schema: 'facebook_reel_stats', current: first, baselines: {full: null}, history: {full: []}, integrity: null}));
    const firstOutput = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), candidatePath, statePath, htmlPath], {encoding: 'utf8'}));
    const second = current([reel(1, '101', metric(7001, '7K'), '☣️')], {checkedAt: '2026-10-04T04:00:00Z', meta: meta({checkedAt: '2026-10-04T04:00:00Z', totalViewsText: '7K'})});
    fs.writeFileSync(candidatePath, JSON.stringify({schema: 'facebook_reel_stats', current: second, baselines: {full: null}, history: {full: []}, integrity: null}));
    const secondOutput = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), candidatePath, statePath, htmlPath], {encoding: 'utf8'}));
    const latest = validateState(JSON.parse(fs.readFileSync(secondOutput.statePath, 'utf8'))); const latestHtml = fs.readFileSync(secondOutput.htmlPath, 'utf8');
    assert.notEqual(firstOutput.deliveryPaths.statePath, secondOutput.deliveryPaths.statePath); assert.notEqual(firstOutput.deliveryPaths.htmlPath, secondOutput.deliveryPaths.htmlPath);
    assert.equal(latest.integrity.runId, secondOutput.runId); assert.deepEqual(latest.history.full.map(entry => entry.totalViews), [6001]); assert.ok(latestHtml.includes(secondOutput.runId)); assert.ok(latestHtml.includes(secondOutput.payloadHash)); assert.ok(secondOutput.timestamp > firstOutput.timestamp);
    assert.equal(fs.existsSync(statePath), false); assert.equal(fs.existsSync(htmlPath), false);
    assert.equal(JSON.parse(fs.readFileSync(secondOutput.deliveryPaths.statePath, 'utf8')).integrity.runId, secondOutput.runId); assert.ok(fs.readFileSync(secondOutput.deliveryPaths.htmlPath, 'utf8').includes(secondOutput.payloadHash));
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('latest state is selected across both report extensions within the conversation', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-state-format-'));
  try {
    const basePath = path.join(directory, 'fb_stats_data.json');
    const olderJson = path.join(directory, 'fb_stats_data_1000000000000.json');
    const newerLegacy = path.join(directory, 'fb_stats_data_1000000000001.txt');
    const matchingJson = path.join(directory, 'fb_stats_data_1000000000001.json');
    const otherScope = path.join(directory, 'fb_stats_other_1000000000003.json');
    const saved = JSON.stringify(state(current([reel(1, '101', metric(6001, '6K'))])));
    assert.equal(readLatestState(basePath), null);
    for (const filename of [olderJson, newerLegacy, otherScope]) fs.writeFileSync(filename, saved);
    assert.equal(readLatestState(basePath).path, newerLegacy);
    fs.writeFileSync(matchingJson, 'invalid JSON');
    assert.equal(readLatestState(basePath).path, newerLegacy);
    fs.writeFileSync(matchingJson, saved);
    assert.equal(readLatestState(basePath).path, matchingJson);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('finalizer keeps positive K/H when the candidate baseline is the new current snapshot', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-kh-increase-'));
  try {
    const previousCurrent = current([reel(1, '101', metric(12000, '12K'), '☣️')], {checkedAt: '2026-10-04T02:00:00Z'});
    previousCurrent.pages.p1.checkedAt = previousCurrent.checkedAt;
    previousCurrent.pages.p1.reels['101'].views.observedAt = previousCurrent.checkedAt;
    const previous = sealState({schema: 'facebook_reel_stats', current: previousCurrent, baselines: {full: baselineFromCurrent(previousCurrent)}, history: {full: []}, integrity: null});
    const next = current([reel(1, '101', metric(13000, '13K', '+1K'), '☣️')], {checkedAt: '2026-10-04T03:00:00Z'});
    next.pages.p1.checkedAt = next.checkedAt;
    next.pages.p1.reels['101'].views.observedAt = next.checkedAt;
    next.pages.p1.reels['101'].velocity = {rawPerHour: 0, text: '0'};
    const directoryCandidate = path.join(directory, 'candidate.json'); const statePath = path.join(directory, 'fb_stats_data.json'); const htmlPath = path.join(directory, 'fb_stats_html.html');
    fs.writeFileSync(directoryCandidate, JSON.stringify({schema: 'facebook_reel_stats', current: next, baselines: {full: baselineFromCurrent(next)}, history: {full: []}, integrity: null}));
    fs.writeFileSync(statePath, JSON.stringify(previous));
    const output = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), directoryCandidate, statePath, htmlPath], {encoding: 'utf8'}));
    const saved = validateState(JSON.parse(fs.readFileSync(output.statePath, 'utf8')));
    const dashboard = toDashboard(saved);
    assert.equal(saved.current.pages.p1.reels['101'].velocity.text, '1K/H');
    assert.equal(dashboard.pages[0].reels[0].velocityText, '1K/H');
    assert.equal(dashboard.pages[0].reels[0].velocityUnchanged, false);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('finalizer stores zero K/H when measured Views do not change', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-kh-test-'));
  try {
    const previousCurrent = current([reel(1, '101', metric(12000, '12K'), '☣️')], {checkedAt: '2026-10-04T02:00:00Z'});
    const previous = sealState({schema: 'facebook_reel_stats', current: previousCurrent, baselines: {full: baselineFromCurrent(previousCurrent)}, history: {full: []}, integrity: null});
    const next = current([reel(1, '101', metric(12000, '12K'), '☣️')], {checkedAt: '2026-10-04T03:00:00Z'});
    next.pages.p1.reels['101'].velocity = {rawPerHour: 850, text: '850/H'};
    const candidatePath = path.join(directory, 'candidate.json'); const statePath = path.join(directory, 'fb_stats_data.json'); const htmlPath = path.join(directory, 'fb_stats_html.html');
    fs.writeFileSync(candidatePath, JSON.stringify({schema: 'facebook_reel_stats', current: next, baselines: {full: baselineFromCurrent(next)}, history: {full: []}, integrity: null}));
    fs.writeFileSync(statePath, JSON.stringify(previous));
    const output = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), candidatePath, statePath, htmlPath], {encoding: 'utf8'}));
    const saved = validateState(JSON.parse(fs.readFileSync(output.statePath, 'utf8')));
    assert.deepEqual(saved.current.pages.p1.reels['101'].velocity, {rawPerHour: 0, text: '0'});
    assert.ok(fs.readFileSync(output.htmlPath, 'utf8').includes('velocityUnchanged'));
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

const accessError = (command, extra = {}) => ({command, pageId: 'p2', pageName: 'Page lỗi', pageUrl: 'https://www.facebook.com/p2', reelId: '202', reelUrl: 'https://www.facebook.com/reel/202', message: 'Bạn hiện không xem được nội dung này', checkedAt: at, ...extra});

test('all slash commands preserve unavailable-content errors in sealed JSON, HTML and chat', () => {
  for (const command of ['/stats-fanpage', '/stats-fanpage', '/auto-update-link']) {
    const saved = state(current([reel(1, '101', metric(6001, '6K'), '☣️')]), {runErrors: [accessError(command)]});
    assert.deepEqual(saved.runErrors, [accessError(command)]);
    const summary = buildChatSummary(saved);
    assert.match(summary, /bỏ qua 1 Page/); assert.doesNotMatch(summary, /Đã quét đủ/);
    assert.ok(summary.includes(saved.runErrors[0].message)); assert.ok(summary.includes(saved.runErrors[0].pageUrl)); assert.ok(summary.includes(saved.runErrors[0].reelUrl));
    const dashboard = toDashboard(saved);
    assert.equal(dashboard.runErrors.length, 1);
    assert.equal(dashboard.meta.completionText, 'Hoàn tất, có Page bỏ qua');
    if (command !== '/auto-update-link') { assert.deepEqual(dashboard.chart.points.map(point => point.value), [6001]); assert.doesNotMatch(summary, /Không so sánh tổng/); assert.match(summary, /Đã đo 1 Page; bỏ qua 1 Page/); }
    else assert.match(summary, /Số liệu đã lưu/);
    assert.match(buildHtml(saved), /data-role="access-errors"/);
    const changed = JSON.parse(JSON.stringify(saved)); changed.runErrors[0].message = 'changed';
    assert.throws(() => validateState(changed), /payload/);
  }
});

test('all-skipped measurement keeps total Views from prior baseline and continues history without a false zero', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-unavailable-'));
  try {
    const previousCurrent = current([reel(1, '101', metric(6001, '6K'), '☣️')]);
    const previous = state(previousCurrent, {baselines: {full: baselineFromCurrent(previousCurrent)}});
    const next = current([], {checkedAt: '2026-10-04T03:00:00Z', pageOrder: [], pages: {}, rawTotals: {pageCount: 0, reelCount: 0, totalViews: null}});
    const candidate = {schema: 'facebook_reel_stats', current: next, baselines: {full: baselineFromCurrent(next)}, history: {full: []}, integrity: null, runErrors: [accessError('/stats-fanpage', {pageId: 'p1'})]};
    const candidatePath = path.join(directory, 'candidate.json'); const statePath = path.join(directory, 'fb_stats_data.json'); const htmlPath = path.join(directory, 'fb_stats_html.html');
    fs.writeFileSync(statePath, JSON.stringify(previous)); fs.writeFileSync(candidatePath, JSON.stringify(candidate));
    const output = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), candidatePath, statePath, htmlPath], {encoding: 'utf8'}));
    const saved = validateState(JSON.parse(fs.readFileSync(output.statePath, 'utf8')));
    assert.equal(saved.current.rawTotals.totalViews, 6001);
    assert.equal(saved.current.meta.totalViewsText, '6K');
    assert.deepEqual(saved.history.full, [{checkedAt: at, totalViews: 6001, pageViews: {p1: 6001}}]);
    assert.deepEqual(toDashboard(saved).chart.points.map(point => point.value), [6001, 6001]);
    assert.equal(toDashboard(saved).chart.deltaText, '0');
    assert.deepEqual(saved.baselines.full.pages.p1, previous.baselines.full.pages.p1);
    assert.match(output.chatSummary, /Đã đo 0 Page; bỏ qua 1 Page \(Page bỏ qua giữ số liệu lần trước trong tổng Views\)/);
    assert.match(output.chatSummary, /6K Views \(Không đổi\)/);
    assert.doesNotMatch(output.chatSummary, /Không có dữ liệu/);
    assert.match(fs.readFileSync(output.htmlPath, 'utf8'), /Bạn hiện không xem được nội dung này/);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).integrity.runId, previous.integrity.runId);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('skipped Page carries its last saved Views into total Views and chart history continues', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-subtotal-'));
  try {
    const before = current([reel(1, '101', metric(1000, '1K'))]);
    before.pages.p2 = {...structuredClone(before.pages.p1), order: 2, name: 'Skipped', reels: {'201': reel(1, '201', metric(9000, '9K'))}, reelOrder: ['201']};
    before.pageOrder.push('p2'); before.rawTotals = {pageCount: 2, reelCount: 2, totalViews: 10000};
    const previous = state(before, {baselines: {full: baselineFromCurrent(before)}, statsScope: {checkedAt: at, pageOrder: [...before.pageOrder], pages: Object.fromEntries(before.pageOrder.map(id => [id, {name: before.pages[id].name, url: before.pages[id].url}]))}});
    const next = current([reel(1, '101', metric(1500, '1,5K'))], {checkedAt: '2026-10-04T03:00:00Z'});
    const candidate = {schema: 'facebook_reel_stats', current: next, baselines: {full: baselineFromCurrent(next)}, history: {full: []}, integrity: null, statsScope: {...previous.statsScope, checkedAt: next.checkedAt}, runErrors: [accessError('/stats-fanpage')]};
    const source = path.join(directory, 'fb_stats_data.json'), htmlPath = path.join(directory, 'fb_stats_html.html'), input = path.join(directory, 'candidate.json');
    fs.writeFileSync(source, JSON.stringify(previous)); fs.writeFileSync(input, JSON.stringify(candidate));
    const output = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), input, source, htmlPath, '/stats-fanpage'], {encoding: 'utf8'}));
    const saved = validateState(JSON.parse(fs.readFileSync(output.statePath, 'utf8')));
    // p2 failed; its last saved 9000 views stay in the total, so p1's +500 growth remains visible.
    assert.equal(saved.current.rawTotals.totalViews, 10500);
    assert.equal(saved.current.meta.totalViewsDeltaText, '+500');
    assert.match(output.chatSummary, /Page bỏ qua giữ số liệu lần trước trong tổng Views/);
    assert.match(output.chatSummary, /Tăng 500 Views/);
    assert.doesNotMatch(output.chatSummary, /Giảm|Không so sánh tổng/);
    assert.equal(toDashboard(saved).meta.totalViewsDeltaText, '+500');
    assert.deepEqual(toDashboard(saved).chart.points.map(point => point.value), [10000, 10500]);
    assert.equal(toDashboard(saved).chart.coverageText, '');
    assert.equal(toDashboard(saved).chart.deltaText, '+500');
    assert.deepEqual(saved.history.full[0].pageViews, {p1: 1000, p2: 9000});
    assert.equal(toDashboard(saved).meta.comparisonText, 'So với lần trước: 1 giờ');
    assert.equal(verifyHtmlState(saved, fs.readFileSync(output.htmlPath, 'utf8')), true);
    // Clearing link-only errors keeps the same total Views comparison.
    delete saved.runErrors;
    assert.match(buildChatSummary(sealState(saved)), /Tăng 500 Views/);
    assert.doesNotMatch(buildChatSummary(sealState(saved)), /Không so sánh tổng/);
    const finalizeNext = report => {
      fs.writeFileSync(input, JSON.stringify({schema: 'facebook_reel_stats', current: report, baselines: {full: baselineFromCurrent(report)}, history: {full: []}, integrity: null, statsScope: {...previous.statsScope, checkedAt: report.checkedAt}}));
      const out = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), input, source, htmlPath, '/stats-fanpage'], {encoding: 'utf8'}));
      return JSON.parse(fs.readFileSync(out.statePath, 'utf8'));
    };
    const restored = structuredClone(before); restored.checkedAt = '2026-10-04T04:00:00Z';
    const restoredState = finalizeNext(restored);
    assert.equal(restoredState.current.meta.comparisonText, '');
    assert.deepEqual(toDashboard(restoredState).chart.points.map(point => point.value), [10000, 10500, 10000]);
    const stable = structuredClone(restored); stable.checkedAt = '2026-10-04T05:00:00Z';
    assert.equal(finalizeNext(stable).current.meta.comparisonText, '');
    // A later Page-list change keeps history and continues total Views instead of resetting.
    const changed = structuredClone(stable); changed.checkedAt = '2026-10-04T06:00:00Z';
    changed.pages.p3 = changed.pages.p2; delete changed.pages.p2; changed.pageOrder[1] = 'p3';
    const changedState = finalizeNext(changed);
    assert.equal(changedState.current.meta.comparisonText, '');
    assert.equal(changedState.current.meta.totalViewsDeltaText, '0');
    assert.equal(changedState.history.full.length, 4);
    assert.deepEqual(toDashboard(changedState).chart.points.map(point => point.value), [10000, 10500, 10000, 10000, 10000]);
    assert.equal(toDashboard(changedState).chart.coverageText, '');
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('chart always plots measurement total Views across mixed coverage and disjoint history', () => {
  const report = current([reel(1, '101', metric(1500, '1,5K'))], {checkedAt: '2026-10-04T05:00:00Z'});
  report.pages.p2 = {...structuredClone(report.pages.p1), order: 2, reels: {'201': reel(1, '201', metric(9000, '9K'))}, reelOrder: ['201']};
  report.pageOrder.push('p2');
  report.rawTotals = {pageCount: 2, reelCount: 2, totalViews: 10500};
  const history = {full: [
    {checkedAt: '2026-10-04T04:00:00Z', totalViews: 10400, pageViews: {p1: 1400, p2: 9000}},
    {checkedAt: '2026-10-04T03:00:00Z', totalViews: 9000, pageViews: {p3: 9000}},
    {checkedAt: '2026-10-04T02:00:00Z', totalViews: 3300, pageViews: {p1: 1300, p3: 2000}},
    {checkedAt: '2026-10-04T01:00:00Z', totalViews: 10200, pageViews: {p1: 1200, p2: 9000}},
    {checkedAt: '2026-10-04T00:00:00Z', totalViews: 10100}
  ]};
  const saved = state(report, {history, runErrors: [accessError('/stats-fanpage', {pageId: 'p3'})]});
  const chart = toDashboard(saved).chart;
  assert.deepEqual(chart.points.map(point => point.value), [10100, 10200, 3300, 9000, 10400, 10500]);
  assert.equal(chart.currentText, '10,5K');
  assert.equal(chart.deltaText, '+100');
  assert.equal(chart.coverageText, '');
  assert.equal(saved.current.rawTotals.totalViews, 10500);
});

test('legacy report chart still uses stored total Views directly instead of shared-Page approximation', () => {
  const report = current([reel(1, '101', metric(4200000, '4,2M'))], {
    checkedAt: '2026-11-27T00:06:00Z',
    meta: meta({
      totalViewsText: '4,2M', totalViewsDeltaText: '+195,9K',
      comparisonText: 'Cùng 1 Page có dữ liệu ở hai lần: Tăng 195,9K Views (so với 06:00 27-11-2026); tổng hiện tại chỉ gồm 1 Page đã đo'
    })
  });
  const history = {full: [{checkedAt: '2026-11-26T22:00:00Z', totalViews: 9000000}]};
  const chart = toDashboard(state(report, {history, runErrors: [accessError('/stats-fanpage')]})).chart;
  assert.deepEqual(chart.points.map(point => point.value), [9000000, 4200000]);
  assert.equal(chart.deltaText, '-4,8M');
  assert.equal(chart.coverageText, '');
});

test('link-only unavailable report preserves metrics, baselines and history and clean runs clear errors', () => {
  const original = state(current([reel(1, '101', metric(7000, '7K'), '☣️')]));
  original.baselines.full = baselineFromCurrent(original.current);
  const candidate = sealState({...original, runErrors: [accessError('/auto-update-link', {pageId: 'p1'})]});
  assert.deepEqual(candidate.current, original.current);
  assert.deepEqual(candidate.baselines, original.baselines);
  assert.deepEqual(candidate.history, original.history);
  const clean = {...candidate}; delete clean.runErrors;
  const saved = validateState(sealState(clean));
  assert.equal(saved.runErrors, undefined); assert.doesNotMatch(buildChatSummary(saved), /Lỗi truy cập/);
});

test('tool-mate link-only finalization preserves measured values and updates only Linked', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tool-toolmate-'));
  try {
    const previousCurrent = current([reel(1, '101', metric(6001, '6K'), '☣️')]);
    const previous = state(previousCurrent, {baselines: {full: baselineFromCurrent(previousCurrent)}});
    const candidate = JSON.parse(JSON.stringify(previous));
    candidate.current.pages.p1.reels['101'].linked = '✅';
    candidate.integrity = null;
    const candidatePath = path.join(directory, 'candidate.json');
    const statePath = path.join(directory, 'fb_stats_data.json');
    fs.writeFileSync(candidatePath, JSON.stringify(candidate));
    fs.writeFileSync(statePath, JSON.stringify(previous));
    const output = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'finalize-state.js'), candidatePath, statePath, '/tool-mate'], {encoding: 'utf8'}));
    const saved = validateState(JSON.parse(fs.readFileSync(output.statePath, 'utf8')));
    assert.equal(saved.current.pages.p1.reels['101'].linked, '✅');
    assert.deepEqual(saved.current.pages.p1.reels['101'].views, previous.current.pages.p1.reels['101'].views);
    assert.deepEqual(saved.baselines, previous.baselines);
    assert.deepEqual(saved.history, previous.history);
    assert.equal(saved.current.checkedAt, previous.current.checkedAt);
    assert.match(output.chatSummary, /Linked: 1 ✅/);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('link-only sealing preserves existing warning markers for skipped low-view reels', () => {
  const raw = {schema: 'facebook_reel_stats', current: current([reel(1, '101', metric(14, '14'), '☣️')]), baselines: {full: null}, history: {full: []}, integrity: null};
  const preserved = sealState(raw, {preserveLinked: true});
  assert.equal(preserved.current.pages.p1.reels['101'].linked, '☣️');
  assert.equal(sealState(raw).current.pages.p1.reels['101'].linked, '❌');
});

const {statsScopeFromInput, selectGridCards, sanitizePageName} = require('../scripts/page-grid-rules');

test('discovery grid snapshot retains missing-ID Views without positional inheritance', () => {
  const cards = selectGridCards([
    {id: '101', pinned: true, views: 100},
    {id: null, url: '', views: 8000},
    {id: '101', pinned: false, views: 100},
    {id: '101', pinned: false, views: 100},
    {id: null, url: 'https://www.facebook.com/reel/202', views: 200},
    {id: '303', pinned: true, views: 300}
  ]);
  assert.deepEqual(cards.map(card => [card.key, card.id, card.views]), [['_u1', null, 8000], ['101', '101', 100], ['202', '202', 200]]);
  const previous = current([reel(1, '999', metric(7000, '7K'), '✅')]);
  const next = current([], {pages: {p1: {...previous.pages.p1, reelOrder: ['_u1'], reels: {_u1: {...reel(1, '999', metric(8000, '8K')), id: null, url: ''}}}}});
  assert.equal(applyLinkedMarkers(previous, next).pages.p1.reels._u1.linked, '☣️');
});

test('page-name sanitization rejects interface chrome and captured view runs', () => {
  assert.equal(sanitizePageName('Quản lý trang'), '');
  assert.equal(sanitizePageName('Quản lý'), '');
  assert.equal(sanitizePageName('Page management'), '');
  assert.equal(sanitizePageName('Reels'), '');
  assert.equal(sanitizePageName('Thước phim'), '');
  assert.equal(sanitizePageName('https://www.facebook.com/profile.php?id=1'), '');
  assert.equal(sanitizePageName('61595682261840'), '');
  assert.equal(sanitizePageName('   '), '');
  assert.equal(sanitizePageName('Gabriel Schroeder 2,9K 45K 61K 645'), 'Gabriel Schroeder');
  assert.equal(sanitizePageName('Mia Wood 2 1 369'), 'Mia Wood');
  assert.equal(sanitizePageName('Adrian Bellamy 62'), 'Adrian Bellamy 62');
  assert.equal(sanitizePageName('Ainsley Hartwood 86'), 'Ainsley Hartwood 86');
  const grid = fs.readFileSync(path.join(__dirname, '..', 'references', 'grid-readiness.md'), 'utf8');
  const stats = fs.readFileSync(path.join(__dirname, '..', 'slash', 'stats-fanpage.md'), 'utf8');
  assert.match(grid, /Quản lý trang/);
  assert.match(grid, /never scroll, to fill the quota/i);
  assert.match(grid, /no Reels tab/);
  assert.match(grid, /statsZeroGridWaitMs/);
  assert.match(grid, /leading text node/i);
  assert.match(stats, /never scroll to reach the five-card quota/i);
  assert.match(stats, /statsZeroGridWaitMs/);
});

test('short readable grids are immediately complete without an end marker or filler Reels', () => {
  for (let count = 1; count < RULES.reelsPerPage; count += 1) {
    const cards = Array.from({length: count}, (_, index) => ({id: String(100 + index), views: (index + 1) * 100, pinned: false}));
    const selected = selectNewestUniqueCards(cards, RULES.reelsPerPage, false);
    assert.equal(selected.orderConfirmed, true);
    assert.equal(selected.cards.length, count);
    assert.equal(selectGridCards(cards).length, count);
    const saved = state(current(selected.cards.map((card, index) => reel(index + 1, card.id, metric(card.views, String(card.views))))));
    assert.equal(saved.current.rawTotals.reelCount, count);
    assert.equal(toDashboard(saved).pages[0].reels.length, count);
    assert.match(buildChatSummary(saved), new RegExp(`- ${count} Reel`));
  }
  assert.equal(selectNewestUniqueCards([], RULES.reelsPerPage, true).orderConfirmed, true);
  assert.equal(selectNewestUniqueCards([], RULES.reelsPerPage, false).orderConfirmed, false);
});

test('visible author URLs immediately resolve Linked despite See more, including truncated URLs', () => {
  for (const text of ['Link https://example.com/deal', 'Xem www.example.com', 'example.com/deal', 'Link: https://exam…', 'https://tracking.example/…', 'https://malware.example/file']) {
    assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text, hasSeeMore: true}), {action: 'linked'});
  }
  // A wrapper is itself a URL; the unreadable wrapped destination is irrelevant.
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text: 'https://l.facebook.com/l.php?u=broken', hasSeeMore: true}), {action: 'linked'});
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, anchors: ['https://bit.ly/abc'], hasSeeMore: true}), {action: 'linked'});
  assert.deepEqual(pageCommentLinkDecision({authorQualified: false, text: 'https://example.com', hasSeeMore: true}), {action: 'continue'});
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text: 'Phần chưa hiển thị', hasSeeMore: true}), {action: 'expand'});
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text: 'Không có link', hasSeeMore: false}), {action: 'continue'});
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, anchors: ['javascript:alert(1)'], hasSeeMore: false}), {action: 'continue'});
  // A link-preview card is evidence of a link; the active Reel itself never is.
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, previews: ['https://l.facebook.com/l.php?u=https%3A%2F%2Fshop.example%2Fp'], hasSeeMore: false}), {action: 'linked'});
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text: 'https://www.facebook.com/reel/101', hasSeeMore: true, currentReelUrl: 'https://www.facebook.com/reel/101'}), {action: 'expand'});
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, previews: ['https://www.facebook.com/reel/101'], hasSeeMore: false, currentReelUrl: 'https://www.facebook.com/reel/101'}), {action: 'continue'});
});

test('Views capture commits at the Reel limit while Page and later cards are loading', () => {
  assert.equal(gridSnapshotAction({reelCount: RULES.reelsPerPage, pendingNextReel: true, pageLoading: true}), 'commit');
  const cards = Array.from({length: RULES.reelsPerPage}, (_, index) => ({id: String(100 + index), views: 100, pinned: false}));
  assert.equal(selectNewestUniqueCards(cards, RULES.reelsPerPage, false, true).orderConfirmed, true);
});

test('short grids wait only for an actual pending next Reel and retain captured Views', () => {
  for (let count = 1; count < RULES.reelsPerPage; count += 1) {
    const cards = Array.from({length: count}, (_, index) => ({id: String(100 + index), views: (index + 1) * 100, pinned: false}));
    assert.equal(gridSnapshotAction({reelCount: count, pendingNextReel: false, pageLoading: true}), 'commit');
    assert.equal(gridSnapshotAction({reelCount: count, pendingNextReel: true}), 'wait-next-reel');
    const pending = selectNewestUniqueCards(cards, RULES.reelsPerPage, false, true);
    assert.equal(pending.orderConfirmed, false);
    assert.deepEqual(pending.cards.map(card => card.views), cards.map(card => card.views));
    assert.equal(selectNewestUniqueCards(cards, RULES.reelsPerPage, false, false).orderConfirmed, true);
  }
  assert.equal(gridSnapshotAction({reelCount: 0, pendingNextReel: false, explicitEmpty: true}), 'commit');
  assert.equal(gridSnapshotAction({reelCount: 0, pendingNextReel: true}), 'wait-next-reel');
  assert.equal(gridSnapshotAction({reelCount: 0}), 'wait-grid');
});

test('run directory helper reuses empty folders and allocates a unique suffix for non-empty collisions', t => {
  const {ensureRunDirectory} = require('../scripts/profile-sync');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-run-dir-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const base = path.join(directory, 'run');
  assert.equal(ensureRunDirectory(base), base);
  assert.deepEqual(fs.readdirSync(base), []);
  assert.equal(ensureRunDirectory(base), base);
  fs.writeFileSync(path.join(base, 'old-plan.json'), '{}');
  const second = ensureRunDirectory(base);
  assert.equal(path.basename(second), 'run-2');
  assert.equal(ensureRunDirectory(base), second);
  fs.writeFileSync(path.join(second, 'other.json'), '{}');
  const third = ensureRunDirectory(base);
  assert.equal(path.basename(third), 'run-3');
  const nested = ensureRunDirectory(path.join(directory, 'nested', 'deeper', 'run'));
  assert.equal(fs.existsSync(nested), true);
  assert.equal(fs.readdirSync(nested).length, 0);
  const toolMateSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.ok(toolMateSource.includes('const prepared = await prepare(conversation, path.resolve(runDir));'));
  assert.match(toolMateSource, /const dir = prepared\.runDir \|\| path\.resolve\(runDir\);/);
  assert.equal((toolMateSource.match(/const dir = ensureRunDirectory\(runDir\);/g) || []).length, 2);
});

test('setting form renders password-masked secret fields without leaking stored secrets', () => {
  const {renderSettingFormHtml, initialFormState, normalizeSaveFields, friendlySettingError, savedResult, validateSettingValue} = require('../scripts/setting-form');
  const template = fs.readFileSync(path.join(__dirname, '..', 'assets', 'setting-form.html'), 'utf8');
  const html = renderSettingFormHtml(template, {token: 'form-token-123', initial: initialFormState({
    apiweb: '1|co********masked-api', excel: 'https://docs.google.com/spreadsheets/d/example-sheet', keyproxy: 'masked-keyproxy-value', folder_video: 'C:\\Videos\\Story', sheet_webhook: 'https://script.google.com/macros/s/example/exec', sheet_secret: 'masked-sheet-secret',
  })});
  assert.doesNotMatch(html, /masked-api|masked-keyproxy-value|masked-sheet-secret/);
  assert.doesNotMatch(html, /__FORM_BOOTSTRAP_JSON__/);
  assert.match(html, /id="apiweb"[^>]*type="password"/);
  assert.match(html, /id="keyproxy"[^>]*type="password"/);
  assert.match(html, /id="sheet_secret"[^>]*type="password"/);
  assert.match(html, /id="excel"[^>]*type="text"/);
  assert.match(html, /"hasApiweb":true/);
  assert.match(html, /https:\/\/docs\.google\.com\/spreadsheets\/d\/example-sheet/);
  assert.match(html, /window\.close\(\)/);
  assert.match(html, /\/api\/save/);
  assert.match(html, /id="result-checks"/);
  assert.match(html, /verification/);
  assert.equal(validateSettingValue('excel', 'not-a-sheet'), 'Link Google Sheets phải bắt đầu bằng https://docs.google.com/spreadsheets/d/.');
  assert.equal(validateSettingValue('sheet_secret', 'auto'), '');
  assert.equal(validateSettingValue('sheet_webhook', 'https://script.google.com/macros/s/demo/exec'), '');
  const normalized = normalizeSaveFields({apiweb: '12345678', sheet_secret: 'auto', excel: ''});
  assert.deepEqual(normalized.changes, {apiweb: '12345678', sheet_secret: 'auto', excel: ''});
  assert.match(normalizeSaveFields({unknown: 'x'}).error.message, /không hợp lệ/i);
  assert.match(friendlySettingError(new Error('fbtool.site did not save settings (HTTP 503).')).message, /tạm thời chưa sẵn sàng/);
  assert.match(friendlySettingError(new Error('fbtool.site did not save settings (HTTP 403).')).message, /Không có quyền/);
  const manual = savedResult('C:\\tmp\\conversation', {apiweb: 'manual-secret-value'}, {profile: 'test1'});
  assert.equal(manual.ok, true);
  assert.equal(manual.secretAction, null);
  assert.equal(JSON.stringify(manual).includes('manual-secret-value'), false);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'setting.md'), 'utf8');
  assert.match(doc, /node scripts\/setting-form\.js CONVERSATION/);
  assert.match(doc, /type="password"/);
  assert.match(doc, /window\.close\(\)/);
  assert.match(doc, /generatedSheetSecret/);
  assert.match(doc, /Apps Script/);
  assert.match(doc, /automatically in this chat/i);
  assert.match(doc, /setting-form-ready\.json/);
  assert.match(doc, /hasGeneratedSecret: false/);
  assert.match(doc, /run the cleanup shell step and tab close in parallel/i);
  assert.match(doc, /settings-check\.js/);
  const {completionSummary} = require('../scripts/setting-form');
  const summary = completionSummary({ok: true, outcome: 'saved', message: 'Đã lưu', changedFields: ['sheet_secret'], secretAction: 'auto', generatedSheetSecret: 'GEN_SECRET_SHOULD_NOT_PRINT', scriptFile: '/secret-file.gs', verification: {ok: false, needsFix: true, results: [{field: 'sheet_secret', status: 'failed', message: 'Secret không khớp.'}]}}, 'C:\\tmp\\result.json');
  assert.equal(summary.hasGeneratedSecret, true);
  assert.equal(JSON.stringify(summary).includes('GEN_SECRET_SHOULD_NOT_PRINT'), false);
  assert.equal(summary.scriptFile, '/secret-file.gs');
  assert.equal(summary.resultFile, 'C:\\tmp\\result.json');
  assert.deepEqual(summary.changedFields, ['sheet_secret']);
  assert.equal(summary.verification.needsFix, true);
  assert.equal(summary.verification.results[0].status, 'failed');
});

test('setting form local server saves auto secret without sending it to HTML and returns it for chat', async t => {
  const {startSettingForm} = require('../scripts/setting-form');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-setting-form-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const calls = [];
  const updateSettingsImpl = async (conversation, changesJson) => {
    const changes = JSON.parse(changesJson);
    calls.push(changes);
    if (!Object.keys(changes).length) {
      return {profile: 'test1', status: 'settings', settings: {apiweb: '1|co********masked', excel: 'https://docs.google.com/spreadsheets/d/old', keyproxy: 'masked-key', folder_video: 'C:\\old-folder', sheet_webhook: 'https://script.google.com/macros/s/old/exec', sheet_secret: 'masked-secret'}};
    }
    return {profile: 'test1', status: 'settings_saved', settings: {apiweb: '1|ne********masked', excel: 'https://docs.google.com/spreadsheets/d/new'}, generated: {sheet_secret: 'GEN_SECRET_1234567890'}, scriptFile: path.join(directory, 'apps-script-webhook.gs')};
  };
  const verifySettingsImpl = async ({changedFields}) => ({ok: true, needsFix: false, checkedAt: new Date().toISOString(), results: changedFields.map(field => ({field, status: 'ok', message: 'Đã kiểm tra hoạt động.'}))});
  const session = await startSettingForm({conversation: directory, updateSettingsImpl, verifySettingsImpl, successDisplayMs: 5, failureDisplayMs: 5, timeoutMs: 5000});
  const page = await fetch(session.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.doesNotMatch(html, /masked-secret|masked-key|1\|co\*|GEN_SECRET/);
  const token = new URL(session.url).searchParams.get('token');
  const response = await fetch(`http://127.0.0.1:${session.port}/api/save?token=${token}`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({fields: {apiweb: 'new-secret-token', excel: 'https://docs.google.com/spreadsheets/d/new', sheet_secret: 'auto'}}),
  });
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.autoSecretCreated, true);
  assert.equal(body.verification.ok, true);
  assert.equal(body.verification.needsFix, false);
  assert.equal(body.verification.results.length, 3);
  assert.deepEqual(body.changedFields, ['apiweb', 'excel', 'sheet_secret']);
  assert.equal(JSON.stringify(body).includes('GEN_SECRET_1234567890'), false);
  assert.equal(JSON.stringify(body).includes('new-secret-token'), false);
  const result = await session.wait;
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'saved');
  assert.equal(result.secretAction, 'auto');
  assert.equal(result.generatedSheetSecret, 'GEN_SECRET_1234567890');
  assert.equal(result.scriptFile, path.join(directory, 'apps-script-webhook.gs'));
  assert.equal(result.verification.needsFix, false);
  assert.equal(JSON.stringify(result).includes('new-secret-token'), false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {apiweb: 'new-secret-token', excel: 'https://docs.google.com/spreadsheets/d/new', sheet_secret: 'auto'});
});

test('setting form local server reports validation failure and cancel outcomes', async t => {
  const {startSettingForm} = require('../scripts/setting-form');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-setting-form-fail-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const updateSettingsImpl = async () => ({profile: 'test1', status: 'settings', settings: {excel: ''}});
  const failedSession = await startSettingForm({conversation: directory, updateSettingsImpl, successDisplayMs: 5, failureDisplayMs: 5, timeoutMs: 5000});
  const failedToken = new URL(failedSession.url).searchParams.get('token');
  const bad = await fetch(`http://127.0.0.1:${failedSession.port}/api/save?token=${failedToken}`, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({fields: {excel: 'bad-link'}}),
  });
  const badBody = await bad.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.field, 'excel');
  assert.match(badBody.message, /Link Google Sheets/);
  assert.equal(badBody.closeAfterMs, 5);
  const failedResult = await failedSession.wait;
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.outcome, 'failed');
  assert.equal(failedResult.field, 'excel');

  const cancelSession = await startSettingForm({conversation: directory, updateSettingsImpl, successDisplayMs: 5, failureDisplayMs: 5, cancelDisplayMs: 5, timeoutMs: 5000});
  const cancelToken = new URL(cancelSession.url).searchParams.get('token');
  const forbidden = await fetch(`http://127.0.0.1:${cancelSession.port}/api/cancel?token=wrong`);
  assert.equal(forbidden.status, 403);
  const cancelled = await fetch(`http://127.0.0.1:${cancelSession.port}/api/cancel?token=${cancelToken}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
  const cancelBody = await cancelled.json();
  assert.equal(cancelBody.outcome, 'cancelled');
  const cancelResult = await cancelSession.wait;
  assert.equal(cancelResult.ok, false);
  assert.equal(cancelResult.outcome, 'cancelled');
  assert.match(cancelResult.message, /huỷ/i);
});

test('settings check verifies entered fields and returns clear Vietnamese fix messages', async t => {
  const {verifySettings, verifyChangedSettings} = require('../scripts/settings-check');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-settings-check-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.writeFileSync(path.join(directory, '210.mp4'), '');
  const csvVia = 'STT,Status,Id Story,Id page,Name page,Link page,Via\n54,Đang làm,210,1,Page A,https://www.facebook.com/profile.php?id=1,Nicole Mendez\n';
  const csvStory = 'STT,Title Facebook,Full story,Prompt image,Link Mới,FULL TITLE\n210,Title,https://docs.google.com/document/d/1,Prompt,Link,Full title\n';
  const makeResponse = (status, body, contentType) => ({status, ok: status >= 200 && status < 300, text: async () => typeof body === 'string' ? body : JSON.stringify(body)});
  const goodFetch = async url => {
    if (String(url).includes('/api/me')) return makeResponse(200, {name: 'Administrator'});
    if (String(url).includes('cloudsale.vn')) return makeResponse(200, {data: []});
    if (String(url).includes('sheet=Via')) return makeResponse(200, csvVia);
    if (String(url).includes('sheet=Story')) return makeResponse(200, csvStory);
    throw new Error('unexpected ' + url);
  };
  const settings = {
    apiweb: 'good-token-12345', excel: 'https://docs.google.com/spreadsheets/d/sheet1/edit', keyproxy: 'cloudsale-key-12345',
    folder_video: directory, sheet_webhook: 'https://script.google.com/macros/s/demo/exec', sheet_secret: 'sheet-secret-12345',
  };
  const good = await verifySettings(settings, ['apiweb', 'excel', 'keyproxy', 'folder_video', 'sheet_webhook', 'sheet_secret'], {
    fetchImpl: goodFetch,
    pingImpl: async () => ({ok: true, sheet: 'Via', rows: 89}),
  });
  assert.equal(good.ok, true);
  assert.equal(good.needsFix, false);
  assert.deepEqual(good.results.map(item => item.status), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
  assert.match(good.results[3].message, /1 video/);

  const badFetch = async url => {
    if (String(url).includes('/api/me')) return makeResponse(401, {error: 'invalid'});
    if (String(url).includes('cloudsale.vn')) return makeResponse(403, {error: 'denied'});
    if (String(url).includes('sheet=Via')) return makeResponse(200, 'STT,Status\n1,Đang làm\n');
    if (String(url).includes('sheet=Story')) return makeResponse(200, 'STT,Title\n1,Title\n');
    throw new Error('network');
  };
  const bad = await verifySettings({...settings, folder_video: path.join(directory, 'missing')}, ['apiweb', 'excel', 'keyproxy', 'folder_video', 'sheet_webhook'], {
    fetchImpl: badFetch,
    pingImpl: async () => { throw new Error('Apps Script webhook rejected sheet_secret (unauthorized).'); },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.needsFix, true);
  assert.deepEqual(bad.results.map(item => item.status), ['failed', 'failed', 'failed', 'failed', 'failed']);
  assert.match(bad.results[0].message, /Token OnePublish không hợp lệ/);
  assert.match(bad.results[1].message, /thiếu cột bắt buộc/);
  assert.match(bad.results[2].message, /Khóa CloudSale không hợp lệ/);
  assert.match(bad.results[3].message, /không tồn tại/);
  assert.match(bad.results[4].message, /Secret Apps Script không khớp/);
  assert.equal(JSON.stringify(bad).includes('good-token-12345'), false);
  assert.equal(JSON.stringify(bad).includes('cloudsale-key-12345'), false);
  assert.equal(JSON.stringify(bad).includes('sheet-secret-12345'), false);

  const emptyDir = path.join(directory, 'empty');
  fs.mkdirSync(emptyDir);
  const emptyFolder = await verifySettings({...settings, folder_video: emptyDir}, ['folder_video'], {fetchImpl: goodFetch});
  assert.equal(emptyFolder.results[0].status, 'warn');
  assert.equal(emptyFolder.needsFix, true);
  const cleared = await verifySettings({}, ['excel'], {fetchImpl: goodFetch});
  assert.equal(cleared.results[0].status, 'skipped');
  assert.equal(cleared.ok, true);

  let revealUsed = false;
  const loaded = await verifyChangedSettings({
    conversation: directory,
    changedFields: ['apiweb'],
    updateSettingsImpl: async (conversation, changes, options) => {
      assert.equal(changes, '{}');
      assert.equal(options.reveal, true);
      revealUsed = true;
      return {settings: {apiweb: 'good-token-12345'}};
    },
    fetchImpl: goodFetch,
  });
  assert.equal(revealUsed, true);
  assert.equal(loaded.ok, true);
});

test('facebook permission bootstrap saves allow decisions for Facebook origins in OpenCode state db', t => {
  let DatabaseSync;
  try { ({DatabaseSync} = require('node:sqlite')); } catch { t.skip('node:sqlite unavailable'); return; }
  const {ensureOpenCodeBrowserPermissions, FACEBOOK_NOTIFICATION_ORIGINS} = require('../scripts/facebook-permissions');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-facebook-perms-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const dbPath = path.join(directory, 'drafts.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE state (name TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(name, key))");
  const initial = [
    {origin: 'https://example.com', permission: 'notifications', setting: 'block'},
    {origin: 'https://www.facebook.com', permission: 'notifications', setting: 'block'},
  ];
  db.prepare("INSERT INTO state (name, key, value, updated_at) VALUES ('plugin.browser', 'site-permissions', ?, ?)").run(JSON.stringify(initial), 1);
  db.prepare("INSERT INTO state (name, key, value, updated_at) VALUES ('plugin.browser', 'refs', '40000', 1)").run();
  db.close();
  const first = ensureOpenCodeBrowserPermissions({dbPaths: [dbPath]});
  assert.equal(first.ok, true);
  assert.equal(first.updated, FACEBOOK_NOTIFICATION_ORIGINS.length);
  const check = new DatabaseSync(dbPath, {readOnly: true});
  const saved = JSON.parse(check.prepare("SELECT value FROM state WHERE name = 'plugin.browser' AND key = 'site-permissions'").get().value);
  assert.equal(saved.find(item => item.origin === 'https://example.com').setting, 'block');
  for (const origin of FACEBOOK_NOTIFICATION_ORIGINS) {
    assert.deepEqual(saved.filter(item => item.origin === origin && item.permission === 'notifications'), [{origin, permission: 'notifications', setting: 'allow'}]);
  }
  assert.equal(check.prepare("SELECT value FROM state WHERE name = 'plugin.browser' AND key = 'refs'").get().value, '40000');
  check.close();
  const second = ensureOpenCodeBrowserPermissions({dbPaths: [dbPath]});
  assert.equal(second.ok, true);
  assert.equal(second.updated, 0);
  assert.equal(ensureOpenCodeBrowserPermissions({dbPaths: [path.join(directory, 'missing.sqlite')]}).skipped, 'opencode_state_db_not_found');
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /Browser\.setPermission/);
  assert.match(source, /await grantFacebookNotifications\(port\)/);
  const bootstrap = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'bootstrap.js'), 'utf8');
  assert.match(bootstrap, /ensureOpenCodeBrowserPermissions/);
});

test('machine-local overrides validate, apply patches and render local replacements without touching tracked files', t => {
  const local = require('../scripts/local-overrides');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-local-overrides-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const env = {FB_TOOL_LOCAL_DIR: directory};
  const initialized = local.initOverrides({env});
  assert.equal(initialized.created, true);
  assert.equal(fs.existsSync(initialized.file), true);
  assert.equal(local.validateOverrides(JSON.parse(fs.readFileSync(initialized.file, 'utf8'))).length, 0);
  const data = {
    schema: 'fb_tool_local_overrides', version: 1, updatedAt: '2026-12-28T00:00:00.000Z',
    notes: {global: ['Kiểm tra trang trước khi đo.'], 'stats-fanpage': ['DOM mới dùng nút X.']},
    patches: [{file: 'scripts/conversation-dir.js', find: 'return root;', replace: "return root + '-patched';", note: 'demo selector'}],
  };
  fs.writeFileSync(initialized.file, JSON.stringify(data, null, 2));
  assert.deepEqual(local.notesFor('stats-fanpage', {env}), ['Kiểm tra trang trước khi đo.', 'DOM mới dùng nút X.']);
  const rendered = local.renderSource('scripts/conversation-dir.js', {env});
  assert.equal(rendered.ok, true);
  assert.equal(rendered.applied.length, 1);
  assert.match(rendered.source, /return root \+ '-patched';/);
  const replacementFile = path.join(directory, 'files', 'scripts', 'elapsed.js');
  fs.mkdirSync(path.dirname(replacementFile), {recursive: true});
  fs.writeFileSync(replacementFile, "console.log('local elapsed replacement');\n");
  assert.equal(local.hasLocalReplacement('scripts/elapsed.js', {env}), true);
  assert.match(local.renderSource('scripts/elapsed.js', {env}).source, /local elapsed replacement/);
  assert.deepEqual(local.summarize({env}).files, ['scripts/elapsed.js']);
  const bad = [{file: '../outside.js', find: 'x', replace: 'y'}, {file: 'scripts/tool-mate.js', find: '', replace: 'y'}, {file: 'scripts/tool-mate.js', find: 'x', replace: 3}];
  assert.ok(local.validateOverrides({schema: 'fb_tool_local_overrides', version: 1, notes: {}, patches: bad}).length >= 3);
  const dup = local.applyPatches('x x', 'scripts/example.js', {overrides: {patches: [{file: 'scripts/example.js', find: 'x', replace: 'y'}]}});
  assert.equal(dup.ok, false);
  assert.equal(dup.source, 'x x');
  const all = local.applyPatches('x x', 'scripts/example.js', {overrides: {patches: [{file: 'scripts/example.js', find: 'x', replace: 'y', all: true}]}});
  assert.equal(all.ok, true);
  assert.equal(all.source, 'y y');
  const missing = local.applyPatches('abc', 'scripts/example.js', {overrides: {patches: [{file: 'scripts/example.js', find: 'zzz', replace: 'y'}]}});
  assert.equal(missing.ok, false);
  assert.match(missing.warnings[0], /not found/);
  const guide = fs.readFileSync(path.join(__dirname, '..', 'references', 'local-adaptation.md'), 'utf8');
  assert.match(guide, /never edit git-tracked skill files/i);
  assert.match(guide, /local-overrides\.js validate/);
  const skill = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  assert.match(skill, /Machine-local self-adaptation/);
  for (const file of ['stats-fanpage.md', 'auto-update-link.md', 'tool-mate.md', 'setting.md']) {
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'slash', file), 'utf8'), /local-overrides\.js notes/);
  }
});

test('machine-local overrides auto-apply to CLI scripts without changing tracked files', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-local-reexec-'));
  const base = path.join(directory, 'project');
  const localDir = path.join(directory, 'local');
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.mkdirSync(localDir, {recursive: true});
  fs.writeFileSync(path.join(localDir, 'overrides.json'), JSON.stringify({
    schema: 'fb_tool_local_overrides', version: 1, updatedAt: '2026-12-28T00:00:00.000Z', notes: {},
    patches: [{file: 'scripts/conversation-dir.js', find: 'return root;', replace: "return root + '-local';"}],
  }));
  const script = path.join(__dirname, '..', 'scripts', 'conversation-dir.js');
  const tracked = fs.readFileSync(script, 'utf8');
  const env = {...process.env, FB_TOOL_LOCAL_DIR: localDir, OPENCODE_SESSION_ID: ''};
  const patched = execFileSync(process.execPath, [script, base], {env, encoding: 'utf8'}).trim();
  assert.equal(patched, path.resolve(base) + '-local');
  assert.equal(fs.readFileSync(script, 'utf8'), tracked);
  delete env.FB_TOOL_LOCAL_DIR;
  assert.equal(execFileSync(process.execPath, [script, base], {env, encoding: 'utf8'}).trim(), path.resolve(base));
});

test('receiver-first profile linking stays local until owner approval and activates on the next report', async t => {
  const {requestChatLink, approveChatLink, completeChatLink, prepare, publish, profileStatus, setUsername} = require('../scripts/profile-sync');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-profile-link-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const owner = path.join(directory, 'owner'), linked = path.join(directory, 'linked'), other = path.join(directory, 'other');
  const ownerKey = '4'.repeat(64), syncId = 'f'.repeat(32);
  const recipientUrl = 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001';
  const otherUrl = 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000002';
  const profileName = 'minh01', scope = 'read-and-publish';
  let currentProfile = profileName;
  let newest = state(current([reel(1, '101', metric(100, '100'))]));
  let linkedKeyDigest;
  let approveCalls = 0;
  let approvalError;

  fs.mkdirSync(owner);
  fs.writeFileSync(path.join(owner, 'profile-binding.json'), JSON.stringify({profile: profileName, key: ownerKey, pending: null}), {mode: 0o600});
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const {createHash} = require('node:crypto');
    assert.equal(url.origin, 'https://fbtool.site');
    assert.doesNotMatch(url.href, /chatgpt\.com|v2~/);
    const profile = url.searchParams.get('profile');
    const action = url.searchParams.get('action');
    assert.ok(action === null || action === 'approve-link' || action === 'resolve-link');
    const key = options.headers['X-FB-Profile-Key'];
    const digest = createHash('sha256').update(key).digest('hex');
    const response = (status, payload) => new Response(JSON.stringify({profile, ...payload}), {status});
    if (action === 'approve-link') {
      approveCalls++;
      assert.equal(key, ownerKey);
      const approval = JSON.parse(options.body);
      assert.equal(approval.scope, scope);
      assert.match(approval.recipientHash, /^[a-f0-9]{32}$/);
      assert.doesNotMatch(options.body, /chatgpt\.com|v2~/);
      if (approvalError) return response(400, {status: approvalError});
      linkedKeyDigest = approval.recipientKeyDigest;
      return response(200, {status: 'profile_link_approved', scope});
    }
    if (action === 'resolve-link') {
      assert.equal(digest, linkedKeyDigest);
      return response(200, {status: 'profile_link_resolved', username: currentProfile});
    }
    if (profile !== currentProfile) return response(404, {status: 'profile_not_found'});
    if (key !== ownerKey && digest !== linkedKeyDigest) return response(403, {status: 'profile_key_invalid'});
    if (url.pathname === '/api/sync.php' && options.method === 'POST') return response(201, {syncId});
    if (url.pathname === '/api/report.php') {
      if (url.searchParams.get('base_run') !== newest.integrity.runId) return response(409, {status: 'profile_changed'});
      newest = validateState(JSON.parse(options.body));
      return response(201, {status: 'published', runId: newest.integrity.runId});
    }
    assert.equal(url.pathname, '/api/sync.php');
    return response(200, {report: newest, runId: newest.integrity.runId});
  });

  const request = requestChatLink(linked, profileName, recipientUrl);
  assert.equal(request.status, 'profile_link_requested');
  assert.equal(request.recipientUrl, recipientUrl);
  assert.equal(requestChatLink(linked, profileName, recipientUrl).code, request.code);
  assert.equal(requestChatLink(linked, profileName, recipientUrl + '?ref=example').code, request.code);
  assert.equal(requestChatLink(other, profileName, otherUrl).status, 'profile_link_requested');
  assert.deepEqual(profileStatus(linked), {profile: null, pending: null, linkPending: true});
  assert.equal(fetchMock.mock.callCount(), 0);
  await assert.rejects(prepare(linked, path.join(directory, 'before-approval')), /has not approved/);
  assert.deepEqual(await completeChatLink(linked), {status: 'profile_link_pending', profile: profileName});
  await assert.rejects(approveChatLink(owner, request.code, otherUrl, scope), /does not match/);
  await assert.rejects(approveChatLink(owner, request.code, recipientUrl), /Explicitly confirm/);
  assert.equal(approveCalls, 0);

  approvalError = 'invalid_profile_link_request';
  await assert.rejects(approveChatLink(owner, request.code, recipientUrl, scope), /HTTP 400, invalid_profile_link_request/);
  approvalError = 'link_request_expired';
  await assert.rejects(approveChatLink(owner, request.code, recipientUrl, scope), /Create a new request.*HTTP 400, link_request_expired/);
  assert.deepEqual(await completeChatLink(linked), {status: 'profile_link_pending', profile: profileName});
  approvalError = undefined;

  assert.deepEqual(await approveChatLink(owner, request.code, recipientUrl, scope),
    {status: 'profile_link_approved', profile: profileName, scope});
  assert.equal(approveCalls, 3);
  assert.deepEqual(await completeChatLink(other), {status: 'profile_link_pending', profile: profileName});
  const concurrent = await prepare(linked, path.join(directory, 'linked-concurrent'));
  assert.deepEqual(profileStatus(linked), {profile: profileName, pending: null});
  await assert.rejects(setUsername('different', linked), /owner chat/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(linked, 'profile-binding.json')).mode & 0o777, 0o600);

  const ownerRun = await prepare(owner, path.join(directory, 'owner-run'));
  assert.equal(ownerRun.baseRun, concurrent.baseRun);
  const reportFile = (run, checkedAt) => {
    const file = path.join(path.dirname(run.source), 'fb_stats_data_1796387700000.json');
    fs.writeFileSync(file, JSON.stringify(state(current([reel(1, '101', metric(120, '120'))], {checkedAt}))));
    return file;
  };
  await publish(owner, reportFile(ownerRun, '2026-10-04T03:00:00Z'));
  await assert.rejects(publish(linked, reportFile(concurrent, '2026-10-04T04:00:00Z')), /Profile changed/);
  const linkedRun = await prepare(linked, path.join(directory, 'linked-next'));
  assert.equal(linkedRun.baseRun, newest.integrity.runId);
  await publish(linked, reportFile(linkedRun, '2026-10-04T05:00:00Z'));
  assert.equal((await prepare(owner, path.join(directory, 'owner-next'))).baseRun, newest.integrity.runId);
  currentProfile = 'renamed';
  assert.equal((await prepare(linked, path.join(directory, 'linked-renamed'))).profile, 'renamed');
});

test('OpenCode session tokens replace the ChatGPT recipient link', () => {
  const {recipientId, recipientFingerprint} = require('../scripts/profile-sync');
  const token = 'opencode:ses_01JABCDEF2345678';
  assert.equal(recipientId(token), token);
  assert.equal(recipientId('  ' + token + '  '), token);
  assert.equal(recipientId('https://chatgpt.com/c/00000000-0000-4000-8000-000000000003'), '00000000-0000-4000-8000-000000000003');
  assert.match(recipientFingerprint(token), /^[a-f0-9]{32}$/);
  assert.equal(recipientFingerprint(token), recipientFingerprint(token));
  assert.notEqual(recipientFingerprint(token), recipientFingerprint('opencode:ses_01JABCDEF2345679'));
  assert.notEqual(recipientFingerprint(token), recipientFingerprint('00000000-0000-4000-8000-000000000003'));
  assert.throws(() => recipientId('opencode:bad id'), /OpenCode session|receiving chat link/i);
});

test('profile settings accept partial validated values and stay on the site', () => {
  const {parseSettingsChanges} = require('../scripts/profile-sync');
  assert.deepEqual(parseSettingsChanges('{"apiweb":"  1|abcDEF123456  "}'), {apiweb: '1|abcDEF123456'});
  assert.deepEqual(parseSettingsChanges('{"api":"1|abcDEF123456"}'), {apiweb: '1|abcDEF123456'});
  assert.deepEqual(parseSettingsChanges('{"excel":"https://docs.google.com/spreadsheets/d/x/edit"}'),
    {excel: 'https://docs.google.com/spreadsheets/d/x/edit'});
  assert.throws(() => parseSettingsChanges('{"sheet":"Story"}'), /Unknown setting/);
  assert.deepEqual(parseSettingsChanges('{}'), {});
  assert.throws(() => parseSettingsChanges('{"other":"x"}'), /Unknown setting/);
  assert.throws(() => parseSettingsChanges('{"apiweb":123}'), /must be a string/);
  assert.throws(() => parseSettingsChanges('{"apiweb":"short"}'), /8-512/);
  assert.deepEqual(parseSettingsChanges('{"keyproxy":"  cs_abc123456  "}'), {keyproxy: 'cs_abc123456'});
  assert.throws(() => parseSettingsChanges('{"keyproxy":"short"}'), /8-512/);
  assert.throws(() => parseSettingsChanges('{"keyproxy":"12345678\\u0007"}'), /printable/);
  const folder = 'C:\\Users\\Admin\\Downloads\\Video\\axcel\\not_done';
  assert.deepEqual(parseSettingsChanges(JSON.stringify({folder_video: '  ' + folder + '  '})), {folder_video: folder});
  assert.deepEqual(parseSettingsChanges('{"folder_video":""}'), {folder_video: ''});
  assert.throws(() => parseSettingsChanges(JSON.stringify({folder_video: 'x'.repeat(1025)})), /1-1024/);
  assert.throws(() => parseSettingsChanges(JSON.stringify({folder_video: 'bad\u0007'})), /printable/);
  const webhook = 'https://script.google.com/macros/s/AKfy_test-id/exec';
  assert.deepEqual(parseSettingsChanges(JSON.stringify({sheet_webhook: '  ' + webhook + '  '})), {sheet_webhook: webhook});
  assert.deepEqual(parseSettingsChanges('{"sheet_webhook":""}'), {sheet_webhook: ''});
  assert.throws(() => parseSettingsChanges('{"sheet_webhook":"https://example.com/macros/s/x/exec"}'), /script\.google\.com/);
  assert.deepEqual(parseSettingsChanges('{"sheet_secret":"  secret-12345  "}'), {sheet_secret: 'secret-12345'});
  assert.throws(() => parseSettingsChanges('{"sheet_secret":"short"}'), /8-512/);
  assert.throws(() => parseSettingsChanges('{"sheet_secret":"12345678\\u0007"}'), /printable/);
  const {parseSettingsChangesWithMeta} = require('../scripts/profile-sync');
  const auto = parseSettingsChangesWithMeta('{"sheet_secret":"  AUTO  "}');
  assert.match(auto.changes.sheet_secret, /^[A-Za-z0-9_-]{16,}$/);
  assert.equal(auto.generated.sheet_secret, auto.changes.sheet_secret);
  assert.notEqual(auto.changes.sheet_secret.toUpperCase(), 'AUTO');
  const manual = parseSettingsChangesWithMeta('{"sheet_secret":"secret-12345"}');
  assert.equal(manual.generated.sheet_secret, undefined);
  assert.equal(manual.changes.sheet_secret, 'secret-12345');
  const {appsScriptTemplateForSecret} = require('../scripts/profile-sync');
  const generatedScript = appsScriptTemplateForSecret('sec-"ret\\value');
  assert.ok(generatedScript.includes('const SECRET = "sec-\\"ret\\\\value";'));
  assert.equal(generatedScript.includes('__SECRET__'), false);
  assert.match(generatedScript, /body\.action === 'update_links'/);
  assert.match(generatedScript, /body\.action === 'update'/);
  assert.throws(() => parseSettingsChanges('{"excel":"https://example.com/x"}'), /docs\.google\.com/);
  assert.throws(() => parseSettingsChanges('[]'), /JSON object/);
  const skill = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  assert.match(skill, /\/setting/);
  const slash = fs.readFileSync(path.join(__dirname, '..', 'slash', 'setting.md'), 'utf8');
  assert.match(slash, /settings CONVERSATION/);
  assert.match(slash, /never print/i);
});
