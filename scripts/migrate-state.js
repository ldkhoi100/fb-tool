#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('node:path');
const {SCHEMA_NAME, normalizeDeltaTexts, sealState, validateState, baselineFromCurrent} = require('./state-lib');

const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath || process.argv.length !== 4) {
  console.error('Usage: node scripts/migrate-state.js INPUT_STATE OUTPUT_JSON');
  process.exit(2);
}
function metric(value) {
  return {raw: value?.raw ?? null, text: value?.text ?? '', deltaText: value?.deltaText ?? '', observedAt: value?.observedAt ?? null};
}
function currentFromV1(report) {
  if (report === null) return null;
  const pageOrder = []; const pages = {};
  for (const sourcePage of report.pages || []) {
    const pageId = String(sourcePage.pageId || '');
    if (!pageId || pages[pageId]) throw new Error(`Cannot migrate duplicate/empty Page ID: ${pageId}`);
    pageOrder.push(pageId); const reelOrder = []; const reels = {}; let unresolved = 0;
    for (const sourceReel of sourcePage.reels || []) {
      const reelKey = sourceReel.id === null ? `_u${++unresolved}` : String(sourceReel.id);
      if (reels[reelKey]) throw new Error(`Cannot migrate duplicate Reel key ${reelKey} on Page ${pageId}`);
      reelOrder.push(reelKey);
      reels[reelKey] = {
        order: sourceReel.order, id: sourceReel.id === null ? null : String(sourceReel.id), url: sourceReel.url || '',
        views: metric(sourceReel.views),
        linked: sourceReel.linked, velocity: sourceReel.velocity, status: sourceReel.status
      };
    }
    pages[pageId] = {
      order: sourcePage.order, name: sourcePage.name || '', url: sourcePage.url || '', checkedAt: sourcePage.checkedAt,
      followers: metric(sourcePage.followers), reelCountText: sourcePage.reelCountText || '', reelOrder, reels,
      departedReels: sourcePage.departedReels || []
    };
  }
  return {
    kind: 'full', checkedAt: report.checkedAt, comparisonText: report.comparisonText || '',
    rawTotals: {pageCount: report.rawTotals?.pageCount ?? pageOrder.length, reelCount: report.rawTotals?.reelCount ?? Object.values(pages).reduce((sum, page) => sum + page.reelOrder.length, 0), totalViews: report.rawTotals?.totalViews ?? null},
    meta: Object.fromEntries(Object.entries(report.meta || {}).filter(([key]) => key !== 'interactionsText' && key !== 'interactionsDeltaText')),
    pageOrder, pages
  };
}
try {
  if (path.extname(outputPath) !== '.json') throw new Error('Migration output must use .json');
  const source = normalizeDeltaTexts(JSON.parse(fs.readFileSync(inputPath, 'utf8')));
  const write = state => { const sealed = validateState(sealState(state)); fs.writeFileSync(outputPath, JSON.stringify(sealed, null, 2) + '\n', 'utf8'); };
  if (source.schema === SCHEMA_NAME) {
    write(source);
  } else if (source.schemaVersion === 2) {
    write({schema: SCHEMA_NAME, current: source.current, baselines: source.baselines, history: source.history || {full: []}, integrity: null});
  } else if (source.schemaVersion === 1) {
    const current = currentFromV1(source.latestReport);
    const fullCurrent = currentFromV1(source.lastFullSnapshot);
    const viewsCurrent = currentFromV1(source.lastViewsSnapshot);
    const state = {
      schema: SCHEMA_NAME,
      current,
      baselines: {full: fullCurrent ? baselineFromCurrent(fullCurrent) : (viewsCurrent ? baselineFromCurrent(viewsCurrent) : null)},
      history: {full: []}
    };
    write(state);
  } else throw new Error('Unsupported FB Tool state schema');
  console.log(outputPath);
} catch (error) { console.error(error.message); process.exit(1); }
