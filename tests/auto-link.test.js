'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {maskSecret, missingColumns, missingViaColumns} = require('../scripts/doctor');
const {pageCommentLinkDecision, collectQualifyingUrls} = require('../scripts/url-rules');
const {readActiveReel} = require('../assets/link-code-reader');

const {
  parseCsv,
  csvToObjects,
  normalize,
  stripChapterPrefixes,
  matchViaPage,
  parseDocument,
  buildContent,
  hashPrompt,
  imageCachePath,
  readImageCache,
  generateImage,
  IMAGE_TIMEOUT_MS,
  buildLinkUpdatePayload,
  writeLinksViaWebhook,
} = require('../scripts/auto-link-publish');

test('csv parser keeps quoted commas and quotes', () => {
  const parsed = parseCsv('"STT","Title"\n"204","A, B ""quoted"""\n');
  assert.equal(parsed[1][1], 'A, B "quoted"');
  const objects = csvToObjects('"STT","Link Mới"\n"204",""\n');
  assert.equal(objects.length, 1);
  assert.equal(objects[0]['Link Mới'], '');
});

test('Via Page lookup uses normalized Name page and returns Id Story as Story STT', () => {
  const viaRows = [
    {STT: '53', Status: 'Đang làm', 'Id Story': '210', 'Name page': 'Michael Joan', Via: 'Nicole Mendez'},
    {STT: '54', Status: 'Đang làm', 'Id Story': '228', 'Name page': 'Nash Patricia', Via: 'Nicole Mendez'},
    {STT: '55', Status: 'Chưa làm', 'Id Story': '', 'Name page': 'Empty Story Page', Via: 'Nicole Mendez'},
    {STT: '56', Status: 'Đang làm', 'Id Story': '230', 'Name page': 'Dup Page', Via: 'Nicole Mendez'},
    {STT: '57', Status: 'Đang làm', 'Id Story': '231', 'Name page': 'Dup Page', Via: 'Nicole Mendez'},
    {STT: '58', Status: 'Đang làm', 'Id Story': 'abc', 'Name page': 'Bad Story Page', Via: 'Nicole Mendez'},
  ];
  assert.equal(normalize('  Nash Patricia  '), 'nash patricia');
  assert.equal(normalize('Đặng Thị Mỹ'), 'dang thi my');
  const matched = matchViaPage(viaRows, '  nash patricia ');
  assert.equal(matched.matched, true);
  assert.equal(matched.stt, '228');
  assert.equal(matched.idStory, '228');
  assert.equal(matched.viaRow, 3);
  assert.equal(matched.viaStt, '54');
  assert.equal(matched.status, 'Đang làm');
  assert.equal(matched.via, 'Nicole Mendez');
  assert.equal(matchViaPage(viaRows, 'Missing Page').reason, 'page_not_found');
  assert.equal(matchViaPage(viaRows, ' ').reason, 'empty_page_name');
  assert.equal(matchViaPage(viaRows, 'Empty Story Page').reason, 'missing_id_story');
  assert.equal(matchViaPage(viaRows, 'Dup Page').reason, 'multiple_via_rows');
  assert.equal(matchViaPage(viaRows, 'Bad Story Page').reason, 'invalid_id_story');
});

test('clean document yields one part per chapter', () => {
  const html = '<p>CHAPTER 1: One</p><p>Body one.</p><p>CHAPTER 2: Two</p><p>Body two.</p>';
  const parsed = parseDocument(html);
  assert.equal(parsed.parts.length, 2);
  assert.deepEqual(parsed.parts.map(p => p.number), [1, 2]);
  assert.equal(parsed.parts[1].body.length, 1);
  assert.equal(parsed.glued.length, 0);
});

test('heading glued after body text is reported with a repair step', () => {
  const html = '<p>CHAPTER 1: One</p><p>Body text ends here.CHAPTER 2: Two</p><p>Body two.</p>';
  const parsed = parseDocument(html);
  assert.equal(parsed.glued.length, 1);
  assert.equal(parsed.glued[0].reason, 'text_before_heading');
  assert.equal(parsed.glued[0].headingText, 'CHAPTER 2: Two');
  assert.deepEqual(parsed.steps, [{find: 'CHAPTER 2: Two', collapse: 'start'}]);
});

test('heading with body text after the title is reported with an end step', () => {
  const html = '<p>CHAPTER 1: One First sentence follows on the same paragraph. Then it keeps going with more words.</p>';
  const parsed = parseDocument(html);
  assert.equal(parsed.glued.length, 1);
  assert.equal(parsed.glued[0].reason, 'text_after_title');
  assert.deepEqual(parsed.steps, [{find: 'CHAPTER 1: One First sentence follows on the same paragraph.', collapse: 'end'}]);
});

test('a question title stays a clean heading', () => {
  const parsed = parseDocument('<p>CHAPTER 5: Want Help?</p><p>Body.</p>');
  assert.equal(parsed.glued.length, 0);
  assert.equal(parsed.parts.length, 1);
  assert.equal(parsed.parts[0].title, 'Want Help?');
});

