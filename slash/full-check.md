# /full-check

Apply `../references/browser-tabs.md` to the entire Facebook task tab pool, including cleanup before returning.

Apply `../references/unavailable-content.md` first for confirmed unavailable-content panels on any Page or Reel; skip the entire Page and still finalize an error-bearing report.

Prepare the selected profile through `../references/profiles.md` before opening Facebook. Use its pinned API report for the previous measurement and exact-ID Linked markers.

Read Followers and Views for each configured Reel and verify Page-authored link content in the same run. Do not collect any separate engagement counters.

## Measurement and link flow

Read references/grid-readiness.md for the shared measurement contract. Use its shared `createDirectGridAdapter` and bundled scanner for direct-function DOM reads, and the adapter's `readDom` method for comment/link DOM reads. Reuse available workers; do not provision tabs. Commit Views under that contract, then keep the worker on the Page until its link pass is finished. Lock Page identity, Reel number, available full ID/permalink and Views from the grid; an unresolved identity stays unchecked and never triggers an ID-discovery navigation.

Followers must never delay a ready Reel snapshot. If it is not visible in that same read, store it as unavailable and continue immediately without a Followers-only retry or selector wait. Keep the shared readiness rule for fewer-than-limit Reel grids; missing Followers does not turn an otherwise ready Page into a deferred failure.

For each eligible captured Reel with a verified identity, open its overlay, verify the full ID, and inspect Page-authored links. Close the overlay with X and continue from the preserved reels_tab list. The link pass is the only reason to open a Reel; do not reread Views there.

For a link check, select All comments when available, load every available top-level item, qualify only the Page author, and apply references/link-detection.md to visible text, anchors, destinations, and previews. Do not open replies. Record truncated Page-authored items and click body-level Xem thêm only in the fallback pass after the first complete pass finds no link.

Skip only a prior ❌ whose current displayed Views are not above linkedWarningViewsExclusive. A fresh qualifying URL sets ✅. A complete scan with no qualifying URL derives ☣️ or ❌ from the shared threshold. For transient identity, loading, author-read or expansion failures, preserve the active record and retry under references/retry-policy.md until a valid result or official Page skip; no total retry cap applies. A definitively different author is a completed nonqualifying observation, not a retry reason.

## Save

Apply the comparison, K/H, Status, trend, Followers, departed-Reel, and display rules from /stats-fanpage. On complete success prepend the prior current measurement to history.full, replace current and baselines.full, and finalize once. An unresolved failed or partial run must not replace current or its baseline; confirmed unavailable-content skips follow the handled exception above.

Print the finalizer's exact `chatSummary` and append `Không kiểm tra được: ...` only for records whose link result stayed unchecked. Use `../references/state-and-output.md` for JSON delivery and optional HTML.
