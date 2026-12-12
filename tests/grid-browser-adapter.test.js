'use strict';

const {parseFacebookReelCount} = require('../scripts/grid-browser-adapter');
const test = require('node:test');
const assert = require('node:assert/strict');
const {createDirectDomReader, createDirectGridAdapter} = require('../scripts/grid-browser-adapter');
const {pageCommentLinkDecision} = require('../scripts/url-rules');
const {scanGridPage, runGridQueue} = require('../scripts/grid-scan-runtime');
const {rules} = require('../scripts/report-rules');
const {createStatsActionPacer, createStatsTabPacer, createStatsPacerController} = require('../scripts/stats-pacing');
const {createStatsPacedGridAdapter} = require('../scripts/grid-browser-adapter');
const {buildBrowserScanner} = require('../scripts/build-browser-scanner');

test('native ESM browser scanner commits observed short grids without waiting for list end', async () => {
  const specifier = 'data:text/javascript;base64,' + Buffer.from(buildBrowserScanner()).toString('base64');
  const browser = await import(specifier);
  assert.deepEqual(browser.rules, rules);
  for (const name of ['createGridScanner', 'scanGridPage', 'runGridQueue', 'createDirectDomReader',
    'createDirectGridAdapter', 'createStatsPacedGridAdapter', 'createStatsActionPacer', 'createStatsTabPacer',
    'createStatsPacerController', 'parseFacebookReelCount']) {
    assert.equal(typeof browser[name], 'function', name);
  }

  const events = [];
  const pacer = browser.createStatsActionPacer({rules: browser.rules, wait: async ms => events.push(ms)});
  function readGrid({observedAt, fields}) {
    assert.ok(fields.includes('grid-confirmation'));
    assert.ok(fields.includes('pending-target'));
    return {gridConfirmed: true, pendingNextReel: false, pageName: 'Fanpage mới',
      cards: ['1,6K', '3,1K', '49K', '1,2T'].map((viewsText, index) => ({
        slot: index, id: String(101 + index), viewsText, observedAt
      }))};
  }
  const tab = {
    goto: async url => events.push(new URL(url).searchParams.get('sk')),
    playwright: {evaluate: async (reader, args) => {
      assert.equal(reader, readGrid);
      events.push('read');
      return reader(args);
    }}
  };
  const worker = browser.createStatsPacedGridAdapter({tab, rules: browser.rules, readGrid, pacer,
    waitForStatsGrid: async () => assert.fail('a complete fixture should not wait for the grid')});
  const {complete, results: [result]} = await browser.runGridQueue(['123'], [worker], {maxVisits: 1});
  assert.equal(complete, true);
  assert.equal(result.reason, 'short-grid-unconfirmed');
  assert.equal(result.pageName, 'Fanpage mới');
  assert.deepEqual(result.cards.map(({id, views}) => [id, views]),
    [['101', 1600], ['102', 3100], ['103', 49000], ['104', 1200000]]);
  assert.deepEqual(events, [rules.statsActionPauseMs, 'reels_tab', 'read']);
});

test('Vietnamese Facebook Reel-card K/T input is separate from report suffixes', () => {
  const cases = [['5,1K', 5100], ['5.1K', 5100], ['1,2T', 1200000], ['1.2T', 1200000],
    ['1,2 triệu', 1200000], ['1,2 tỷ', 1200000000], ['2 nghìn', 2000], ['2 ngàn', 2000],
    ['1.234 lượt xem', 1234], ['1,234 views', 1234], ['0', 0], [1234, 1234],
    ['1,2M', 1200000], ['1,2B', 1200000000]];
  for (const [text, expected] of cases) assert.equal(parseFacebookReelCount(text), expected, String(text));
  for (const text of ['', null, 'loading', '-1K', 'NaN', '1,2,3K', '1,2 unknown', Infinity]) assert.equal(parseFacebookReelCount(text), null, String(text));
});

