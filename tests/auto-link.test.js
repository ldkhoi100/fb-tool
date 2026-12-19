'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {maskSecret, missingColumns, missingViaColumns} = require('../scripts/doctor');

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
  rememberImageJob,
  IMAGE_JOB_TIMEOUT_MS,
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

test('image timeout is 60s and timed-out job id is cached for the next publish check', () => {
  assert.equal(IMAGE_JOB_TIMEOUT_MS, 60000);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-image-timeout-cache-'));
  try {
    const context = {cachePath: imageCachePath(directory), imageCache: {}};
    assert.equal(rememberImageJob(context, '228', 'prompt-hash-228', 'job-timeout-228'), true);
    const saved = readImageCache(directory);
    assert.equal(saved['228'].promptHash, 'prompt-hash-228');
    assert.equal(saved['228'].job, 'job-timeout-228');
    assert.equal(Number.isFinite(Date.parse(saved['228'].at)), true);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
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
