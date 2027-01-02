'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createStatsReportBuilder, createStatsReportPipeline} = require('../scripts/stats-report-pipeline');
const {createSnapshotJournal, readJournal} = require('../scripts/snapshot-journal');
const {finalizeState} = require('../scripts/finalize-state');
const {sealState, validateState, baselineFromCurrent, toDashboard} = require('../scripts/state-lib');
const {verifyHtmlState} = require('../scripts/render-dashboard');
const {statsScopeFromInput} = require('../scripts/page-grid-rules');
const {extractActiveStatusPages, loadActiveStatusPages} = require('../scripts/stats-active-pages');
const {parseFacebookReelCount} = require('../assets/stats-code-reader');
const at = '2026-11-09T10:00:00.000Z', later = '2026-11-09T11:00:00.000Z';
const empty = () => JSON.parse(fs.readFileSync(path.join(__dirname, '../assets/facebook-stats-data-template.json'), 'utf8'));
const scope = () => statsScopeFromInput(later, ['101', '202'].map(id => ({pageId: id, name: `Page ${id}`, url: `https://www.facebook.com/profile.php?id=${id}`})));
const snapshot = (id, views = 1000) => ({page: {pageId: id}, kind: 'committed', reason: 'short-grid', observedAt: later,
  followers: 100, cards: [{id: `${id}99`, views, observedAt: later}]});
function prior() {
  const oldScope = scope(); oldScope.checkedAt = at;
  const builder = createStatsReportBuilder({previous: empty(), scope: oldScope});
  for (const id of oldScope.pageOrder) { const r = snapshot(id, 1000000); r.cards[0].observedAt = at; r.observedAt = at; builder.accept(r); }
  const state = builder.build();
  state.current.pages['101'].reels['10199'].linked = '✅';
  state.baselines.full = baselineFromCurrent(state.current);
  return sealState(state);
}
test('stats builder preserves exact-ID links, zero velocity, observed timestamps and input order', () => {
  const previous = prior(), original = JSON.stringify(previous);
  const builder = createStatsReportBuilder({previous, scope: scope()});
  builder.accept(snapshot('202', 1000010)); builder.accept(snapshot('101', 1000000));
  const state = validateState(sealState(builder.build()));
  assert.deepEqual(state.current.pageOrder, ['101', '202']);
  assert.equal(state.current.pages['101'].reels['10199'].linked, '✅');
  assert.equal(state.current.pages['101'].reels['10199'].velocity.text, '0');
  assert.equal(state.current.pages['202'].reels['20299'].velocity.rawPerHour, 10);
  assert.equal(state.current.pages['202'].reels['20299'].status.kind, 'light'); // Lifetime Views cannot make a trend.
  assert.equal(state.current.pages['101'].reelCountText, '1/5');
  assert.equal(state.current.checkedAt, later);
  assert.equal(JSON.stringify(previous), original);
});
test('stats builder rejects incomplete inventory, missing time, duplicate commits and false short grids', () => {
  const builder = createStatsReportBuilder({previous: empty(), scope: scope()});
  assert.throws(() => builder.build(), /incomplete/);
  const missing = snapshot('101'); delete missing.cards[0].observedAt;
  assert.throws(() => builder.accept(missing), /Incomplete Reel/);
  const short = snapshot('101'); delete short.reason;
  assert.throws(() => builder.accept(short), /completion reason/);
  builder.accept(snapshot('101'));
  assert.throws(() => builder.accept(snapshot('101')), /already committed/);
});
test('short grids compare observed Views and retain chart history across runs', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-short-grid-'));
  try {
    const previous = prior(), statePath = path.join(directory, 'fb_stats_data.json');
    fs.writeFileSync(statePath, JSON.stringify(previous));
    const builder = createStatsReportBuilder({previous, scope: scope()});
    const partial = snapshot('101', 100);
    partial.reason = 'short-grid-unconfirmed';
    partial.cards = Array.from({length: 4}, (_, index) => ({id: String(10100 + index), views: 100, observedAt: later}));
    builder.accept(partial);
    builder.accept(snapshot('202', 1000100));
    const candidate = builder.build();
    assert.equal(Object.hasOwn(candidate, 'runErrors'), false);
    const delivery = finalizeState({candidate, statePath, command: '/stats-fanpage'});
    const saved = validateState(JSON.parse(fs.readFileSync(delivery.statePath, 'utf8')));
    assert.equal(saved.current.rawTotals.totalViews, 1000500);
    assert.equal(saved.current.rawTotals.pageCount, 2);
    assert.equal(saved.current.pages['101'].reelOrder.length, 4);
    assert.deepEqual(saved.current.pages['101'].departedReels, []);
    const mergedBaseline = saved.baselines.full.pages['101'];
    assert.deepEqual(mergedBaseline.reels['10199'], previous.baselines.full.pages['101'].reels['10199']);
    for (let index = 0; index < 4; index += 1) {
      assert.deepEqual(mergedBaseline.reels[String(10100 + index)], {views: {raw: 100, text: '100', observedAt: later}});
    }
    assert.deepEqual(mergedBaseline.followers, {raw: 100, text: '100', observedAt: later});
    assert.equal(mergedBaseline.checkedAt, later);
    assert.equal(saved.current.meta.totalViewsDeltaText, '-999,5K');
    assert.deepEqual(saved.history.full, [{checkedAt: at, totalViews: 2000000, pageViews: {'101': 1000000, '202': 1000000}}]);
    assert.equal(Object.hasOwn(saved, 'runErrors'), false);
    assert.deepEqual(toDashboard(saved).runErrors, []);
    assert.deepEqual(toDashboard(saved).chart.points.map(point => point.value), [2000000, 1000500]);
    assert.match(delivery.chatSummary, /Đã ghi số liệu 2 Page/);
    assert.match(delivery.chatSummary, /Giảm 999,5K Views/);
    assert.doesNotMatch(delivery.chatSummary, /bỏ qua|Lỗi truy cập/);
    assert.match(saved.current.meta.completionText, /chưa xác nhận đủ Reel/);

    const nextAt = '2026-11-09T12:00:00.000Z';
    const next = createStatsReportBuilder({previous: saved, scope: {...scope(), checkedAt: nextAt}});
    for (const [id, views] of [['101', 500], ['202', 1000200]]) {
      const result = snapshot(id, views);
      result.cards[0].observedAt = nextAt;
      result.reason = 'short-grid-unconfirmed';
      next.accept(result);
    }
    const nextOutput = finalizeState({candidate: next.build(), statePath, command: '/stats-fanpage'});
    const nextState = validateState(JSON.parse(fs.readFileSync(nextOutput.statePath, 'utf8')));
    assert.equal(nextState.current.meta.totalViewsDeltaText, '+200');
    assert.match(nextOutput.chatSummary, /Tăng 200 Views/);
    assert.equal(nextState.current.pages['101'].reels['10199'].views.deltaText, '-999,5K');
    assert.equal(nextState.current.pages['101'].reels['10199'].status.kind, 'down');
    assert.equal(nextState.baselines.full.pages['101'].reels['10199'].views.raw, 500);
    assert.deepEqual(toDashboard(nextState).chart.points.map(point => point.value), [2000000, 1000500, 1000700]);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});
