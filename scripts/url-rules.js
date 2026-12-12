'use strict';

const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const FACEBOOK_HOST = /(^|\.)facebook\.com$|(^|\.)fb\.com$/i;

function clean(value) { return String(value || '').normalize('NFKC').replace(INVISIBLE, '').trim(); }
function trimCandidate(value) { return clean(value).replace(/^[([{<"']+|[)\]}>"'.,;:!?]+$/g, ''); }
function canonicalize(value) {
  let candidate = trimCandidate(value);
  if (/^www\./i.test(candidate)) candidate = `https://${candidate}`;
  try {
    let url = new URL(candidate);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return '';
    if (FACEBOOK_HOST.test(url.hostname) && url.pathname === '/l.php' && url.searchParams.get('u')) {
      url = new URL(clean(url.searchParams.get('u')));
      if (!['http:', 'https:'].includes(url.protocol)) return '';
    }
    url.hash = '';
    return url.href;
  } catch (_) { return ''; }
}
function extractTextCandidates(text) {
  const source = clean(text);
  const explicit = source.match(/(?:https?:\/\/|www\.)[^\s<>"']+/gi) || [];
  const bare = source.match(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi) || [];
  return [...explicit, ...bare];
}
function isQualifying(url, currentReelUrl = '') {
  const canonical = canonicalize(url); if (!canonical) return false;
  const current = canonicalize(currentReelUrl);
  if (current && canonical === current) return false;
  return true;
}
function collectQualifyingUrls({text = '', anchors = [], previews = [], currentReelUrl = ''} = {}) {
  const candidates = [...extractTextCandidates(text), ...anchors, ...previews];
  const found = []; const seen = new Set();
  for (const candidate of candidates) {
    const url = canonicalize(candidate);
    if (url && !seen.has(url) && isQualifying(url, currentReelUrl)) { seen.add(url); found.push(url); }
  }
  return found;
}

// The author must already be qualified; only comment-body text/anchors belong here.
function pageCommentLinkDecision({authorQualified = false, text = '', anchors = [], previews = [], hasSeeMore = false, currentReelUrl = ''} = {}) {
  if (!authorQualified) return {action: 'continue'};
  const current = canonicalize(currentReelUrl);
  const normalizeVisible = value => {
    const candidate = trimCandidate(value);
    const bare = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]|$)/i.test(candidate);
    try {
      const url = new URL(bare ? `https://${candidate}` : candidate);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return '';
      url.hash = '';
      return url.href;
    } catch { return ''; }
  };
  // A visible URL counts even when it is truncated or unresolvable; only a value
  // that canonicalizes to the active Reel itself is excluded.
  const qualifies = value => {
    if (!normalizeVisible(value)) return false;
    const canonical = canonicalize(value);
    return !(canonical && canonical === current);
  };
  for (const candidate of extractTextCandidates(text)) {
    if (qualifies(candidate)) return {action: 'linked'};
    // A Facebook-truncated visible URL is evidence of a link without expansion.
    if (/^(?:https?:\/\/|www\.)[a-z0-9]/i.test(candidate) && /(?:…|\.\.\.)/.test(candidate)) return {action: 'linked'};
  }
  for (const candidate of [...anchors, ...previews]) {
    if (qualifies(candidate)) return {action: 'linked'};
  }
  return {action: hasSeeMore ? 'expand' : 'continue'};
}

module.exports = {clean, canonicalize, extractTextCandidates, isQualifying, collectQualifyingUrls, pageCommentLinkDecision};