test('stats adapter overrides a generic trillion parse using visible Reel card text', async () => {
  const pacer = createStatsActionPacer({rules, wait: async () => {}});
  const worker = createStatsPacedGridAdapter({rules, pacer, readGrid: () => ({}), waitForStatsGrid: async () => {},
    tab: {goto: async () => {}, playwright: {evaluate: async () => ({cards: [
      {slot: 'one', id: '101', views: 1200000000000, viewsText: '1,2T'},
      {slot: 'two', id: '102', views: 5.1, viewsText: '5,1K'},
      {slot: 'three', id: '103', views: 99, viewsText: 'loading'}]})}}
  });
  const result = await worker.read({pageId: '123', url: 'https://www.facebook.com/profile.php?id=123'}, {initial: true});
  assert.deepEqual(result.cards.map(card => card.views), [1200000, 5100, null]);
});

test('stats tabs pace independently through one shared stop controller', async () => {
  const events = [];
  const timers = [];
  const controller = createStatsPacerController();
  const lane = () => createStatsTabPacer({rules, controller, wait: ms => {
    assert.equal(ms, rules.statsActionPauseMs);
    events.push('wait');
    return new Promise(resolve => timers.push(resolve));
  }});
  const firstLane = lane();
  const secondLane = lane();
  const first = firstLane.run(async () => {events.push('first');});
  const second = secondLane.run(async () => {events.push('second');});
  await new Promise(setImmediate);
  // Both tabs pause at the same time instead of waiting for each other.
  assert.deepEqual(events, ['wait', 'wait']);
  timers.shift()();
  timers.shift()();
  await Promise.all([first, second]);
  assert.deepEqual([...events].sort(), ['first', 'second', 'wait', 'wait']);
  // A block on one tab stops every lane under the shared controller.
  const blocked = lane();
  const peer = lane();
  blocked.stop(new Error('official action block'));
  await assert.rejects(peer.run(async () => {events.push('never');}), /official action block/);
  assert.equal(events.includes('never'), false);
});

test('stats readiness waits stay outside the pacer; extractions and recovery navigation are paced', async () => {
  const events = [];
  const pacer = createStatsActionPacer({rules, wait: async ms => events.push(`wait-${ms}`)});
  let reads = 0;
  const worker = createStatsPacedGridAdapter({rules, pacer, readGrid: readFixture,
    waitForStatsGrid: async (_, request) => {assert.ok(request.timeoutMs > 0); events.push('condition-wait');},
    tab: {goto: async () => events.push('navigate'), playwright: {evaluate: async () => {
      events.push('read'); return ++reads === 1 ? {} : {cards: fixtureCards};
    }}}
  });
  const result = await scanGridPage(worker, page);
  assert.equal(result.kind, 'committed');
  assert.deepEqual(events, [`wait-${rules.statsActionPauseMs}`, 'navigate', 'read', 'condition-wait', `wait-${rules.statsActionPauseMs}`, 'read']);
  events.length = 0;
  await scanGridPage(worker, page, {cards: [], followers: null});
  assert.deepEqual(events, [`wait-${rules.statsActionPauseMs}`, 'navigate', 'read']);
});

test('stats completed failures still require a fresh pause, including explicit reloads', async () => {
  const events = [];
  const pacer = createStatsActionPacer({rules, wait: async ms => events.push(`wait-${ms}`)});
  await assert.rejects(pacer.run(async () => {events.push('failed-navigation'); throw new Error('HTTP failure');}), /HTTP failure/);
  await pacer.run(async () => {events.push('reload');});
  assert.deepEqual(events, [`wait-${rules.statsActionPauseMs}`, 'failed-navigation', `wait-${rules.statsActionPauseMs}`, 'reload']);
  assert.throws(() => pacer.run(Promise.resolve()), /action function/);
});