test('duplicate CHAPTER and PART prefixes collapse to the title only', () => {
  const parsed = parseDocument('<p>CHAPTER 3: PART 3: Three Days of Entitlement</p><p>Body.</p>');
  assert.equal(parsed.parts.length, 1);
  assert.equal(parsed.parts[0].number, 3);
  assert.equal(parsed.parts[0].title, 'Three Days of Entitlement');
  const partOnly = parseDocument('<p>PART 4: The Room I Kept</p><p>Body.</p>');
  assert.equal(partOnly.parts[0].title, 'The Room I Kept');
  assert.equal(partOnly.parts[0].number, 4);
  const chapterOnly = parseDocument('<p>CHAPTER 5 - The Room I Kept</p><p>Body.</p>');
  assert.equal(chapterOnly.parts[0].title, 'The Room I Kept');
});

test('built content never repeats the PART prefix', () => {
  const parsed = parseDocument('<p>CHAPTER 2: PART 2: The Suitcases</p><p>Body.</p>');
  const content = buildContent(parsed.parts);
  assert.equal(content.split('\n')[0], '<p>PART 2 - The Suitcases</p>');
});

test('doctor masks secrets and reports missing sheet columns', () => {
  assert.equal(maskSecret('1|abcdefghijklmnop'), '1|ab' + '*'.repeat(10) + 'mnop');
  assert.equal(maskSecret('short'), '*****');
  assert.deepEqual(missingColumns(['STT', 'Title', 'Full story', 'Prompt image', 'Link Mới']), []);
  assert.deepEqual(missingColumns(['STT', 'Title']), ['Full story', 'Prompt image', 'Link Mới']);
  assert.deepEqual(missingViaColumns(['STT', 'Status', 'Id Story', 'Name page', 'Via']), []);
  assert.deepEqual(missingViaColumns(['STT', 'Name page']), ['Status', 'Id Story', 'Via']);
});

test('prompt hash is stable and separates different prompts', () => {
  assert.equal(hashPrompt('same prompt'), hashPrompt('same prompt'));
  assert.notEqual(hashPrompt('prompt a'), hashPrompt('prompt b'));
  assert.match(hashPrompt('x'), /^[0-9a-f]{32}$/);
});

