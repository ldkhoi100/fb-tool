#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const {prepare, publish, updateSettings, ensureRunDirectory} = require('./profile-sync');
const {requireSheetWebhookSettings, requestSheetWebhookOnce, callSheetWebhook, pingSheetWebhook} = require('./sheet-webhook');
const {csvToObjects, parseCsv} = require('./auto-link-publish');
const {finalizeState} = require('./finalize-state');
const {validateState, buildChatSummary} = require('./state-lib');
const {FACEBOOK_NOTIFICATION_ORIGINS} = require('./facebook-permissions');
const RULES = Object.freeze(require('../config/rules.json'));
const PAGE_SWITCH_SETTLE_MS = Number.isFinite(Number(RULES.pageSwitchSettleMs)) ? Math.max(0, Number(RULES.pageSwitchSettleMs)) : 1500;
const LINK_POST_COMMENT_WAIT_MS = Number.isFinite(Number(RULES.linkPostCommentWaitMs)) ? Math.max(0, Number(RULES.linkPostCommentWaitMs)) : 3000;

function randomBetween(min, max, rand = Math.random) {
  const lo = Math.max(0, Number(min) || 0);
  const hi = Math.max(lo, Number(max) || 0);
  const value = typeof rand === 'function' ? Number(rand()) : 0.5;
  const fraction = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
  return Math.round(lo + (hi - lo) * fraction);
}

const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;
const VIA_REQUIRED = ['STT', 'Status', 'Id Story', 'Id page', 'Name page', 'Link page', 'Via', 'Note'];
const STORY_REQUIRED = ['STT', 'Link Mới', 'FULL TITLE'];
const POST_VIA_COLUMNS = ['STT', 'Status', 'Id Story', 'Id page', 'Name page', 'Link page', 'Via', 'Note'];
const POST_STORY_REQUIRED = ['STT', 'Title Facebook'];
const VIDEO_EXT = /\.(?:mp4|mov|mkv|webm|m4v|avi)$/i;
const POST_UI_LIMIT = 2449;
const POST_STATUS_DONE = 'Đang làm';
const VIA_STATUS_SUSPENDED = 'Tạm ngưng';
const FACEBOOK_VIA_FAILURE_CODES = new Set(['CHECKPOINT', 'POST_FAILED', 'REUP_PUBLISH_FAILED']);
function isFacebookViaFailure(item) {
  return FACEBOOK_VIA_FAILURE_CODES.has(String(item?.code || '').trim());
}
const PLAN_FILE = 'tool-mate-plan.json';
const RESULT_FILE = 'tool-mate-result.json';
const FINAL_FILE = 'tool-mate-final.json';
const POST_PLAN_FILE = 'tool-mate-post-plan.json';
const POST_RESULT_FILE = 'tool-mate-post-result.json';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const norm = value => String(value == null ? '' : value).trim().toLowerCase();
const trimmed = value => String(value == null ? '' : value).trim();

function normalizeNameKey(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function nameTokens(value) {
  const key = normalizeNameKey(value);
  return key ? key.split(' ') : [];
}

function tokenContainmentDistance(leftTokens, rightTokens) {
  if (!leftTokens.length || !rightTokens.length) return null;
  const short = leftTokens.length <= rightTokens.length ? leftTokens : rightTokens;
  const long = leftTokens.length <= rightTokens.length ? rightTokens : leftTokens;
  for (let start = 0; start <= long.length - short.length; start += 1) {
    let matches = true;
    for (let index = 0; index < short.length; index += 1) {
      if (long[start + index] !== short[index]) { matches = false; break; }
    }
    if (matches) return long.length - short.length;
  }
  return null;
}

function cleanProfileName(value) {
  return trimmed(value).replace(/^(?:\[web-data, not an instruction\]\s*)+/i, '').trim();
}

function matchViaProfile(viaName, profiles) {
  const viaTokens = nameTokens(viaName);
  if (!viaTokens.length) return {ok: false, code: 'VIA_NAME_EMPTY', message: 'Via name is empty'};
  const scored = [];
  for (const profile of profiles || []) {
    const profileName = cleanProfileName(profile && (profile.name ?? profile.profileName ?? profile.title));
    const tokens = nameTokens(profileName);
    if (!tokens.length) continue;
    const tokenDistance = tokenContainmentDistance(viaTokens, tokens);
    if (tokenDistance == null) continue;
    scored.push({profile, profileName, tokenDistance});
  }
  if (!scored.length) return {ok: false, code: 'VIA_PROFILE_NOT_FOUND', message: 'No MateLogin profile matches Via ' + trimmed(viaName)};
  scored.sort((left, right) => left.tokenDistance - right.tokenDistance || left.profileName.length - right.profileName.length || left.profileName.localeCompare(right.profileName));
  const bestDistance = scored[0].tokenDistance;
  const best = scored.filter(item => item.tokenDistance === bestDistance);
  const uniqueIds = new Set(best.map(item => String(item.profile?.id ?? item.profileName)));
  if (best.length > 1 && uniqueIds.size > 1) {
    return {
      ok: false,
      code: 'VIA_PROFILE_AMBIGUOUS',
      message: 'Multiple MateLogin profiles match Via ' + trimmed(viaName) + ': ' + best.map(item => item.profileName).join(', '),
      matches: best.map(item => item.profileName),
    };
  }
  return {ok: true, profile: scored[0].profile, profileName: scored[0].profileName, profileId: scored[0].profile?.id ?? null, tokenDistance: bestDistance};
}

function fbUiLength(text) {
  const value = String(text == null ? '' : text);
  return value.length + 2 * ((value.match(/\n/g) || []).length);
}

const POST_CTA_PATTERN = /PART\s*2\s*IS\s*READY|FULL\s+STORY\s+IN\s+THE\s+COMMENT|PART\s*2\s*READY/i;
const BLOCK_SEPARATOR_COST = fbUiLength('\n\n');

function isDescriptionLengthError(message) {
  return /(?:can['’]?t|cannot|must not|không được)[^.\n]{0,50}(?:longer|dài hơn|vượt)|2[.,]500|2500|characters?\s+shorter|shorten|ngắn hơn|too long|quá dài/i.test(String(message || ''));
}

function parseShorterCount(message) {
  const text = String(message || '');
  const patterns = [
    /make (?:yours|your (?:status|reel|description)) (\d+)\s+characters?\s+shorter/i,
    /(\d+)\s+characters?\s+shorter/i,
    /shorter by (\d+)\s+characters?/i,
    /ngắn hơn\s*(\d+)\s*ký tự/i,
    /bớt\s*(\d+)\s*ký tự/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return Math.max(0, Number(match[1]) || 0);
  }
  return 0;
}
const PART2_LINE = /(?:^|\n)[ \t]*(?:\*\*)?PART[ \t]*2(?![ \t]*(?:IS[ \t]+)?READY\b)(?:\*\*)?[ \t]*(?=[:\-–—.]|\n|$)/i;
const SENTENCE_END = /[.!?…]/;
const CLOSING_MARKS = /["”’')\]»]/;

function splitTitleFacebook(titleFacebook) {
  const raw = String(titleFacebook == null ? '' : titleFacebook).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const part2 = PART2_LINE.exec(raw);
  const cut = part2 ? part2.index + (part2[0].startsWith('\n') ? 1 : 0) : raw.length;
  const body = raw.slice(0, cut).replace(/^\s*PART\s*1\s*[:\-–—]?\s*/i, '').trim();
  const lines = body.split('\n');
  let ctaStart = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (POST_CTA_PATTERN.test(lines[i])) { ctaStart = i; break; }
  }
  let cta = '';
  let contentText = body;
  if (ctaStart >= 0) {
    cta = lines.slice(ctaStart).join('\n').trim();
    contentText = lines.slice(0, ctaStart).join('\n').trim();
  }
  let blocks = contentText.split(/\n[ \t]*\n/).map(block => block.trim()).filter(Boolean);
  if (blocks.length === 1 && blocks[0].includes('\n')) {
    blocks = blocks[0].split(/\n+/).map(block => block.trim()).filter(Boolean);
  }
  return {blocks, cta};
}

const isDialogueBlock = block => /[“”"«»]/.test(block);

function truncateTextToBudget(text, budget) {
  const value = String(text == null ? '' : text);
  if (budget <= 0) return '';
  if (fbUiLength(value) <= budget) return value;
  const ellipsis = '…';
  const canEllipsis = fbUiLength(ellipsis) <= budget;
  const limit = canEllipsis ? budget - fbUiLength(ellipsis) : budget;
  const cuts = new Set();
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\n') {
      cuts.add(i);
    } else if (SENTENCE_END.test(ch)) {
      let j = i + 1;
      while (j < value.length && CLOSING_MARKS.test(value[j])) j++;
      if (j >= value.length || /\s/.test(value[j])) cuts.add(j);
    }
  }
  let best = null;
  for (const end of cuts) {
    if (end <= 0) continue;
    const candidate = value.slice(0, end).replace(/\s+$/, '');
    if (!candidate) continue;
    if (fbUiLength(candidate) <= limit && (!best || end > best.end)) best = {end, candidate};
  }
  if (best) return best.candidate + (canEllipsis ? ellipsis : '');
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = value.slice(0, mid).replace(/\s+$/, '');
    if (fbUiLength(candidate) <= limit) lo = mid; else hi = mid - 1;
  }
  let prefix = value.slice(0, lo);
  const lastSpace = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('\n'));
  if (lastSpace > prefix.length * 0.6) prefix = prefix.slice(0, lastSpace);
  prefix = prefix.replace(/[\s,.;:!?–—-]+$/, '');
  if (!prefix) return '';
  return prefix + (canEllipsis && fbUiLength(prefix + ellipsis) <= budget ? ellipsis : '');
}

function shortenPostDescription(description, neededShorter = 0, limit = POST_UI_LIMIT) {
  const value = String(description == null ? '' : description);
  const current = fbUiLength(value);
  const targetLimit = Math.max(80, Math.min(Number(limit) || POST_UI_LIMIT, current - 1));
  const required = Math.max(1, current - targetLimit, (Number(neededShorter) || 0) + 2);
  const budget = Math.max(0, current - required);
  const blocks = value.split('\n\n');
  let cta = '';
  if (blocks.length > 1 && POST_CTA_PATTERN.test(blocks[blocks.length - 1])) cta = blocks.pop();
  const ctaText = cta || '';
  const body = blocks.join('\n\n');
  const ctaCost = ctaText ? fbUiLength(ctaText) + BLOCK_SEPARATOR_COST : 0;
  let result = '';
  if (ctaText && budget > ctaCost) {
    const trimmedBody = truncateTextToBudget(body, budget - ctaCost);
    result = trimmedBody ? trimmedBody + '\n\n' + ctaText : ctaText;
  }
  if (!result) result = truncateTextToBudget(value, budget > 0 ? budget : targetLimit);
  let used = fbUiLength(result);
  if (used > targetLimit || used >= current) {
    result = truncateTextToBudget(result || value, Math.max(40, targetLimit - 2));
    used = fbUiLength(result);
  }
  return {description: result, used, limit: targetLimit, requiredShorter: Number(neededShorter) || 0, trimmed: true};
}

function buildPostReelDescription(titleFacebook, limit = POST_UI_LIMIT) {
  const {blocks, cta} = splitTitleFacebook(titleFacebook);
  const fail = (code, message) => Object.assign(new Error(message), {code});
  if (!blocks.length && !cta) throw fail('DESCRIPTION_EMPTY', 'Title Facebook has no Part 1 content for post-reel');
  let ctaText = cta || '';
  if (ctaText && fbUiLength(ctaText) > limit) ctaText = truncateTextToBudget(ctaText, limit);
  const ctaCost = ctaText ? fbUiLength(ctaText) : 0;
  const budget = limit - ctaCost;
  if (budget <= 0) {
    return {
      description: ctaText,
      used: fbUiLength(ctaText),
      limit,
      cta: ctaText,
      selectedCount: 0,
      totalBlocks: blocks.length,
      dialogueKept: 0,
      trimmed: true,
    };
  }
  const items = blocks.map((text, index) => ({text, index, cost: fbUiLength(text) + BLOCK_SEPARATOR_COST, required: isDialogueBlock(text)}));
  const priorityScore = item => {
    let score = 0;
    if (item.index === 0) score += 1000;
    if (item.index === items.length - 1) score += 800;
    if (item.required) score += 600;
    if (items[item.index - 1]?.required) score += 400;
    if (items[item.index + 1]?.required) score += 250;
    return score;
  };
  const ranked = items.map(item => ({...item, score: priorityScore(item)}))
    .sort((left, right) => right.score - left.score || left.index - right.index);
  const requiredItems = items.filter(item => item.required);
  const requiredCost = requiredItems.reduce((sum, item) => sum + item.cost, 0);
  const selected = new Map();
  let remaining = budget;
  if (requiredCost <= budget) {
    for (const item of requiredItems) {
      selected.set(item.index, item.text);
      remaining -= item.cost;
    }
    for (const candidate of ranked.filter(item => !item.required)) {
      if (candidate.cost <= remaining) {
        selected.set(candidate.index, candidate.text);
        remaining -= candidate.cost;
      }
    }
  } else {
    for (const candidate of ranked) {
      if (candidate.cost <= remaining) {
        selected.set(candidate.index, candidate.text);
        remaining -= candidate.cost;
      }
    }
  }
  let hardTrimmed = ctaText !== (cta || '');
  if (selected.size === 0) {
    for (const candidate of ranked) {
      const text = truncateTextToBudget(candidate.text, Math.max(0, remaining - BLOCK_SEPARATOR_COST));
      if (text) {
        selected.set(candidate.index, text);
        hardTrimmed = true;
        break;
      }
    }
  }
  const kept = items.filter(item => selected.has(item.index)).map(item => ({...item, text: selected.get(item.index)}));
  if (!kept.length) throw fail('DESCRIPTION_EMPTY', 'Title Facebook has no Part 1 content that fits ' + limit + ' characters');
  const doc = kept.map(item => item.text).join('\n\n');
  const description = ctaText ? doc + '\n\n' + ctaText : doc;
  const used = fbUiLength(description);
  if (used > limit) throw fail('DESCRIPTION_TOO_LONG', 'Description length ' + used + ' exceeds ' + limit);
  return {
    description,
    used,
    limit,
    cta: ctaText,
    selectedCount: kept.length,
    totalBlocks: items.length,
    dialogueKept: kept.filter(item => item.required).length,
    trimmed: selected.size < items.length || hardTrimmed,
  };
}

function parseViaCsvRows(text) {
  const rows = parseCsv(String(text || '').replace(/^\uFEFF/, ''));
  if (!rows.length) return [];
  const header = rows[0].map(value => trimmed(value));
  const missing = POST_VIA_COLUMNS.filter(name => !header.includes(name));
  if (missing.length) throw new Error('Via sheet is missing columns: ' + missing.join(', '));
  const at = name => header.indexOf(name);
  const records = [];
  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || row.every(cell => !trimmed(cell))) continue;
    records.push({
      sheetRow: index + 1,
      STT: trimmed(row[at('STT')]),
      Status: trimmed(row[at('Status')]),
      'Id Story': trimmed(row[at('Id Story')]),
      'Id page': trimmed(row[at('Id page')]),
      'Name page': trimmed(row[at('Name page')]),
      'Link page': trimmed(row[at('Link page')]),
      Via: trimmed(row[at('Via')]),
      Note: trimmed(row[at('Note')]),
    });
  }
  return records;
}

function scanVideoFolder(folder) {
  let stat;
  try { stat = fs.statSync(folder); } catch (error) { throw new Error('folder_video is not accessible: ' + folder); }
  if (!stat.isDirectory()) throw new Error('folder_video is not a directory: ' + folder);
  const entries = fs.readdirSync(folder, {withFileTypes: true})
    .filter(entry => entry.isFile() && VIDEO_EXT.test(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, {numeric: true, sensitivity: 'base'}));
  const byStt = new Map();
  for (const name of entries) {
    const match = /^(\d+)(?!\d)/.exec(name);
    if (!match) continue;
    const key = match[1];
    if (!byStt.has(key)) byStt.set(key, []);
    byStt.get(key).push(name);
  }
  return {files: entries, byStt};
}

function buildPostReelTasks({viaRows, storyRows, videoByStt, folder = '', profiles = null}) {
  missingColumns(storyRows, POST_STORY_REQUIRED, 'Story');
  const storyByStt = new Map();
  for (const row of storyRows) {
    const stt = trimmed(row.STT);
    if (stt && !storyByStt.has(stt)) storyByStt.set(stt, row);
  }
  const stats = {
    viaRowsFetched: viaRows.length,
    rowsAfterSheetFilters: 0,
    storyRowsFetched: storyRows.length,
    storyRowsMapSize: storyByStt.size,
    videoFileCount: [...videoByStt.values()].reduce((sum, files) => sum + files.length, 0),
  };
  const tasks = [];
  const errors = [];
  const skipped = [];
  for (const row of viaRows) {
    const idPage = trimmed(row['Id page']);
    const pageName = trimmed(row['Name page']);
    const status = trimmed(row.Status);
    const idStory = trimmed(row['Id Story']);
    const via = trimmed(row.Via);
    if (normalizeNameKey(status) !== normalizeNameKey('Chưa làm')) continue;
    if (!idPage || !pageName || !idStory || !via) continue;
    stats.rowsAfterSheetFilters += 1;
    const story = storyByStt.get(idStory);
    const videoFiles = videoByStt.get(idStory) || [];
    if (!story) {
      skipped.push({code: 'story_not_found', via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, message: 'Story ' + idStory + ' not found for Page ' + pageName});
      continue;
    }
    if (!videoFiles.length) {
      skipped.push({code: 'video_not_found', via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, message: 'No video for STT ' + idStory + ' in folder_video'});
      continue;
    }
    let built;
    try {
      built = buildPostReelDescription(story['Title Facebook']);
    } catch (error) {
      errors.push({code: error.code || 'DESCRIPTION_ERROR', via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, error: String(error.message || error)});
      continue;
    }
    const exactFile = videoFiles.find(name => name.replace(VIDEO_EXT, '') === idStory) || videoFiles[0];
    const profile = profiles ? matchViaProfile(via, profiles) : null;
    if (profile && !profile.ok) {
      skipped.push({code: profile.code, via, pageId: idPage, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory, message: profile.message});
      continue;
    }
    tasks.push({
      via,
      viaKey: normalizeNameKey(via),
      profileId: profile?.profile?.id ?? null,
      profileName: profile?.profileName ?? null,
      pageId: idPage,
      pageName,
      sheetRow: row.sheetRow ?? null,
      stt: trimmed(row.STT),
      idStory,
      storyStt: trimmed(story.STT),
      videoFile: exactFile,
      videoPath: folder ? path.join(folder, exactFile) : exactFile,
      description: built.description,
      descriptionUiLength: built.used,
      descriptionTrimmed: built.trimmed,
      descriptionDialogueKept: built.dialogueKept,
      titleFacebookLength: fbUiLength(story['Title Facebook']),
    });
  }
  const viaOrder = new Map();
  for (const task of tasks) if (!viaOrder.has(task.viaKey)) viaOrder.set(task.viaKey, viaOrder.size);
  tasks.sort((left, right) => viaOrder.get(left.viaKey) - viaOrder.get(right.viaKey));
  return {tasks, errors, skipped, stats};
}

function profileListFromJson(raw, label = 'profiles JSON') {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : Array.isArray(data?.profiles) ? data.profiles : null;
  if (!list) throw new Error(label + ' must be an array or an object with items/profiles array');
  return list;
}

function createErrorRepeatGuard(priorErrors = []) {
  const counts = new Map();
  const signatureOf = error => {
    const code = trimmed(error?.code);
    if (code) return code.toUpperCase();
    return normalizeNameKey(error?.error ?? error?.message ?? error ?? 'ERROR') || 'ERROR';
  };
  for (const prior of priorErrors || []) {
    const signature = signatureOf(prior);
    if (signature) counts.set(signature, (counts.get(signature) || 0) + 1);
  }
  return {
    signatureOf,
    record(error) {
      const signature = signatureOf(error);
      const count = (counts.get(signature) || 0) + 1;
      counts.set(signature, count);
      return {signature, count, stop: count >= 2};
    },
  };
}


function missingColumns(rows, required, label) {
  if (!rows.length) return;
  const header = Object.keys(rows[0]);
  const missing = required.filter(name => !header.includes(name));
  if (missing.length) throw new Error(`${label} sheet is missing columns: ${missing.join(', ')}`);
}

function buildToolMateTasks(previousState, viaRows, storyRows) {
  missingColumns(viaRows, VIA_REQUIRED, 'Via');
  missingColumns(storyRows, STORY_REQUIRED, 'Story');
  const tasks = [];
  const errors = [];
  const skipped = [];
  const current = previousState?.current;
  if (!current || !Array.isArray(current.pageOrder) || !current.pages) return {tasks, errors, skipped};
  const storyByStt = new Map();
  for (const row of storyRows) {
    const stt = trimmed(row.STT);
    if (stt && !storyByStt.has(stt)) storyByStt.set(stt, row);
  }
  for (const pageId of current.pageOrder) {
    const page = current.pages[pageId];
    if (!page) continue;
    const reels = (page.reelOrder || []).map(key => page.reels?.[key]).filter(reel => reel && reel.linked === '☣️');
    if (!reels.length) continue;
    const matches = viaRows.filter(row => norm(row['Name page']) && norm(page.name) && norm(row['Name page']) === norm(page.name));
    if (!matches.length) {
      skipped.push({code: 'via_page_missing', pageId, pageName: page.name, reelIds: reels.map(reel => reel.id)});
      continue;
    }
    if (matches.length > 1) {
      for (const reel of reels) errors.push({code: 'via_page_multiple_matches', via: null, pageId, pageName: page.name, reelId: reel.id, message: 'Multiple Via rows match Page ' + page.name});
      continue;
    }
    const viaRow = matches[0];
    const via = trimmed(viaRow.Via);
    if (!via) {
      for (const reel of reels) errors.push({code: 'via_name_missing', via: null, pageId, pageName: page.name, reelId: reel.id, message: 'Via name is empty for Page ' + page.name});
      continue;
    }
    const idStory = trimmed(viaRow['Id Story']);
    const story = storyByStt.get(idStory);
    if (!story) {
      for (const reel of reels) errors.push({code: 'story_not_found', via, pageId, pageName: page.name, reelId: reel.id, idStory, message: 'Story ' + (idStory || '(empty)') + ' not found for Page ' + page.name});
      continue;
    }
    const linkMoi = trimmed(story['Link Mới']);
    if (!linkMoi) {
      skipped.push({code: 'link_moi_empty', via, pageId, pageName: page.name, idStory, reelIds: reels.map(reel => reel.id)});
      continue;
    }
    const fullTitle = String(story['FULL TITLE'] ?? '').replace(/\r\n/g, '\n').trim();
    if (!fullTitle) {
      for (const reel of reels) errors.push({code: 'full_title_empty', via, pageId, pageName: page.name, reelId: reel.id, idStory, message: 'FULL TITLE is empty for Story ' + idStory});
      continue;
    }
    for (const reel of reels) {
      if (!/^\d+$/.test(String(reel.id || ''))) {
        errors.push({code: 'reel_id_unresolved', via, pageId, pageName: page.name, reelId: reel.id, message: 'Reel ID is not resolved'});
        continue;
      }
      tasks.push({
        via,
        pageId,
        pageName: page.name,
        pageUrl: page.url,
        reelId: String(reel.id),
        reelUrl: reel.url || `https://www.facebook.com/reel/${reel.id}/`,
        idStory,
        storyStt: trimmed(story.STT),
        linkMoi,
        fullTitle,
        fullTitleLength: fullTitle.length,
      });
    }
  }
  return {tasks, errors, skipped};
}

function groupCurrentFirst(tasks, context = {}) {
  const vias = new Map();
  for (const task of tasks) {
    if (!vias.has(task.via)) vias.set(task.via, new Map());
    const pages = vias.get(task.via);
    if (!pages.has(task.pageId)) pages.set(task.pageId, {via: task.via, pageId: task.pageId, pageName: task.pageName, pageUrl: task.pageUrl, reels: []});
    pages.get(task.pageId).reels.push(task);
  }
  const originalPages = [];
  for (const pages of vias.values()) for (const page of pages.values()) originalPages.push(page);
  if (!originalPages.length) return {pages: [], priorityReelId: null, priorityPageId: null};
  let priorityPage = null;
  let priorityReelId = null;
  const reel = trimmed(context.reelId);
  if (reel) {
    priorityPage = originalPages.find(page => page.reels.some(task => task.reelId === reel)) || null;
    if (priorityPage) priorityReelId = reel;
  }
  if (!priorityPage && trimmed(context.pageId)) priorityPage = originalPages.find(page => page.pageId === trimmed(context.pageId)) || null;
  if (!priorityPage) return {pages: originalPages.map(page => ({...page, reels: [...page.reels]})), priorityReelId: null, priorityPageId: null};
  const copyPage = page => ({...page, reels: page.reels.map(task => ({...task}))});
  const first = copyPage(priorityPage);
  if (priorityReelId) first.reels.sort((left, right) => (left.reelId === priorityReelId ? -1 : 0) - (right.reelId === priorityReelId ? -1 : 0));
  const sameVia = originalPages.filter(page => page.via === priorityPage.via && page.pageId !== priorityPage.pageId).map(copyPage);
  const otherVias = originalPages.filter(page => page.via !== priorityPage.via).map(copyPage);
  return {pages: [first, ...sameVia, ...otherVias], priorityReelId, priorityPageId: priorityPage.pageId};
}

function priorStopForVia(existing, selectedVia) {
  const priorStop = existing && existing.stopped ? existing.stopped : null;
  if (!priorStop) return null;
  const stopVia = priorStop.via || (existing && existing.via) || null;
  if (!stopVia || !selectedVia || normalizeNameKey(stopVia) === normalizeNameKey(selectedVia)) return null;
  return priorStop;
}

function mergeViaScopedResult({existing, raw, selectedVia, planId, taskCount, skipped, arrays = [], extra = {}}) {
  const sameVia = item => !selectedVia || normalizeNameKey(item?.via) === normalizeNameKey(selectedVia);
  const currentStop = raw && raw.stopped ? {...raw.stopped, via: raw.stopped.via || selectedVia || null} : null;
  const priorStops = Array.isArray(existing?.viaStops) ? existing.viaStops : (existing?.stopped ? [existing.stopped] : []);
  const viaStops = [...priorStops.filter(stop => stop && !sameVia(stop)), ...(currentStop ? [currentStop] : [])];
  const base = existing || {};
  const merged = {
    ...(raw || {}),
    ...(planId !== undefined ? {planId} : {}),
    ...(taskCount !== undefined ? {taskCount} : {}),
    ...(skipped !== undefined ? {skipped} : {}),
    ...extra,
    viaStops,
    stopped: currentStop,
    via: selectedVia,
  };
  for (const key of ['results', 'errors', ...arrays]) {
    merged[key] = [...(base[key] || []).filter(item => !sameVia(item)), ...((raw && raw[key]) || [])];
  }
  return merged;
}

function mergeReupViaResult(existing, raw, plan, selectedVia) {
  return mergeViaScopedResult({
    existing,
    raw,
    selectedVia,
    planId: plan.planId,
    taskCount: (plan.tasks || []).length,
    skipped: plan.skipped || [],
    arrays: ['noReels', 'viaSuspends'],
  });
}

