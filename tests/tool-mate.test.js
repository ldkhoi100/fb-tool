'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildToolMateTasks,
  groupCurrentFirst,
  buildLinkOnlyCandidate,
  isCheckpointPage,
  parseCurrentContext,
  resultSummary,
  commentToolMate,
} = require('../scripts/tool-mate');

function viaRow(overrides = {}) {
  return {STT: '1', Status: 'Đang làm', 'Id Story': '212', 'Id page': '100', 'Name page': 'Page A', 'Link page': 'https://www.facebook.com/profile.php?id=61597529045942', Via: 'Via A', Note: '', ...overrides};
}

function storyRow(overrides = {}) {
  return {STT: '212', 'Story mẫu': '', Title: 'Title', 'Full story': '', 'Title Facebook': '', 'Prompt Video 30s': '', 'Prompt image': '', Noted: '', 'Video 20s': '', 'Video 21s': '', 'Link Mới': 'https://storyify.thenineagency.com/stories/part-2-demo', 'FULL TITLE': 'Line one\n\nNEXT PART 2: 👇\nhttps://l.facebook.com/l.php?u=https://storyify.thenineagency.com/stories/part-2-demo\n\nClosing line.', 'Column 13': '', ...overrides};
}

function statePage(name, id, reels) {
  const reelOrder = reels.map(reel => reel.id);
  return {order: 1, name, url: 'https://www.facebook.com/profile.php?id=' + id, checkedAt: '2026-01-01T00:00:00Z', followers: {raw: 0, text: '0', deltaText: '', observedAt: '2026-01-01T00:00:00Z'}, reelCountText: reels.length + '/5', reelOrder, reels: Object.fromEntries(reels.map((reel, index) => [reel.id, {order: index + 1, id: reel.id, url: 'https://www.facebook.com/reel/' + reel.id + '/', views: {raw: reel.views ?? 100, text: String(reel.views ?? 100), deltaText: '', observedAt: '2026-01-01T00:00:00Z'}, linked: reel.linked || '☣️', velocity: {rawPerHour: null, text: '?'}, status: {kind: 'flat', text: '— Chững'}}])), departedReels: []};
}

test('tool-mate plan maps Via/Story rows to eligible warning reels and reports bad mappings', () => {
  const state = {current: {pageOrder: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'], pages: {
    p1: statePage('Michael Joan', 'p1', [{id: '101'}, {id: '102'}, {id: '103', linked: '✅'}]),
    p2: statePage('Conflict Page', 'p2', [{id: '201'}]),
    p3: statePage('Missing Story Page', 'p3', [{id: '301'}]),
    p4: statePage('Empty Link Page', 'p4', [{id: '401'}]),
    p5: statePage('No Via Page', 'p5', [{id: '501'}]),
    p6: statePage('Empty Title Page', 'p6', [{id: '601'}]),
  }}};
  const viaRows = [
    viaRow({'Name page': '  michael joan  ', 'Id Story': ' 212 ', Via: ' Nicole Mendez ', STT: '53'}),
    viaRow({'Name page': 'Conflict Page', STT: '1'}),
    viaRow({'Name page': ' conflict page ', STT: '2'}),
    viaRow({'Name page': 'Missing Story Page', 'Id Story': '999', STT: '3'}),
    viaRow({'Name page': 'Empty Link Page', 'Id Story': '214', STT: '4'}),
    viaRow({'Name page': 'Empty Title Page', 'Id Story': '216', STT: '5'}),
  ];
  const storyRows = [
    storyRow(),
    storyRow({STT: '214', 'Link Mới': '   '}),
    storyRow({STT: '216', 'FULL TITLE': '   '}),
  ];
  const built = buildToolMateTasks(state, viaRows, storyRows);
  assert.equal(built.tasks.length, 2);
  assert.deepEqual(built.tasks.map(task => [task.via, task.pageName, task.reelId, task.idStory]), [
    ['Nicole Mendez', 'Michael Joan', '101', '212'],
    ['Nicole Mendez', 'Michael Joan', '102', '212'],
  ]);
  assert.equal(built.tasks[0].fullTitle, built.tasks[1].fullTitle);
  assert.equal(built.tasks[0].fullTitle.startsWith('Line one'), true);
  assert.equal(built.tasks[0].fullTitle.endsWith('Closing line.'), true);
  assert.equal(built.tasks[0].fullTitleLength, built.tasks[0].fullTitle.length);
  assert.equal(built.tasks[0].reelUrl, 'https://www.facebook.com/reel/101/');
  assert.ok(built.errors.some(error => error.code === 'via_page_multiple_matches' && error.reelId === '201'));
  assert.ok(built.errors.some(error => error.code === 'story_not_found' && error.reelId === '301'));
  assert.ok(built.errors.some(error => error.code === 'full_title_empty' && error.reelId === '601'));
  assert.ok(built.skipped.some(item => item.code === 'link_moi_empty' && item.reelIds.includes('401')));
  assert.ok(built.skipped.some(item => item.code === 'via_page_missing' && item.reelIds.includes('501')));
  assert.equal(built.tasks.some(task => task.reelId === '103'), false);
  assert.equal(built.tasks.some(task => task.reelId === '201' || task.reelId === '301' || task.reelId === '401' || task.reelId === '501' || task.reelId === '601'), false);
});

