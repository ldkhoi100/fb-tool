'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {maskSecret, missingColumns} = require('../scripts/doctor');

const {
  parseCsv,
  csvToObjects,
  stripPartPrefix,
  prefixScore,
  matchCaption,
  parseDocument,
  buildContent,
  hashPrompt,
  imageCachePath,
  readImageCache,
} = require('../scripts/auto-link-publish');

const rows = [
  {
    STT: '204',
    'Title Facebook': 'PART 1:\n\nMy daughter-in-law called me \u201Cthe maid\u201D in the lobby of a luxury Florida resort, and my own son laughed. I was seventy-two years old.',
    Title: 'My Daughter-in-Law Called Me \u201Cthe Maid\u201D at My Own Resort',
    'Story mẫu': '',
    'Link Mới': '',
  },
  {
    STT: '306',
    'Title Facebook': 'PART 1\n\nMy daughter-in-law called me \u201Cthe maid\u201D in the middle of a luxury Florida resort lobby.\n\nThen my own son laughed.',
    Title: 'My Daughter-in-Law Called Me the Maid at My Own Luxury Resort',
    'Story mẫu': '',
    'Link Mới': 'https://storyify.example/part-2-x',
  },
];

test('csv parser keeps quoted commas and quotes', () => {
  const parsed = parseCsv('"STT","Title"\n"204","A, B ""quoted"""\n');
  assert.equal(parsed[1][1], 'A, B "quoted"');
  const objects = csvToObjects('"STT","Link Mới"\n"204",""\n');
  assert.equal(objects.length, 1);
  assert.equal(objects[0]['Link Mới'], '');
});

test('part prefix is stripped with and without punctuation', () => {
  assert.equal(stripPartPrefix('PART 1\n\nText').trim(), 'Text');
  assert.equal(stripPartPrefix('PART 2: Text').trim(), 'Text');
  assert.equal(stripPartPrefix('PART 3 - Text').trim(), 'Text');
  assert.equal(stripPartPrefix('No prefix'), 'No prefix');
});

test('prefix score counts leading words only', () => {
  assert.equal(prefixScore(['a', 'b', 'c'], 'a b c d'), 3);
  assert.equal(prefixScore(['a', 'b', 'c'], 'x a b c'), 0);
});

test('caption matches the row that shares the leading words', () => {
  const result = matchCaption(rows, 'My daughter-in-law called me \u201Cthe maid\u201D in the lobby of a luxury Florida resort, and my own son laughed.');
  assert.equal(result.matched, true);
  assert.equal(result.best.stt, '204');
  assert.equal(result.required, 15);
  assert.equal(result.candidates.length, 1, 'a mid-sentence match must not be accepted');
});

test('caption shorter than fifteen words must match completely', () => {
  const short = matchCaption(rows, 'My daughter-in-law called me the maid');
  assert.equal(short.matched, true);
  assert.equal(short.best.stt, '204');
  assert.equal(short.required, 8);
});

test('unrelated caption does not match', () => {
  const result = matchCaption(rows, 'A completely different story about a yacht and a summer storm');
  assert.equal(result.matched, false);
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
  assert.deepEqual(missingColumns(['STT', 'Title', 'Full story', 'Title Facebook', 'Prompt image', 'Link Mới']), []);
  assert.deepEqual(missingColumns(['STT', 'Title']), ['Full story', 'Title Facebook', 'Prompt image', 'Link Mới']);
});

test('prompt hash is stable and separates different prompts', () => {
  assert.equal(hashPrompt('same prompt'), hashPrompt('same prompt'));
  assert.notEqual(hashPrompt('prompt a'), hashPrompt('prompt b'));
  assert.match(hashPrompt('x'), /^[0-9a-f]{32}$/);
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