test('cover image uses one synchronous /api/image.php POST with 180s timeout and never auto-retries', async () => {
  assert.equal(IMAGE_TIMEOUT_MS, 180000);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'auto-link-publish.js'), 'utf8');
  assert.equal(source.includes('async: true'), false);
  assert.equal(/awaitImageJob|startImageJob|rememberImageJob/.test(source), false);
  assert.match(source, /Exactly one POST per publish attempt: never auto-retry/);
  assert.match(source, /stalePendingJob = entry\.job/);
  assert.match(source, /if \(stalePendingJob\) \{/);
  assert.match(source, /không tự tạo ảnh mới để tránh tính phí 2 lần/);
  assert.match(source, /body: JSON\.stringify\(\{prompt, aspect_ratio: '16:9', resolution: '1k'\}\)/);
  assert.match(source, /if \(result\.status === 200 && result\.body && typeof result\.body\.url === 'string' && result\.body\.url\) return result\.body\.url;/);
  assert.match(source, /context\.imageCache\[String\(stt\)\] = \{promptHash, url: imageUrl, at: new Date\(\)\.toISOString\(\)\};/);
  const doctorSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'doctor.js'), 'utf8');
  assert.match(doctorSource, /body: JSON\.stringify\(\{prompt: 'Doctor probe: a plain white cup on a wooden table, daylight', aspect_ratio: '16:9', resolution: '1k'\}\)/);
  assert.equal(doctorSource.includes('async: true, job'), false);
  const originalFetch = global.fetch;
  try {
    let successCalls = 0;
    const seen = [];
    global.fetch = async (url, options) => {
      successCalls += 1;
      seen.push({url: String(url), method: options.method, headers: options.headers, body: JSON.parse(options.body)});
      return {status: 200, text: async () => JSON.stringify({url: 'https://files.example/cover.png'})};
    };
    const imageUrl = await generateImage('ldk02', 'k'.repeat(64), 'prompt text');
    assert.equal(imageUrl, 'https://files.example/cover.png');
    assert.equal(successCalls, 1);
    assert.equal(seen[0].method, 'POST');
    assert.match(seen[0].url, /\/api\/image\.php\?profile=ldk02$/);
    assert.equal(seen[0].headers['X-FB-Profile-Key'], 'k'.repeat(64));
    assert.equal(seen[0].body.prompt, 'prompt text');
    assert.equal(seen[0].body.aspect_ratio, '16:9');
    assert.equal(seen[0].body.resolution, '1k');
    assert.equal('async' in seen[0].body, false);
    assert.equal('job' in seen[0].body, false);
    let failCalls = 0;
    global.fetch = async () => {
      failCalls += 1;
      return {status: 502, text: async () => JSON.stringify({status: 'image_failed', upstreamStatus: 502})};
    };
    await assert.rejects(() => generateImage('ldk02', 'k'.repeat(64), 'x'), /Image failed \(HTTP 502, image_failed, upstream 502\)/);
    assert.equal(failCalls, 1);
    let noRetryCalls = 0;
    global.fetch = async () => {
      noRetryCalls += 1;
      return {status: 409, text: async () => JSON.stringify({status: 'image_key_missing'})};
    };
    await assert.rejects(() => generateImage('ldk02', 'k'.repeat(64), 'x'), /Image failed \(HTTP 409, image_key_missing\)/);
    assert.equal(noRetryCalls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('image cache reads saved entries and tolerates a missing file', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-image-cache-'));
  try {
    assert.deepEqual(readImageCache(directory), {});
    fs.writeFileSync(imageCachePath(directory), JSON.stringify({'204': {promptHash: 'abc', url: 'https://files.example/a.png'}}));
    assert.equal(readImageCache(directory)['204'].url, 'https://files.example/a.png');
    fs.writeFileSync(imageCachePath(directory), 'not json');
    assert.deepEqual(readImageCache(directory), {});
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('content uses PART headings and escapes markup', () => {
  const content = buildContent([{number: 1, title: 'A & B', body: ['<script>', 'Plain']}]);
  assert.equal(content.split('\n')[0], '<p>PART 1 - A &amp; B</p>');
  assert.equal(content.split('\n')[1], '<p>&lt;script&gt;</p>');
});

test('auto-link shared Apps Script webhook writes Link Mới, protects existing links and verifies gviz', async () => {
  assert.deepEqual(buildLinkUpdatePayload('Story', [{stt: '204', link: 'https://storyify.example/2'}]), {
    action: 'update_links',
    sheet: 'Story',
    links: [{stt: '204', link: 'https://storyify.example/2'}],
  });
  let received = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/exec') {
        received = JSON.parse(body || '{}');
        res.writeHead(302, {Location: '/echo/result'});
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/echo/result') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          ok: false,
          results: [
            {stt: '204', ok: true, row: 205, link: received.links[0].link},
            {stt: '306', ok: false, error: 'link_present', current: 'https://manual.example/keep', row: 307},
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const webhookUrl = 'http://127.0.0.1:' + server.address().port + '/exec';
  try {
    const written = await writeLinksViaWebhook({sheetName: 'Story', sheetId: 'sheet', sheetWebhook: 'ignored', sheetSecret: 'ignored'}, [
      {stt: '204', link: 'https://storyify.example/part-2-204'},
      {stt: '306', link: 'https://storyify.example/part-2-306'},
    ], {
      webhookUrl,
      secret: 'secret-12345',
      retries: 0,
      verifyLinks: async () => new Map([['204', 'https://storyify.example/part-2-204']]),
    });
    assert.equal(received.action, 'update_links');
    assert.equal(received.sheet, 'Story');
    assert.equal(received.secret, 'secret-12345');
    assert.deepEqual(received.links, [
      {stt: '204', link: 'https://storyify.example/part-2-204'},
      {stt: '306', link: 'https://storyify.example/part-2-306'},
    ]);
    assert.equal(written.mode, 'apps-script');
    assert.equal(written.ok, false);
    assert.equal(written.results[0].ok, true);
    assert.equal(written.results[0].verified, true);
    assert.equal(written.results[1].ok, false);
    assert.equal(written.results[1].code, 'LINK_UPDATE_LINK_PRESENT');
    assert.match(written.errors[0].error, /not overwritten/);

    const verifyFailed = await writeLinksViaWebhook({sheetName: 'Story', sheetId: 'sheet', sheetWebhook: 'ignored', sheetSecret: 'ignored'}, [
      {stt: '204', link: 'https://storyify.example/part-2-204'},
    ], {
      webhookUrl,
      secret: 'secret-12345',
      retries: 0,
      verifyLinks: async () => new Map([['204', 'https://different.example/x']]),
    });
    assert.equal(verifyFailed.ok, false);
    assert.equal(verifyFailed.errors[0].code, 'LINK_UPDATE_VERIFY_FAILED');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

const linkReaderSource = fs.readFileSync(path.join(__dirname, '../assets/link-code-reader.js'), 'utf8');
const linkRunnerSource = fs.readFileSync(path.join(__dirname, '../assets/link-code-runner.js'), 'utf8');
const urlRulesSourceForRunner = fs.readFileSync(path.join(__dirname, '../scripts/url-rules.js'), 'utf8');

test('link rules ignore file names and Vietnamese abbreviations while keeping real URLs', () => {
  for (const text of ['Mình ở TP.HCM nha', 'TP.HN nhé', 'file image.png nhé', 'video.mp4', 'U.S.A', 'e.g. test', 'phiên bản 2.0']) {
    assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text, hasSeeMore: true}), {action: 'expand'}, text);
    assert.deepEqual(collectQualifyingUrls({text}), [], text);
  }
  for (const text of ['example.com/deal', 'shop.tiktok.com/x', 'bit.ly/abc', 'Xem www.example.com', 'Link: https://exam…']) {
    assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text, hasSeeMore: false}), {action: 'linked'}, text);
  }
  assert.deepEqual(pageCommentLinkDecision({
    authorQualified: true,
    text: 'NEXT PART 2 https://l.facebook.com/l.php?u=https://thelefamily.thenineagency.com/stories/part-2',
    anchors: ['https://l.facebook.com/l.php?u=https%3A%2F%2Fthelefamily.thenineagency.com%2Fstories%2Fpart-2'],
    hasSeeMore: false,
    currentReelUrl: 'https://www.facebook.com/reel/1760781692287194'
  }), {action: 'linked'});
  for (const text of [
    'https://www.facebook.com/reel/1760781692287194/?comment_id=123&__tn__=R',
    'https://www.facebook.com/reels/1760781692287194/?comment_id=123',
    'https://www.facebook.com/video/1760781692287194/'
  ]) {
    assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text, hasSeeMore: false, currentReelUrl: 'https://www.facebook.com/reel/1760781692287194'}), {action: 'continue'}, text);
    assert.deepEqual(collectQualifyingUrls({text, currentReelUrl: 'https://www.facebook.com/reel/1760781692287194'}), [], text);
  }
  assert.deepEqual(pageCommentLinkDecision({authorQualified: true, text: 'https://www.facebook.com/reel/1760781692287195/?comment_id=123', hasSeeMore: false, currentReelUrl: 'https://www.facebook.com/reel/1760781692287194'}), {action: 'linked'});
  assert.deepEqual(collectQualifyingUrls({
    text: 'NEXT PART 2 https://l.facebook.com/l.php?u=https://thelefamily.thenineagency.com/stories/part-2',
    anchors: ['https://l.facebook.com/l.php?u=https%3A%2F%2Fthelefamily.thenineagency.com%2Fstories%2Fpart-2'],
    currentReelUrl: 'https://www.facebook.com/reel/1760781692287194'
  }), ['https://thelefamily.thenineagency.com/stories/part-2']);
  assert.equal(typeof readActiveReel, 'function');
  assert.match(linkReaderSource, /function readActiveReel\(args\)/);
  assert.match(linkReaderSource, /moreLoaded/); assert.match(linkReaderSource, /hasAuthorBadge/);
  assert.match(linkRunnerSource, /assets\/link-code-reader\.js/);
  assert.match(linkRunnerSource, /scripts\/url-rules\.js/);
  for (const token of ['__FB_TOOL_TAB_IDS_JSON__', '__FB_TOOL_CANDIDATES_JSON__', '__FB_TOOL_CHECKPOINT_JSON__', '__FB_TOOL_RULES_JSON__']) {
    assert.ok(linkRunnerSource.includes(token), token);
  }
});

