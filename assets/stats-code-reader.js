'use strict';

// Packaged Code Mode DOM reader for /stats-fanpage. Fetch this file as text and
// inject `readStatsGrid` into the browser page via tools.browser.evaluate.

function readStatsGrid(args) {
  const clean = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const visible = el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const parseCountText = value => {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    const text = String(value == null ? '' : value).normalize('NFC').trim().toUpperCase()
      .replace(/\u00a0/g, ' ').replace(/\s*(?:LƯỢT XEM|VIEWS?)\s*$/, '').trim();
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
    const scale = match[2] === 'T' ? 1e12 : (match[2] === 'TRIỆU' ? 1e6 : 1);
    const unit = match[2] && match[2] !== 'T' && match[2] !== 'TRIỆU'
      ? ({K: 1e3, NGHÌN: 1e3, NGÀN: 1e3, M: 1e6, B: 1e9, TỶ: 1e9, TỈ: 1e9}[match[2]] || 1)
      : scale;
    const result = Number(number) * unit;
    return Number.isFinite(result) && result >= 0 ? Math.round(result) : null;
  };
  // Facebook Reel card parser: K = 1,000 and T = 1,000,000 (Vietnamese UI).
  const parseReelCount = value => {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    const text = String(value == null ? '' : value).normalize('NFC').trim().toUpperCase()
      .replace(/\u00a0/g, ' ').replace(/\s*(?:LƯỢT XEM|VIEWS?)\s*$/, '').trim();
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
    const scale = {K: 1e3, NGHÌN: 1e3, NGÀN: 1e3, T: 1e6, M: 1e6, TRIỆU: 1e6, B: 1e9, TỶ: 1e9, TỈ: 1e9}[match[2]] || 1;
    const result = Number(number) * scale;
    return Number.isFinite(result) && result >= 0 ? Math.round(result) : null;
  };
  const GENERIC_PAGE_NAMES = /^(?:quản lý|quản lý trang|page management|facebook|reels|thước phim|trang chủ|watch|video)$/i;
  const LOGIN_HINT_TEXT = /(?:đăng nhập vào facebook|đăng nhập để tiếp tục|log in to facebook|log into facebook|log in to continue|bạn cần đăng nhập|you must log in|please log in|tạo tài khoản mới|create new account)/i;
  const LOGIN_HEADING_NAMES = /^(?:đăng nhập(?:\s+vào facebook)?|log\s?in(?:\s+to facebook)?|log into facebook|sign up|create new account|tạo tài khoản mới|đăng ký)$/i;
  const sanitizePageName = value => {
    let text = clean(value);
    if (!text) return '';
    text = text.replace(/\s+\d[\d.,]*\s*(?:K|M|B|T|TRIỆU|TỶ|NGHÌN|NGÀN)\b.*$/i, '').trim();
    text = text.replace(/\s+\d[\d.,]*(?:\s+\d[\d.,]*)+$/, '').trim();
    if (!text || text.length > 64) return '';
    if (GENERIC_PAGE_NAMES.test(text) || LOGIN_HEADING_NAMES.test(text)) return '';
    if (/^(?:https?:\/\/|www\.)/i.test(text) || /^\d+$/.test(text)) return '';
    return text;
  };

  const now = new Date().toISOString();
  const main = document.querySelector('[role="main"]') || document.body;
  const bodyText = document.body && document.body.innerText || '';
  const mainText = main && main.innerText || '';
  const unavailableMatch = bodyText.match(/(?:Bạn hiện không xem được nội dung này|Nội dung này hiện không hiển thị|This content isn't available right now|This content isn’t available right now)/i);
  const temporaryUnavailableMatch = bodyText.match(/(?:Trang này hiện không hiển thị|This Page Isn't Available Right Now|This Page isn’t available right now|This Page is not available right now)/i);
  const accessBlockMatch = bodyText.match(/(?:Bạn tạm thời bị chặn|bạn đang thao tác quá nhanh|you(?:'|’)re posting too fast|you(?:'|’)re doing that too fast|we temporarily blocked|tạm thời không thể thực hiện|action block|too-fast-use|hoạt động bất thường|truy cập bất thường|hành vi truy cập bất thường|unusual activity|unusual traffic|suspicious activity|we(?:'|’)ve detected unusual|we have detected unusual|chúng tôi (?:đã )?phát hiện (?:hoạt động|hành vi) bất thường)/i);
  const checkpointMatch = /\/checkpoint(?:\/|\?|$)/i.test(location.href) || /(xác minh bảo mật|security check|confirm your identity|we need to confirm|enter the security code|tài khoản của bạn đã bị khóa|your account has been locked)/i.test(bodyText);
  const loginUrl = /\/login(?:\/|\.php|\?|$)/i.test(location.href);
  const loginDialog = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => LOGIN_HINT_TEXT.test((d.innerText || '').trim()) || !!d.querySelector('input[name="email"], input[name="pass"], input[type="password"]'));
  const loginInput = [...document.querySelectorAll('input[name="email"], input[name="pass"], input[type="password"]')].filter(visible).length > 0;
  const loginWallMessage = loginUrl ? 'Facebook yêu cầu đăng nhập' : (loginDialog || loginInput) ? 'Facebook hiển thị lời nhắc đăng nhập' : '';

  const urlId = (() => {
    try {
      const u = new URL(location.href);
      return u.searchParams.get('id') || (u.pathname.match(/\/profile\/(\d+)/) || [])[1] || '';
    } catch {
      return '';
    }
  })();
  const cleanTitleSuffix = value => clean(value).replace(/\s*[|\-–—]\s*Facebook\s*$/i, '').trim();
  const lines = mainText.split('\n').map(x => x.trim()).filter(Boolean);
  const followLine = lines.find(x => /^\d[\d.,]*\s*(?:K|M|B|T|NGHÌN|NGÀN|TRIỆU|TỶ|TỈ)?\s*(?:người theo dõi|followers?)\b/i.test(x));
  const followIdx = followLine ? lines.indexOf(followLine) : -1;
  let pageName = '';
  let pageNameSource = '';
  for (const heading of [...main.querySelectorAll('h1')].filter(visible)) {
    const leadingNode = [...(heading.childNodes || [])].find(node => node.nodeType === 3 && clean(node.nodeValue)) || null;
    const candidate = sanitizePageName(cleanTitleSuffix(leadingNode ? leadingNode.nodeValue : (heading.innerText || heading.textContent || '')));
    if (candidate) { pageName = candidate; pageNameSource = 'heading'; break; }
  }
  if (!pageName) {
    const ogTitle = cleanTitleSuffix(document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '');
    const ogUrl = String(document.querySelector('meta[property="og:url"]')?.getAttribute('content') || '');
    const ogId = (() => {
      if (!ogUrl) return '';
      try {
        const u = new URL(ogUrl, location.href);
        return u.searchParams.get('id') || (u.pathname.match(/\/profile\/(\d+)/) || [])[1] || '';
      } catch { return ''; }
    })();
    const expected = args.pageId == null ? '' : String(args.pageId);
    const verifiedOgTitle = expected && ogTitle && ((ogId && ogId === expected) || (!ogId && urlId === expected));
    if (verifiedOgTitle) {
      const candidate = sanitizePageName(ogTitle);
      if (candidate) { pageName = candidate; pageNameSource = 'og:title'; }
    }
  }
  if (!pageName && followIdx > 0) {
    const candidate = sanitizePageName(lines[followIdx - 1]);
    if (candidate) { pageName = candidate; pageNameSource = 'followers-line'; }
  }
  if (!pageName) {
    const candidates = [...main.querySelectorAll('span,a,strong')].filter(visible).filter(el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const text = clean(el.textContent);
      return r.y < 320 && parseFloat(s.fontSize) >= 20 && Number(s.fontWeight) >= 600 && text.length > 0 && text.length <= 64;
    }).map(el => sanitizePageName(el.textContent)).filter(Boolean);
    if (candidates[0]) { pageName = candidates[0]; pageNameSource = 'bold-span'; }
  }
  let followers = null;
  if (followLine) {
    const match = followLine.match(/^(\d[\d.,]*)\s*(K|M|B|T|NGHÌN|NGÀN|TRIỆU|TỶ|TỈ)?\s*(?:người theo dõi|followers?)/i);
    if (match) followers = parseCountText(String(match[1]) + (match[2] || ''));
  }

  const cards = [];
  const seen = new Set();
  let domOrder = 0;
  const limit = Number(args.reelsPerPage || 5);
  for (const a of [...document.querySelectorAll('a[href*="/reel/"]')].filter(visible)) {
    const match = String(a.href || '').match(/\/reel\/(\d+)/);
    if (!match) continue;
    const rect = a.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) continue;
    const id = match[1];
    if (seen.has(id)) continue;
    const cardLines = (a.innerText || '').split('\n').map(x => x.trim()).filter(Boolean);
    const viewsText = cardLines.find(x => /^\d[\d.,]*\s*(?:K|M|B|T|NGHÌN|NGÀN|TRIỆU|TỶ|TỈ)?(?:\s*(?:LƯỢT XEM|VIEWS?))?$/i.test(x)) || clean(a.innerText || a.getAttribute('aria-label') || '');
    const views = parseReelCount(viewsText);
    seen.add(id);
    cards.push({id, url: a.href, views, viewsText, observedAt: now, slot: cards.length + 1, domOrder: domOrder++, pinned: false});
    if (cards.length >= limit) break;
  }
  const explicitEmpty = cards.length === 0 && /(?:chưa có thước phim|chưa đăng thước phim|no reels|no videos yet|hasn't shared any reels)/i.test(mainText + ' ' + bodyText);
  const reelsSection = /(?:thước phim của|reels\b)/i.test(mainText);
  return {
    pageName,
    pageNameSource,
    followers,
    cards,
    observedAt: now,
    explicitEmpty,
    gridConfirmed: cards.length > 0 && cards.length <= limit && (Boolean(pageName) || reelsSection),
    pendingNextReel: false,
    unavailableMessage: unavailableMatch ? clean(unavailableMatch[0]) : '',
    temporaryUnavailableMessage: temporaryUnavailableMatch ? clean(temporaryUnavailableMatch[0]) : '',
    accessBlockMessage: accessBlockMatch ? clean(accessBlockMatch[0]) : '',
    checkpointMessage: checkpointMatch ? 'Checkpoint/security verification detected' : '',
    loginWallMessage,
    identityMismatch: Boolean(args.pageId && urlId && urlId !== String(args.pageId)),
    url: location.href
  };
}


function parseFacebookReelCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const text = String(value == null ? '' : value).normalize('NFC').trim().toUpperCase()
    .replace(/\u00a0/g, ' ').replace(/\s*(?:LƯỢT XEM|VIEWS?)\s*$/, '').trim();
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
  const scale = {K: 1e3, NGHÌN: 1e3, NGÀN: 1e3, T: 1e6, M: 1e6, TRIỆU: 1e6, B: 1e9, TỶ: 1e9, TỈ: 1e9}[match[2]] || 1;
  const result = Number(number) * scale;
  return Number.isFinite(result) && result >= 0 ? Math.round(result) : null;
}


if (typeof module !== 'undefined' && module.exports) module.exports = {readStatsGrid, parseFacebookReelCount};
