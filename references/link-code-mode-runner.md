# Packaged Code Mode runner/reader for `/auto-update-link`

Use this on the OpenCode Code Mode transport (`tools.browser.*`). This is the single execution path for the Facebook link scan: do not write another comment reader, comment queue or per-comment DOM script. A Playwright `tab` runtime may reuse `readActiveReel` from `assets/link-code-reader.js` through the shared `createDirectDomReader` contract in `direct-dom-reading.md`, without the Code Mode runner.

## Files

- `assets/link-code-reader.js` - self-contained read-only DOM reader (`readActiveReel`). The runner fetches it as text and injects it into the retained Facebook tab with `tools.browser.evaluate`. It reads active Page identity/name, Reel identity, official unavailable/access-block/checkpoint panels, the active loaded Comment control count, open comment panel state, displayed top-level comments in display order (`id`, `commentId`, `authorName`, `authorId`, `authorProfileUrl`, `authorLinkTexts`, `hasAuthorBadge`, `text`, body `anchors`, `hasSeeMore`, `seeMoreLabel`), and more-comments loading/count controls (`Xem thêm bình luận` / `View more comments`, e.g. `6/255`).
- `assets/link-code-runner.js` - fixed Code Mode runner template. Code Mode cannot import or `eval` local JS modules, so copy this file body into `execute` with only these four placeholders replaced:
  - `__FB_TOOL_TAB_IDS_JSON__` → retained task tab IDs array (1..`linkMaxWorkers`, never more than `maxPageWorkers`)
  - `__FB_TOOL_CANDIDATES_JSON__` → ordered stored `☣️` candidate array `[{"pageId","pageName","pageUrl","reelId","reelUrl"}]`
  - `__FB_TOOL_CHECKPOINT_JSON__` → prior `link-checkpoint.json` object, or `null` for a fresh run
  - `__FB_TOOL_RULES_JSON__` → the loaded `config/rules.json` object
- The runner itself fetches the packaged `assets/link-code-reader.js` and `scripts/url-rules.js` (raw GitHub with jsDelivr fallback), so the reader and URL contract are never retyped. `pageCommentLinkDecision` runs outside the DOM reader on the returned observation data only.

## Flow

1. Follow `slash/auto-update-link.md`. Start the timer, prepare the run directory/profile, and require the pinned `current` report. Inventory browser tabs once and retain usable Facebook task tabs per `browser-tabs.md`; only open one Facebook tab when no usable task tab exists. Do not open extra tabs merely to fill the pool. Use at most `min(available usable tabs, linkMaxWorkers, maxPageWorkers)`.
2. Build candidates by traversing `current.pageOrder` and each Page's `reelOrder`; include only stored Reels marked `☣️` (skip `❌` and `✅`, no Views threshold, no fresh metric/ID discovery). Each candidate carries the stored Page ID/name/URL, full Reel ID and URL.
3. On a fresh run use `null` checkpoint. On resuming the same run, read `RUN_DIRECTORY/link-checkpoint.json` if present and pass it unchanged. The checkpoint is run-local scratch data (schema `fb_tool_link_checkpoint`, `runKey`, `resolved`, `blockedPages`, `updatedAt`), never report schema data. Already resolved Reels and officially skipped Pages are skipped by the runner.
4. Read `assets/link-code-runner.js`, replace the four placeholders, and send the resulting code to `execute`. The runner processes up to `linkRunnerBatchReels` (default 8) unresolved candidates per call, with one worker lane per supplied retained tab (no same-tab overlap). It follows the shared `linkActionPauseMs` / `uiPollIntervalMs` / `commentRenderTimeoutMs` / `linkBlockBackoffMs` rules and returns:
   - `ok`: `true` when the batch ended without a global stop (official Page skips are handled outcomes and keep `ok: true`);
   - `stopped`: `null` or `{code, message, reelId, reelUrl}` (`ACCESS_BLOCK`, `CHECKPOINT`, `UNRESOLVED_*`);
   - `results`: this call's resolved records (`result: "linked" | "preserved"`, `method: "visible" | "expanded" | "zero-comments" | "empty-comments" | "complete-comments"`, `batchCount`, `commentsScanned`, `commentId`, `runErrors`-free diagnostics);
   - `pageErrors`: official content-unavailable Page skip entries ready for `runErrors` (`command: "/auto-update-link"`, Page/Reel identity/URL, exact message, `checkedAt`);
   - `checkpoint`: updated checkpoint to write to `RUN_DIRECTORY/link-checkpoint.json` after every call;
   - `summary`: counts (`linkedThisCall`, `preservedThisCall`, `skippedPageCount`, `pendingCount`, `hasMore`, `elapsedMs`).
5. Write the returned `checkpoint` to `RUN_DIRECTORY/link-checkpoint.json` immediately after each runner call, including partial/stopped calls. Apply confirmed linked results (`result: "linked"`) to the working state for the exact Page + Reel IDs; keep preserved `☣️` markers unchanged.
6. Repeat the runner call with the same candidates and the saved `checkpoint` while `ok: true` and `summary.hasMore: true`. When `ok: false`, stop issuing UI work for this run, keep the checkpoint/results, and follow `retry-policy.md`: for `ACCESS_BLOCK` / `CHECKPOINT` wait at least `linkBlockBackoffMs` before retrying with a reduced pool or report the blocker; for `UNRESOLVED_*` retry the unfinished records later under the persistent retry policy. Never finalize an unresolved/blocked run as complete.
7. When `ok: true` and `summary.hasMore: false`, every candidate is either resolved or on an officially skipped Page. Build one `/auto-update-link` candidate report preserving current metrics, baselines and `history.full`; update only Linked for linked results; use `pageErrors` (deduped to one entry per skipped Page) as `runErrors` when non-empty, otherwise omit `runErrors`. Finalize once with `COMMAND=/auto-update-link`, publish the fresh state, print the exact `chatSummary`, and end with the elapsed timer line.

## Reader and URL contract notes

- Author qualification happens before `pageCommentLinkDecision`: numeric Page ID matched from the author profile link, canonical Page profile path, or exact Page name plus the `Tác giả` / `Author` badge. Never qualify another author by a first-avatar/name anchor guess or scan replies.
- The reader excludes author/avatar/timestamp/interface anchors from body anchors; body-level HTTP(S) links and link-preview-card anchors inside the qualified comment are the URL candidates. The first qualifying visible body URL resolves `✅` immediately; only `expand` permits one See-more expansion for that same comment, then reread in place. Never open a detected destination or preview.
- URL extraction from `scripts/url-rules.js` rejects file names/extensions (`image.png`, `video.mp4`) and Vietnamese abbreviations (`TP.HCM`, `TP.HN`, `U.S.A`, `e.g.`), accepts explicit `http(s)://` / `www.` / valid bare domains (`example.com`, `shop.tiktok.com/x`, `bit.ly/abc`), unwraps `l.facebook.com/l.php?u=...` without opening it, and keeps current-Reel-URL exclusion.
- A loaded Comment control showing explicit `0` is confirmed by a second loaded read at `uiPollIntervalMs` before preserving `☣️` without opening comments. A missing/unrendered control is not zero. An empty comment panel immediately after opening is loading; poll in place without re-navigating.
- `Bạn hiện không xem được nội dung này` / equivalent content-unavailable panel becomes one `pageErrors` entry for the owning Page and skips its remaining Reels. `Trang này hiện không hiển thị` / equivalent temporary Page-not-available panel is retried and never becomes a terminal skip.
- Do not print raw captured comment data to chat; only the finalizer `chatSummary` and diagnostics required by the slash file.