function linkState(overrides = {}) {
  return {
    url: 'https://www.facebook.com/reel/1760781692287194',
    observedAt: '2026-12-20T00:00:00.000Z',
    documentReady: 'complete',
    reelId: '1760781692287194',
    pageId: '61597064895559',
    pageName: 'Espinal Echevarriaky',
    expectedReelId: '1760781692287194',
    expectedPageId: '61597064895559',
    identityMismatch: false,
    reelIdentityMismatch: false,
    pageIdentityMismatch: false,
    unavailableMessage: '',
    pageUnavailableMessage: '',
    accessBlockMessage: '',
    checkpointMessage: '',
    commentControl: {found: true, loaded: true, count: 257, countText: '257', text: '257', ariaLabel: 'Bình luận, 257 bình luận'},
    commentPanel: {
      open: true, loaded: true, loading: false, busy: false, emptyState: false, articleCount: 0, comments: [],
      hasMoreComments: false, moreControlText: '', moreLoaded: null, moreTotal: null, sortControlText: ''
    },
    ...overrides
  };
}
function linkComment(overrides = {}) {
  return {
    index: 0,
    id: '1523524863206852',
    commentId: '1523524863206852',
    authorName: 'Espinal Echevarriaky',
    authorId: '61597064895559',
    authorProfileUrl: 'https://www.facebook.com/profile.php?id=61597064895559&comment_id=Y29tbWVudDox',
    authorLinkTexts: ['Espinal Echevarriaky'],
    hasAuthorBadge: true,
    text: 'NEXT PART 2 https://l.facebook.com/l.php?u=https://thelefamily.thenineagency.com/stories/part-2',
    anchors: ['https://l.facebook.com/l.php?u=https%3A%2F%2Fthelefamily.thenineagency.com%2Fstories%2Fpart-2'],
    hasSeeMore: false,
    seeMoreLabel: '',
    ariaLabel: 'Bình luận dưới tên Espinal Echevarriaky vào 2 ngày trước',
    ...overrides
  };
}
const referenceCandidate = {
  pageId: '61597064895559',
  pageName: 'Espinal Echevarriaky',
  pageUrl: 'https://www.facebook.com/profile.php?id=61597064895559',
  reelId: '1760781692287194',
  reelUrl: 'https://www.facebook.com/reel/1760781692287194'
};
const linkTestRules = {
  maxPageWorkers: 2, uiPollIntervalMs: 10, commentRenderTimeoutMs: 250,
  linkActionPauseMs: 300, linkBlockBackoffMs: 0, linkRunnerBatchReels: 8
};