test('stats pipeline saves first, drains local calculations, and replays checkpoints without new browser reads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-pipeline-'));
  try {
    const input = scope(), previous = prior();
    const metadata = {runKey: 'fixture', command: '/stats-fanpage', sourceRunId: previous.integrity.runId, scope: input.pageOrder, checkedAt: input.checkedAt, pages: input.pages};
    const journalPath = path.join(dir, 'journal.jsonl');
    const journal = createSnapshotJournal(journalPath, metadata);
    const pipeline = createStatsReportPipeline({previous, scope: input, journal});
    pipeline.onSnapshot({...snapshot('101', 1000200), reason: 'short-grid-unconfirmed'});
    pipeline.onSnapshot({page: {pageId: '202'}, kind: 'skipped', reason: 'unavailable', message: 'Bạn hiện không xem được nội dung này', observedAt: later});
    const candidate = await pipeline.build();
    assert.deepEqual(candidate.runErrors.map(error => error.pageId), ['202']);
    assert.equal(candidate.current.rawTotals.totalViews, 1000200);
    const delivery = finalizeState({candidate, statePath: path.join(dir, 'fb_stats_data.json'), command: '/stats-fanpage'});
    const saved = validateState(JSON.parse(fs.readFileSync(delivery.statePath, 'utf8')));
    assert.deepEqual(toDashboard(saved).runErrors.map(error => error.pageId), ['202']);
    assert.deepEqual(toDashboard(saved).chart.points.map(point => point.value), [1000200]);
    assert.match(delivery.chatSummary, /bỏ qua 1 Page/);
    const restored = createStatsReportPipeline({previous, scope: input, journal: createSnapshotJournal(journalPath, metadata)});
    assert.deepEqual(await restored.build(), candidate);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
test('fixed CLI reads a legacy source, delivers JSON by default, and adds HTML on request', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-finalize-'));
  try {
    const previous = prior(), input = scope();
    input.pages['101'].name = '';
    input.pages['202'].name = '';
    const previousPath = path.join(dir, 'fb_stats_data_1000000000000.txt');
    fs.writeFileSync(previousPath, JSON.stringify(previous));
    const journalPath = path.join(dir, 'journal.jsonl');
    const journal = createSnapshotJournal(journalPath, {runKey: 'fixture', command: '/stats-fanpage', sourceRunId: previous.integrity.runId, scope: input.pageOrder, checkedAt: later, pages: input.pages});
    journal.append([{...snapshot('101', 1000300), pageName: 'Tên mới từ Facebook'}, {page: {pageId: '202'}, kind: 'skipped', reason: 'unavailable', message: 'Bạn hiện không xem được nội dung này', observedAt: later}]);
    const command = [path.join(__dirname, '../scripts/stats-report-pipeline.js'), journalPath, previousPath, path.join(dir, 'fb_stats_data.json')];
    const run = (...optional) => JSON.parse(execFileSync(process.execPath, [...command, ...optional], {encoding: 'utf8'}));
    const result = run();
    assert.equal(path.basename(result.statePath), `fb_stats_data_${result.timestamp}.json`);
    assert.deepEqual(result.deliveryPaths, {statePath: result.statePath});
    assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.html')), false);
    assert.equal(fs.readFileSync(previousPath, 'utf8'), JSON.stringify(previous));
    const state = validateState(JSON.parse(fs.readFileSync(result.statePath, 'utf8')));
    assert.equal(state.runErrors.length, 1);
    assert.equal(state.runErrors[0].pageName, previous.current.pages['202'].name);
    assert.equal(state.current.pages['101'].name, 'Tên mới từ Facebook');
    assert.deepEqual(state.statsScope.pages['101'], {...input.pages['101'], name: 'Tên mới từ Facebook'});
    assert.equal(state.current.rawTotals.totalViews, 2000300);
    assert.deepEqual(state.baselines.full.pages['202'], previous.baselines.full.pages['202']);
    assert.deepEqual(run(), result);
    const htmlBase = path.join(dir, 'fb_stats_html.html');
    const optional = run(htmlBase);
    assert.equal(optional.statePath, result.statePath);
    assert.equal(optional.runId, result.runId);
    assert.equal(path.basename(optional.htmlPath), `fb_stats_html_${result.timestamp}.html`);
    assert.equal(verifyHtmlState(state, fs.readFileSync(optional.htmlPath, 'utf8')), true);
    assert.deepEqual(run(htmlBase), optional);
    assert.deepEqual(run(), result);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
test('fixed CLI retries after output failure and rejects an unrelated output/source folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-recovery-'));
  try {
    const previous = prior(), input = scope();
    const previousPath = path.join(dir, 'fb_stats_data_1000000000000.json');
    fs.writeFileSync(previousPath, JSON.stringify(previous));
    const journalPath = path.join(dir, 'journal.jsonl');
    const journal = createSnapshotJournal(journalPath, {runKey: 'fixture', command: '/stats-fanpage', sourceRunId: previous.integrity.runId, scope: input.pageOrder, checkedAt: later, pages: input.pages});
    journal.append([snapshot('101'), snapshot('202')]);
    const blocker = path.join(dir, 'blocked'); fs.writeFileSync(blocker, 'fixture');
    const args = [path.join(__dirname, '../scripts/stats-report-pipeline.js'), journalPath, previousPath, path.join(dir, 'fb_stats_data.json'), path.join(blocker, 'fb_stats_html.html')];
    assert.throws(() => execFileSync(process.execPath, args, {stdio: 'pipe'}));
    assert.equal(fs.existsSync(`${journalPath}.candidate.json`), true);
    args[4] = path.join(dir, 'fb_stats_html.html');
    const result = JSON.parse(execFileSync(process.execPath, args, {encoding: 'utf8'}));
    assert.equal(result.deliveryPaths.statePath, result.statePath);
    const unrelatedJournal = path.join(dir, 'other.jsonl');
    createSnapshotJournal(unrelatedJournal, {runKey: 'other', command: '/stats-fanpage', sourceRunId: previous.integrity.runId, scope: input.pageOrder, checkedAt: later, pages: input.pages}).append([snapshot('101'), snapshot('202')]);
    args[1] = unrelatedJournal; args[3] = path.join(dir, 'unrelated', 'fb_stats_data.json');
    assert.throws(() => execFileSync(process.execPath, args, {stdio: 'pipe'}), /outside the conversation/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('40-Page batch writes once plus remainder and matches per-Page comparisons exactly', async () => {
  const ids = Array.from({length: 43}, (_, i) => String(1000 + i));
  const input = statsScopeFromInput(later, ids.map(pageId => ({pageId, name: pageId, url: `https://www.facebook.com/profile.php?id=${pageId}`})));
  const oldInput = {...input, checkedAt: at};
  const oldBuilder = createStatsReportBuilder({previous: empty(), scope: oldInput});
  for (const id of ids) {
    const result = snapshot(id, 1000); result.observedAt = at; result.cards[0].observedAt = at;
    oldBuilder.accept(result);
  }
  const previous = sealState(oldBuilder.build());
  previous.current.pages[ids[0]].reels[`${ids[0]}99`].linked = '✅';
  const source = sealState(previous), sourceText = JSON.stringify(source);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-batch-'));
  try {
    const file = path.join(dir, 'journal.jsonl');
    const journal = createSnapshotJournal(file, {runKey: 'batch', command: '/stats-fanpage', sourceRunId: source.integrity.runId, scope: ids});
    const writes = [], append = journal.append.bind(journal);
    journal.append = results => { writes.push(results.length); append(results); };
    const pipeline = createStatsReportPipeline({previous: source, scope: input, journal});
    const reference = createStatsReportBuilder({previous: source, scope: input});
    const results = ids.map((id, index) => {
      const result = snapshot(id, index === 0 ? 1000 : 1100);
      const time = new Date(Date.parse(later) + index * 1000).toISOString();
      result.observedAt = result.cards[0].observedAt = time;
      return result;
    });
    for (const result of results) reference.accept(result);
    for (let i = 0; i < results.length; i++) {
      pipeline.onSnapshot(results[i]);
      results[i].cards[0].views = 999999; // Snapshot buffer must be immutable.
      if (i === 38) assert.equal(readJournal(file).checkpoint.results.length, 0);
      if (i === 39) assert.equal(readJournal(file).checkpoint.results.length, 40);
    }
    assert.deepEqual(writes, [40]);
    assert.equal(pipeline.unsavedPages, 3);
    const saved = await pipeline.build();
    assert.deepEqual(writes, [40, 3]);
    assert.deepEqual(saved, reference.build());
    assert.equal(saved.current.pages[ids[0]].reels[`${ids[0]}99`].linked, '✅');
    assert.equal(saved.current.pages[ids[0]].reels[`${ids[0]}99`].velocity.rawPerHour, 0);
    const reel = saved.current.pages[ids[42]].reels[`${ids[42]}99`];
    assert.equal(reel.views.observedAt, '2026-11-09T11:00:42.000Z');
    assert.equal(reel.velocity.rawPerHour, 100 / (3642 / 3600));
    assert.equal(JSON.stringify(source), sourceText);
    assert.deepEqual(await createStatsReportPipeline({previous: source, scope: input, journal: createSnapshotJournal(file, journal.checkpoint ? readJournal(file).metadata : {})}).build(), saved);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('143 Pages produce exactly four batch appends and one complete candidate', async () => {
  const ids = Array.from({length: 143}, (_, i) => String(2000 + i));
  const input = statsScopeFromInput(later, ids.map(pageId => ({pageId, name: pageId, url: `https://www.facebook.com/profile.php?id=${pageId}`})));
  const writes = [];
  const pipeline = createStatsReportPipeline({previous: empty(), scope: input,
    journal: {checkpoint: {results: []}, append: results => writes.push(results.length)}});
  for (const id of ids) pipeline.onSnapshot(snapshot(id));
  assert.deepEqual(writes, [40, 40, 40]);
  const candidate = await pipeline.build();
  assert.deepEqual(writes, [40, 40, 40, 23]);
  assert.equal(candidate.current.rawTotals.pageCount, 143);
  assert.equal(candidate.current.rawTotals.totalViews, 143000);
});

test('failed batch persistence retains exact snapshots for save retry', async () => {
  let fail = true; const writes = [];
  const journal = {checkpoint: {results: []}, append(results) { if (fail) throw new Error('disk unavailable'); writes.push(JSON.parse(JSON.stringify(results))); }};
  const pipeline = createStatsReportPipeline({previous: prior(), scope: scope(), journal, batchPages: 2});
  pipeline.onSnapshot(snapshot('101', 1000100));
  assert.throws(() => pipeline.onSnapshot(snapshot('202', 1000200)), /disk unavailable/);
  assert.equal(pipeline.unsavedPages, 2);
  assert.throws(() => pipeline.onSnapshot(snapshot('101')), /Unsaved batch/);
  fail = false; pipeline.flush();
  const candidate = await pipeline.build();
  assert.equal(writes.length, 1);
  assert.equal(candidate.current.rawTotals.totalViews, 2000300);
});



test('stats active-status reads Via rows with Status Dang lam, deduplicates Pages, and ignores invalid rows', async () => {
  const csv = [
    'STT,Status,Id Story,Id page,Name page,Link page,Via,Note',
    '53,Đang làm,210,101,Page A,https://www.facebook.com/profile.php?id=101,Via A,',
    '54,Chưa làm,211,202,Page B,https://www.facebook.com/profile.php?id=202,Via A,',
    '55,đang làm,212,101,Page A duplicate,,Via A,',
    '56,DANG LAM,213,,Page C,https://www.facebook.com/profile.php?id=303,Via A,',
    '57, Đang làm ,214,404,Page D,https://www.facebook.com/PageD/,Via A,',
    '58,Đang làm,215,,Missing Id,,Via A,',
  ].join('\n');
  const extracted = extractActiveStatusPages([
    {STT:'53', Status:'Đang làm', 'Id page':'101', 'Name page':'Page A', 'Link page':'https://www.facebook.com/profile.php?id=101'},
  ]);
  assert.deepEqual(extracted.pages, [{pageId:'101', name:'Page A', url:'https://www.facebook.com/profile.php?id=101'}]);
  const loaded = await loadActiveStatusPages('-', {viaCsvText: csv});
  assert.equal(loaded.ok, true);
  assert.equal(loaded.sheet, 'Via');
  assert.equal(loaded.activeRows, 5);
  assert.equal(loaded.duplicateRows, 1);
  assert.deepEqual(loaded.pages, [
    {pageId:'101', name:'Page A', url:'https://www.facebook.com/profile.php?id=101'},
    {pageId:'303', name:'Page C', url:'https://www.facebook.com/profile.php?id=303'},
    {pageId:'404', name:'Page D', url:'https://www.facebook.com/PageD/'},
  ]);
  assert.deepEqual(loaded.skipped.map(item => ({row:item.row, reason:item.reason})), [{row:7, reason:'missing_page_id'}]);
  await assert.rejects(() => loadActiveStatusPages('-', {viaCsvText:'STT,Status\n1,Đang làm\n'}), /missing required columns/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-active-status-'));
  try {
    const csvPath = path.join(dir, 'via.csv');
    fs.writeFileSync(csvPath, csv);
    const output = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '../scripts/stats-active-pages.js'), '-', '--via-csv', csvPath, '--json'], {encoding:'utf8'}));
    assert.equal(output.pageCount, 3);
    assert.deepEqual(output.pages.map(page => page.pageId), ['101', '303', '404']);
    assert.equal(output.skipped.length, 1);
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});

const statsReaderSource = fs.readFileSync(path.join(__dirname, '../assets/stats-code-reader.js'), 'utf8');
function loadRunnerTemplate(values) {
  let code = fs.readFileSync(path.join(__dirname, '../assets/stats-code-runner.js'), 'utf8');
  const replacements = {
    TAB_IDS_JSON: values.TAB_IDS_JSON !== undefined ? values.TAB_IDS_JSON : (values.TAB_ID ? [values.TAB_ID] : undefined),
    PAGES_JSON: values.PAGES_JSON,
    SOURCE_RUN_ID: values.SOURCE_RUN_ID,
    RUN_META_JSON: values.RUN_META_JSON === undefined ? null : values.RUN_META_JSON,
    RULES_JSON: values.RULES_JSON
  };
  for (const [token, value] of Object.entries(replacements)) {
    if (value === undefined) throw new Error('Missing runner template value: ' + token);
    code = code.split('__FB_TOOL_' + token + '__').join(JSON.stringify(value));
  }
  assert.doesNotMatch(code, /__FB_TOOL_[A-Z_]+__/);
  return new (Object.getPrototypeOf(async function () {}).constructor)('tools', 'fetch', code);
}
function codeModeGridBrowser(byPage) {
  const calls = [];
  const downloads = [];
  let listCalls = 0;
  const browser = {
    wait: async params => {
      calls.push({method:'wait', ...params});
      if (Number.isFinite(params.delayMs) && params.delayMs > 0) await new Promise(resolve => setTimeout(resolve, Math.min(params.delayMs, 2)));
      return {met:true};
    },
    navigate: async params => { calls.push({method:'navigate', ...params}); return {loading:false}; },
    evaluate: async ({tabID, script}) => {
      if (script.includes('new Blob')) {
        const filenameMatch = script.match(/a\.download = ("(?:\\.|[^"\\])*")/);
        const dataMatch = script.match(/const data = ("(?:\\.|[^"\\])*");/);
        if (!filenameMatch || !dataMatch) throw new Error('Mock download script missing data/filename');
        const filename = JSON.parse(filenameMatch[1]);
        const payload = JSON.parse(JSON.parse(dataMatch[1]));
        downloads.push({filename, payload});
        calls.push({method:'evaluate', tabID, kind:'download'});
        return {value:{ok:true, bytes:JSON.stringify(payload).length, filename}};
      }
      const kind = /readStatsGrid/.test(script) ? 'reader' : 'forced-switch';
      calls.push({method:'evaluate', tabID, kind, bytes:script.length});
      const match = script.match(/"pageId":"(\d+)"/);
      if (!match) {
        if (kind === 'forced-switch') return {value:{forced:false, href:'https://www.facebook.com/'}};
        throw new Error('Mock reader script has no pageId');
      }
      const list = byPage[match[1]];
      const next = Array.isArray(list) ? (list.length > 1 ? list.shift() : list[0]) : list;
      if (typeof next === 'function') return {value: next(match[1])};
      return {value: next};
    },
    files: {
      list: async () => { listCalls += 1; return {files: downloads.map((download, index) => ({id:'file-' + index, name:download.filename, bytes:JSON.stringify(download.payload).length, state:listCalls === 1 ? 'pending' : 'completed'}))}; },
      get: async ({fileID}) => {
        const index = Number(String(fileID).split('-')[1]);
        const download = downloads[index];
        if (!download) throw new Error('Unknown mock download ' + fileID);
        return {files:[{id:fileID, name:download.filename, path:'C:/tmp/' + download.filename}]};
      },
    },
  };
  return {browser, calls, downloads};
}
function gridSnap(pageName, cards, extra = {}) {
  const observedAt = extra.observedAt || '2026-12-19T01:00:00.000Z';
  return {
    pageName,
    followers: 7,
    cards: cards.map((views, index) => ({id: String(Number(extra.baseId || 10000) + index), url: 'https://www.facebook.com/reel/' + (Number(extra.baseId || 10000) + index), views, viewsText: String(views), observedAt, slot:index + 1, domOrder:index})),
    observedAt,
    explicitEmpty: false,
    gridConfirmed: true,
    pendingNextReel: false,
    unavailableMessage: '',
    accessBlockMessage: '',
    checkpointMessage: '',
    identityMismatch: false,
    ...extra,
  };
}
function testPages(count, start = 101) {
  return Array.from({length: count}, (_, index) => {
    const id = String(start + index);
    return {pageId: id, name: 'Page ' + id, url: 'https://www.facebook.com/profile.php?id=' + id};
  });
}
function testGridMap(pages) {
  return Object.fromEntries(pages.map((page, index) => [page.pageId, gridSnap(page.name, [index + 1], {baseId: Number(page.pageId) * 100})]));
}
async function runTemplate(values, browser, fetchResponder = null) {
  const code = loadRunnerTemplate(values);
  const fetchCalls = [];
  const fakeFetch = async (url) => {
    fetchCalls.push(url);
    if (fetchResponder) return fetchResponder(url);
    return {ok:true, status:200, text:async () => statsReaderSource};
  };
  const tools = {browser};
  const out = await code(tools, fakeFetch);
  return {out, fetchCalls};
}

test('stats Code Mode reader parses Vietnamese counts and packaged runner runs complete pages', async () => {
  assert.equal(parseFacebookReelCount('5,1K'), 5100);
  assert.equal(parseFacebookReelCount('1,2T'), 1200000);
  assert.equal(parseFacebookReelCount('0'), 0);
  assert.equal(parseFacebookReelCount('1 triệu'), 1000000);
  assert.equal(parseFacebookReelCount('bad'), null);
  const pages = [
    {pageId:'101', name:'Page A', url:'https://www.facebook.com/SomePage/'},
    {pageId:'202', name:'Page B', url:'https://www.facebook.com/profile.php?id=202'},
  ];
  const mock = codeModeGridBrowser({
    '101': gridSnap('Page A', [28], {baseId:10100}),
    '202': gridSnap('Page B', [1, 2, 3, 4, 5], {followers:null, baseId:10200}),
  });
  const rules = {reelsPerPage:5, reelCardScanLimit:12, statsActionPauseMs:600, statsZeroGridWaitMs:2000, gridOperationTimeoutMs:10000};
  const {out, fetchCalls} = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:pages, SOURCE_RUN_ID:'previous-run', RULES_JSON:rules}, mock.browser);
  assert.equal(out.ok, true);
  assert.match(fetchCalls[0], /raw\.githubusercontent\.com.*assets\/stats-code-reader\.js/);
  assert.equal(out.metadata.command, '/stats-fanpage');
  assert.equal(out.metadata.sourceRunId, 'previous-run');
  assert.deepEqual(out.metadata.scope, ['101', '202']);
  assert.deepEqual(out.metadata.pages, {
    '101':{name:'Page A', url:'https://www.facebook.com/SomePage/'},
    '202':{name:'Page B', url:'https://www.facebook.com/profile.php?id=202'},
  });
  assert.equal(mock.downloads.length, 1);
  const payload = mock.downloads[0].payload;
  assert.equal(payload.results.length, 2);
  assert.equal(payload.results[0].reason, 'short-grid-unconfirmed');
  assert.equal(payload.results[0].cards[0].views, 28);
  assert.equal(payload.results[0].cards[0].viewsText, '28');
  assert.equal(Object.hasOwn(payload.results[1], 'reason'), false);
  assert.equal(payload.results[1].cards.length, 5);
  assert.equal(payload.results[1].followers, null);
  assert.deepEqual(mock.calls.filter(call => call.method === 'navigate').map(call => call.url), [
    'https://www.facebook.com/profile.php?id=101&sk=reels_tab',
    'https://www.facebook.com/profile.php?id=202&sk=reels_tab',
  ]);
  assert.equal(mock.calls.filter(call => call.method === 'wait' && call.delayMs === 600).length, 2);
  assert.equal(mock.calls.filter(call => call.method === 'wait' && call.selector === '[role="main"]').length, 2);
  assert.equal(mock.calls.filter(call => call.method === 'evaluate' && call.kind === 'reader').length, 2);
  assert.equal(out.summary.viewsSubtotal, 28 + 15);
  assert.match(out.batch.path, /^C:\/tmp\/fb-tool-stats-batch-\d+\.json$/);
  assert.equal(out.batch.filename, mock.downloads[0].filename);
});

test('stats Code Mode runner handles reader fallback, empty/unavailable, zero-grid reread and access-block stop', async () => {
  const readerSource = fs.readFileSync(path.join(__dirname, '../assets/stats-code-reader.js'), 'utf8');
  const fallbackFetch = async url => url.includes('cdn.jsdelivr.net')
    ? {ok:true, status:200, text:async () => readerSource}
    : {ok:false, status:503, text:async () => 'unavailable'};
  const fallbackMock = codeModeGridBrowser({'101':gridSnap('Fallback Page',[4],{baseId:10100})});
  const rulesOff = {reelsPerPage:5, reelCardScanLimit:12, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000};
  const fallback = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:[{pageId:'101', name:'Fallback Page', url:'https://www.facebook.com/profile.php?id=101'}], SOURCE_RUN_ID:'prev', RULES_JSON:rulesOff}, fallbackMock.browser, fallbackFetch);
  assert.equal(fallback.out.ok, true);
  assert.equal(fallback.fetchCalls.length, 2);
  assert.match(fallback.fetchCalls[1], /cdn\.jsdelivr\.net/);

  const emptyMock = codeModeGridBrowser({'101': gridSnap('Empty Page', [], {explicitEmpty:true})});
  const empty = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:[{pageId:'101', name:'Empty Page', url:'https://www.facebook.com/profile.php?id=101'}], SOURCE_RUN_ID:'prev', RULES_JSON:rulesOff}, emptyMock.browser);
  assert.equal(empty.out.ok, true);
  assert.equal(emptyMock.downloads[0].payload.results[0].reason, 'empty');
  assert.equal(emptyMock.downloads[0].payload.results[0].cards.length, 0);

  const hiddenMock = codeModeGridBrowser({'202': gridSnap('Hidden Page', [], {unavailableMessage:'Bạn hiện không xem được nội dung này'})});
  const hidden = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:[{pageId:'202', name:'Hidden Page', url:'https://www.facebook.com/profile.php?id=202'}], SOURCE_RUN_ID:'prev', RULES_JSON:rulesOff}, hiddenMock.browser);
  assert.equal(hidden.out.ok, true);
  assert.equal(hiddenMock.downloads[0].payload.results[0].kind, 'skipped');
  assert.equal(hiddenMock.downloads[0].payload.results[0].reason, 'unavailable');
  assert.equal(hiddenMock.downloads[0].payload.results[0].message, 'Bạn hiện không xem được nội dung này');

  const zeroMock = codeModeGridBrowser({
    '303': [gridSnap('Slow Page', [], {explicitEmpty:false}), gridSnap('Slow Page', [9, 10], {baseId:30300})],
  });
  const slow = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:[{pageId:'303', name:'Slow Page', url:'https://www.facebook.com/profile.php?id=303'}], SOURCE_RUN_ID:'prev', RULES_JSON:rulesOff}, zeroMock.browser);
  assert.equal(slow.out.ok, true);
  assert.equal(zeroMock.downloads[0].payload.results[0].reason, 'short-grid-unconfirmed');
  assert.equal(zeroMock.downloads[0].payload.results[0].cards.length, 2);
  assert.equal(zeroMock.calls.filter(call => call.kind === 'reader').length, 2);

  const stoppedMock = codeModeGridBrowser({
    '404': gridSnap('Page One', [3], {baseId:40400}),
    '505': gridSnap('Blocked Page', [], {accessBlockMessage:'Bạn tạm thời bị chặn'}),
    '606': gridSnap('Never Visited', [4], {baseId:60600}),
  });
  const stopped = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:[
    {pageId:'404', name:'Page One', url:'https://www.facebook.com/profile.php?id=404'},
    {pageId:'505', name:'Blocked Page', url:'https://www.facebook.com/profile.php?id=505'},
    {pageId:'606', name:'Never Visited', url:'https://www.facebook.com/profile.php?id=606'},
  ], SOURCE_RUN_ID:'prev', RULES_JSON:rulesOff}, stoppedMock.browser);
  assert.equal(stopped.out.ok, false);
  assert.equal(stopped.out.stopped.code, 'ACCESS_BLOCK');
  assert.deepEqual(stoppedMock.downloads[0].payload.results.map(result => result.page.pageId), ['404']);
  assert.equal(stoppedMock.calls.filter(call => call.method === 'navigate').length, 2);
  assert.equal(stopped.out.summary.skipped, 0);
});

