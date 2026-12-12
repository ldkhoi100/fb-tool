'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createGridScanner, scanGridPage, runGridQueue} = require('../scripts/grid-scan-runtime');
const {rules, gridSnapshotAction} = require('../scripts/report-rules');
const {selectGridCards} = require('../scripts/page-grid-rules');
const bounded = createGridScanner({rules: {...rules, pageRecoveryLimit: 1}, selectCards: selectGridCards, snapshotAction: gridSnapshotAction});
const cards = n => Array.from({length: n}, (_, i) => ({slot: i, domOrder: i, id: String(100 + i), views: i * 10}));
const adapter = snapshots => ({navigate: async () => {}, read: async () => {
  assert.ok(snapshots.length, 'unexpected extra DOM read');
  return snapshots.shift();
}});

function statsAdapter(snapshots, extra = {}) {
  return {...adapter(snapshots), completeStatsPage: true, waitForStatsGrid: async () => {}, ...extra};
}

test('stats distinguishes explicit empty, explicit list end and the five-card limit', async () => {
  for (const count of [0, 1, 2, 3, 4, 5]) {
    let waits = 0;
    const result = await scanGridPage(statsAdapter([{cards: cards(count), explicitEmpty: count === 0,
      gridEnded: count < 5, gridEndEvidence: 'observed list-end marker'}], {
      waitForStatsGrid: async () => {waits++;}
    }), 'page');
    assert.equal(result.kind, 'committed');
    assert.equal(result.reason, count === 0 ? 'empty' : count < 5 ? 'short-grid' : 'limit');
    assert.equal(result.cards.length, count);
    assert.equal(result.timing.readCount, 1);
    assert.equal(result.pageName, undefined);
    assert.equal(waits, 0);
  }
});

test('stats keeps one navigation while partial, freezes complete cards and waits for IDs and list end', async () => {
  let visits = 0, reads = 0, waits = 0;
  const result = await scanGridPage(statsAdapter([], {
    navigate: async () => {visits++;},
    waitForStatsGrid: async (_, request) => {waits++; assert.ok(request.timeoutMs > 0);},
    read: async (_, request) => {
      reads++;
      if (reads === 1) return {pageName: '  Tên Fanpage  ', cards: [{slot: 0, id: '100', views: 0}, {slot: 1, views: 20}]};
      if (reads === 2) {
        assert.deepEqual(request.excludeSlots, [0]);
        return {cards: [{slot: 0, id: '100', views: 999}, {slot: 1, url: 'https://www.facebook.com/reel/101/', views: 20}]};
      }
      assert.deepEqual(request.excludeSlots, [0, 1]);
      return {cards: [], gridEnded: true, gridEndEvidence: 'explicit end of bounded list'};
    }
  }), 'page');
  assert.equal(result.kind, 'committed');
  assert.equal(result.pageName, 'Tên Fanpage');
  assert.deepEqual(result.cards.map(c => [c.id, c.views]), [['100', 0], ['101', 20]]);
  assert.equal(visits, 1); assert.equal(waits, 2); assert.equal(reads, 3);
});

test('stats never commits missing ID/Views, an unconfirmed grid or an uninitialized empty grid', async () => {
  const confirmed = {gridConfirmed: true, pendingNextReel: false};
  for (const snapshot of [{cards: cards(4), pendingNextReel: false}, {cards: cards(4), gridEnded: true},
    {cards: cards(4), gridConfirmed: true}, {...confirmed, pendingNextReel: true, cards: cards(4)},
    {...confirmed, cards: []}, {},
    {...confirmed, cards: [{slot: 0, views: 10}]}, {...confirmed, cards: [{slot: 0, id: '100', views: null}]},
    {cards: cards(5).map((c, i) => i === 0 ? {...c, id: null} : c)},
    {cards: cards(5).map((c, i) => i === 0 ? {...c, views: null} : c)},
    {cards: cards(2), gridEnded: true, gridEndEvidence: 'end', pendingNextReel: true}]) {
    let tick = 0, visits = 0;
    const scanner = createGridScanner({rules, selectCards: selectGridCards, snapshotAction: gridSnapshotAction, now: () => tick});
    const result = await scanner.scanGridPage(statsAdapter([snapshot], {
      navigate: async () => {visits++;}, waitForStatsGrid: async () => {tick += rules.gridOperationTimeoutMs;}
    }), 'page');
    assert.equal(result.kind, 'deferred');
    assert.match(result.errors[0].message, /readiness timeout/);
    assert.equal(visits, 1); assert.equal(result.timing.readCount, 1);
  }
});