function parseScriptArgs(script, marker) {
  const start = script.lastIndexOf(marker);
  assert.ok(start >= 0, 'missing ' + marker);
  const from = start + marker.length;
  const end = script.indexOf(');\n})()', from);
  assert.ok(end > from, 'missing script end for ' + marker);
  return JSON.parse(script.slice(from, end));
}
function createLinkMock({statesByReel, findResponses = {}, tabs = ['tab-fb']}) {
  const calls = [];
  const counters = new Map();
  const browser = {
    wait: async params => {
      calls.push({method: 'wait', ...params});
      return {met: true};
    },
    navigate: async params => {
      calls.push({method: 'navigate', ...params});
      return {id: params.tabID, url: params.url, title: 'Facebook', loading: false, canGoBack: true, canGoForward: false, generation: 1};
    },
    find: async params => {
      calls.push({method: 'find', ...params});
      const response = typeof findResponses === 'function' ? findResponses(params) : findResponses[params.query];
      return response || {content: '', truncated: false};
    },
    click: async params => {
      calls.push({method: 'click', ...params});
      return {id: params.tabID};
    },
    evaluate: async ({tabID, script}) => {
      if (script.includes('pageCommentLinkDecision(')) {
        const args = parseScriptArgs(script, 'return pageCommentLinkDecision(');
        calls.push({method: 'decision', tabID, args});
        return {value: pageCommentLinkDecision(args)};
      }
      if (script.includes('readActiveReel(')) {
        const args = parseScriptArgs(script, 'return readActiveReel(');
        const key = tabID + ':' + args.reelId;
        const fixture = statesByReel[key] ?? statesByReel[args.reelId];
        assert.ok(fixture, 'missing reader fixture for ' + key);
        const list = Array.isArray(fixture) ? fixture : [fixture];
        const count = counters.get(key) || 0;
        counters.set(key, count + 1);
        const next = list[Math.min(count, list.length - 1)];
        calls.push({method: 'read', tabID, args, sequence: count});
        return {value: typeof next === 'function' ? next(args, count) : next};
      }
      throw new Error('Unexpected evaluate script');
    }
  };
  return {browser, calls, counters};
}
function loadLinkRunner(values) {
  let code = linkRunnerSource;
  const replacements = {
    TAB_IDS_JSON: values.tabs || ['tab-fb'],
    CANDIDATES_JSON: values.candidates,
    CHECKPOINT_JSON: values.checkpoint ?? null,
    RULES_JSON: values.rules || linkTestRules
  };
  for (const [token, value] of Object.entries(replacements)) code = code.split('__FB_TOOL_' + token + '__').join(JSON.stringify(value));
  assert.doesNotMatch(code, /__FB_TOOL_[A-Z_]+__/);
  return new (Object.getPrototypeOf(async function () {}).constructor)('tools', 'fetch', code);
}
async function runLinkRunner(values, mock) {
  const fetchCalls = [];
  const fakeFetch = async url => {
    fetchCalls.push(url);
    if (url.includes('link-code-reader.js')) return {ok: true, status: 200, text: async () => linkReaderSource};
    if (url.includes('url-rules.js')) return {ok: true, status: 200, text: async () => urlRulesSourceForRunner};
    return {ok: false, status: 404, text: async () => ''};
  };
  const out = await loadLinkRunner(values)({browser: mock.browser}, fakeFetch);
  return {out, fetchCalls};
}

test('link Code Mode runner resolves the reference Page comment immediately with packaged reader and URL rules', async () => {
  const comment = linkComment();
  const state = linkState({commentPanel: {
    open: true, loaded: true, loading: false, busy: false, emptyState: false, articleCount: 1, comments: [comment],
    hasMoreComments: true, moreControlText: 'Xem thêm bình luận', moreLoaded: 1, moreTotal: 2, sortControlText: ''
  }});
  const mock = createLinkMock({statesByReel: {'1760781692287194': state}});
  const {out, fetchCalls} = await runLinkRunner({candidates: [referenceCandidate]}, mock);
  assert.equal(out.ok, true);
  assert.equal(out.stopped, null);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].result, 'linked');
  assert.equal(out.results[0].method, 'visible');
  assert.equal(out.results[0].commentId, '1523524863206852');
  assert.equal(out.results[0].batchCount, 1);
  assert.equal(out.results[0].commentsScanned, 1);
  assert.equal(out.summary.workerCount, 1);
  assert.equal(out.summary.linkedThisCall, 1);
  assert.equal(out.summary.hasMore, false);
  assert.equal(out.checkpoint.schema, 'fb_tool_link_checkpoint');
  assert.equal(out.checkpoint.command, '/auto-update-link');
  assert.equal(out.checkpoint.resolved.length, 1);
  assert.match(fetchCalls[0], /raw\.githubusercontent\.com.*assets\/link-code-reader\.js/);
  assert.ok(fetchCalls.some(url => url.includes('scripts/url-rules.js')));
  const waitIndex = mock.calls.findIndex(call => call.method === 'wait' && call.delayMs === 300);
  const navigateIndex = mock.calls.findIndex(call => call.method === 'navigate');
  assert.ok(waitIndex >= 0 && navigateIndex > waitIndex);
  assert.equal(mock.calls.some(call => call.method === 'click' || call.method === 'find'), false);
});

