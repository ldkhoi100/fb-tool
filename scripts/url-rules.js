'use strict';

const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const FACEBOOK_HOST = /(^|\.)facebook\.com$|(^|\.)fb\.com$/i;
// Common generic TLDs. Two-letter TLDs (ccTLDs and common short gTLDs such as
// .io/.ai/.co) are accepted generally; longer bare domains must be in this set.
const COMMON_TLDS = new Set(('com net org edu gov mil int info biz name pro mobi app dev page site online store shop xyz top club live news blog website space life world today email agency studio digital media social network solutions services company group center academy education finance capital fund money market business community foundation church family house home design art photo video audio music movie theater fashion beauty style fit health care clinic dental vision fitness travel tours flights hotel restaurant cafe bar pub kitchen recipes pizza coffee wine beer farm garden green eco earth energy solar auto cars bike boats toys games play fun cool wtf lol date love singles dating wedding holiday gift gifts deals sale discount coupons free best new now zone city town place land estate rentals properties build construction contractors engineering repair plumbing cleaning security systems technology tech computer software codes cloud host hosting server web shopping boutique exchange trade bank investments tax accountant law legal attorney realtor lease careers jobs work works support help guide tips how school university college institute training courses study science').split(/\s+/));
const FILE_EXTENSIONS = new Set('png jpg jpeg gif webp bmp svg ico tif tiff avif heic mp4 mov avi mkv webm m4v flv wmv mp3 wav m4a ogg flac aac pdf doc docx xls xlsx ppt pptx txt csv json xml html htm js mjs cjs css zip rar 7z tar gz exe msi apk ipa iso dmg bin dat log md yaml yml ini bat cmd ps1 sh py rb php java class jar dll so'.split(/\s+/));
const BARE_DOMAIN = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24})(?::\d{1,5})?(?:[/?#][^\s<>"']*)?$/i;
const BARE_DOMAIN_IN_TEXT = /(?<![a-z0-9@._-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?![a-z0-9-])(?::\d{1,5})?(?:\/[^\s<>"']*)?/gi;
const PSEUDO_DOMAIN = /^(?:tp\.)?(?:hcm|hn|dn)$/i;

function clean(value) { return String(value || '').normalize('NFKC').replace(INVISIBLE, '').trim(); }
function trimCandidate(value) { return clean(value).replace(/^[([{<"']+|[)\]}>"'.,;:!?]+$/g, ''); }
function bareDomainParts(candidate) {
  const match = String(candidate || '').match(BARE_DOMAIN);
  if (!match) return null;
  const host = match[0].replace(/:\d{1,5}$/, '').split(/[/?#]/)[0];
  const labels = host.split('.');
  const tld = labels[labels.length - 1].toLowerCase();
  return {host: host.toLowerCase(), tld, match};
}
function acceptedBareDomain(candidate) {
  const parts = bareDomainParts(candidate);
  if (!parts) return false;
  if (FILE_EXTENSIONS.has(parts.tld)) return false;
  if (PSEUDO_DOMAIN.test(parts.host)) return false;
  if (parts.tld === 'hcm') return false;
  return parts.tld.length === 2 || COMMON_TLDS.has(parts.tld);
}
function asExplicitUrl(candidate) {
  if (/^https?:\/\//i.test(candidate)) return candidate;
  if (/^www\./i.test(candidate)) return `https://${candidate}`;
  return '';
}
function canonicalize(value) {
  let candidate = trimCandidate(value);
  if (!candidate) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    if (/^www\./i.test(candidate)) candidate = `https://${candidate}`;
    else if (acceptedBareDomain(candidate)) candidate = `https://${candidate}`;
    else return '';
  }
  try {
    let url = new URL(candidate);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return '';
    for (let depth = 0; depth < 4; depth += 1) {
      if (!(FACEBOOK_HOST.test(url.hostname) && url.pathname === '/l.php')) break;
      const wrapped = url.searchParams.get('u');
      if (!wrapped) return '';
      const next = new URL(trimCandidate(wrapped));
      if (!['http:', 'https:'].includes(next.protocol) || !next.hostname.includes('.')) return '';
      url = next;
    }
    url.hash = '';
    return url.href;
  } catch (_) { return ''; }
}
function visibleUrl(value) {
  const candidate = trimCandidate(value);
  if (!candidate) return '';
  const explicit = asExplicitUrl(candidate);
  if (explicit) {
    try {
      const url = new URL(explicit);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return '';
      return canonicalize(candidate) || url.href;
    } catch (_) { return ''; }
  }
  return canonicalize(candidate);
}
function extractTextCandidates(text) {
  const source = clean(text);
  const explicit = [...source.matchAll(/(?:https?:\/\/|www\.)[^\s<>"']+/gi)].map(match => ({
    value: match[0].replace(/^[([{<"']+/, ''), start: match.index, end: match.index + match[0].length
  }));
  const bare = [...source.matchAll(BARE_DOMAIN_IN_TEXT)];
  const candidates = [];
  const seen = new Set();
  for (const match of explicit) {
    if (match.value && !seen.has(match.value)) { seen.add(match.value); candidates.push(match.value); }
  }
  for (const match of bare) {
    if (explicit.some(span => match.index >= span.start && match.index < span.end)) continue;
    const candidate = trimCandidate(match[0]);
    if (!candidate || seen.has(candidate) || !acceptedBareDomain(candidate)) continue;
    seen.add(candidate);
    candidates.push(candidate);
  }
  return candidates;
}
function facebookReelKey(value) {
  const canonical = canonicalize(value);
  if (!canonical) return '';
  try {
    const url = new URL(canonical);
    if (!FACEBOOK_HOST.test(url.hostname)) return '';
    const match = url.pathname.match(/^\/(?:reels?|videos?)\/(\d+)(?:\/|$)/i);
    return match ? match[1] : '';
  } catch (_) { return ''; }
}
function isQualifying(url, currentReelUrl = '') {
  const canonical = canonicalize(url); if (!canonical) return false;
  const current = canonicalize(currentReelUrl);
  if (current && canonical === current) return false;
  const reelKey = facebookReelKey(canonical);
  const currentReelKey = current ? facebookReelKey(current) : '';
  if (reelKey && currentReelKey && reelKey === currentReelKey) return false;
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
  const currentReelKey = current ? facebookReelKey(current) : '';
  // A visible URL counts even when it is truncated or a wrapper's destination is
  // unresolvable; only a value that canonicalizes to the active Reel is excluded.
  const qualifies = value => {
    const url = visibleUrl(value);
    if (!url) return false;
    const canonical = canonicalize(value);
    if (canonical) {
      if (current && canonical === current) return false;
      const reelKey = facebookReelKey(canonical);
      if (reelKey && currentReelKey && reelKey === currentReelKey) return false;
      return true;
    }
    return !(current && url === current);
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

if (typeof module !== 'undefined' && module.exports) module.exports = {clean, canonicalize, extractTextCandidates, isQualifying, collectQualifyingUrls, pageCommentLinkDecision};