test('stats saves one to four readable Reels immediately and continues the queue', async () => {
  const visited = [];
  const worker = statsAdapter([], {
    navigate: async page => { visited.push(page); },
    waitForStatsGrid: async () => assert.fail('A readable short grid must not wait'),
    read: async (page, request) => {
      assert.equal(request.initial, true);
      return {gridConfirmed: true, pendingNextReel: false, cards: cards(Number(page))};
    },
  });
  const pages = ['1', '2', '3', '4', '5'];
  const result = await runGridQueue(pages, [worker], {maxVisits: pages.length});
  assert.equal(result.complete, true);
  assert.deepEqual(visited, pages);
  for (const [i, page] of result.results.entries()) {
    assert.equal(page.reason, i < 4 ? 'short-grid-unconfirmed' : 'limit');
    assert.deepEqual(page.cards.map(c => c.views), cards(i + 1).map(c => c.views));
    assert.equal(page.timing.readCount, 1);
  }
});

test('stats waits for a pending fifth Reel and reads its Views once ready', async () => {
  let waits = 0;
  const fifth = cards(5)[4];
  const result = await scanGridPage(statsAdapter([
    {gridConfirmed: true, pendingNextReel: true, cards: [...cards(4), {...fifth, views: null}]},
    {gridConfirmed: true, pendingNextReel: false, cards: [fifth]},
  ], {waitForStatsGrid: async (_, request) => {
    waits++;
    assert.deepEqual(request.excludeSlots, [0, 1, 2, 3]);
  }}), 'page');
  assert.equal(waits, 1);
  assert.equal(result.reason, 'limit');
  assert.deepEqual(result.cards.map(c => c.views), [0, 10, 20, 30, 40]);
});

test('stats errors defer immediately; recovery alone navigates again and checkpoints skip committed pages', async () => {
  const visits = [];
  let active, failure = true;
  const worker = statsAdapter([], {
    navigate: async p => {active = p; visits.push(p);},
    read: async () => {if (active === 'a' && failure) {failure = false; throw new Error('DOM read failed');} return {cards: cards(5)};}
  });
  const first = await runGridQueue(['a', 'b'], [worker], {maxVisits: 2});
  assert.equal(first.complete, false);
  assert.equal(first.results[0].errors[0].phase, 'read');
  assert.equal(first.results[0].timing.readCount, 1);
  const resumed = await runGridQueue(['a', 'b'], [worker], {checkpoint: first.checkpoint});
  assert.equal(resumed.complete, true);
  assert.deepEqual(visits, ['a', 'b', 'a']);
});

test('stats cannot accept a snapshot extracted after the total readiness deadline', async () => {
  let tick = 0;
  const scanner = createGridScanner({rules, selectCards: selectGridCards, snapshotAction: gridSnapshotAction, now: () => tick});
  const result = await scanner.scanGridPage(statsAdapter([], {read: async () => {
    tick += rules.gridOperationTimeoutMs;
    return {cards: cards(5)};
  }}), 'page');
  assert.equal(result.kind, 'deferred');
  assert.match(result.errors[0].message, /after the readiness deadline/);
});

