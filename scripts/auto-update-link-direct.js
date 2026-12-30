#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');

const LINKED_MARK = '\u2623\uFE0F';
const LINKED_OK = '\u2705';

function extractReelId(value) {
  const text = String(value || '').trim();
  if (/^\d+$/.test(text)) return text;
  const match = /\/(?:reel|reels|video)\/(\d+)/i.exec(text);
  return match ? match[1] : null;
}

function uniqueList(values) {
  return [...new Set((values || []).map(value => String(value || '').trim()).filter(Boolean))];
}

// Build a /auto-update-link candidate that marks user-requested stored Reels ✅ without browser work.
// Only the Linked marker changes; metrics, timestamps, baselines, history and scope stay untouched.
function buildDirectLinkCandidate(state, options = {}) {
  if (!state || typeof state !== 'object' || !state.current || !state.current.pages) {
    throw new Error('A stored report with a current measurement is required');
  }
  const all = Boolean(options.all);
  const reelTargets = uniqueList(options.reels || []);
  const pageTargets = uniqueList(options.pages || []);
  if (!all && !reelTargets.length && !pageTargets.length) {
    throw new Error('Specify --all or at least one --reel / --page target');
  }
  const candidate = JSON.parse(JSON.stringify(state));
  delete candidate.integrity;
  delete candidate.runErrors;
  const selected = new Set();
  const changed = [];
  const alreadyLinked = [];
  const unmatched = [];
  const requestedReelIds = new Set();
  for (const target of reelTargets) {
    const id = extractReelId(target);
    if (!id) { unmatched.push({target, reason: 'invalid-reel'}); continue; }
    requestedReelIds.add(id);
  }
  const findReel = id => {
    for (const [pageId, page] of Object.entries(candidate.current.pages || {})) {
      if (page.reels && Object.prototype.hasOwnProperty.call(page.reels, id)) return {pageId, page, reel: page.reels[id]};
    }
    return null;
  };
  const matchedPages = new Map();
  for (const target of pageTargets) {
    const key = target.toLowerCase();
    const found = Object.entries(candidate.current.pages || {}).filter(([pageId, page]) =>
      pageId === target || String(page.name || '').trim().toLowerCase() === key || String(page.url || '').trim().toLowerCase() === key);
    if (!found.length) { unmatched.push({target, reason: 'page-not-found'}); continue; }
    for (const [pageId, page] of found) {
      matchedPages.set(pageId, page);
      for (const [rid, reel] of Object.entries(page.reels || {})) selected.add(rid);
    }
  }
  for (const id of requestedReelIds) {
    const found = findReel(id);
    if (!found) { unmatched.push({target: id, reason: 'reel-not-found'}); continue; }
    selected.add(id);
  }
  if (all) {
    for (const page of Object.values(candidate.current.pages || {})) {
      for (const [rid, reel] of Object.entries(page.reels || {})) selected.add(rid);
    }
  }
  for (const rid of [...selected]) {
    const found = findReel(rid);
    if (!found) { unmatched.push({target: rid, reason: 'reel-not-found'}); continue; }
    const {pageId, page, reel} = found;
    if (reel.linked === LINKED_MARK) {
      reel.linked = LINKED_OK;
      changed.push({pageId, pageName: page.name || '', reelId: reel.id || rid, reelOrder: reel.order || null, reelUrl: reel.url || ''});
    } else if (reel.linked === LINKED_OK) {
      alreadyLinked.push({pageId, pageName: page.name || '', reelId: reel.id || rid, reelOrder: reel.order || null, reelUrl: reel.url || ''});
    }
  }
  return {candidate, changed, alreadyLinked, unmatched, requested: selected.size};
}

function runCli(argv) {
  const positional = [];
  const options = {all: false, reels: [], pages: []};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--all') { options.all = true; continue; }
    if (arg === '--reel' || arg === '--page') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error('Missing value for ' + arg);
      (arg === '--reel' ? options.reels : options.pages).push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith('--')) throw new Error('Unknown option: ' + arg);
    positional.push(arg);
  }
  const [sourcePath, outputPath, ...extra] = positional;
  if (!sourcePath || !outputPath || extra.length) {
    throw new Error('Usage: node scripts/auto-update-link-direct.js SOURCE_STATE_JSON OUTPUT_CANDIDATE_JSON (--all | --reel <id|url>... | --page <page name|id|url>...)');
  }
  const state = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  const result = buildDirectLinkCandidate(state, options);
  fs.writeFileSync(outputPath, JSON.stringify(result.candidate) + '\n', 'utf8');
  const {candidate, ...summary} = result;
  return summary;
}

if (require.main === module) {
  try {
    process.stdout.write(JSON.stringify(runCli(process.argv.slice(2))) + '\n');
  } catch (error) {
    process.stderr.write(String(error && error.message || error) + '\n');
    process.exitCode = 1;
  }
}

module.exports = {buildDirectLinkCandidate, extractReelId, runCli};
