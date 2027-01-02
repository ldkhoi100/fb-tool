# Stats preparation, processing and completion

Apply only to `/stats-fanpage`. Use `statsBatchPages` from rules for a 40-Page scheduling/persistence batch, not a worker/tab count. Preserve the hard worker/tab ceiling of **2** for `/stats-fanpage` (`statsMaxPageWorkers = 2`; `<10 Pages → 1`, `≥10 Pages → 2`; never 3), per-tab `statsActionPauseMs` lanes with one shared stop controller, complete-Page rules, batch acknowledgments, and access-block handling: stop dispatch, preserve partial batch, wait `statsAccessBlockWaitMs` (**2 minutes**), then resume the same run with max **1 worker** for the rest of that run. Other commands are unchanged.

## Prepare once before capture

Read the selected profile’s source pinned by `profiles.md` into `previous`. Use the empty bundled template only if the profile returned no report. Read rules once. Canonicalize the original Page scope with `statsScopeFromInput`; keep input order, initial UTC `checkedAt`, names and URLs. Load the existing scanner, direct reader, paced adapters, journal and `stats-report-pipeline.js` once. Ground selectors and the semantic readiness callback before starting. Reuse them across transport chunks; do not inspect scripts or rebuild report logic after scanning.

Create journal metadata `{runKey, command: '/stats-fanpage', sourceRunId, scope, checkedAt, pages}`. `scope` is the original Page-ID array and `pages` is its `{name, url}` map; `sourceRunId` is `previous.integrity.runId` or `initial` for the empty template. Bind the run to this source. If a different finalized report appears during the run, reconcile the source before finalization instead of mixing versions.

The helper consumes trusted results from the bundled scanner, not arbitrary DOM data: `short-grid` means the scanner has checked explicit list-end evidence. `short-grid-unconfirmed` means the scanner immediately saved 1–4 readable Reels from a confirmed visible grid without list-end evidence. Keep their measured Views and prior verified baseline. Record one concise run-level coverage status in the existing report metadata. Keep these Pages out of `runErrors` and leave unseen Reels out of departed lists. Reserve `runErrors` for actual access failures. Include these observations in the aggregate delta between runs over the same measured Page scope. Keep their measured totals in the chart history. A skip must carry its `reason: 'unavailable'`. Keep the scanner as the authority for those UI checks. Never synthesize these outcomes to satisfy the builder.

Keep the scanner's optional `pageName` in each transferred/journaled result. The builder saves the observed Page name in both `current.pages` and `statsScope.pages` while keeping IDs, URLs, and scope order. When the reader omits it, use the input or previous report's known name for that Page ID.

## Process alongside the two browser workers

When browser orchestration and local filesystem access share a supported runtime:

```javascript
const journal = createSnapshotJournal(journalPath, metadata);
const pipeline = createStatsReportPipeline({previous, scope: statsScope, journal});
const scan = await runGridQueue(inputPages, adapters, {
  checkpoint: journal.checkpoint,
  onSnapshot: pipeline.onSnapshot
});
// Keep this same journal/pipeline for further finite chunks, with scan.checkpoint.
// Call build only after all Pages are committed or officially skipped.
const candidate = await pipeline.build();
```

`onSnapshot` freezes and buffers each complete snapshot before returning. Let that worker take the next Page immediately within the batch; do not save per Page/pair or pause after 10. `createStatsReportPipeline` appends the buffer once at `statsBatchPages`. Call `pipeline.flush()` at each scheduling batch boundary and for the final remainder, after callbacks settle. Await persistence acknowledgment before dispatching the next scheduling batch. Comparisons run locally outside the pacer. `build()` flushes the remainder and refuses incomplete coverage. A buffered snapshot is not yet durable; only an acknowledged batch is saved.

Lock a deep copy of `previous` and its `sourceRunId` before capture. Every batch compares to this same baseline, never the preceding batch. Checkpoint writes do not replace current/baselines/history or create measurement history points. Preserve actual per-Reel `observedAt`, exact Page+Reel identities and numeric raw values. Compute delta and K/H from the two real observation timestamps, never save time. If another finalized source appears during capture, reconcile before finalization rather than switching baselines between batches.

Measure scan wall time, transfer time and journal-write time separately with monotonic clocks. Never infer end-to-end speed from summed worker time or call buffered Pages saved.