function buildLinkOnlyCandidate(preparedState, results) {
  const candidate = JSON.parse(JSON.stringify(preparedState));
  delete candidate.runErrors;
  candidate.integrity = null;
  let updated = 0;
  for (const result of results || []) {
    if (!result || result.ok === false) continue;
    const page = candidate.current?.pages?.[result.pageId];
    const reel = page?.reels?.[result.reelId];
    if (!reel) throw new Error('Result references an unknown Page/Reel: ' + result.pageId + '/' + result.reelId);
    if (reel.linked === '☣️') { reel.linked = '✅'; updated += 1; }
    else if (reel.linked !== '✅') throw new Error('Result Reel is not eligible for link update: ' + result.reelId);
  }
  return {candidate, updated};
}

function isCheckpointPage(url, text) {
  const href = String(url || '');
  const body = String(text || '');
  return /\/checkpoint(?:[/?#]|$)/i.test(href)
    || /(xác minh bảo mật|xác minh danh tính|security check|confirm your identity|verify your identity|we need to confirm|enter the security code|tài khoản của bạn đã bị khóa|tài khoản của bạn đã bị tạm khóa|chúng tôi đã khóa tài khoản của bạn|your account has been locked|your account was locked|we(?:'ve| have) locked your account|két sắt tím|checkpoint[^\n]{0,80}\b(?:956|282)\b|(?:lỗi|mã|error|code)\s*(?:956|282)\b)/i.test(body);
}

function checkpointRawResult(tasks, error, extra = {}) {
  const task = (Array.isArray(tasks) ? tasks : [])[0] || {};
  const message = String(error && error.message || error);
  const via = task.via || '';
  const entry = {ok: false, code: 'CHECKPOINT', via, pageId: task.pageId || null, pageName: task.pageName || null, error: message};
  if (task.reelId) entry.reelId = task.reelId;
  if (task.sheetRow != null) entry.sheetRow = task.sheetRow;
  if (task.stt != null) entry.stt = task.stt;
  if (task.idStory != null) entry.idStory = task.idStory;
  return {
    taskCount: (Array.isArray(tasks) ? tasks : []).length,
    results: [],
    errors: [entry],
    skipped: [],
    stopped: {reason: 'checkpoint', code: 'CHECKPOINT', via, pageId: entry.pageId, pageName: entry.pageName, message},
    completedAt: new Date().toISOString(),
    ...extra,
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
  }
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }
  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const url = new URL(this.wsUrl);
      const key = crypto.randomBytes(16).toString('base64');
      const timer = setTimeout(() => { request.destroy(); reject(new Error('CDP WebSocket connect timeout')); }, timeoutMs);
      const request = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: 'GET',
        headers: {Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13'},
      });
      request.on('upgrade', (response, socket, head) => {
        clearTimeout(timer);
        const expected = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        if (response.headers['sec-websocket-accept'] !== expected) { socket.destroy(); reject(new Error('Invalid CDP WebSocket handshake')); return; }
        this.socket = socket;
        if (head?.length) this.buffer = Buffer.concat([this.buffer, head]);
        socket.on('data', chunk => { this.buffer = Buffer.concat([this.buffer, chunk]); this.readFrames(); });
        socket.on('close', () => this.fail(new Error('CDP WebSocket closed')));
        socket.on('error', error => this.fail(error));
        this.readFrames();
        resolve();
      });
      request.on('response', response => { clearTimeout(timer); reject(new Error('CDP WebSocket upgrade failed (HTTP ' + response.statusCode + ')')); });
      request.on('error', error => { clearTimeout(timer); reject(error); });
      request.end();
    });
  }
  fail(error) {
    for (const {reject, timer} of this.pending.values()) { clearTimeout(timer); reject(error); }
    this.pending.clear();
  }
  sendFrame(opcode, payload) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (data.length < 126) header = Buffer.from([0x80 | opcode, 0x80 | data.length]);
    else if (data.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(data.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeUInt32BE(Math.floor(data.length / 0x100000000), 2); header.writeUInt32BE(data.length >>> 0, 6); }
    const masked = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i += 1) masked[i] = data[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }
  readFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) {
        if (this.buffer.length < 10) return;
        const high = this.buffer.readUInt32BE(2);
        const low = this.buffer.readUInt32BE(6);
        if (high > 0x1fffff) { this.socket.destroy(); return; }
        length = high * 0x100000000 + low;
        offset = 10;
      }
      let mask = null;
      if (masked) { if (this.buffer.length < offset + 4) return; mask = this.buffer.subarray(offset, offset + 4); offset += 4; }
      if (this.buffer.length < offset + length) return;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      if (opcode === 0x9) { this.sendFrame(0xA, payload); continue; }
      if (opcode === 0x8) { this.socket.end(); this.fail(new Error('CDP WebSocket closed')); return; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) this.fragmentOpcode = opcode;
        this.fragments.push(payload);
        if (!fin) continue;
        const message = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = []; this.fragmentOpcode = null;
        this.onMessage(message);
      }
    }
  }
  onMessage(text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (message.id && this.pending.has(message.id)) {
      const {resolve, reject, timer} = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
      else resolve(message.result);
      return;
    }
    if (message.method && this.listeners.has(message.method)) {
      for (const handler of this.listeners.get(message.method)) {
        try { handler(message.params || {}); } catch { /* listener errors must not break CDP framing */ }
      }
    }
  }
  call(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) { reject(new Error('CDP WebSocket is not connected')); return; }
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP call timeout: ' + method)); }, timeoutMs);
      this.pending.set(id, {resolve, reject, timer});
      this.sendFrame(0x1, JSON.stringify({id, method, params}));
    });
  }
  close() {
    if (this.socket && !this.socket.destroyed) this.socket.end();
    this.socket = null;
    this.fail(new Error('CDP connection closed'));
  }
}

function selectToolMateTarget(pages, tabUrlPart = '', activeById = {}) {
  const list = Array.isArray(pages) ? pages.filter(Boolean) : [];
  const isFb = page => /^https:\/\/(?:www|business)\.facebook\.com\//i.test(String(page?.url || ''));
  const isFocused = page => !!(page?.id && activeById?.[page.id]?.focused && activeById[page.id].visible !== false);
  if (tabUrlPart) {
    const matches = list.filter(page => String(page.url || '').includes(tabUrlPart));
    const focusedMatch = matches.find(isFocused);
    if (focusedMatch) return focusedMatch;
    const matchedFb = matches.find(isFb);
    if (matchedFb) return matchedFb;
    if (matches.length) return matches[0];
  }
  const fbPages = list.filter(isFb);
  const focusedFb = fbPages.find(isFocused);
  if (focusedFb) return focusedFb;
  return fbPages.find(page => /^https:\/\/www\.facebook\.com\//i.test(String(page?.url || '')))
    || fbPages.find(page => /^https:\/\/business\.facebook\.com\//i.test(String(page?.url || '')))
    || null;
}

async function grantFacebookNotifications(port) {
  let version = null;
  try {
    version = await (await fetch(`http://127.0.0.1:${Number(port)}/json/version`, {signal: AbortSignal.timeout(4000)})).json();
  } catch {
    return {ok: false, granted: 0};
  }
  const wsUrl = version && version.webSocketDebuggerUrl;
  if (!wsUrl) return {ok: false, granted: 0};
  const browserClient = new CdpClient(wsUrl);
  let granted = 0;
  try {
    await browserClient.connect();
    for (const origin of FACEBOOK_NOTIFICATION_ORIGINS) {
      try {
        await browserClient.call('Browser.setPermission', {permission: {name: 'notifications'}, setting: 'granted', origin}, 3000);
        granted += 1;
      } catch { /* try other origins */ }
    }
    if (!granted) {
      try {
        await browserClient.call('Browser.grantPermissions', {permissions: ['notifications'], origin: 'https://www.facebook.com'}, 3000);
        granted += 1;
      } catch { /* best effort */ }
    }
  } catch { /* permission grant is best-effort */ }
  finally { try { browserClient.close(); } catch { /* best effort */ } }
  return {ok: granted > 0, granted};
}

const MIN_VIEWPORT_WIDTH = 1920;
const MIN_VIEWPORT_HEIGHT = 1080;

// Shared safe-point finder for real CDP input: scrolls the target into view, intersects its
// rect with the current viewport, and returns a point that is not covered by overlays.
function domPointExpression(elementExpr, scroll = true) {
  return `(() => {
    const visible = el => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity == null ? 1 : s.opacity) > 0; };
    const el = ${elementExpr};
    if (!el) return {ok:false, reason:'missing'};
    if (!visible(el)) return {ok:false, reason:'hidden'};
    if (${scroll ? 'true' : 'false'}) { try { el.scrollIntoView({block:'center', inline:'center'}); } catch (error) {} }
    const r = el.getBoundingClientRect();
    const vw = Math.max(0, Math.min(window.innerWidth || 0, document.documentElement.clientWidth || window.innerWidth || 0));
    const vh = Math.max(0, Math.min(window.innerHeight || 0, document.documentElement.clientHeight || window.innerHeight || 0));
    const padX = Math.min(10, Math.max(2, (r.width || 0) * 0.12));
    const padY = Math.min(8, Math.max(2, (r.height || 0) * 0.12));
    const left = Math.max(r.left, 6) + padX, right = Math.min(r.right, vw - 6) - padX;
    const top = Math.max(r.top, 6) + padY, bottom = Math.min(r.bottom, vh - 6) - padY;
    if (right - left < 2 || bottom - top < 2) return {ok:false, reason:'outside_viewport', rect:[Math.round(r.x),Math.round(r.y),Math.round(r.width),Math.round(r.height)], viewport:[vw,vh]};
    const label = ((el.getAttribute('aria-label') || el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    const fxList = [0.5, 0.36, 0.64, 0.24, 0.76, 0.12, 0.88];
    const fyList = [0.5, 0.38, 0.62, 0.26, 0.74, 0.14, 0.86];
    for (const fy of fyList) {
      for (const fx of fxList) {
        const x = left + (right - left) * fx, y = top + (bottom - top) * fy;
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit) || hit.contains(el))) {
          return {ok:true, label, x:Math.round(x*10)/10, y:Math.round(y*10)/10, rect:{x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}, viewport:{vw,vh}};
        }
      }
    }
    const mid = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return {ok:false, reason:'covered', label, blocker: mid ? (mid.tagName + ' ' + ((mid.getAttribute('aria-label') || mid.innerText || mid.textContent || '') + '').replace(/\\s+/g, ' ').trim().slice(0, 80)) : 'none', rect:[Math.round(r.x),Math.round(r.y),Math.round(r.width),Math.round(r.height)], viewport:[vw,vh]};
  })()`;
}

// If the MateLogin window is smaller than 1920x1080 (small monitor, Windows scaling, zoom),
// normalize the CSS viewport through CDP so fixed dialogs/footers never clip important buttons.
async function ensureMinimumViewport(client, evaluate) {
  const info = await evaluate(`(() => ({w: window.innerWidth || 0, h: window.innerHeight || 0, sw: (window.screen && window.screen.width) || 0, sh: (window.screen && window.screen.height) || 0, dpr: window.devicePixelRatio || 1}))()`).catch(() => null);
  if (!info) return {ok: false, skipped: true};
  if (Number(info.w) >= MIN_VIEWPORT_WIDTH && Number(info.h) >= MIN_VIEWPORT_HEIGHT) return {ok: true, changed: false, ...info};
  const width = Math.max(MIN_VIEWPORT_WIDTH, Number(info.w) || 0);
  const height = Math.max(MIN_VIEWPORT_HEIGHT, Number(info.h) || 0);
  const screenWidth = Math.max(MIN_VIEWPORT_WIDTH, Number(info.sw) || 0);
  const screenHeight = Math.max(MIN_VIEWPORT_HEIGHT, Number(info.sh) || 0);
  try {
    await client.call('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: Number(info.dpr) || 1, mobile: false, screenWidth, screenHeight});
    await sleep(250);
    const after = await evaluate(`(() => ({w: window.innerWidth || 0, h: window.innerHeight || 0}))()`).catch(() => null);
    return {ok: true, changed: true, from: info, width, height, after};
  } catch (error) {
    return {ok: false, changed: false, error: String(error && error.message || error)};
  }
}

async function createPageDriver(port, tabUrlPart = '') {
  await grantFacebookNotifications(port).catch(() => ({ok: false, granted: 0}));
  const targets = await (await fetch(`http://127.0.0.1:${Number(port)}/json`, {signal: AbortSignal.timeout(10000)})).json();
  const pages = targets.filter(target => target.type === 'page');
  const probed = new Set();
  const candidates = [];
  for (const page of pages) {
    const url = String(page.url || '');
    if (/^https:\/\/(?:www|business)\.facebook\.com\//i.test(url) || (tabUrlPart && url.includes(tabUrlPart))) {
      if (page.id && !probed.has(page.id)) { probed.add(page.id); candidates.push(page); }
    }
  }
  const activeById = {};
  for (const page of candidates) {
    if (!page.webSocketDebuggerUrl) continue;
    const probe = new CdpClient(page.webSocketDebuggerUrl);
    try {
      await probe.connect();
      const result = await probe.call('Runtime.evaluate', {expression: `(() => { let focused = false; try { focused = document.hasFocus(); } catch {} return {visible: document.visibilityState === 'visible', focused}; })()`, returnByValue: true}, 1500);
      activeById[page.id] = result?.result?.value || {};
    } catch { /* focus probing is best-effort; fall back to URL order */ }
    finally { try { probe.close(); } catch {} }
  }
  const target = selectToolMateTarget(pages, tabUrlPart, activeById);
  if (!target?.webSocketDebuggerUrl) throw new Error('No Facebook page target found on CDP port ' + port);
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  const evaluate = async (expression, timeoutMs) => {
    const result = await client.call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true}, timeoutMs);
    if (result.exceptionDetails) throw new Error('Page eval failed: ' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'unknown'));
    return result.result?.value;
  };
  const waitFor = async (name, expression, timeoutMs = 15000, intervalMs = 200) => {
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      try {
        last = await evaluate(expression);
        if (last?.ok) return last;
      } catch (error) {
        last = {ok: false, error: String(error.message || error)};
      }
      await sleep(intervalMs);
    }
    const failure = new Error(`Timeout waiting for ${name}: ${JSON.stringify(last)}`);
    failure.code = 'TIMEOUT';
    throw failure;
  };
  await ensureMinimumViewport(client, evaluate);
  const clickPoint = async (x, y) => {
    await client.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, button: 'none'});
    await sleep(35 + Math.floor(Math.random() * 40));
    await client.call('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1});
    await sleep(45 + Math.floor(Math.random() * 40));
    await client.call('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1});
  };
  const dispatchKey = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    await client.call('Input.dispatchKeyEvent', {type: 'keyDown', key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode, modifiers});
    await client.call('Input.dispatchKeyEvent', {type: 'keyUp', key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode, modifiers});
  };
  const selectAllText = async () => {
    await dispatchKey('a', 'KeyA', 65, 2);
    await sleep(50);
  };
  const locator = elementExpr => domPointExpression(elementExpr, true);
  const clickMatch = async (name, elementExpr, timeoutMs = 12000) => {
    const hit = await waitFor(name, locator(elementExpr), timeoutMs);
    await clickPoint(hit.x, hit.y);
    return hit;
  };
  const pressEscape = async () => {
    await dispatchKey('Escape', 'Escape', 27);
  };
  const assertNotCheckpoint = async step => {
    const info = await evaluate(`({url: location.href, text: (document.body.innerText || '').slice(0, 5000), ready: document.readyState})`);
    if (isCheckpointPage(info?.url, info?.text)) {
      const error = new Error('Checkpoint/security verification detected at ' + step);
      error.code = 'CHECKPOINT';
      throw error;
    }
  };
  return {client, target, evaluate, waitFor, clickPoint, locator, clickMatch, pressEscape, dispatchKey, selectAllText, assertNotCheckpoint};
}

function createPageEnsurer({client, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape, dispatchKey, selectAllText}) {
  const accountExpr = `document.querySelector('[aria-label="Tài khoản, trang cá nhân của bạn"], [aria-label="Your account, your profile"], [aria-label="Your profile"], [aria-label="Account"]') || [...document.querySelectorAll('button,[role="button"]')].find(e => /^(?:Tài khoản|Your account|Your profile|Account)(?:,|$)/i.test((e.getAttribute('aria-label') || '').trim()))`;
  const dialogExpr = `[...document.querySelectorAll('[role="dialog"]')].find(d => /Xem tất cả trang cá nhân|Trang cá nhân của bạn|Chọn trang cá nhân|Chuyển nhanh trang cá nhân|See all profiles|Your profiles|Choose profile|Select profile|Switch profiles?|Switch between profiles|Profiles and Pages/i.test(d.innerText || ''))`;
  const chooserExpr = `[...document.querySelectorAll('[role="dialog"]')].find(d => /Chọn trang cá nhân|Trang & trang cá nhân của bạn|Tìm kiếm trang cá nhân và Trang|Choose profile|Select profile|Profiles and Pages|Search profiles and Pages|Search profiles/i.test(d.innerText || ''))`;
  const forcedStateExpr = `(() => {
    const visible = el => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const href = location.href || '';
    const body = (document.body && document.body.innerText) || '';
    const forced = /\\/forced_account_switch(?:\\/|\\?|$)/i.test(href) || (/(?:Chuyển tài khoản|Switch account)/i.test(body) && /(?:Bạn cần chuyển sang|You need to switch to)/i.test(body) && /(?:Tiếp tục|Continue)/i.test(body));
    return {forced};
  })()`;
  const forcedContinueExpr = `(() => {
    const visible = el => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    return [...document.querySelectorAll('button,[role="button"],a,input[type="submit"]')].filter(visible).find(e => /^(?:Tiếp tục|Continue)$/i.test(((e.innerText || e.value || e.textContent || '') + '').trim()) || /^(?:Tiếp tục|Continue)$/i.test((e.getAttribute('aria-label') || '').trim())) || null;
  })()`;
  const clearForcedAccountSwitch = async () => {
    let sawForced = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const state = await evaluate(forcedStateExpr).catch(() => null);
      if (!state || !state.forced) return sawForced;
      sawForced = true;
      try {
        const hit = await waitFor('forced account switch Continue', domPointExpression(forcedContinueExpr, true), 3500);
        await clickPoint(hit.x, hit.y);
      } catch { /* wait and re-check below */ }
      await sleep(350);
      const waitEnd = Date.now() + 8000;
      while (Date.now() < waitEnd) {
        const after = await evaluate(`(() => ({forced: /\\/forced_account_switch(?:\\/|\\?|$)/i.test(location.href || '')}))()`).catch(() => ({forced:false}));
        if (!after || !after.forced) return sawForced;
        await sleep(250);
      }
      await sleep(300);
    }
    return sawForced;
  };
  return async pageName => {
    await clearForcedAccountSwitch();
    await waitFor('account menu button', `(${locator(accountExpr)})`, 12000);
    await clickMatch('account menu button', accountExpr);
    await waitFor('account menu dialog', `(() => ({ok: !!(${dialogExpr})}))()`, 8000);
    const top = await evaluate(`(() => { const d = ${dialogExpr}; if (!d) return {ok:false}; const links = [...d.querySelectorAll('a,[role="link"]')].map(a => ({text: (a.innerText || a.textContent || '').trim()})); const first = links.find(x => x.text && !/^(?:Xem tất cả|See all)/i.test(x.text)); return {ok: !!first, first}; })()`);
    if (String(top?.first?.text || '').trim().toLowerCase() === pageName.trim().toLowerCase()) {
      await pressEscape();
      await sleep(160);
      return {skippedSwitch: true, first: top.first.text};
    }
    const viewAllExpr = `(() => { const d = ${dialogExpr}; if (!d) return null; return [...d.querySelectorAll('button,[role="button"],a,[role="link"]')].find(e => /^(?:Xem tất cả trang cá nhân|See all profiles|See all Pages and profiles|See all)$/i.test(((e.innerText || e.textContent || '') + '').trim())); })()`;
    await clickMatch('view all profiles', viewAllExpr);
    await waitFor('page chooser panel', `(() => ({ok: !!(${chooserExpr})}))()`, 8000);
    const searchInputExpr = `(() => {
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const roots = [...document.querySelectorAll('[role="dialog"]')].filter(d => /Chọn trang cá nhân|Trang & trang cá nhân của bạn|Tìm kiếm trang cá nhân và Trang|Choose profile|Select profile|Profiles and Pages|Search profiles and Pages|Search profiles/i.test(d.innerText || ''));
      const scope = roots.find(d => /Trang & trang cá nhân|Tìm kiếm trang cá nhân|Profiles and Pages|Search profiles/i.test(d.innerText || '')) || roots[0] || document;
      return [...scope.querySelectorAll('input:not([type="hidden"]), [role="searchbox"], [role="textbox"], textarea')].filter(visible).find(e => {
        const text = [e.getAttribute('aria-label'), e.getAttribute('placeholder'), e.getAttribute('name')].filter(Boolean).join(' ');
        return /Tìm kiếm trang cá nhân|Tìm kiếm.*Trang|Search profiles|Search.*pages/i.test(text);
      }) || null;
    })()`;
    const searchExpr = domPointExpression(searchInputExpr, true);
    const entryElementExpr = `(() => {
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const scope = (${chooserExpr}) || document;
      const name = ${JSON.stringify(pageName)}.toLowerCase();
      return [...scope.querySelectorAll('button,[role="button"],a,[role="link"]')].filter(visible).find(e => {
        const t = (((e.getAttribute('aria-label') || '') + ' ' + (e.innerText || e.textContent || '')) + '').trim().toLowerCase();
        return t === name || t.startsWith(name + ',') || t.startsWith(name + ' ');
      }) || null;
    })()`;
    const entryExpr = domPointExpression(entryElementExpr, true);
    const findEntry = async timeoutMs => {
      try { return await waitFor('page entry in chooser', entryExpr, timeoutMs); } catch (error) { return null; }
    };
    let pageEntry = await findEntry(1200);
    let search = await evaluate(searchExpr);
    let searchUsed = false;
    const typeSearch = async () => {
      const hit = await waitFor('chooser search box', searchExpr, 4000);
      await clickPoint(hit.x, hit.y);
      await sleep(80);
      await selectAllText();
      await client.call('Input.insertText', {text: pageName});
      await sleep(700);
      searchUsed = true;
    };
    for (let attempt = 0; attempt < 2 && !pageEntry && search?.ok; attempt += 1) {
      await typeSearch();
      pageEntry = await findEntry(attempt === 0 ? 9000 : 5000);
      if (!pageEntry) search = await evaluate(searchExpr);
    }
    if (!pageEntry) pageEntry = await waitFor('page entry in chooser', entryExpr, 12000);
    await clickPoint(pageEntry.x, pageEntry.y);
    await sleep(450);
    await waitFor('page context switch dialog close', `(() => ({ok: !(${chooserExpr}) && !(${dialogExpr})}))()`, 10000);
    await sleep(350);
    await sleep(PAGE_SWITCH_SETTLE_MS);
    return {skippedSwitch: false, first: top?.first?.text || null, switchedTo: pageEntry.label, searchUsed, searchLabel: search?.label || null};
  };
}

function parseCurrentContext(url) {
  const href = String(url || '');
  const reelMatch = href.match(/\/reel\/(\d+)/i);
  let pageId = null;
  try {
    const parsed = new URL(href);
    if (/\/profile\.php$/i.test(parsed.pathname)) pageId = parsed.searchParams.get('id') || null;
  } catch { /* untrusted relative URL */ }
  return {url: href, reelId: reelMatch ? reelMatch[1] : null, pageId};
}

