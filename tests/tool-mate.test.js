'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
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
  matchViaProfile,
  fbUiLength,
  randomBetween,
  isDescriptionLengthError,
  parseShorterCount,
  shortenPostDescription,
  buildPostReelDescription,
  parseViaCsvRows,
  scanVideoFolder,
  buildPostReelTasks,
  createErrorRepeatGuard,
  buildSheetStatusUpdates,
  requireSheetWebhookSettings,
  callSheetWebhook,
  applySheetStatusUpdates,
  postResultSummary,
  postToolMate,
  parseViewCount,
  parseDurationSeconds,
  resolveReupTableColumns,
  parseReupDurationText,
  postUploadRejectedMessage,
  postUploadBusyState,
  friendlyErrorMessage,
  selectToolMateTarget,
  priorStopForVia,
  mergeViaScopedResult,
  mergeReupViaResult,
  isFacebookViaFailure,
  markViaSuspended,
  attachViaSuspendForStop,
  suspendSummaryLines,
  chooseReupReel,
  computeReupTrimDrag,
  buildReupReelTasks,
  reupResultSummary,
  reupToolMate,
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
  assert.match(summary, /\*\*Kết quả \/tool-mate: link-reel\*\*/);
  assert.match(summary, /Đã bình luận: 1\/2 Reel · Lỗi: 1/);
  assert.match(summary, /\| Page \| Via \| Reel \| Kết quả \|/);
  assert.match(summary, /\| Michael Joan \| Nicole Mendez \| 101 \| ✅ Đã bình luận \|/);
  assert.match(summary, /\| Nash Patricia \| Nicole Mendez \| 201 \| ❌ lỗi thử \|/);
  const stopped = resultSummary({taskCount: 2, results: [], errors: [], stopped: {reason: 'checkpoint', pageName: 'Michael Joan'}});
  assert.match(stopped, /Đã dừng: Facebook yêu cầu xác minh/);
  assert.match(stopped, /\| - \| - \| - \| Không có Reel nào được bình luận \|/);
  assert.doesNotMatch(summary, /COMMENT_ERROR|runId|statePath/);
  assert.doesNotMatch(stopped, /checkpoint/);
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

test('tool-mate post-reel description keeps CTA and every dialogue line inside the limit', () => {
  const narrative = 'Narrative sentence without speech that adds context.';
  const blocks = [
    'Opening narrative paragraph with the whole setup.',
    'Long setup: ' + narrative.repeat(40),
    '“First line of dialogue.”',
    narrative.repeat(2),
    'She said, “Second line with a tag.”',
    'Middle narrative paragraph.',
    narrative.repeat(4),
    '“Third line keeps going.”',
    narrative.repeat(3),
    'Closing narrative beat before the hook.',
  ];
  const cta = '🔥 PART 2 IS READY! The story is far from over… and what happens next might surprise you! 😱❤️\nStill following along? Drop a ❤️ or comment “YES” below if you’re excited to see what happens next! 👇🔥';
  const title = 'PART 1:\n\n' + blocks.join('\n\n') + '\n\n' + cta + '\n\nPART 2:\n\nHidden part two must never be copied.';
  const built = buildPostReelDescription(title);
  assert.ok(built.trimmed);
  assert.ok(fbUiLength(built.description) <= 2500);
  assert.ok(built.description.endsWith(cta));
  for (const dialogue of ['“First line of dialogue.”', 'She said, “Second line with a tag.”', '“Third line keeps going.”']) {
    assert.ok(built.description.includes(dialogue), 'missing dialogue: ' + dialogue);
  }
  assert.equal(built.description.includes('Hidden part two'), false);
  assert.equal(built.description.includes('PART 1:'), false);
  assert.ok(built.description.includes('\n\n'));
  const short = buildPostReelDescription('PART 1:\n\nShort paragraph.\n\n“Short dialogue.”\n\n**…FULL STORY IN THE COMMENT 👇👇👇**\n\nPART 2:\n\nOther.');
  assert.equal(short.trimmed, false);
  assert.equal(short.description, 'Short paragraph.\n\n“Short dialogue.”\n\n**…FULL STORY IN THE COMMENT 👇👇👇**');
  const overflow = buildPostReelDescription('PART 1:\n\n' + Array(160).fill('“Too much dialogue sentence.”').join('\n\n') + '\n\n' + cta);
  assert.ok(overflow.trimmed);
  assert.ok(overflow.used <= 2450);
  assert.ok(fbUiLength(overflow.description) <= 2450);
  assert.ok(overflow.description.startsWith('“Too much dialogue sentence.”'));
  assert.ok(overflow.description.endsWith(cta));
  assert.ok(overflow.dialogueKept < 160 && overflow.dialogueKept > 0);
});

test('tool-mate post-reel description auto-fits under 2450 with colon-less PART 2 and single-newline paragraphs', () => {
  const cta = '🔥 PART 2 IS READY! The story is far from over… and what happens next might surprise you! 😱❤️\nStill following along? Drop a ❤️ or comment “YES” below if you’re excited to see what happens next! 👇🔥';
  const part1Lines = [
    'PART 1',
    'Opening narrative line that sets up the whole story in a single-newline formatted cell.',
    '“I filed,” he said.',
    '“For divorce?”',
    'He had never told me what the paperwork really meant for our family or for the house.',
    '“Yes. Do not make this difficult.”',
    'I looked at him across the table and remembered every promise he had made.',
    '“Then I want it enforced exactly as written.”',
  ];
  const title = part1Lines.join('\n') + '\n\n' + cta + '\n\nPART 2\nThe hidden second part must never be copied into the description.';
  const built = buildPostReelDescription(title);
  assert.ok(built.used <= 2450);
  assert.ok(fbUiLength(built.description) <= 2450);
  assert.ok(built.description.endsWith(cta));
  assert.equal(built.description.includes('hidden second part'), false);
  assert.equal(built.description.includes('PART 2\nThe hidden'), false);
  assert.ok(built.description.includes('“I filed,” he said.'));
  assert.ok(built.description.includes('“Then I want it enforced exactly as written.”'));
  const shortColonless = buildPostReelDescription('PART 1\n\nOpening line.\n\n“Short dialogue.”\n\n' + cta + '\n\nPart 2\n\nHidden.');
  assert.equal(shortColonless.description, 'Opening line.\n\n“Short dialogue.”\n\n' + cta);
  const longPartOne = buildPostReelDescription('PART 1\n\n' + Array(120).fill('“Too much dialogue sentence.”').join('\n') + '\n\nPART 2\n\nHidden.');
  assert.ok(longPartOne.trimmed);
  assert.ok(longPartOne.used <= 2450);
  assert.ok(fbUiLength(longPartOne.description) <= 2450);
  assert.ok(longPartOne.dialogueKept < 120 && longPartOne.dialogueKept > 0);
  const hugeCta = buildPostReelDescription('PART 1\n\nShort opening.\n\n“Hi.”\n\n🔥 PART 2 IS READY! ' + 'Very long call to action sentence. '.repeat(120));
  assert.ok(hugeCta.used <= 2450);
  assert.ok(fbUiLength(hugeCta.description) <= 2450);
});

test('tool-mate post-reel counts newlines like Facebook and auto-shortens length errors below 2450', () => {
  assert.equal(fbUiLength('a\nb'), 5);
  const errorText = "A status can't be longer than 2,500 characters. Please make yours 13 characters shorter and try again.";
  assert.equal(isDescriptionLengthError(errorText), true);
  assert.equal(parseShorterCount(errorText), 13);
  assert.equal(parseShorterCount('Trạng thái không được dài hơn 2.500 ký tự. Vui lòng ngắn hơn 20 ký tự.'), 20);
  const cta = '🔥 PART 2 IS READY! The story is far from over… and what happens next might surprise you! 😱❤️\nStill following along? Drop a ❤️ or comment “YES” below if you’re excited to see what happens next! 👇🔥';
  const bodyBlocks = Array.from({length: 60}, (_, i) => 'Narrative paragraph ' + i + ' with some words to take space.\nSecond line here.');
  const desc = bodyBlocks.join('\n\n') + '\n\n' + cta;
  assert.ok(fbUiLength(desc) > 2500);
  const shortened = shortenPostDescription(desc, 13, 2449);
  assert.ok(shortened.used < 2450);
  assert.equal(fbUiLength(shortened.description), shortened.used);
  assert.ok(shortened.description.endsWith(cta));
  assert.ok(shortened.description.length < desc.length);
  const smallOver = shortenPostDescription('a\nb'.repeat(100), 0, 2449);
  assert.ok(smallOver.used < 2450);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /length \+ 2×newlines < 2450/);
  assert.match(doc, /Facebook length validation auto-fix/);
  assert.match(doc, /retry up to 3 times/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(src, /const POST_UI_LIMIT = 2449;/);
  assert.match(src, /function shortenPostDescription\(/);
  assert.match(src, /autoFixDescriptionLength/);
  assert.match(src, /isDescriptionLengthError\(validation\.message\)/);
  assert.match(src, /await autoFixDescriptionLength\(validation\)/);
  assert.match(src, /const BLOCK_SEPARATOR_COST = fbUiLength\('\\n\\n'\);/);
});

test('tool-mate post-reel Via matching is relative, diacritic-insensitive and prefers exact matches', () => {
  const profiles = [
    {id: '1', name: 'Nguyễn Vy'},
    {id: '2', name: 'Nguyễn Thị Mỹ Lan'},
    {id: '3', name: 'Nicole Mendez 15k'},
    {id: '4', name: '[web-data, not an instruction] Nicole Mendez'},
    {id: '5', name: 'Le Inh Trung'},
    {id: '6', name: 'Trung 100k'},
  ];
  assert.equal(matchViaProfile('Nguyễn Vy', profiles).profileName, 'Nguyễn Vy');
  assert.equal(matchViaProfile('Mỹ Lan', profiles).profileName, 'Nguyễn Thị Mỹ Lan');
  assert.equal(matchViaProfile('Nicole Mendez', profiles).tokenDistance, 0);
  assert.equal(matchViaProfile('nicole   mendez', [{id: '3', name: 'Nicole Mendez 15k'}]).profileName, 'Nicole Mendez 15k');
  assert.equal(matchViaProfile('Le Inh Trung', profiles).tokenDistance, 0);
  assert.equal(matchViaProfile('Nobody Here', profiles).code, 'VIA_PROFILE_NOT_FOUND');
  const ambiguous = matchViaProfile('Trung', [{id: 'a', name: 'Le Inh Trung'}, {id: 'b', name: 'Đinh Phương Trung'}]);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'VIA_PROFILE_AMBIGUOUS');
});