test('stats waiting worker does not hold the shared pacer or the other worker', async () => {
  const {createStatsPacedGridAdapter} = require('../scripts/grid-browser-adapter');
  const {createStatsActionPacer} = require('../scripts/stats-pacing');
  const pacer = createStatsActionPacer({rules, wait: async () => {}});
  let release, ready = false;
  const gate = new Promise(resolve => {release = resolve;});
  const visits = [];
  const make = slow => createStatsPacedGridAdapter({rules, pacer, readGrid: function fixture() {return {};},
    waitForStatsGrid: async () => {await gate;},
    tab: {goto: async url => {visits.push(url);}, playwright: {evaluate: async () => slow && !ready ? {} : {cards: cards(5)}}}
  });
  const pages = ['1', '2', '3'];
  const result = await runGridQueue(pages, [make(true), make(false)], {onCommit: r => {
    if (r.page === '3') {ready = true; release();}
  }});
  assert.equal(result.complete, true);
  assert.equal(visits.length, 3);
  assert.ok(result.results.every(r => r.kind === 'committed'));
});

test('stats access blocks stop the run instead of becoming deferred retries', async () => {
  let visits = 0;
  await assert.rejects(runGridQueue(['a', 'b'], [statsAdapter([{accessBlockMessage: 'Bạn tạm thời bị chặn'}], {
    navigate: async () => {visits++;}
  })]), /Bạn tạm thời bị chặn/);
  assert.equal(visits, 1);
});

test('incremental snapshots persist only the changed Page and resume without rescan', async () => {
  const snapshots = [];
  const first = await runGridQueue(['a', 'b'], [adapter([{cards: cards(5)}])], {
    maxVisits: 1, onSnapshot: async result => {snapshots.push(result);}
  });
  assert.equal(first.complete, false);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].page, 'a');
  assert.equal(snapshots[0].results, undefined);
  const visited = [];
  const second = await runGridQueue(['a', 'b'], [{navigate: async p => visited.push(p), read: async () => ({cards: cards(5)})}], {
    checkpoint: {scope: ['a', 'b'], results: snapshots}, onSnapshot: async () => {}
  });
  assert.equal(second.complete, true);
  assert.deepEqual(visited, ['b']);
  const seen = [];
  await assert.rejects(runGridQueue(['a', 'b'], [{navigate: async p => seen.push(p), read: async () => ({cards: cards(5)})}], {
    onSnapshot: async () => {throw new Error('snapshot write failed');}
  }), /snapshot write failed/);
  assert.deepEqual(seen, ['a']);
});

test('journal restores exact IDs, skips and link progress after a torn append', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const {createSnapshotJournal, readJournal, summarize} = require('../scripts/snapshot-journal');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-snapshots-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'scan.jsonl');
  const metadata = {runKey: 'run-1', command: '/stats-fanpage', sourceRunId: 'source-1', scope: ['a', 'b']};
  const journal = createSnapshotJournal(file, metadata);
  const card = {id: '2281893865991209', slot: 0, views: 7600, observedAt: '2026-11-09T00:00:00Z'};
  journal.append([{page: 'a', kind: 'committed', commitPending: true, cards: [card]}, {page: 'b', kind: 'skipped', message: 'Bạn hiện không xem được nội dung này'}]);
  assert.deepEqual(summarize(readJournal(file).checkpoint), {measured: 0, skipped: 1, pending: 1, viewsSubtotal: 0});
  fs.appendFileSync(file, '{"payload":"incomplete');
  const recovered = createSnapshotJournal(file, metadata);
  assert.deepEqual(recovered.checkpoint.results[0].cards[0], card);
  recovered.append({page: 'a', kind: 'committed', commitPending: false, cards: [card]});
  assert.deepEqual(summarize(readJournal(file).checkpoint), {measured: 1, skipped: 1, pending: 0, viewsSubtotal: 7600});
  assert.throws(() => createSnapshotJournal(file, {...metadata, sourceRunId: 'wrong'}), /metadata mismatch/);
  assert.throws(() => recovered.append({page: 'wrong', kind: 'committed'}), /Invalid Page/);
});

test('goto(url) without timeout support is awaited before reading or reusing its tab', async () => {
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  const events = [];
  const tab = {goto: async function (url) {
    assert.equal(arguments.length, 1, 'must not invent timeout options');
    events.push('open-' + url);
    if (url === 'a') await gate;
    events.push('settled-' + url);
  }};
  const run = runGridQueue(['a', 'b'], [{
    navigate: page => tab.goto(page),
    read: async page => {events.push('read-' + page); return {cards: cards(5)};}
  }]);
  await new Promise(setImmediate);
  assert.deepEqual(events, ['open-a']);
  release();
  const result = await run;
  assert.deepEqual(events, ['open-a', 'settled-a', 'read-a', 'open-b', 'settled-b', 'read-b']);
  assert.ok(result.results.every(r => r.kind === 'committed'));
});

