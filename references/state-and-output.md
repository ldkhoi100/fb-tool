# Conversation-scoped state and output

## Versioned files

- Base source name: `fb_stats_data.json`.
- Base dashboard name: `fb_stats_html.html`.
- Each finalized run writes `fb_stats_data_<unixTimestamp>.json` in its working directory for verification and publishing. Write `fb_stats_html_<unixTimestamp>.html` only when requested, with the same 13-digit Unix-millisecond suffix. These are per-run working files.
- For every new report command, prepare a fresh run directory from the selected fbtool.site profile under `profiles.md`. Use the report at the exact path written by `prepare` and verify its run ID against `profile-source.json`. Use the empty template only when the API confirms an empty profile. Prior chat outputs and attachments do not supply the baseline.
- Keep the pinned API snapshot and checkpoint available for resuming that same run. Store chart history in the published profile report.

## One fast write transaction

For `/stats-fanpage`, follow `stats-pipeline.md` and use its single completion call in the browser-REPL path. Other callers pass the prepared candidate to the same finalizer:

```sh
node scripts/finalize-state.js CANDIDATE_JSON fb_stats_data.json COMMAND
```

Pass the invoked slash name. For a requested dashboard, insert `fb_stats_html.html` before COMMAND. The finalizer reads the pinned prior state from the prepared run directory once, preserves scope/history and Linked rules, seals and validates the new report, and writes fresh paths. It renders and verifies the full dashboard projection once only when an HTML path is supplied.

On successful finalization, use the returned `chatSummary` verbatim, publish `deliveryPaths.statePath` under `profiles.md`, and keep the user-facing publish confirmation to one short plain sentence at most (`Đã cập nhật báo cáo lên fbtool.site.`; for a duplicate response `Báo cáo đã có trên fbtool.site.`). Never print `runId`, `runKey`, `payloadHash`, `integrity`, `statePath`, `deliveryPaths`, timestamps, status enums, profile keys, raw JSON/CLI output or HTTP/API codes to the user. End the reply with the elapsed line printed by `node scripts/elapsed.js finish CONVERSATION_DIRECTORY` (`Thời gian thực hiện: XX giờ XX phút XX giây`), started at the beginning of the command. Apply the fresh attachment rule below. If finalization fails, explain the failure in plain Vietnamese, preserve the checkpoint for retry, and do not dump internal diagnostics unless the user asks for them.

## Conversation summary

The finalizer builds `chatSummary` only from the sealed and validated JSON state. Use it unchanged for `/stats-fanpage` and `/auto-update-link`. The summary starts with the update time in Vietnam time and a comparison line naming the prior measurement time and the Views change:

```text
Cập nhật: {HH:mm DD-MM-YYYY} (giờ Việt Nam)
So với lần trước ({prior HH:mm DD-MM-YYYY}, cách {elapsed}): {Tăng N Views | Giảm N Views | Không đổi Views}

Đã quét đủ {Page count} Page:

- {Reel count} Reel · {total Views} Views ({Tăng N | Giảm N | Không đổi | Chưa có dữ liệu so sánh})
- Linked: {linked count} ✅ · {unlinked count} ❌ · {warning count} ☣️
```

When no prior measurement exists, use `So với lần trước: Chưa có dữ liệu so sánh`.

When runErrors exists, state skipped Pages and list their Page/Reel URLs/messages; avoid “Đã quét đủ”. For measurement skips (official unavailable-content Pages), each skipped Page keeps its last saved Views from the prior baseline inside `current.rawTotals.totalViews`/`meta.totalViewsText`, so the aggregate total and “Views theo lần thống kê” chart continue without dropping or pausing; the completion line notes “Page bỏ qua giữ số liệu lần trước trong tổng Views”. A first-time skipped Page with no prior baseline contributes nothing and is listed in `runErrors`. Always compare the current total against the previous measurement total via `totalViewsDeltaText` (no shared-Page intersection and no “Không so sánh tổng…” pause); never reset history when the Page list changes. All-skipped with a prior baseline keeps the prior total and a 0 delta; all-skipped with no baseline has no Views data. For link-only skips, preserve stored totals and comparison.

For a `short-grid-unconfirmed` stats result, include the observed Page and its measured Reels in current totals. Summarize coverage once in `current.meta.completionText`. Keep `runErrors` limited to actual skipped Pages and access errors so fbtool.site does not show a warning panel for successful reads. Compare the aggregate total Views with the prior measurement total. Keep the observed totals in the chart history even when Reel list end remains unconfirmed, on Page-list changes, or when another Page is skipped (the skipped Page carries its last saved Views forward). Keep per-Reel comparisons for matching IDs.

