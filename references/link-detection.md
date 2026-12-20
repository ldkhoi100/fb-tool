# Simple qualifying-link detection

Use `scripts/url-rules.js` as the single URL-normalization contract. Feed it only Page-authored comment-body text, body anchors, anchor destinations, and preview-card destinations; exclude author/profile and Facebook interface anchors before calling it.

Text extraction never treats file names/extensions (`image.png`, `video.mp4`), Vietnamese abbreviations (`TP.HCM`, `TP.HN`, `U.S.A`, `e.g.`) or version numbers (`2.0`) as links. Explicit `http://`, `https://` and `www.` URLs always qualify when well-formed (even when truncated with `…`/`...` or when a Facebook `l.facebook.com/l.php?u=...` wrapper's inner destination cannot be resolved); bare domains require an accepted TLD (`example.com`, `shop.tiktok.com/x`, `bit.ly/abc` work; `.png`, `.mp4`, `.hcm` etc. do not). Multiple Facebook `l.php` wrappers unwrap locally for canonical URL comparison, but the destination is never opened or resolved.

For `/auto-update-link`, collect those DOM observations through the shared direct-function reader in `references/direct-dom-reading.md`. Author qualification and URL decisions run on that returned data; they do not require another DOM representation or a destination visit.

In one DOM read, collect obvious URL candidates from the currently displayed comment-body text and body-level anchors. Accept a simple `http://`, `https://`, `www.`, bare-domain URL, or body-level clickable HTTP(S) destination as soon as it can be normalized locally. A shortened, redirected, tracking, Facebook-wrapped, or Facebook-hosted URL qualifies without resolving or opening it. Use expanded text or preview-card destinations only when no URL is already visible and the comment needs one `Xem thêm` / `See more` expansion.

A Reel is `✅` when at least one such URL exists in a verified Page-authored comment. Do not test reachability, inspect the landing page, judge the target domain, compare the visible text against the anchor destination, require a preview card, or verify redirect chains. Do not count the current Reel URL (including its `/reels/`, `/video/`, `?comment_id=`, `__tn__` or other tracking variants) or Facebook-generated profile/author/interface anchors outside the comment body. Ignore only non-web schemes and text that cannot reasonably be recognized as a URL. Stop at the first qualifying URL and never open it.

## Preview cards

A link-preview card is a qualifying URL, not a preview to inspect: when a Page-authored comment contains a URL, Facebook may render a card with thumbnail, title and domain instead of the raw text. Treat the card's destination anchor (usually `l.facebook.com/l.php?u=…`), its displayed domain, or any body anchor of that card as evidence of a link and set ✅ immediately. Only the Reel/media preview, author/avatar, timestamp, reply and interface anchors are excluded. Never open, expand or resolve the card.

## Auto-update early exit

Use `pageCommentLinkDecision` after qualifying the author, feeding only the current visible comment body and body anchors. It returns `linked` at the first obvious URL; the truncated displayed part is sufficient even while See more is present. A recognizable shortened URL fragment need not expose the complete destination. Set ✅ and move to the next stored Reel immediately. Do not expand, reread, scan remaining comments, inspect previews, or check maliciousness/reputation/reachability/redirects after that result. `expand` is allowed only when no URL is visible and that same qualified author comment has See more; `continue` never permits expanding another author's comment. Destination safety is outside this presence check; keep every detected destination unopened.