test('uncertain navigation or read stops dispatch and drains the other active worker', async () => {
  for (const phase of ['navigation', 'read']) {
    let releaseFault, releaseOther, otherStarted;
    const faultGate = new Promise(resolve => {releaseFault = resolve;});
    const otherGate = new Promise(resolve => {releaseOther = resolve;});
    const started = new Promise(resolve => {otherStarted = resolve;});
    const visits = [];
    const uncertain = async () => {
      await faultGate;
      throw Object.assign(new Error('uncertain ' + phase), {operationUnsettled: true});
    };
    let drained = false;
    const run = runGridQueue(['a', 'b', 'c'], [{
      navigate: async page => {visits.push(page); if (phase === 'navigation') await uncertain();},
      read: uncertain
    }, {
      navigate: async page => {visits.push(page);},
      read: async () => {otherStarted(); await otherGate; drained = true; return {cards: cards(5)};}
    }]);
    const rejection = assert.rejects(run, /uncertain/);
    await started;
    releaseFault();
    await new Promise(setImmediate);
    assert.equal(drained, false);
    assert.deepEqual(visits, ['a', 'b']);
    releaseOther();
    await rejection;
    assert.equal(drained, true);
    assert.deepEqual(visits, ['a', 'b']);
  }
});

test('full, short and empty grids commit on first read even without Followers', async () => {
  for (const count of [5, 3, 0]) {
    const result = await scanGridPage(adapter([{cards: cards(count), explicitEmpty: !count, pendingNextReel: false}]), 'page');
    assert.equal(result.kind, 'committed');
    assert.equal(result.cards.length, count);
    assert.equal(result.followers, null);
    assert.equal(result.timing.readCount, 1);
  }
});

test('missing IDs retain Views and do not trigger another read', async () => {
  const result = await scanGridPage(adapter([{cards: [{slot: 0, views: 6000}]}]), 'page');
  assert.equal(result.cards[0].key, '_u1');
  assert.equal(result.cards[0].id, null);
  assert.equal(result.kind, 'committed');
});

test('pending target Views cause a local read that freezes previous values', async () => {
  let reads = 0;
  const result = await scanGridPage({navigate: async () => {}, read: async (_, request) => {
    reads++;
    if (reads === 1) return {cards: [{slot: 0, views: 10}, {slot: 1, views: null}], pendingNextReel: true};
    assert.deepEqual(request.excludeSlots, [0]);
    return {cards: [{slot: 0, views: 999}, {slot: 1, views: 20}]};
  }}, 'page');
  assert.equal(result.kind, 'committed');
  assert.deepEqual(result.cards.map(c => c.views), [10, 20]);
});

test('uninitialized grid defers, official unavailable skips, mismatched identity accepts no cards', async () => {
  assert.equal((await scanGridPage(adapter([{}, {}]), 'page')).kind, 'deferred');
  assert.equal((await scanGridPage(adapter([{unavailableMessage: 'This content is not available right now'}]), 'page')).kind, 'skipped');
  const mismatch = await scanGridPage(adapter([{identityMismatch: true, cards: cards(5)}]), 'page');
  assert.equal(mismatch.kind, 'deferred');
  assert.equal(mismatch.cards.length, 0);
});

test('failed Page is retried only after fresh Pages; committed Pages are never rescanned', async () => {
  const visits = [];
  let active;
  const result = await runGridQueue(['a', 'b'], [{navigate: async p => {active = p; visits.push(p);}, read: async () => active === 'a' && visits.length === 1 ? {} : {cards: cards(5)}}]);
  assert.deepEqual(visits, ['a', 'b', 'a']);
  assert.equal(result.results[0].timing.recoveryCount, 1);
  assert.equal(result.results[1].timing.recoveryCount, 0);
});