test('stats access block cancels another workers queued navigation and rejects initial reads', async () => {
  const events = [], timers = [];
  const pacer = createStatsActionPacer({rules, wait: () => new Promise(resolve => timers.push(resolve))});
  const make = () => createStatsPacedGridAdapter({rules, pacer, readGrid: readFixture, waitForStatsGrid: async () => {},
    tab: {goto: async url => events.push(url), playwright: {evaluate: async () => ({accessBlockMessage: 'official action block'})}}
  });
  const workers = [make(), make()];
  const run = runGridQueue(['1', '2'], workers);
  const rejected = assert.rejects(run, /official action block/);
  await new Promise(setImmediate);
  timers.shift()();
  await new Promise(setImmediate);
  // The second worker has reached its pause, but has not navigated yet.
  while (timers.length) timers.shift()();
  await rejected;
  assert.equal(events.length, 1);
  assert.throws(() => workers[1].read('2', {initial: true}), /official action block/);
});

const page = {pageId: '61594727413916', url: 'https://www.facebook.com/profile.php?id=61594727413916'};
function readFixture(args) {
  return {cards: args.fixtureCards, followers: null, pendingNextReel: false};
}
const fixtureCards = Array.from({length: rules.reelsPerPage}, (_, i) => ({slot: i, id: String(100 + i), views: i * 10}));

test('auto-update-link reads with the shared function reader without starting grid measurement', async () => {
  const args = {pageId: '61594112372088', reelId: '2914577915564306', commentId: '1820144218878789'};
  function readActiveComment(input) {
    return {authorId: input.pageId, text: 'NEXT PART: https://example.com/story…', anchors: [], hasSeeMore: true};
  }
  let reads = 0;
  const tab = {playwright: {evaluate: async (reader, data, options) => {
    reads++;
    assert.equal(reader, readActiveComment);
    assert.deepEqual(data, args);
    assert.deepEqual(options, {timeoutMs: rules.gridOperationTimeoutMs});
    return reader(data);
  }}};
  // No goto, grid reader, Followers/Views arguments or observation-time mutation.
  const readDom = createDirectDomReader({tab, rules: {gridOperationTimeoutMs: rules.gridOperationTimeoutMs}});
  const observed = await readDom(readActiveComment, args);
  assert.equal(reads, 1);
  const decision = pageCommentLinkDecision({...observed, authorQualified: observed.authorId === args.pageId});
  assert.deepEqual(decision, {action: 'linked'});
  assert.equal(observed.hasSeeMore, true);
});

test('auto-update-link rejects a source string and a missing return rather than confirming no link', async () => {
  let reads = 0;
  const readDom = createDirectDomReader({rules, tab: {playwright: {evaluate: async reader => {reads++; return reader();}}}});
  await assert.rejects(readDom('() => ({comments: []})', {}), /direct function/);
  assert.equal(reads, 0);
  await assert.rejects(readDom(function missingReturn() {}, {}), /returned undefined/);
  assert.equal(reads, 1);
});

test('direct comment data still requires author qualification and retains a loaded zero count', async () => {
  function readCommentState(args) {
    return {commentControl: {loaded: true, count: 0}, authorId: args.otherAuthorId, text: 'https://example.com', anchors: [], hasSeeMore: true};
  }
  const readDom = createDirectDomReader({rules, tab: {playwright: {evaluate: async (reader, args) => reader(args)}}});
  const observed = await readDom(readCommentState, {otherAuthorId: '999'});
  assert.equal(observed.commentControl.loaded, true);
  assert.equal(observed.commentControl.count, 0);
  assert.deepEqual(pageCommentLinkDecision({...observed, authorQualified: observed.authorId === page.pageId}), {action: 'continue'});
});

test('all measurement modes pass the same function object and bounded data to page evaluation', async () => {
  for (const mode of ['stats-fanpage', 'full-check']) {
    const events = [];
    const tab = {goto: async function (url) {assert.equal(arguments.length, 1); events.push(url);}, playwright: {
      evaluate: async (reader, args, options) => {
        assert.equal(reader, readFixture, mode);
        assert.equal(typeof reader, 'function');
        assert.equal(args.pageId, page.pageId);
        assert.equal(args.url, page.url + '&sk=reels_tab');
        assert.equal(args.reelsPerPage, rules.reelsPerPage);
        assert.equal(args.reelCardScanLimit, rules.reelCardScanLimit);
        assert.equal(args.followersOptional, true);
        assert.equal(args.waitForFollowers, false);
        assert.ok(Number.isFinite(Date.parse(args.observedAt)));
        assert.deepEqual(options, {timeoutMs: rules.gridOperationTimeoutMs});
        events.push('read'); return reader(args);
      }
    }};
    const worker = createDirectGridAdapter({tab, rules, readGrid: readFixture, readArgs: {fixtureCards, waitForFollowers: true}});
    const result = await runGridQueue([page], [worker], {holdWorkerForCommit: mode === 'full-check', onCommit: () => {events.push('commit');}});
    assert.equal(result.results[0].kind, 'committed');
    assert.equal(result.results[0].cards[0].views, 0);
    assert.deepEqual(events, [page.url + '&sk=reels_tab', 'read', 'commit']);
  }
});

