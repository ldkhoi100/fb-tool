# Packaged Code Mode runner/reader for `/stats-fanpage`

Use this on the OpenCode Code Mode transport (`tools.browser.*`). It is the single measurement transport for **every `/stats-fanpage` mode**: default, `active-status`, `auto-link`, and multi-mode combinations. Modes only change the selected Page list or add post-measurement work; they all use this same runner.

## Files

- `assets/stats-code-reader.js` — self-contained DOM reader (`readStatsGrid`). The runner fetches this file as text and injects it into the retained Facebook tab with `tools.browser.evaluate`. It reads Page name, Followers, visible Reel cards (`id`, `url`, `views`, `viewsText`, `observedAt`, `slot`, `domOrder`), count formats, short-grid/empty state, and official unavailable/temporary-Page-not-available/access-block/checkpoint panels (`temporaryUnavailableMessage` is distinct from the terminal content-unavailable `unavailableMessage`).
- `assets/stats-code-runner.js` — fixed Code Mode runner template. Code Mode cannot import or `eval` local JS modules, so copy this file body into `execute` with only these four placeholders replaced:
  - `__FB_TOOL_TAB_ID__` → retained Facebook tab ID (JSON string)
  - `__FB_TOOL_PAGES_JSON__` → selected Pages array `[{"pageId","name","url"}]` (canonical, unique, in order)
  - `__FB_TOOL_SOURCE_RUN_ID__` → `sourceRunId` from `profile-sync.js prepare` (`initial` for an empty baseline)
  - `__FB_TOOL_RULES_JSON__` → the loaded `config/rules.json` object

## Flow

1. Follow `slash/stats-fanpage.md`. Start the timer, run `profile-sync.js prepare CONVERSATION RUN_DIR`, and record the prepared `sourceRunId`.
2. Select the Page list for the mode(s):
   - `active-status`: run `node scripts/stats-active-pages.js CONVERSATION --json`; use its `pages`. If `pageCount === 0`, report skipped rows and stop without opening Facebook. Ignore any supplied Page links.
   - Other modes: canonicalize supplied/stored Pages as specified by the slash file.
3. Inventory tabs with `tools.browser.tabs.list`. Reuse an existing retained Facebook task tab; do not open extra tabs merely to fill the pool. Only open one tab if no usable Facebook tab exists.
4. Read `assets/stats-code-runner.js`, replace the four placeholders, and send the result to `execute`. The runner fetches the packaged reader, applies `statsActionPauseMs`, navigates each Page's `sk=reels_tab` URL, commits complete 1–4 card grids as `short-grid-unconfirmed` (5 cards = limit), uses `retryLimit` for local incomplete-card rereads, handles explicit empty/unavailable/temporary-Page/blocked/checkpoint panels, catches per-Page tool/read errors into a structured `PAGE_ERROR` stop, preserves any already-committed Pages in a partial batch download, and downloads one batch JSON via the browser file API. A temporary `Trang này hiện không hiển thị` / Page-not-available panel returns `PAGE_NOT_AVAILABLE` instead of a terminal Page skip or false empty grid.
5. If the runner returns `ok: true`, append its downloaded batch and finalize once:
   ```powershell
   Get-Content -Raw -LiteralPath "<batch.path>" | node scripts/snapshot-journal.js "<RUN_DIR>/stats-journal.jsonl"
   node scripts/stats-report-pipeline.js "<RUN_DIR>/stats-journal.jsonl" "<RUN_DIR>/fb_stats_data.json" "<RUN_DIR>/fb_stats_data.json"
   ```
   Then print the finalizer's exact `chatSummary`, publish the fresh state via `profile-sync.js publish`, and finish the elapsed timer. If `auto-link` is among the modes, run auto-link publishing after the measurement/report as specified in `slash/stats-fanpage.md`.
6. If the runner returns `ok: false` (checkpoint, access block, identity mismatch, temporary Page-not-available, unresolved grid, or per-Page tool/read error, including `PAGE_NOT_AVAILABLE`/`PAGE_ERROR`), do not finalize a report. If it returned a partial `batch.path`, append that batch to preserve completed snapshots for recovery; retry the unresolved/stopped Page later under `retry-policy.md`, stop remaining modes for this call, and report the stop code/message. A temporary Page-not-available stop is never a Page skip or zero-card measurement. If the runner rejects the template or cannot load the reader, report the concrete error; never replace the reader with ad-hoc DOM code.
7. Do not print raw captured Reel data or retype IDs/Views. Use only the runner's downloaded batch path, journal and pipeline.

For a Playwright `tab` runtime instead of Code Mode, keep using the existing `createDirectGridAdapter` / `createStatsPacedGridAdapter` and `runGridQueue` workflow in `grid-readiness.md` and `stats-pipeline.md`.