test('durable chunks resume after reset without revisiting committed or skipped Pages', async () => {
  const seen = [];
  let disk;
  const worker = {navigate: async page => {seen.push(page);}, read: async page => page === 'bad' ? {} : page === 'locked' ? {unavailableMessage: 'Bạn hiện không xem được nội dung này'} : {cards: cards(5)}};
  const first = await runGridQueue(['bad', 'ok', 'locked', 'fresh'], [worker], {maxVisits: 3, onCheckpoint: async checkpoint => {disk = JSON.stringify(checkpoint);}});
  assert.equal(first.complete, false);
  assert.deepEqual(seen, ['bad', 'ok', 'locked']);
  const recovered = createGridScanner({rules, selectCards: selectGridCards, snapshotAction: gridSnapshotAction});
  const second = await recovered.runGridQueue(['bad', 'ok', 'locked', 'fresh'], [{navigate: async page => {seen.push(page);}, read: async () => ({cards: cards(5)})}], {checkpoint: JSON.parse(disk)});
  assert.equal(second.complete, true);
  assert.deepEqual(seen, ['bad', 'ok', 'locked', 'fresh', 'bad']);
  assert.deepEqual(second.results.map(r => r.kind), ['committed', 'committed', 'skipped', 'committed']);
  assert.deepEqual(second.results[1].cards, first.results[1].cards);
  await assert.rejects(recovered.runGridQueue(['other'], [worker], {checkpoint: JSON.parse(disk)}), /scope mismatch/);
});

test('checkpoint write failure prevents dispatching the next Page', async () => {
  const seen = [];
  await assert.rejects(runGridQueue(['a', 'b'], [{navigate: async page => seen.push(page), read: async () => ({cards: cards(5)})}], {onCheckpoint: async () => {throw new Error('disk full');}}), /disk full/);
  assert.deepEqual(seen, ['a']);
});

test('interrupted hold-worker run resumes from the saved checkpoint without rereading the grid', async () => {
  let disk;
  await assert.rejects(runGridQueue(['a'], [adapter([{cards: cards(5)}])], {holdWorkerForCommit: true, onCheckpoint: async checkpoint => {disk = JSON.stringify(checkpoint);}, onCommit: async () => {throw new Error('interrupted link pass');}}), /interrupted/);
  const resumed = await runGridQueue(['a'], [{navigate: async () => {throw new Error('must not navigate grid');}}], {checkpoint: JSON.parse(disk), holdWorkerForCommit: true, onCommit: async result => {assert.equal(result.cards.length, 5);}});
  assert.equal(resumed.complete, true);
  assert.equal(resumed.results[0].commitPending, false);
});

test('free worker takes next Page while another is blocked, with ordered results', async () => {
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  const seen = [];
  const a = {navigate: async p => {seen.push(p); await gate;}, read: async () => ({cards: cards(5)})};
  const b = {navigate: async p => {seen.push(p); if (p === 'c') release();}, read: async () => ({cards: cards(5)})};
  const result = await runGridQueue(['a', 'b', 'c'], [a, b]);
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.deepEqual(result.results.map(r => r.page), ['a', 'b', 'c']);
  assert.equal(result.actualWorkers, 2);
});

test('explicit finite recovery overrides are respected', async () => {
  let visits = 0;
  const result = await bounded.runGridQueue(['a'], [{navigate: async () => {visits++; throw new Error('timeout');}, read: async () => {throw new Error('must not read');}}]);
  assert.equal(visits, 2);
  assert.equal(result.results[0].kind, 'deferred');
  assert.equal(result.results[0].errors.length, 2);
});

test('unreadable recovery does not turn a pending short grid into success', async () => {
  const result = await bounded.runGridQueue(['a'], [adapter([
    {cards: cards(3), pendingNextReel: true}, {}, {}, {}
  ])]);
  assert.equal(result.results[0].kind, 'deferred');
  assert.equal(result.results[0].cards.length, 3);
});

