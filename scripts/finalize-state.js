#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('fs');
const path = require('path');
const {UNCONFIRMED_GRID_COMPLETION, hasUnconfirmedGrid, isLegacyGridComparison, reportAccessErrors, normalizeDeltaTexts, sealState, validateState, appendHistory, emptyHistory, normalizeUnchangedVelocity, buildChatSummary, measurementSkipped, dashboardCompactNumber} = require('./state-lib');
const {statsScopeFromInput} = require('./page-grid-rules');
const {jsonStateBasePath, versionBasePath, versionedPath, readLatestState, readPreparedState} = require('./state-files');

const commands = new Set(['/stats-fanpage', '/auto-update-link', '/tool-mate']);

function signedTotalDelta(value) {
  if (!Number.isFinite(value)) return '';
  if (value === 0) return '0';
  return `${value > 0 ? '+' : '-'}${dashboardCompactNumber(Math.abs(value))}`;
}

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
  if (candidate.current) {
    if (isLegacyGridComparison(candidate.current.comparisonText)) candidate.current.comparisonText = '';
    if (isLegacyGridComparison(candidate.current.meta.comparisonText)) {
      candidate.current.meta.comparisonText = '';
    }
    if (measurementRun) candidate.current.comparisonText = candidate.current.meta.comparisonText = '';
    if (unconfirmedGrid) candidate.current.meta.completionText = UNCONFIRMED_GRID_COMPLETION;
  }
  // Keep one continuous Views-by-measurement history: never clear on Page-list changes or errors.
  candidate = {...candidate, history: appendHistory(inheritedHistory, previousCurrent, candidate.current)};
  if (skippedMeasurement && candidate.current) {
    // Preserve prior baselines for Pages that could not be measured, and carry their last saved
    // Views into this measurement's total so errors never reset or drop the aggregate chart.
    if (!candidate.baselines?.full && !candidate.current.pageOrder.length && previous?.baselines?.full) candidate.baselines = {full: JSON.parse(JSON.stringify(previous.baselines.full))};
    let carriedViews = 0;
    if (candidate.baselines?.full) for (const error of reportAccessErrors(candidate)) {
      const oldPage = previous?.baselines?.full?.pages?.[error.pageId];
      if (oldPage && !candidate.current.pages[error.pageId]) {
        candidate.baselines.full.pages[error.pageId] = JSON.parse(JSON.stringify(oldPage));
        if (!candidate.baselines.full.pageOrder.includes(error.pageId)) candidate.baselines.full.pageOrder.push(error.pageId);
        const values = Object.values(oldPage.reels || {}).map(reel => reel?.views?.raw).filter(Number.isFinite);
        if (values.length) carriedViews += values.reduce((sum, value) => sum + value, 0);
      }
    }
    candidate.current.meta.completionText = 'Hoàn tất, có Page bỏ qua';
    const measuredTotal = candidate.current.pageOrder.reduce((sum, id) => sum + candidate.current.pages[id].reelOrder.reduce((n, key) => n + (candidate.current.pages[id].reels[key].views.raw ?? 0), 0), 0);
    if (candidate.current.pageOrder.length || carriedViews > 0) {
      candidate.current.rawTotals.totalViews = measuredTotal + carriedViews;
      candidate.current.meta.totalViewsText = dashboardCompactNumber(candidate.current.rawTotals.totalViews);
    } else {
      candidate.current.rawTotals.totalViews = null;
      candidate.current.meta.totalViewsText = 'Không có dữ liệu';
    }
  }
  if (measurementRun && candidate.current) {
    // Totals always compare against the previous measurement total, even when the Page list or coverage changed.
    const previousTotal = Number.isFinite(previousCurrent?.rawTotals?.totalViews) ? previousCurrent.rawTotals.totalViews : null;
    const currentTotal = Number.isFinite(candidate.current.rawTotals.totalViews) ? candidate.current.rawTotals.totalViews : null;
    candidate.current.meta.totalViewsDeltaText = previousTotal !== null && currentTotal !== null ? signedTotalDelta(currentTotal - previousTotal) : '';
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
