# Confirmed unavailable content — all slash commands

Apply this exception to `/stats-fanpage`, `/full-check`, and `/auto-update-link`, including each Page/Reel navigation, readiness poll, overlay, and link inspection.

## Classify the official panel first

- Treat “Trang này hiện không hiển thị” and “This Page Isn't Available Right Now” / “This Page is not available right now” as a temporary technical Page failure. Keep the Page in the deferred queue and retry under `retry-policy.md` until success, without a total attempt cap. Never add this panel to `runErrors`, mark the Page skipped, commit an empty Page, or treat it as proof of no link. Apply this distinction in all slash commands, including the link pass. Clear captured measurements after this panel so stale observations cannot be committed on recovery.
- Only the distinct “Bạn hiện không xem được nội dung này” / “Nội dung này hiện không hiển thị” / “This content isn't available right now” panel triggers the Page-wide skip below. Classify Page-not-displaying first; do not merge these two messages into a single unavailable regex.

## Detect and skip

Apply the same measurement rules when `/stats-fanpage` uses `mode: check-name`. If a Page becomes unavailable only during the supplementary name read after its measurement was completed, keep that measurement and mark its name unverified.

- Require the actual Facebook unavailable-content panel for the active Page/Reel, with “Bạn hiện không xem được nội dung này”, “Nội dung này hiện không hiển thị” or Facebook's equivalent “This content isn't available right now”. An occurrence in user-authored content does not qualify. A spinner, blank grid, HTTP failure, timeout, missing identity, or slow load alone follows persistent recovery in `retry-policy.md`.
- On that explicit panel, immediately mark the entire canonical Page skipped for this run. Do not reload, retry, defer it to recovery, or inspect its remaining Reels. Stop other workers assigned to the same Page and suppress further assignments for it; let those workers continue with other Pages. Even when the message appears on only one Reel, skip its owning Page.
- Record one `runErrors` entry per skipped Page with command, Page ID/name/URL, the triggering Reel ID/URL when applicable, the exact displayed message, and detection time. Use the input/stored Page identity when Facebook hides it; never guess a name or Reel ID. Do not infer deletion, blocking, or privacy settings from the panel.

## Complete the report

- Process every other requested Page. This explicit skip is a handled outcome, not the unresolved partial failure that blocks report creation. Create the fresh timestamped JSON report with optional requested HTML even if every Page is skipped.
- Measurements: discard the skipped Page's current-run measurements and link changes. Include only successfully measured Pages in `current.pages`/totals, preserving their input order and contiguous display order. Do not use zero or old metrics as new observations. Keep the skipped Page's previous baseline, if any, with its original timestamps; refresh baselines only for successful Pages. Do not classify skipped Reels as departed. If all Pages are skipped, use empty current Page maps and `totalViews: null` with “Không có dữ liệu”.
- When measurement Pages are skipped, keep a numeric Views subtotal for successfully measured Pages and show its coverage plus the skipped count. Compare Views on the intersection of successfully measured Page IDs in current and previous measurements; exclude missing Pages from both sides. The finalizer stores this labeled comparison and delta in both reports/chat. Preserve `history.full`; hide the incompatible all-Page history chart, not the subtotal or same-Page delta. With no common measured Pages, show the subtotal and “chưa có Page chung để so sánh”; if all Pages are skipped, show “Không có dữ liệu” rather than inventing Views. Keep per-Reel comparisons and mark completion “Hoàn tất, có Page bỏ qua”.
- `/auto-update-link`: preserve all measurement data, baselines, and history. Retain confirmed Linked updates completed before the panel; leave the failed and unprocessed Reels' markers unchanged and label those checks unchecked. Do not count unprocessed Reels as scanned. Errors and skipped-Page bookkeeping are report metadata, not metric changes.
- Start each command with fresh `runErrors`; omit it when no Pages were skipped, rather than carrying prior-run errors. Print the finalizer's exact `chatSummary`, which includes a skipped-Page count and every recorded Page/Reel URL and reason. Write the same errors in JSON and, when HTML is requested, in its visible, unfiltered “Page bỏ qua / Lỗi truy cập” panel. Report unavailable access as unchecked, never as “no link”.
- Other unresolved failures and cancellations retain the existing no-replacement rule. Never substitute an older attachment for the current error report.
