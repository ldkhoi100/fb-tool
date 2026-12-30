# `/auto-update-link`

Machine-local adaptation: before starting, read `node scripts/local-overrides.js notes auto-update-link`; if DOM/CDP drift breaks this workflow, adapt only through the machine-local override store per `../references/local-adaptation.md` (never edit git-tracked skill files; slash usage/structure stays unchanged). Read packaged runner/reader assets via `node scripts/local-overrides.js render <relative-path>`.

Apply `../references/unavailable-content.md` first: retry “Trang này hiện không hiển thị” / Page-not-available until success without a total cap. Only the distinct content-unavailable panel skips the Page and produces an error-bearing report. In the user-facing reply, explain skipped/unchecked items briefly in Vietnamese and keep internal runner/checkpoint diagnostics out of chat.

Always run this command in the OpenCode browser using its browser tools for the normal Facebook link scan. Never substitute MateLogin/CDP, another browser, headless fetches or synthesized/mocked data for that scan. **Direct conversion exception:** when the user explicitly asks to convert stored `☣️` markers directly to `✅` without checking comments (e.g. “chuyển trực tiếp các ☣️ sang ✅”, “đánh dấu ✅ luôn không cần quét”), skip the browser completely and follow **Direct ☣️ → ✅ conversion (user-requested)** below — no tabs, no Code Mode runner, no comment scan.

Load the selected profile from the API, scan Page-authored link comments on eligible Reels and update only Linked.

Apply `../references/browser-tabs.md` before work, during retry/replacement, and before returning.

## Scope

- Prepare the selected profile through `../references/profiles.md` before opening Facebook and require its pinned API report to have a `current` measurement. This includes the latest link-only update if one exists.
- Traverse `current.pageOrder` and each Page's `reelOrder`; assign the next stored Reel marked `☣️` whenever a configured worker is available. Skip `❌` and `✅`. Do not build a separate candidate inventory or use a Views threshold.
- Use stored Page identity, Page name, Reel URL, full Reel ID, and Reel order. Never discover new Reels or refresh any metric, timestamp, Status, ranking, or snapshot.

## Direct ☣️ → ✅ conversion (user-requested)

Use only when the user explicitly requests direct conversion; it replaces the browser scan for that invocation.