test('default recovery survives many failures, retains errors, and skips unavailable without retry', async () => {
  let visits = 0; const seen = [];
  const result = await runGridQueue(['a', 'locked'], [{
    navigate: async page => { seen.push(page); if (page === 'a' && ++visits <= 7) throw new Error('net::ERR_HTTP_RESPONSE_CODE_FAILURE'); },
    read: async page => page === 'locked' ? {unavailableMessage: 'Bạn hiện không xem được nội dung này'} : {cards: cards(5)}
  }]);
  assert.equal(visits, 8);
  assert.equal(result.results[0].kind, 'committed');
  assert.equal(result.results[0].errors.length, 7);
  assert.equal(result.results[1].kind, 'skipped');
  assert.equal(seen.filter(p => p === 'locked').length, 1);
});

test('temporary Page-not-displaying panels recover repeatedly instead of skipping', async () => {
  for (const message of ['Trang này hiện không hiển thị', "This Page Isn't Available Right Now"]) {
    let visits = 0; const attempts = [];
    const result = await runGridQueue(['a'], [{
      navigate: async () => { visits++; },
      read: async () => visits <= 4 ? {unavailableMessage: message} : {cards: cards(5)}
    }], {onAttempt: result => attempts.push(result.kind)});
    assert.equal(visits, 5);
    assert.deepEqual(attempts, ['deferred', 'deferred', 'deferred', 'deferred', 'committed']);
    assert.equal(result.results[0].errors.length, 4);
    assert.equal(result.results[0].cards.length, 5);
  }
});

test('asynchronous comparisons do not hold a measurement worker idle', async () => {
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  const visited = [];
  let done = false;
  const result = await runGridQueue(['a', 'b'], [{
    navigate: async p => {visited.push(p); if (p === 'b') release();},
    read: async () => ({cards: cards(5)})
  }], {onCommit: async r => {if (r.page === 'a') {await gate; done = true;}}});
  assert.deepEqual(visited, ['a', 'b']);
  assert.ok(done);
  assert.equal(result.results.length, 2);
});

test('holdWorkerForCommit finishes the commit callback before reusing the worker', async () => {
  const sequence = [];
  await runGridQueue(['a', 'b'], [{
    navigate: async p => {sequence.push('open-' + p);}, read: async () => ({cards: cards(5)})
  }], {holdWorkerForCommit: true, onCommit: async r => {
    await Promise.resolve(); sequence.push('linked-' + r.page);
  }});
  assert.deepEqual(sequence, ['open-a', 'linked-a', 'open-b', 'linked-b']);
});

test('the scheduler activates at most the configured workers even when extra adapters are supplied', async () => {
  const limit = rules.maxPageWorkers;
  let active = 0; let peak = 0;
  const used = [];
  const adapters = Array.from({length: limit + 2}, (_, index) => ({
    navigate: async () => {used.push(index); active++; peak = Math.max(peak, active); await Promise.resolve();},
    read: async () => {active--; return {cards: cards(5)};}
  }));
  const pages = Array.from({length: limit + 1}, (_, index) => 'page' + index);
  const result = await runGridQueue(pages, adapters);
  assert.equal(result.actualWorkers, limit);
  assert.equal(peak, limit);
  assert.deepEqual([...new Set(used)].sort((left, right) => left - right), Array.from({length: limit}, (_, index) => index));
  assert.equal(result.results.filter(r => r.kind === 'committed').length, pages.length);
});

test('ready Reel Views move the worker onward with one nonblocking read and no Followers', async () => {
  const visits = []; const reads = [];
  const result = await runGridQueue(['a', 'b'], [{
    navigate: async page => {visits.push(page);},
    read: async (page, request) => {
      assert.equal(request.followersOptional, true);
      assert.equal(request.waitForFollowers, false);
      assert.ok(!reads.includes(page), 'must not reread for missing Followers');
      reads.push(page);
      return {cards: cards(5), followers: undefined};
    }
  }]);
  assert.deepEqual(visits, ['a', 'b']);
  assert.deepEqual(reads, ['a', 'b']);
  assert.ok(result.results.every(r => r.kind === 'committed' && r.followers === null && r.timing.readCount === 1 && r.timing.recoveryCount === 0));
});