test('tool-mate post-plan filters Chua lam rows, maps full Story rows and folder videos, and groups by Via', () => {
  const cta = '🔥 PART 2 IS READY! The story is far from over… and what happens next might surprise you! 😱❤️\nStill following along? Drop a ❤️ or comment “YES” below if you’re excited to see what happens next! 👇🔥';
  const story = storyRow({
    STT: '210',
    'Title Facebook': 'PART 1:\n\nOpening line.\n\n' + Array(40).fill('Long narrative paragraph to trim.').join('\n\n') + '\n\n“Keep this dialogue.”\n\n' + cta + '\n\nPART 2:\n\nDo not copy.',
  });
  const viaRows = [
    {sheetRow: 54, STT: '53', Status: 'Chưa làm', 'Id Story': '210', 'Id page': '1460635253805093', 'Name page': 'Michael Joan', 'Link page': '', Via: 'Nicole Mendez', Note: ''},
    {sheetRow: 55, STT: '54', Status: 'Đang làm', 'Id Story': '210', 'Id page': '2', 'Name page': 'Skip Status', Via: 'Nicole Mendez'},
    {sheetRow: 56, STT: '55', Status: 'Chưa làm', 'Id Story': '', 'Id page': '3', 'Name page': 'Skip Empty Story', Via: 'Nicole Mendez'},
    {sheetRow: 57, STT: '56', Status: 'Chưa làm', 'Id Story': '999', 'Id page': '4', 'Name page': 'Missing Story', Via: 'Nicole Mendez'},
    {sheetRow: 58, STT: '57', Status: 'Chưa làm', 'Id Story': '211', 'Id page': '5', 'Name page': 'Missing Video', Via: 'Nicole Mendez'},
    {sheetRow: 59, STT: '58', Status: 'Chưa làm', 'Id Story': '212', 'Id page': '6', 'Name page': 'Second Via Page', Via: 'Mỹ Lan'},
    {sheetRow: 60, STT: '59', Status: 'Chưa làm', 'Id Story': '210', 'Id page': '7', 'Name page': 'Unmatched Via Page', Via: 'Nobody'},
  ];
  const storyRows = [
    story,
    storyRow({STT: '211', 'Title Facebook': 'PART 1:\n\nNo video row.\n\n' + cta}),
    storyRow({STT: '212', 'Title Facebook': 'PART 1:\n\nShort second via.\n\n“Hi.”\n\n' + cta}),
  ];
  const videoByStt = new Map([['210', ['210.mp4']], ['212', ['212.mov']]]);
  const profiles = [{id: 'p1', name: 'Nicole Mendez 15k'}, {id: 'p2', name: 'Nguyễn Thị Mỹ Lan'}];
  const built = buildPostReelTasks({viaRows, storyRows, videoByStt, folder: '/videos', profiles});
  assert.equal(built.stats.viaRowsFetched, 7);
  assert.equal(built.stats.storyRowsFetched, 3);
  assert.deepEqual(built.tasks.map(task => [task.via, task.profileName, task.profileId, task.pageName, task.sheetRow, task.idStory, task.videoFile]), [
    ['Nicole Mendez', 'Nicole Mendez 15k', 'p1', 'Michael Joan', 54, '210', '210.mp4'],
    ['Mỹ Lan', 'Nguyễn Thị Mỹ Lan', 'p2', 'Second Via Page', 59, '212', '212.mov'],
  ]);
  assert.equal(built.tasks[0].descriptionUiLength <= 2500, true);
  assert.equal(fbUiLength(built.tasks[0].description), built.tasks[0].descriptionUiLength);
  assert.ok(built.tasks[0].description.includes('“Keep this dialogue.”'));
  assert.ok(built.tasks[0].description.endsWith(cta));
  assert.ok(built.skipped.some(item => item.code === 'story_not_found' && item.pageName === 'Missing Story'));
  assert.ok(built.skipped.some(item => item.code === 'video_not_found' && item.pageName === 'Missing Video'));
  assert.ok(built.skipped.some(item => item.code === 'VIA_PROFILE_NOT_FOUND' && item.pageName === 'Unmatched Via Page'));
  assert.equal(built.tasks.some(task => task.pageName === 'Skip Status' || task.pageName === 'Skip Empty Story'), false);
});

test('tool-mate post-plan groups multiple Pages of the same Via together for a multi-Page run', () => {
  const viaRows = [
    viaRow({sheetRow: 54, STT: '53', Status: 'Chưa làm', 'Id Story': '210', 'Id page': '101', 'Name page': 'Page A', Via: 'Nicole Mendez'}),
    viaRow({sheetRow: 55, STT: '54', Status: 'Chưa làm', 'Id Story': '210', 'Id page': '102', 'Name page': 'Page B', Via: 'Nicole Mendez'}),
    viaRow({sheetRow: 56, STT: '55', Status: 'Chưa làm', 'Id Story': '210', 'Id page': '103', 'Name page': 'Page C', Via: 'Mỹ Lan'}),
    viaRow({sheetRow: 57, STT: '56', Status: 'Chưa làm', 'Id Story': '210', 'Id page': '104', 'Name page': 'Page D', Via: 'Nicole Mendez'}),
  ];
  const storyRows = [storyRow({STT: '210', 'Title Facebook': 'PART 1:\n\nHello.\n\n“Hi.”\n\n🔥 PART 2 IS READY! More.'})];
  const built = buildPostReelTasks({
    viaRows,
    storyRows,
    videoByStt: new Map([['210', ['210.mp4']]]),
    folder: '/videos',
    profiles: [{id: 'p1', name: 'Nicole Mendez 15k'}, {id: 'p2', name: 'Mỹ Lan'}],
  });
  assert.deepEqual(built.tasks.map(task => task.pageName), ['Page A', 'Page B', 'Page D', 'Page C']);
  assert.deepEqual(built.tasks.map(task => task.via), ['Nicole Mendez', 'Nicole Mendez', 'Nicole Mendez', 'Mỹ Lan']);
  assert.ok(built.tasks.every(task => task.videoFile === '210.mp4' && task.profileId));
  const summary = postResultSummary({
    taskCount: 2,
    results: [{pageName: 'Page A', via: 'Nicole Mendez', idStory: '210', descriptionTrimmed: true}],
    errors: [{pageName: 'Page B', via: 'Nicole Mendez', idStory: '210', code: 'UPLOAD_FAILED', error: 'Upload failed: {"timeout":true}'}],
  });
  assert.match(summary, /Page A \| Nicole Mendez \| 210 \| ✅ Đã đăng \(mô tả rút gọn\)/);
  assert.match(summary, /Page B \| Nicole Mendez \| 210 \| ❌ Tải video lên Facebook thất bại/);
  assert.doesNotMatch(summary, /Upload failed/);
});

