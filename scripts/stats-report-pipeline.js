'use strict';

// Stats only. Prepare once; consume immutable scanner results while tabs continue.
const fs = require('node:fs');
const path = require('node:path');
const {RULES, META_KEYS, UNCONFIRMED_GRID_COMPLETION, dashboardCompactNumber: compact, baselineFromCurrent, calculatePayloadHash, validateState, sealState, validateStatsScope} = require('./state-lib');
const {linkedMarkerForViews, totalViewsIcon} = require('./report-rules');
const {readJournal} = require('./snapshot-journal');
const {finalizeState, writeNewFile} = require('./finalize-state');
const {versionBasePath, versionedPath} = require('./state-files');
const copy = value => JSON.parse(JSON.stringify(value));
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && value.endsWith('Z');
const signed = value => value === 0 ? '0' : `${value > 0 ? '+' : '-'}${compact(Math.abs(value))}`;
const pageId = page => String(typeof page === 'string' ? page : page?.pageId || '');

function createStatsReportBuilder({previous, scope, mode}) {
  if (mode !== undefined && mode !== 'check-name') throw new Error('Unknown stats mode');
  const checkNames = mode === 'check-name';
  let verifiedNames = 0, updatedNames = 0;
  validateState(previous);
  validateStatsScope(scope);
  const source = copy(previous), input = copy(scope), records = new Map();
  function accept(result) {
    const id = pageId(result.page);
    if (!Object.hasOwn(input.pages, id)) throw new Error('Snapshot outside stats scope');
    if (result.kind === 'deferred') return;
    if (!['committed', 'skipped'].includes(result.kind) || result.commitPending) throw new Error('Unfinished stats snapshot');
    if (records.has(id)) throw new Error('Stats Page already committed');
    const identity = input.pages[id];
    const cards = result.cards || [];
    const shortUnconfirmed = result.reason === 'short-grid-unconfirmed';
    if (cards.length > RULES.reelsPerPage) throw new Error('Too many target cards');
    if (result.kind === 'committed') {
      if (shortUnconfirmed ? !cards.length || cards.length === RULES.reelsPerPage :
          cards.length < RULES.reelsPerPage && result.reason !== (cards.length ? 'short-grid' : 'empty')) throw new Error('Missing short/empty-grid completion reason');
      if (new Set(cards.map(card => card.id)).size !== cards.length || cards.some(card => !/^\d+$/.test(String(card.id || '')) || !finite(card.views) || !validTime(card.observedAt))) throw new Error('Incomplete Reel ID/Views/timestamp');
    } else if (result.reason !== 'unavailable' || !result.message || /Trang này hiện không hiển thị|This Page (?:isn't|is not) available/i.test(result.message)) throw new Error('Not a confirmed unavailable-content skip');
    const times = cards.map(card => card.observedAt);
    const observedAt = times.sort((a, b) => Date.parse(b) - Date.parse(a))[0] || (validTime(result.observedAt) ? result.observedAt : input.checkedAt);
    const old = source.baselines.full?.pages[id];
    const oldCurrent = source.current?.pages[id];
    let name;
    if (checkNames) {
      const previousName = oldCurrent?.name || source.statsScope?.pages[id]?.name || identity.name || '';
      name = previousName;
      if (result.kind === 'committed') {
        const check = result.nameCheck;
        if (check?.pageId !== id || !['verified', 'unverified', 'unavailable'].includes(check.kind)) {
          throw new Error('Missing or invalid check-name result for Page ' + id);
        }
        const confirmedName = typeof check.name === 'string' ? check.name.trim() : '';
        if (check.kind === 'verified' && check.observedPageId === id && confirmedName) {
          name = confirmedName;
          verifiedNames++;
          if (name !== previousName) updatedNames++;
        }
      }
      identity.name = name;
    } else {
      const observedName = typeof result.pageName === 'string' ? result.pageName.trim() : '';
      if (observedName) identity.name = observedName;
      name = observedName || result.page?.name || identity.name || oldCurrent?.name || '';
    }
    const issue = {command: '/stats-fanpage', pageId: id, pageName: name, pageUrl: identity.url, reelId: null, reelUrl: null, checkedAt: observedAt};
    if (result.kind === 'skipped') {
      records.set(id, {error: {...issue, message: result.message}});
      return;
    }
    const metric = (raw, at, baseline) => ({raw, text: raw === null ? 'No data' : compact(raw),
      deltaText: raw !== null && finite(baseline?.raw) ? signed(raw - baseline.raw) : '', observedAt: raw === null ? null : at});
    const followerRaw = finite(result.followers) ? result.followers : null;
    const page = {order: 1, name, url: identity.url, checkedAt: observedAt,
      followers: metric(followerRaw, observedAt, old?.followers), reelCountText: `${cards.length}/${RULES.reelsPerPage}`,
      reelOrder: [], reels: {}, departedReels: []};
    const changes = [];
    for (const [index, card] of cards.entries()) {
      const rid = String(card.id), baseline = old?.reels[rid]?.views;
      const delta = finite(baseline?.raw) ? card.views - baseline.raw : null;
      const hours = validTime(baseline?.observedAt) ? (Date.parse(card.observedAt) - Date.parse(baseline.observedAt)) / 3600000 : 0;
      const rate = delta === 0 ? 0 : delta !== null && hours > 0 ? delta / hours : null;
      page.reelOrder.push(rid);
      page.reels[rid] = {order: index + 1, id: rid, url: `https://www.facebook.com/reel/${rid}/`,
        views: metric(card.views, card.observedAt, baseline),
        linked: oldCurrent?.reels[rid]?.linked === '✅' ? '✅' : linkedMarkerForViews(card.views),
        velocity: {rawPerHour: rate, text: rate === null ? '?' : rate === 0 ? '0' : `${compact(rate)}/H`},
        status: {kind: 'new', text: 'Reel mới'}};
      changes.push({id: rid, delta, rate});
    }
    for (const rid of shortUnconfirmed ? [] : oldCurrent?.reelOrder || []) if (!page.reels[rid]) {
      const reel = oldCurrent.reels[rid];
      if (reel.id) page.departedReels.push({order: reel.order, id: reel.id, url: reel.url});
    }
    records.set(id, {page, changes, shortUnconfirmed});
  }
  function build({validate = true} = {}) {
    if (records.size !== input.pageOrder.length) throw new Error('Stats run incomplete; keep checkpoint, do not finalize');
    const pages = {}, order = [], errors = [], changes = [];
    const current = {kind: 'full', checkedAt: input.checkedAt, comparisonText: '', rawTotals: {pageCount: 0, reelCount: 0, totalViews: 0},
      meta: Object.fromEntries(META_KEYS.map(key => [key, ''])), pageOrder: order, pages};
    for (const id of input.pageOrder) {
      const record = records.get(id);
      if (record.error) { errors.push(copy(record.error)); continue; }
      const page = copy(record.page);
      page.order = order.length + 1; order.push(id); pages[id] = page;
      changes.push(...record.changes.map(change => ({...change, pageId: id})));
    }
    const times = [...Object.values(pages).map(page => page.checkedAt), ...errors.map(error => error.checkedAt), input.checkedAt];
    current.checkedAt = times.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    const positive = changes.map(item => item.rate).filter(rate => rate > 0).sort((a, b) => a - b);
    const mid = Math.floor(positive.length / 2);
    const median = positive.length ? positive.length % 2 ? positive[mid] : (positive[mid - 1] + positive[mid]) / 2 : 0;
    for (const item of changes) {
      const reel = pages[item.pageId].reels[item.id], d = item.delta, v = item.rate;
      let kind, text;
      if (d === null) { kind = 'new'; text = 'Reel mới'; }
      else if (v === null) { kind = 'nodata'; text = 'Chưa đủ dữ liệu'; }
      else if (d < 0) { kind = 'down'; text = 'Giảm'; }
      else if (d === 0) { kind = 'flat'; text = 'Chững'; }
      else if (d >= RULES.statusTrendMinViews && v > RULES.statusTrendVelocityExclusive && v > median * RULES.statusTrendMedianMultiplier) { kind = 'trend'; text = 'Đang xu hướng'; }
      else if (d >= RULES.statusFastMinViews && v > RULES.statusFastVelocityExclusive) { kind = 'fast'; text = 'Tăng nhanh'; }
      else if (d >= RULES.statusGoodMinViews && v > RULES.statusGoodVelocityExclusive) { kind = 'good'; text = 'Tăng tốt'; }
      else { kind = 'light'; text = 'Tăng nhẹ'; }
      reel.status = {kind, text};
    }
    const totals = current.rawTotals;
    totals.pageCount = order.length; totals.reelCount = changes.length;
    totals.totalViews = changes.reduce((sum, item) => sum + pages[item.pageId].reels[item.id].views.raw, 0);
    const sameScope = JSON.stringify(source.current?.pageOrder) === JSON.stringify(order);
    const delta = sameScope && finite(source.current?.rawTotals.totalViews) ? totals.totalViews - source.current.rawTotals.totalViews : null;
    Object.assign(current.meta, {checkedAt: current.checkedAt, completionText: 'Hoàn tất', pageCountText: String(order.length), reelCountText: String(changes.length),
      totalViewsText: compact(totals.totalViews), totalViewsDeltaText: delta === null ? '' : signed(delta), totalViewsIcon: totalViewsIcon(totals.totalViews)});
    const ranked = changes.filter(item => item.rate > 0).sort((a, b) => b.rate - a.rate || b.delta - a.delta || pages[a.pageId].order - pages[b.pageId].order || pages[a.pageId].reels[a.id].order - pages[b.pageId].reels[b.id].order);
    if (ranked.length) {
      const top = ranked[0], page = pages[top.pageId], reel = page.reels[top.id];
      Object.assign(current.meta, {trendPageName: page.name, trendPageUrl: page.url, trendReelLabel: `Reel ${reel.order}`, trendDetail: `${reel.views.text} (${reel.views.deltaText}) · ${reel.velocity.text}`});
    }
    const followers = order.map(id => ({id, delta: finite(pages[id].followers.raw) && finite(source.baselines.full?.pages[id]?.followers.raw) ? pages[id].followers.raw - source.baselines.full.pages[id].followers.raw : null})).filter(item => item.delta !== null).sort((a, b) => b.delta - a.delta || pages[a.id].order - pages[b.id].order);
    if (followers.length) {
      const top = followers[0], page = pages[top.id];
      Object.assign(current.meta, {followersPageName: page.name, followersPageUrl: page.url, followersDetail: `${page.followers.text}${top.delta ? ` (${signed(top.delta)})` : ''}`});
    }
    const baseline = baselineFromCurrent(current);
    const unconfirmedIds = order.filter(id => records.get(id).shortUnconfirmed);
    if (unconfirmedIds.length) {
      current.meta.completionText = UNCONFIRMED_GRID_COMPLETION;
      for (const id of unconfirmedIds) {
        const previousPage = source.baselines.full?.pages[id];
        if (previousPage) baseline.pages[id] = previousPage;
      }
    }
    const candidate = {schema: source.schema, current, baselines: {full: baseline}, history: copy(source.history), integrity: null,
      statsScope: {...copy(input), checkedAt: current.checkedAt}};
    if (errors.length) candidate.runErrors = errors;
    if (validate) validateState(sealState(candidate));
    return candidate;
  }
  const nameCheckSummary = () => checkNames
    ? `Tên Fanpage: xác minh ${verifiedNames}/${input.pageOrder.length}, cập nhật ${updatedNames}, chưa xác minh ${input.pageOrder.length - verifiedNames}.`
    : '';
  return {accept, build, nameCheckSummary};
}

function createStatsReportPipeline({previous, scope, journal, batchPages = RULES.statsBatchPages}) {
  if (!Number.isInteger(batchPages) || batchPages < 1 || batchPages > RULES.statsBatchPages) throw new Error('Invalid stats batch size');
  const builder = createStatsReportBuilder({previous, scope, mode: journal.mode});
  for (const result of journal.checkpoint.results) builder.accept(result);
  let processing = Promise.resolve(), failure;
  const pending = [];
  function flush() {
    if (failure) throw failure;
    if (!pending.length) return;
    // One durable write for the entire batch. Retain the buffer if writing fails.
    journal.append(pending);
    const saved = pending.splice(0);
    processing = processing.then(() => new Promise(resolve => setImmediate(resolve))).then(() => {
      if (!failure) for (const snapshot of saved) builder.accept(snapshot);
    }).catch(error => { failure ||= error; });
  }
  return {
    // A scanner snapshot is complete in memory; durability is acknowledged only
    // by flush at the batch boundary. Do not call it saved before that boundary.
    onSnapshot(result) {
      if (failure) throw failure;
      if (pending.length >= batchPages) throw new Error('Unsaved batch must be flushed before accepting another Page');
      pending.push(copy(result));
      if (pending.length >= batchPages) flush();
    },
    flush,
    nameCheckSummary: builder.nameCheckSummary,
    get unsavedPages() { return pending.length; },
    async build() { flush(); await processing; if (failure) throw failure; return builder.build(); }
  };
}

// One fixed command for the browser-REPL transport fallback. No browser actions.
function recoverDelivery(output, htmlBase) {
  const jsonOutput = {...output};
  delete jsonOutput.htmlPath;
  delete jsonOutput.htmlBytes;
  const {statePath, runId, payloadHash, timestamp} = jsonOutput;
  if (path.extname(statePath) !== '.json') throw new Error('This stats journal already delivered an older report; start a new stats run for JSON output');
  const state = validateState(JSON.parse(fs.readFileSync(statePath, 'utf8')));
  if (state.integrity.runId !== runId || state.integrity.payloadHash !== payloadHash) throw new Error('Delivery receipt integrity mismatch');
  if (!htmlBase) return {...jsonOutput, deliveryPaths: {statePath}};
  const htmlPath = versionedPath(versionBasePath(htmlBase), timestamp);
  const {buildVerifiedHtml, verifyHtmlState} = require('./render-dashboard');
  let html;
  if (fs.existsSync(htmlPath)) {
    html = fs.readFileSync(htmlPath, 'utf8');
    verifyHtmlState(state, html);
  } else {
    html = buildVerifiedHtml(state);
    writeNewFile(htmlPath, html);
  }
  return {...jsonOutput, htmlPath, htmlBytes: Buffer.byteLength(html), deliveryPaths: {statePath, htmlPath}};
}
if (require.main === module) {
  try {
    const [journalPath, previousPath, stateBase, htmlBase, ...extra] = process.argv.slice(2);
    if (!journalPath || !previousPath || !stateBase || extra.length || (htmlBase && !/\.html$/i.test(htmlBase))) {
      throw new Error('Usage: node scripts/stats-report-pipeline.js JOURNAL PREVIOUS_STATE_OR_DASH STATE_BASE_JSON [HTML_BASE]');
    }
    const {metadata, checkpoint} = readJournal(journalPath);
    const previous = JSON.parse(fs.readFileSync(previousPath === '-' ? path.join(__dirname, '../assets/facebook-stats-data-template.json') : previousPath, 'utf8'));
    if (metadata.command !== '/stats-fanpage' || metadata.sourceRunId !== (previous.integrity?.runId || 'initial')) throw new Error('Stats journal/source mismatch');
    const scope = {checkedAt: metadata.checkedAt, pageOrder: metadata.scope, pages: metadata.pages};
    const builder = createStatsReportBuilder({previous, scope, mode: metadata.mode});
    for (const result of checkpoint.results) builder.accept(result);
    const candidate = builder.build({validate: false}); // The finalizer validates the sealed report.
    const candidateHash = calculatePayloadHash(candidate);
    const receiptPath = `${journalPath}.delivery.json`;
    if (fs.existsSync(receiptPath)) {
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      // Older receipts hashed the normalized candidate.
      if (receipt.candidateHash !== candidateHash && receipt.candidateHash !== sealState(candidate).integrity.payloadHash) {
        throw new Error('Completed run changed; start a new stats run');
      }
      process.stdout.write(JSON.stringify(recoverDelivery(receipt.output, htmlBase)) + '\n');
      process.exit(0);
    }
    const candidatePath = `${journalPath}.candidate.json`;
    const candidateText = JSON.stringify(candidate);
    if (fs.existsSync(candidatePath)) {
      if (fs.readFileSync(candidatePath, 'utf8') !== candidateText) throw new Error('Existing candidate differs from this run');
    } else fs.writeFileSync(candidatePath, candidateText, {flag: 'wx'});
    const output = finalizeState({candidate, statePath: stateBase, htmlPath: htmlBase, command: '/stats-fanpage',
      expectedSourceRunId: previous.integrity?.runId || null});
    const nameCheckSummary = builder.nameCheckSummary();
    if (nameCheckSummary) output.nameCheckSummary = nameCheckSummary;
    fs.writeFileSync(receiptPath, JSON.stringify({candidateHash, output}), {flag: 'wx'});
    process.stdout.write(JSON.stringify(output) + '\n');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {createStatsReportBuilder, createStatsReportPipeline};