test('stats Code Mode runner preserves partial batch and retry pages on temporary-page/error failures', async () => {
  const readerSource = fs.readFileSync(path.join(__dirname, '../assets/stats-code-reader.js'), 'utf8');
  assert.match(readerSource, /temporaryUnavailableMessage/);
  const rulesOff = {reelsPerPage:5, reelCardScanLimit:12, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1};
  const retryRules = {...rulesOff, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:20};
  const tempMock = codeModeGridBrowser({
    '101': gridSnap('Page One', [3], {baseId:10100}),
    '202': gridSnap('Temp Page', [], {temporaryUnavailableMessage:'Trang này hiện không hiển thị'}),
    '303': gridSnap('Page Three', [4], {baseId:30300}),
  });
  const temp = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:[
    {pageId:'101', name:'Page One', url:'https://www.facebook.com/profile.php?id=101'},
    {pageId:'202', name:'Temp Page', url:'https://www.facebook.com/profile.php?id=202'},
    {pageId:'303', name:'Page Three', url:'https://www.facebook.com/profile.php?id=303'},
  ], SOURCE_RUN_ID:'prev', RULES_JSON:retryRules}, tempMock.browser);
  assert.equal(temp.out.ok, false);
  assert.equal(temp.out.stopped.code, 'RETRY_LATER');
  assert.deepEqual(temp.out.retryPages.map(page => page.pageId), ['202']);
  assert.equal(tempMock.downloads.length, 1);
  assert.deepEqual(tempMock.downloads[0].payload.results.map(result => result.page.pageId), ['101', '303']);
  assert.ok(tempMock.calls.filter(call => call.method === 'navigate').length >= 3);
  assert.ok(temp.out.diagnostics.some(item => item.pageId === '202' && item.code === 'PAGE_NOT_AVAILABLE' && item.outcome === 'deferred'));

  const errorMock = codeModeGridBrowser({
    '101': gridSnap('Page One', [3], {baseId:10100}),
    '404': () => { throw new Error('evaluate boom'); },
    '505': gridSnap('Page Three', [4], {baseId:50500}),
  });
  const failed = await runTemplate({TAB_ID:'tab-fb', PAGES_JSON:[
    {pageId:'101', name:'Page One', url:'https://www.facebook.com/profile.php?id=101'},
    {pageId:'404', name:'Broken Page', url:'https://www.facebook.com/profile.php?id=404'},
    {pageId:'505', name:'Page Three', url:'https://www.facebook.com/profile.php?id=505'},
  ], SOURCE_RUN_ID:'prev', RULES_JSON:retryRules}, errorMock.browser);
  assert.equal(failed.out.ok, false);
  assert.equal(failed.out.stopped.code, 'RETRY_LATER');
  assert.deepEqual(failed.out.retryPages.map(page => page.pageId), ['404']);
  assert.ok(failed.out.diagnostics.some(item => item.pageId === '404' && item.code === 'PAGE_ERROR' && /Page 404: evaluate boom/.test(item.message)));
  assert.equal(errorMock.downloads.length, 1);
  assert.deepEqual(errorMock.downloads[0].payload.results.map(result => result.page.pageId), ['101', '505']);
});

