#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const path = require('node:path');
const {prepare, publish} = require('./profile-sync');
const {finalizeState} = require('./finalize-state');
const {validateState} = require('./state-lib');

function normalizeNameKey(value) {
  return String(value == null ? '' : value)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function selectDirectLinkTargets(state, selectors = {}) {
  const current = state && state.current;
  if (!current || !current.pages) throw new Error('Prepared report has no current measurement');
  const pages = new Set((selectors.pages || []).map(normalizeNameKey).filter(Boolean));
  const pageIds = new Set((selectors.pageIds || []).map(value => String(value == null ? '' : value).trim()).filter(Boolean));
  const reelIds = new Set((selectors.reelIds || []).map(value => String(value == null ? '' : value).trim()).filter(Boolean));
  const all = Boolean(selectors.all);
  if (!all && !pages.size && !pageIds.size && !reelIds.size) throw new Error('Specify --all or at least one --page/--page-id/--reel-id');
  const matches = [];
  for (const pageId of current.pageOrder || []) {
    const page = current.pages[pageId];
    if (!page) continue;
    for (const reelKey of page.reelOrder || []) {
      const reel = page.reels && page.reels[reelKey];
      if (!reel || reel.linked !== '☣️') continue;
      const pageMatch = pages.has(normalizeNameKey(page.name)) || pageIds.has(String(pageId));
      const reelMatch = reelIds.has(String(reelKey)) || reelIds.has(String(reel.id || ''));
      if (!all && !pageMatch && !reelMatch) continue;
      matches.push({pageId: String(pageId), pageName: page.name || '', reelId: String(reelKey), reelUrl: reel.url || ''});
    }
  }
  return matches;
}

function countLinkedMarkers(state) {
  const counts = {'✅': 0, '☣️': 0, '❌': 0};
  const current = state && state.current;
  for (const pageId of (current && current.pageOrder) || []) {
    const page = current.pages && current.pages[pageId];
    for (const reelKey of (page && page.reelOrder) || []) {
      const reel = page.reels && page.reels[reelKey];
      if (reel && Object.prototype.hasOwnProperty.call(counts, reel.linked)) counts[reel.linked] += 1;
    }
  }
  return counts;
}

function buildDirectLinkCandidate(preparedState, selectors = {}) {
  const matches = selectDirectLinkTargets(preparedState, selectors);
  const candidate = JSON.parse(JSON.stringify(preparedState));
  let updated = 0;
  for (const match of matches) {
    const reel = candidate.current.pages[match.pageId].reels[match.reelId];
    if (reel.linked === '☣️') {
      reel.linked = '✅';
      updated += 1;
    }
  }
  if (updated) {
    delete candidate.runErrors;
    candidate.integrity = null;
  }
  return {candidate, updated, matches};
}

function parseCli(argv) {
  const options = {all: false, pages: [], pageIds: [], reelIds: [], json: false, html: false, publish: false, help: false, positional: []};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--all') options.all = true;
    else if (token === '--page') options.pages.push(argv[++i]);
    else if (token === '--page-id') options.pageIds.push(argv[++i]);
    else if (token === '--reel-id') options.reelIds.push(argv[++i]);
    else if (token === '--json') options.json = true;
    else if (token === '--html') options.html = true;
    else if (token === '--publish') options.publish = true;
    else if (token === '--help' || token === '-h') options.help = true;
    else if (token.startsWith('--')) throw new Error('Unknown option: ' + token);
    else options.positional.push(token);
  }
  return options;
}

function usage() {
  return 'Usage: node scripts/auto-link-direct.js CONVERSATION RUN_DIR (--all | --page "<Page name>" | --page-id ID | --reel-id ID) [--html] [--publish] [--json]';
}

async function main(argv = process.argv.slice(2)) {
  const options = parseCli(argv);
  if (options.help) return {ok: true, usage: usage()};
  const [conversation, runDir] = options.positional;
  if (!conversation || !runDir || options.positional.length > 2) throw new Error(usage());
  const prepared = await prepare(conversation, path.resolve(runDir));
  const dir = prepared.runDir || path.resolve(runDir);
  const statePath = path.join(dir, 'fb_stats_data.json');
  if (!fs.existsSync(statePath)) throw new Error('Pinned report has no current report to update');
  const preparedState = validateState(JSON.parse(fs.readFileSync(statePath, 'utf8')));
  const built = buildDirectLinkCandidate(preparedState, options);
  if (!built.updated) throw new Error('No stored ☣️ Reel matches the requested direct conversion');
  const candidatePath = path.join(dir, 'fb_stats_data_direct.json');
  fs.writeFileSync(candidatePath, JSON.stringify(built.candidate, null, 2) + '\n');
  const htmlPath = options.html ? path.join(dir, 'fb_stats_html.html') : undefined;
  const finalized = finalizeState({candidate: built.candidate, statePath, htmlPath, command: '/auto-update-link'});
  let publishInfo = null;
  if (options.publish) {
    try {
      const result = await publish(conversation, finalized.deliveryPaths.statePath);
      publishInfo = {ok: true, status: result.status};
    } catch (error) {
      publishInfo = {ok: false, message: String(error.message || error)};
    }
  }
  const counts = countLinkedMarkers(built.candidate);
  return {
    ok: true,
    updated: built.updated,
    remainingWarnings: counts['☣️'],
    targetCount: built.matches.length,
    chatSummary: finalized.chatSummary,
    publish: publishInfo,
    deliveryPaths: {statePath: finalized.deliveryPaths.statePath, ...(finalized.deliveryPaths.htmlPath ? {htmlPath: finalized.deliveryPaths.htmlPath} : {})},
  };
}

if (require.main === module) {
  main().then(result => {
    if (result.usage) {
      process.stdout.write(result.usage + '\n');
      return;
    }
    if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(result) + '\n');
    else {
      process.stdout.write(result.chatSummary + '\n');
      process.stdout.write(`Đã chuyển trực tiếp ${result.updated} Reel ☣️ sang ✅; còn ${result.remainingWarnings} Reel ☣️.\n`);
      if (result.publish) process.stdout.write(result.publish.ok ? 'Đã cập nhật báo cáo lên fbtool.site.\n' : 'Chưa xác nhận được cập nhật báo cáo lên fbtool.site.\n');
    }
  }).catch(error => {
    if (process.argv.includes('--json')) process.stdout.write(JSON.stringify({ok: false, error: String(error.message || error)}) + '\n');
    else console.error(String(error.message || error));
    process.exitCode = 1;
  });
}

module.exports = {normalizeNameKey, selectDirectLinkTargets, countLinkedMarkers, buildDirectLinkCandidate, parseCli, usage, main};