test('link Code Mode runner expands a qualified See more comment once and resolves linked', async () => {
  const first = linkState({commentPanel: {
    open: true, loaded: true, loading: false, busy: false, emptyState: false, articleCount: 1,
    comments: [linkComment({text: 'Read the hidden part', anchors: [], hasSeeMore: true, seeMoreLabel: 'Xem thêm'})],
    hasMoreComments: false, moreControlText: '', moreLoaded: null, moreTotal: null, sortControlText: ''
  }});
  const second = linkState({commentPanel: {
    open: true, loaded: true, loading: false, busy: false, emptyState: false, articleCount: 1,
    comments: [linkComment({text: 'Read the hidden part https://example.com/story', anchors: ['https://example.com/story'], hasSeeMore: false, seeMoreLabel: ''})],
    hasMoreComments: false, moreControlText: '', moreLoaded: null, moreTotal: null, sortControlText: ''
  }});
  const mock = createLinkMock({
    statesByReel: {'1760781692287194': [first, first, second]},
    findResponses: {'Xem thêm': {content: '@e77 [button] "Xem thêm" in heading "Bình luận"\n', truncated: false}}
  });
  const {out} = await runLinkRunner({candidates: [referenceCandidate]}, mock);
  assert.equal(out.ok, true);
  assert.equal(out.results[0].result, 'linked');
  assert.equal(out.results[0].method, 'expanded');
  assert.equal(out.results[0].expandedCount, 1);
  const clicks = mock.calls.filter(call => call.method === 'click');
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0].ref, 'e77');
  assert.equal(mock.calls.filter(call => call.method === 'navigate').length, 1);
});

test('link Code Mode runner handles explicit zero comments, page unavailable, and access blocks safely', async () => {
  const zeroState = linkState({
    commentControl: {found: true, loaded: true, count: 0, countText: '0', text: '', ariaLabel: 'Bình luận'},
    commentPanel: {open: false, loaded: false, loading: false, busy: false, emptyState: false, articleCount: 0, comments: [], hasMoreComments: false, moreControlText: '', moreLoaded: null, moreTotal: null, sortControlText: ''}
  });
  const zeroMock = createLinkMock({statesByReel: {'1760781692287194': zeroState}});
  const zero = await runLinkRunner({candidates: [referenceCandidate]}, zeroMock);
  assert.equal(zero.out.ok, true);
  assert.equal(zero.out.results[0].result, 'preserved');
  assert.equal(zero.out.results[0].method, 'zero-comments');
  assert.equal(zeroMock.calls.filter(call => call.method === 'read').length, 2);
  assert.equal(zeroMock.calls.some(call => call.method === 'click' || call.method === 'find'), false);

  const unavailable = linkState({unavailableMessage: 'Bạn hiện không xem được nội dung này'});
  const unavailableMock = createLinkMock({statesByReel: {'1760781692287194': unavailable}});
  const skipped = await runLinkRunner({candidates: [referenceCandidate]}, unavailableMock);
  assert.equal(skipped.out.ok, true);
  assert.deepEqual(skipped.out.results, []);
  assert.equal(skipped.out.pageErrors.length, 1);
  assert.equal(skipped.out.pageErrors[0].command, '/auto-update-link');
  assert.equal(skipped.out.pageErrors[0].pageId, '61597064895559');
  assert.equal(skipped.out.pageErrors[0].reelId, '1760781692287194');
  assert.equal(skipped.out.pageErrors[0].message, 'Bạn hiện không xem được nội dung này');
  assert.equal(skipped.out.checkpoint.blockedPages.length, 1);
  assert.equal(skipped.out.summary.hasMore, false);
  assert.equal(skipped.out.summary.skippedPageCount, 1);

  const blockState = linkState({accessBlockMessage: 'Bạn tạm thời bị chặn'});
  const blockMock = createLinkMock({statesByReel: {'1760781692287194': blockState}});
  const blocked = await runLinkRunner({candidates: [referenceCandidate]}, blockMock);
  assert.equal(blocked.out.ok, false);
  assert.equal(blocked.out.stopped.code, 'ACCESS_BLOCK');
  assert.deepEqual(blocked.out.results, []);
  assert.equal(blocked.out.checkpoint.resolved.length, 0);
  assert.equal(blocked.out.summary.pendingCount, 1);
  assert.equal(blocked.out.summary.hasMore, true);
});

test('link Code Mode runner opens closed comments once and avoids a redundant post-open read', async () => {
  const closed = linkState({
    commentPanel: {open: false, loaded: false, loading: false, busy: false, emptyState: false, articleCount: 0, comments: [], hasMoreComments: false, moreControlText: '', moreLoaded: null, moreTotal: null, sortControlText: ''}
  });
  const open = linkState({commentPanel: {
    open: true, loaded: true, loading: false, busy: false, emptyState: false, articleCount: 1, comments: [linkComment()],
    hasMoreComments: true, moreControlText: 'Xem thêm bình luận', moreLoaded: 1, moreTotal: 2, sortControlText: ''
  }});
  const mock = createLinkMock({
    statesByReel: {'1760781692287194': [closed, open]},
    findResponses: {'Bình luận, 257 bình luận': {content: '@e99 [button] "Bình luận, 257 bình luận" expanded=false\n', truncated: false}}
  });
  const {out} = await runLinkRunner({candidates: [referenceCandidate]}, mock);
  assert.equal(out.ok, true);
  assert.equal(out.results[0].result, 'linked');
  const clicks = mock.calls.filter(call => call.method === 'click');
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0].ref, 'e99');
  assert.equal(mock.calls.filter(call => call.method === 'read').length, 2);
  const clickIndex = mock.calls.findIndex(call => call.method === 'click');
  assert.equal(mock.calls.slice(0, clickIndex).reverse().find(call => call.method === 'wait' && call.delayMs === 300)?.delayMs, 300);
});