test('stats Code Mode runner uses 1 worker for fewer than 10 Pages and keeps input order', async () => {
  const pages = testPages(9);
  const mock = codeModeGridBrowser(testGridMap(pages));
  let active = 0;
  let maxActive = 0;
  const baseEvaluate = mock.browser.evaluate;
  mock.browser.evaluate = async params => {
    if (params.script.includes('function readStatsGrid')) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 3));
      active -= 1;
    }
    return baseEvaluate(params);
  };
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:3, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  const {out} = await runTemplate({TAB_IDS_JSON:['tab-a','tab-b'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, mock.browser);
  assert.equal(out.ok, true);
  assert.equal(out.summary.workerTarget, 1);
  assert.equal(out.summary.workerCount, 1);
  assert.equal(maxActive, 1);
  assert.equal(mock.downloads.length, 1);
  assert.deepEqual(mock.downloads[0].payload.results.map(result => result.page.pageId), pages.map(page => page.pageId));
  assert.deepEqual([...new Set(mock.calls.filter(call => call.method === 'navigate').map(call => call.tabID))], ['tab-a']);
});

test('stats Code Mode runner uses max 2 workers: <10 Pages => 1, >=10 Pages => 2', async () => {
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:4, statsMaxPageWorkers:2, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  for (const entry of [{n:1, target:1}, {n:9, target:1}, {n:10, target:2}, {n:29, target:2}, {n:30, target:2}, {n:31, target:2}]) {
    const pages = testPages(entry.n);
    const mock = codeModeGridBrowser(testGridMap(pages));
    let opened = 0;
    mock.browser.tabs = {open: async () => { opened += 1; return {id:'tab-open-' + opened, url:'about:blank'}; }};
    const {out} = await runTemplate({TAB_IDS_JSON:['tab-a'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, mock.browser);
    assert.equal(out.ok, true, 'pages=' + entry.n);
    assert.equal(out.summary.workerTarget, entry.target, 'target pages=' + entry.n);
    assert.equal(out.summary.workerCount, entry.target, 'count pages=' + entry.n);
    assert.ok(out.summary.workerCount <= 2, 'hard cap 2 for /stats-fanpage at pages=' + entry.n);
    assert.equal(out.summary.tabsOpened, entry.target - 1, 'opened pages=' + entry.n);
    assert.equal(opened, entry.target - 1, 'open calls pages=' + entry.n);
    assert.equal(out.tabIds.length, entry.target, 'pool pages=' + entry.n);
    assert.equal(out.summary.processed, entry.n, 'processed pages=' + entry.n);
  }
});

test('stats Code Mode runner caps workers at 2 even when rules ask for 4 and more tabs are supplied', async () => {
  const pages = testPages(40);
  const mock = codeModeGridBrowser(testGridMap(pages));
  let active = 0;
  let maxActive = 0;
  const baseEvaluate = mock.browser.evaluate;
  mock.browser.evaluate = async params => {
    if (params.script.includes('function readStatsGrid')) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 4));
      active -= 1;
    }
    return baseEvaluate(params);
  };
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:4, statsMaxPageWorkers:2, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  const {out} = await runTemplate({TAB_IDS_JSON:['tab-a','tab-b','tab-c','tab-d','tab-e'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, mock.browser);
  assert.equal(out.ok, true);
  assert.equal(out.summary.workerTarget, 2);
  assert.equal(out.summary.workerCount, 2);
  assert.ok(maxActive <= 2);
  const navigated = new Set(mock.calls.filter(call => call.method === 'navigate').map(call => call.tabID));
  assert.equal(navigated.has('tab-c'), false);
  assert.equal(navigated.has('tab-d'), false);
  assert.equal(navigated.has('tab-e'), false);
  assert.equal(navigated.size, 2);
  assert.deepEqual(mock.downloads[0].payload.results.map(result => result.page.pageId), pages.map(page => page.pageId));
});

test('stats Code Mode runner returns ACCESS_BLOCK unresolved Pages for 2-minute wait and max 1-worker resume', async () => {
  const pages = testPages(10);
  const grids = testGridMap(pages);
  grids['101'] = [
    gridSnap('Page 101', [], {baseId:10100, accessBlockMessage:'Chúng tôi phát hiện hoạt động bất thường'}),
    grids['101'],
  ];
  const mock = codeModeGridBrowser(grids);
  const opened = [];
  mock.browser.tabs = {open: async () => { opened.push(1); return {id:'tab-open-' + opened.length, url:'about:blank'}; }};
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:3, statsMaxPageWorkers:2, statsAccessBlockWaitMs:120000, statsAccessBlockWorkerLimit:1, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  const first = await runTemplate({TAB_IDS_JSON:['tab-a'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, mock.browser);
  assert.equal(first.out.ok, false);
  assert.equal(first.out.stopped.code, 'ACCESS_BLOCK');
  assert.equal(first.out.retryAfterMs, 120000);
  assert.equal(first.out.reducedWorkerLimit, 1);
  assert.equal(first.out.summary.workerCount, 2);
  assert.ok(first.out.retryPages.length >= 8 && first.out.retryPages.length <= 9);
  assert.ok(first.out.retryPages.some(page => page.pageId === '101'));
  assert.equal(first.out.batch && first.out.batch.path ? true : false, true);
  const firstIds = mock.downloads[0].payload.results.map(result => result.page.pageId);
  assert.equal(firstIds.includes('101'), false);
  assert.equal(firstIds.length + first.out.retryPages.length, 10);
  const resumedRules = {...rules, maxPageWorkers:1};
  const second = await runTemplate({TAB_IDS_JSON:first.out.tabIds, PAGES_JSON:first.out.retryPages, RUN_META_JSON:first.out.metadata, SOURCE_RUN_ID:'prev', RULES_JSON:resumedRules}, mock.browser);
  assert.equal(second.out.ok, true);
  assert.equal(second.out.summary.workerTarget, 1);
  assert.equal(second.out.summary.workerCount, 1);
  assert.equal(second.out.summary.processed, first.out.retryPages.length);
  assert.equal(second.out.metadata.runKey, first.out.metadata.runKey);
  const secondIds = mock.downloads[1].payload.results.map(result => result.page.pageId);
  assert.equal(new Set([...firstIds, ...secondIds]).size, 10);
});

test('stats Code Mode runner opens background tabs to fill the tiered worker pool', async () => {
  const pages = testPages(12);
  const mock = codeModeGridBrowser(testGridMap(pages));
  const opened = [];
  mock.browser.tabs = {
    open: async params => {
      opened.push(params);
      return {id:'tab-open-' + opened.length, url:'about:blank'};
    },
  };
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:3, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  const {out} = await runTemplate({TAB_IDS_JSON:['tab-a'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, mock.browser);
  assert.equal(out.ok, true);
  assert.equal(out.summary.workerTarget, 2);
  assert.equal(out.summary.workerCount, 2);
  assert.equal(out.summary.tabsOpened, 1);
  assert.equal(opened.length, 1);
  assert.ok(opened.every(params => params.url === 'about:blank' && params.focus === false));
  assert.deepEqual(out.tabIds, ['tab-a', 'tab-open-1']);
  assert.deepEqual(mock.downloads[0].payload.results.map(result => result.page.pageId), pages.map(page => page.pageId));
  const navigatedTabs = new Set(mock.calls.filter(call => call.method === 'navigate').map(call => call.tabID));
  assert.deepEqual([...navigatedTabs].sort(), ['tab-a', 'tab-open-1']);

  const emptyPages = testPages(10);
  const emptyMock = codeModeGridBrowser(testGridMap(emptyPages));
  const emptyOpened = [];
  emptyMock.browser.tabs = {
    open: async params => {
      emptyOpened.push(params);
      return {id:'tab-new-' + emptyOpened.length, url:'about:blank'};
    },
  };
  const empty = await runTemplate({TAB_IDS_JSON:[], PAGES_JSON:emptyPages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, emptyMock.browser);
  assert.equal(empty.out.ok, true);
  assert.equal(empty.out.summary.workerTarget, 2);
  assert.equal(empty.out.summary.workerCount, 2);
  assert.equal(empty.out.summary.tabsOpened, 2);
  assert.equal(emptyOpened.length, 2);
  assert.deepEqual(empty.out.tabIds, ['tab-new-1', 'tab-new-2']);
});

test('stats Code Mode runner keeps the usable pool when opening extra tabs fails', async () => {
  const pages = testPages(12);
  const mock = codeModeGridBrowser(testGridMap(pages));
  mock.browser.tabs = {open: async () => { throw new Error('browser refused new tab'); }};
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:3, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  const {out} = await runTemplate({TAB_IDS_JSON:['tab-a'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, mock.browser);
  assert.equal(out.ok, true);
  assert.equal(out.summary.workerTarget, 2);
  assert.equal(out.summary.workerCount, 1);
  assert.equal(out.summary.tabsOpened, 0);
  assert.deepEqual(out.tabIds, ['tab-a']);
  assert.deepEqual(mock.downloads[0].payload.results.map(result => result.page.pageId), pages.map(page => page.pageId));
});

test('stats Code Mode runner reads public Pages without forcing login and handles a dismissible login prompt', async () => {
  const readerSource = fs.readFileSync(path.join(__dirname, '../assets/stats-code-reader.js'), 'utf8');
  const runnerSource = fs.readFileSync(path.join(__dirname, '../assets/stats-code-runner.js'), 'utf8');
  assert.match(readerSource, /const LOGIN_HINT_TEXT =/);
  assert.match(readerSource, /const LOGIN_HEADING_NAMES =/);
  assert.match(readerSource, /const loginWallMessage = loginUrl \? 'Facebook yêu cầu đăng nhập' : \(loginDialog \|\| loginInput\) \? 'Facebook hiển thị lời nhắc đăng nhập' : '';/);
  assert.match(readerSource, /loginWallMessage,\s*\n\s*identityMismatch:/);
  assert.match(readerSource, /GENERIC_PAGE_NAMES\.test\(text\) \|\| LOGIN_HEADING_NAMES\.test\(text\)/);
  assert.match(runnerSource, /tools\.browser\.press\(\{tabID, key: 'Escape'\}\)/);
  assert.match(runnerSource, /https:\/\/m\.facebook\.com\/profile\.php\?id='/);
  assert.match(runnerSource, /code: 'LOGIN_WALL'/);

  const pages = testPages(1);
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:3, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  const loginWall = gridSnap('Page 101', [], {baseId:10100, loginWallMessage:'Facebook hiển thị lời nhắc đăng nhập'});
  const publicGrid = gridSnap('Page 101', [9], {baseId:10100});
  const mock = codeModeGridBrowser({'101': [loginWall, publicGrid]});
  const presses = [];
  mock.browser.press = async params => { presses.push(params); return {id:params.tabID}; };
  const {out} = await runTemplate({TAB_IDS_JSON:['tab-a'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, mock.browser);
  assert.equal(out.ok, true);
  assert.equal(presses.length, 1);
  assert.equal(presses[0].key, 'Escape');
  assert.equal(out.summary.processed, 1);
  assert.equal(mock.downloads[0].payload.results[0].kind, 'committed');

  const publicMock = codeModeGridBrowser({'101': gridSnap('Page 101', [7], {baseId:10100, loginWallMessage:'Facebook hiển thị lời nhắc đăng nhập'})});
  let publicPresses = 0;
  publicMock.browser.press = async () => { publicPresses += 1; return {}; };
  const publicOut = await runTemplate({TAB_IDS_JSON:['tab-a'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, publicMock.browser);
  assert.equal(publicOut.out.ok, true);
  assert.equal(publicPresses, 0);
  assert.deepEqual(publicMock.downloads[0].payload.results[0].cards.map(card => card.views), [7]);

  const fallbackMock = codeModeGridBrowser({'101': [loginWall, loginWall, publicGrid]});
  const navigations = [];
  const baseNavigate = fallbackMock.browser.navigate;
  fallbackMock.browser.navigate = async params => {
    navigations.push(params.url);
    return baseNavigate(params);
  };
  fallbackMock.browser.press = async () => ({});
  const fallbackOut = await runTemplate({TAB_IDS_JSON:['tab-a'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, fallbackMock.browser);
  assert.equal(fallbackOut.out.ok, true);
  assert.equal(navigations.length, 2);
  assert.match(navigations[0], /^https:\/\/www\.facebook\.com\/profile\.php\?id=101&sk=reels_tab$/);
  assert.match(navigations[1], /^https:\/\/m\.facebook\.com\/profile\.php\?id=101&sk=reels_tab$/);
  assert.equal(fallbackMock.downloads[0].payload.results[0].kind, 'committed');
});

test('stats Code Mode runner retries temporary Page failures in place and resumes with carried metadata', async () => {
  const rules = {reelsPerPage:5, reelCardScanLimit:12, maxPageWorkers:3, statsActionPauseMs:0, statsZeroGridWaitMs:8, gridOperationTimeoutMs:1000, retryLimit:1, statsRecoveryDelayMs:1, statsRunnerRetryBudgetMs:500};
  const pages = [
    {pageId:'101', name:'Page One', url:'https://www.facebook.com/profile.php?id=101'},
    {pageId:'202', name:'Temp Page', url:'https://www.facebook.com/profile.php?id=202'},
  ];
  const recoveredMock = codeModeGridBrowser({
    '101': gridSnap('Page One', [3], {baseId:10100}),
    '202': [
      gridSnap('Temp Page', [], {temporaryUnavailableMessage:'Trang này hiện không hiển thị'}),
      gridSnap('Temp Page', [7], {baseId:20200}),
    ],
  });
  const recovered = await runTemplate({TAB_IDS_JSON:['tab-fb'], PAGES_JSON:pages, SOURCE_RUN_ID:'prev', RULES_JSON:rules}, recoveredMock.browser);
  assert.equal(recovered.out.ok, true);
  assert.equal(recovered.out.stopped, null);
  assert.equal(recoveredMock.downloads.length, 1);
  assert.deepEqual(recoveredMock.downloads[0].payload.results.map(result => result.page.pageId), ['101', '202']);
  assert.equal(recoveredMock.calls.filter(call => call.method === 'navigate').length, 3);
  assert.ok(recovered.out.diagnostics.some(item => item.pageId === '202' && item.code === 'PAGE_NOT_AVAILABLE' && item.outcome === 'deferred'));
  assert.ok(recovered.out.diagnostics.some(item => item.pageId === '202' && item.outcome === 'committed'));

  const shortRules = {...rules, statsRecoveryDelayMs:5, statsRunnerRetryBudgetMs:20};
  const retryLaterMock = codeModeGridBrowser({
    '101': gridSnap('Page One', [3], {baseId:10100}),
    '303': gridSnap('Never Ready', [], {temporaryUnavailableMessage:'Trang này hiện không hiển thị'}),
  });
  const first = await runTemplate({TAB_IDS_JSON:['tab-fb'], PAGES_JSON:[
    pages[0],
    {pageId:'303', name:'Never Ready', url:'https://www.facebook.com/profile.php?id=303'},
  ], SOURCE_RUN_ID:'prev', RULES_JSON:shortRules}, retryLaterMock.browser);
  assert.equal(first.out.ok, false);
  assert.equal(first.out.stopped.code, 'RETRY_LATER');
  assert.deepEqual(first.out.retryPages.map(page => page.pageId), ['303']);
  assert.equal(retryLaterMock.downloads.length, 1);
  assert.deepEqual(retryLaterMock.downloads[0].payload.results.map(result => result.page.pageId), ['101']);

  const resumeMock = codeModeGridBrowser({'303': gridSnap('Recovered', [9], {baseId:30300})});
  const resumed = await runTemplate({
    TAB_IDS_JSON:['tab-fb'], PAGES_JSON:first.out.retryPages, RUN_META_JSON:first.out.metadata,
    SOURCE_RUN_ID:'prev', RULES_JSON:shortRules
  }, resumeMock.browser);
  assert.equal(resumed.out.ok, true);
  assert.deepEqual(resumed.out.metadata, first.out.metadata);
  assert.equal(resumeMock.downloads.length, 1);
  assert.equal(resumeMock.downloads[0].payload.metadata.runKey, first.out.metadata.runKey);
  assert.deepEqual(resumeMock.downloads[0].payload.results.map(result => result.page.pageId), ['303']);
});