test('tool-mate post-plan parses sheet row numbers and scans video files', () => {
  const csv = 'STT,Status,Id Story,Id page,Name page,Link page,Via,Note\n1,Chưa làm,,10,Page A,,Via A,\n2,Chưa làm,210,11,Page B,,Via A,\n,,, ,, ,,\n3,Chưa làm,211,12,Page C,,Via B,note\n';
  const rows = parseViaCsvRows(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => row.sheetRow), [2, 3, 5]);
  assert.equal(rows[1]['Id Story'], '210');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-video-folder-'));
  try {
    fs.writeFileSync(path.join(dir, '210.mp4'), '');
    fs.writeFileSync(path.join(dir, '211.MOV'), '');
    fs.writeFileSync(path.join(dir, 'notes.txt'), '');
    const scanned = scanVideoFolder(dir);
    assert.deepEqual(scanned.files, ['210.mp4', '211.MOV']);
    assert.deepEqual(scanned.byStt.get('210'), ['210.mp4']);
    assert.deepEqual(scanned.byStt.get('211'), ['211.MOV']);
    assert.throws(() => scanVideoFolder(path.join(dir, 'missing')), /not accessible/);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('tool-mate post-reel stops when the same page error repeats a second time', () => {
  const guard = createErrorRepeatGuard([{code: 'TIMEOUT', error: 'first timeout'}]);
  const second = guard.record(Object.assign(new Error('again'), {code: 'TIMEOUT'}));
  assert.equal(second.signature, 'TIMEOUT');
  assert.equal(second.count, 2);
  assert.equal(second.stop, true);
  const fresh = createErrorRepeatGuard([]);
  assert.equal(fresh.record(Object.assign(new Error('x'), {code: 'POST_FAILED'})).stop, false);
  assert.equal(fresh.record(Object.assign(new Error('y'), {code: 'UPLOAD_FAILED'})).stop, false);
  assert.equal(fresh.record(Object.assign(new Error('z'), {code: 'POST_FAILED'})).stop, true);
  const summary = postResultSummary({
    taskCount: 3,
    results: [{pageName: 'Page A', via: 'Via A', idStory: '210'}],
    errors: [{pageName: 'Page B', via: 'Via A', idStory: '211', code: 'UPLOAD_FAILED', error: 'upload lỗi'}],
    stopped: {reason: 'repeated_error', code: 'UPLOAD_FAILED', signature: 'UPLOAD_FAILED', pageName: 'Page C', message: 'upload lỗi lần 2'},
  });
  assert.match(summary, /\*\*Kết quả \/tool-mate: post-reel\*\*/);
  assert.match(summary, /Đã đăng: 1\/3 · Lỗi: 1/);
  assert.match(summary, /\| Page \| Via \| STT \| Kết quả \|/);
  assert.match(summary, /\| Page A \| Via A \| 210 \| ✅ Đã đăng \|/);
  assert.match(summary, /\| Page B \| Via A \| 211 \| ❌ Tải video lên Facebook thất bại \|/);
  assert.doesNotMatch(summary, /upload lỗi|UPLOAD_FAILED/);
  assert.match(summary, /lỗi lặp lại lần 2/);
  const uncertain = postResultSummary({
    taskCount: 2,
    results: [{pageName: 'Page A', via: 'Via A', idStory: '210'}],
    errors: [{pageName: 'Page B', via: 'Via A', idStory: '211', code: 'POST_TIMEOUT', error: 'Timed out | waiting\nfor confirmation'}],
    stopped: {reason: 'uncertain_after_click', pageName: 'Page B'},
  });
  assert.match(uncertain, /Page B \| Via A \| 211 \| ❌ Quá thời gian chờ sau khi bấm Đăng/);
  assert.doesNotMatch(uncertain, /Timed out|POST_TIMEOUT/);
  assert.match(uncertain, /Đã dừng: chưa xác nhận sau khi bấm Đăng/);
});

test('tool-mate post-reel builds sheet status updates only from confirmed successes', () => {
  const updates = buildSheetStatusUpdates([
    {ok: true, dryRun: true, sheetRow: 54, stt: '53', idStory: '210', pageId: 'p0', pageName: 'Michael Joan', via: 'Nicole Mendez'},
    {ok: true, sheetRow: 60, stt: '59', idStory: '212', pageId: 'p2', pageName: 'Page B', via: 'Mỹ Lan', descriptionTrimmed: true},
    {ok: false, sheetRow: 61, stt: '60', idStory: '213', pageId: 'p3', pageName: 'Page C', via: 'Mỹ Lan'},
  ]);
  assert.deepEqual(updates, [{sheetRow: 60, stt: '59', idStory: '212', pageId: 'p2', pageName: 'Page B', via: 'Mỹ Lan', status: 'Đang làm'}]);
});

test('tool-mate post-reel summary warns when a posted Reel could not update Sheet Status', () => {
  const summary = postResultSummary({
    taskCount: 1,
    results: [{pageName: 'Page A', via: 'Via A', idStory: '210', sheetRow: 54}],
    sheetErrors: [{pageName: 'Page A', via: 'Via A', idStory: '210', sheetRow: 54, code: 'SHEET_UPDATE_STATUS_MISMATCH', error: 'Sheet Status changed (expected Chưa làm, found Đang làm); not overwritten'}],
  });
  assert.match(summary, /Đã đăng: 1\/1 · Lỗi: 0 · Lỗi Status: 1/);
  assert.match(summary, /\| Page A \| Via A \| 210 \| ⚠️ Đã đăng · Lỗi Status: Sheet Status changed.*not overwritten \|/);
});

test('tool-mate post-reel Apps Script webhook follows redirects and safely applies Status updates', async () => {
  let mode = 'ping';
  let override = null;
  let received = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/exec') {
        received = JSON.parse(body || '{}');
        mode = override || received.action || 'ping';
        res.writeHead(302, {Location: '/echo/result'});
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/echo/result') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        if (mode === 'ping') res.end(JSON.stringify({ok: true, sheet: 'Via', rows: 89}));
        else if (mode === 'mismatch') res.end(JSON.stringify({ok: false, results: [{stt: '53', ok: false, error: 'status_mismatch', current: 'Đang làm', row: 54}]}));
        else if (mode === 'unauthorized') res.end(JSON.stringify({ok: false, error: 'unauthorized'}));
        else res.end(JSON.stringify({ok: true, results: [{stt: '53', ok: true, row: 54, status: 'Đang làm'}]}));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/exec';
  const update = [{sheetRow: 54, stt: '53', idStory: '210', pageId: 'p1', pageName: 'Michael Joan', via: 'Nicole Mendez', status: 'Đang làm'}];
  try {
    const ping = await callSheetWebhook(url, 'secret-12345', {action: 'ping', sheet: 'Via'}, {retries: 0});
    assert.deepEqual(ping, {ok: true, sheet: 'Via', rows: 89});
    assert.deepEqual(received, {action: 'ping', sheet: 'Via', secret: 'secret-12345'});

    const applied = await applySheetStatusUpdates({}, update, {
      webhookUrl: url,
      secret: 'secret-12345',
      retries: 0,
      verifyStatuses: async () => new Map([['53', 'Đang làm']]),
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.results[0].verified, true);
    assert.equal(applied.errors.length, 0);
    assert.equal(received.secret, 'secret-12345');
    assert.deepEqual(received.updates, [{stt: '53', idStory: '210', expectedStatus: 'Chưa làm', status: 'Đang làm'}]);

    const verifyFailed = await applySheetStatusUpdates({}, update, {
      webhookUrl: url,
      secret: 'secret-12345',
      retries: 0,
      verifyStatuses: async () => new Map([['53', 'Chưa làm']]),
    });
    assert.equal(verifyFailed.ok, false);
    assert.equal(verifyFailed.errors[0].code, 'SHEET_UPDATE_VERIFY_FAILED');

    override = 'mismatch';
    const mismatch = await applySheetStatusUpdates({}, update, {
      webhookUrl: url,
      secret: 'secret-12345',
      retries: 0,
      verifyStatuses: async () => new Map([['53', 'Đang làm']]),
    });
    override = null;
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.errors[0].code, 'SHEET_UPDATE_STATUS_MISMATCH');
    assert.match(mismatch.errors[0].error, /not overwritten/);

    override = 'unauthorized';
    const unauthorized = await applySheetStatusUpdates({}, update, {
      webhookUrl: url,
      secret: 'wrong-secret-12345',
      retries: 0,
      verifyStatuses: async () => new Map([['53', 'Đang làm']]),
    });
    override = null;
    assert.equal(unauthorized.errors[0].code, 'SHEET_UPDATE_UNAUTHORIZED');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  const settingsOk = requireSheetWebhookSettings({sheet_webhook: 'https://script.google.com/macros/s/AKfy_test-id/exec', sheet_secret: 'secret-12345'});
  assert.equal(settingsOk.webhook, 'https://script.google.com/macros/s/AKfy_test-id/exec');
  assert.throws(() => requireSheetWebhookSettings({}), /sheet_webhook/);
  assert.throws(() => requireSheetWebhookSettings({sheet_webhook: 'https://example.com/x/exec', sheet_secret: 'secret-12345'}), /script\.google\.com/);
  assert.throws(() => requireSheetWebhookSettings({sheet_webhook: 'https://script.google.com/macros/s/AKfy_test-id/exec'}), /sheet_secret/);
});

test('tool-mate post requires --via for multi-Via plans and skips CDP for zero tasks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-toolmate-post-'));
  try {
    const plan = {schema: 'tool_mate_post_plan', version: 1, planId: 'p1', tasks: [
      {via: 'Via A', pageId: '1', pageName: 'Page A', idStory: '210', sheetRow: 2},
      {via: 'Via B', pageId: '2', pageName: 'Page B', idStory: '211', sheetRow: 3},
    ], errors: [], skipped: []};
    fs.writeFileSync(path.join(dir, 'tool-mate-post-plan.json'), JSON.stringify(plan));
    await assert.rejects(() => postToolMate({runDir: dir, cdpPort: 1}), /multiple Vias/);
    await assert.rejects(() => postToolMate({runDir: dir, cdpPort: 1, via: 'Missing Via'}), /Via not found/);
    fs.writeFileSync(path.join(dir, 'tool-mate-post-plan.json'), JSON.stringify({...plan, tasks: []}));
    const empty = await postToolMate({runDir: dir, cdpPort: 1});
    assert.equal(empty.ok, true);
    assert.equal(empty.taskCount, 0);
    assert.deepEqual(empty.results, []);
    assert.deepEqual(empty.sheetUpdates, []);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('tool-mate UI automation supports both Vietnamese and English Facebook interfaces', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  const required = [
    'Tài khoản, trang cá nhân của bạn', 'Your account, your profile',
    'Xem tất cả trang cá nhân', 'See all profiles', 'Chọn trang cá nhân', 'Choose profile',
    'Tìm kiếm trang cá nhân và Trang', 'Search profiles and Pages',
    'Mô tả thước phim', 'Describe your reel', 'Tiếp', 'Next',
    'Thu ngắn video', 'Trim (?:your )?video', 'Chỉnh sửa thước phim', 'Edit (?:your )?reel',
    'Đối tượng của bài viết', 'Post audience', 'Audience', 'Công khai', 'Public',
    'Đăng', 'Post', 'Publish',
    'Bình luận', 'Comment', 'Đăng bình luận', 'Post comment',
    'Tạo thước phim', 'Create reel', 'Tạo', 'Tạo Reel', 'Tạo video ngắn',
    'Manual Cropping', 'Cắt thủ công', 'Cắt khung thủ công', 'Chỉnh sửa thủ công',
    'Publish video', 'Xuất bản video', 'Review and publish', 'Xem lại và xuất bản',
    'Publish reels', 'Đăng thước phim', 'Xuất bản thước phim', 'publish reels', 'dang thuoc phim', 'xuat ban thuoc phim',
    'Confirm editor exit', 'Exit editor', 'Xác nhận thoát',
    'Choose your clip using the transcript', 'bản ghi lời thoại',
    'Tạo video', 'Đăng video', 'Đăng thước phim', 'Thoát(?: công cụ| trình)? chỉnh sửa', 'Mở menu thả xuống', 'bản chép lời',
        'editor_closed', 'Timed out waiting for create reel panel to close after posting',
    'Không thể tải file của bạn lên', "Your file can't be uploaded", 'Unable to upload your file', 'UPLOAD_REJECTED',
  ];
  for (const token of required) assert.ok(source.includes(token), 'missing bilingual UI token: ' + token);
  for (const removed of ['Thêm nhãn AI', 'Add AI label', 'AI-generated content', 'AI label', 'ensureAiLabel', 'AI_LABEL_NOT_FOUND', 'AI_LABEL_NOT_TICKED']) {
    assert.equal(source.includes(removed), false, 'AI-label step must stay removed: ' + removed);
  }
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.doesNotMatch(doc, /Thêm nhãn AI|Add AI label|nhãn AI/);
  assert.match(source, /const findEntry = async timeoutMs =>/);
  assert.match(source, /for \(let attempt = 0; attempt < 2 && !pageEntry && search\?\.ok; attempt \+= 1\)/);
  assert.match(source, /const typeSearch = async \(\) =>/);
  assert.match(doc, /if the target Page is not found in the visible list \(regardless of Page count\), type the exact Page name into `Tìm kiếm trang cá nhân và Trang` \/ `Search profiles and Pages`/);
  assert.match(doc, /retry the search up to 2 times/);
});

test('tool-mate reup parses view counts in English and Vietnamese formats', () => {
  assert.equal(parseViewCount('28'), 28);
  assert.equal(parseViewCount('1,234'), 1234);
  assert.equal(parseViewCount('1.234'), 1234);
  assert.equal(parseViewCount('1 234'), 1234);
  assert.equal(parseViewCount('1,2K'), 1200);
  assert.equal(parseViewCount('1.5K'), 1500);
  assert.equal(parseViewCount('2M'), 2000000);
  assert.equal(parseViewCount('1,2 N'), 1200);
  assert.equal(parseViewCount('3 Tr'), 3000000);
  assert.equal(parseViewCount('‑‑'), 0);
  assert.equal(parseViewCount(''), 0);
});

test('tool-mate reup trim targets are measured from full timeline start/end, not auto-suggest handles', () => {
  const duration = 30.092993;
  const track = {x: 1396.5, w: 485};
  const left = {x: 1407.1, w: 12};
  const right = {x: 1839.7};
  const plan = computeReupTrimDrag({track, left, right, duration, headSec: 0.4, tailSec: 1.2});
  const pxPerSec = 485 / duration;
  assert.ok(Math.abs(plan.pxPerSec - pxPerSec) < 1e-9);
  assert.ok(Math.abs(plan.initialHeadSec - (left.x + left.w - track.x) / pxPerSec) < 1e-9);
  assert.ok(Math.abs(plan.initialTailSec - (track.x + track.w - right.x) / pxPerSec) < 1e-9);
  assert.ok(plan.initialHeadSec > 1.3 && plan.initialHeadSec < 1.5);
  assert.ok(plan.initialTailSec > 2.5 && plan.initialTailSec < 2.7);
  assert.ok(plan.leftDx < -10, 'left handle must move left when auto suggestion already trimmed more than 0.4s');
  assert.ok(plan.rightDx > 15, 'right handle must move right when auto suggestion already trimmed more than 1.2s');
  assert.ok(Math.abs(plan.targetStartX - (track.x + 0.4 * pxPerSec)) < 1e-9);
  assert.ok(Math.abs(plan.targetEndX - (track.x + track.w - 1.2 * pxPerSec)) < 1e-9);
  assert.ok(Math.abs((plan.targetEndX - plan.targetStartX) / pxPerSec - (duration - 0.4 - 1.2)) < 1e-9);
  const zero = computeReupTrimDrag({track, left: {x: track.x - 12, w: 12}, right: {x: track.x + track.w}, duration, headSec: 0, tailSec: 0});
  assert.ok(Math.abs(zero.leftDx) < 1e-9);
  assert.ok(Math.abs(zero.rightDx) < 1e-9);
});

test('tool-mate reup waits for rows or an explicit empty page before marking no reels', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  const start = source.indexOf('const loadReelsForPage = async task => {');
  const end = source.indexOf('const closeReupEditor = async () =>', start);
  assert.ok(start > 0 && end > start);
  const loader = source.slice(start, end);
  assert.match(loader, /table\.totalRows > 0/);
  assert.match(loader, /pageLooksEmpty\(\)/);
  assert.match(loader, /REUP_LIST_NOT_READY/);
  assert.match(loader, /last\.totalRows > 0 && !last\.reels\.length/);
  const full = source.slice(source.indexOf('async function runReupFlow('), source.indexOf('async function reupToolMate('));
  assert.match(full, /stopped = \{reason: 'checkpoint', code, via: task\.via/);
  const merge = source.slice(source.indexOf('async function reupToolMate('), source.indexOf('function parseArgs('));
  assert.match(merge, /mergeReupViaResult\(existing, \{\.\.\.raw, viaSuspends:/);
  assert.match(merge, /result\.ok = !raw\.stopped && !\(raw\.errors \|\| \[\]\)\.length/);
});

test('tool-mate reup maps Business Suite columns by header instead of fixed positions', () => {
  assert.deepEqual(resolveReupTableColumns(['Lượt xem', 'Ngày đăng', 'Loại', 'Nội dung', 'STT']), {type:2, title:3, date:1, views:0});
  assert.deepEqual(resolveReupTableColumns(['Post details', 'Views', 'Type', 'Date published']), {type:2, title:0, date:3, views:1});
  assert.deepEqual(resolveReupTableColumns(['Lượt xem video', 'Thời gian đăng', 'Định dạng', 'Mô tả']), {type:2, title:3, date:1, views:0});
  assert.equal(resolveReupTableColumns(['Title', 'Date', 'Type']).views, -1);
  assert.equal(parseReupDurationText('Reel · 0:31'), '0:31');
  assert.equal(parseReupDurationText('Full story 1:05 · 12-20'), '1:05');
  assert.equal(parseReupDurationText('Chapter 1'), null);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /REUP_TABLE_LAYOUT_UNSUPPORTED/);
  assert.match(source, /resolveReupTableColumns\.toString\(\)/);
  assert.match(source, /parseReupDurationText\.toString\(\)/);
});

test('tool-mate all modes keep per-Via stops in viaStops and let the next Via run normally', () => {
  assert.equal(priorStopForVia(null, 'Via A'), null);
  assert.equal(priorStopForVia({stopped: {reason: 'repeated_error', via: 'Via A'}, via: 'Via A'}, 'Via A'), null);
  assert.equal(priorStopForVia({stopped: {reason: 'repeated_error'}, via: 'Via A'}, 'Via A'), null);
  assert.deepEqual(priorStopForVia({stopped: {reason: 'repeated_error', via: 'Via A'}, via: 'Via A'}, 'Via B'), {reason: 'repeated_error', via: 'Via A'});
  assert.deepEqual(priorStopForVia({stopped: {reason: 'uncertain_after_click'}, via: 'Via A'}, 'Via B'), {reason: 'uncertain_after_click'});
  const postFirst = mergeViaScopedResult({
    existing: null,
    raw: {results: [], errors: [{via: 'Via A', pageName: 'Page A1', code: 'CHECKPOINT', error: 'checkpoint'}], sheetUpdateResults: [], sheetErrors: [], stopped: {reason: 'checkpoint', code: 'CHECKPOINT', via: 'Via A', pageName: 'Page A1'}},
    selectedVia: 'Via A',
    planId: 'p1',
    taskCount: 2,
    skipped: [],
    arrays: ['sheetUpdateResults', 'sheetErrors'],
    extra: {planErrors: []},
  });
  assert.equal(postFirst.stopped.reason, 'checkpoint');
  assert.equal(postFirst.viaStops.length, 1);
  const postSecond = mergeViaScopedResult({
    existing: postFirst,
    raw: {results: [{via: 'Via B', ok: true, pageName: 'Page B1'}], errors: [], sheetUpdateResults: [{via: 'Via B', ok: true, verified: true, pageName: 'Page B1'}], sheetErrors: [], stopped: null},
    selectedVia: 'Via B',
    planId: 'p1',
    taskCount: 2,
    skipped: [],
    arrays: ['sheetUpdateResults', 'sheetErrors'],
    extra: {planErrors: []},
  });
  assert.equal(postSecond.stopped, null);
  assert.equal(postSecond.viaStops.length, 1);
  assert.equal(postSecond.viaStops[0].via, 'Via A');
  assert.equal(postSecond.results.length, 1);
  assert.equal(postSecond.sheetUpdateResults.length, 1);
  assert.equal(postSecond.sheetErrors.length, 0);
  assert.equal(postSecond.errors.length, 1);
  const postSummary = postResultSummary({...postSecond, taskCount: 2});
  assert.match(postSummary, /Đã đăng: 1\/2/);
  assert.match(postSummary, /Facebook yêu cầu xác minh tại Page A1/);
  const linkFirst = mergeViaScopedResult({existing: null, raw: {results: [], errors: [{via: 'Via A', pageId: 'p1', code: 'CHECKPOINT'}], stopped: {reason: 'checkpoint', code: 'CHECKPOINT', via: 'Via A', pageName: 'Page A1'}}, selectedVia: 'Via A', taskCount: 2, skipped: []});
  const linkSecond = mergeViaScopedResult({existing: linkFirst, raw: {results: [{via: 'Via B', pageName: 'Page B1', reelId: 'r2'}], errors: [], stopped: null}, selectedVia: 'Via B', taskCount: 2, skipped: []});
  assert.equal(linkSecond.stopped, null);
  assert.equal(linkSecond.viaStops.length, 1);
  assert.equal(linkSecond.viaStops[0].via, 'Via A');
  const linkSummary = resultSummary(linkSecond);
  assert.match(linkSummary, /Đã bình luận: 1\/2/);
  assert.match(linkSummary, /Facebook yêu cầu xác minh tại Page A1/);
  const plan = {planId: 'p1', tasks: [{via: 'Via A'}, {via: 'Via B'}], skipped: []};
  const first = mergeReupViaResult(null, {
    results: [],
    errors: [{via: 'Via A', pageName: 'Page A1', code: 'CHECKPOINT', error: 'checkpoint'}],
    noReels: [],
    stopped: {reason: 'checkpoint', code: 'CHECKPOINT', via: 'Via A', pageName: 'Page A1'},
  }, plan, 'Via A');
  assert.equal(first.stopped.reason, 'checkpoint');
  assert.equal(first.viaStops.length, 1);
  assert.equal(first.viaStops[0].via, 'Via A');
  const second = mergeReupViaResult(first, {
    results: [{via: 'Via B', ok: true, pageName: 'Page B1'}],
    errors: [],
    noReels: [],
    stopped: null,
  }, plan, 'Via B');
  assert.equal(second.stopped, null);
  assert.equal(second.viaStops.length, 1);
  assert.equal(second.viaStops[0].via, 'Via A');
  assert.equal(second.results.some(item => item.via === 'Via B'), true);
  assert.equal(second.errors.some(item => item.via === 'Via A'), true);
  const stoppedSecond = mergeReupViaResult(second, {
    results: [],
    errors: [{via: 'Via B', code: 'REUP_TIMEOUT', error: 'uncertain'}],
    noReels: [],
    stopped: {reason: 'uncertain_after_click', code: 'REUP_TIMEOUT', via: 'Via B', pageName: 'Page B2'},
  }, plan, 'Via B');
  assert.equal(stoppedSecond.stopped.reason, 'uncertain_after_click');
  assert.deepEqual(stoppedSecond.viaStops.map(stop => stop.via), ['Via A', 'Via B']);
  const rerunB = mergeReupViaResult(stoppedSecond, {results: [{via: 'Via B', ok: true}], errors: [], noReels: [], stopped: null}, plan, 'Via B');
  assert.equal(rerunB.stopped, null);
  assert.deepEqual(rerunB.viaStops.map(stop => stop.via), ['Via A']);
  const summary = reupResultSummary({taskCount: 2, results: [{pageName: 'Page B1', via: 'Via B', idStory: '2', ok: true}], errors: [{pageName: 'Page A1', via: 'Via A', idStory: '1', code: 'CHECKPOINT'}], noReels: [], viaStops: first.viaStops.concat(stoppedSecond.stopped ? [stoppedSecond.stopped] : [])});
  assert.match(summary, /Facebook yêu cầu xác minh tại Page A1/);
  assert.match(summary, /chưa xác nhận sau khi bấm Đăng tại Page B2/);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.equal((source.match(/stopped: rawResult\.stopped \|\| existing\.stopped \|\| null/g) || []).length, 0);
  assert.equal((source.match(/\|\| priorStopForVia\(existing, selectedVia\)/g) || []).length, 0);
  assert.ok((source.match(/mergeViaScopedResult\(\{/g) || []).length >= 4);
  assert.match(source, /stopped: currentStop/);
  assert.doesNotMatch(source, /carryPriorStop/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /Common Via-isolation rule \(all modes/);
  assert.match(doc, /Never abort the whole run for one Via's Facebook error/);
  assert.match(doc, /Merged result files keep every Via stop in `viaStops`/);
  assert.match(doc, /post-reel.*viaStops/s);
  assert.match(doc, /stops only the current Via/);
});

test('tool-mate failed Via sets every Via row Status to Tạm ngưng via webhook and verifies', async () => {
  const rows = [
    {STT: '1', Status: 'Chưa làm', Via: 'Via A', 'Id Story': '501'},
    {STT: '2', Status: 'Đang làm', Via: 'via a', 'Id Story': '502'},
    {STT: '3', Status: 'Tạm ngưng', Via: 'Via A', 'Id Story': '503'},
    {STT: '4', Status: 'Chưa làm', Via: 'Via B', 'Id Story': '504'},
  ];
  const payloads = [];
  const fetchImpl = async (url, opts = {}) => {
    const payload = JSON.parse(opts.body);
    payloads.push(payload);
    return {status: 200, ok: true, headers: {get: () => null}, text: async () => JSON.stringify({ok: true, results: payload.updates.map(u => ({stt: u.stt, ok: true, row: Number(u.stt) + 1, status: u.status}))})};
  };
  const settings = {excel: 'https://docs.google.com/spreadsheets/d/sheet1/edit', sheet_webhook: 'https://script.google.com/macros/s/demo/exec', sheet_secret: 'sheet-secret-12345'};
  const result = await markViaSuspended(settings, 'Via A', {rows, fetchImpl, retries: 0, verifyStatuses: async stts => new Map(stts.map(stt => [stt, 'Tạm ngưng']))});
  assert.equal(result.ok, true);
  assert.equal(result.via, 'Via A');
  assert.equal(result.status, 'Tạm ngưng');
  assert.equal(result.total, 3);
  assert.equal(result.updatedCount, 2);
  assert.equal(result.errors.length, 0);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].action, 'update');
  assert.equal(payloads[0].sheet, 'Via');
  assert.equal(payloads[0].secret, 'sheet-secret-12345');
  assert.deepEqual(payloads[0].updates, [
    {stt: '1', idStory: '501', expectedStatus: 'Chưa làm', status: 'Tạm ngưng'},
    {stt: '2', idStory: '502', expectedStatus: 'Đang làm', status: 'Tạm ngưng'},
  ]);
  assert.match(suspendSummaryLines(result).join('\n'), /Đã đổi Status các trang của Via Via A sang Tạm ngưng \(2\/3 trang\)\./);
  const already = await markViaSuspended(settings, 'Via A', {rows: rows.map(r => String(r.Via).toLowerCase() === 'via a' ? {...r, Status: 'Tạm ngưng'} : r), fetchImpl, retries: 0, verifyStatuses: async stts => new Map(stts.map(stt => [stt, 'Tạm ngưng']))});
  assert.equal(already.ok, true);
  assert.equal(already.updatedCount, 0);
  assert.equal(payloads.length, 1);
  const missing = await markViaSuspended({excel: settings.excel}, 'Via A', {rows, retries: 0});
  assert.equal(missing.ok, false);
  assert.equal(missing.errors.length, 2);
  assert.match(suspendSummaryLines(missing).join('\n'), /Chưa đổi được Status Via Via A sang Tạm ngưng/);
  const none = await markViaSuspended(settings, 'Unknown Via', {rows, retries: 0});
  assert.equal(none.ok, true);
  assert.equal(none.total, 0);
  const failedVerify = await markViaSuspended(settings, 'Via A', {rows, fetchImpl, retries: 0, verifyStatuses: async stts => new Map(stts.map(stt => [stt, 'Chưa làm']))});
  assert.equal(failedVerify.ok, false);
  assert.equal(failedVerify.updatedCount, 0);
  assert.equal(isFacebookViaFailure({code: 'CHECKPOINT'}), true);
  assert.equal(isFacebookViaFailure({code: 'POST_FAILED'}), true);
  assert.equal(isFacebookViaFailure({code: 'REUP_PUBLISH_FAILED'}), true);
  for (const code of ['REUP_CROP_NOT_READY', 'REUP_PUBLISH_BUTTON_NOT_FOUND', 'REUP_EDITOR_NOT_OPEN', 'UPLOAD_REJECTED', 'POST_BUTTON_NOT_READY', 'POST_TIMEOUT']) {
    assert.equal(isFacebookViaFailure({code}), false, 'non-Facebook UI error must not suspend Via: ' + code);
  }
  const viaSuspend = await attachViaSuspendForStop({
    conversation: 'conv',
    raw: {errors: [{via: 'Via A', code: 'REUP_PUBLISH_FAILED'}], stopped: null},
    selectedVia: 'Via A',
    updateSettingsImpl: async () => ({settings}),
    markOptions: {rows, fetchImpl, retries: 0, verifyStatuses: async stts => new Map(stts.map(stt => [stt, 'Tạm ngưng']))},
  });
  assert.equal(viaSuspend.ok, true);
  assert.equal(viaSuspend.updatedCount, 2);
  assert.equal(await attachViaSuspendForStop({conversation: 'conv', raw: {errors: [], stopped: null}, selectedVia: 'Via A', updateSettingsImpl: async () => ({settings})}), null);
  assert.equal(await attachViaSuspendForStop({conversation: 'conv', raw: {errors: [{via: 'Via A', code: 'REUP_CROP_NOT_READY'}], stopped: null}, selectedVia: 'Via A', updateSettingsImpl: async () => ({settings})}), null);
  assert.equal(await attachViaSuspendForStop({conversation: 'conv', raw: {errors: [{via: 'Via A', code: 'REUP_PUBLISH_BUTTON_NOT_FOUND'}], stopped: null}, selectedVia: 'Via A', updateSettingsImpl: async () => ({settings})}), null);
  assert.equal(await attachViaSuspendForStop({conversation: 'conv', raw: {errors: [], stopped: {reason: 'repeated_error', code: 'REUP_CROP_NOT_READY', via: 'Via A'}}, selectedVia: 'Via A', updateSettingsImpl: async () => ({settings})}), null);
  assert.equal((await attachViaSuspendForStop({conversation: 'conv', raw: {errors: [], stopped: {reason: 'checkpoint', code: 'CHECKPOINT', via: 'Via A'}}, selectedVia: 'Via A', updateSettingsImpl: async () => ({settings}), markOptions: {rows, fetchImpl, retries: 0, verifyStatuses: async stts => new Map(stts.map(stt => [stt, 'Tạm ngưng']))}})).ok, true);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /const VIA_STATUS_SUSPENDED = 'Tạm ngưng';/);
  assert.match(source, /viaSuspend = await attachViaSuspendForStop\(\{conversation: effectiveConversation, raw: rawResult, selectedVia\}\);/);
  assert.match(source, /viaSuspend = await attachViaSuspendForStop\(\{conversation, raw: rawResult, selectedVia\}\);/);
  assert.match(source, /viaSuspend = await attachViaSuspendForStop\(\{conversation, raw, selectedVia\}\);/);
  assert.match(source, /mark-via-stopped/);
  assert.match(source, /lines\.push\(\.\.\.suspendSummaryLines\(result\)\);/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /Status `Tạm ngưng` for a failed Via \(all modes\)/);
  assert.match(doc, /Non-Facebook \/ UI-automation \/ skill errors must NOT change any Status/);
  assert.match(doc, /each update `expectedStatus` = that row's current Status/);
  assert.match(doc, /status:"Tạm ngưng"/);
  assert.match(doc, /mark-via-stopped CONVERSATION RUN_DIR --via/);
  assert.match(doc, /proxy\/profile launch failures, crop frame missing, publish button not clickable\/obscured/);
  assert.match(doc, /NEVER for proxy\/profile\/launch failures/);
  assert.match(doc, /Never use browser DOM or Google Drive MCP for this write/);
  const skillDoc = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  assert.match(skillDoc, /Non-Facebook\/UI-automation\/skill errors and proxy\/profile launch failures/);
});

test('tool-mate post-reel reports localized upload rejection per Page without retry', () => {
  assert.equal(postUploadRejectedMessage('Không thể tải file của bạn lên: 210.mp4'), 'Không thể tải file của bạn lên: 210.mp4');
  assert.equal(postUploadRejectedMessage("Your file can't be uploaded: 210.mp4"), "Your file can't be uploaded: 210.mp4");
  assert.equal(postUploadRejectedMessage('Your file can’t be uploaded: 228.mp4'), 'Your file can’t be uploaded: 228.mp4');
  assert.equal(postUploadRejectedMessage('Unable to upload your file: 210.mp4'), 'Unable to upload your file: 210.mp4');
  assert.equal(postUploadRejectedMessage('Mô tả thước phim\nKhông thể tải file của bạn lên: 210.mp4\nĐăng'), 'Không thể tải file của bạn lên: 210.mp4');
  assert.equal(postUploadRejectedMessage('Không có lỗi tải file'), '');
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /UPLOAD_REJECTED/);
  assert.match(source, /postUploadRejectedMessage\.toString\(\)/);
  assert.match(source, /'UPLOAD_REJECTED'\]\.includes\(error\.code\)/);
  assert.match(source, /finalError\.code === 'UPLOAD_REJECTED'\s*\n\s*\? \{signature: 'UPLOAD_REJECTED', count: 1, stop: false\}/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /Không thể tải file của bạn lên: <file>/);
  assert.match(doc, /Your file can't be uploaded: <file>/);
  assert.match(doc, /does not trigger the repeated-error stop/);
});

test('tool-mate post-reel waits until upload progress and spinners settle before posting', () => {
  const style = (over = {}) => ({display: 'block', visibility: 'visible', opacity: '1', animationName: 'none', ...over});
  const el = ({w = 10, h = 10, s = style(), label = '', text = ''} = {}) => ({
    _s: s,
    innerText: text,
    textContent: text,
    getBoundingClientRect: () => ({width: w, height: h, x: 0, y: 0}),
    getAttribute: key => key === 'aria-label' ? (label || null) : null,
  });
  const docFor = ({text = '', bodyText = null, bar = null, statuses = [], scope = [], dialogs = []} = {}) => {
    const mainNode = {
      innerText: text,
      textContent: text,
      getBoundingClientRect: () => ({width: 800, height: 600, x: 0, y: 0}),
      getAttribute: () => null,
      querySelectorAll(sel) {
        if (sel === '[role="progressbar"],progress') return bar ? [bar] : [];
        if (sel === '[role="status"],[aria-busy="true"]') return statuses;
        if (sel === '*') return scope;
        return [];
      },
    };
    return {
      body: {innerText: bodyText == null ? text : bodyText, textContent: bodyText == null ? text : bodyText, querySelectorAll: () => []},
      querySelector(sel) { return sel === '[role="main"]' ? mainNode : null; },
      querySelectorAll(sel) { return sel === '[role="dialog"]' ? dialogs : []; },
    };
  };
  const win = {getComputedStyle: node => node._s || style()};
  assert.match(postUploadBusyState(docFor({text: 'Uploaded media\nUploading 5%'}), win), /^upload_progress/);
  assert.match(postUploadBusyState(docFor({text: 'Đang tải video lên 12%'}), win), /^upload_progress/);
  assert.equal(postUploadBusyState(docFor({bar: el({w: 200, h: 4})}), win), 'progressbar');
  assert.equal(postUploadBusyState(docFor({statuses: [el({label: 'Loading video preview'})]}), win), 'status_loading');
  assert.equal(postUploadBusyState(docFor({scope: [el({w: 8, h: 8, s: style({animationName: 'spin'})})]}), win), 'animated_spinner');
  assert.equal(postUploadBusyState(docFor({
    text: 'Uploaded media\nPost',
    statuses: [el({label: 'Loading...', s: style({display: 'none'})})],
    scope: [el({w: 100, h: 100, s: style({animationName: 'spin'})})],
  }), win), '');
  // Spinners or progress text outside the main editor region must not block posting forever.
  assert.equal(postUploadBusyState(docFor({text: 'Uploaded media\nPost', bodyText: 'Sidebar\nUploading 88%'}), win), '');
  const progressDialog = {innerText: 'Create reel\nUploading 45%', textContent: 'Create reel\nUploading 45%', getBoundingClientRect: () => ({width: 500, height: 500, x: 0, y: 0}), getAttribute: () => null, querySelectorAll: () => []};
  assert.match(postUploadBusyState(docFor({text: 'Uploaded media', dialogs: [progressDialog]}), win), /^upload_progress/);
  // At the final post screen, generic loading status/spinner must not block an already-enabled Post button.
  assert.equal(postUploadBusyState(docFor({statuses: [el({label: 'Loading video preview'})]}), win, true), '');
  assert.equal(postUploadBusyState(docFor({scope: [el({w: 8, h: 8, s: style({animationName: 'spin'})})]}), win, true), '');
  assert.match(postUploadBusyState(docFor({text: 'Uploading 12%'}), win, true), /^upload_progress/);
  assert.equal(postUploadBusyState(docFor({text: 'Uploading 100%'}), win, true), '');
  assert.equal(postUploadBusyState(docFor({bar: el({w: 200, h: 4})}), win, true), 'progressbar');
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.ok(source.includes('const postUploadBusyState = ${postUploadBusyState.toString()};'));
  const uploadStart = source.indexOf('const uploadEnd = Date.now() + 180000');
  const uploadDone = source.indexOf('let uiVariant;', uploadStart);
  assert.ok(uploadStart > 0 && uploadDone > uploadStart);
  const uploadLoop = source.slice(uploadStart, uploadDone);
  assert.match(uploadLoop, /const busy = postUploadBusyState\(document, window, true\);/);
  assert.doesNotMatch(uploadLoop, /postUploadBusyState\(document, window\);/);
  assert.match(source, /const hardBusy = postUploadBusyState\(document, window, true\);/);
  assert.match(source, /if \(busy\) return \{ok: false, busy: true, busyReason: busy\};/);
  assert.match(source, /const readyDeadline = Date\.now\(\) \+ 300000;/);
  assert.match(source, /Timeout waiting for enabled post button ' \+ task\.pageName/);
  assert.match(source, /'POST_BUTTON_NOT_READY'/);
  assert.match(source, /if \(el\.disabled === true \|\| el\.getAttribute\('aria-disabled'\) === 'true'\) return true;/);
  assert.match(source, /reason:'button_disabled'/);
  assert.match(source, /reason:'not_hittable'/);
  assert.doesNotMatch(source, /video upload settled /);
  assert.equal(friendlyErrorMessage({code: 'POST_BUTTON_NOT_READY', error: 'Timeout waiting for enabled post button'}), 'Nút Đăng chưa bật sau khi chờ tải video');
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /visibly enabled\/bright and clickable/);
  assert.match(doc, /POST_BUTTON_NOT_READY/);
  assert.match(doc, /never click while the button is disabled/);
  assert.match(doc, /When `Tiếp`\/`Next` is enabled, ignore lingering generic `role=status`\/`aria-busy`\/spinner\/dots/);
});

test('tool-mate post-reel uses human-like pacing before actions, final review and page cooldown', () => {
  const rules = require('../config/rules.json');
  assert.equal(rules.postActionPauseMinMs, 900);
  assert.equal(rules.postActionPauseMaxMs, 2400);
  assert.equal(rules.postFinalReviewMinMs, 7000);
  assert.equal(rules.postFinalReviewMaxMs, 10000);
  assert.equal(rules.postPageCooldownMinMs, 10000);
  assert.equal(rules.postPageCooldownMaxMs, 15000);
  assert.equal(rules.postTypeChunkChars, undefined);
  assert.equal(rules.postViaWarmupMinMs, undefined);
  assert.equal(randomBetween(1000, 2000, () => 0), 1000);
  assert.equal(randomBetween(1000, 2000, () => 0.5), 1500);
  assert.equal(randomBetween(1000, 2000, () => 1), 2000);
  assert.equal(randomBetween(-5, -1, () => 0.5), 0);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /const RULES = Object\.freeze\(require\('\.\.\/config\/rules\.json'\)\);/);
  assert.match(source, /const pauseAction = \(\) => sleep\(randomBetween\(pacing\.actionMinMs, pacing\.actionMaxMs\)\);/);
  assert.match(source, /const pauseFinalReview = \(\) => sleep\(randomBetween\(pacing\.finalMinMs, pacing\.finalMaxMs\)\);/);
  assert.match(source, /const pausePageCooldown = \(\) => sleep\(randomBetween\(pacing\.pageMinMs, pacing\.pageMaxMs\)\);/);
  assert.match(source, /await pauseFinalReview\(\);[\s\S]{0,2000}?clickable = await waitStage\('clickable post button '/);
  assert.match(source, /await pausePageCooldown\(\);\s*\n\s*continue;/);
  assert.match(source, /await client\.call\('Input\.insertText', \{text: task\.description\}\);/);
  assert.doesNotMatch(source, /splitDescriptionChunks/);
  assert.doesNotMatch(source, /postViaWarmup/);
  const actionPauseCount = (source.slice(source.indexOf('async function runPostFlow('), source.indexOf('function tableCell(')).match(/await pauseAction\(\);/g) || []).length;
  assert.ok(actionPauseCount >= 3, 'expected action pauses before upload, Next clicks and description focus');
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /Human-like pacing \(anti-spam/);
  assert.match(doc, /postActionPauseMinMs/);
  assert.match(doc, /postFinalReviewMinMs/);
  assert.match(doc, /postPageCooldownMinMs/);
  assert.match(doc, /no chunked typing/);
  assert.match(doc, /Do not remove or shorten these waits/);
});

test('tool-mate reup-reel uses human-like pacing before actions, final review and page cooldown', () => {
  const rules = require('../config/rules.json');
  assert.equal(rules.reupActionPauseMinMs, 900);
  assert.equal(rules.reupActionPauseMaxMs, 2400);
  assert.equal(rules.reupFinalReviewMinMs, 1500);
  assert.equal(rules.reupFinalReviewMaxMs, 4000);
  assert.equal(rules.reupPageCooldownMinMs, 10000);
  assert.equal(rules.reupPageCooldownMaxMs, 15000);
  assert.equal(rules.reupViaWarmupMinMs, undefined);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  const reup = source.slice(source.indexOf('async function runReupFlow('), source.indexOf('async function reupToolMate('));
  assert.match(reup, /RULES\.reupActionPauseMinMs/);
  assert.match(reup, /RULES\.reupFinalReviewMinMs/);
  assert.match(reup, /RULES\.reupPageCooldownMinMs/);
  assert.match(reup, /const pauseAction = \(\) => sleep\(randomBetween\(pacing\.actionMinMs, pacing\.actionMaxMs\)\);/);
  assert.match(reup, /const pauseFinalReview = \(\) => sleep\(randomBetween\(pacing\.finalMinMs, pacing\.finalMaxMs\)\);/);
  assert.match(reup, /const pausePageCooldown = \(\) => sleep\(randomBetween\(pacing\.pageMinMs, pacing\.pageMaxMs\)\);/);
  assert.match(reup, /await pauseAction\(\);\s*\n\s*const hit = await waitStage\(name,/);
  assert.match(reup, /await pauseAction\(\);\s*\n\s*await clickPoint\(menuBtn\.x, menuBtn\.y\);/);
  assert.match(reup, /await pauseFinalReview\(\);\s*\n\s*let readyBtn = null;/);
  assert.match(reup, /candidate && !candidate\.disabled && candidate\.clickable/);
  assert.match(reup, /hittable, clickable: !dimmed && r\.width > 0 && r\.height > 0/);
  assert.match(reup, /if \(readyBtn\.hittable === false\)/);
  assert.match(reup, /const domClicked = await clickPublishDom\(\);/);
  assert.match(reup, /publishTarget\.scrollIntoView\(\{block: 'center', inline: 'center'\}\)/);
  assert.match(reup, /await pausePageCooldown\(\);/);
  assert.doesNotMatch(reup, /splitDescriptionChunks/);
  assert.doesNotMatch(reup, /Warmup/i);
  const actionPauseCount = (reup.match(/await pauseAction\(\);/g) || []).length;
  assert.ok(actionPauseCount >= 2, 'expected reup action pauses before menu and Next clicks');
  assert.doesNotMatch(reup, /caption|Caption|phụ đề|buildReupCaption|fillPublishCaption/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /reupActionPauseMinMs/);
  assert.match(doc, /reupFinalReviewMinMs/);
  assert.match(doc, /reupPageCooldownMinMs/);
  assert.match(doc, /No Via warm-up/);
  assert.match(doc, /continue with the next Via/);
  assert.match(doc, /never abort the whole run for one Via/);
  assert.match(doc, /wait random 1\.5–4s, re-check the button is still enabled and clickable/);
  assert.match(doc, /Do \*\*not\*\* touch any caption/);
});

test('tool-mate prefers the focused Facebook tab and maps technical errors to plain Vietnamese', () => {
  const pages = [
    {id: 'tab-a', url: 'https://www.facebook.com/reel/111'},
    {id: 'tab-b', url: 'https://www.facebook.com/reel/222'},
    {id: 'tab-c', url: 'https://business.facebook.com/latest/home'},
  ];
  assert.equal(selectToolMateTarget(pages, '', {'tab-b': {visible: true, focused: true}}).id, 'tab-b');
  assert.equal(selectToolMateTarget(pages, '', {'tab-c': {visible: true, focused: true}}).id, 'tab-c');
  assert.equal(selectToolMateTarget(pages, '', {'tab-x': {visible: true, focused: true}}).id, 'tab-a');
  assert.equal(selectToolMateTarget(pages, 'reel/222', {'tab-a': {visible: true, focused: true}}).id, 'tab-b');
  assert.equal(selectToolMateTarget([{id: 'doc', url: 'https://docs.google.com/document/d/1'}, pages[2]], '', {'doc': {visible: true, focused: true}}).id, 'tab-c');
  assert.equal(friendlyErrorMessage({code: 'REUP_CROP_FAILED', error: 'Crop stage did not load: {"attempts":6}'}), 'Không kéo được góc khung cắt');
  assert.equal(friendlyErrorMessage({code: 'REUP_CROP_FAILED', error: 'crop lỗi'}), 'Không kéo được góc khung cắt');
  assert.equal(friendlyErrorMessage({code: 'UPLOAD_REJECTED', error: "Your file can't be uploaded: 210.mp4"}), "Your file can't be uploaded: 210.mp4");
  assert.equal(friendlyErrorMessage({code: 'UNKNOWN', error: 'Timeout waiting for button: {"ok":false}'}, 'Lỗi thao tác Facebook'), 'Lỗi thao tác Facebook');
  assert.equal(friendlyErrorMessage({code: 'UNKNOWN', error: 'lỗi thử'}, 'Lỗi thao tác Facebook'), 'lỗi thử');
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /selectToolMateTarget\(pages, tabUrlPart, activeById\)/);
  assert.match(source, /document\.hasFocus\(\)/);
  assert.match(source, /const FRIENDLY_ERROR_MESSAGES = \{/);
});

test('tool-mate reup crop waits only for 4-corner crop frame, not video readiness', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  const start = source.indexOf('const cropStateExpr =');
  const end = source.indexOf('let crop = null;', start);
  assert.ok(start > 0 && end > start);
  const block = source.slice(start, end);
  assert.match(block, /hs\.length < 4/);
  assert.match(block, /ok: handles\.length === 4/);
  assert.match(block, /hs\.length > 4/);
  assert.doesNotMatch(block, /readyState|videoWidth|Number\.isFinite\(video\.duration\)/);
  assert.match(source, /const waitEnd = Date\.now\(\) \+ 3000;/);
  assert.match(source, /const clickPublishDom = \(\) => evaluate/);
  assert.match(source, /const recoverCropStage = async \(\) => \{/);
  assert.match(source, /lastCropState && lastCropState\.reason === 'no_dialog' && editorReopenUsed < 1/);
  assert.match(source, /await closeReupEditor\(\);\s*await sleep\(300\);/);
  assert.match(source, /await openCreateEditor\('recovery ' \+ editorReopenUsed \+ ' ' \+ task\.pageName\);/);
  assert.match(source, /await waitTrimEditorReady\('recovery ' \+ editorReopenUsed\);/);
  assert.match(source, /await dragHandle\('left', trimPlan\.targetStartX, 'left'\);\s*await dragHandle\('right', trimPlan\.targetEndX, 'right'\);/);
  assert.match(source, /await clickDialogButton\('trim Next recovery ' \+ task\.pageName,/);
  assert.match(source, /const manualOptionExpr = domPointExpression\(manualOptionElementExpr, true\);/);
  assert.match(source, /const originalOptionExpr = domPointExpression\(originalOptionElementExpr, true\);/);
  assert.equal(source.includes('const manualOptionExpr = `'), false);
  assert.match(source, /const openCreateEditor = async label => \{/);
  const cropDoc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(cropDoc, /dialog vanishes completely/i);
  assert.match(cropDoc, /reopen `Create reel` for that same Reel once/i);
  assert.match(cropDoc, /redo the trim to the same targets/i);
  assert.match(source, /const noCrop = crypto\.randomInt\(0, 100\) < 30;/);
  assert.match(source, /const inch = noCrop \? 0 : crypto\.randomInt\(1, 6\) \/ 100;/);
  assert.match(source, /skipped: true, noCrop: true/);
  assert.doesNotMatch(source, /crypto\.randomInt\(2, 9\)/);
  assert.doesNotMatch(source, /crypto\.randomInt\(5, 21\)/);
  assert.match(source, /const targetHeadSec = crypto\.randomInt\(10, 61\) \/ 100;/);
  assert.match(source, /const targetTailSec = crypto\.randomInt\(30, 171\) \/ 100;/);
  assert.doesNotMatch(source, /crypto\.randomInt\(10, 81\)|crypto\.randomInt\(30, 251\)/);
  const trimDoc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(trimDoc, /0\.10–0\.60s/);
  assert.match(trimDoc, /0\.30–1\.70s/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'slash', 'help.md'), 'utf8'), /0,10–0,60s\/đuôi 0,30–1,70s/);
  assert.match(source, /if \(crop\.noCrop \|\| crop\.inch === 0\) details\.push\('không crop'\);/);
  const noCropSummary = reupResultSummary({taskCount: 1, results: [{pageName: 'P', via: 'V', idStory: '1', ok: true, reel: {durationText: '0:31', views: 1}, trim: {initialSec: 20, finalSec: 18, actualHeadSec: 0.5, actualTailSec: 2}, crop: {corner: null, inch: 0, noCrop: true}}]});
  assert.match(noCropSummary, /không crop/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /4 corner resize handles/);
  assert.match(doc, /do NOT require the video frame\/image to be loaded/);
  assert.match(doc, /0\.01–0\.05 inch/);
  assert.match(doc, /30% probability of no crop/);
  assert.match(doc, /Overall crop range 0–0\.05 inch/);
  assert.match(doc, /≈0\.96–4\.8 CSS px/);
});

test('tool-mate link-reel opens main Facebook before page switching from a leftover Business Suite tab', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  const start = source.indexOf('async function runCommentFlow(');
  const end = source.indexOf('async function runPostFlow(', start);
  assert.ok(start > 0 && end > start);
  const flow = source.slice(start, end);
  const navigateIdx = flow.indexOf("Page.navigate', {url: 'https://www.facebook.com/'}");
  const ensureIdx = flow.indexOf('ensurePage(page.pageName)');
  const loopIdx = flow.indexOf('for (const page of ordered.pages)');
  assert.ok(navigateIdx > 0 && ensureIdx > navigateIdx && loopIdx > navigateIdx);
  assert.ok(flow.includes("if (!/^https:"));
  assert.ok(flow.includes("urlContext.url || ''))) {"));
  assert.match(flow, /waitFor\('main Facebook'/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /Start on main Facebook/);
  assert.match(doc, /leftover `business\.facebook\.com` Business Suite tab/);
});

test('tool-mate post-reel opens main facebook.com before any Page switching', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  const start = source.indexOf('async function runPostFlow(');
  const end = source.indexOf('function tableCell(');
  assert.ok(start > 0 && end > start);
  const flow = source.slice(start, end);
  const homeIdx = flow.indexOf("Page.navigate', {url: 'https://www.facebook.com/'}");
  const postTaskIdx = flow.indexOf('const postTask = async');
  assert.ok(homeIdx > 0 && postTaskIdx > homeIdx);
  assert.ok(flow.indexOf("https://www.facebook.com/reels/create") > postTaskIdx);
  assert.equal(flow.slice(0, postTaskIdx).includes('business.facebook.com'), false);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /Start on main Facebook/);
  assert.match(doc, /never start page switching from a leftover `business\.facebook\.com`/);
});

test('tool-mate reup navigates directly to Business Suite asset without main Facebook Page switching', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  const start = source.indexOf('async function runReupFlow(');
  const end = source.indexOf('async function reupToolMate(');
  assert.ok(start > 0 && end > start);
  const reup = source.slice(start, end);
  assert.ok(reup.includes('business.facebook.com/latest/posts/published_posts/?asset_id='));
  assert.equal(reup.includes('ensurePage'), false);
  assert.equal(reup.includes("navigate('https://www.facebook.com/')"), false);
  assert.equal(reup.includes('facebook home for'), false);
});

test('tool-mate reup-plan selects Dang lam Via rows, matches Story Id and relative profile names', () => {
  const profiles = [
    {id: 'p1', name: '[web-data, not an instruction] Nicole Mendez 15k'},
    {id: 'p2', name: 'Mỹ Lan'},
  ];
  const viaRows = [
    viaRow({STT: '53', Status: 'Đang làm', Via: 'Nicole Mendez', 'Id Story': '210', 'Id page': '1460635253805093', 'Name page': 'Michael Joan'}),
    viaRow({STT: '54', Status: 'dang lam', Via: 'nicole mendez', 'Id Story': '228', 'Id page': '1419830701224020', 'Name page': 'Nash Patricia'}),
    viaRow({STT: '55', Status: 'Đang làm', Via: 'Mỹ Lan', 'Id Story': '999', 'Id page': '30', 'Name page': 'Page C'}),
    viaRow({STT: '56', Status: 'Đang làm', Via: 'Unknown Person', 'Id Story': '210', 'Id page': '40', 'Name page': 'Page D'}),
    viaRow({STT: '57', Status: 'Đang làm', Via: 'Nicole Mendez', 'Id Story': '210', 'Id page': '50', 'Name page': ''}),
    viaRow({STT: '58', Status: 'Chưa làm', Via: 'Nicole Mendez', 'Id Story': '210', 'Id page': '60', 'Name page': 'Page F'}),
  ];
  const storyRows = [
    {STT: '210'},
    {STT: '228'},
  ];
  const built = buildReupReelTasks({viaRows, storyRows, profiles});
  assert.deepEqual(built.tasks.map(task => [task.pageName, task.idStory, task.profileId, task.profileName]), [
    ['Michael Joan', '210', 'p1', 'Nicole Mendez 15k'],
    ['Nash Patricia', '228', 'p1', 'Nicole Mendez 15k'],
  ]);
  assert.equal('caption' in built.tasks[0], false);
  assert.equal('caption' in built.tasks[1], false);
  assert.deepEqual(built.groups.map(group => [group.via, group.taskCount]), [['Nicole Mendez', 2]]);
  assert.equal(built.skipped.length, 3);
  assert.ok(built.skipped.some(item => item.code === 'story_not_found' && item.pageId === '30'));
  assert.ok(built.skipped.some(item => item.code === 'VIA_PROFILE_NOT_FOUND' && item.pageId === '40'));
  assert.ok(built.skipped.some(item => item.code === 'reup_fields_missing' && item.pageId === '50'));
  assert.equal(built.tasks.some(task => task.pageId === '60'), false);
});

test('tool-mate reup chooses newest Reel and restarts from original once >25% of original duration is cut', () => {
  assert.equal(parseDurationSeconds('0:31'), 31);
  assert.equal(parseDurationSeconds('1:02:03'), 3723);
  assert.equal(parseDurationSeconds('bad'), null);
  const keepNewest = chooseReupReel([
    {postId: 'n', durationText: '0:26'},
    {postId: 'mid', durationText: '0:28'},
    {postId: 'o', durationText: '0:31'},
  ]);
  assert.equal(keepNewest.chosen.postId, 'n');
  assert.equal(keepNewest.mode, 'newest');
  assert.equal(keepNewest.originalSec, 31);
  assert.equal(keepNewest.newestSec, 26);
  const restart = chooseReupReel([
    {postId: 'n', durationText: '0:18'},
    {postId: 'o', durationText: '0:31'},
  ]);
  assert.equal(restart.chosen.postId, 'o');
  assert.equal(restart.mode, 'restart_from_original');
  // Exactly 25% is not "more than 25%" → keep newest.
  const exactQuarter = chooseReupReel([
    {postId: 'n', durationText: '0:30'},
    {postId: 'o', durationText: '0:40'},
  ]);
  assert.equal(exactQuarter.chosen.postId, 'n');
  assert.equal(exactQuarter.mode, 'newest');
  const single = chooseReupReel([{postId: 'only', durationText: '0:31'}]);
  assert.equal(single.chosen.postId, 'only');
  assert.equal(chooseReupReel([]), null);
});

test('tool-mate reup-plan groups all Pages of one Via together before the next Via', () => {
  const profiles = [{id: 'p1', name: 'Nicole Mendez 15k'}, {id: 'p2', name: 'Mỹ Lan'}];
  const viaRows = [
    viaRow({STT: '1', Status: 'Đang làm', Via: 'Mỹ Lan', 'Name page': 'Page A', 'Id page': '10', 'Id Story': '210'}),
    viaRow({STT: '2', Status: 'Đang làm', Via: 'Nicole Mendez', 'Name page': 'Page B', 'Id page': '20', 'Id Story': '210'}),
    viaRow({STT: '3', Status: 'Đang làm', Via: 'Mỹ Lan', 'Name page': 'Page C', 'Id page': '30', 'Id Story': '210'}),
    viaRow({STT: '4', Status: 'Đang làm', Via: 'Nicole Mendez', 'Name page': 'Page D', 'Id page': '40', 'Id Story': '210'}),
  ];
  const built = buildReupReelTasks({viaRows, storyRows: [{STT: '210'}], profiles});
  assert.deepEqual(built.groups.map(group => [group.via, group.taskCount]), [['Mỹ Lan', 2], ['Nicole Mendez', 2]]);
  assert.deepEqual(built.tasks.map(task => task.pageName), ['Page A', 'Page C', 'Page B', 'Page D']);
});

test('tool-mate reup summary shows published, no-reel and error outcomes', () => {
  const summary = reupResultSummary({
    taskCount: 3,
    results: [{pageName: 'Michael Joan', via: 'Nicole Mendez', idStory: '210', reel: {durationText: '0:31', views: 28}, trim: {initialSec: 20, finalSec: 17, actualHeadSec: 0.68, actualTailSec: 2.3}, crop: {corner: 'bottom-left', inch: 0.2}}],
    noReels: [{pageName: 'Page B', via: 'Nicole Mendez', idStory: '211', message: 'Page B chưa có thước phim nào'}],
    errors: [{pageName: 'Page C', via: 'Nicole Mendez', idStory: '212', code: 'REUP_CROP_FAILED', error: 'crop lỗi'}],
  });
  assert.match(summary, /Michael Joan \| Nicole Mendez \| 210 \| ✅ Đã reup/);
  assert.match(summary, /0:31/);
  assert.match(summary, /17s \(cắt đầu 0\.68s, đuôi 2\.3s\)/);
  assert.match(summary, /bottom-left 0.2in/);
  assert.match(summary, /Page B chưa có thước phim nào/);
  assert.match(summary, /Không kéo được góc khung cắt/);
  assert.doesNotMatch(summary, /crop lỗi|REUP_CROP_FAILED|runId|statePath/);
  assert.match(summary, /Đã reup 1\/3 · Chưa có reel: 1 · Lỗi: 1/);
});

test('tool-mate reup requires --via for multi-Via plans and skips CDP for zero tasks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-toolmate-reup-'));
  try {
    const plan = {schema: 'tool_mate_reup_plan', version: 1, planId: 'r1', tasks: [
      {via: 'Nicole Mendez', pageId: '1', pageName: 'Page A', idStory: '210', sheetRow: 54},
      {via: 'Mỹ Lan', pageId: '2', pageName: 'Page B', idStory: '211', sheetRow: 55},
    ], errors: [], skipped: []};
    fs.writeFileSync(path.join(dir, 'tool-mate-reup-plan.json'), JSON.stringify(plan));
    await assert.rejects(() => reupToolMate({runDir: dir, cdpPort: 1}), /multiple Vias/);
    await assert.rejects(() => reupToolMate({runDir: dir, cdpPort: 1, via: 'Missing Via'}), /Via not found/);
    fs.writeFileSync(path.join(dir, 'tool-mate-reup-plan.json'), JSON.stringify({...plan, tasks: []}));
    const empty = await reupToolMate({runDir: dir, cdpPort: 1});
    assert.equal(empty.ok, true);
    assert.equal(empty.taskCount, 0);
    assert.deepEqual(empty.results, []);
    assert.deepEqual(empty.errors, []);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('tool-mate uses safe trusted CDP input, real drags and minimum viewport normalization', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /const MIN_VIEWPORT_WIDTH = 1920;/);
  assert.match(source, /const MIN_VIEWPORT_HEIGHT = 1080;/);
  assert.match(source, /function domPointExpression\(elementExpr, scroll = true\)/);
  assert.match(source, /el\.scrollIntoView\(\{block:'center', inline:'center'\}\)/);
  assert.match(source, /document\.elementFromPoint\(x, y\)/);
  assert.match(source, /reason:'outside_viewport'/);
  assert.match(source, /reason:'covered'/);
  assert.match(source, /async function ensureMinimumViewport\(client, evaluate\)/);
  assert.match(source, /Emulation\.setDeviceMetricsOverride/);
  assert.match(source, /width, height, deviceScaleFactor: Number\(info\.dpr\) \|\| 1, mobile: false, screenWidth, screenHeight/);
  assert.match(source, /await ensureMinimumViewport\(client, evaluate\);/);
  assert.match(source, /const dragPoint = async \(sx, sy, ex, ey, steps = 10\) =>/);
  assert.match(source, /type: 'mousePressed', x: sx, y: sy, button: 'left', clickCount: 1, buttons: 1/);
  assert.match(source, /type: 'mouseMoved', x, y, button: 'left', buttons: 1/);
  assert.match(source, /type: 'mouseReleased', x: ex, y: ey, button: 'left', buttons: 0, clickCount: 1/);
  assert.match(source, /const selectAllText = async \(\) => \{\s*await dispatchKey\('a', 'KeyA', 65, 2\);/);
  assert.match(source, /const locator = elementExpr => domPointExpression\(elementExpr, true\);/);
  assert.match(source, /const setPublishBoxByClick = async \(kind, wanted\) =>/);
  assert.equal(source.includes('setPublishBoxDom'), false);
  assert.equal(/dispatchEvent\(new MouseEvent/.test(source), false);
  const commentFlow = source.slice(source.indexOf('async function runCommentFlow('), source.indexOf('async function runPostFlow('));
  const postFlow = source.slice(source.indexOf('async function runPostFlow('), source.indexOf('async function runReupFlow('));
  const reupFlow = source.slice(source.indexOf('async function runReupFlow('), source.indexOf('async function reupToolMate('));
  assert.equal(commentFlow.includes('.click()'), false);
  assert.equal(postFlow.includes('.click()'), false);
  // Reup keeps exactly one documented DOM fallback: clickPublishDom for an overlaying element (hittable=false).
  const reupClicks = reupFlow.match(/\.click\(\)/g) || [];
  assert.equal(reupClicks.length, 1);
  assert.match(reupFlow, /const clickPublishDom = \(\) => evaluate/);
  assert.match(reupFlow, /if \(readyBtn\.hittable === false\) \{\s*const domClicked = await clickPublishDom\(\);/);
  // Checkboxes and trim/crop drags are real CDP interactions, not DOM toggles/synthetic MouseEvents.
  assert.match(reupFlow, /await clickPoint\(box\.x, box\.y\);/);
  assert.match(reupFlow, /await dragPoint\(moved\.sx, moved\.sy, moved\.sx \+ dx, moved\.sy, 8\);/);
  assert.match(reupFlow, /await dragPoint\(corner\.sx, corner\.sy, corner\.sx \+ dx, corner\.sy \+ dy, 8\);/);
  // Text entry selects with real keyboard input and inserts once.
  assert.match(source, /await selectAllText\(\);\s*await client\.call\('Input\.insertText', \{text: pageName\}\);/);
  assert.match(source, /await selectAllText\(\);\s*await client\.call\('Input\.insertText', \{text: fullTitle\}\);/);
  assert.match(source, /await selectAllText\(\);\s*await client\.call\('Input\.insertText', \{text: task\.description\}\);/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  const helpDoc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'help.md'), 'utf8');
  const skillDoc = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(doc, /Common safe CDP input rule/);
  assert.match(doc, /Emulation\.setDeviceMetricsOverride/);
  assert.match(doc, /never use DOM input `\.click\(\)`/i);
  assert.match(helpDoc, /Thao tác an toàn/);
  assert.match(skillDoc, /Common safe CDP input rule:/);
  assert.match(readme, /Common safe CDP input rule in `\/tool-mate`/);
});

test('tool-mate link-reel waits 3s after each verified comment before continuing', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'rules.json'), 'utf8'));
  assert.equal(rules.linkPostCommentWaitMs, 3000);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /const LINK_POST_COMMENT_WAIT_MS = Number\.isFinite\(Number\(RULES\.linkPostCommentWaitMs\)\) \? Math\.max\(0, Number\(RULES\.linkPostCommentWaitMs\)\) : 3000;/);
  const commentFlow = source.slice(source.indexOf('async function runCommentFlow('), source.indexOf('async function runPostFlow('));
  assert.match(commentFlow, /const posted = await waitFor\('posted comment ' \+ task\.reelId,[\s\S]{0,4000}await sleep\(LINK_POST_COMMENT_WAIT_MS\);\s*\n\s*return \{ok: true, via: task\.via/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  const helpDoc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'help.md'), 'utf8');
  const skillDoc = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(doc, /linkPostCommentWaitMs` \(default \*\*3 seconds\*\*\) before navigating/);
  assert.match(helpDoc, /chờ 3 giây sau mỗi bình luận/);
  assert.match(skillDoc, /linkPostCommentWaitMs`, default 3s/);
  assert.match(readme, /wait 3s after each verified comment/);
});

