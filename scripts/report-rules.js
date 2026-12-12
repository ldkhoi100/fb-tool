'use strict';

const rules = Object.freeze(require('../config/rules.json'));

function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function parseDisplayedCount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value || '').trim().toUpperCase().replace(/\s+/g, '').replace(',', '.');
  const match = text.match(/(?:≈)?(\d+(?:\.\d+)?)([KMBT])?/);
  if (!match) return null;
  return Number(match[1]) * ({K: 1e3, M: 1e6, B: 1e9, T: 1e12}[match[2]] || 1);
}
function linkedMarkerForViews(metric) {
  const count = parseDisplayedCount(metric?.raw ?? metric?.text ?? metric);
  return count !== null && count > rules.linkedWarningViewsExclusive ? '☣️' : '❌';
}
function totalViewsIcon(metric) {
  const count = parseDisplayedCount(metric); if (count === null) return '❔';
  if (count > rules.totalViewsDiamondExclusive) return '🏆';
  if (count >= rules.totalViewsGoldMin) return '🥇';
  if (count >= rules.totalViewsSilverMin) return '🥈';
  if (count >= rules.totalViewsBronzeMin) return '🥉';
  return '👁️';
}
function applyLinkedMarkers(previousCurrent, nextCurrent) {
  const next = clone(nextCurrent);
  for (const pageId of next.pageOrder) {
    const page = next.pages[pageId];
    const previousPage = previousCurrent?.pages?.[pageId];
    for (const reelKey of page.reelOrder) {
      const reel = page.reels[reelKey];
      const previousReel = reel.id === null ? null : previousPage?.reels?.[reel.id];
      reel.linked = previousReel?.linked === '✅' ? '✅' : linkedMarkerForViews(reel.views);
    }
  }
  return next;
}
function gridSnapshotAction({reelCount, pendingNextReel = false, explicitEmpty = false}, limit = rules.reelsPerPage) {
  if (!Number.isInteger(reelCount) || reelCount < 0) throw new Error('Expected readable Reel count');
  if (reelCount >= limit) return 'commit';
  if (pendingNextReel) return 'wait-next-reel';
  if (reelCount > 0 || explicitEmpty) return 'commit';
  return 'wait-grid';
}
function selectNewestUniqueCards(cards, limit = rules.reelsPerPage, gridEnded = false, pendingNextReel = false) {
  const grouped = new Map();
  cards.slice(0, rules.reelCardScanLimit).forEach((card, index) => {
    const id = String(card.id || '');
    if (!/^\d+$/.test(id)) return;
    const normalized = {...card, id, domOrder: Number.isInteger(card.domOrder) ? card.domOrder : index};
    const group = grouped.get(id) || [];
    group.push(normalized); grouped.set(id, group);
  });
  const duplicateIds = []; const pinnedOnlyIds = []; const natural = [];
  for (const [id, group] of grouped) {
    if (group.length > 1) duplicateIds.push(id);
    const unpinned = group.filter(card => !card.pinned).sort((a, b) => a.domOrder - b.domOrder);
    if (unpinned.length) natural.push(unpinned[0]); else pinnedOnlyIds.push(id);
  }
  natural.sort((a, b) => a.domOrder - b.domOrder);
  return {cards: natural.slice(0, limit), duplicateIds, pinnedOnlyIds, orderConfirmed: gridSnapshotAction({reelCount: natural.length, pendingNextReel, explicitEmpty: gridEnded}, limit) === 'commit'};
}

module.exports = {rules, parseDisplayedCount, linkedMarkerForViews, totalViewsIcon, applyLinkedMarkers, selectNewestUniqueCards, gridSnapshotAction};