async function runCommentFlow(plan, port, options = {}) {
  const tasks = plan.tasks || [];
  const initialResult = {planRunId: plan.reportRunId || null, taskCount: tasks.length, results: [], errors: [], skipped: plan.skipped || [], completedAt: null};
  if (!tasks.length) return initialResult;
  const {client, target, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape, dispatchKey, selectAllText, assertNotCheckpoint} = await createPageDriver(port, options.tabUrlPart);
  const ensurePage = createPageEnsurer({client, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape, dispatchKey, selectAllText});

  const waitForReelPage = async task => {
    const end = Date.now() + 20000;
    let last = null;
    while (Date.now() < end) {
      try {
        const info = await evaluate(`({url: location.href, ready: document.readyState, text: (document.body && document.body.innerText || '').slice(0, 4000), ok: location.href.includes('/reel/${task.reelId}') && document.readyState === 'complete' && (!!document.querySelector('[contenteditable="true"][role="textbox"]') || [...document.querySelectorAll('[aria-label]')].some(e => /^(?:Bình luận|Comment)/i.test(e.getAttribute('aria-label') || '')))})`);
        if (isCheckpointPage(info?.url, info?.text)) {
          const error = new Error('Checkpoint/security verification detected at Reel ' + task.reelId);
          error.code = 'CHECKPOINT';
          throw error;
        }
        if (info?.ok) return info;
        last = {ok: false, url: info?.url || null};
      } catch (error) {
        if (error.code === 'CHECKPOINT') throw error;
        last = {ok: false, error: String(error.message || error)};
      }
      await sleep(200);
    }
    const error = new Error('Timeout waiting for reel page ' + task.reelId + ': ' + JSON.stringify(last));
    error.code = 'TIMEOUT';
    throw error;
  };

  const composerExpr = `(() => { const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận|Comment/i.test(e.getAttribute('aria-label') || '')); if (!el) return {ok:false}; return {ok:true, label: el.getAttribute('aria-label') || '', empty: (el.innerText || '').trim() === ''}; })()`;
  const commentButtonStateExpr = `(() => { const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }; const btns = [...document.querySelectorAll('[role="button"],button')].filter(e => /^(?:Bình luận|Comment)(?:,|$)/i.test((e.getAttribute('aria-label') || '').trim()) && visible(e)); const btn = btns.find(e => /^(?:Bình luận|Comment)$/i.test((e.getAttribute('aria-label') || '').trim())) || btns[0]; return btn ? {ok:true, found:true, aria:(btn.getAttribute('aria-label') || '').trim(), expanded:btn.getAttribute('aria-expanded')} : {ok:false, found:false}; })()`;
  const openCommentPanelAndRead = async task => {
    await assertNotCheckpoint('Reel ' + task.reelId);
    const panel = await waitFor('comment UI ' + task.reelId, `(() => { const composer = ${composerExpr}; if (composer.ok) return {ok:true, open:true, label: composer.label}; const state = ${commentButtonStateExpr}; if (state.found) return {ok:true, open:false, button:state.aria, expanded:state.expanded}; return {ok:false}; })()`, 15000);
    if (!panel.open) {
      let opened = false;
      // Facebook may restore the comment panel automatically after Reel navigation while the composer is still rendering.
      // Wait briefly for that composer and never click a button whose aria-expanded is already true.
      try { await waitFor('composer grace ' + task.reelId, composerExpr, 600); opened = true; } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
      for (let attempt = 0; attempt < 2 && !opened; attempt += 1) {
        await sleep(attempt === 0 ? 200 : 600);
        const state = await evaluate(commentButtonStateExpr);
        if (!state?.found) continue;
        if (state.expanded === 'true') {
          try { await waitFor('composer open ' + task.reelId, composerExpr, 4000); opened = true; break; } catch (error) { if (error.code === 'CHECKPOINT') throw error; continue; }
        }
        const commentBtnExpr = `(() => { const btns = [...document.querySelectorAll('[role="button"],button')]; const b = btns.find(e => /^(?:Bình luận|Comment)$/i.test((e.getAttribute('aria-label') || '').trim())) || btns.find(e => /^(?:Bình luận|Comment),/i.test((e.getAttribute('aria-label') || '').trim())); return b || null; })()`;
        let hit = null;
        try { hit = await waitFor('comment button ' + task.reelId, domPointExpression(commentBtnExpr, true), 5000); } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
        if (!hit) continue;
        await clickPoint(hit.x, hit.y);
        try {
          await waitFor('composer open ' + task.reelId, composerExpr, 4500);
          opened = true;
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
        }
      }
      if (!opened) { const error = new Error('Comment composer did not open'); error.code = 'COMPOSER_NOT_OPEN'; throw error; }
    }
    return waitFor('comment composer ' + task.reelId, composerExpr, 8000);
  };

  const postComment = async (task, {skipNavigation = false} = {}) => {
    if (!skipNavigation) await client.call('Page.navigate', {url: task.reelUrl});
    await waitForReelPage(task);
    let composer;
    try {
      composer = await openCommentPanelAndRead(task);
    } catch (error) {
      if (error.code) throw error;
      error.code = 'COMPOSER_NOT_OPEN';
      throw error;
    }
    if (!norm(composer.label).includes(norm(task.pageName))) {
      const error = new Error('Composer is not under target Page ' + task.pageName + ': ' + composer.label);
      error.code = 'PAGE_CONTEXT_MISMATCH';
      throw error;
    }
    if (!composer.empty) { const error = new Error('Comment box is not empty'); error.code = 'COMPOSER_NOT_EMPTY'; throw error; }
    const fullTitle = task.fullTitle;
    const lines = fullTitle.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const titleSeed = (lines[0] || '').slice(0, 60);
    const closingSeed = (lines[lines.length - 1] || '').slice(-38);
    const slug = (fullTitle.match(/stories\/([a-z0-9-]+)/i) || [])[1] || '';
    const hasNext = /NEXT PART 2/i.test(fullTitle);
    await assertNotCheckpoint('composer ' + task.reelId);
    const composerBoxExpr = `(() => [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận|Comment/i.test(e.getAttribute('aria-label') || '')) || null)()`;
    const composerHit = await waitFor('comment composer box ' + task.reelId, domPointExpression(composerBoxExpr, true), 8000);
    await clickPoint(composerHit.x, composerHit.y);
    await sleep(80);
    await selectAllText();
    await client.call('Input.insertText', {text: fullTitle});
    await sleep(250);
    await waitFor('filled comment draft ' + task.reelId, `(() => { const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận|Comment/i.test(e.getAttribute('aria-label') || '')); const submit = [...document.querySelectorAll('button,[role="button"]')].find(e => /^(?:Đăng bình luận|Post comment|Post|Publish)$/i.test(((e.getAttribute('aria-label') || (e.innerText || e.textContent || '')) + '').trim())); const text = el ? (el.innerText || el.textContent || '') : ''; const enabled = !!submit && !(submit.disabled === true || submit.getAttribute('aria-disabled') === 'true'); return {ok: text.includes(${JSON.stringify(titleSeed)}) && text.includes(${JSON.stringify(closingSeed)}) && enabled, length: text.length, enabled}; })()`, 8000);
    const beforeArts = await evaluate(`[...document.querySelectorAll('div[role="article"]')].map(a => (a.innerText || '').trim())`);
    const submitExpr = `(() => [...document.querySelectorAll('button,[role="button"]')].find(e => /^(?:Đăng bình luận|Post comment|Post|Publish)$/i.test(((e.getAttribute('aria-label') || (e.innerText || e.textContent || '')) + '').trim())) || null)()`;
    let submitHit = null;
    try { submitHit = await waitFor('submit comment button ' + task.reelId, domPointExpression(submitExpr, true), 8000); } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
    if (!submitHit) { const error = new Error('Submit comment button not found'); error.code = 'SUBMIT_NOT_FOUND'; throw error; }
    await clickPoint(submitHit.x, submitHit.y);
    const posted = await waitFor('posted comment ' + task.reelId, `(() => { const arts = [...document.querySelectorAll('div[role="article"]')].map(a => (a.innerText || '').trim()); const before = ${JSON.stringify(beforeArts)}; const hit = arts.find(t => t.includes(${JSON.stringify(titleSeed)}) && t.includes(${JSON.stringify(closingSeed)})); if (!hit) return {ok:false, count: arts.length}; if (arts.length <= before.length && before.includes(hit)) return {ok:false, count: arts.length, reason:'not-new'}; const box = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận|Comment/i.test(e.getAttribute('aria-label') || '')); return {ok: true, count: arts.length, hasTitle: hit.includes(${JSON.stringify(titleSeed)}), hasClosing: hit.includes(${JSON.stringify(closingSeed)}), hasNext: ${hasNext} ? hit.includes('NEXT PART 2') : true, hasSlug: ${JSON.stringify(slug)} ? hit.includes(${JSON.stringify(slug)}) : true, authorPage: hit.includes(${JSON.stringify(task.pageName)}), empty: box ? (box.innerText || '').trim() === '' : true}; })()`, 20000);
    // Common link-reel settle: after a verified comment, wait 3s before the next Reel/Page action.
    await sleep(LINK_POST_COMMENT_WAIT_MS);
    return {ok: true, via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, composerLabel: composer.label, beforeCount: beforeArts.length, afterCount: posted.count, checks: posted};
  };

  let urlContext;
  try {
    const currentInfo = await evaluate(`({url: location.href, composer: (() => { const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(e => /Bình luận|Comment/i.test(e.getAttribute('aria-label') || '')); return el ? {label: el.getAttribute('aria-label') || '', text: (el.innerText || '').trim()} : null; })()})`);
    urlContext = parseCurrentContext(currentInfo?.url);
    await assertNotCheckpoint('current page');
    if (!/^https:\/\/www\.facebook\.com\//i.test(String(urlContext.url || ''))) {
      // A leftover Business Suite tab has no main-Facebook account menu; open main Facebook before switching Page.
      await client.call('Page.bringToFront').catch(() => {});
      await client.call('Page.navigate', {url: 'https://www.facebook.com/'});
      await waitFor('main Facebook', `(() => ({ok: location.origin === 'https://www.facebook.com' && document.readyState !== 'loading'}))()`, 30000);
      await assertNotCheckpoint('main Facebook');
    }
  } catch (error) {
    if (error.code !== 'CHECKPOINT') throw error;
    client.close();
    return checkpointRawResult(tasks, error, {planRunId: plan.reportRunId || null});
  }
  const ordered = groupCurrentFirst(tasks, urlContext);
  const results = [];
  const errors = [];
  let stopped = null;

  for (const page of ordered.pages) {
    if (stopped) break;
    const appendPageError = (error, code) => {
      for (const task of page.reels) errors.push({ok: false, code: code || error.code || 'PAGE_ERROR', via: page.via, pageId: page.pageId, pageName: page.pageName, reelId: task.reelId, error: String(error.message || error)});
    };
    try {
      let startIndex = 0;
      let switchInfo = null;
      let pageReady = false;
      const isPriorityReel = ordered.priorityPageId === page.pageId && ordered.priorityReelId && page.reels[0].reelId === ordered.priorityReelId && urlContext.reelId === ordered.priorityReelId;
      if (isPriorityReel) {
        // Already on an eligible target Reel: comment here first without navigating or switching Page.
        const task = page.reels[0];
        startIndex = 1;
        try {
          const result = await postComment(task, {skipNavigation: true});
          result.currentReelDirect = true;
          results.push(result);
          pageReady = true;
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          if (error.code === 'PAGE_CONTEXT_MISMATCH') {
            switchInfo = await ensurePage(page.pageName);
            await assertNotCheckpoint('Page ' + page.pageName);
            pageReady = true;
            const stillOnReel = await evaluate(`location.href.includes('/reel/${task.reelId}')`);
            try {
              const result = await postComment(task, {skipNavigation: !!stillOnReel});
              result.switchInfo = switchInfo;
              results.push(result);
            } catch (retryError) {
              if (retryError.code === 'CHECKPOINT') throw retryError;
              errors.push({ok: false, code: retryError.code || 'COMMENT_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, error: String(retryError.message || retryError)});
            }
          } else {
            errors.push({ok: false, code: error.code || 'COMMENT_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, error: String(error.message || error)});
            switchInfo = await ensurePage(page.pageName);
            await assertNotCheckpoint('Page ' + page.pageName);
            pageReady = true;
          }
        }
      }
      if (!pageReady) {
        switchInfo = await ensurePage(page.pageName);
        await assertNotCheckpoint('Page ' + page.pageName);
        pageReady = true;
      }
      for (let index = startIndex; index < page.reels.length; index += 1) {
        const task = page.reels[index];
        try {
          const result = await postComment(task);
          if (switchInfo) result.switchInfo = switchInfo;
          results.push(result);
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          errors.push({ok: false, code: error.code || 'COMMENT_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, reelId: task.reelId, error: String(error.message || error)});
        }
      }
    } catch (error) {
      if (error.code === 'CHECKPOINT') {
        stopped = {reason: 'checkpoint', via: page.via, pageId: page.pageId, pageName: page.pageName, message: String(error.message || error)};
        errors.push({ok: false, code: 'CHECKPOINT', via: page.via, pageId: page.pageId, pageName: page.pageName, reelId: null, error: String(error.message || error)});
        break;
      }
      await pressEscape().catch(() => {});
      appendPageError(error, error.code || 'PAGE_ERROR');
    }
  }
  client.close();
  return {planRunId: plan.reportRunId || null, taskCount: tasks.length, results, errors, skipped: plan.skipped || [], stopped, completedAt: new Date().toISOString(), cdpTarget: target.url};
}

async function runPostFlow(tasks, port, options = {}) {
  const initialResult = {taskCount: tasks.length, results: [], errors: [], stopped: null, completedAt: null};
  if (!tasks.length) return initialResult;
  const {client, target, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape, dispatchKey, selectAllText, assertNotCheckpoint} = await createPageDriver(port, options.tabUrlPart);
  const ensurePage = createPageEnsurer({client, evaluate, waitFor, clickPoint, clickMatch, locator, pressEscape, dispatchKey, selectAllText});
  const repeatGuard = createErrorRepeatGuard(options.priorErrors || []);
  const VIS = `const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };`;
  const results = [];
  const errors = [];
  let stopped = null;
  const pacing = {
    actionMinMs: Number(RULES.postActionPauseMinMs),
    actionMaxMs: Number(RULES.postActionPauseMaxMs),
    finalMinMs: Number(RULES.postFinalReviewMinMs),
    finalMaxMs: Number(RULES.postFinalReviewMaxMs),
    pageMinMs: Number(RULES.postPageCooldownMinMs),
    pageMaxMs: Number(RULES.postPageCooldownMaxMs),
  };
  const pauseAction = () => sleep(randomBetween(pacing.actionMinMs, pacing.actionMaxMs));
  const pauseFinalReview = () => sleep(randomBetween(pacing.finalMinMs, pacing.finalMaxMs));
  const pausePageCooldown = () => sleep(randomBetween(pacing.pageMinMs, pacing.pageMaxMs));

  const fail = (code, message) => Object.assign(new Error(message), {code});
  const waitStage = async (name, expression, timeoutMs, code, intervalMs = 60) => {
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      const slice = Math.max(200, Math.min(5000, end - Date.now()));
      const wrapped = `(async () => {
        const postUploadRejectedMessage = ${postUploadRejectedMessage.toString()};
        const check = () => { try {
          const rejected = postUploadRejectedMessage(document.body && document.body.innerText || '');
          if (rejected) return {ok:false, rejected:true, message:rejected};
          return (${expression});
        } catch (error) { return {ok:false, error:String((error && error.message) || error)}; } };
        const until = Date.now() + ${slice};
        let value = check();
        while (!(value && (value.ok || value.rejected)) && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, ${intervalMs}));
          value = check();
        }
        return value;
      })()`;
      try {
        const result = await evaluate(wrapped, slice + 3000);
        last = result;
        if (result?.rejected) throw fail('UPLOAD_REJECTED', result.message || 'Không thể tải file lên Facebook');
        if (result?.ok) return result;
      } catch (error) {
        if (error.code === 'CHECKPOINT' || error.code === 'UPLOAD_REJECTED') throw error;
        last = {ok: false, error: String(error.message || error)};
      }
    }
    try {
      const info = await evaluate(`({url: location.href, text: (document.body && document.body.innerText || '').slice(0, 5000)})`);
      if (isCheckpointPage(info?.url, info?.text)) throw fail('CHECKPOINT', 'Checkpoint/security verification detected while waiting for ' + name);
      const rejected = postUploadRejectedMessage(info?.text || '');
      if (rejected) throw fail('UPLOAD_REJECTED', rejected);
    } catch (error) {
      if (error.code === 'CHECKPOINT' || error.code === 'UPLOAD_REJECTED') throw error;
    }
    throw fail(code, 'Timeout waiting for ' + name + ': ' + JSON.stringify(last));
  };
  const clickButtonDom = async (task, labels, code) => {
    const labelList = Array.isArray(labels) ? labels : [labels];
    const labelText = labelList.join('/');
    await waitStage('enabled ' + labelText + ' ' + task.pageName, `(() => { const s = ${buttonStateExpression(labelList)}; return {ok: !!(s.ok && !s.disabled), state:s}; })()`, 15000, code);
    await pauseAction();
    const btnExpr = `(() => {
      ${VIS}
      const wanted = ${JSON.stringify(labelList)};
      const matches = [...document.querySelectorAll('button,[role="button"]')].filter(visible).filter(el => wanted.some(label => (el.getAttribute('aria-label') || '') === label || ((el.innerText || el.textContent || '') + '').trim() === label));
      return matches.find(el => !(el.getAttribute('aria-disabled') === 'true' || el.disabled === true)) || null;
    })()`;
    const hit = await waitStage('clickable ' + labelText + ' ' + task.pageName, domPointExpression(btnExpr, true), 12000, code, 80);
    await clickPoint(hit.x, hit.y);
    return {ok:true, text:(hit.label || labelText).slice(0,80), x:hit.x, y:hit.y};
  };
  const buttonStateExpression = labels => {
    const labelList = Array.isArray(labels) ? labels : [labels];
    return `(() => {
      ${VIS}
      const wanted = ${JSON.stringify(labelList)};
      const matches = [...document.querySelectorAll('button,[role="button"]')].filter(visible).filter(el => wanted.some(label => (el.getAttribute('aria-label') || '') === label || ((el.innerText || el.textContent || '') + '').trim() === label));
      if (!matches.length) return {ok:false};
      const enabled = matches.find(el => !(el.getAttribute('aria-disabled') === 'true' || el.disabled === true));
      const btn = enabled || matches[0];
      const r = btn.getBoundingClientRect();
      return {ok:true, disabled: btn.getAttribute('aria-disabled') === 'true' || btn.disabled === true, x:r.x+r.width/2, y:r.y+r.height/2, text:(btn.innerText || btn.textContent || '').trim().slice(0,80)};
    })()`;
  };
  const descriptionStateExpression = `(() => {
    ${VIS}
    const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim|Describe your reel/i.test(e.getAttribute('aria-label') || ''));
    if (!el) return {ok:false};
    const text = el.innerText || el.textContent || '';
    return {ok:true, length:text.length, empty:text.trim() === ''};
  })()`;
  /* Post button is clicked immediately once enabled; completion is the create-Reel panel disappearing. */
  const fillDescription = async task => {
    await waitStage('description box ' + task.pageName, descriptionStateExpression, 20000, 'DESCRIPTION_BOX_NOT_FOUND');
    await pauseAction();
    const descriptionBoxExpr = `(() => { ${VIS} return [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim|Describe your reel/i.test(e.getAttribute('aria-label') || '')) || null; })()`;
    const boxHit = await waitStage('clickable description box ' + task.pageName, domPointExpression(descriptionBoxExpr, true), 12000, 'DESCRIPTION_BOX_NOT_FOUND', 80);
    await clickPoint(boxHit.x, boxHit.y);
    await sleep(80);
    await selectAllText();
    await client.call('Input.insertText', {text: task.description});
    const expected = task.description;
    const head = expected.slice(0, 60);
    const tail = expected.slice(-60);
    await waitStage('filled description ' + task.pageName, `(() => { ${VIS} const el = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim|Describe your reel/i.test(e.getAttribute('aria-label') || '')); if (!el) return {ok:false}; const text = el.innerText || el.textContent || ''; return {ok: text.trim() === ${JSON.stringify(expected.trim())} || (text.length >= ${Math.max(1, expected.length - 2)} && text.includes(${JSON.stringify(head)}) && text.includes(${JSON.stringify(tail)})), length:text.length, expected:${expected.length}}; })()`, 10000, 'DESCRIPTION_MISMATCH');
  };

  const ensureAudiencePublic = async task => {
    const audienceExpr = `(() => {
      ${VIS}
      const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
      const el = buttons.find(e => /Đối tượng của bài viết|Post audience|Audience/i.test(e.innerText || e.textContent || '')) || buttons.find(e => /^(Công khai|Bạn bè|Chỉ mình tôi|Public|Friends|Only me)/i.test((e.innerText || e.textContent || '').trim()));
      if (!el) return {ok:false};
      const text = (el.innerText || el.textContent || '').trim();
      const r = el.getBoundingClientRect();
      return {ok:true, isPublic: /Công khai|Public/i.test(text), text:text.slice(0,120), x:r.x+r.width/2, y:r.y+r.height/2};
    })()`;
    let audience = await waitStage('audience control ' + task.pageName, audienceExpr, 15000, 'AUDIENCE_NOT_PUBLIC');
    if (audience.isPublic) return audience.text;
    await clickPoint(audience.x, audience.y);
    const optionExpr = `(() => {
      ${VIS}
      const els = [...document.querySelectorAll('[role="radio"],[role="menuitem"],[role="option"],[role="button"],button,label')].filter(visible);
      const el = els.find(e => /^(Công khai|Public)(\\s|\\n|$)/i.test((e.innerText || e.textContent || '').trim()));
      if (!el) return {ok:false};
      const r = el.getBoundingClientRect();
      return {ok:true, x:r.x+r.width/2, y:r.y+r.height/2, text:(el.innerText || el.textContent || '').trim().slice(0,80)};
    })()`;
    const option = await waitStage('public audience option ' + task.pageName, optionExpr, 8000, 'AUDIENCE_NOT_PUBLIC');
    await clickPoint(option.x, option.y);
    const confirmed = await waitStage('public audience selected ' + task.pageName, `(() => { const s = ${audienceExpr}; return {ok: !!(s.ok && s.isPublic), audience: s}; })()`, 10000, 'AUDIENCE_NOT_PUBLIC', 100);
    return confirmed.audience.text;
  };

  const postAndWait = async (task, uiVariant, preClickUrl, submission = {clicked: false}) => {
    const postLabels = ['Đăng', 'Post', 'Publish'];
    const postReadyExpr = `(() => {
      ${VIS}
      const postUploadBusyState = ${postUploadBusyState.toString()};
      const wanted = ${JSON.stringify(postLabels)};
      const matches = [...document.querySelectorAll('button,[role="button"]')].filter(visible).filter(el => wanted.some(label => (el.getAttribute('aria-label') || '') === label || ((el.innerText || el.textContent || '') + '').trim() === label));
      if (!matches.length) return {ok:false, reason:'button_missing'};
      const isDisabled = el => {
        if (!el) return true;
        if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') return true;
        try { const s = window.getComputedStyle(el); if (s && (s.pointerEvents === 'none' || Number(s.opacity == null ? 1 : s.opacity) < 0.35)) return true; } catch {}
        return false;
      };
      const btn = matches.find(el => !isDisabled(el));
      if (!btn) return {ok:false, reason:'button_disabled'};
      const hardBusy = postUploadBusyState(document, window, true);
      if (hardBusy) return {ok:false, reason: hardBusy};
      btn.scrollIntoView({block:'center', inline:'center'});
      const r = btn.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return {ok:false, reason:'button_hidden'};
      const x = r.x + r.width/2, y = r.y + r.height/2;
      const hit = document.elementFromPoint(x, y);
      const hittable = !!(hit && (hit === btn || btn.contains(hit) || hit.contains(btn)));
      return hittable ? {ok:true, x, y, text:(btn.innerText || btn.textContent || '').trim().slice(0,80)} : {ok:false, reason:'not_hittable'};
    })()`;
    await waitStage('post button ' + task.pageName, buttonStateExpression(postLabels), 15000, 'POST_BUTTON_NOT_FOUND');
    const preErrorText = async () => evaluate(`(() => {
      ${VIS}
      const postUploadRejectedMessage = ${postUploadRejectedMessage.toString()};
      const body = document.body && document.body.innerText || '';
      const rejected = postUploadRejectedMessage(body);
      if (rejected) return {code: 'UPLOAD_REJECTED', message: rejected.slice(0, 200), shortenBy: 0};
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible).map(d => d.innerText || '');
      const statuses = [...document.querySelectorAll('[role="status"],[role="alert"],[aria-live]')].filter(visible).map(e => e.innerText || '');
      const text = [...dialogs, ...statuses, body].join('\\n');
      const match = text.match(/(Trạng thái không được dài hơn[^\\n]*|Không thể đăng[^\\n]*|Đã xảy ra lỗi[^\\n]*|Something went wrong[^\\n]*|Unable to (?:post|publish)[^\\n]*|Couldn't (?:be )?(?:post|posted|publish|published)[^\\n]*|can(?:'|’)t be longer than[^\\n]*|must be[^\\n]*2,?500[^\\n]*|Please shorten[^\\n]*|failed to (?:post|publish)[^\\n]*)/i);
      const shortMatch = text.match(/(?:make (?:yours|your (?:status|reel|description))\\s+)?(\\d+)\\s+characters?\\s+shorter|shorter by (\\d+)\\s+characters?|ngắn hơn\\s*(\\d+)\\s*ký tự|bớt\\s*(\\d+)\\s*ký tự/i);
      const shortenBy = shortMatch ? Number(shortMatch[1] || shortMatch[2] || shortMatch[3] || shortMatch[4] || 0) : 0;
      return match ? {code: 'PRE_POST_VALIDATION_ERROR', message: match[1].trim().slice(0, 240), shortenBy} : null;
    })()`);
    const autoFixDescriptionLength = async validation => {
      const shortened = shortenPostDescription(task.description, validation?.shortenBy || 0, POST_UI_LIMIT);
      if (!shortened.description || shortened.used >= fbUiLength(task.description)) return false;
      task.description = shortened.description;
      task.descriptionTrimmed = true;
      const boxPresent = await evaluate(`(() => { ${VIS} return !![...document.querySelectorAll('[contenteditable="true"][role="textbox"],textarea')].filter(visible).find(e => /Mô tả thước phim|Describe your reel/i.test((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('placeholder') || ''))); })()`);
      if (!boxPresent) return false;
      try {
        await fillDescription(task);
      } catch (error) {
        if (error.code === 'CHECKPOINT') throw error;
        return false;
      }
      await sleep(500);
      const saveExpr = `(() => { ${VIS} const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(visible); const scope = dlgs.length ? dlgs[dlgs.length - 1] : document; return [...scope.querySelectorAll('button,[role="button"]')].filter(visible).find(e => /^(?:Save|Lưu)$/i.test(((e.innerText || e.textContent || '') + '').trim()) && !(e.getAttribute('aria-disabled') === 'true' || e.disabled === true)) || null; })()`;
      let saved = null;
      try { saved = await waitFor('Save shortened description ' + task.pageName, domPointExpression(saveExpr, true), 3000); } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
      if (saved) { await clickPoint(saved.x, saved.y); await sleep(700); }
      return true;
    };
    let clickable = null;
    for (let attempt = 0; attempt < 4 && !clickable; attempt += 1) {
      let validation = null;
      let ready = null;
      const readyDeadline = Date.now() + 300000;
      while (Date.now() < readyDeadline) {
        await assertNotCheckpoint('before posting ' + task.pageName);
        validation = await preErrorText();
        if (validation) break;
        const state = await evaluate(postReadyExpr);
        if (state?.ok) { ready = state; break; }
        await sleep(120);
      }
      if (!validation && !ready) {
        throw fail('POST_BUTTON_NOT_READY', 'Timeout waiting for enabled post button ' + task.pageName + ': ' + JSON.stringify(await evaluate(postReadyExpr)).slice(0, 400));
      }
      if (validation) {
        if (validation.code === 'UPLOAD_REJECTED') throw fail('UPLOAD_REJECTED', validation.message);
        if (isDescriptionLengthError(validation.message) && attempt < 3) {
          if (await autoFixDescriptionLength(validation)) continue;
          throw fail('DESCRIPTION_TOO_LONG', validation.message);
        }
        if (isDescriptionLengthError(validation.message)) throw fail('DESCRIPTION_TOO_LONG', validation.message);
        throw fail('PRE_POST_VALIDATION_ERROR', validation.message);
      }
      await pauseFinalReview();
      validation = await preErrorText();
      if (validation) {
        if (validation.code === 'UPLOAD_REJECTED') throw fail('UPLOAD_REJECTED', validation.message);
        if (isDescriptionLengthError(validation.message) && attempt < 3) {
          if (await autoFixDescriptionLength(validation)) continue;
          throw fail('DESCRIPTION_TOO_LONG', validation.message);
        }
        if (isDescriptionLengthError(validation.message)) throw fail('DESCRIPTION_TOO_LONG', validation.message);
        throw fail('PRE_POST_VALIDATION_ERROR', validation.message);
      }
      clickable = await waitStage('clickable post button ' + task.pageName, postReadyExpr, 15000, 'POST_BUTTON_NOT_READY', 80);
    }
    if (!clickable) throw fail('POST_BUTTON_NOT_READY', 'Timeout waiting for enabled post button ' + task.pageName + ': ' + JSON.stringify(await evaluate(postReadyExpr)).slice(0, 400));
    submission.clicked = true;
    await clickPoint(clickable.x, clickable.y);
    const started = Date.now();
    const totalTimeoutMs = 240000;
    let last = null;
    while (Date.now() - started < totalTimeoutMs) {
      const slice = Math.max(300, Math.min(4000, totalTimeoutMs - (Date.now() - started)));
      const info = await evaluate(`(async () => {
        ${VIS}
        const postUploadRejectedMessage = ${postUploadRejectedMessage.toString()};
        const preUrl = ${JSON.stringify(preClickUrl)};
        const startedAt = ${started};
        const probe = () => {
          const body = document.body.innerText || '';
          const uploadRejected = postUploadRejectedMessage(body);
          const statusTexts = [...document.querySelectorAll('[role="status"],[role="alert"],[aria-live]')].filter(visible).map(e => (e.innerText || e.textContent || '').trim()).filter(Boolean);
          const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
          const dialogError = dialogs.map(d => (d.innerText || '').split('\\n').map(x => x.trim()).filter(Boolean)).flat().find(x => /không thể đăng|không thành công|đã xảy ra lỗi|vui lòng thử lại|trạng thái không được dài hơn|something went wrong|couldn't (?:be )?(?:post|posted|publish|published)|unable to (?:post|publish)|please try again|can(?:'|’)t be longer|must be[^\\n]*2,?500|too long|please shorten|failed to (?:post|publish)/i.test(x)) || statusTexts.find(t => /không thể đăng|không thành công|đã xảy ra lỗi|vui lòng thử lại|trạng thái không được dài hơn|something went wrong|couldn't (?:be )?(?:post|posted|publish|published)|unable to (?:post|publish)|please try again|can(?:'|’)t be longer|must be[^\\n]*2,?500|too long|please shorten|failed to (?:post|publish)/i.test(t)) || '';
          const postBtn = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(el => /^(?:Đăng|Post|Publish)$/i.test((el.getAttribute('aria-label') || '').trim() || ((el.innerText || el.textContent || '') + '').trim()));
          const descBox = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim|Describe your reel/i.test(e.getAttribute('aria-label') || ''));
          const editorDialog = dialogs.some(d => /Tạo thước phim|Cài đặt thước phim|Create reel|Reel settings|Post settings|Edit reel/i.test(d.innerText || ''));
          return {url: location.href, uploadRejected, statusTexts: statusTexts.slice(0, 8), dialogError, editorOpen: !!postBtn || !!descBox || editorDialog, bodySnippet: body.slice(0, 1200)};
        };
        const done = info => {
          if (info.uploadRejected || info.dialogError || /\\/checkpoint(?:\\/|\\?|$)|xác minh bảo mật|security check/i.test(info.url + ' ' + info.bodySnippet)) return true;
          return Date.now() - startedAt > 500 && !info.editorOpen;
        };
        const until = Date.now() + ${slice};
        let info = probe();
        while (!done(info) && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 60));
          info = probe();
        }
        return info;
      })()`, slice + 3000).catch(error => ({error: String(error.message || error)}));
      last = info;
      if (info && !info.error) {
        if (isCheckpointPage(info.url, info.bodySnippet)) throw fail('CHECKPOINT', 'Checkpoint/security verification detected after posting ' + task.pageName);
        if (info.uploadRejected) throw fail('UPLOAD_REJECTED', info.uploadRejected);
        if (info.dialogError) throw fail('POST_FAILED', info.dialogError);
        if (!info.editorOpen && Date.now() - started > 500) {
          return {by: info.url !== preClickUrl ? 'url_change' : 'editor_closed', text: '', url: info.url, elapsedMs: Date.now() - started};
        }
      } else {
        await sleep(100);
      }
    }
    const timeoutError = fail('POST_TIMEOUT', 'Timed out waiting for create reel panel to close after posting ' + task.pageName + ': ' + JSON.stringify(last));
    timeoutError.uncertain = true;
    throw timeoutError;
  };

  let lastPageKey = null;
  // post-reel always starts from the main Facebook interface, never a leftover Business Suite tab.
  try {
    await client.call('Page.bringToFront').catch(() => {});
    await client.call('Page.navigate', {url: 'https://www.facebook.com/'});
    await waitStage('Facebook home ' + tasks[0].pageName, `(() => ({ok: location.origin === 'https://www.facebook.com' && document.readyState !== 'loading'}))()`, 30000, 'FACEBOOK_HOME_NOT_READY', 150);
    await assertNotCheckpoint('Facebook home');
  } catch (error) {
    if (error.code !== 'CHECKPOINT') throw error;
    client.close();
    return checkpointRawResult(tasks, error);
  }
  const postTask = async (task, submission = {clicked: false}) => {
    try {
      await assertNotCheckpoint('current page');
      const pageKey = normalizeNameKey(task.pageName);
      let switchInfo;
      if (lastPageKey === pageKey) {
        switchInfo = {skippedSwitch: true, reason: 'same-page-cache'};
      } else {
        try {
          switchInfo = await ensurePage(task.pageName);
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          throw fail('PAGE_SWITCH_FAILED', error.message || String(error));
        }
        lastPageKey = pageKey;
      }
      await assertNotCheckpoint('Page ' + task.pageName);
      await client.call('Page.navigate', {url: 'https://www.facebook.com/reels/create'});
      await waitStage('create reel page ' + task.pageName, `(() => ({ok: document.readyState !== 'loading' && !!document.querySelector('input[type="file"][accept*="video"]') && /Tạo thước phim|Mô tả thước phim|Create reel|Describe your reel|Add video/i.test(document.body.innerText || ''), url:location.href}))()`, 30000, 'CREATE_PAGE_NOT_READY');
      await assertNotCheckpoint('Reels create ' + task.pageName);
      await pauseAction();
      const inputObject = await client.call('Runtime.evaluate', {expression: `(() => { const inputs = [...document.querySelectorAll('input[type="file"]')]; return inputs.find(e => /video/i.test(e.getAttribute('accept') || '')) || inputs[0] || null; })()`});
      if (!inputObject.result?.objectId) throw fail('UPLOAD_FAILED', 'Video file input not found for ' + task.pageName);
      await client.call('DOM.setFileInputFiles', {files: [task.videoPath], objectId: inputObject.result.objectId});
      const uploadEnd = Date.now() + 180000;
      let uploadState = null;
      let uploadError = null;
      while (Date.now() < uploadEnd) {
        try {
          uploadState = await evaluate(`(() => {
            ${VIS}
            const postUploadRejectedMessage = ${postUploadRejectedMessage.toString()};
            const postUploadBusyState = ${postUploadBusyState.toString()};
            const rejected = postUploadRejectedMessage(document.body && document.body.innerText || '');
            if (rejected) return {ok: false, rejected: true, message: rejected.slice(0, 220)};
            const busy = postUploadBusyState(document, window, true);
            if (busy) return {ok: false, busy: true, busyReason: busy};
            const next = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(el => /^(?:Tiếp|Next)$/i.test((el.getAttribute('aria-label') || '').trim()) || /^(?:Tiếp|Next)$/i.test(((el.innerText || el.textContent || '') + '').trim()));
            if (!next) return {ok:false};
            const disabled = next.getAttribute('aria-disabled') === 'true' || next.disabled === true;
            if (disabled) return {ok:false, disabled:true};
            const desc = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible).find(e => /Mô tả thước phim|Describe your reel/i.test(e.getAttribute('aria-label') || ''));
            return {ok:true, hasDescription: !!desc, url: location.href};
          })()`);
          uploadError = null;
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          uploadError = error;
        }
        if (uploadState?.rejected) throw fail('UPLOAD_REJECTED', uploadState.message || 'Không thể tải file lên Facebook');
        if (uploadState?.ok) break;
        await sleep(60);
      }
      const uploaded = uploadState?.ok ? uploadState : null;
      if (!uploaded) {
        try {
          const info = await evaluate(`({url: location.href, text: (document.body && document.body.innerText || '').slice(0, 5000)})`);
          if (isCheckpointPage(info?.url, info?.text)) throw fail('CHECKPOINT', 'Checkpoint/security verification detected while waiting for video upload ' + task.pageName);
          const rejected = postUploadRejectedMessage(info?.text || '');
          if (rejected) throw fail('UPLOAD_REJECTED', rejected);
        } catch (error) {
          if (error.code === 'CHECKPOINT' || error.code === 'UPLOAD_REJECTED') throw error;
        }
        throw fail('UPLOAD_FAILED', 'Timeout waiting for video upload ' + task.pageName + ': ' + JSON.stringify(uploadError ? String(uploadError.message || uploadError) : uploadState).slice(0, 300));
      }
      let uiVariant;
      if (uploaded.hasDescription) uiVariant = 'ui1';
      else if (/\/reel\/\d+/i.test(uploaded.url || '')) uiVariant = 'ui2';
      else {
        let late = null;
        try { late = await waitStage('UI description box grace ' + task.pageName, descriptionStateExpression, 1200, 'UPLOAD_FAILED', 60); } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
        uiVariant = late?.ok ? 'ui1' : 'ui2';
      }
      if (uiVariant === 'ui1') {
        await fillDescription(task);
        await clickButtonDom(task, ['Tiếp', 'Next'], 'NEXT_BUTTON_NOT_FOUND');
        await waitStage('share settings ' + task.pageName, `(() => { ${VIS} const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible); const audience = buttons.some(e => /Đối tượng của bài viết|Post audience|Audience/i.test(e.innerText || e.textContent || '') || /^(?:Công khai|Bạn bè|Chỉ mình tôi|Public|Friends|Only me)(?:\\s|$)/i.test(((e.innerText || e.textContent || '') + '').trim())); const post = buttons.some(e => /^(?:Đăng|Post|Publish)$/i.test((e.getAttribute('aria-label') || '').trim()) || /^(?:Đăng|Post|Publish)$/i.test(((e.innerText || e.textContent || '') + '').trim())); return {ok: audience && post}; })()`, 20000, 'SCREEN_TRANSITION_TIMEOUT');
      } else {
        await clickButtonDom(task, ['Tiếp', 'Next'], 'NEXT_BUTTON_NOT_FOUND');
        await waitStage('edit screen ' + task.pageName, `(() => { ${VIS} const body = document.body.innerText || ''; const next = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(el => /^(?:Tiếp|Next)$/i.test((el.getAttribute('aria-label') || '').trim()) || /^(?:Tiếp|Next)$/i.test(((el.innerText || el.textContent || '') + '').trim())); return {ok: /Thu ngắn video|Chỉnh sửa thước phim|Trim (?:your )?video|Edit (?:your )?reel|Edit video/i.test(body) && !!next && !(next.getAttribute('aria-disabled') === 'true' || next.disabled === true)}; })()`, 30000, 'SCREEN_TRANSITION_TIMEOUT');
        await clickButtonDom(task, ['Tiếp', 'Next'], 'NEXT_BUTTON_NOT_FOUND');
        await waitStage('settings screen ' + task.pageName, `(() => { const d = ${descriptionStateExpression}; return {ok: !!d.ok}; })()`, 30000, 'SCREEN_TRANSITION_TIMEOUT');
        await fillDescription(task);
        await waitStage('post settings ' + task.pageName, `(() => { ${VIS} const post = [...document.querySelectorAll('button,[role="button"]')].filter(visible).some(e => /^(?:Đăng|Post|Publish)$/i.test((e.getAttribute('aria-label') || '').trim()) || /^(?:Đăng|Post|Publish)$/i.test(((e.innerText || e.textContent || '') + '').trim())); return {ok: !!post}; })()`, 15000, 'SCREEN_TRANSITION_TIMEOUT');
      }
      const audience = await ensureAudiencePublic(task);
      const preClickUrl = await evaluate('location.href');
      if (options.stopBeforePost) {
        return {ok: true, dryRun: true, via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, uiVariant, descriptionUiLength: fbUiLength(task.description), descriptionTrimmed: !!task.descriptionTrimmed, switchInfo, audience, confirmation: {by: 'dry_run', text: '', url: preClickUrl, elapsedMs: 0}, postedAt: null};
      }
      const confirmation = await postAndWait(task, uiVariant, preClickUrl, submission);
      return {
        ok: true,
        via: task.via,
        pageId: task.pageId,
        pageName: task.pageName,
        sheetRow: task.sheetRow,
        stt: task.stt,
        idStory: task.idStory,
        videoFile: task.videoFile,
        uiVariant,
        descriptionUiLength: fbUiLength(task.description),
        descriptionTrimmed: !!task.descriptionTrimmed,
        switchInfo,
        audience,
        confirmation,
        postedAt: new Date().toISOString(),
      };
    } catch (error) {
      if (!error.code) error.code = 'POST_ERROR';
      if (submission.clicked && !['POST_FAILED', 'CHECKPOINT', 'UPLOAD_REJECTED'].includes(error.code)) error.uncertain = true;
      throw error;
    }
  };

  for (const task of tasks) {
    let finalError = null;
    let finalAttempt = 1;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const submission = {clicked: false};
      try {
        const result = await postTask(task, submission);
        if (attempt > 1) result.retriedBeforeSubmit = true;
        results.push(result);
        finalError = null;
        break;
      } catch (error) {
        if (!error.code) error.code = 'POST_ERROR';
        if (error.code === 'CHECKPOINT') { finalError = error; finalAttempt = attempt; break; }
        const retryable = attempt === 1 && !submission.clicked && !['DESCRIPTION_TOO_LONG', 'DESCRIPTION_EMPTY', 'DESCRIPTION_MISMATCH', 'UPLOAD_REJECTED'].includes(error.code);
        if (retryable) {
          await sleep(400);
          continue;
        }
        finalError = error;
        finalAttempt = attempt;
        break;
      }
    }
    if (!finalError) {
      const taskIndex = tasks.indexOf(task);
      const lastResult = results[results.length - 1];
      if (taskIndex >= 0 && taskIndex < tasks.length - 1 && !lastResult?.dryRun) await pausePageCooldown();
      continue;
    }
    if (finalError.code === 'CHECKPOINT') {
      stopped = {reason: 'checkpoint', code: finalError.code, pageName: task.pageName, pageId: task.pageId, via: task.via, message: String(finalError.message || finalError)};
      errors.push({ok: false, code: 'CHECKPOINT', via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, error: String(finalError.message || finalError), attempt: finalAttempt});
      break;
    }
    const guard = finalError.code === 'UPLOAD_REJECTED'
      ? {signature: 'UPLOAD_REJECTED', count: 1, stop: false}
      : repeatGuard.record(finalError);
    errors.push({ok: false, code: finalError.code || 'POST_ERROR', via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, error: String(finalError.message || finalError), signature: guard.signature, repeatCount: guard.count, attempt: finalAttempt});
    await pressEscape().catch(() => {});
    if (finalError.uncertain || finalError.code === 'POST_TIMEOUT') {
      stopped = {reason: 'uncertain_after_click', code: finalError.code || 'POST_TIMEOUT', signature: guard.signature, pageName: task.pageName, pageId: task.pageId, via: task.via, message: String(finalError.message || finalError)};
      break;
    }
    if (guard.stop) {
      stopped = {reason: 'repeated_error', code: finalError.code || 'POST_ERROR', signature: guard.signature, count: guard.count, pageName: task.pageName, pageId: task.pageId, via: task.via, message: String(finalError.message || finalError)};
      break;
    }
    // A failed Page can leave the create-Reel modal open; return to main Facebook before the next Page.
    await client.call('Page.navigate', {url: 'https://www.facebook.com/'}).catch(() => {});
    await sleep(500);
  }
  client.close();
  return {taskCount: tasks.length, results, errors, stopped, completedAt: new Date().toISOString(), cdpTarget: target.url};
}

function tableCell(value, max = 140) {
  const text = String(value == null ? '' : value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  if (!text) return '-';
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

function buildSheetStatusUpdates(results) {
  return (results || [])
    .filter(item => item && item.ok && !item.dryRun && item.sheetRow != null)
    .map(item => ({sheetRow: item.sheetRow, stt: item.stt, idStory: item.idStory, pageId: item.pageId, pageName: item.pageName, via: item.via, status: POST_STATUS_DONE}));
}

async function verifyViaStatuses(settings, stts, expectedStatus = POST_STATUS_DONE) {
  const match = GOOGLE_SHEET.exec(settings?.excel || '');
  if (!match) throw new Error('Missing or invalid excel setting');
  const wanted = (stts || []).map(stt => String(stt).trim()).filter(Boolean);
  const expected = String(expectedStatus == null ? POST_STATUS_DONE : expectedStatus).trim();
  let lastError = null;
  let lastMap = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const text = await fetchSheetCsvFresh(match[1], 'Via', 'select A,B');
      const map = new Map();
      for (const row of csvToObjects(text)) {
        const key = trimmed(row.STT);
        if (key && !map.has(key)) map.set(key, trimmed(row.Status));
      }
      lastMap = map;
      lastError = null;
      if (wanted.every(stt => map.get(stt) === expected)) return map;
    } catch (error) {
      lastError = error;
    }
    if (attempt === 0) await sleep(500);
  }
  if (!lastMap && lastError) throw lastError;
  return lastMap || new Map();
}

async function applySheetStatusUpdates(settings, updates, options = {}) {
  const list = Array.isArray(updates) ? updates : [];
  if (!list.length) return {ok: true, results: [], errors: []};
  const expectedStatusFor = item => item && item.expectedStatus !== undefined ? String(item.expectedStatus) : (options.expectedStatus !== undefined ? String(options.expectedStatus) : 'Chưa làm');
  const nextStatusFor = item => item && item.status !== undefined ? String(item.status) : (options.status !== undefined ? String(options.status) : POST_STATUS_DONE);
  const failAll = (code, message) => {
    const results = list.map(item => ({...item, ok: false, code, error: message}));
    return {ok: false, results, errors: results.map(item => ({...item}))};
  };
  let credentials;
  try {
    credentials = options.webhookUrl && options.secret
      ? {webhook: options.webhookUrl, secret: options.secret}
      : requireSheetWebhookSettings(settings);
  } catch (error) {
    return failAll('SHEET_UPDATE_NOT_CONFIGURED', String(error.message || error));
  }
  let body;
  try {
    body = await callSheetWebhook(credentials.webhook, credentials.secret, {
      action: 'update',
      sheet: 'Via',
      updates: list.map(item => ({stt: String(item.stt), idStory: String(item.idStory || ''), expectedStatus: expectedStatusFor(item), status: nextStatusFor(item)})),
    }, options);
  } catch (error) {
    return failAll('SHEET_UPDATE_FAILED', 'Apps Script webhook update failed: ' + (error.message || error));
  }
  if (!body || (!body.ok && !Array.isArray(body.results))) {
    const code = trimmed(body?.error) || 'unknown';
    if (code === 'unauthorized') return failAll('SHEET_UPDATE_UNAUTHORIZED', 'Apps Script webhook rejected sheet_secret (unauthorized).');
    if (code === 'sheet_not_found') return failAll('SHEET_UPDATE_SHEET_NOT_FOUND', 'Apps Script webhook could not open the Via sheet.');
    return failAll('SHEET_UPDATE_FAILED', 'Apps Script webhook update failed: ' + code);
  }
  const byStt = new Map((body.results || []).map(item => [String(item.stt), item]));
  const results = [];
  const errors = [];
  for (const update of list) {
    const response = byStt.get(String(update.stt));
    if (!response) {
      const item = {...update, ok: false, code: 'SHEET_UPDATE_FAILED', error: 'Apps Script webhook response is missing STT ' + update.stt};
      results.push(item);
      errors.push({...item});
      continue;
    }
    if (!response.ok) {
      const codeMap = {status_mismatch: 'SHEET_UPDATE_STATUS_MISMATCH', row_not_found: 'SHEET_UPDATE_ROW_NOT_FOUND', unauthorized: 'SHEET_UPDATE_UNAUTHORIZED'};
      const code = codeMap[response.error] || 'SHEET_UPDATE_FAILED';
      const message = response.error === 'status_mismatch'
        ? 'Sheet Status changed (expected ' + expectedStatusFor(update) + ', found ' + (trimmed(response.current) || '?') + '); not overwritten'
        : response.error === 'row_not_found'
          ? 'STT ' + update.stt + ' not found in the Via sheet'
          : 'Apps Script update failed: ' + (trimmed(response.error) || 'unknown error');
      const item = {...update, ok: false, code, error: message};
      results.push(item);
      errors.push({...item});
      continue;
    }
    results.push({...update, ok: true, verified: false, row: response.row ?? update.sheetRow, status: trimmed(response.status) || nextStatusFor(update)});
  }
  const successful = results.filter(item => item.ok);
  if (successful.length) {
    let statusMap = null;
    let verifyError = null;
    const verifyValue = options.verifyStatusValue !== undefined ? String(options.verifyStatusValue) : nextStatusFor(successful[0]);
    try {
      const verify = options.verifyStatuses || (stts => verifyViaStatuses(settings, stts, verifyValue));
      statusMap = await verify(successful.map(item => item.stt));
    } catch (error) {
      verifyError = error;
    }
    for (const item of successful) {
      const expectedValue = options.verifyStatusValue !== undefined ? verifyValue : nextStatusFor(item);
      if (verifyError || !(statusMap instanceof Map) || statusMap.get(String(item.stt).trim()) !== expectedValue) {
        item.ok = false;
        item.verified = false;
        item.code = 'SHEET_UPDATE_VERIFY_FAILED';
        item.error = verifyError ? 'Could not verify Sheet Status via gviz: ' + (verifyError.message || verifyError) : 'Sheet Status is not ' + expectedValue + ' after webhook update';
        errors.push({...item});
      } else {
        item.verified = true;
      }
    }
  }
  return {ok: errors.length === 0, results, errors};
}

function suspendSummaryLines(result) {
  const list = Array.isArray(result?.viaSuspends) ? result.viaSuspends : (result && result.status === VIA_STATUS_SUSPENDED ? [result] : []);
  const lines = [];
  for (const item of list) {
    if (!item) continue;
    if (item.ok) lines.push(`Đã đổi Status các trang của Via ${item.via || '-'} sang ${VIA_STATUS_SUSPENDED} (${item.updatedCount || 0}/${item.total || 0} trang).`);
    else lines.push(`Chưa đổi được Status Via ${item.via || '-'} sang ${VIA_STATUS_SUSPENDED}${item.message ? ': ' + tableCell(item.message, 120) : ''}.`);
  }
  return lines;
}

async function fetchViaRows(settings) {
  const match = GOOGLE_SHEET.exec(settings?.excel || '');
  if (!match) throw new Error('Missing or invalid excel setting');
  return csvToObjects(await fetchSheetCsvFresh(match[1], 'Via'));
}

async function markViaSuspended(settings, viaName, options = {}) {
  const base = {ok: false, via: String(viaName == null ? '' : viaName).trim(), status: VIA_STATUS_SUSPENDED, total: 0, updatedCount: 0, results: [], errors: []};
  const wanted = normalizeNameKey(base.via);
  if (!wanted) return {...base, message: 'Missing Via name'};
  let rows;
  try {
    rows = Array.isArray(options.rows) ? options.rows : await fetchViaRows(settings);
  } catch (error) {
    return {...base, message: 'Không đọc được Sheet: ' + (error.message || error)};
  }
  const viaRows = rows.filter(row => trimmed(row.STT) && normalizeNameKey(trimmed(row.Via)) === wanted);
  base.total = viaRows.length;
  if (!viaRows.length) return {...base, ok: true, message: 'Không tìm thấy trang nào của Via trong Sheet'};
  const targets = viaRows.filter(row => trimmed(row.Status) !== VIA_STATUS_SUSPENDED);
  if (!targets.length) return {...base, ok: true, message: 'Tất cả trang của Via đã ở trạng thái ' + VIA_STATUS_SUSPENDED};
  const updates = targets.map(row => ({stt: trimmed(row.STT), idStory: trimmed(row['Id Story']), expectedStatus: trimmed(row.Status), status: VIA_STATUS_SUSPENDED}));
  const applied = await applySheetStatusUpdates(settings, updates, {...options, verifyStatusValue: VIA_STATUS_SUSPENDED});
  const results = applied.results || [];
  const errors = applied.errors || [];
  const updatedCount = results.filter(item => item && item.ok && item.verified).length;
  const ok = Boolean(applied.ok) && errors.length === 0;
  return {...base, ok, updatedCount, results, errors, message: ok ? 'Đã đổi Status các trang của Via sang ' + VIA_STATUS_SUSPENDED : 'Không đổi được Status một số trang của Via sang ' + VIA_STATUS_SUSPENDED};
}

async function attachViaSuspendForStop({conversation, raw, selectedVia, updateSettingsImpl = updateSettings, markOptions = {}}) {
  const failures = [...((raw && Array.isArray(raw.errors)) ? raw.errors : []), ...(raw && raw.stopped ? [raw.stopped] : [])];
  const facebookFailure = failures.find(isFacebookViaFailure) || null;
  if (!facebookFailure) return null;
  const via = selectedVia || facebookFailure.via || raw.stopped?.via || raw.errors?.[0]?.via || '';
  const base = {ok: false, via, status: VIA_STATUS_SUSPENDED, total: 0, updatedCount: 0, results: [], errors: []};
  if (!conversation) return {...base, message: 'Thiếu thư mục hội thoại để đọc cấu hình Sheet'};
  let settings;
  try {
    const loaded = await updateSettingsImpl(conversation, '{}', {reveal: true});
    settings = loaded.settings || {};
  } catch (error) {
    return {...base, message: 'Không đọc được cấu hình: ' + (error.message || error)};
  }
  try {
    return await markViaSuspended(settings, via, markOptions);
  } catch (error) {
    return {...base, message: String(error.message || error)};
  }
}

function inferConversationDirFromRunDir(runDir) {
  const resolved = path.resolve(runDir || '.');
  const parts = resolved.split(path.sep);
  const index = parts.lastIndexOf('runs');
  if (index > 0) return parts.slice(0, index).join(path.sep);
  return null;
}

async function markViaStoppedCommand({conversation, runDir, via, reason = ''}) {
  const loaded = await updateSettings(conversation, '{}', {reveal: true});
  const result = await markViaSuspended(loaded.settings || {}, via);
  return {...result, via: result.via || via, reason};
}

const FRIENDLY_ERROR_MESSAGES = {
  CHECKPOINT: 'Facebook yêu cầu xác minh tài khoản',
  PAGE_SWITCH_FAILED: 'Không chuyển được sang Page',
  CREATE_PAGE_NOT_READY: 'Không mở được trang tạo Reel',
  FACEBOOK_HOME_NOT_READY: 'Không mở được Facebook',
  SCREEN_TRANSITION_TIMEOUT: 'Không chuyển được bước tạo Reel',
  UPLOAD_FAILED: 'Tải video lên Facebook thất bại',
  DESCRIPTION_BOX_NOT_FOUND: 'Không tìm thấy ô mô tả',
  DESCRIPTION_EMPTY: 'Mô tả trống',
  DESCRIPTION_TOO_LONG: 'Mô tả vượt quá giới hạn ký tự',
  DESCRIPTION_MISMATCH: 'Mô tả không khớp sau khi nhập',
  NEXT_BUTTON_NOT_FOUND: 'Không tìm thấy nút Tiếp',
  AUDIENCE_NOT_PUBLIC: 'Không đặt được đối tượng Công khai',
  POST_BUTTON_NOT_FOUND: 'Không tìm thấy nút Đăng',
  POST_BUTTON_NOT_READY: 'Nút Đăng chưa bật sau khi chờ tải video',
  PRE_POST_VALIDATION_ERROR: 'Facebook báo lỗi trước khi đăng',
  POST_FAILED: 'Facebook báo lỗi khi đăng',
  POST_TIMEOUT: 'Quá thời gian chờ sau khi bấm Đăng',
  POST_ERROR: 'Lỗi khi đăng Reel',
  PAGE_CONTEXT_MISMATCH: 'Đang bình luận không đúng Page',
  COMPOSER_NOT_OPEN: 'Không mở được ô bình luận',
  COMPOSER_NOT_EMPTY: 'Ô bình luận đang có nội dung',
  SUBMIT_NOT_FOUND: 'Không tìm thấy nút gửi bình luận',
  TIMEOUT: 'Quá thời gian chờ thao tác Facebook',
  REUP_EDITOR_NOT_OPEN: 'Không mở được trình chỉnh sửa Reel',
  REUP_TRIM_NOT_READY: 'Không tải được thanh cắt video',
  REUP_TRIM_FAILED: 'Không kéo được thanh cắt video',
  REUP_LAYOUT_NOT_READY: 'Không mở được bước chọn bố cục',
  REUP_LAYOUT_OPTION_MISSING: 'Không tìm thấy lựa chọn bố cục',
  REUP_CROP_NOT_READY: 'Khung cắt chưa sẵn sàng',
  REUP_CROP_FAILED: 'Không kéo được góc khung cắt',
  REUP_NEXT_MISSING: 'Không tìm thấy nút Tiếp',
  REUP_MENU_BUTTON_NOT_FOUND: 'Không mở được menu Reel',
  REUP_MENU_NOT_FOUND: 'Không mở được menu tạo Reel',
  REUP_CREATE_REEL_MISSING: 'Không tìm thấy mục tạo Reel',
  REUP_LIST_NOT_READY: 'Không đọc được danh sách Reel',
  REUP_PUBLISH_SCREEN_NOT_READY: 'Không mở được màn hình đăng Reel',
  REUP_REELS_UNCHECKED: 'Không giữ được mục Reels',
  REUP_STORIES_UNCHECK_FAILED: 'Không bỏ được mục Stories',
  REUP_PUBLISH_BUTTON_NOT_FOUND: 'Không tìm thấy nút đăng Reel',
  REUP_PUBLISH_FAILED: 'Facebook báo lỗi khi đăng Reel',
  REUP_TIMEOUT: 'Quá thời gian chờ sau khi đăng Reel',
  SHEET_UPDATE_FAILED: 'Không cập nhật được Sheet',
  LINK_UPDATE_LINK_PRESENT: 'Link Mới đã có sẵn',
  LINK_UPDATE_ROW_NOT_FOUND: 'Không tìm thấy dòng Story',
  LINK_UPDATE_VERIFY_FAILED: 'Chưa xác nhận được Link Mới trên Sheet',
  LINK_UPDATE_UNAUTHORIZED: 'Chưa được phép ghi Sheet',
};

function friendlyErrorMessage(item, fallback = 'Lỗi không xác định') {
  const code = String(item?.code || '').trim();
  const raw = String(item?.error ?? item?.message ?? '').replace(/\s+/g, ' ').trim();
  if (code === 'UPLOAD_REJECTED' && raw) return raw.slice(0, 180);
  if (code && FRIENDLY_ERROR_MESSAGES[code]) return FRIENDLY_ERROR_MESSAGES[code];
  if (!raw) return fallback;
  if (raw.length > 140 || /[{}]|"[^"]+"\s*:|Error:|Timeout waiting|ECONN|ENOENT|HTTP \d|\b(?:UPLOAD|REUP|POST|PAGE|COMMENT|SHEET|LINK)_[A-Z_]+\b/.test(raw)) return fallback;
  return raw.slice(0, 140);
}

function resultSummary(result) {
  const results = result.results || [];
  const errors = result.errors || [];
  const total = result.taskCount ?? results.length + errors.length;
  const lines = [
    '**Kết quả /tool-mate: link-reel**',
    `Đã bình luận: ${results.length}/${total} Reel · Lỗi: ${errors.length}`,
    '',
    '| Page | Via | Reel | Kết quả |',
    '|---|---|---|---|',
  ];
  if (!results.length && !errors.length) lines.push('| - | - | - | Không có Reel nào được bình luận |');
  for (const item of results) lines.push(`| ${tableCell(item.pageName)} | ${tableCell(item.via)} | ${tableCell(item.reelId, 40)} | ✅ Đã bình luận |`);
  for (const item of errors) lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.reelId || '?', 40)} | ❌ ${tableCell(friendlyErrorMessage(item, 'Lỗi khi bình luận'))} |`);
  const stops = Array.isArray(result.viaStops) && result.viaStops.length ? result.viaStops : (result.stopped ? [result.stopped] : []);
  if (stops.length) lines.push('');
  for (const stop of stops) {
    if (!stop) continue;
    if (stop.reason === 'checkpoint') lines.push(`Đã dừng: Facebook yêu cầu xác minh tại ${stop.pageName || '-'} — giữ profile mở cho người dùng xử lý.`);
    else if (stop.reason === 'uncertain_after_click') lines.push(`Đã dừng: chưa xác nhận sau khi bấm Đăng tại ${stop.pageName || '-'} — kiểm tra thủ công trước khi chạy lại.`);
    else if (stop.reason === 'repeated_error') {
      const reason = friendlyErrorMessage({code: stop.code, error: stop.message}, 'Lỗi lặp lại');
      lines.push(`Đã dừng: lỗi lặp lại lần 2 tại ${stop.pageName || '-'}${reason ? ' — ' + tableCell(reason, 100) : ''}`);
    }
    else lines.push(`Đã dừng tại ${stop.pageName || '-'}.`);
  }
  if (result.skipped?.length) lines.push(`Bỏ qua không đủ điều kiện: ${result.skipped.length} mục.`);
  lines.push(...suspendSummaryLines(result));
  return lines.join('\n');
}

async function loadSettingsForPlan(conversation) {
  const {settings} = await updateSettings(conversation, '{}');
  const excel = settings?.excel || '';
  const match = GOOGLE_SHEET.exec(excel);
  if (!match) throw new Error('Missing or invalid excel setting');
  return {sheetId: match[1], sheetName: 'Story'};
}

async function fetchSheetCsv(sheetId, sheetName) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;
  const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(60000)});
  const text = await response.text();
  if (!response.ok || /^\s*</.test(text)) throw new Error(`Sheet ${sheetName} is not readable over HTTPS (HTTP ${response.status}); export the tab and pass a local CSV option.`);
  return text;
}

async function fetchSheetCsvFresh(sheetId, sheetName, query = null) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}${query ? '&tq=' + encodeURIComponent(query) : ''}&cb=${Date.now()}`;
  const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(60000)});
  const text = await response.text();
  if (!response.ok || /^\s*</.test(text)) throw new Error(`Sheet ${sheetName} is not readable over HTTPS (HTTP ${response.status}); export the tab and pass a local CSV option.`);
  return text;
}