test('source strings are rejected before any DOM evaluation', async () => {
  let calls = 0;
  const tab = {playwright: {evaluate: async () => {calls++;}}};
  assert.throws(() => createDirectGridAdapter({tab, rules, readGrid: 'args => ({cards: []})'}), /direct function/);
  const worker = createDirectGridAdapter({tab, rules, readGrid: readFixture});
  await assert.rejects(worker.readDom('() => []', {}), /direct function/);
  assert.equal(calls, 0);
});

test('undefined grid results defer with an explicit error instead of committing zero Reels', async () => {
  let calls = 0;
  const tab = {goto: async () => {}, playwright: {evaluate: async () => {calls++; return undefined;}}};
  const worker = createDirectGridAdapter({tab, rules, readGrid: readFixture});
  const result = await scanGridPage(worker, page);
  assert.equal(result.kind, 'deferred');
  assert.equal(result.cards.length, 0);
  assert.equal(calls, rules.retryLimit + 1);
  assert.ok(result.errors.every(e => e.phase === 'read' && /returned undefined/.test(e.message)));
});

test('only a real unresolved grid can trigger a semantic wait before the next direct read', async () => {
  let reads = 0, waits = 0;
  const worker = createDirectGridAdapter({rules, readGrid: readFixture,
    tab: {goto: async () => {}, playwright: {evaluate: async reader => {
      assert.equal(reader, readFixture); reads++;
      return reads === 1 ? {} : {cards: fixtureCards};
    }}},
    waitForUnresolvedGrid: async (target, request, snapshot) => {
      waits++; assert.equal(target.pageId, page.pageId); assert.equal(request.initial, false); assert.deepEqual(snapshot, {});
    }
  });
  const result = await scanGridPage(worker, page);
  assert.equal(result.kind, 'committed');
  assert.equal(reads, 2); assert.equal(waits, 1);
});

test('ready Views with missing Followers do not trigger another read or wait', async () => {
  let reads = 0;
  const worker = createDirectGridAdapter({rules, readGrid: readFixture,
    tab: {goto: async () => {}, playwright: {evaluate: async (_, args) => {
      reads++;
      return {cards: fixtureCards, followers: null};
    }}}, waitForUnresolvedGrid: async () => {throw new Error('must not wait after readiness');}
  });
  const result = await scanGridPage(worker, page);
  assert.equal(result.kind, 'committed'); assert.equal(result.followers, null); assert.equal(reads, 1);
});

test('completed values are excluded and remain frozen across unresolved target reads', async () => {
  let reads = 0;
  const worker = createDirectGridAdapter({rules, readGrid: readFixture,
    tab: {goto: async () => {}, playwright: {evaluate: async (_, args) => {
      reads++;
      if (reads === 1) return {cards: [{slot: 0, id: '100', views: 0}, {slot: 1, id: '101', views: null}]};
      assert.deepEqual(args.excludeSlots, [0]);
      return {cards: [{slot: 0, id: '100', views: 999}, {slot: 1, id: '101', views: 20}]};
    }}}
  });
  const result = await scanGridPage(worker, page);
  assert.equal(result.kind, 'committed'); assert.deepEqual(result.cards.map(c => c.views), [0, 20]);
});