1. Start timer (`elapsed.js start`), resolve `CONVERSATION_DIRECTORY` with `conversation-dir.js`, and read `local-overrides.js notes auto-update-link`.
2. Determine targets from the request: if the user names Pages or Reel IDs, pass `--page "<Page name>"` (repeatable), `--page-id ID`, or `--reel-id ID`; if the user asks to convert all stored `☣️` Reels, pass `--all`. If the scope is genuinely ambiguous, ask one short clarification. Only stored `☣️` Reels can change; `✅` and `❌` stay untouched.
3. Do NOT open browser tabs, run `facebook-permissions.js ensure`, or run the Code Mode link runner. The helper calls `prepare` itself (pins the selected profile's current API report), converts only the selected markers, finalizes with command `/auto-update-link`, and publishes under the standing authorization when `--publish` is passed:

   ```sh
   node scripts/auto-link-direct.js CONVERSATION_DIRECTORY RUN_DIRECTORY (--all | --page "<Page name>" ... | --page-id ID | --reel-id ID) [--html] --publish --json
   ```

4. Read the JSON output (`chatSummary`, `updated`, `remainingWarnings`, `publish`). Reply with the exact `chatSummary`, then `Đã chuyển trực tiếp X Reel ☣️ sang ✅; còn Y Reel ☣️.`; when `publish.ok` is true add at most one short confirmation (`Đã cập nhật báo cáo lên fbtool.site.`; for a duplicate response `Báo cáo đã có trên fbtool.site.`). If the helper reports no matching `☣️`, reply `Không có Reel ☣️ nào khớp yêu cầu để chuyển sang ✅.` and do not finalize/publish. On publish failure follow the fresh attachment rule in `state-and-output.md`. End with the elapsed-time line last; keep internal IDs, paths and run metadata out of chat.

## Throughput

Process up to `maxPageWorkers` (3) Reels concurrently using the shared `maxPageWorkers` ceiling; there is no separate link worker setting. A worker that has a final result for one Reel takes the next stored `☣️` immediately; there is no batch barrier and no preloading of a second Reel on the same tab.

Perform exactly one navigation per Reel, then keep every further action on that tab. Replace fixed sleeps with condition polling at `uiPollIntervalMs` until the expected UI appears, bounded by `commentRenderTimeoutMs`, and wait `linkActionPauseMs` before a click, key press, sort, expansion or the next Reel navigation. Combine Reel identity, panel state and the currently displayed comment batch into one direct-function read per poll. Do not re-navigate a Reel to wait for comments, do not reread a resolved Reel, and do not run a rapid reload loop.

Persist a run-local `link-checkpoint.json` after each resolved batch or Reel so an interruption resumes without rescanning. On any temporary action block, too-fast notice or verification requirement, stop new actions, let the pool finish its active Reel, keep confirmed ✅ results, and resume only after at least `linkBlockBackoffMs` with a reduced pool, or report the blocker under `retry-policy.md`. URL parsing follows `scripts/url-rules.js` only: file names/extensions (`image.png`, `video.mp4`) and Vietnamese abbreviations (`TP.HCM`, `TP.HN`, `U.S.A`, `e.g.`) are not links, current-Reel URLs with comment/tracking query parameters are excluded by Reel ID, while visible HTTP(S)/`www.`/valid bare-domain URLs and Facebook-wrapped `l.facebook.com/l.php?u=...` candidates qualify without opening the destination.

The packaged runner implements the configured-worker scan steps below; on Code Mode (`tools.browser.*`) do not hand-run that per-Reel loop. Apply the steps only through `references/link-code-mode-runner.md`.

## Direct-function DOM reads

Read `references/direct-dom-reading.md`. On the OpenCode Code Mode transport (`tools.browser.*`), use the packaged [Code Mode runner/reader](link-code-mode-runner.md) (`assets/link-code-runner.js` + `assets/link-code-reader.js` + `scripts/url-rules.js`) for the link scan; do not write another DOM reader, per-comment selector loop or comment queue. Inventory retained tabs per `../references/browser-tabs.md`, pass retained tab IDs and the stored ☣️ candidates, persist each returned checkpoint, and repeat bounded calls until `summary.hasMore` is false or a stop is reported. For each existing worker tab on a Playwright `tab` runtime, require `readActiveReel` from `assets/link-code-reader.js` and pass it through `createDirectDomReader({tab, rules})` as `const readDom = createDirectDomReader({tab, rules})` for all DOM observations in this command. Do not instantiate the grid adapter, read Views/Followers, or add measurement timestamps just to inspect a link.

Bind the returned function as `const readDom = createDirectDomReader({tab, rules})`, then call `await readDom(readActiveReel, {pageId, pageName, reelId, reelUrl})`. The packaged reader is a self-contained direct function with an explicit return; these arguments come from the one active stored candidate and its grounded observations.

Read the active Reel identity and loaded comment control in their bounded UI regions. Once comments are open, read only the currently displayed top-level comment batch in display order: stable comment identity, author profile identity/name/badge, visible comment-body text, body-level HTTP(S) anchors, See more state, and relevant loading/next-comment controls. Associate the author and body within the same comment container; do not take the first matching profile/avatar anchor, and exclude author/avatar, timestamp, reply, interface and Reel/media preview anchors from the body URL candidates. A link-preview card destination inside the Page-authored comment body is a body URL candidate, not an excluded preview. Qualify the author before applying `pageCommentLinkDecision`.

Use explicit transient `loading`, loaded-control and completed-batch observations. `undefined`, null, an invalid result shape or a missing comment region is a read error/loading state, never zero comments or proof of no link. After a real UI loading or expansion step, reread using the same direct-function method under references/retry-policy.md, without a total retry cap. DOM functions remain read-only; opening comments, sorting, loading more and the one necessary See more expansion use supported UI actions. Follow the shared capability/timeout and no-overlap rules; keep at most `maxPageWorkers` active tabs.

On the first qualified visible body URL, apply ✅ immediately. Do not collect another comment batch, expand See more, read a preview, open the destination or perform a second DOM confirmation after that result. Preserve the Linked-only transaction and output rules below.

## End-to-end configured-worker scan

Use at most `maxPageWorkers` persistent Facebook tabs when available; cap the active pool even if extra tabs exist or a request asks for more workers. Each worker processes one active Reel through its final result before taking the next `☣️` Reel; do not preload another Reel in the same worker while the current record is unresolved. Apply `../references/browser-tabs.md`: reuse retained tabs, close excess task tabs, and close an old tab before opening its replacement.

For each candidate:

1. Lock the current Page identity, `Reel N`, full Reel ID, and permalink as the active record, then open it. Verify the opened permalink matches the stored full Reel ID. If loading or identity verification fails, keep retrying under references/retry-policy.md until it succeeds or an official unavailable panel skips the Page.
2. If the confirmed loaded Comment control shows an explicit `0` count, confirm it with a second loaded read at `uiPollIntervalMs` that still shows `0` with no loaded panel comments, then finalize the active record as `☣️` without opening comments. A control without a number is **unknown**, not zero: open the panel once and confirm the empty state (`Chưa có bình luận nào` / `No comments yet`). A missing/unrendered control or a DOM read error is not a loaded no-number result; use the loading/error flow instead.
3. If the comment panel is already open (a `div[role="article"]`, the sort control, or the `Bình luận dưới tên` composer is visible), skip the open action. Otherwise open comments with one supported UI action and verify the panel actually opened; repeat only that same action when it did not. An empty comment list right after opening is a loading state, not a failed read: reread the same tab at `uiPollIntervalMs` (no navigation) until the first comment appears or the empty state is shown. Then scan top-level comments progressively in their displayed order and evaluate each Page-authored comment as soon as it appears; do not load every comment before checking the visible ones. Switch to `Tất cả bình luận` / `All comments` only when the Page-authored comment has not appeared in the current batch, and press `Xem thêm N bình luận` / `View more comments` only while no qualifying link has been found. Before preserving `☣️`, confirm the batch is complete and record the batch/comment counts in scratch diagnostics. Do not open replies.
4. Qualify only Page-authored comments by matching the author link to the canonical Page identity, or by requiring the exact Page name plus Facebook's `Tác giả` / `Author` badge.
5. Use `pageCommentLinkDecision` from `scripts/url-rules.js` on the currently visible text/body anchors after author qualification. A `linked` action immediately updates ✅; only an `expand` action permits See more. Process Page-authored top-level comments in the order they appear. In each one, inspect the currently displayed comment-body text and body-level links first. The first obvious URL is enough: apply [../references/link-detection.md](../references/link-detection.md), confirm `✅`, and stop without opening or deeply validating the destination. Even a small recognizable URL fragment in the displayed portion is enough when the comment is truncated: the presence of `Xem thêm` / `See more` never requires expansion after a URL is already visible. If no URL is visible and that same comment has `Xem thêm` / `See more`, expand it once, wait, and re-read the expanded body. Never expand another author's comment or confuse this control with a comment-loading control.
6. On the first qualifying URL—visible initially or after the one necessary expansion—set the active Reel's Linked marker to `✅` in the working state at once and let that worker take the next `☣️` Reel. Do not inspect previews—a visible link-preview card inside that comment is itself a qualifying URL and stays unopened—cross-check multiple URL representations, scan remaining comments, or validate the link's landing page for that Reel. Do not scan for malicious URLs, consult reputation/safety services, test reachability, check the domain, or resolve redirects; this command records URL presence only.
7. If expansion or rereading fails, keep retrying under references/retry-policy.md until a valid read or official skip; do not finalize as unchecked merely after two failures. If every Page-authored comment is scanned successfully without a qualifying URL, preserve `☣️`.
8. After the active record has one final result—`✅`, preserved `☣️`, or unchecked—let the same worker take the next `☣️` Reel. Never scan all Reel URLs first, revisit resolved Reels, or defer link decisions until a later pass.

Keep the detected destination unopened. Replies are outside the scan scope.

## Save and output

- Update only Linked in memory as each Reel is resolved and create one new timestamped JSON report after the end-to-end scan finishes. Persist a run-local `link-checkpoint.json` (Reel ID, result, method, batch counts) outside the report schema after each resolved batch or Reel—and after every packaged runner call—so a cancelled run resumes without rescanning; the runner's schema is `fb_tool_link_checkpoint` and checkpoint fields never copy into the report. Official content-unavailable Page skips returned in `pageErrors` become `runErrors`; temporary Page-not-available panels keep retrying under `retry-policy.md`. Never finalize a blocked/unresolved run as complete.
- Preserve all other content and derive remaining unlinked markers through `linkedMarkerForViews`.
- Preserve history.full without appending a chart-history entry. Any requested HTML must retain the history with the current point.
- Follow `../references/state-and-output.md` for internal JSON delivery and optional HTML. Print the finalizer's exact `chatSummary`, then add the command-specific line `Đã quét X Reel ☣️; cập nhật Y Reel thành ✅; còn Z Reel ☣️.` Append `Không kiểm tra được: ...` only when a Reel could not be checked, using a short plain Vietnamese reason; apply the fresh attachment rule to the finalizer result. Keep `runId`, checkpoint/runner diagnostics, paths, raw status codes and CLI/JSON output out of the user-facing reply; at most add one short plain sync confirmation when a report was published.