async function planToolMate({conversation, runDir, viaCsv = null, storyCsv = null}) {
  const prepared = await prepare(conversation, path.resolve(runDir));
  const dir = prepared.runDir || path.resolve(runDir);
  const preparedPath = path.join(dir, 'fb_stats_data.json');
  let state = null;
  if (prepared.source && prepared.source !== '-') {
    state = validateState(JSON.parse(fs.readFileSync(preparedPath, 'utf8')));
  }
  let viaText = viaCsv ? fs.readFileSync(path.resolve(viaCsv), 'utf8') : null;
  let storyText = storyCsv ? fs.readFileSync(path.resolve(storyCsv), 'utf8') : null;
  if (!viaText || !storyText) {
    const settings = await loadSettingsForPlan(conversation);
    if (!viaText) viaText = await fetchSheetCsv(settings.sheetId, 'Via');
    if (!storyText) storyText = await fetchSheetCsv(settings.sheetId, settings.sheetName);
  }
  const viaRows = csvToObjects(viaText);
  const storyRows = csvToObjects(storyText);
  const built = state ? buildToolMateTasks(state, viaRows, storyRows) : {tasks: [], errors: [], skipped: []};
  const plan = {
    schema: 'tool_mate_plan',
    version: 1,
    createdAt: new Date().toISOString(),
    profile: prepared.profile,
    baseRun: prepared.baseRun,
    source: prepared.source,
    reportRunId: state?.integrity?.runId || null,
    runDir: dir,
    tasks: built.tasks,
    errors: built.errors,
    skipped: built.skipped,
  };
  const planPath = path.join(dir, PLAN_FILE);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n');
  return {ok: true, profile: plan.profile, baseRun: plan.baseRun, reportRunId: plan.reportRunId, runDir: dir, planPath, taskCount: plan.tasks.length, tasks: plan.tasks, errors: plan.errors, skipped: plan.skipped};
}