test('link Code Mode runner bounds each call and resumes from checkpoint without rescanning', async () => {
  const comments = [
    linkComment({id: '1', commentId: '1', authorId: '61597064895559', authorName: 'Espinal Echevarriaky'}),
    linkComment({id: '2', commentId: '2', authorId: '61597064895559', authorName: 'Espinal Echevarriaky'})
  ];
  const candidates = [
    referenceCandidate,
    {...referenceCandidate, reelId: '1760781692287195', reelUrl: 'https://www.facebook.com/reel/1760781692287195'}
  ];
  const stateFor = (reelId, index) => linkState({
    reelId,
    expectedReelId: reelId,
    url: 'https://www.facebook.com/reel/' + reelId,
    commentPanel: {open: true, loaded: true, loading: false, busy: false, emptyState: false, articleCount: 1, comments: [comments[index]], hasMoreComments: false, moreControlText: '', moreLoaded: null, moreTotal: null, sortControlText: ''}
  });
  const mock1 = createLinkMock({statesByReel: {
    '1760781692287194': stateFor('1760781692287194', 0),
    '1760781692287195': stateFor('1760781692287195', 1)
  }});
  const first = await runLinkRunner({candidates, rules: {...linkTestRules, linkRunnerBatchReels: 1}}, mock1);
  assert.equal(first.out.ok, true);
  assert.equal(first.out.results.length, 1);
  assert.equal(first.out.results[0].reelId, '1760781692287194');
  assert.equal(first.out.summary.hasMore, true);
  assert.equal(first.out.summary.pendingCount, 1);
  assert.equal(first.out.checkpoint.resolved.length, 1);
  assert.equal(mock1.calls.filter(call => call.method === 'navigate').length, 1);

  const mock2 = createLinkMock({statesByReel: {
    '1760781692287194': stateFor('1760781692287194', 0),
    '1760781692287195': stateFor('1760781692287195', 1)
  }});
  const second = await runLinkRunner({candidates, checkpoint: first.out.checkpoint, rules: {...linkTestRules, linkRunnerBatchReels: 1}}, mock2);
  assert.equal(second.out.ok, true);
  assert.equal(second.out.results.length, 1);
  assert.equal(second.out.results[0].reelId, '1760781692287195');
  assert.equal(second.out.checkpoint.resolved.length, 2);
  assert.equal(second.out.summary.hasMore, false);
  assert.equal(second.out.summary.pendingCount, 0);
  assert.equal(mock2.calls.some(call => call.method === 'read' && call.args.reelId === '1760781692287194'), false);
  assert.equal(mock2.calls.filter(call => call.method === 'navigate').length, 1);
});

test('auto-update-link direct conversion selects stored ☣️ by all/Page/Reel and updates only Linked', () => {
  const {selectDirectLinkTargets, buildDirectLinkCandidate, countLinkedMarkers} = require('../scripts/auto-link-direct');
  const state = {
    schema: 'facebook_reel_stats',
    current: {
      pageOrder: ['p1', 'p2'],
      pages: {
        p1: {name: 'Nguyễn Vy', reelOrder: ['111', '222', '333'], reels: {
          '111': {id: '111', url: 'https://www.facebook.com/reel/111', linked: '☣️'},
          '222': {id: '222', url: 'https://www.facebook.com/reel/222', linked: '✅'},
          '333': {id: '333', url: 'https://www.facebook.com/reel/333', linked: '❌'},
        }},
        p2: {name: 'Chloé Fernandez', reelOrder: ['444', '555'], reels: {
          '444': {id: '444', url: 'https://www.facebook.com/reel/444', linked: '☣️'},
          '555': {id: '555', url: 'https://www.facebook.com/reel/555', linked: '☣️'},
        }},
      },
    },
  };
  assert.deepEqual(selectDirectLinkTargets(state, {all: true}).map(item => item.reelId), ['111', '444', '555']);
  assert.deepEqual(selectDirectLinkTargets(state, {pages: ['nguyen vy']}).map(item => item.reelId), ['111']);
  assert.deepEqual(selectDirectLinkTargets(state, {pages: ['chloe fernandez']}).map(item => item.reelId), ['444', '555']);
  assert.deepEqual(selectDirectLinkTargets(state, {pageIds: ['p1']}).map(item => item.reelId), ['111']);
  assert.deepEqual(selectDirectLinkTargets(state, {reelIds: ['555', '222']}).map(item => item.reelId), ['555']);
  assert.throws(() => selectDirectLinkTargets(state, {}), /Specify --all or at least one/);
  const built = buildDirectLinkCandidate(state, {all: true});
  assert.equal(built.updated, 3);
  assert.equal(built.candidate.current.pages.p1.reels['111'].linked, '✅');
  assert.equal(built.candidate.current.pages.p1.reels['222'].linked, '✅');
  assert.equal(built.candidate.current.pages.p1.reels['333'].linked, '❌');
  assert.equal(built.candidate.current.pages.p2.reels['444'].linked, '✅');
  assert.equal(built.candidate.current.pages.p2.reels['555'].linked, '✅');
  assert.equal(state.current.pages.p1.reels['111'].linked, '☣️');
  assert.deepEqual(countLinkedMarkers(built.candidate), {'✅': 4, '☣️': 0, '❌': 1});
  const partial = buildDirectLinkCandidate(state, {pages: ['Nguyễn Vy']});
  assert.equal(partial.updated, 1);
  assert.equal(partial.candidate.current.pages.p1.reels['111'].linked, '✅');
  assert.equal(partial.candidate.current.pages.p2.reels['444'].linked, '☣️');
  assert.equal(partial.candidate.current.pages.p2.reels['555'].linked, '☣️');
  assert.deepEqual(countLinkedMarkers(partial.candidate), {'✅': 2, '☣️': 2, '❌': 1});
  const doc = fs.readFileSync(path.join(__dirname, '..', 'slash', 'auto-update-link.md'), 'utf8');
  assert.match(doc, /Direct conversion exception/);
  assert.match(doc, /Direct ☣️ → ✅ conversion \(user-requested\)/);
  assert.match(doc, /skip the browser completely/);
  assert.match(doc, /scripts\/auto-link-direct\.js/);
  assert.match(doc, /--publish --json/);
});