test('official unavailable and explicit empty results need no wait or alternate reader', async () => {
  for (const [snapshot, kind] of [[{unavailableMessage: 'This content isn\'t available right now'}, 'skipped'], [{cards: [], explicitEmpty: true, followers: 0}, 'committed']]) {
    let reads = 0;
    const worker = createDirectGridAdapter({rules, readGrid: readFixture,
      tab: {goto: async () => {}, playwright: {evaluate: async () => {reads++; return snapshot;}}},
      waitForUnresolvedGrid: async () => {throw new Error('must not wait');}
    });
    const result = await scanGridPage(worker, page);
    assert.equal(result.kind, kind); assert.equal(reads, 1);
    if (kind === 'committed') assert.equal(result.followers, 0);
  }
});

test('full-check link reads use direct functions while invalid grid shapes remain read errors', async () => {
  function readLinks(args) {return args.links;}
  const tab = {playwright: {evaluate: async (reader, args) => reader(args)}};
  const worker = createDirectGridAdapter({tab, rules, readGrid: readLinks, readArgs: {links: []}});
  assert.deepEqual(await worker.readDom(readLinks, {links: ['https://example.com/story']}), ['https://example.com/story']);
  await assert.rejects(worker.read(page, {initial: true, excludeSlots: []}), /snapshot object/);
  assert.throws(() => createDirectGridAdapter({tab: {}, rules, readGrid: readFixture}), /direct DOM evaluation/);
});

test('unsupported optional evaluation timeout is omitted without changing the reading method', async () => {
  const tab = {goto: async () => {}, playwright: {evaluate: async function (reader, args) {
    assert.equal(arguments.length, 2); assert.equal(reader, readFixture); return reader(args);
  }}};
  const worker = createDirectGridAdapter({tab, rules, readGrid: readFixture, readArgs: {fixtureCards}, evaluateTimeoutSupported: false});
  assert.equal((await scanGridPage(worker, page.pageId)).kind, 'committed');
});

test('check-name runs after a completed Reel grid and preserves measurements if verification fails', async () => {
  const browser = await import('data:text/javascript;base64,' + Buffer.from(buildBrowserScanner()).toString('base64'));
  for (const failProfileRead of [false, true]) {
    const calls = [];
    const pacer = browser.createStatsActionPacer({rules, wait: async () => calls.push('pause')});
    const reels = {header: '#reels-profile', heading: 'h1'};
    const profile = {header: '#profile', heading: 'h1'};
    const pageId = '123';
    const readGrid = ({observedAt}) => ({
      gridConfirmed: true, pendingNextReel: false, followers: 480,
      cards: [{slot: 1, id: '101', viewsText: '1,6K', observedAt}],
    });
    const worker = browser.createStatsPacedGridAdapter({
      rules, pacer, readGrid, nameCheckSelectors: {reels, profile},
      waitForStatsGrid: async () => assert.fail('the complete short grid is ready'),
      tab: {
        goto: async target => calls.push(new URL(target).searchParams.get('sk') || 'profile'),
        playwright: {evaluate: async (reader, args) => {
          if (reader === readGrid) {
            calls.push('grid');
            return reader(args);
          }
          assert.equal(reader, browser.readConfirmedPageName);
          if (args.selectors === reels) {
            calls.push('reels-name');
            return {kind: 'unverified', pageId};
          }
          assert.equal(args.selectors, profile);
          calls.push('profile-name');
          if (failProfileRead) throw new Error('Page heading unavailable');
          return {kind: 'verified', pageId, observedPageId: pageId, name: 'Tên đã xác minh'};
        }},
      },
    });
    const {results: [result], complete} = await browser.runGridQueue([pageId], [worker]);
    assert.equal(complete, true);
    assert.equal(result.reason, 'short-grid-unconfirmed');
    assert.equal(result.cards[0].views, 1600);
    assert.equal(result.followers, 480);
    assert.equal(result.nameCheck.kind, failProfileRead ? 'unverified' : 'verified');
    assert.deepEqual(calls, ['pause', 'reels_tab', 'grid', 'pause', 'reels-name', 'pause', 'profile', 'pause', 'profile-name']);
  }
});