test('tool-mate plan rejects missing required sheet columns', () => {
  const state = {current: {pageOrder: ['p1'], pages: {p1: statePage('Michael Joan', 'p1', [{id: '101'}])}}};
  const row = viaRow();
  delete row.Via;
  assert.throws(() => buildToolMateTasks(state, [row], [storyRow()]), /Via sheet is missing columns: Via/);
  assert.throws(() => buildToolMateTasks(state, [viaRow()], [{STT: '212', 'Link Mới': 'x'}]), /Story sheet is missing columns: FULL TITLE/);
});

test('tool-mate current-page-first order keeps the current Page/Reel first without mutating input', () => {
  const makeTask = (via, pageId, pageName, reelId) => ({via, pageId, pageName, pageUrl: 'https://www.facebook.com/profile.php?id=' + pageId, reelId, reelUrl: 'https://www.facebook.com/reel/' + reelId + '/', fullTitle: 'x'});
  const tasks = [
    makeTask('Via A', 'p1', 'Page 1', '11'),
    makeTask('Via A', 'p1', 'Page 1', '12'),
    makeTask('Via A', 'p2', 'Page 2', '21'),
    makeTask('Via B', 'p3', 'Page 3', '31'),
  ];
  const plain = groupCurrentFirst(tasks, {});
  assert.deepEqual(plain.pages.map(page => page.pageId), ['p1', 'p2', 'p3']);
  assert.deepEqual(plain.pages[0].reels.map(task => task.reelId), ['11', '12']);
  const byReel = groupCurrentFirst(tasks, {reelId: '21'});
  assert.equal(byReel.priorityReelId, '21');
  assert.equal(byReel.priorityPageId, 'p2');
  assert.deepEqual(byReel.pages.map(page => page.pageId), ['p2', 'p1', 'p3']);
  assert.deepEqual(byReel.pages[0].reels.map(task => task.reelId), ['21']);
  const byPage = groupCurrentFirst(tasks, {pageId: 'p3'});
  assert.equal(byPage.priorityReelId, null);
  assert.equal(byPage.priorityPageId, 'p3');
  assert.deepEqual(byPage.pages.map(page => page.pageId), ['p3', 'p1', 'p2']);
  assert.deepEqual(tasks.map(task => task.reelId), ['11', '12', '21', '31']);
  assert.deepEqual(plain.pages[0].reels.map(task => task.reelId), ['11', '12']);
});

test('tool-mate link-only candidate updates successful markers only and preserves measured data', () => {
  const prepared = {
    schema: 'facebook_reel_stats',
    current: {
      checkedAt: '2026-01-01T00:00:00Z',
      pageOrder: ['p1'],
      pages: {p1: {name: 'Page A', reelOrder: ['101', '102'], reels: {
        '101': {id: '101', linked: '☣️', views: {raw: 5, text: '5'}},
        '102': {id: '102', linked: '☣️', views: {raw: 7, text: '7'}},
      }}},
    },
    baselines: {full: {kind: 'full'}},
    history: {full: [{checkedAt: '2025-12-31T00:00:00Z', totalViews: 10}]},
    integrity: {runId: '2026-01-01T00:00:00Z-abc', payloadHash: 'a'.repeat(64)},
    runErrors: [{command: '/stats-fanpage'}],
  };
  const {candidate, updated} = buildLinkOnlyCandidate(prepared, [
    {ok: true, pageId: 'p1', reelId: '101'},
    {ok: false, pageId: 'p1', reelId: '102'},
  ]);
  assert.equal(updated, 1);
  assert.equal(candidate.current.pages.p1.reels['101'].linked, '✅');
  assert.equal(candidate.current.pages.p1.reels['102'].linked, '☣️');
  assert.deepEqual(candidate.current.pages.p1.reels['101'].views, {raw: 5, text: '5'});
  assert.deepEqual(candidate.history, prepared.history);
  assert.deepEqual(candidate.baselines, prepared.baselines);
  assert.equal(candidate.current.checkedAt, prepared.current.checkedAt);
  assert.equal('runErrors' in candidate, false);
  assert.equal(candidate.integrity, null);
  assert.throws(() => buildLinkOnlyCandidate(prepared, [{ok: true, pageId: 'p1', reelId: '999'}]), /unknown Page\/Reel/);
  const tagged = JSON.parse(JSON.stringify(prepared));
  tagged.current.pages.p1.reels['101'].linked = '❌';
  assert.throws(() => buildLinkOnlyCandidate(tagged, [{ok: true, pageId: 'p1', reelId: '101'}]), /not eligible/);
});

