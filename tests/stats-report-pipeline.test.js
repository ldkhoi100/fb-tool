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
    assert.deepEqual(saved.baselines.full.pages['101'], previous.baselines.full.pages['101']);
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
    assert.equal(state.current.rawTotals.totalViews, 1000300);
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

test('check-name publishes a full stats report with verified names and a fresh Views history point', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-with-checked-names-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const seed = prior();
  for (const pageId of seed.current.pageOrder) {
    seed.current.pages[pageId].name = 'Tên trùng cũ';
    seed.statsScope.pages[pageId].name = 'Tên trùng cũ';
  }
  const previous = sealState(seed);
  const statScope = scope();
  const metadata = {runKey: 'names-fixture', command: '/stats-fanpage', mode: 'check-name', sourceRunId: previous.integrity.runId,
    scope: statScope.pageOrder, checkedAt: statScope.checkedAt, pages: statScope.pages};
  const journalPath = path.join(directory, 'names.jsonl');
  const statePath = path.join(directory, 'fb_stats_data.json');
  fs.writeFileSync(statePath, JSON.stringify(previous));
  fs.writeFileSync(path.join(directory, 'profile-source.json'), JSON.stringify({baseRun: previous.integrity.runId}));

  const pipeline = createStatsReportPipeline({previous, scope: statScope, journal: createSnapshotJournal(journalPath, metadata)});
  pipeline.onSnapshot({...snapshot('101', 1001200), pageName: 'Tên chưa xác minh',
    nameCheck: {kind: 'verified', pageId: '101', observedPageId: '101', name: 'Tên Page 101 đúng'}});
  pipeline.onSnapshot({...snapshot('202', 1000900), pageName: 'Tên từ Page khác',
    nameCheck: {kind: 'unverified', pageId: '202'}});
  const inProcess = await pipeline.build();
  assert.equal(inProcess.current.rawTotals.totalViews, 2002100);
  assert.match(pipeline.nameCheckSummary(), /xác minh 1\/2, cập nhật 1/);

  const resumed = createStatsReportPipeline({
    previous, scope: statScope, journal: createSnapshotJournal(journalPath, metadata),
  });
  assert.deepEqual(await resumed.build(), inProcess);
  assert.equal(resumed.nameCheckSummary(), pipeline.nameCheckSummary());

  const script = path.join(__dirname, '../scripts/stats-report-pipeline.js');
  const output = JSON.parse(execFileSync(process.execPath, [script, journalPath, statePath, statePath], {encoding: 'utf8'}));
  const saved = validateState(JSON.parse(fs.readFileSync(output.deliveryPaths.statePath, 'utf8')));
  assert.deepEqual(saved.current.pageOrder, ['101', '202']);
  assert.equal(saved.current.rawTotals.totalViews, 2002100);
  assert.equal(saved.current.rawTotals.reelCount, 2);
  assert.equal(saved.current.pages['101'].followers.raw, 100);
  assert.equal(saved.current.pages['101'].reels['10199'].linked, '✅');
  assert.equal(saved.current.pages['101'].name, 'Tên Page 101 đúng');
  assert.equal(saved.statsScope.pages['101'].name, 'Tên Page 101 đúng');
  assert.equal(saved.current.pages['202'].name, 'Tên trùng cũ');
  assert.equal(saved.current.meta.trendPageName, 'Tên Page 101 đúng');
  assert.equal(saved.history.full[0].totalViews, 2000000);
  assert.equal(output.nameCheckSummary, pipeline.nameCheckSummary());
});