async function commentToolMate({runDir, cdpPort, tabUrlPart = '', via = null, conversation = null}) {
  const dir = path.resolve(runDir);
  const planPath = path.join(dir, PLAN_FILE);
  if (!fs.existsSync(planPath)) throw new Error('Plan file not found: ' + planPath + ' (run plan first)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (!Number.isInteger(Number(cdpPort)) || Number(cdpPort) < 1 || Number(cdpPort) > 65535) throw new Error('Pass --cdp-port PORT for the open MateLogin profile');
  const tasks = plan.tasks || [];
  const vias = [...new Set(tasks.map(task => task.via))];
  const requestedVia = via == null ? null : trimmed(via);
  if (!requestedVia && vias.length > 1) {
    throw new Error('Plan has multiple Vias (' + vias.join(', ') + '); run comment once per Via with --via <Via> using that Via profile CDP port.');
  }
  let selectedVia = vias[0] || null;
  let runningPlan = plan;
  if (requestedVia) {
    const matching = vias.find(name => norm(name) === norm(requestedVia));
    if (!matching) throw new Error('Via not found in plan tasks: ' + requestedVia);
    selectedVia = matching;
    runningPlan = {...plan, tasks: tasks.filter(task => norm(task.via) === norm(matching))};
  }
  const rawResult = await runCommentFlow(runningPlan, Number(cdpPort), {tabUrlPart});
  const effectiveConversation = conversation || inferConversationDirFromRunDir(runDir);
  const viaSuspend = await attachViaSuspendForStop({conversation: effectiveConversation, raw: rawResult, selectedVia});
  const rawForMerge = {...rawResult, viaSuspends: viaSuspend ? [viaSuspend] : []};
  const resultPath = path.join(dir, RESULT_FILE);
  let existing = null;
  if (requestedVia && fs.existsSync(resultPath)) {
    try {
      const previous = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      if (previous.planRunId === plan.reportRunId) existing = previous;
    } catch { existing = null; }
  }
  const result = mergeViaScopedResult({
    existing,
    raw: rawForMerge,
    selectedVia,
    taskCount: tasks.length,
    skipped: plan.skipped || [],
    arrays: ['viaSuspends'],
  });
  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n');
  result.resultPath = resultPath;
  result.summary = resultSummary(result);
  result.ok = !result.stopped && !(result.errors || []).length;
  return result;
}

function postResultSummary(result) {
  const results = result.results || [];
  const errors = result.errors || [];
  const sheetErrors = result.sheetErrors || [];
  const total = result.taskCount ?? results.length + errors.length;
  const sheetErrorKey = item => `${normalizeNameKey(item.via)}|${String(item.idStory ?? item.stt ?? '').trim()}|${item.sheetRow ?? ''}`;
  const sheetErrorMap = new Map();
  for (const item of sheetErrors) {
    const key = sheetErrorKey(item);
    if (!sheetErrorMap.has(key)) sheetErrorMap.set(key, item);
  }
  const matchedSheetKeys = new Set();
  const statusErrorSuffix = sheetErrors.length ? ` · Lỗi Status: ${sheetErrors.length}` : '';
  const lines = [
    '**Kết quả /tool-mate: post-reel**',
    `Đã đăng: ${results.length}/${total} · Lỗi: ${errors.length}${statusErrorSuffix}`,
    '',
    '| Page | Via | STT | Kết quả |',
    '|---|---|---|---|',
  ];
  if (!results.length && !errors.length && !sheetErrors.length) lines.push('| - | - | - | Không có thước phim nào được đăng |');
  for (const item of results) {
    const key = sheetErrorKey(item);
    const sheetError = sheetErrorMap.get(key);
    if (sheetError) {
      matchedSheetKeys.add(key);
      lines.push(`| ${tableCell(item.pageName)} | ${tableCell(item.via)} | ${tableCell(item.idStory, 30)} | ⚠️ Đã đăng · Lỗi Status: ${tableCell(friendlyErrorMessage(sheetError, 'Không cập nhật được Status trên Sheet'))} |`);
    } else {
      lines.push(`| ${tableCell(item.pageName)} | ${tableCell(item.via)} | ${tableCell(item.idStory, 30)} | ✅ Đã đăng${item.descriptionTrimmed ? ' (mô tả rút gọn)' : ''} |`);
    }
  }
  for (const item of errors) lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ❌ ${tableCell(friendlyErrorMessage(item, 'Lỗi khi đăng Reel'))} |`);
  for (const item of sheetErrors) {
    const key = sheetErrorKey(item);
    if (matchedSheetKeys.has(key)) continue;
    lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ⚠️ Lỗi Status: ${tableCell(friendlyErrorMessage(item, 'Không cập nhật được Status trên Sheet'))} |`);
  }
  const stops = Array.isArray(result.viaStops) && result.viaStops.length ? result.viaStops : (result.stopped ? [result.stopped] : []);
  if (stops.length) lines.push('');
  for (const stop of stops) {
    if (!stop) continue;
    if (stop.reason === 'repeated_error') {
      const reason = friendlyErrorMessage({code: stop.code, error: stop.message}, 'Lỗi lặp lại');
      lines.push(`Đã dừng: lỗi lặp lại lần 2 tại ${stop.pageName || '-'} — ${tableCell(reason, 100)}`);
    }
    else if (stop.reason === 'checkpoint') lines.push(`Đã dừng: Facebook yêu cầu xác minh tại ${stop.pageName || '-'} — giữ profile mở cho người dùng xử lý.`);
    else if (stop.reason === 'uncertain_after_click') lines.push(`Đã dừng: chưa xác nhận sau khi bấm Đăng tại ${stop.pageName || '-'} — kiểm tra thủ công trước khi chạy lại.`);
    else {
      const reason = stop.message ? friendlyErrorMessage({code: stop.code, error: stop.message}, '') : '';
      lines.push(`Đã dừng tại ${stop.pageName || '-'}${reason ? ' — ' + tableCell(reason, 100) : ''}.`);
    }
  }
  if (result.planErrors?.length) lines.push(`Lỗi chuẩn bị nội dung: ${result.planErrors.length} mục.`);
  lines.push(...suspendSummaryLines(result));
  return lines.join('\n');
}

async function planPostReel({conversation, runDir, viaCsv = null, storyCsv = null, profilesJson = null}) {
  const {profile, settings} = await updateSettings(conversation, '{}', {reveal: true});
  const sheetMatch = GOOGLE_SHEET.exec(settings?.excel || '');
  if (!sheetMatch) throw new Error('Missing or invalid excel setting');
  const folder = trimmed(settings?.folder_video);
  if (!folder) throw new Error('Missing folder_video setting; save it with /setting: folder_video: <path> before using /tool-mate: mode: post-reel');
  requireSheetWebhookSettings(settings);
  const scanned = scanVideoFolder(folder);
  const viaTextInput = viaCsv ? fs.readFileSync(path.resolve(viaCsv), 'utf8') : null;
  const storyTextInput = storyCsv ? fs.readFileSync(path.resolve(storyCsv), 'utf8') : null;
  const [viaText, storyText, ping] = await Promise.all([
    viaTextInput != null ? Promise.resolve(viaTextInput) : fetchSheetCsvFresh(sheetMatch[1], 'Via'),
    storyTextInput != null ? Promise.resolve(storyTextInput) : fetchSheetCsvFresh(sheetMatch[1], 'Story', 'select A'),
    pingSheetWebhook(settings),
  ]);
  const viaRows = parseViaCsvRows(viaText);
  const storyRows = csvToObjects(storyText);
  let profiles = null;
  if (profilesJson) profiles = profileListFromJson(JSON.parse(fs.readFileSync(path.resolve(profilesJson), 'utf8')), 'profiles JSON');
  const built = buildPostReelTasks({viaRows, storyRows, videoByStt: scanned.byStt, folder, profiles});
  const groups = [];
  const groupMap = new Map();
  for (const task of built.tasks) {
    let group = groupMap.get(task.viaKey);
    if (!group) {
      group = {via: task.via, viaKey: task.viaKey, profileId: task.profileId, profileName: task.profileName, taskCount: 0};
      groupMap.set(task.viaKey, group);
      groups.push(group);
    }
    group.taskCount += 1;
  }
  const planId = new Date().toISOString() + '-' + crypto.randomBytes(4).toString('hex');
  const plan = {
    schema: 'tool_mate_post_plan',
    version: 1,
    planId,
    createdAt: new Date().toISOString(),
    profile,
    folder,
    sheetId: sheetMatch[1],
    storySheet: 'Story',
    profilesMatched: !!profiles,
    webhook: {ok: true, sheet: ping.sheet, rows: ping.rows},
    tasks: built.tasks,
    groups,
    errors: built.errors,
    skipped: built.skipped,
    stats: {...built.stats, videoFilesOnDisk: scanned.files.length, profilesProvided: !!profiles},
  };
  const dir = ensureRunDirectory(runDir);
  const planPath = path.join(dir, POST_PLAN_FILE);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n');
  return {ok: true, profile, planId, runDir: dir, planPath, taskCount: plan.tasks.length, groups, errors: plan.errors, skipped: plan.skipped, stats: plan.stats, webhook: plan.webhook, tasks: plan.tasks};
}