test('tool-mate detects checkpoint pages and parses current tab context', () => {
  assert.equal(isCheckpointPage('https://www.facebook.com/checkpoint/123', ''), true);
  assert.equal(isCheckpointPage('https://www.facebook.com/', 'Xác minh bảo mật để tiếp tục'), true);
  assert.equal(isCheckpointPage('https://www.facebook.com/', 'Please confirm your identity'), true);
  assert.equal(isCheckpointPage('https://www.facebook.com/reel/123', 'Nội dung bình thường'), false);
  assert.deepEqual(parseCurrentContext('https://www.facebook.com/reel/123/?s=profile'), {url: 'https://www.facebook.com/reel/123/?s=profile', reelId: '123', pageId: null});
  assert.deepEqual(parseCurrentContext('https://www.facebook.com/profile.php?id=999&sk=reels_tab'), {url: 'https://www.facebook.com/profile.php?id=999&sk=reels_tab', reelId: null, pageId: '999'});
  assert.deepEqual(parseCurrentContext('not a url'), {url: 'not a url', reelId: null, pageId: null});
});

test('tool-mate result summary lists successes, failures and checkpoint stop', () => {
  const summary = resultSummary({
    taskCount: 2,
    results: [{via: 'Nicole Mendez', pageId: 'p1', pageName: 'Michael Joan', reelId: '101'}],
    errors: [{via: 'Nicole Mendez', pageId: 'p2', pageName: 'Nash Patricia', reelId: '201', code: 'COMMENT_ERROR', error: 'lỗi thử'}],
  });
  assert.match(summary, /Đã bình luận 1\/2 Reel/);
  assert.match(summary, /Michael Joan — Reel 101/);
  assert.match(summary, /Nash Patricia — Reel 201.*lỗi thử/);
  const stopped = resultSummary({taskCount: 2, results: [], errors: [], stopped: {reason: 'checkpoint', pageName: 'Michael Joan'}});
  assert.match(stopped, /Đã dừng: checkpoint/);
});

test('tool-mate comment requires --via when a plan contains multiple Vias', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-toolmate-vias-'));
  try {
    const tasks = [
      {via: 'Nicole Mendez', pageId: 'p1', pageName: 'Page 1', reelId: '101'},
      {via: 'Nguyễn Vy', pageId: 'p2', pageName: 'Page 2', reelId: '201'},
    ];
    fs.writeFileSync(path.join(dir, 'tool-mate-plan.json'), JSON.stringify({schema: 'tool_mate_plan', version: 1, reportRunId: 'r1', runDir: dir, tasks, errors: [], skipped: []}));
    await assert.rejects(() => commentToolMate({runDir: dir, cdpPort: 1}), /multiple Vias/);
    await assert.rejects(() => commentToolMate({runDir: dir, cdpPort: 1, via: 'Missing Via'}), /Via not found/);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('tool-mate comment with zero eligible tasks does not connect to CDP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-toolmate-empty-'));
  try {
    fs.writeFileSync(path.join(dir, 'tool-mate-plan.json'), JSON.stringify({schema: 'tool_mate_plan', version: 1, reportRunId: 'r1', runDir: dir, tasks: [], errors: [], skipped: []}));
    const result = await commentToolMate({runDir: dir, cdpPort: 1});
    assert.equal(result.ok, true);
    assert.equal(result.taskCount, 0);
    assert.deepEqual(result.results, []);
    assert.deepEqual(result.errors, []);
    assert.equal(fs.existsSync(result.resultPath), true);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