test('tool-mate detects checkpoint 956/282 on profile open and returns checkpoint stop for automatic Via suspend', () => {
  for (const url of [
    'https://www.facebook.com/checkpoint/828288547642282/',
    'https://www.facebook.com/checkpoint/1501092823525956',
    'https://www.facebook.com/login/checkpoint/?next=https%3A%2F%2Fwww.facebook.com%2F',
    'https://m.facebook.com/checkpoint/123456282/',
  ]) {
    assert.equal(isCheckpointPage(url, ''), true, url);
  }
  for (const text of [
    'Chúng tôi đã khóa tài khoản của bạn',
    'We\'ve locked your account',
    'Vui lòng xác minh danh tính của bạn',
    'Please verify your identity',
    'Tài khoản của bạn đã bị tạm khóa',
    'Két sắt tím',
    'Mã lỗi 956',
    'Checkpoint 282',
  ]) {
    assert.equal(isCheckpointPage('https://www.facebook.com/', text), true, text);
  }
  assert.equal(isCheckpointPage('https://www.facebook.com/profile.php?id=123', 'Bình luận về bài viết này'), false);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-mate.js'), 'utf8');
  assert.match(source, /function checkpointRawResult\(tasks, error, extra = \{\}\)/);
  assert.match(source, /const entry = \{ok: false, code: 'CHECKPOINT', via, pageId: task\.pageId \|\| null, pageName: task\.pageName \|\| null, error: message\};/);
  assert.match(source, /stopped: \{reason: 'checkpoint', code: 'CHECKPOINT', via, pageId: entry\.pageId, pageName: entry\.pageName, message\}/);
  const commentFlow = source.slice(source.indexOf('async function runCommentFlow('), source.indexOf('async function runPostFlow('));
  assert.match(commentFlow, /try \{\s*\n\s*const currentInfo = await evaluate[\s\S]{0,2600}catch \(error\) \{\s*\n\s*if \(error\.code !== 'CHECKPOINT'\) throw error;\s*\n\s*client\.close\(\);\s*\n\s*return checkpointRawResult\(tasks, error, \{planRunId: plan\.reportRunId \|\| null\}\);/);
  const postFlow = source.slice(source.indexOf('async function runPostFlow('), source.indexOf('async function postToolMate('));
  assert.match(postFlow, /try \{\s*\n\s*await client\.call\('Page\.bringToFront'\)[\s\S]{0,700}catch \(error\) \{\s*\n\s*if \(error\.code !== 'CHECKPOINT'\) throw error;\s*\n\s*client\.close\(\);\s*\n\s*return checkpointRawResult\(tasks, error\);/);
  assert.equal(isFacebookViaFailure({code: 'CHECKPOINT'}), true);
  assert.match(source, /const VIA_STATUS_SUSPENDED = 'Tạm ngưng';/);
  assert.match(source, /const viaRows = rows\.filter\(row => trimmed\(row\.STT\) && normalizeNameKey\(trimmed\(row\.Via\)\) === wanted\);/);
  assert.match(source, /const targets = viaRows\.filter\(row => trimmed\(row\.Status\) !== VIA_STATUS_SUSPENDED\);/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'tool-mate.md'), 'utf8');
  assert.match(doc, /checkpoint \*\*956\/282\*\*/);
  assert.match(doc, /every row of that Via[^.]*`Tạm ngưng`/);
  assert.match(doc, /profile opens directly on a 956\/282 checkpoint/);
});