On interruption, recreate the builder from the same source and replay the journal's latest results; do not browse committed Pages again. A partial/deferred run cannot build a report. An error in local processing must be surfaced before finalization; retain its journal for recovery.

## Browser-REPL transport fallback

Load and verify the browser controller's scanner module as described in `direct-dom-reading.md`. Do not assume browser REPL filesystem/import/network capabilities. Prepare a supported structured transport before capture. When runtimes are separate, run the configured workers continuously over at most `statsBatchPages`, buffer complete results, then transfer the whole batch and append once. Preserve all scanner fields, observation times, completion reasons and diagnostics. Never retype IDs/numbers, split-copy arrays through tool messages or invent a transport channel. If the supported transport cannot carry a complete batch without truncation, report that limit and use a smaller byte-bounded batch; do not claim a successful 40-Page test. Await the single append acknowledgment before dispatching the next batch. For the OpenCode Code Mode executor, use the packaged runner/reader in `stats-code-mode-runner.md` (`assets/stats-code-runner.js` + `assets/stats-code-reader.js`); it replaces the browser-REPL scanner module while keeping the same batch and acknowledgment boundaries.

Each buffered result has the exact shape:

- `{page: {pageId}, kind: 'committed', reason?, pageName, followers, cards, observedAt}`
- `cards[]`: `{id, url, views, viewsText, observedAt, slot, domOrder}`.
- `reason`: omitted for five readable cards, `short-grid-unconfirmed` for 1–4 visible cards, `empty` for zero cards confirmed by the empty state or a Page with no Reels tab.
- `followers`: a finite number or `null`, never a metric object; `pageName` may be empty and then falls back to the stored name.
- `kind: 'skipped'` uses `reason: 'unavailable'` and the exact displayed `message`.

Journal metadata keeps `{runKey, command: '/stats-fanpage', sourceRunId, scope, checkedAt, pages}`. Append the buffer once with `snapshot-journal.js`, then run the single completion command above.

At 143 Pages, use 40 + 40 + 40 + 23. A controlled pause/access block may flush the settled completed remainder once. After hard reset, resume acknowledged batches; at most one unsaved batch may need rereading. On write failure retain the exact buffer, stop dispatch, and retry saving rather than browsing captured Pages. Do not exceed one unacknowledged batch.

When a supported persistent local process is available, keep the prepared builder there and consume each acknowledged chunk while other browser work proceeds. Otherwise use the fixed local completion command below; do not claim processing overlapped in an environment that cannot support it. Local work may overlap already-active browser operations; persistence boundaries remain mandatory.

## Complete in one fixed transaction

For the in-process path, drain `pipeline.build()`, serialize its returned candidate once and call `finalize-state.js` once under `state-and-output.md`. Do not append history manually: the finalizer always appends the prior measurement total (never resets on Page-list changes or errors), carries skipped Pages' last saved Views forward into the total, compares total Views to the previous total, and derives the summary from the validated JSON.

For separate browser/local runtimes, execute exactly one prepared command:

```text
node scripts/stats-report-pipeline.js JOURNAL PREVIOUS_STATE_OR_DASH fb_stats_data.json
```

Append `fb_stats_html.html` only for an explicit HTML request. Pass the pinned source path or `-` for an empty baseline. The helper validates journal/source identity and terminal coverage, delegates to the finalizer once, and returns `chatSummary` and `deliveryPaths`. Use them directly under `state-and-output.md`.

Keep the output base in the active run directory. Retry the same run after an output failure using its journal and candidate. A completed delivery receipt reuses the verified JSON without another finalizer call. A retry with an explicit HTML request can derive the matching dashboard from that JSON. A newly requested measurement needs a new runKey and journal.

The builder computes per-Page comparisons during ingestion when used persistently. It preserves exact-ID ✅, derives remaining Linked markers with shared rules, keeps unavailable Followers null, and carries no stale Reel row into fresh totals. At completion it restores original input order, derives rankings from delta/K-H rather than lifetime Views, updates the storage baseline, preserves history for the finalizer, and includes official skips. Short/empty snapshots must have the scanner's `short-grid`, `short-grid-unconfirmed`, or `empty` completion reason; incomplete ID/Views/time or unresolved Pages fail before creating a report pair.
