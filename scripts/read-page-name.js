'use strict';

function readConfirmedPageName({pageId, selectors}) {
  const unverified = reason => ({pageId, kind: 'unverified', reason});
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
  const pageIdentity = value => {
    if (!value) return null;
    let url;
    try { url = new URL(value, location.href); } catch { return null; }
    if (url.protocol !== 'https:' || !/^(?:www\.|m\.|web\.)?facebook\.com$/i.test(url.hostname)) return null;
    if (url.pathname === '/profile.php') {
      const ids = url.searchParams.getAll('id');
      return ids.length === 1 && /^\d+$/.test(ids[0]) ? ids[0] : null;
    }
    return url.pathname.match(/^\/(\d+)\/?$/)?.[1]
      || url.pathname.match(/^\/(?:people|pages)\/[^/]+\/(\d+)\/?$/)?.[1] || null;
  };
  const validName = value => value && !/^(?:facebook|facebook user|người dùng facebook|reels?|page|fanpage|trang chủ|(?:page\s+)?\d+|https?:\/\/\S+)$/iu.test(value);

  if (selectors.accessBlock && [...document.querySelectorAll(selectors.accessBlock)].some(visible)) {
    return {pageId, kind: 'blocked', reason: 'Facebook chặn truy cập trong lúc rà tên'};
  }
  if (selectors.unavailable && [...document.querySelectorAll(selectors.unavailable)].some(visible)) {
    return {pageId, kind: 'unavailable', reason: 'Facebook báo không xem được nội dung'};
  }
  if (!/^\d+$/.test(pageId) || location.protocol !== 'https:'
      || !/^(?:www\.|m\.|web\.)?facebook\.com$/i.test(location.hostname)) {
    return unverified('URL hoặc Page ID không hợp lệ');
  }
  const headers = [...document.querySelectorAll(selectors.header)].filter(visible);
  if (headers.length !== 1) return unverified('Chưa xác định được vùng tiêu đề của Page');
  const [header] = headers;
  const names = [...new Set([...header.querySelectorAll(selectors.heading)]
    .filter(visible).map(element => clean(element.innerText)).filter(validName))];
  if (names.length !== 1) return unverified('Tiêu đề Page chưa rõ hoặc còn đang tải');

  const liveId = pageIdentity(location.href);
  const ogId = pageIdentity(document.querySelector('meta[property="og:url"]')?.content);
  const canonicalId = pageIdentity(document.querySelector('link[rel="canonical"]')?.href);
  const headerIds = selectors.selfLink
    ? [...header.querySelectorAll(selectors.selfLink)].filter(visible).map(link => pageIdentity(link.href)).filter(Boolean)
    : [];
  const independentIds = [ogId, canonicalId, ...headerIds].filter(Boolean);
  if ((liveId && liveId !== pageId) || independentIds.some(id => id !== pageId)) {
    return unverified('Page ID không khớp');
  }
  if (!headerIds.includes(pageId) && (liveId !== pageId || !independentIds.includes(pageId))) {
    return unverified('Chưa đủ bằng chứng để khớp tên với Page ID');
  }
  const ogName = clean(document.querySelector('meta[property="og:title"]')?.content).replace(/\s*\|\s*Facebook$/i, '').trim();
  if (ogId === pageId && validName(ogName) && ogName !== names[0]) {
    return unverified('Tên trên tiêu đề và metadata chưa khớp');
  }
  return {pageId, observedPageId: pageId, kind: 'verified', name: names[0]};
}

module.exports = {readConfirmedPageName};
