'use strict';

// Packaged Code Mode DOM reader for /auto-update-link. Fetch this file as text
// and inject `readActiveReel` into the retained Facebook tab via
// tools.browser.evaluate. The function is read-only: it never clicks, scrolls,
// expands, sorts or mutates the page.

function readActiveReel(args) {
  args = args || {};
  const clean = value => String(value == null ? '' : value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const visible = el => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  };
  const attr = (el, name) => clean(el && el.getAttribute ? el.getAttribute(name) : '');
  const hrefOf = el => {
    if (!el) return '';
    try { return String(el.href || el.getAttribute('href') || ''); } catch (_) { return String(el.getAttribute && el.getAttribute('href') || ''); }
  };
  const parseCount = value => {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    const text = clean(value).normalize('NFC').toUpperCase()
      .replace(/\s*(?:BÌNH LUẬN|COMMENTS?)\s*$/, '').trim();
    const match = text.match(/^(\d[\d.,]*)(?:\s*(NGHÌN|NGÀN|TRIỆU|TỶ|TỈ|K|M|B|T))?$/u);
    if (!match) return null;
    let number = match[1];
    if (match[2]) {
      if ((number.match(/[.,]/g) || []).length > 1) return null;
      number = number.replace(',', '.');
    } else if (/^\d{1,3}(?:[.,]\d{3})+$/.test(number)) {
      number = number.replace(/[.,]/g, '');
    } else if (/[.,]/.test(number)) {
      return null;
    }
    const scale = {K: 1e3, NGHÌN: 1e3, NGÀN: 1e3, M: 1e6, TRIỆU: 1e6, B: 1e9, TỶ: 1e9, TỈ: 1e9, T: 1e12}[match[2]] || 1;
    const result = Number(number) * scale;
    return Number.isFinite(result) && result >= 0 ? Math.round(result) : null;
  };
  const hashText = value => {
    let hash = 2166136261;
    const text = String(value || '');
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  };
  const now = new Date().toISOString();
  const href = String(location.href || '');
  let locationUrl = null;
  try { locationUrl = new URL(href); } catch (_) { locationUrl = null; }
  const reelMatch = locationUrl && locationUrl.pathname.match(/\/(?:reels?|videos?)\/(\d+)/i);
  const reelId = reelMatch ? reelMatch[1] : '';
  const bodyText = (document.body && document.body.innerText) || '';
  const unavailableMatch = bodyText.match(/(?:Bạn hiện không xem được nội dung này|Nội dung này hiện không hiển thị|This content isn['’]t available right now)/i);
  const pageUnavailableMatch = bodyText.match(/(?:Trang này hiện không hiển thị|This Page Isn['’]t Available Right Now|This Page isn['’]t available right now|This Page is not available right now)/i);
  const accessBlockMatch = bodyText.match(/(?:Bạn tạm thời bị chặn|bạn đang thao tác quá nhanh|you(?:['’]re| are) posting too fast|we temporarily blocked|tạm thời không thể thực hiện|action block|too-fast-use)/i);
  const checkpointMatch = /\/checkpoint(?:\/|\?|$)/i.test(href) || /(?:xác minh bảo mật|security check|confirm your identity|we need to confirm|enter the security code|tài khoản của bạn đã bị khóa|your account has been locked)/i.test(bodyText);

  const mainCandidates = [...document.querySelectorAll('[role="main"]')].filter(visible);
  const main = mainCandidates[0] || document.querySelector('[role="main"]') || document.body;

  const numericProfileId = rawHref => {
    if (!rawHref) return '';
    try {
      const url = new URL(rawHref, location.origin);
      if (!/(?:^|\.)facebook\.com$/i.test(url.hostname) && !/(?:^|\.)fb\.com$/i.test(url.hostname)) return '';
      if (/^\/profile\.php$/i.test(url.pathname)) {
        const id = url.searchParams.get('id') || '';
        return /^\d+$/.test(id) ? id : '';
      }
      const profileMatch = url.pathname.match(/^\/profile\/(\d+)(?:\/|$)/i);
      if (profileMatch) return profileMatch[1];
      const numericQuery = url.searchParams.get('id') || '';
      if (/^\d+$/.test(numericQuery) && /^\/(?:pages\/|people\/)/i.test(url.pathname)) return numericQuery;
      return '';
    } catch (_) { return ''; }
  };
  const isTimestampHref = rawHref => {
    if (!rawHref) return false;
    try {
      const url = new URL(rawHref, location.origin);
      const pathMatch = url.pathname.match(/^\/(?:reels?|videos?)\/(\d+)/i);
      if (!pathMatch) return false;
      return url.searchParams.has('comment_id') || /comment_id=/i.test(url.search);
    } catch (_) { return false; }
  };
  const isProfileLikeHref = rawHref => {
    if (!rawHref || isTimestampHref(rawHref)) return false;
    try {
      const url = new URL(rawHref, location.origin);
      if (!/(?:^|\.)facebook\.com$/i.test(url.hostname) && !/(?:^|\.)fb\.com$/i.test(url.hostname)) return false;
      if (/^\/profile\.php$/i.test(url.pathname)) return Boolean(url.searchParams.get('id'));
      if (/^\/profile\/\d+(?:\/|$)/i.test(url.pathname)) return true;
      if (/^\/(?:pages|people)\//i.test(url.pathname)) return true;
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments.length === 1 && !/^(?:reel|reels|watch|groups|share|story|stories|photo|videos?|marketplace|events|gaming|fundraisers|hashtag|search|settings|notifications|messages|bookmarks)$/i.test(segments[0])) {
        return url.searchParams.has('comment_id') || url.searchParams.has('id') || url.searchParams.has('mibextid');
      }
      return false;
    } catch (_) { return false; }
  };

  const mainAnchors = [...main.querySelectorAll('a[href]')].filter(visible);
  const pageProfileAnchors = mainAnchors.filter(anchor => numericProfileId(hrefOf(anchor)));
  const observedPageIds = [];
  for (const anchor of pageProfileAnchors) {
    const id = numericProfileId(hrefOf(anchor));
    if (id && !observedPageIds.includes(id)) observedPageIds.push(id);
  }
  const expectedPageId = String(args.pageId == null ? '' : args.pageId);
  let pageId = expectedPageId && observedPageIds.includes(expectedPageId)
    ? expectedPageId
    : (observedPageIds[0] || '');
  let pageName = '';
  for (const anchor of pageProfileAnchors) {
    if (pageId && numericProfileId(hrefOf(anchor)) !== pageId) continue;
    const text = clean(anchor.innerText || anchor.textContent);
    if (text && text.length <= 80 && !/^(?:Facebook|Theo dõi|Follow|Xem video|See video)$/i.test(text)) {
      pageName = text;
      break;
    }
  }
  if (!pageName) {
    const headings = [...main.querySelectorAll('h1,h2,strong')].filter(visible)
      .map(el => clean(el.innerText || el.textContent))
      .filter(text => text && text.length <= 80 && !/[·]/.test(text) && !/^(?:Bình luận|Comments?|Xem video|See video|Watch video|Reels?|Thước phim|Follow|Theo dõi|Xem thêm|See more)$/i.test(text));
    pageName = headings[0] || '';
  }
  const expectedReelId = String(args.reelId == null ? '' : args.reelId);
  const reelIdentityMismatch = Boolean(expectedReelId && reelId !== expectedReelId);
  const pageIdentityMismatch = Boolean(expectedPageId && pageId && pageId !== expectedPageId);
  const identityMismatch = reelIdentityMismatch || pageIdentityMismatch;

  const isCommentControl = el => {
    if (!el || !visible(el)) return false;
    const aria = attr(el, 'aria-label');
    const text = clean(el.innerText || el.textContent);
    const probe = aria || text;
    if (!/^(?:Bình luận|Comment|Comments)(?:$|[,\s])/i.test(probe)) return false;
    if (/^(?:Bình luận dưới tên|Comment by|Bình luận bằng|Comment with|Bình luận với tư cách|Comment as)/i.test(probe)) return false;
    return true;
  };
  const commentControlElements = [...main.querySelectorAll('button,[role="button"]')].filter(isCommentControl);
  const viewportHeight = Number(window.innerHeight || document.documentElement.clientHeight || 0);
  const controlsInView = commentControlElements.map(el => ({el, rect: el.getBoundingClientRect()}))
    .filter(item => item.rect.bottom > 0 && (viewportHeight <= 0 || item.rect.top < viewportHeight));
  const controlItem = (controlsInView.length ? controlsInView : commentControlElements.map(el => ({el, rect: el.getBoundingClientRect()})))
    .sort((left, right) => {
      const leftInView = left.rect.top >= -2 && (viewportHeight <= 0 || left.rect.top < viewportHeight) ? 0 : 1;
      const rightInView = right.rect.top >= -2 && (viewportHeight <= 0 || right.rect.top < viewportHeight) ? 0 : 1;
      if (leftInView !== rightInView) return leftInView - rightInView;
      return left.rect.top - right.rect.top;
    })[0] || null;
  let commentCount = null;
  let commentCountText = '';
  if (controlItem) {
    const aria = attr(controlItem.el, 'aria-label');
    const text = clean(controlItem.el.innerText || controlItem.el.textContent);
    const ariaCount = aria.match(/(\d[\d.,]*)\s*(K|M|B|T|NGHÌN|NGÀN|TRIỆU|TỶ|TỈ)?\s*(?:bình luận|comments?)\b/i)
      || aria.match(/(?:bình luận|comments?)[^\d]*(\d[\d.,]*)\s*(K|M|B|T|NGHÌN|NGÀN|TRIỆU|TỶ|TỈ)?/i);
    if (ariaCount) {
      commentCountText = String(ariaCount[1]) + (ariaCount[2] || '');
      commentCount = parseCount(commentCountText);
    }
    if (commentCount === null && text) {
      const parsed = parseCount(text);
      if (parsed !== null) { commentCount = parsed; commentCountText = text; }
    }
  }
  const commentControl = {
    found: Boolean(controlItem),
    loaded: Boolean(controlItem),
    count: commentCount,
    countText: commentCountText,
    text: controlItem ? clean(controlItem.el.innerText || controlItem.el.textContent) : '',
    ariaLabel: controlItem ? attr(controlItem.el, 'aria-label') : ''
  };

  const panels = [...document.querySelectorAll('[role="complementary"]')].filter(visible);
  const panel = panels.find(el => {
    if (el.querySelector('[role="article"]')) return true;
    if ([...el.querySelectorAll('[role="textbox"],textarea')].some(visible)) return true;
    const text = clean(el.innerText || el.textContent);
    return /(?:^|\s)(?:Bình luận|Comments?)(?:\s|$)/i.test(text);
  }) || null;

  const parseArticle = (article, index) => {
    const ariaLabel = attr(article, 'aria-label');
    const anchors = [...article.querySelectorAll('a[href]')].filter(visible);
    const profileAnchors = anchors.filter(anchor => isProfileLikeHref(hrefOf(anchor)));
    const authorAnchor = profileAnchors.find(anchor => clean(anchor.innerText || anchor.textContent))
      || profileAnchors[0] || null;
    const authorProfileUrl = authorAnchor ? hrefOf(authorAnchor) : '';
    const authorId = numericProfileId(authorProfileUrl);
    const authorLinkTexts = [];
    for (const anchor of profileAnchors) {
      const text = clean(anchor.innerText || anchor.textContent);
      if (text && !authorLinkTexts.includes(text)) authorLinkTexts.push(text);
    }
    let authorName = authorAnchor ? clean(authorAnchor.innerText || authorAnchor.textContent) : '';
    if (!authorName) authorName = authorLinkTexts[0] || '';
    if (!authorName && ariaLabel) {
      const labelMatch = ariaLabel.match(/^(?:Bình luận dưới tên|Comment by)\s+(.+?)(?:\s+(?:vào|on|at)\s+|$)/i);
      if (labelMatch) authorName = clean(labelMatch[1]);
    }

    const articleChildren = [...article.children].filter(visible);
    let contentRoot = null;
    if (authorAnchor) {
      let node = authorAnchor;
      while (node && node.parentElement && node.parentElement !== article) node = node.parentElement;
      if (node && node !== article && node.parentElement === article) contentRoot = node;
    }
    if (!contentRoot) {
      contentRoot = articleChildren.find(child => clean(child.innerText || child.textContent)) || article;
    }

    let headerRoot = null;
    if (authorAnchor) {
      const authorTop = authorAnchor.getBoundingClientRect().top;
      let node = authorAnchor;
      while (node && node !== contentRoot && node.parentElement && contentRoot.contains(node)) {
        const parent = node.parentElement;
        if (parent === contentRoot) break;
        const siblings = [...parent.children].filter(el => el !== node && visible(el));
        const hasBodySibling = siblings.some(el => {
          const text = clean(el.innerText || el.textContent);
          if (!text) return false;
          if (el.getBoundingClientRect().top <= authorTop + 6) return false;
          return !/^(?:Trả lời|Reply|Xem bản dịch|See translation|Xem thêm|See more)$/i.test(text);
        });
        if (hasBodySibling) { headerRoot = node; break; }
        node = parent;
      }
    }

    const hasActionControl = el => [...el.querySelectorAll('[role="button"],button,[role="presentation"]')].some(control =>
      visible(control) && /^(?:Trả lời|Reply|Xem bản dịch|See translation)$/i.test(clean(control.innerText || control.textContent)));
    const contentChildren = [...contentRoot.children].filter(visible);
    const actionRoot = contentChildren.find(hasActionControl) || null;
    const avatarRoot = articleChildren.find(child => !child.contains(authorAnchor) && !clean(child.innerText || child.textContent)) || null;

    const skipped = el => {
      if (!el) return true;
      if (headerRoot && headerRoot.contains(el)) return true;
      if (actionRoot && actionRoot.contains(el)) return true;
      if (avatarRoot && avatarRoot.contains(el)) return true;
      if (el.closest && el.closest('svg')) return true;
      return /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(el.tagName || '');
    };
    const textParts = [];
    const excludedTextAnchor = parent => {
      const anchor = parent.closest && parent.closest('a[href]');
      if (!anchor) return false;
      if (anchor === authorAnchor || isTimestampHref(hrefOf(anchor))) return true;
      if (!headerRoot && isProfileLikeHref(hrefOf(anchor)) && /[?&]comment_id=/.test(hrefOf(anchor))) return true;
      return false;
    };
    if (document.createTreeWalker) {
      const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
      let textNode = walker.nextNode();
      while (textNode) {
        const parent = textNode.parentElement;
        if (parent && !skipped(parent) && !excludedTextAnchor(parent) && visible(parent)) {
          const part = clean(textNode.nodeValue);
          if (part) textParts.push(part);
        }
        textNode = walker.nextNode();
      }
    }
    let bodyTextValue = clean(textParts.join(' '));
    if (!bodyTextValue) {
      const rawText = clean(article.innerText || article.textContent);
      if (authorName && rawText.startsWith(authorName)) bodyTextValue = clean(rawText.slice(authorName.length));
    }
    const bodyAnchors = [];
    const isTimestampAnchor = anchor => isTimestampHref(hrefOf(anchor));
    const isCommentProfileAnchor = anchor => isProfileLikeHref(hrefOf(anchor)) && /[?&]comment_id=/.test(hrefOf(anchor));
    const timestampAnchors = anchors.filter(isTimestampAnchor);
    for (const anchor of anchors) {
      if (headerRoot && headerRoot.contains(anchor)) continue;
      if (actionRoot && actionRoot.contains(anchor)) continue;
      if (avatarRoot && avatarRoot.contains(anchor)) continue;
      if (anchor === authorAnchor || isTimestampAnchor(anchor)) continue;
      if (!headerRoot && isCommentProfileAnchor(anchor)) continue;
      const target = hrefOf(anchor);
      if (!/^https?:\/\//i.test(target)) continue;
      let normalized = target;
      try {
        const parsed = new URL(target);
        parsed.hash = '';
        normalized = parsed.href;
      } catch (_) { /* keep the visible HTTP(S) href */ }
      if (!bodyAnchors.includes(normalized)) bodyAnchors.push(normalized);
    }
    const seeMoreButtons = [...article.querySelectorAll('[role="button"],button')].filter(control => {
      if (!visible(control)) return false;
      if (headerRoot && headerRoot.contains(control)) return false;
      if (actionRoot && actionRoot.contains(control)) return false;
      const text = clean(control.innerText || control.textContent);
      return /^(?:Xem thêm|See more)$/i.test(text);
    });
    const seeMoreButton = seeMoreButtons[0] || null;
    const seeMoreLabel = seeMoreButton ? clean(seeMoreButton.innerText || seeMoreButton.textContent) : '';
    const hasSeeMore = Boolean(seeMoreButton);
    const badgeRoot = headerRoot || article;
    const hasAuthorBadge = [...badgeRoot.querySelectorAll('span,div,a')].some(el =>
      visible(el) && /^(?:Tác giả|Author)$/i.test(clean(el.innerText || el.textContent)));

    let commentId = '';
    for (const anchor of timestampAnchors) {
      const match = hrefOf(anchor).match(/[?&]comment_id=(\d+)/);
      if (match) { commentId = match[1]; break; }
    }
    if (!commentId) {
      for (const anchor of anchors) {
        const match = hrefOf(anchor).match(/[?&]comment_id=(\d+)/);
        if (match) { commentId = match[1]; break; }
      }
    }
    const id = commentId || ('c_' + hashText(ariaLabel + '|' + authorName + '|' + clean(article.innerText || article.textContent).slice(0, 160)));
    return {
      index,
      id,
      commentId,
      authorName,
      authorId,
      authorProfileUrl,
      authorLinkTexts,
      hasAuthorBadge,
      text: bodyTextValue,
      anchors: bodyAnchors,
      hasSeeMore,
      seeMoreLabel,
      ariaLabel
    };
  };

  let panelState = {
    open: false,
    loaded: false,
    loading: false,
    busy: false,
    emptyState: false,
    articleCount: 0,
    comments: [],
    hasMoreComments: false,
    moreControlText: '',
    moreLoaded: null,
    moreTotal: null,
    sortControlText: ''
  };
  if (panel) {
    const topLevelArticles = [...panel.querySelectorAll('[role="article"]')].filter(article => {
      if (!visible(article)) return false;
      const ancestor = article.parentElement && article.parentElement.closest('[role="article"]');
      return !ancestor || !panel.contains(ancestor);
    });
    const comments = topLevelArticles.map(parseArticle);
    const panelText = clean(panel.innerText || panel.textContent);
    const emptyState = /(?:Chưa có bình luận nào|No comments yet|Hãy là người đầu tiên bình luận|Be the first to comment)/i.test(panelText);
    const progress = [...panel.querySelectorAll('[role="progressbar"],[aria-busy="true"]')].some(visible);
    const moreButton = [...panel.querySelectorAll('button,[role="button"]')].filter(visible).find(control => {
      if (control.closest('[role="article"]')) return false;
      const text = clean(control.innerText || control.textContent);
      return /^(?:Xem thêm(?: \d+)? bình luận|Xem thêm bình luận|View more comments|View \d+ more comments)$/i.test(text);
    }) || null;
    const moreText = moreButton ? clean(moreButton.innerText || moreButton.textContent) : '';
    let moreLoaded = null;
    let moreTotal = null;
    const moreCountMatch = panelText.match(/(?:Xem thêm(?: \d+)? bình luận|View more comments|View \d+ more comments)\s*(\d+)\s*\/\s*(\d+)/i);
    if (moreCountMatch) {
      moreLoaded = Number(moreCountMatch[1]);
      moreTotal = Number(moreCountMatch[2]);
    }
    const sortControl = [...panel.querySelectorAll('button,[role="button"],[role="combobox"]')].filter(visible).find(control => {
      if (control.closest('[role="article"]')) return false;
      const text = clean(control.innerText || control.textContent) || attr(control, 'aria-label');
      return /^(?:Phù hợp nhất|Mới nhất|Tất cả bình luận|Most relevant|Newest|All comments)$/i.test(text);
    }) || null;
    panelState = {
      open: true,
      loaded: comments.length > 0 || emptyState,
      loading: progress || (comments.length === 0 && !emptyState),
      busy: progress,
      emptyState,
      articleCount: comments.length,
      comments,
      hasMoreComments: Boolean(moreButton),
      moreControlText: moreText,
      moreLoaded,
      moreTotal,
      sortControlText: sortControl ? clean(sortControl.innerText || sortControl.textContent) || attr(sortControl, 'aria-label') : ''
    };
  }

  return {
    url: href,
    observedAt: now,
    documentReady: document.readyState || '',
    reelId,
    pageId,
    pageName,
    expectedReelId,
    expectedPageId,
    identityMismatch,
    reelIdentityMismatch,
    pageIdentityMismatch,
    unavailableMessage: unavailableMatch ? clean(unavailableMatch[0]) : '',
    pageUnavailableMessage: pageUnavailableMatch ? clean(pageUnavailableMatch[0]) : '',
    accessBlockMessage: accessBlockMatch ? clean(accessBlockMatch[0]) : '',
    checkpointMessage: checkpointMatch ? 'Checkpoint/security verification detected' : '',
    commentControl,
    commentPanel: panelState
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = {readActiveReel};
