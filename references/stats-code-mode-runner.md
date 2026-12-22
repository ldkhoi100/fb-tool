# Packaged Code Mode runner/reader for `/stats-fanpage`

Use this on the OpenCode Code Mode transport (`tools.browser.*`). It is the single measurement transport for **every `/stats-fanpage` mode**: default, `active-status`, `auto-link`, and multi-mode combinations. Modes only change the selected Page list or add post-measurement work; they all use this same runner.

## Files

- `assets/stats-code-reader.js` — self-contained DOM reader (`readStatsGrid`). The runner fetches this file as text and injects it into a retained Facebook tab with `tools.browser.evaluate`. It reads Page name (grounded `h1` heading → verified `og:title` → Followers-line/heading fallback, with `pageNameSource`), Followers, visible Reel cards (`id`, `url`, `views`, `viewsText`, `observedAt`, `slot`, `domOrder`), count formats, short-grid/empty state, and official unavailable/temporary-Page-not-available/access-block/checkpoint panels (`temporaryUnavailableMessage` is distinct from the terminal content-unavailable `unavailableMessage`).
- `assets/stats-code-runner.js` — fixed Code Mode runner template. Code Mode cannot import or `eval` local JS modules, so copy this file body into `execute` with only these five placeholders replaced:
  - `__FB_TOOL_TAB_IDS_JSON__` → retained Facebook tab IDs array (1..`maxPageWorkers`; currently configured ceiling **3**)
  - `__FB_TOOL_PAGES_JSON__` → selected Pages array `[{"pageId","name","url"}]` (canonical, unique, in order). On a `RETRY_LATER` resume pass only `retryPages` returned by the previous call.
  - `__FB_TOOL_SOURCE_RUN_ID__` → `sourceRunId` from `profile-sync.js prepare` (`initial` for an empty baseline)
  - `__FB_TOOL_RUN_META_JSON__` → `null` on the first call, or the previous runner's returned `metadata` object unchanged on a retry pass (keeps the journal scope/runKey identical)
  - `__FB_TOOL_RULES_JSON__` → the loaded `config/rules.json` object

## Flow

1. Follow `slash/stats-fanpage.md`. Start the timer, run `profile-sync.js prepare CONVERSATION RUN_DIR`, and record the prepared `sourceRunId` (the `baseRun` returned by prepare) and the returned `runDir` (use that folder for the journal/report files; prepare reuses an empty folder and adds a unique suffix if the requested folder already contains files). Also run `node scripts/facebook-permissions.js ensure` once before browser work so Facebook notification permission is pre-allowed in the OpenCode browser.
2. Select the Page list for the mode(s):
   - `active-status`: run `node scripts/stats-active-pages.js CONVERSATION --json`; use its `pages`. If `pageCount === 0`, report skipped rows and stop without opening Facebook. Ignore any supplied Page links.
   - Other modes: canonicalize supplied/stored Pages as specified by the slash file.
3. Inventory tabs with `tools.browser.tabs.list`. Reuse existing retained Facebook task tabs, capped by `maxPageWorkers` (**3**); do not open extra tabs merely to fill the pool. Only open one tab if no usable Facebook tab exists.
4. Read `assets/stats-code-runner.js`, replace the five placeholders, and send the result to `execute`. The runner fetches the packaged reader, runs one independent worker lane per retained tab (no same-tab overlap; up to `min(usable tabs, maxPageWorkers, Pages)`), applies `statsActionPauseMs` per tab, navigates each Page's `sk=reels_tab` URL, commits complete 1–4 card grids as `short-grid-unconfirmed` (5 cards = limit), uses `retryLimit` for local incomplete-card rereads, handles explicit empty/unavailable/temporary-Page/blocked/checkpoint panels, catches per-Page tool/read errors into structured diagnostics, preserves completed Pages in a partial batch download, and downloads one batch JSON via the browser file API. It returns results in input Page order plus `metadata`, `diagnostics`, `summary` (`workerCount`, `wallMs`), and `retryPages`.
   - Recoverable Page failures (`PAGE_NOT_AVAILABLE`, `UNRESOLVED_GRID`, `IDENTITY_MISMATCH`, per-Page `PAGE_ERROR`) are deferred and retried with `statsRecoveryDelayMs` up to `statsRunnerRetryBudgetMs` within the call; `ACCESS_BLOCK`/`CHECKPOINT` stop immediately. A temporary `Trang này hiện không hiển thị` / Page-not-available panel is never a terminal skip or false empty grid.
   - If the retry budget expires, the runner returns `ok: false`, `stopped.code: "RETRY_LATER"`, `retryPages`, and a partial batch. Append that batch, then call the runner again with `PAGES_JSON` = `retryPages` and `RUN_META_JSON` = the returned `metadata` unchanged; do not rescan committed Pages and do not start a new `runKey` scope.