Count Linked markers across every Reel in sealed `current`. Use the canonical compact formatter for Views and the change amount. `/auto-update-link` reports the stored current Page/Reel/Views totals and the newly finalized Linked counts; it must not pretend to refresh Views.

## Browser workers

Apply `browser-tabs.md` to every command, including completion and retry/replacement. For measurement extraction, readiness, recovery and timing, follow `grid-readiness.md`.

## Conversation boundary

Attachments and local checkpoints belong to their conversation and run. fbtool.site is the shared source for repeated runs of the same explicitly chosen profile. A new profile starts with current: null, empty baselines, empty history, and integrity: null.

## Fixed schema: facebook_reel_stats

UTF-8 JSON with two-space indentation, exact keys, and no extras except the optional root `runErrors` and `statsScope` fields described below.

| Object | Exact fields |
| --- | --- |
| Root | schema, current, baselines, history, integrity; optional runErrors, statsScope |
| StatsScope | checkedAt, pageOrder, pages |
| StatsScopePage | name, url |
| RunError | command, pageId, pageName, pageUrl, reelId, reelUrl, message, checkedAt |
| Integrity | runId, payloadHash |
| Baselines | full |
| History | full (newest-first, at most seven entries) |
| HistoryEntry | checkedAt, totalViews; optional pageViews (Page ID → numeric Views) |
| Current | kind, checkedAt, comparisonText, rawTotals, meta, pageOrder, pages |
| RawTotals | pageCount, reelCount, totalViews |
| Page | order, name, url, checkedAt, followers, reelCountText, reelOrder, reels, departedReels |
| Reel | order, id, url, views, linked, velocity, status |
| Metric | raw, text, deltaText, observedAt |
| Velocity | rawPerHour, text |
| Status | kind, text |
| DepartedReel | order, id, url |
| Baseline | kind, checkedAt, pageOrder, pages |
| BaselinePage | checkedAt, followers, reels |
| BaselineReel | views |

Rules:

- schema is always facebook_reel_stats; do not add a version field. current.kind and baselines.full.kind are always full.
- When present, runErrors is a nonempty array of one entry per skipped Page or Page with unconfirmed Reel coverage. command is the invoked slash command; reelId/reelUrl are null for a Page-level entry. Read `unavailable-content.md` for Page skips and `stats-pipeline.md` for coverage notices. Omit runErrors on a clean run. Legacy states without it remain valid.
- statsScope records only the latest finalized `/stats-fanpage` original input list for the selected fbtool.site profile, with its checkedAt, canonical Page IDs in pageOrder, and name/url map. Include skipped Pages. `/auto-update-link` carries it unchanged. Empty/failed stats runs cannot establish it. Legacy reports may omit it.
- integrity.payloadHash is SHA-256 of schema + current + baselines + history + runErrors + statsScope (optional fields only when present); runId ends with its first 12 hex characters. Both files must contain the same pair before completion is reported.
- checkedAt and non-null observedAt use ISO 8601 UTC. The HTML formats the header as HH:mm DD-MM-YYYY in Vietnam time.
- pageOrder and each reelOrder preserve the verified display order. Verified Reel keys are full numeric IDs; unresolved cards use stable _uN keys and id: null.
- Metric.raw is a nonnegative finite number or null; verified zero is 0. Every deltaText is stored without parentheses (+20, -3, ≈+5K, 0, or ""). If a measured Reel's exact Views value does not change from the prior observation, store its Velocity as rawPerHour 0 and text `0`; a placeholder velocity `0` must be recomputed or changed to `?` when Views increased. Keep `?` only when there is no usable comparison.
- Compact display text is canonicalized before sealing: `1000K` becomes `1M`, `1000M` becomes `1B`, and the same promotion applies to signed deltas, Followers, chart labels, and K/H values.
- linked is exactly ✅, ☣️, or ❌; status.kind is one of trend, fast, good, light, flat, down, new, nodata.
- History stores the observed total and numeric Views per measured Page (per-Page values remain available for velocity/legacy diagnostics). Imported entries are normalized, deduplicated by timestamp, sorted newest-first, and trimmed to seven before validation. “Views theo lần thống kê” always plots the **measurement total Views** directly: current `rawTotals.totalViews` and each history entry’s `totalViews`. Never intersect/recalculate the chart from a common-Page subset and never clear history on Page-list changes, scope changes, or skipped Pages. Put the current point on the right (maximum eight points).
- Baselines contain only Followers and Views needed for the next comparison. When rendering the current report, a baseline with the same raw Views and observedAt is the current storage snapshot, not a previous observation; use the persisted K/H and Views delta instead of forcing K/H to `0`.

