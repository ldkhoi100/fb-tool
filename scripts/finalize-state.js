#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('fs');
const path = require('path');
const {UNCONFIRMED_GRID_COMPLETION, hasUnconfirmedGrid, isLegacyGridComparison, reportAccessErrors, normalizeDeltaTexts, sealState, validateState, appendHistory, emptyHistory, normalizeUnchangedVelocity, buildChatSummary, measurementSkipped, compareMeasuredPages, dashboardCompactNumber} = require('./state-lib');
const {statsScopeFromInput} = require('./page-grid-rules');
const {jsonStateBasePath, versionBasePath, versionedPath, readLatestState, readPreparedState} = require('./state-files');

const commands = new Set(['/stats-fanpage', '/auto-update-link', '/tool-mate']);

function nextOutputPaths(baseStatePath, baseHtmlPath) {
  let timestamp = Date.now();
  while (true) {
    const statePath = versionedPath(baseStatePath, timestamp);
    const htmlPath = baseHtmlPath && versionedPath(baseHtmlPath, timestamp);
    if (!fs.existsSync(statePath) && (!htmlPath || !fs.existsSync(htmlPath))) {
      return {timestamp, statePath, ...(htmlPath && {htmlPath})};
    }
    timestamp += 1;
  }
}
function writeNewFile(filename, data) {
  fs.mkdirSync(path.dirname(path.resolve(filename)), {recursive: true});
  const descriptor = fs.openSync(filename, 'wx');
  try {
    try { fs.writeFileSync(descriptor, data, 'utf8'); }
    finally { fs.closeSync(descriptor); }
  } catch (error) {
    try { fs.unlinkSync(filename); } catch {}
    throw error;
  }
}
function finalizeState({candidate: input, statePath, htmlPath, command, expectedSourceRunId}) {
  const baseStatePath = jsonStateBasePath(statePath);
  const baseHtmlPath = htmlPath && versionBasePath(htmlPath);
  let candidate = normalizeDeltaTexts(input);
  if (command && candidate.runErrors?.some(error => error.command !== command)) throw new Error('Current run errors must use the invoked command');
  if (candidate.runErrors?.some(error => /Trang này hiện không hiển thị|This Page (?:isn't|is not) available(?: right now)?/i.test(error.message))) {
    throw new Error('Temporary Page-not-displaying panel must remain queued for retry, not finalized as skipped');
  }
  const prepared = readPreparedState(baseStatePath);
  const previous = prepared === undefined ? readLatestState(baseStatePath)?.state : prepared;
  if (expectedSourceRunId !== undefined && (previous?.integrity?.runId || null) !== expectedSourceRunId) {
    throw new Error('Finalizer source changed or is outside the conversation output folder');
  }
  if (command === '/stats-fanpage') {
    if (!candidate.statsScope && candidate.runErrors?.length) throw new Error('Stats run must preserve its original Page scope including skipped Pages');
    candidate.statsScope ||= statsScopeFromInput(candidate.current.checkedAt, candidate.current.pageOrder.map(pageId => ({pageId, name: candidate.current.pages[pageId].name, url: candidate.current.pages[pageId].url})));
    if (candidate.statsScope.checkedAt !== candidate.current.checkedAt) throw new Error('Stats scope timestamp must match this stats measurement');
  } else {
    if (previous?.statsScope) candidate.statsScope = previous.statsScope;
  }
  const previousCurrent = previous?.current || null;
  const measurementRun = Boolean(candidate.current && (!previousCurrent || candidate.current.checkedAt !== previousCurrent.checkedAt));
  if (measurementRun && previous?.baselines?.full && candidate.current) candidate = {...candidate, current: normalizeUnchangedVelocity(candidate.current, previous.baselines.full)};
  // Preserve the already-sealed history whenever a command candidate omits it or
  // was built from an older template; only a first write may source history from
  // the candidate itself.
  const inheritedHistory = previous?.history || candidate.history || emptyHistory();
  const unconfirmedGrid = hasUnconfirmedGrid(candidate);
  const skippedMeasurement = measurementSkipped(candidate);
  const samePageIds = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
  const scopeChanged = measurementRun && previousCurrent && !samePageIds(previousCurrent.pageOrder, candidate.current.pageOrder);
  const priorNote = previousCurrent?.meta?.comparisonText || '';
  const priorSubset = measurementSkipped(previous) || (!isLegacyGridComparison(priorNote) && /^(?:Cùng \d+ Page|Tổng đo được:)/.test(priorNote));
  const requestedIds = state => {
    if (state?.statsScope?.checkedAt === state?.current?.checkedAt && state?.statsScope) return state.statsScope.pageOrder;
    const skippedIds = reportAccessErrors(state).filter(error => error.command !== '/auto-update-link').map(error => error.pageId);
    return [...new Set([...(state?.current?.pageOrder || []), ...skippedIds])];
  };
  const requestedChanged = Boolean(measurementRun && previousCurrent && !samePageIds(requestedIds(candidate), requestedIds(previous)));
  if (candidate.current) {
    if (isLegacyGridComparison(candidate.current.comparisonText)) candidate.current.comparisonText = '';
    if (isLegacyGridComparison(candidate.current.meta.comparisonText)) {
      candidate.current.meta.comparisonText = '';
      if (measurementRun && previousCurrent && !scopeChanged && !skippedMeasurement) {
        candidate.current.meta.totalViewsDeltaText = compareMeasuredPages(candidate.current, previousCurrent).deltaText;
      }
    }
    if (unconfirmedGrid) candidate.current.meta.completionText = UNCONFIRMED_GRID_COMPLETION;
  }
  candidate = {...candidate, history: requestedChanged ? emptyHistory() : appendHistory(inheritedHistory, previousCurrent, candidate.current)};
  if (scopeChanged && !skippedMeasurement) {
    // Totals over different Page sets cannot be compared or charted as growth.
    candidate.current.comparisonText = candidate.current.meta.comparisonText = 'Không so sánh tổng do danh sách Page thay đổi';
    for (const key of ['pageCountDeltaText', 'reelCountDeltaText', 'totalViewsDeltaText']) candidate.current.meta[key] = '';
  }
  if (skippedMeasurement && candidate.current) {
    // Preserve prior baselines for Pages that could not be measured.
    if (!candidate.baselines?.full && !candidate.current.pageOrder.length && previous?.baselines?.full) candidate.baselines = {full: previous.baselines.full};
    if (candidate.baselines?.full) for (const error of reportAccessErrors(candidate)) {
      const oldPage = previous?.baselines?.full?.pages?.[error.pageId];
      if (oldPage) {
        candidate.baselines.full.pages[error.pageId] = oldPage;
        if (!candidate.baselines.full.pageOrder.includes(error.pageId)) candidate.baselines.full.pageOrder.push(error.pageId);
      }
    }
    candidate.current.meta.completionText = 'Hoàn tất, có Page bỏ qua';
    for (const key of ['pageCountDeltaText', 'reelCountDeltaText', 'totalViewsDeltaText']) candidate.current.meta[key] = '';
    if (!candidate.current.pageOrder.length) {
      candidate.current.rawTotals.totalViews = null;
      candidate.current.meta.totalViewsText = 'Không có dữ liệu';
    }
  }
  if (measurementRun && !requestedChanged && (skippedMeasurement || (priorSubset && scopeChanged))) {
    const comparison = compareMeasuredPages(candidate.current, previousCurrent);
    candidate.current.comparisonText = candidate.current.meta.comparisonText = comparison.note;
    candidate.current.meta.totalViewsDeltaText = comparison.deltaText;
  }
  if (measurementRun && skippedMeasurement && requestedChanged) {
    candidate.current.comparisonText = candidate.current.meta.comparisonText = 'Không so sánh tổng do danh sách Page thay đổi';
    candidate.current.meta.totalViewsDeltaText = '';
  }
  if (measurementRun && !skippedMeasurement && !scopeChanged && priorSubset) {
    candidate.current.comparisonText = candidate.current.meta.comparisonText = '';
  }
  if (measurementRun && skippedMeasurement) {
    if (candidate.current.pageOrder.length) {
      // Always retain the verified subtotal even when other Pages were skipped.
      candidate.current.rawTotals.totalViews = candidate.current.pageOrder.reduce((sum, id) => sum + candidate.current.pages[id].reelOrder.reduce((n, key) => n + (candidate.current.pages[id].reels[key].views.raw ?? 0), 0), 0);
      candidate.current.meta.totalViewsText = dashboardCompactNumber(candidate.current.rawTotals.totalViews);
    }
  }
  const accessErrors = reportAccessErrors(candidate);
  if (accessErrors.length) candidate.runErrors = accessErrors;
  else delete candidate.runErrors;
  const state = validateState(sealState(candidate, {preserveLinked: command === '/auto-update-link' || command === '/tool-mate'}));
  const json = JSON.stringify(state, null, 2) + '\n';
  const {timestamp, ...deliveryPaths} = nextOutputPaths(baseStatePath, baseHtmlPath);
  const html = deliveryPaths.htmlPath ? require('./render-dashboard').buildVerifiedHtml(state) : null;
  const chatSummary = buildChatSummary(state);
  writeNewFile(deliveryPaths.statePath, json);
  if (html !== null) {
    try { writeNewFile(deliveryPaths.htmlPath, html); }
    catch (error) { try { fs.unlinkSync(deliveryPaths.statePath); } catch {} throw error; }
  }
  return {...state.integrity, timestamp, ...deliveryPaths, deliveryPaths, chatSummary,
    stateBytes: Buffer.byteLength(json), ...(html !== null && {htmlBytes: Buffer.byteLength(html)})};
}

if (require.main === module) {
  const [candidatePath, statePath, third, fourth, ...extra] = process.argv.slice(2);
  const [htmlPath, command] = commands.has(third) && !fourth ? [undefined, third] : [third, fourth];
  if (!candidatePath || !statePath || extra.length || (htmlPath && !/\.html$/i.test(htmlPath)) || (command && !commands.has(command))) {
    console.error('Usage: node scripts/finalize-state.js CANDIDATE_JSON STATE_BASE_JSON [OUTPUT_BASE_HTML] [COMMAND]');
    process.exit(2);
  }
  try {
    const candidate = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
    console.log(JSON.stringify(finalizeState({candidate, statePath, htmlPath, command})));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = {finalizeState, writeNewFile};