5. If the runner returns `ok: true`, append its downloaded batch and finalize once:
   ```powershell
   Get-Content -Raw -LiteralPath "<batch.path>" | node scripts/snapshot-journal.js "<RUN_DIR>/stats-journal.jsonl"
   node scripts/stats-report-pipeline.js "<RUN_DIR>/stats-journal.jsonl" "<RUN_DIR>/fb_stats_data.json" "<RUN_DIR>/fb_stats_data.json"
   ```
   Then print the finalizer's exact `chatSummary`, publish the fresh state via `profile-sync.js publish`, and finish the elapsed timer. For a successful sync you may add only one short plain sentence such as `Đã cập nhật báo cáo lên fbtool.site.`; never print `runId`, paths, status enums, raw CLI/JSON output, or HTTP/API codes. If `auto-link` is among the modes, run auto-link publishing after the measurement/report as specified in `slash/stats-fanpage.md`.
6. If the runner returns `ok: false` (checkpoint, access block, identity mismatch, per-Page tool/read error, or `RETRY_LATER` after recovery budget), do not finalize a report. If it returned a partial `batch.path`, append that batch to preserve completed snapshots for recovery. For `RETRY_LATER`, loop the runner with `retryPages` + unchanged `RUN_META_JSON` (each returned batch appended to the same journal) after the configured recovery delay; for `ACCESS_BLOCK`/`CHECKPOINT` stop and report the stop code/message under `retry-policy.md`. A temporary Page-not-available stop is never a Page skip or zero-card measurement. If the runner rejects the template or cannot load the reader, report the concrete error; never replace the reader with ad-hoc DOM code.
7. Do not print raw captured Reel data or retype IDs/Views. Use only the runner's downloaded batch path, journal and pipeline.

**Reader & runner reliability notes**
- The runner reduces `TAB_IDS` with `maxPageWorkers` (never above **3**), uses one coordinator tab (`TAB_IDS[0]`) for batch download, sorts results/pages by input order, records `summary.workerCount`/`wallMs`, and returns `diagnostics` for deferred/recovered/stopped Pages outside the report schema. Tabs without a usable browser handle are not invented; fewer tabs simply mean fewer workers.
- On `RETRY_LATER`, the same `RUN_META_JSON` (same `runKey`, `scope`, `checkedAt`, page map) must be passed to the next call so `snapshot-journal.js` sees one metadata header and can append later page snapshots. A fresh run must start again with `RUN_META_JSON: null` and a fresh journal.
- The reader's page-name source order is visible `[role="main"] h1` leading/heading text, then `og:title` only when `og:url`/current URL verifies the requested Page ID, then the legacy Followers preceding line or bold-span fallback; unverifiable names are omitted rather than guessed.
- On a Playwright `tab` runtime instead of Code Mode, keep using the existing `createDirectGridAdapter` / `createStatsPacedGridAdapter` and `runGridQueue` workflow in `grid-readiness.md` and `stats-pipeline.md`.
