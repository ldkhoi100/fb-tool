'use strict';

const {RULES, validateStatsScope} = require('./state-lib');

function statsScopeFromInput(checkedAt, inputPages) {
  const pageOrder = []; const pages = {};
  for (const input of inputPages) {
    const pageId = String(input.pageId || '');
    if (!pageId || Object.hasOwn(pages, pageId)) throw new Error('Expected unique canonical Page identities');
    pageOrder.push(pageId); pages[pageId] = {name: input.name || '', url: input.url};
  }
  return validateStatsScope({checkedAt, pageOrder, pages});
}
function selectGridCards(cards, limit = RULES.reelsPerPage) {
  const groups = new Map();
  cards.slice(0, RULES.reelCardScanLimit).forEach((card, index) => {
    const url = String(card.url || '');
    const observedId = String(card.id || '') || (url.match(/\/reel\/(\d+)(?:[/?#]|$)/) || [])[1] || '';
    const id = /^\d+$/.test(observedId) ? observedId : null;
    const groupKey = id ? `id:${id}` : url ? `url:${url}` : `unresolved:${index}`;
    const group = groups.get(groupKey) || [];
    group.push({...card, id, url, domOrder: Number.isInteger(card.domOrder) ? card.domOrder : index});
    groups.set(groupKey, group);
  });
  const natural = [...groups.values()].map(group => group.filter(card => !card.pinned).sort((a, b) => a.domOrder - b.domOrder)[0]).filter(Boolean).sort((a, b) => a.domOrder - b.domOrder).slice(0, limit);
  let unresolved = 0;
  return natural.map((card, index) => ({...card, order: index + 1, key: card.id || `_u${++unresolved}`}));
}
// Page-management chrome and interface labels are never a Page name.
const GENERIC_PAGE_NAMES = /^(?:quản lý|quản lý trang|page management|facebook|reels|thước phim|trang chủ|watch|video)$/i;
function sanitizePageName(value) {
  let text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // A heading that also captured card Views starts its count run here.
  text = text.replace(/\s+\d[\d.,]*\s*(?:K|M|B|TRIỆU|TỶ|NGHÌN|NGÀN)\b.*$/i, '').trim();
  // A run of two or more raw numbers is a captured count list, not part of a name.
  text = text.replace(/\s+\d[\d.,]*(?:\s+\d[\d.,]*)+\s*$/, '').trim();
  if (!text || text.length > 64) return '';
  if (GENERIC_PAGE_NAMES.test(text)) return '';
  if (/^(?:https?:\/\/|www\.)/i.test(text) || /^\d+$/.test(text)) return '';
  return text;
}
module.exports = {statsScopeFromInput, selectGridCards, sanitizePageName};