## Command transactions

- /stats-fanpage: read Followers and the first configured Reel cards directly from sk=reels_tab; compare with baselines.full, derive Views deltas/K-H/Status, preserve confirmed ✅ by exact ID, derive other Linked markers from the shared threshold, append the prior current snapshot to history.full, then replace current and baselines.full.
- Preserve the measurement comparison delta through link-only runs even when clearing runErrors. Every `/stats-fanpage` measurement always appends the prior current total to `history.full` and compares total Views with the previous measurement total, regardless of Page-list changes or skipped Pages; do not clear history or blank the total delta. Skipped Pages retain their prior baseline and carry their last saved Views into the measurement total; never count restored/missing Pages as fresh growth beyond the total Views change.
- /auto-update-link: inspect stored ☣️ records one at a time and change only their Linked marker. It does not read Views, does not append history, does not rewrite baselines, and carries the existing seven history points through the finalizer. A run-local `link-checkpoint.json` outside the report schema carries resume state (`schema: fb_tool_link_checkpoint`, `runKey`, `resolved` records with Reel ID/result/method/batch counts, `blockedPages`/`pageErrors`, `updatedAt`); checkpoint fields never enter the JSON. Finalize only after the packaged runner reports `summary.hasMore: false` with no pending stop. **User-requested direct conversion:** when the user explicitly asks to turn stored ☣️ markers into ✅ without checking comments, skip the browser/runner entirely and use `scripts/auto-link-direct.js` (all ☣️ or selected Pages/Reel IDs): it pins the prepared report, changes only those Linked markers to ✅, finalizes with `/auto-update-link` (same history/baseline/Views preservation), and publishes under the standing authorization. No browser scan or checkpoint is required in this direct mode.
- /tool-mate mode: link-reel: comment eligible stored ☣️ Reels through MateLogin, then change only successful markers from ☣️ to ✅ in one link-only finalizer transaction passed command `/tool-mate`. Failed/skipped Reels remain ☣️ and are listed in the final summary; omit `runErrors` like other link-only updates and preserve Views, checkedAt, Status, velocity, baselines, history and statsScope.

## User-facing reply hygiene

- Show only information the person reading the chat can use: timestamps in Vietnam time, Page names, Reel/View/Linked totals, success/failure counts, short Vietnamese explanations, requested links/attachments, and the required elapsed-time line.
- Never include internal metadata in the user-facing reply: `runId`/`run ID`, `runKey`, `sourceRunId`, `planId`, `payloadHash`, `integrity`, `statePath`, `deliveryPaths`, local file paths, checkpoint/journal names, profile-binding/owner details, browser tab IDs, raw CLI/JSON/tool output, raw error codes/slugs (such as `PAGE_NOT_AVAILABLE`, `REUP_*`, `LINK_UPDATE_*`, `SHEET_UPDATE_*`) or HTTP/API status codes unless the user explicitly asks for technical diagnostics.
- Translate failures into a brief plain Vietnamese reason and the next action the user can take (for example “Facebook yêu cầu xác minh tài khoản” — including checkpoint 956/282 security-lock/identity-verification screens — “Page tạm thời không hiển thị”, “Chưa cập nhật được Status trên Sheet”). Keep detailed diagnostics in the run files/checkpoints for resume and troubleshooting. `/tool-mate` summaries map known technical error codes/messages to short Vietnamese cells while keeping raw diagnostics in the result files; displayed upload-rejection messages keep their localized Facebook wording.
- The finalizer `chatSummary` is the only report summary to print for `/stats-fanpage` and `/auto-update-link`; it is already composed from user-meaningful fields. Do not append raw build/run/publish objects around it.

## Fresh attachment rule

Use only fresh paths in the current finalizer result; file paths are internal and must not be printed in the user-facing reply. Attach JSON when the user explicitly requests it or when publishing fails, is blocked, or cannot be confirmed after finalization. Once publication is acknowledged, leave working JSON in the run directory without attaching or saving a second copy. Attach HTML only when explicitly requested. Ordinary scan failures remain queued under `retry-policy.md`. Cancelled or blocked partial runs preserve the checkpoint and prior report. Official unavailable-content skips are handled outcomes and produce a report with `runErrors`, including when all Pages are skipped. Successful publication of such a report uses the same attachment rule.

## Migration

Run `node scripts/migrate-state.js INPUT_STATE OUTPUT_JSON` to convert an explicitly supplied legacy state. The migration strips retired metric fields and the retired fast-refresh kind, merges compatible history into history.full, and writes the fixed JSON schema above. New writes never restore retired fields.