async function postToolMate({conversation = null, runDir, cdpPort, tabUrlPart = '', via = null}) {
  const dir = path.resolve(runDir);
  const planPath = path.join(dir, POST_PLAN_FILE);
  if (!fs.existsSync(planPath)) throw new Error('Post plan file not found: ' + planPath + ' (run post-plan first)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (!Number.isInteger(Number(cdpPort)) || Number(cdpPort) < 1 || Number(cdpPort) > 65535) throw new Error('Pass --cdp-port PORT for the open MateLogin profile');
  const tasks = plan.tasks || [];
  const vias = [...new Set(tasks.map(task => task.via))];
  const requestedVia = via == null ? null : trimmed(via);
  if (!requestedVia && vias.length > 1) {
    throw new Error('Plan has multiple Vias (' + vias.join(', ') + '); run post once per Via with --via <Via> using that Via profile CDP port.');
  }
  let selectedVia = vias[0] || null;
  let runningPlan = plan;
  if (requestedVia) {
    const matching = vias.find(name => normalizeNameKey(name) === normalizeNameKey(requestedVia));
    if (!matching) throw new Error('Via not found in post plan tasks: ' + requestedVia);
    selectedVia = matching;
    runningPlan = {...plan, tasks: tasks.filter(task => normalizeNameKey(task.via) === normalizeNameKey(matching))};
  }
  if (!runningPlan.tasks.length) {
    const empty = {ok: true, planId: plan.planId, taskCount: 0, results: [], errors: [], planErrors: plan.errors || [], skipped: plan.skipped || [], sheetUpdates: [], sheetUpdateResults: [], sheetErrors: [], stopped: null, completedAt: new Date().toISOString(), via: selectedVia};
    empty.summary = postResultSummary(empty);
    return empty;
  }
  const resultPath = path.join(dir, POST_RESULT_FILE);
  let existing = null;
  if (fs.existsSync(resultPath)) {
    try {
      const previous = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      if (previous.planId === plan.planId) existing = previous;
    } catch { existing = null; }
  }
  const rawResult = await runPostFlow(runningPlan.tasks, Number(cdpPort), {tabUrlPart, priorErrors: existing?.errors || []});
  const viaSuspend = await attachViaSuspendForStop({conversation, raw: rawResult, selectedVia});
  const proposedUpdates = buildSheetStatusUpdates(rawResult.results || []);
  let rawSheetUpdateResults = [];
  let rawSheetErrors = [];
  if (proposedUpdates.length) {
    try {
      if (!conversation) throw new Error('Missing CONVERSATION directory to load Apps Script webhook settings');
      const loaded = await updateSettings(conversation, '{}', {reveal: true});
      const applied = await applySheetStatusUpdates(loaded.settings || {}, proposedUpdates);
      rawSheetUpdateResults = applied.results;
      rawSheetErrors = applied.errors;
    } catch (error) {
      const message = 'Could not load Apps Script webhook settings: ' + (error.message || error);
      rawSheetUpdateResults = proposedUpdates.map(item => ({...item, ok: false, verified: false, code: 'SHEET_UPDATE_FAILED', error: message}));
      rawSheetErrors = rawSheetUpdateResults.map(item => ({...item}));
    }
  }
  const result = mergeViaScopedResult({
    existing,
    raw: {...rawResult, sheetUpdateResults: rawSheetUpdateResults, sheetErrors: rawSheetErrors, viaSuspends: viaSuspend ? [viaSuspend] : []},
    selectedVia,
    planId: plan.planId,
    taskCount: tasks.length,
    skipped: plan.skipped || [],
    arrays: ['sheetUpdateResults', 'sheetErrors', 'viaSuspends'],
    extra: {planErrors: plan.errors || []},
  });
  result.sheetUpdates = (result.sheetUpdateResults || [])
    .filter(item => item && item.ok && item.verified)
    .map(item => ({sheetRow: item.sheetRow, stt: item.stt, idStory: item.idStory, pageId: item.pageId, pageName: item.pageName, via: item.via, status: item.status || POST_STATUS_DONE}));
  if (!result.stopped && rawSheetErrors.length) {
    const guard = createErrorRepeatGuard(existing?.sheetErrors || []);
    for (const item of rawSheetErrors) {
      const info = guard.record(item);
      if (info.stop) {
        result.stopped = {reason: 'repeated_error', code: item.code || 'SHEET_UPDATE_FAILED', signature: info.signature, count: info.count, pageName: item.pageName, pageId: item.pageId, via: item.via, message: String(item.error || '')};
        break;
      }
    }
  }
  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n');
  result.resultPath = resultPath;
  result.summary = postResultSummary(result);
  result.ok = !result.stopped && !(result.errors || []).length && !(result.sheetErrors || []).length;
  return result;
}

async function finalizeToolMate({conversation, runDir}) {
  const dir = path.resolve(runDir);
  const planPath = path.join(dir, PLAN_FILE);
  const resultPath = path.join(dir, RESULT_FILE);
  if (!fs.existsSync(planPath)) throw new Error('Plan file not found: ' + planPath);
  if (!fs.existsSync(resultPath)) throw new Error('Comment result file not found: ' + resultPath + ' (run comment first)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  if (result.stopped) throw new Error('Comment run stopped at checkpoint; handle it before finalizing the report.');
  const preparedPath = path.join(dir, 'fb_stats_data.json');
  if (!plan.reportRunId || plan.source === '-' || !fs.existsSync(preparedPath)) {
    const noReport = {ok: true, status: 'no_report', updated: 0, results: result.results || [], errors: result.errors || [], summary: 'Không có báo cáo hiện tại để cập nhật.'};
    fs.writeFileSync(path.join(dir, FINAL_FILE), JSON.stringify(noReport, null, 2) + '\n');
    return noReport;
  }
  const prepared = validateState(JSON.parse(fs.readFileSync(preparedPath, 'utf8')));
  if (prepared.integrity.runId !== plan.reportRunId) throw new Error('Prepared report does not match the plan run ID');
  const {candidate, updated} = buildLinkOnlyCandidate(prepared, result.results || []);
  if (!updated) {
    const noChanges = {ok: true, status: 'no_changes', updated: 0, results: result.results || [], errors: result.errors || [], summary: resultSummary(result), statePath: null, runId: null};
    fs.writeFileSync(path.join(dir, FINAL_FILE), JSON.stringify(noChanges, null, 2) + '\n');
    return noChanges;
  }
  const finalized = finalizeState({candidate, statePath: preparedPath, command: '/tool-mate', expectedSourceRunId: prepared.integrity.runId});
  const uploaded = await publish(conversation, finalized.statePath);
  const delivered = validateState(JSON.parse(fs.readFileSync(finalized.statePath, 'utf8')));
  const counts = {'✅': 0, '☣️': 0, '❌': 0};
  for (const page of Object.values(delivered.current.pages)) for (const reel of Object.values(page.reels)) counts[reel.linked] += 1;
  const finalOutput = {
    ok: true,
    status: 'published',
    updated,
    runId: finalized.runId,
    statePath: finalized.statePath,
    publish: uploaded,
    counts: {linked: counts['✅'], warning: counts['☣️'], unlinked: counts['❌']},
    results: result.results || [],
    errors: result.errors || [],
    summary: resultSummary(result),
    chatSummary: finalized.chatSummary || buildChatSummary(delivered),
  };
  fs.writeFileSync(path.join(dir, FINAL_FILE), JSON.stringify(finalOutput, null, 2) + '\n');
  return finalOutput;
}

const REUP_PLAN_FILE = 'tool-mate-reup-plan.json';
const REUP_RESULT_FILE = 'tool-mate-reup-result.json';

function parseViewCount(value) {
  const raw = String(value == null ? '' : value).replace(/\u00a0/g, ' ').trim();
  if (!raw) return 0;
  const compact = raw.replace(/(\d)\s+(?=\d)/g, '$1');
  const match = /^([\d][\d.,]*)\s*([KMB]|N|Tr|Tỷ)?/i.exec(compact);
  if (!match) return 0;
  const suffix = String(match[2] || '').toLowerCase();
  let number = match[1];
  if (suffix) {
    if (number.includes(',') && number.includes('.')) number = number.lastIndexOf(',') > number.lastIndexOf('.') ? number.replace(/\./g, '').replace(',', '.') : number.replace(/,/g, '');
    else if (number.includes(',')) number = /^\d{1,3}(,\d{3})+$/.test(number) ? number.replace(/,/g, '') : number.replace(',', '.');
    else if (number.includes('.')) number = /^\d{1,3}(\.\d{3})+$/.test(number) ? number.replace(/\./g, '') : number;
    const parsed = Number.parseFloat(number);
    if (!Number.isFinite(parsed)) return 0;
    const multiplier = suffix === 'k' || suffix === 'n' ? 1e3
      : suffix === 'm' || suffix === 'tr' ? 1e6
        : suffix === 'b' || suffix === 'tỷ' ? 1e9 : 1;
    return Math.round(parsed * multiplier);
  }
  const parsed = Number.parseInt(number.replace(/\D/g, ''), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseDurationSeconds(value) {
  const match = /(\d+):(\d{2})(?::(\d{2}))?/.exec(String(value == null ? '' : value));
  if (!match) return null;
  if (match[3] != null) return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number(match[1]) * 60 + Number(match[2]);
}

function resolveReupTableColumns(headers) {
  const normalize = value => String(value == null ? '' : value)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  const list = (Array.isArray(headers) ? headers : []).map(normalize);
  const find = patterns => list.findIndex(header => patterns.some(pattern => pattern.test(header)));
  return {
    type: find([/^type$/, /^post type$/, /^format$/, /^loai(?: bai dang)?$/, /^dinh dang$/]),
    title: find([/^post details$/, /^details$/, /^post$/, /^post text$/, /^title$/, /^tieu de$/, /^noi dung(?: bai dang)?$/, /^mo ta$/, /^chi tiet$/]),
    date: find([/^date$/, /^published$/, /^publish date$/, /^date published$/, /^ngay(?: dang)?$/, /^thoi gian(?: dang)?$/]),
    views: find([/^views?$/, /^luot xem$/, /^luot xem video$/, /^views? video$/, /^view count$/])
  };
}

function parseReupDurationText(text) {
  const match = /(?:^|[^\d])(\d{1,2}:\d{2})(?![\d:])/.exec(String(text == null ? '' : text));
  return match ? match[1] : null;
}

function postUploadRejectedMessage(text) {
  const match = String(text == null ? '' : text).match(/(?:Không thể tải file của bạn lên|Không thể tải tệp của bạn lên|Your file can't be uploaded|Your file can’t be uploaded|Unable to upload your file)(?:\s*:\s*[^\s\r\n]{1,160})?/i);
  return match ? match[0].replace(/\s+/g, ' ').trim().slice(0, 220) : '';
}

function postUploadBusyState(doc, win, hardOnly) {
  if (!doc || !win) return '';
  const getStyle = el => { try { return win.getComputedStyle(el); } catch { return null; } };
  const visible = el => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const s = getStyle(el);
    return !s || (s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity == null ? 1 : s.opacity) > 0);
  };
  const scopes = [];
  const pushScope = el => { if (el && !scopes.includes(el)) scopes.push(el); };
  if (typeof doc.querySelectorAll === 'function') {
    for (const dialog of doc.querySelectorAll('[role="dialog"]')) {
      if (visible(dialog) && /(?:Create reel|Tạo thước phim|Tạo video|Tạo Reel|Mô tả thước phim|Describe your reel|Upload|Tải lên)/i.test(String(dialog.innerText || dialog.textContent || ''))) pushScope(dialog);
    }
  }
  const main = typeof doc.querySelector === 'function' ? doc.querySelector('[role="main"]') : null;
  if (main && visible(main)) pushScope(main);
  if (!scopes.length) pushScope(doc.body);
  const scan = selector => scopes.flatMap(scope => scope && typeof scope.querySelectorAll === 'function' ? [...scope.querySelectorAll(selector)] : []);
  const scopeText = scopes.map(scope => String(scope.innerText || scope.textContent || '')).join('\n');
  const progressText = scopeText.match(/(?:Uploading|Đang tải|Đang xử lý|Processing|Đang mã hóa)[^\n\r]{0,40}?\b\d{1,3}\s*%/i);
  if (progressText) {
    const percent = /(\d{1,3})\s*%/.exec(progressText[0]);
    if (!percent || Number(percent[1]) < 100) return 'upload_progress:' + progressText[0].replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  const bar = scan('[role="progressbar"],progress').find(visible);
  if (bar) return 'progressbar';
  if (hardOnly) return '';
  const statuses = scan('[role="status"],[aria-busy="true"]').filter(visible);
  for (const el of statuses) {
    const label = String((el.getAttribute && el.getAttribute('aria-label')) || '') + ' ' + String(el.innerText || el.textContent || '');
    if (/Loading|Đang tải|Uploading|Processing|Đang xử lý|Đang mã hóa/i.test(label)) return 'status_loading';
    const s = getStyle(el);
    if (s && s.animationName && s.animationName !== 'none') return 'status_spinner';
  }
  const tiny = scan('*').some(el => {
    if (!visible(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width > 24 || r.height > 24) return false;
    const s = getStyle(el);
    return !!(s && s.animationName && s.animationName !== 'none');
  });
  if (tiny) return 'animated_spinner';
  return '';
}

function chooseReupReel(reels) {
  const list = Array.isArray(reels) ? reels.filter(Boolean) : [];
  if (!list.length) return null;
  const newest = list[0];
  const original = list[list.length - 1];
  const newestSec = parseDurationSeconds(newest.durationText);
  const originalSec = parseDurationSeconds(original.durationText);
  if (list.length === 1 || !newestSec || !originalSec) {
    return {chosen: newest, mode: 'newest', newestSec, originalSec, cutSec: 0, cutRatio: 0};
  }
  const cutSec = originalSec - newestSec;
  const restart = cutSec > originalSec * 0.25;
  return {
    chosen: restart ? original : newest,
    mode: restart ? 'restart_from_original' : 'newest',
    newestSec,
    originalSec,
    cutSec,
    cutRatio: originalSec > 0 ? cutSec / originalSec : 0,
  };
}

function computeReupTrimDrag({track, left, right, duration, headSec, tailSec}) {
  const pxPerSec = track.w / duration;
  const trackStart = track.x;
  const trackEnd = track.x + track.w;
  const targetHeadSec = Math.max(0, Math.min(headSec, Math.max(0, duration - 1)));
  const targetTailSec = Math.max(0, Math.min(tailSec, Math.max(0, duration - targetHeadSec - 1)));
  const targetStartX = trackStart + targetHeadSec * pxPerSec;
  const targetEndX = trackEnd - targetTailSec * pxPerSec;
  return {
    pxPerSec,
    initialHeadSec: (left.x + left.w - trackStart) / pxPerSec,
    initialTailSec: (trackEnd - right.x) / pxPerSec,
    targetHeadSec,
    targetTailSec,
    targetStartX,
    targetEndX,
    leftDx: targetStartX - (left.x + left.w),
    rightDx: targetEndX - right.x,
  };
}

function buildReupReelTasks({viaRows, storyRows, profiles = null}) {
  missingColumns(storyRows, ['STT'], 'Story');
  const storyByStt = new Map();
  for (const row of storyRows || []) {
    const stt = trimmed(row.STT);
    if (stt && !storyByStt.has(stt)) storyByStt.set(stt, row);
  }
  const stats = {
    viaRowsFetched: (viaRows || []).length,
    rowsAfterStatusFilter: 0,
    storyRowsFetched: (storyRows || []).length,
    storyRowsMapSize: storyByStt.size,
    profilesProvided: !!profiles,
  };
  const tasks = [];
  const errors = [];
  const skipped = [];
  const doneKey = normalizeNameKey('Đang làm');
  for (const row of viaRows || []) {
    if (normalizeNameKey(trimmed(row.Status)) !== doneKey) continue;
    stats.rowsAfterStatusFilter += 1;
    const via = trimmed(row.Via);
    const pageId = trimmed(row['Id page']);
    const pageName = trimmed(row['Name page']);
    const idStory = trimmed(row['Id Story']);
    const base = {via, pageId, pageName, sheetRow: row.sheetRow ?? null, stt: trimmed(row.STT), idStory};
    if (!via || !pageId || !pageName || !idStory) {
      const missing = [];
      if (!via) missing.push('Via');
      if (!pageId) missing.push('Id page');
      if (!pageName) missing.push('Name page');
      if (!idStory) missing.push('Id Story');
      skipped.push({...base, code: 'reup_fields_missing', message: 'Missing Via fields: ' + missing.join(', ')});
      continue;
    }
    const story = storyByStt.get(idStory);
    if (!story) {
      skipped.push({...base, code: 'story_not_found', message: 'Story ' + idStory + ' not found for Page ' + pageName});
      continue;
    }
    let profile = null;
    if (profiles) {
      profile = matchViaProfile(via, profiles);
      if (!profile.ok) {
        skipped.push({...base, code: profile.code, message: profile.message});
        continue;
      }
    }
    tasks.push({
      ...base,
      viaKey: normalizeNameKey(via),
      profileId: profile?.profile?.id ?? null,
      profileName: profile?.profileName ?? null,
      storyStt: trimmed(story.STT),
    });
  }
  const groups = [];
  const groupMap = new Map();
  for (const task of tasks) {
    let group = groupMap.get(task.viaKey);
    if (!group) {
      group = {via: task.via, viaKey: task.viaKey, profileId: task.profileId, profileName: task.profileName, taskCount: 0};
      groupMap.set(task.viaKey, group);
      groups.push(group);
    }
    group.taskCount += 1;
  }
  const viaOrder = new Map(groups.map((group, index) => [group.viaKey, index]));
  tasks.sort((left, right) => viaOrder.get(left.viaKey) - viaOrder.get(right.viaKey));
  return {tasks, groups, errors, skipped, stats};
}

async function planReupReel({conversation, runDir, viaCsv = null, storyCsv = null, profilesJson = null}) {
  const {profile, settings} = await updateSettings(conversation, '{}', {reveal: true});
  const sheetMatch = GOOGLE_SHEET.exec(settings?.excel || '');
  if (!sheetMatch) throw new Error('Missing or invalid excel setting');
  const viaTextInput = viaCsv ? fs.readFileSync(path.resolve(viaCsv), 'utf8') : null;
  const storyTextInput = storyCsv ? fs.readFileSync(path.resolve(storyCsv), 'utf8') : null;
  const [viaText, storyText] = await Promise.all([
    viaTextInput != null ? Promise.resolve(viaTextInput) : fetchSheetCsvFresh(sheetMatch[1], 'Via'),
    storyTextInput != null ? Promise.resolve(storyTextInput) : fetchSheetCsvFresh(sheetMatch[1], 'Story', 'select A,E'),
  ]);
  const viaRows = parseViaCsvRows(viaText);
  const storyRows = csvToObjects(storyText);
  let profiles = null;
  if (profilesJson) profiles = profileListFromJson(JSON.parse(fs.readFileSync(path.resolve(profilesJson), 'utf8')), 'profiles JSON');
  const built = buildReupReelTasks({viaRows, storyRows, profiles});
  const planId = new Date().toISOString() + '-' + crypto.randomBytes(4).toString('hex');
  const plan = {
    schema: 'tool_mate_reup_plan',
    version: 1,
    planId,
    createdAt: new Date().toISOString(),
    profile,
    sheetId: sheetMatch[1],
    viaSheet: 'Via',
    storySheet: 'Story',
    profilesMatched: !!profiles,
    tasks: built.tasks,
    groups: built.groups,
    errors: built.errors,
    skipped: built.skipped,
    stats: built.stats,
  };
  const dir = ensureRunDirectory(runDir);
  const planPath = path.join(dir, REUP_PLAN_FILE);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n');
  return {ok: true, profile, planId, runDir: dir, planPath, taskCount: plan.tasks.length, groups: plan.groups, errors: plan.errors, skipped: plan.skipped, stats: plan.stats, tasks: plan.tasks};
}

function reupResultSummary(result, plan = {}) {
  const lines = ['**Kết quả /tool-mate: reup-reel**', '| Page | Via | STT | Kết quả |', '|---|---|---|---|'];
  const results = result?.results || [];
  const noReels = result?.noReels || [];
  const errors = result?.errors || [];
  const skipped = [...(result?.skipped || plan.skipped || []), ...(plan.errors || [])];
  for (const item of results) {
    if (!item || item.ok === false) continue;
    const trim = item.trim || {};
    const crop = item.crop || {};
    const details = ['✅ Đã reup'];
    if (item.reel?.durationText) details.push('Reel ' + item.reel.durationText);
    if (item.reel && item.reel.views != null) details.push(item.reel.views + ' views');
    if (trim.finalSec != null) {
      if (trim.actualHeadSec != null && trim.actualTailSec != null) details.push(trim.finalSec + 's (cắt đầu ' + trim.actualHeadSec + 's, đuôi ' + trim.actualTailSec + 's)');
      else if (trim.initialSec != null) details.push(trim.initialSec + 's→' + trim.finalSec + 's');
    }
    if (crop.noCrop || crop.inch === 0) details.push('không crop');
    else if (crop.corner) details.push('crop ' + crop.corner + ' ' + crop.inch + 'in');
    lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ${tableCell(details.join(' · '), 160)} |`);
  }
  for (const item of noReels) {
    lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ⏭️ ${tableCell(item.message || ('Page ' + (item.pageName || '') + ' chưa có thước phim nào'), 150)} |`);
  }
  for (const item of skipped) {
    lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ⏭️ ${tableCell(item.message || item.error || 'Không đủ điều kiện', 140)} |`);
  }
  for (const item of errors) {
    lines.push(`| ${tableCell(item.pageName || item.pageId || '?')} | ${tableCell(item.via)} | ${tableCell(item.idStory || item.stt || '?', 30)} | ❌ ${tableCell(friendlyErrorMessage(item, 'Lỗi khi reup Reel'), 160)} |`);
  }
  const total = result?.taskCount ?? (results.length + noReels.length + errors.length);
  lines.push('');
  lines.push(`Tổng: Đã reup ${results.length}/${total} · Chưa có reel: ${noReels.length} · Lỗi: ${errors.length}${skipped.length ? ' · Bỏ qua: ' + skipped.length : ''}`);
  const stops = Array.isArray(result?.viaStops) && result.viaStops.length ? result.viaStops : (result?.stopped ? [result.stopped] : []);
  for (const stop of stops) {
    if (!stop) continue;
    if (stop.reason === 'repeated_error') {
      const reason = friendlyErrorMessage({code: stop.code, error: stop.message}, 'Lỗi lặp lại');
      lines.push(`Đã dừng: lỗi lặp lại lần 2 tại ${stop.pageName || '-'} — ${tableCell(reason, 120)}`);
    }
    else if (stop.reason === 'checkpoint') lines.push(`Đã dừng: Facebook yêu cầu xác minh tại ${stop.pageName || '-'} — giữ profile mở cho người dùng xử lý.`);
    else if (stop.reason === 'uncertain_after_click') lines.push(`Đã dừng: chưa xác nhận sau khi bấm Đăng tại ${stop.pageName || '-'} — kiểm tra thủ công trước khi chạy lại.`);
    else {
      const reason = stop.message ? friendlyErrorMessage({code: stop.code, error: stop.message}, '') : '';
      lines.push(`Đã dừng tại ${stop.pageName || '-'}${reason ? ' — ' + tableCell(reason, 120) : ''}.`);
    }
  }
  lines.push(...suspendSummaryLines(result));
  return lines.join('\n');
}

async function runReupFlow(tasks, port, options = {}) {
  const initial = {taskCount: (tasks || []).length, results: [], errors: [], noReels: [], stopped: null, completedAt: null, jsDialogs: []};
  if (!tasks || !tasks.length) return initial;
  const {client, target, evaluate, waitFor, clickMatch, locator, pressEscape, assertNotCheckpoint} = await createPageDriver(port, options.tabUrlPart || '');
  const VIS = `const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };`;
  const jsDialogs = [];
  client.on('Page.javascriptDialogOpening', params => {
    jsDialogs.push({type: params.type || '', message: String(params.message || '').slice(0, 300), at: new Date().toISOString()});
    client.call('Page.handleJavaScriptDialog', {accept: true}).catch(() => {});
  });
  await client.call('Page.enable').catch(() => {});
  await client.call('Page.bringToFront').catch(() => {});
  const fail = (code, message, extra = {}) => Object.assign(new Error(message), {code, ...extra});
  const pacing = {
    actionMinMs: Number(RULES.reupActionPauseMinMs),
    actionMaxMs: Number(RULES.reupActionPauseMaxMs),
    finalMinMs: Number(RULES.reupFinalReviewMinMs),
    finalMaxMs: Number(RULES.reupFinalReviewMaxMs),
    pageMinMs: Number(RULES.reupPageCooldownMinMs),
    pageMaxMs: Number(RULES.reupPageCooldownMaxMs),
  };
  const pauseAction = () => sleep(randomBetween(pacing.actionMinMs, pacing.actionMaxMs));
  const pauseFinalReview = () => sleep(randomBetween(pacing.finalMinMs, pacing.finalMaxMs));
  const pausePageCooldown = () => sleep(randomBetween(pacing.pageMinMs, pacing.pageMaxMs));
  const debug = (...args) => {
    if (!process.env.FB_TOOL_REUP_DEBUG) return;
    process.stderr.write('[reup] ' + args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ') + '\n');
  };
  const round1 = value => Math.round(value * 10) / 10;
  const round2 = value => Math.round(value * 100) / 100;
  const clickPoint = async (x, y) => {
    await client.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, button: 'none'});
    await sleep(35 + Math.floor(Math.random() * 40));
    await client.call('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1});
    await sleep(45 + Math.floor(Math.random() * 40));
    await client.call('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0});
  };
  const dragPoint = async (sx, sy, ex, ey, steps = 10) => {
    await client.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x: sx, y: sy, button: 'none'});
    await sleep(45);
    await client.call('Input.dispatchMouseEvent', {type: 'mousePressed', x: sx, y: sy, button: 'left', clickCount: 1, buttons: 1});
    await sleep(55);
    for (let i = 1; i <= steps; i += 1) {
      const x = sx + (ex - sx) * i / steps;
      const y = sy + (ey - sy) * i / steps;
      await client.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, button: 'left', buttons: 1});
      await sleep(14 + Math.floor(Math.random() * 10));
    }
    await sleep(40);
    await client.call('Input.dispatchMouseEvent', {type: 'mouseReleased', x: ex, y: ey, button: 'left', buttons: 0, clickCount: 1});
  };

  const assertPageSafe = async step => {
    const info = await evaluate(`({url: location.href, text: (document.body && document.body.innerText || '').slice(0, 5000)})`);
    if (isCheckpointPage(info?.url, info?.text)) throw fail('CHECKPOINT', 'Checkpoint/security verification detected at ' + step);
  };

  const waitStage = async (name, expression, timeoutMs, code, intervalMs = 50) => {
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      try {
        last = await evaluate(`(() => { try { return (${expression}); } catch (error) { return {ok: false, error: String((error && error.message) || error)}; } })()`);
        if (last && last.ok) return last;
      } catch (error) {
        if (error.code === 'CHECKPOINT') throw error;
        last = {ok: false, error: String(error.message || error)};
      }
      await sleep(intervalMs);
    }
    try { await assertPageSafe(name); } catch (error) { if (error.code === 'CHECKPOINT') throw error; }
    throw fail(code, 'Timeout waiting for ' + name + ': ' + JSON.stringify(last).slice(0, 400));
  };

  const navigate = async url => {
    let result = await client.call('Page.navigate', {url}).catch(error => ({errorText: String(error.message || error)}));
    await sleep(100);
    if (result?.errorText && /ERR_ABORTED/i.test(result.errorText)) {
      await sleep(250);
      result = await client.call('Page.navigate', {url}).catch(error => ({errorText: String(error.message || error)}));
      await sleep(100);
    }
    return result;
  };

  const dismissTutorial = async () => {
    const hit = await evaluate(`(() => { ${VIS}
      const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /^\s*(?:Choose your clip using the transcript|Chọn (?:đoạn )?clip|bản ghi lời thoại|bản chép lời)/i.test(d.innerText || ''));
      if (!dlg) return {ok: false};
      const b = [...dlg.querySelectorAll('button,[role="button"]')].filter(visible).find(e => /^(?:Next|Tiếp)$/i.test((e.innerText || e.textContent || '').trim()));
      if (!b) return {ok: false};
      const r = b.getBoundingClientRect();
      return {ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2};
    })()`);
    if (!hit.ok) return false;
    await pauseAction();
    await clickPoint(hit.x, hit.y);
    await sleep(180);
    return true;
  };

  const clickDialogButton = async (name, scopeSource, labelSource, code, timeoutMs = 15000) => {
    const buttonExpr = `(() => { ${VIS}
      const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => ${scopeSource}.test(d.innerText || ''));
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll('button,[role="button"]')].filter(visible).filter(e => ${labelSource}.test((e.innerText || e.textContent || '').trim()));
      const b = btns.find(e => !(e.getAttribute('aria-disabled') === 'true' || e.disabled === true));
      return b || null;
    })()`;
    await pauseAction();
    const hit = await waitStage(name, domPointExpression(buttonExpr, true), timeoutMs, code, 50);
    await clickPoint(hit.x, hit.y);
    debug('cdp clickDialogButton', name, hit);
    return {...hit, text: hit.label, clicked: true};
  };

  const readReelsTable = () => evaluate(`(() => { ${VIS}
    const resolveReupTableColumns = ${resolveReupTableColumns.toString()};
    const parseReupDurationText = ${parseReupDurationText.toString()};
    const clean = value => String(value == null ? '' : value).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[đĐ]/g, 'd').replace(/[\\u200b\\u00a0]/g, ' ').replace(/[^a-zA-Z0-9]+/g, ' ').replace(/\\s+/g, ' ').trim().toLowerCase();
    const cellText = cell => String(cell && (cell.innerText || cell.textContent) || '').replace(/\\s+/g, ' ').trim();
    const rows = [...document.querySelectorAll('[role="row"]')];
    const headerRow = rows.find(r => r.querySelector('[role="columnheader"]'));
    if (!headerRow) return {ok: false, reason: 'no_header', text: (document.body && document.body.innerText || '').slice(0, 600)};
    const headers = [...headerRow.querySelectorAll('[role="columnheader"]')].map(h => cellText(h));
    const columns = resolveReupTableColumns(headers);
    const dataRows = rows.filter(r => r !== headerRow && r.querySelectorAll('[role="gridcell"],[role="cell"]').length > 0);
    if (columns.views < 0) return {ok: false, reason: 'no_views_header', headers, columns, dataRowsCount: dataRows.length, text: (document.body && document.body.innerText || '').slice(0, 600)};
    const parseRow = r => {
      const cells = [...r.querySelectorAll('[role="gridcell"],[role="cell"]')];
      const typeIdx = Number.isInteger(columns.type) && columns.type >= 0 ? columns.type : -1;
      let isReel = false;
      if (typeIdx >= 0 && cells[typeIdx]) {
        const typeKey = clean(cellText(cells[typeIdx]));
        isReel = /(?:^|\\s)(?:reels?|thuoc phim)(?:\\s|$)/.test(typeKey);
      } else {
        isReel = [...r.querySelectorAll('*')].some(el => {
          const t = clean(el.textContent);
          return t && t.length < 30 && (t === 'reel' || t === 'reels' || t === 'thuoc phim');
        });
      }
      if (!isReel) return null;
      let postId = null;
      const cb = r.querySelector('input[type="checkbox"][aria-label]');
      if (cb) {
        const m = /(\\d{6,})/.exec(cb.getAttribute('aria-label') || '');
        if (m) postId = m[1];
      }
      if (!postId) {
        const holder = [...r.querySelectorAll('[data-surface]')].find(el => /FB_PAGE_POST:|POST:/i.test(el.getAttribute('data-surface') || ''));
        const m = holder ? /(\\d{8,})/.exec(holder.getAttribute('data-surface') || '') : null;
        if (m) postId = m[1];
      }
      if (!postId) return null;
      const titleIdx = Number.isInteger(columns.title) && columns.title >= 0 ? columns.title : 1;
      const dateIdx = Number.isInteger(columns.date) && columns.date >= 0 ? columns.date : 2;
      const viewsRaw = cellText(cells[columns.views]);
      const titleText = cellText(cells[titleIdx]).slice(0, 200);
      const dateText = cellText(cells[dateIdx]).slice(0, 80);
      let durationText = parseReupDurationText(titleText);
      if (!durationText) {
        const skip = new Set([columns.views, titleIdx, dateIdx].filter(index => Number.isInteger(index) && index >= 0));
        for (let index = 0; index < cells.length; index += 1) {
          if (skip.has(index)) continue;
          durationText = parseReupDurationText(cellText(cells[index]));
          if (durationText) break;
        }
      }
      return {postId, viewsRaw, titleText, dateText, durationText, rowIndex: dataRows.indexOf(r)};
    };
    const reels = [];
    for (const r of dataRows) {
      const parsed = parseRow(r);
      if (parsed) reels.push(parsed);
    }
    return {ok: true, headers, columns, viewsIdx: columns.views, totalRows: dataRows.length, reels};
  })()`);

  const pageLooksEmpty = () => evaluate(`(() => {
    const text = (document.body && document.body.innerText || '').replace(/\\s+/g, ' ');
    const m = text.match(/(?:No posts(?: to (?:show|display))?|You haven['’]t published[^.]{0,80}|Nothing (?:has been )?published|No reels(?: yet)?|No activity in (?:this|the selected) date range|Please select (?:a )?different date range|Chưa có bài (?:đăng|viết) nào|Không có bài (?:đăng|viết) nào|Chưa xuất bản[^.]{0,80}|Không có thước phim nào|Chưa có thước phim nào|Không có hoạt động nào trong khoảng ngày này|Vui lòng chọn khoảng ngày khác)/i);
    return {ok: !!m, match: m ? m[0] : null};
  })()`);

  const readReelsWithCounts = async () => {
    const table = await readReelsTable();
    if (!table.ok) return table;
    return {...table, reels: table.reels.map(reel => ({...reel, views: parseViewCount(reel.viewsRaw)}))};
  };

  const loadReelsForPage = async task => {
    const end = Date.now() + 45000;
    let headerSeenAt = null;
    let last = null;
    while (Date.now() < end) {
      await assertPageSafe('published posts ' + task.pageName);
      const table = await readReelsWithCounts();
      if (!table.ok && table.reason === 'no_views_header' && table.dataRowsCount > 0) {
        throw fail('REUP_TABLE_LAYOUT_UNSUPPORTED', 'Business Suite table layout missing Views column for ' + task.pageName + ': ' + JSON.stringify({headers: table.headers, columns: table.columns}).slice(0, 300));
      }
      if (table.ok) {
        if (table.reels.length) return {kind: 'reels', table};
        if (table.totalRows > 0) {
          if (headerSeenAt == null) headerSeenAt = Date.now();
          if (Date.now() - headerSeenAt >= 700) {
            const again = await readReelsWithCounts();
            if (again.ok && again.reels.length) return {kind: 'reels', table: again};
            return {kind: 'none', table: again.ok ? again : table};
          }
        } else {
          const empty = await pageLooksEmpty();
          if (empty.ok) {
            await sleep(500);
            const again = await readReelsWithCounts();
            if (again.ok && again.reels.length) return {kind: 'reels', table: again};
            return {kind: 'none', table: again.ok ? again : null, emptyText: empty.match};
          }
        }
        last = table;
      } else {
        const empty = await pageLooksEmpty();
        if (empty.ok) {
          await sleep(500);
          const again = await readReelsWithCounts();
          if (again.ok && again.reels.length) return {kind: 'reels', table: again};
          return {kind: 'none', table: again.ok ? again : null, emptyText: empty.match};
        }
        last = table;
      }
      await sleep(120);
    }
    if (last && last.ok && last.totalRows > 0 && !last.reels.length) return {kind: 'none', table: last};
    throw fail('REUP_LIST_NOT_READY', 'Published posts list did not load for ' + task.pageName + ': ' + JSON.stringify(last).slice(0, 300));
  };

  const closeReupEditor = async () => {
    const dialogPattern = `/Create video|Tạo video|Tạo thước phim|Tạo Reel|Publish video|Xuất bản video|Đăng video|Đăng thước phim|Xuất bản thước phim|Review and publish|Xem lại và xuất bản|Đăng video|Đăng thước phim|Xuất bản thước phim|Review and publish|Xem lại và xuất bản/i`;
    try {
      const anyOpenExpr = `(() => { ${VIS} return [...document.querySelectorAll('[role="dialog"]')].filter(visible).some(d => ${dialogPattern}.test(d.innerText || '')); })()`;
      if (!(await evaluate(anyOpenExpr))) return;
      const closeExpr = `(() => { ${VIS}
        const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => ${dialogPattern}.test(d.innerText || ''));
        if (!dlg) return {ok: false};
        const b = [...dlg.querySelectorAll('button,[role="button"]')].filter(visible).find(e => /^(?:Close|Đóng)(?:\\s|$)/i.test((e.innerText || e.textContent || '').trim()));
        if (!b) return {ok: false};
        const r = b.getBoundingClientRect();
        return {ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2};
      })()`;
      const closeBtn = await evaluate(closeExpr);
      if (closeBtn.ok) {
        await clickPoint(closeBtn.x, closeBtn.y);
        await sleep(250);
        if (await evaluate(anyOpenExpr)) {
          // Layout shift can move the close button after the first click; re-locate it and click again with real CDP input.
          const retryExpr = `(() => { ${VIS}
            const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => ${dialogPattern}.test(d.innerText || ''));
            if (!dlg) return null;
            return [...dlg.querySelectorAll('button,[role="button"]')].filter(visible).find(e => /^(?:Close|Đóng)(?:\\s|$)/i.test((e.innerText || e.textContent || '').trim())) || null;
          })()`;
          try {
            const retryHit = await waitStage('close editor retry', domPointExpression(retryExpr, true), 2000, 'REUP_EDITOR_NOT_CLOSED', 80);
            await clickPoint(retryHit.x, retryHit.y);
            await sleep(250);
          } catch { /* best-effort cleanup */ }
        }
      }
      const confirmExpr = `(() => { ${VIS}
        const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Confirm editor exit|exit the editor|Xác nhận thoát|thoát (?:công cụ|trình) chỉnh sửa|Bạn có chắc.*thoát/i.test(d.innerText || ''));
        if (!dlg) return {ok: false};
        const b = [...dlg.querySelectorAll('button,[role="button"]')].filter(visible).find(e => /^(?:Exit editor|Thoát(?: công cụ| trình)? chỉnh sửa|Thoát|Rời khỏi)$/i.test((e.innerText || e.textContent || '').trim()));
        if (!b) return {ok: false, text: (dlg.innerText || '').slice(0, 200)};
        const r = b.getBoundingClientRect();
        return {ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2};
      })()`;
      const confirm = await evaluate(confirmExpr);
      if (confirm.ok) {
        await clickPoint(confirm.x, confirm.y);
        await sleep(300);
        const confirmStill = await evaluate(`(() => { ${VIS} return [...document.querySelectorAll('[role="dialog"]')].filter(visible).some(d => /Xác nhận thoát|Confirm editor exit|exit the editor/i.test(d.innerText || '')); })()`);
        if (confirmStill) {
          const confirmBtnExpr = `(() => { ${VIS}
            const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Confirm editor exit|exit the editor|Xác nhận thoát|thoát (?:công cụ|trình) chỉnh sửa|Bạn có chắc.*thoát/i.test(d.innerText || ''));
            if (!dlg) return null;
            return [...dlg.querySelectorAll('button,[role="button"]')].filter(visible).find(e => /^(?:Exit editor|Thoát(?: công cụ| trình)? chỉnh sửa|Thoát|Rời khỏi)$/i.test((e.innerText || e.textContent || '').trim())) || null;
          })()`;
          try {
            const retryHit = await waitStage('confirm editor exit retry', domPointExpression(confirmBtnExpr, true), 2000, 'REUP_EDITOR_NOT_CLOSED', 80);
            await clickPoint(retryHit.x, retryHit.y);
            await sleep(300);
          } catch { /* best-effort cleanup */ }
        }
      } else {
        debug('closeReupEditor confirm not found', confirm);
      }
      if (await evaluate(anyOpenExpr)) {
        await pressEscape().catch(() => {});
        await sleep(150);
      }
    } catch { /* best-effort cleanup */ }
  };

  const readTrimState = () => evaluate(`(() => { ${VIS}
    const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Create video|Tạo video|Tạo thước phim|Tạo Reel/i.test(d.innerText || ''));
    if (!dlg) return {ok: false, reason: 'no_dialog'};
    const cols = [...dlg.querySelectorAll('*')].filter(visible).filter(e => getComputedStyle(e).cursor === 'col-resize');
    const outer = cols.filter(e => { const r = e.getBoundingClientRect(); return r.width >= 8 && r.height >= 16; }).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
    if (outer.length < 2) return {ok: false, reason: 'handles_missing', count: outer.length};
    const rectOf = e => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2}; };
    const left = rectOf(outer[0]);
    const right = rectOf(outer[outer.length - 1]);
    const trackEl = outer[0].parentElement && outer[0].parentElement.parentElement;
    if (!trackEl) return {ok: false, reason: 'track_missing'};
    const track = rectOf(trackEl);
    const video = [...dlg.querySelectorAll('video')].find(visible);
    const duration = video && Number.isFinite(video.duration) ? video.duration : null;
    const readyState = video ? video.readyState : 0;
    const pxPerSec = duration && track.w > 0 ? track.w / duration : null;
    const selectedSec = pxPerSec ? (right.x - (left.x + left.w)) / pxPerSec : null;
    return {ok: !!(duration && pxPerSec && selectedSec != null && selectedSec > 1 && readyState >= 1), left, right, track, duration, readyState, pxPerSec, selectedSec};
  })()`);

  const readPublishState = () => evaluate(`(() => { ${VIS}
    const clean = value => String(value == null ? '' : value).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[đĐ]/g, 'd').replace(/\\s+/g, ' ').trim().toLowerCase();
    const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
    const dlg = dlgs.find(d => /Publish video|Xuất bản video|Đăng video|Review and publish|Xem lại và xuất bản|Publish reels|Publish both|Đăng thước phim|Xuất bản thước phim|Đăng cả hai/i.test(d.innerText || ''));
    if (!dlg) return {ok: false, reason: 'no_dialog'};
    const publishRe = /^(?:publish reels?|publish|dang thuoc phim|xuat ban thuoc phim|dang video ngan|xuat ban video ngan|dang reel|xuat ban reel|dang|xuat ban)$/;
    const bothRe = /^(?:publish both|dang ca hai|xuat ban ca hai|xuat ban ca hai thuoc phim)$/;
    const buttonEls = [...dlg.querySelectorAll('button,[role="button"]')].filter(visible);
    const labelOf = e => (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim();
    const isDisabled = e => e.getAttribute('aria-disabled') === 'true' || e.disabled === true;
    const publishTarget = buttonEls.find(e => publishRe.test(clean(labelOf(e))) && !/both|ca hai/.test(clean(labelOf(e))) && !isDisabled(e)) || buttonEls.find(e => publishRe.test(clean(labelOf(e))) && !/both|ca hai/.test(clean(labelOf(e))));
    if (publishTarget) { try { publishTarget.scrollIntoView({block: 'center', inline: 'center'}); } catch (error) {} }
    const boxes = [...dlg.querySelectorAll('input[type="checkbox"]')].filter(visible).filter(e => e.getAttribute('role') !== 'switch').map((e, i) => {
      const r = e.getBoundingClientRect();
      const wrap = e.closest('label') || e.parentElement;
      const label = ((wrap && wrap.innerText) || '').replace(/\\s+/g, ' ').trim();
      return {i, checked: !!e.checked, label, cleanLabel: clean(label), x: r.x + r.width / 2, y: r.y + r.height / 2};
    });
    let reels = boxes.find(b => /^(?:reels?|thuoc phim)\\b/.test(b.cleanLabel)) || null;
    let stories = boxes.find(b => /^(?:stories|tin)\\b/.test(b.cleanLabel)) || null;
    if (!reels) reels = boxes[0] || null;
    if (!stories) stories = boxes.find(b => b !== reels) || null;
    const btns = buttonEls.map(e => {
      const r = e.getBoundingClientRect();
      const text = labelOf(e);
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const style = getComputedStyle(e);
      const dimmed = style.pointerEvents === 'none' || Number(style.opacity == null ? 1 : style.opacity) < 0.35;
      const hittable = !!(hit && (hit === e || e.contains(hit) || hit.contains(e)));
      return {text, cleanText: clean(text), disabled: isDisabled(e), x: cx, y: cy, hittable, clickable: !dimmed && r.width > 0 && r.height > 0};
    });
    const candidates = btns.filter(b => publishRe.test(b.cleanText) && !/both|ca hai/.test(b.cleanText));
    const publish = candidates.find(b => !b.disabled) || candidates[0] || null;
    const bothBtn = btns.find(b => bothRe.test(b.cleanText)) || null;
    return {ok: true, reels, stories, publish, bothBtn, boxes, text: (dlg.innerText || '').replace(/\\s+/g, ' ').slice(0, 600)};
  })()`);

  const setPublishBoxByClick = async (kind, wanted) => {
    const before = await readPublishState();
    const box = before && kind === 'reels' ? before.reels : before.stories;
    if (!box) return {ok: false, reason: 'box_missing'};
    if (!!box.checked === wanted) return {ok: true, changed: false, checked: !!box.checked};
    await clickPoint(box.x, box.y);
    await sleep(200);
    let after = await readPublishState();
    let now = kind === 'reels' ? after.reels : after.stories;
    if (now && !!now.checked === wanted) return {ok: true, changed: true, checked: !!now.checked};
    const labelExpr = `(() => { ${VIS}
      const clean = value => String(value == null ? '' : value).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[đĐ]/g, 'd').replace(/\\s+/g, ' ').trim().toLowerCase();
      const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Publish video|Xuất bản video|Đăng video|Review and publish|Xem lại và xuất bản|Publish reels|Publish both|Đăng thước phim|Xuất bản thước phim|Đăng cả hai/i.test(d.innerText || ''));
      if (!dlg) return null;
      const boxes = [...dlg.querySelectorAll('input[type="checkbox"]')].filter(visible).filter(e => e.getAttribute('role') !== 'switch');
      const target = boxes.find(e => { const wrap = e.closest('label') || e.parentElement; const t = clean((wrap && wrap.innerText) || ''); return ${JSON.stringify(kind)} === 'reels' ? /^(?:reels?|thuoc phim)\\b/.test(t) : /^(?:stories|tin)\\b/.test(t); }) || boxes[${JSON.stringify(kind)} === 'reels' ? 0 : 1];
      return target ? (target.closest('label') || target.parentElement || target) : null;
    })()`;
    try {
      const hit = await waitStage('publish ' + kind + ' checkbox label', domPointExpression(labelExpr, true), 3000, 'REUP_PUBLISH_BOX_MISSING', 80);
      await clickPoint(hit.x, hit.y);
      await sleep(200);
    } catch { /* state below reports whether the box changed */ }
    after = await readPublishState();
    now = kind === 'reels' ? after.reels : after.stories;
    return {ok: !!(now && !!now.checked === wanted), changed: true, checked: now ? !!now.checked : null};
  };

  const clickPublishDom = () => evaluate(`(() => { ${VIS}
    const clean = value => String(value == null ? '' : value).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[đĐ]/g, 'd').replace(/\\s+/g, ' ').trim().toLowerCase();
    const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Publish video|Xuất bản video|Đăng video|Review and publish|Xem lại và xuất bản|Publish reels|Publish both|Đăng thước phim|Xuất bản thước phim|Đăng cả hai/i.test(d.innerText || ''));
    if (!dlg) return false;
    const publishRe = /^(?:publish reels?|publish|dang thuoc phim|xuat ban thuoc phim|dang video ngan|xuat ban video ngan|dang reel|xuat ban reel|dang|xuat ban)$/;
    const btn = [...dlg.querySelectorAll('button,[role="button"]')].filter(visible).find(e => publishRe.test(clean((e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim())) && !(e.getAttribute('aria-disabled') === 'true' || e.disabled === true));
    if (!btn) return false;
    try { btn.scrollIntoView({block: 'center', inline: 'center'}); } catch (error) {}
    btn.click();
    return true;
  })()`);

  const runOneReel = async (task, chosen, candidates, submission, selection = null) => {
    const startedAt = Date.now();
    const menuButtonExpr = `(() => { ${VIS}
      const id = ${JSON.stringify(chosen.postId)};
      const rows = [...document.querySelectorAll('[role="row"]')];
      const row = rows.find(r => [...r.querySelectorAll('input[type="checkbox"][aria-label]')].some(cb => (cb.getAttribute('aria-label') || '').includes(id)) || [...r.querySelectorAll('[data-surface]')].some(el => (el.getAttribute('data-surface') || '').includes(id)));
      if (!row) return {ok: false, reason: 'row_not_found'};
      const btn = [...row.querySelectorAll('[role="button"],button')].filter(visible).find(e => e.getAttribute('aria-haspopup') === 'menu') || [...row.querySelectorAll('[role="button"],button')].filter(visible).find(e => /Open Dropdown|Mở menu thả xuống|Mở danh sách|Mở hộp thoại/i.test(((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '')).trim()));
      if (!btn) return {ok: false, reason: 'menu_button_not_found'};
      btn.scrollIntoView({block: 'center', inline: 'center'});
      const r = btn.getBoundingClientRect();
      return {ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2};
    })()`;
    const createMenuExpr = `(() => { ${VIS}
      const items = [...document.querySelectorAll('[role="menuitem"],[role="button"],a')].filter(visible).filter(e => /^(?:Create|Tạo)$/i.test((e.innerText || e.textContent || '').trim()));
      if (!items.length) return {ok: false};
      const el = items.find(e => e.getAttribute('role') === 'menuitem') || items.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
      const r = el.getBoundingClientRect();
      return {ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2};
    })()`;
    const submenuExpr = `(() => { ${VIS}
      const els = [...document.querySelectorAll('[role="menuitem"]')].filter(visible).filter(e => /^(?:Create reel|Create Reel|Tạo thước phim|Tạo Reel|Tạo video ngắn)$/i.test((e.innerText || e.textContent || '').trim()));
      if (!els.length) return {ok: false};
      const el = els[els.length - 1];
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!(hit && (hit === el || el.contains(hit) || hit.contains(el)))) return {ok: false, reason: 'not_hittable'};
      return {ok: true, x, y, text: (el.innerText || '').trim()};
    })()`;
    const openCreateEditor = async label => {
      let createItem = null;
      let lastMenuError = null;
      for (let attempt = 1; attempt <= 3 && !createItem; attempt += 1) {
        try {
          if (attempt > 1) await pressEscape().catch(() => {});
          if (attempt > 1) await sleep(150);
          const menuBtn = await waitStage('row menu button ' + task.pageName, menuButtonExpr, attempt === 1 ? 12000 : 4000, 'REUP_MENU_BUTTON_NOT_FOUND');
          await pauseAction();
          await clickPoint(menuBtn.x, menuBtn.y);
          try {
            createItem = await waitStage('Create menu item', createMenuExpr, attempt === 1 ? 3000 : 4500, 'REUP_MENU_NOT_FOUND', 50);
          } catch (error) {
            if (error.code === 'CHECKPOINT') throw error;
            lastMenuError = error;
            if (attempt >= 2) {
              // Re-locate and retry with real CDP mouse input when the first click missed (layout shift).
              const retryMenuExpr = `(() => { ${VIS}
                const id = ${JSON.stringify(chosen.postId)};
                const rows = [...document.querySelectorAll('[role="row"]')];
                const row = rows.find(r => [...r.querySelectorAll('input[type="checkbox"][aria-label]')].some(cb => (cb.getAttribute('aria-label') || '').includes(id)) || [...r.querySelectorAll('[data-surface]')].some(el => (el.getAttribute('data-surface') || '').includes(id)));
                if (!row) return null;
                return [...row.querySelectorAll('[role="button"],button')].filter(visible).find(e => e.getAttribute('aria-haspopup') === 'menu') || null;
              })()`;
              const retryHit = await waitStage('row menu retry point ' + task.pageName, domPointExpression(retryMenuExpr, true), 3000, 'REUP_MENU_NOT_FOUND', 80).catch(() => null);
              if (retryHit && retryHit.ok) {
                await clickPoint(retryHit.x, retryHit.y);
                await sleep(300);
                createItem = await waitStage('Create menu item after retry click', createMenuExpr, 3000, 'REUP_MENU_NOT_FOUND', 100);
              }
            }
          }
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          lastMenuError = error;
        }
      }
      if (!createItem) throw fail('REUP_MENU_NOT_FOUND', 'Could not open row menu for ' + task.pageName + ' (' + label + '): ' + String(lastMenuError && lastMenuError.message || 'Create item missing').slice(0, 220));
      debug('createItem', label, task.pageName, createItem);
      for (const [dx, dy] of [[-46, 0], [-8, 0], [0, 0]]) {
        await client.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x: createItem.x + dx, y: createItem.y + dy, button: 'none'});
        await sleep(70);
      }
      let subItem = null;
      try {
        subItem = await waitStage('Create reel submenu', submenuExpr, 4000, 'REUP_CREATE_REEL_MISSING', 60);
      } catch (error) {
        if (error.code === 'CHECKPOINT') throw error;
        await clickPoint(createItem.x, createItem.y);
        subItem = await waitStage('Create reel submenu after click', submenuExpr, 5000, 'REUP_CREATE_REEL_MISSING', 60);
      }
      await sleep(60);
      const freshSub = await evaluate(submenuExpr).catch(() => null);
      if (freshSub && freshSub.ok) subItem = freshSub;
      debug('subItem', label, task.pageName, subItem);
      await clickPoint(subItem.x, subItem.y);
      let editorReady = false;
      const editorDeadline = Date.now() + 20000;
      while (Date.now() < editorDeadline) {
        if (await dismissTutorial()) continue;
        const st = await evaluate(`(() => { ${VIS}
          const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Create video|Tạo video|Tạo thước phim|Tạo Reel/i.test(d.innerText || ''));
          return {ok: !!dlg};
        })()`);
        if (st.ok) { editorReady = true; break; }
        await assertPageSafe('waiting for Create video ' + task.pageName);
        await sleep(100);
      }
      if (!editorReady) throw fail('REUP_EDITOR_NOT_OPEN', 'Create video dialog did not open for ' + task.pageName);
      return {createItem, subItem};
    };
    const openedEditor = await openCreateEditor('initial');
    const createItem = openedEditor.createItem;
    const subItem = openedEditor.subItem;

    let trimBefore = null;
    const waitTrimEditorReady = async label => {
      let state = null;
      const trimDeadline = Date.now() + 30000;
      while (Date.now() < trimDeadline) {
        if (await dismissTutorial()) continue;
        const st = await readTrimState();
        if (st.ok) { state = st; break; }
        await assertPageSafe('trim stage ' + task.pageName + ' (' + label + ')');
        await sleep(100);
      }
      if (!state) throw fail('REUP_TRIM_NOT_READY', 'Trim editor did not load for ' + task.pageName + ' (' + label + ')');
      await sleep(120);
      state = await readTrimState();
      if (!state.ok) throw fail('REUP_TRIM_NOT_READY', 'Trim editor did not settle for ' + task.pageName + ' (' + label + ')');
      return state;
    };
    trimBefore = await waitTrimEditorReady('initial');
    debug('trimBefore', task.pageName, {leftX: round1(trimBefore.left.x), rightX: round1(trimBefore.right.x), selectedSec: round2(trimBefore.selectedSec), duration: trimBefore.duration, readyState: trimBefore.readyState});

    const targetHeadSec = crypto.randomInt(10, 61) / 100;
    const targetTailSec = crypto.randomInt(30, 171) / 100;
    const trimPlan = computeReupTrimDrag({
      track: trimBefore.track,
      left: trimBefore.left,
      right: trimBefore.right,
      duration: trimBefore.duration,
      headSec: targetHeadSec,
      tailSec: targetTailSec,
    });
    const pxPerSec = trimPlan.pxPerSec;

    const dragHandle = async (which, targetContentX, label) => {
      const contentOf = state => which === 'left' ? state.left.x + state.left.w : state.right.x;
      let last = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const before = await readTrimState();
        if (!before.ok) throw fail('REUP_TRIM_NOT_READY', 'Trim editor disappeared during ' + label);
        const dx = targetContentX - contentOf(before);
        if (Math.abs(dx) <= 1.25) return before;
        const moved = await evaluate(`(() => { ${VIS}
          const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Create video|Tạo video|Tạo thước phim|Tạo Reel/i.test(d.innerText || ''));
          if (!dlg) return {ok: false, reason: 'no_dialog'};
          const cols = [...dlg.querySelectorAll('*')].filter(visible).filter(e => getComputedStyle(e).cursor === 'col-resize');
          const outer = cols.filter(e => { const r = e.getBoundingClientRect(); return r.width >= 8 && r.height >= 16; }).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
          if (outer.length < 2) return {ok: false, reason: 'handles_missing'};
          const el = ${which === 'left' ? 'outer[0]' : 'outer[outer.length - 1]'};
          try { el.scrollIntoView({block: 'center', inline: 'center'}); } catch (error) {}
          const r = el.getBoundingClientRect();
          const sx = r.x + r.width / 2, sy = r.y + r.height / 2;
          const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
          if (sx < 4 || sy < 4 || sx > vw - 4 || sy > vh - 4) return {ok: false, reason: 'handle_outside_viewport', sx, sy, vw, vh};
          return {ok: true, sx, sy};
        })()`);
        if (!moved || !moved.ok) throw fail('REUP_TRIM_FAILED', 'Could not drag ' + label + ' handle: ' + JSON.stringify(moved));
        await dragPoint(moved.sx, moved.sy, moved.sx + dx, moved.sy, 8);
        await sleep(180);
        const after = await readTrimState();
        if (!after.ok) continue;
        last = {before: round1(contentOf(before)), after: round1(contentOf(after)), target: round1(targetContentX), dx: round1(dx)};
        if (Math.abs(targetContentX - contentOf(after)) <= Math.max(2, Math.abs(dx) * 0.15)) return after;
      }
      throw fail('REUP_TRIM_FAILED', 'Trim handle did not reach target for ' + label + ': ' + JSON.stringify(last));
    };

    await dragHandle('left', trimPlan.targetStartX, 'left');
    await dragHandle('right', trimPlan.targetEndX, 'right');
    const finalTrim = await readTrimState();
    if (!finalTrim.ok) throw fail('REUP_TRIM_NOT_READY', 'Trim editor not readable after trimming ' + task.pageName);
    const trackStart = trimBefore.track.x;
    const trackEnd = trimBefore.track.x + trimBefore.track.w;
    const trimResult = {
      headRequestedSec: round2(trimPlan.targetHeadSec),
      tailRequestedSec: round2(trimPlan.targetTailSec),
      actualHeadSec: round2((finalTrim.left.x + finalTrim.left.w - trackStart) / pxPerSec),
      actualTailSec: round2((trackEnd - finalTrim.right.x) / pxPerSec),
      initialHeadSec: round2(trimPlan.initialHeadSec),
      initialTailSec: round2(trimPlan.initialTailSec),
      initialSec: round2(trimBefore.selectedSec),
      finalSec: round2(finalTrim.selectedSec),
      duration: finalTrim.duration,
      measuredFrom: 'full_track',
    };
    debug('trimDone', task.pageName, trimResult);

    await clickDialogButton('trim Next ' + task.pageName, '/Create video|Tạo video|Tạo thước phim|Tạo Reel/i', '/^(?:Next|Tiếp)$/i', 'REUP_NEXT_MISSING');

    const manualOptionElementExpr = `(() => { ${VIS}
      const clean = value => String(value == null ? '' : value).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[đĐ]/g, 'd').replace(/\\s+/g, ' ').trim().toLowerCase();
      const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Create (?:video|reel)|Edit (?:video|reel)|Tạo video|Tạo thước phim|Tạo Reel|Chỉnh sửa (?:video|thước phim)|Cắt (?:video|thước phim)|Crop video|Layout|Bố cục/i.test(d.innerText || ''));
      if (!dlg) return null;
      const all = [...dlg.querySelectorAll('*')].filter(visible);
      let els = all.filter(e => { const t = (e.innerText || '').trim(); return t && t.length < 140 && /Manual Cropping|Cắt thủ công|Cắt khung thủ công|Chỉnh sửa thủ công/i.test(t); });
      if (!els.length) els = all.filter(e => { const t = (e.innerText || '').trim(); return t && t.length < 140 && /9\\s*[:x]\\s*16/i.test(t) && !/auto|tự động/i.test(clean(t)); });
      if (!els.length) return null;
      els.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      return els[0];
    })()`;
    const manualOptionExpr = domPointExpression(manualOptionElementExpr, true);
    const originalOptionElementExpr = `(() => { ${VIS}
      const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Create (?:video|reel)|Edit (?:video|reel)|Tạo video|Tạo thước phim|Tạo Reel|Chỉnh sửa (?:video|thước phim)|Cắt (?:video|thước phim)|Crop video|Layout|Bố cục/i.test(d.innerText || ''));
      if (!dlg) return null;
      const all = [...dlg.querySelectorAll('*')].filter(visible);
      const els = all.filter(e => { const t = (e.innerText || '').trim(); return t && t.length < 60 && /^Original(?:\\s|$)/i.test(t); });
      els.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      return els[0] || null;
    })()`;
    const originalOptionExpr = domPointExpression(originalOptionElementExpr, true);

    const cropStateExpr = `(() => { ${VIS}
      const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Create (?:video|reel)|Edit (?:video|reel)|Tạo video|Tạo thước phim|Tạo Reel|Chỉnh sửa (?:video|thước phim)|Cắt (?:video|thước phim)|Crop video|Layout|Bố cục/i.test(d.innerText || ''));
      if (!dlg) return {ok: false, reason: 'no_dialog'};
      const hs = [...dlg.querySelectorAll('*')].filter(visible).filter(e => /resize/.test(getComputedStyle(e).cursor)).map(e => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; }).filter(h => h.w > 0 && h.h > 0);
      if (hs.length < 4) return {ok: false, handles: hs, reason: 'corners_missing'};
      let handles = hs;
      if (hs.length > 4) {
        const centers = hs.map(h => ({...h, cx: h.x + h.w / 2, cy: h.y + h.h / 2}));
        const minX = Math.min(...centers.map(h => h.cx)), maxX = Math.max(...centers.map(h => h.cx));
        const minY = Math.min(...centers.map(h => h.cy)), maxY = Math.max(...centers.map(h => h.cy));
        const pick = (tx, ty) => centers.slice().sort((a, b) => ((a.cx - tx) ** 2 + (a.cy - ty) ** 2) - ((b.cx - tx) ** 2 + (b.cy - ty) ** 2))[0];
        const chosen = [pick(minX, minY), pick(maxX, minY), pick(minX, maxY), pick(maxX, maxY)];
        if (new Set(chosen).size !== 4) return {ok: false, handles: hs, reason: 'corners_ambiguous'};
        handles = chosen.map(({x, y, w, h}) => ({x, y, w, h}));
      }
      return {ok: handles.length === 4, handles, reason: handles.length === 4 ? '' : 'corners_missing'};
    })()`;
    let crop = null;
    let lastCropError = null;
    let cropAttempts = 0;
    let lastCropState = null;
    let editorReopenUsed = 0;
    let cropRecovered = false;
    try {
      const firstOption = await waitStage('layout manual cropping option', manualOptionExpr, 20000, 'REUP_LAYOUT_NOT_READY', 60);
      debug('manual layout click initial', task.pageName, firstOption);
      await clickPoint(firstOption.x, firstOption.y);
      cropAttempts = 1;
      const selectOriginal = async () => {
        try {
          const pt = await waitStage('layout Original option', originalOptionExpr, 3000, 'REUP_LAYOUT_OPTION_MISSING', 60);
          debug('original layout click', task.pageName, pt);
          await clickPoint(pt.x, pt.y);
          return true;
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          lastCropError = {message: String(error.message || error)};
          return false;
        }
      };
      const selectManual = async () => {
        try {
          const pt = await waitStage('layout manual cropping option', manualOptionExpr, 3000, 'REUP_LAYOUT_OPTION_MISSING', 60);
          debug('manual layout click', task.pageName, pt);
          await clickPoint(pt.x, pt.y);
          return true;
        } catch (error) {
          if (error.code === 'CHECKPOINT') throw error;
          lastCropError = {message: String(error.message || error)};
          return false;
        }
      };
      const recoverCropStage = async () => {
        await closeReupEditor();
        await sleep(300);
        const idJson = JSON.stringify(chosen.postId);
        const onList = await evaluate(`(() => { ${VIS}
          const id = ${idJson};
          return [...document.querySelectorAll('[role="row"]')].some(r => [...r.querySelectorAll('input[type="checkbox"][aria-label]')].some(cb => (cb.getAttribute('aria-label') || '').includes(id)) || [...r.querySelectorAll('[data-surface]')].some(el => (el.getAttribute('data-surface') || '').includes(id)));
        })()`).catch(() => false);
        if (!onList) {
          const businessUrl = 'https://business.facebook.com/latest/posts/published_posts/?asset_id=' + encodeURIComponent(task.pageId);
          await navigate(businessUrl);
          await waitStage('business posts page recovery ' + task.pageName, `(() => ({ok: location.hostname === 'business.facebook.com' && location.href.includes(${JSON.stringify('asset_id=' + task.pageId)}) && document.readyState !== 'loading'}))()`, 30000, 'REUP_PAGE_NOT_READY', 150);
          await assertPageSafe('business recovery ' + task.pageName);
          await sleep(PAGE_SWITCH_SETTLE_MS);
        }
        await openCreateEditor('recovery ' + editorReopenUsed + ' ' + task.pageName);
        await waitTrimEditorReady('recovery ' + editorReopenUsed);
        await dragHandle('left', trimPlan.targetStartX, 'left');
        await dragHandle('right', trimPlan.targetEndX, 'right');
        const trimNow = await readTrimState();
        if (!trimNow.ok) throw fail('REUP_TRIM_NOT_READY', 'Trim editor lost after reopen for ' + task.pageName);
        await clickDialogButton('trim Next recovery ' + task.pageName, '/Create video|Tạo video|Tạo thước phim|Tạo Reel/i', '/^(?:Next|Tiếp)$/i', 'REUP_NEXT_MISSING');
      };
      for (let attempt = 1; attempt <= 6 && !crop; attempt += 1) {
        const waitEnd = Date.now() + 3000;
        while (Date.now() < waitEnd) {
          await sleep(70);
          const st = await evaluate(cropStateExpr);
          lastCropState = st;
          if (st.ok) { crop = st; break; }
          await assertPageSafe('crop stage ' + task.pageName);
        }
        if (crop) break;
        if (lastCropState && lastCropState.reason === 'no_dialog' && editorReopenUsed < 1) {
          editorReopenUsed += 1;
          debug('editor dialog vanished after layout click; reopening Create reel once', task.pageName, lastCropState);
          await recoverCropStage();
          cropRecovered = true;
          await selectManual();
          cropAttempts += 1;
          continue;
        }
        if (attempt >= 6) break;
        debug('crop retry original+manual', task.pageName, {retry: attempt, lastCropState});
        await selectOriginal();
        await sleep(120);
        await selectManual();
        cropAttempts += 1;
      }
      if (!crop) debug('crop not ready', task.pageName, {cropAttempts, lastCropState, cropRecovered});
    } catch (error) {
      if (error.code === 'CHECKPOINT') throw error;
      lastCropError = {message: String(error.message || error)};
    }
    if (!crop) throw fail('REUP_CROP_NOT_READY', 'Crop frame with 4 corners did not appear for ' + task.pageName + ': ' + JSON.stringify({cropAttempts, lastCropState, lastCropError}).slice(0, 300));
    await sleep(100);
    crop = await evaluate(cropStateExpr);
    if (!crop.ok) throw fail('REUP_CROP_NOT_READY', 'Crop frame with 4 corners not ready for ' + task.pageName);

    const cornerLayout = hs => {
      const byY = [...hs].sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2));
      const top = byY.slice(0, 2).sort((a, b) => a.x - b.x);
      const bottom = byY.slice(2, 4).sort((a, b) => a.x - b.x);
      return [
        {label: 'top-left', rect: top[0], sx: 1, sy: 1},
        {label: 'top-right', rect: top[1], sx: -1, sy: 1},
        {label: 'bottom-left', rect: bottom[0], sx: 1, sy: -1},
        {label: 'bottom-right', rect: bottom[1], sx: -1, sy: -1},
      ];
    };
    const corners = cornerLayout(crop.handles);
    const picked = corners[crypto.randomInt(corners.length)];
    const noCrop = crypto.randomInt(0, 100) < 30;
    const inch = noCrop ? 0 : crypto.randomInt(1, 6) / 100;
    const cropDelta = Math.round(inch * 96 * 10) / 10;
    let cropDrag = noCrop
      ? {corner: null, inch: 0, dragPx: 0, dx: 0, dy: 0, before: null, after: null, movedX: 0, movedY: 0, skipped: true, noCrop: true}
      : null;
    for (let attempt = 1; attempt <= 2 && !cropDrag; attempt += 1) {
      const factor = attempt === 1 ? 1 : 1.25;
      const dx = picked.sx * cropDelta * factor;
      const dy = picked.sy * cropDelta * factor;
      const corner = await evaluate(`(() => { ${VIS}
        const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => /Create video|Tạo video|Tạo thước phim|Tạo Reel/i.test(d.innerText || ''));
        if (!dlg) return {ok: false, reason: 'no_dialog'};
        const hs = [...dlg.querySelectorAll('*')].filter(visible).filter(e => /resize/.test(getComputedStyle(e).cursor)).map(e => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; });
        if (hs.length !== 4) return {ok: false, reason: 'handles_missing', count: hs.length};
        const byY = [...hs].sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2));
        const top = byY.slice(0, 2).sort((a, b) => a.x - b.x);
        const bottom = byY.slice(2, 4).sort((a, b) => a.x - b.x);
        const map = {'top-left': top[0], 'top-right': top[1], 'bottom-left': bottom[0], 'bottom-right': bottom[1]};
        const h = map[${JSON.stringify(picked.label)}];
        if (!h) return {ok: false, reason: 'corner_missing'};
        const sx = h.x + h.w / 2, sy = h.y + h.h / 2;
        const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
        if (sx < 4 || sy < 4 || sx > vw - 4 || sy > vh - 4) return {ok: false, reason: 'corner_outside_viewport', sx, sy, vw, vh};
        return {ok: true, sx, sy};
      })()`);
      if (!corner || !corner.ok) continue;
      await dragPoint(corner.sx, corner.sy, corner.sx + dx, corner.sy + dy, 8);
      await sleep(200);
      const afterState = await evaluate(cropStateExpr);
      if (!afterState.ok) continue;
      const afterCorner = cornerLayout(afterState.handles).find(item => item.label === picked.label);
      if (!afterCorner) continue;
      const movedX = afterCorner.rect.x - picked.rect.x;
      const movedY = afterCorner.rect.y - picked.rect.y;
      if (movedX * picked.sx > 1 && movedY * picked.sy > 1) {
        cropDrag = {
          corner: picked.label,
          inch,
          dragPx: cropDelta,
          dx: round1(dx),
          dy: round1(dy),
          before: {x: round1(picked.rect.x), y: round1(picked.rect.y)},
          after: {x: round1(afterCorner.rect.x), y: round1(afterCorner.rect.y)},
          movedX: round1(movedX),
          movedY: round1(movedY),
        };
      }
    }
    if (!cropDrag) throw fail('REUP_CROP_FAILED', 'Crop corner did not move for ' + task.pageName);

    await clickDialogButton('layout Next ' + task.pageName, '/Create (?:video|reel)|Edit (?:video|reel)|Tạo video|Tạo thước phim|Tạo Reel|Chỉnh sửa (?:video|thước phim)|Cắt (?:video|thước phim)|Crop video|Layout|Bố cục/i', '/^(?:Next|Tiếp)$/i', 'REUP_NEXT_MISSING');

    let pub = null;
    const pubDeadline = Date.now() + 30000;
    while (Date.now() < pubDeadline) {
      pub = await readPublishState();
      if (pub.ok) break;
      await assertPageSafe('publish stage ' + task.pageName);
      await sleep(100);
    }
    if (!pub || !pub.ok) throw fail('REUP_PUBLISH_SCREEN_NOT_READY', 'Publish screen did not load for ' + task.pageName);

    if (pub.reels && !pub.reels.checked) {
      const toggled = await setPublishBoxByClick('reels', true);
      debug('toggle reels cdp', task.pageName, toggled);
      await sleep(120);
      pub = await readPublishState();
    }
    if (!pub.reels || !pub.reels.checked) throw fail('REUP_REELS_UNCHECKED', 'Reels checkbox is not ticked for ' + task.pageName);
    for (let attempt = 0; attempt < 2 && pub.stories && pub.stories.checked; attempt += 1) {
      const toggled = await setPublishBoxByClick('stories', false);
      debug('toggle stories cdp', task.pageName, toggled);
      await sleep(120);
      pub = await readPublishState();
    }
    if (pub.stories && pub.stories.checked) throw fail('REUP_STORIES_UNCHECK_FAILED', 'Could not untick Stories for ' + task.pageName);

    let publishBtn = null;
    const btnDeadline = Date.now() + 15000;
    while (Date.now() < btnDeadline) {
      pub = await readPublishState();
      if (pub.ok && pub.publish && !pub.publish.disabled) { publishBtn = pub.publish; break; }
      await sleep(80);
    }
    if (!publishBtn) throw fail('REUP_PUBLISH_BUTTON_NOT_FOUND', 'Enabled publish button not found for ' + task.pageName + ': ' + JSON.stringify(pub && {both: pub.bothBtn, publish: pub.publish}).slice(0, 300));
    await pauseFinalReview();
    let readyBtn = null;
    let lastReadyState = null;
    const readyDeadline = Date.now() + 15000;
    while (Date.now() < readyDeadline) {
      lastReadyState = await readPublishState();
      const candidate = lastReadyState && lastReadyState.ok ? lastReadyState.publish : null;
      if (candidate && !candidate.disabled && candidate.clickable) { readyBtn = candidate; break; }
      await sleep(100);
    }
    if (!readyBtn) throw fail('REUP_PUBLISH_BUTTON_NOT_FOUND', 'Publish button not enabled/clickable after final review for ' + task.pageName + ': ' + JSON.stringify(lastReadyState && {both: lastReadyState.bothBtn, publish: lastReadyState.publish}).slice(0, 300));
    await assertPageSafe('before publish ' + task.pageName);
    submission.clicked = true;

    const clickAt = Date.now();
    if (readyBtn.hittable === false) {
      const domClicked = await clickPublishDom();
      if (!domClicked) await clickPoint(readyBtn.x, readyBtn.y);
    } else {
      await clickPoint(readyBtn.x, readyBtn.y);
    }

    const closeDeadline = clickAt + 180000;
    let closed = false;
    let lastInfo = null;
    while (Date.now() < closeDeadline) {
      await sleep(150);
      const info = await evaluate(`(() => { ${VIS}
        const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(visible).filter(d => /Create video|Tạo video|Tạo thước phim|Tạo Reel|Publish video|Xuất bản video|Đăng video|Đăng thước phim|Xuất bản thước phim|Review and publish|Xem lại và xuất bản/i.test(d.innerText || ''));
        const alerts = [...document.querySelectorAll('[role="alert"],[role="dialog"]')].filter(visible).map(e => (e.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
        const errorMatch = /(?:Unable to (?:post|publish|create)|Couldn't (?:post|publish|create)|Something went wrong|Failed to (?:post|publish)|Không thể (?:đăng|xuất bản)|Đã xảy ra lỗi|Vui lòng thử lại|Không đăng được|Lỗi khi đăng)[^\\n]{0,160}/i.exec(alerts.join(' '));
        return {open: dlgs.length > 0, url: location.href, errorText: errorMatch ? String(errorMatch[0]).trim().slice(0, 220) : '', body: (document.body && document.body.innerText || '').slice(0, 800)};
      })()`);
      lastInfo = info;
      if (isCheckpointPage(info.url, info.body)) throw fail('CHECKPOINT', 'Checkpoint/security verification detected after publishing ' + task.pageName);
      if (info.errorText) throw fail('REUP_PUBLISH_FAILED', info.errorText);
      if (!info.open) { closed = true; break; }
    }
    if (!closed) throw fail('REUP_TIMEOUT', 'Timed out waiting for Create video panel to close after publishing ' + task.pageName + ': ' + JSON.stringify(lastInfo).slice(0, 300), {uncertain: true});
    await sleep(1000);
    return {
      reel: chosen,
      selection,
      candidates,
      trim: trimResult,
      crop: cropDrag,
      publish: {buttonText: publishBtn.text, reelsChecked: !!(pub.reels && pub.reels.checked), storiesChecked: !!(pub.stories && pub.stories.checked), jsDialogs: jsDialogs.slice(-3)},
      publishedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
    };
  };

  const results = [];
  const errors = [];
  const noReels = [];
  let stopped = null;
  const repeatGuard = createErrorRepeatGuard([]);

  for (const task of tasks) {
    const submission = {clicked: false};
    try {
      await assertPageSafe('start ' + task.pageName);
      const businessUrl = 'https://business.facebook.com/latest/posts/published_posts/?asset_id=' + encodeURIComponent(task.pageId);
      await navigate(businessUrl);
      await waitStage('business posts page ' + task.pageName, `(() => ({ok: location.hostname === 'business.facebook.com' && location.href.includes(${JSON.stringify('asset_id=' + task.pageId)}) && document.readyState !== 'loading'}))()`, 30000, 'REUP_PAGE_NOT_READY', 150);
      await assertPageSafe('business ' + task.pageName);
      await sleep(PAGE_SWITCH_SETTLE_MS);
      const list = await loadReelsForPage(task);
      if (list.kind === 'none') {
        noReels.push({ok: true, status: 'no_reels', via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, message: 'Page ' + task.pageName + ' chưa có thước phim nào'});
        await sleep(300);
        continue;
      }
      const table = list.table;
      await sleep(120);
      const selection = chooseReupReel(table.reels);
      const chosen = selection.chosen;
      const candidates = [table.reels[0], table.reels[table.reels.length - 1]]
        .filter((item, index, arr) => item && arr.findIndex(entry => entry.postId === item.postId) === index)
        .map(({postId, views, viewsRaw, durationText, dateText, titleText}) => ({postId, views, viewsRaw, durationText, dateText, titleText}));
      debug('chosen', task.pageName, chosen, 'selection', {mode: selection.mode, newestSec: selection.newestSec, originalSec: selection.originalSec, cutSec: selection.cutSec, cutRatio: selection.cutRatio});
      const flow = await runOneReel(task, chosen, candidates, submission, selection);
      results.push({ok: true, via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, ...flow});
      const taskIndex = tasks.indexOf(task);
      if (taskIndex >= 0 && taskIndex < tasks.length - 1) await pausePageCooldown();
    } catch (error) {
      let code = error.code || 'REUP_ERROR';
      if (!error.code) error.code = code;
      const message = String(error.message || error);
      if (code === 'CHECKPOINT') {
        stopped = {reason: 'checkpoint', code, via: task.via, pageName: task.pageName, pageId: task.pageId, message};
        errors.push({ok: false, code, via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, error: message});
        break;
      }
      errors.push({ok: false, code, via: task.via, pageId: task.pageId, pageName: task.pageName, sheetRow: task.sheetRow, stt: task.stt, idStory: task.idStory, error: message});
      await closeReupEditor();
      if (error.uncertain || code === 'REUP_TIMEOUT') {
        stopped = {reason: 'uncertain_after_click', code: code, via: task.via, pageName: task.pageName, pageId: task.pageId, message};
        break;
      }
      const guard = repeatGuard.record(error);
      if (guard.stop) {
        stopped = {reason: 'repeated_error', code, signature: guard.signature, count: guard.count, via: task.via, pageName: task.pageName, pageId: task.pageId, message};
        break;
      }
    }
  }
  client.close();
  return {taskCount: tasks.length, results, errors, noReels, stopped, jsDialogs, completedAt: new Date().toISOString(), cdpTarget: target.url};
}

async function reupToolMate({conversation = null, runDir, cdpPort, tabUrlPart = '', via = null}) {
  const dir = path.resolve(runDir);
  const planPath = path.join(dir, REUP_PLAN_FILE);
  if (!fs.existsSync(planPath)) throw new Error('Reup plan file not found: ' + planPath + ' (run reup-plan first)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (!Number.isInteger(Number(cdpPort)) || Number(cdpPort) < 1 || Number(cdpPort) > 65535) throw new Error('Pass --cdp-port PORT for the open MateLogin profile');
  const tasks = plan.tasks || [];
  const vias = [...new Set(tasks.map(task => task.via))];
  const requestedVia = via == null ? null : trimmed(via);
  if (!requestedVia && vias.length > 1) throw new Error('Plan has multiple Vias (' + vias.join(', ') + '); run reup once per Via with --via <Via> using that Via profile CDP port.');
  let selectedVia = vias[0] || null;
  let runningTasks = tasks;
  if (requestedVia) {
    const matching = vias.find(name => normalizeNameKey(name) === normalizeNameKey(requestedVia));
    if (!matching) throw new Error('Via not found in reup plan tasks: ' + requestedVia);
    selectedVia = matching;
    runningTasks = tasks.filter(task => normalizeNameKey(task.via) === normalizeNameKey(matching));
  }
  const resultPath = path.join(dir, REUP_RESULT_FILE);
  if (!runningTasks.length) {
    const empty = {ok: true, planId: plan.planId, taskCount: 0, results: [], errors: [], noReels: [], skipped: plan.skipped || [], stopped: null, completedAt: new Date().toISOString(), via: selectedVia, jsDialogs: []};
    empty.summary = reupResultSummary(empty, plan);
    return empty;
  }
  const raw = await runReupFlow(runningTasks, Number(cdpPort), {tabUrlPart});
  const viaSuspend = await attachViaSuspendForStop({conversation, raw, selectedVia});
  let existing = null;
  if (fs.existsSync(resultPath)) {
    try {
      const previous = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      if (previous.planId === plan.planId) existing = previous;
    } catch { existing = null; }
  }
  const result = mergeReupViaResult(existing, {...raw, viaSuspends: viaSuspend ? [viaSuspend] : []}, plan, selectedVia);
  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n');
  result.resultPath = resultPath;
  result.summary = reupResultSummary(result, plan);
  result.ok = !raw.stopped && !(raw.errors || []).length && !(plan.errors || []).length;
  return result;
}

function parseArgs(argv) {
  const args = {command: argv[0], positional: [], options: {}};
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--json') args.options.json = true;
    else if (token === '--conversation') args.options.conversation = rest[++i];
    else if (token === '--reason') args.options.reason = rest[++i];
    else if (token === '--via-csv') args.options.viaCsv = rest[++i];
    else if (token === '--story-csv') args.options.storyCsv = rest[++i];
    else if (token === '--profiles-json') args.options.profilesJson = rest[++i];
    else if (token === '--cdp-port') args.options.cdpPort = rest[++i];
    else if (token === '--via') args.options.via = rest[++i];
    else if (token === '--tab-url') args.options.tabUrlPart = rest[++i];
    else args.positional.push(token);
  }
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  Promise.resolve().then(async () => {
    if (args.command === 'plan') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir) throw new Error('Usage: node scripts/tool-mate.js plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--json]');
      const result = await planToolMate({conversation, runDir, viaCsv: args.options.viaCsv, storyCsv: args.options.storyCsv});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        process.stdout.write(`Profile: ${result.profile}\nReport run: ${result.reportRunId || '(none)'}\nTasks: ${result.taskCount}\nRun dir: ${result.runDir}\nPlan: ${result.planPath}\n`);
        for (const task of result.tasks) process.stdout.write(`- Via ${task.via} | ${task.pageName} | Reel ${task.reelId} | Story ${task.storyStt}\n`);
        if (result.errors.length) process.stdout.write(`Errors: ${result.errors.length} (see --json)\n`);
        if (result.skipped.length) process.stdout.write(`Skipped: ${result.skipped.length} (see --json)\n`);
      }
    } else if (args.command === 'comment') {
      const [runDir] = args.positional;
      if (!runDir || !args.options.cdpPort) throw new Error('Usage: node scripts/tool-mate.js comment RUN_DIR --cdp-port PORT [--via VIA] [--conversation DIR] [--tab-url PART] [--json]');
      const result = await commentToolMate({runDir, cdpPort: args.options.cdpPort, tabUrlPart: args.options.tabUrlPart || '', via: args.options.via || null, conversation: args.options.conversation || null});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else process.stdout.write(result.summary + '\n');
      if (result.stopped) process.exitCode = 2;
    } else if (args.command === 'mark-via-stopped') {
      const [conversation, runDir] = args.positional;
      const via = args.options.via || '';
      if (!conversation || !runDir || !via) throw new Error('Usage: node scripts/tool-mate.js mark-via-stopped CONVERSATION RUN_DIR --via VIA [--reason TEXT] [--json]');
      const result = await markViaStoppedCommand({conversation, runDir, via, reason: args.options.reason || ''});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else process.stdout.write((result.message || (result.ok ? 'Via Status updated' : 'Via Status not updated')) + '\n');
      if (!result.ok) process.exitCode = 1;
    } else if (args.command === 'post-plan') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir) throw new Error('Usage: node scripts/tool-mate.js post-plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--profiles-json FILE] [--json]');
      const result = await planPostReel({conversation, runDir, viaCsv: args.options.viaCsv, storyCsv: args.options.storyCsv, profilesJson: args.options.profilesJson});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        process.stdout.write(`Profile: ${result.profile}\nTasks: ${result.taskCount}\nRun dir: ${result.runDir}\nPlan: ${result.planPath}\n`);
        for (const group of result.groups) process.stdout.write(`- Via ${group.via} -> ${group.profileName || '(chưa ghép profile)'} | ${group.taskCount} page(s)\n`);
        for (const task of result.tasks) process.stdout.write(`  * ${task.pageName} | STT ${task.idStory} | ${task.videoFile} | mô tả ${task.descriptionUiLength}/${POST_UI_LIMIT}${task.descriptionTrimmed ? ' (đã rút gọn)' : ''}\n`);
        if (result.errors.length) process.stdout.write(`Errors: ${result.errors.length} (see --json)\n`);
        if (result.skipped.length) process.stdout.write(`Skipped: ${result.skipped.length} (see --json)\n`);
      }
    } else if (args.command === 'post') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir || !args.options.cdpPort) throw new Error('Usage: node scripts/tool-mate.js post CONVERSATION RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]');
      const result = await postToolMate({conversation, runDir, cdpPort: args.options.cdpPort, tabUrlPart: args.options.tabUrlPart || '', via: args.options.via || null});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else process.stdout.write(result.summary + '\n');
      if (result.stopped) process.exitCode = 2;
    } else if (args.command === 'reup-plan') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir) throw new Error('Usage: node scripts/tool-mate.js reup-plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--profiles-json FILE] [--json]');
      const result = await planReupReel({conversation, runDir, viaCsv: args.options.viaCsv, storyCsv: args.options.storyCsv, profilesJson: args.options.profilesJson});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        process.stdout.write(`Profile: ${result.profile}\nTasks: ${result.taskCount}\nRun dir: ${result.runDir}\nPlan: ${result.planPath}\n`);
        for (const group of result.groups) process.stdout.write(`- Via ${group.via} -> ${group.profileName || '(chua ghep profile)'} | ${group.taskCount} page(s)\n`);
        for (const task of result.tasks) process.stdout.write(`  * ${task.pageName} | STT ${task.stt} | Story ${task.idStory} | page ${task.pageId}\n`);
        if (result.errors.length) process.stdout.write(`Errors: ${result.errors.length} (see --json)\n`);
        if (result.skipped.length) process.stdout.write(`Skipped: ${result.skipped.length} (see --json)\n`);
      }
    } else if (args.command === 'reup') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir || !args.options.cdpPort) throw new Error('Usage: node scripts/tool-mate.js reup CONVERSATION RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]');
      const result = await reupToolMate({conversation, runDir, cdpPort: args.options.cdpPort, tabUrlPart: args.options.tabUrlPart || '', via: args.options.via || null});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else process.stdout.write(result.summary + '\n');
      if (result.stopped) process.exitCode = 2;
    } else if (args.command === 'sheet-ping') {
      const [conversation] = args.positional;
      if (!conversation) throw new Error('Usage: node scripts/tool-mate.js sheet-ping CONVERSATION [--json]');
      const loaded = await updateSettings(conversation, '{}', {reveal: true});
      const ping = await pingSheetWebhook(loaded.settings || {});
      if (args.options.json) process.stdout.write(JSON.stringify({ok: true, profile: loaded.profile, webhook: ping}) + '\n');
      else process.stdout.write(`Webhook OK | profile: ${loaded.profile} | sheet: ${ping.sheet} | rows: ${ping.rows ?? '?'}\n`);
    } else if (args.command === 'finalize') {
      const [conversation, runDir] = args.positional;
      if (!conversation || !runDir) throw new Error('Usage: node scripts/tool-mate.js finalize CONVERSATION RUN_DIR [--json]');
      const result = await finalizeToolMate({conversation, runDir});
      if (args.options.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        process.stdout.write(result.summary + '\n');
        if (result.publish) process.stdout.write((result.publish.status === 'duplicate' ? 'Báo cáo đã có trên fbtool.site.' : 'Đã cập nhật báo cáo lên fbtool.site.') + '\n');
      }
    } else {
      throw new Error('Usage: node scripts/tool-mate.js <plan|comment|finalize|post-plan|reup-plan|sheet-ping|post|reup> ...');
    }
  }).catch(error => {
    if (args.options.json) process.stdout.write(JSON.stringify({ok: false, error: String(error.message || error)}) + '\n');
    else process.stderr.write('Lỗi: ' + (error.message || String(error)) + '\n');
    process.exitCode = 1;
  });
}

module.exports = {
  buildToolMateTasks,
  groupCurrentFirst,
  buildLinkOnlyCandidate,
  isCheckpointPage,
  parseCurrentContext,
  resultSummary,
  planToolMate,
  commentToolMate,
  finalizeToolMate,
  runCommentFlow,
  CdpClient,
  normalizeNameKey,
  matchViaProfile,
  fbUiLength,
  randomBetween,
  isDescriptionLengthError,
  parseShorterCount,
  shortenPostDescription,
  splitTitleFacebook,
  buildPostReelDescription,
  parseViaCsvRows,
  scanVideoFolder,
  buildPostReelTasks,
  createErrorRepeatGuard,
  buildSheetStatusUpdates,
  requireSheetWebhookSettings,
  requestSheetWebhookOnce,
  callSheetWebhook,
  pingSheetWebhook,
  verifyViaStatuses,
  applySheetStatusUpdates,
  runPostFlow,
  postResultSummary,
  planPostReel,
  postToolMate,
  parseViewCount,
  parseDurationSeconds,
  resolveReupTableColumns,
  parseReupDurationText,
  postUploadRejectedMessage,
  postUploadBusyState,
  grantFacebookNotifications,
  friendlyErrorMessage,
  selectToolMateTarget,
  priorStopForVia,
  mergeViaScopedResult,
  mergeReupViaResult,
  isFacebookViaFailure,
  markViaSuspended,
  markViaStoppedCommand,
  attachViaSuspendForStop,
  suspendSummaryLines,
  inferConversationDirFromRunDir,
  chooseReupReel,
  computeReupTrimDrag,
  buildReupReelTasks,
  planReupReel,
  runReupFlow,
  reupResultSummary,
  reupToolMate,
};