test('post-reel and stats auto-link handle Facebook forced account switch automatically', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const toolMate = fs.readFileSync(path.join(root, 'scripts', 'tool-mate.js'), 'utf8');
  const statsRunner = fs.readFileSync(path.join(root, 'assets', 'stats-code-runner.js'), 'utf8');
  const toolDoc = fs.readFileSync(path.join(root, 'slash', 'tool-mate.md'), 'utf8');
  const statsDoc = fs.readFileSync(path.join(root, 'slash', 'stats-fanpage.md'), 'utf8');
  const runnerDoc = fs.readFileSync(path.join(root, 'references', 'stats-code-mode-runner.md'), 'utf8');
  assert.match(toolMate, /clearForcedAccountSwitch/);
  assert.match(toolMate, /forced_account_switch/);
  assert.match(toolMate, /Chuyển tài khoản\|Switch account/);
  assert.match(toolMate, /Tiếp tục\|Continue/);
  assert.match(toolMate, /await clearForcedAccountSwitch\(\);/);
  assert.match(statsRunner, /handleForcedAccountSwitch/);
  assert.match(statsRunner, /forced_account_switch/);
  assert.match(statsRunner, /Chuyển tài khoản\|Switch account/);
  assert.match(statsRunner, /Tiếp tục\|Continue/);
  assert.match(statsRunner, /tools\.browser\.click\(\{tabID, ref: items\[0\]\.ref\}\)/);
  assert.match(statsRunner, /if \(await handleForcedAccountSwitch\(tabID\)\) \{\s*await tools\.browser\.navigate/);
  assert.match(toolDoc, /forced_account_switch/);
  assert.match(toolDoc, /not a checkpoint or Via failure/);
  assert.match(statsDoc, /Forced account switch page/);
  assert.match(statsDoc, /mode: auto-link/);
  assert.match(runnerDoc, /forced_account_switch/);
});

test('common page-switch settle rule waits 1.5s after successful Page switch/open', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const rules = JSON.parse(fs.readFileSync(path.join(root, 'config', 'rules.json'), 'utf8'));
  assert.equal(rules.pageSwitchSettleMs, 1500);
  const toolMate = fs.readFileSync(path.join(root, 'scripts', 'tool-mate.js'), 'utf8');
  const statsRunner = fs.readFileSync(path.join(root, 'assets', 'stats-code-runner.js'), 'utf8');
  assert.match(toolMate, /const PAGE_SWITCH_SETTLE_MS = Number\.isFinite\(Number\(RULES\.pageSwitchSettleMs\)\)/);
  assert.equal((toolMate.match(/await sleep\(PAGE_SWITCH_SETTLE_MS\);/g) || []).length, 3);
  assert.match(toolMate, /await assertPageSafe\('business recovery ' \+ task\.pageName\);\s*await sleep\(PAGE_SWITCH_SETTLE_MS\);/);
  assert.match(toolMate, /await waitFor\('page context switch dialog close'[\s\S]{0,160}await sleep\(350\);\s*await sleep\(PAGE_SWITCH_SETTLE_MS\);/);
  assert.match(toolMate, /await assertPageSafe\('business ' \+ task\.pageName\);\s*await sleep\(PAGE_SWITCH_SETTLE_MS\);/);
  assert.match(statsRunner, /pageSwitchSettleMs: 1500/);
  assert.match(statsRunner, /const pageSwitchSettleMs = Number\.isFinite\(Number\(rules\.pageSwitchSettleMs\)\)/);
  assert.match(statsRunner, /await tools\.browser\.wait\(\{tabID, selector: '\[role="main"\]', timeout: gridWaitMs\}\);\s*await pause\(tabID, pageSwitchSettleMs\);\s*let snap = await readPage/);
  const toolDoc = fs.readFileSync(path.join(root, 'slash', 'tool-mate.md'), 'utf8');
  const statsDoc = fs.readFileSync(path.join(root, 'slash', 'stats-fanpage.md'), 'utf8');
  const skillDoc = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8');
  assert.match(toolDoc, /Common Page-switch settle rule \(all modes that switch\/open a Page\)/);
  assert.match(toolDoc, /pageSwitchSettleMs` \(default \*\*1\.5 seconds\*\*\)/);
  assert.match(statsDoc, /Page-switch settle:/);
  assert.match(skillDoc, /Common Page-switch settle rule:/);
});
