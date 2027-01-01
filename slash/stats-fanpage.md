# /stats-fanpage

Machine-local adaptation: before starting, read `node scripts/local-overrides.js notes stats-fanpage`; if DOM/CDP drift breaks this workflow, adapt only through the machine-local override store per `../references/local-adaptation.md` (never edit git-tracked skill files; slash usage/structure stays unchanged). Read packaged runner/reader assets via `node scripts/local-overrides.js render <relative-path>`.

Use the normal measurement workflow for every stats run. Supported modes: `mode: active-status` and `mode: auto-link`; multiple modes may be supplied in one invocation and are processed in the listed order (one stats measurement; `active-status` selects its Page scope, post-action modes such as `auto-link` run after it).

Always run this command — including `mode: active-status` and `mode: auto-link` — in the OpenCode browser using its browser tools. Never substitute MateLogin/CDP, another browser, headless fetches or synthesized/mocked snapshots for the Facebook measurement.

**Forced account switch page:** if Facebook redirects a tab to `https://www.facebook.com/forced_account_switch` showing `Chuyển tài khoản` / `Switch account` with `Bạn cần chuyển sang … để tiếp tục` / `You need to switch to … to continue`, automatically click `Tiếp tục` / `Continue`, wait for the redirect, then re-open the target profile URL and continue the measurement/publishing flow. The packaged Code Mode stats runner handles this automatically after navigation; never treat this page as a checkpoint, unavailable Page, or measurement stop, and never stop the run because of it.

**Page-switch settle:** after each Page URL opens successfully (including after a forced account switch), wait an additional `pageSwitchSettleMs` (default **1.5 seconds**) before reading; the packaged Code Mode stats runner does this automatically. Do not remove or shorten this wait.

**Public / no-login operation:** never require or force a Facebook login before measuring. Try reading the public Page Reels tab directly; public Page name, Followers and Reel Views are valid even when Facebook shows a login prompt/dialog, and login-wall text must never be used as the Page name. The packaged reader reports `loginWallMessage` separately and never treats it as checkpoint, access block, or unavailable-content skip. When the login prompt is a dismissible dialog covering public content, the Code Mode runner presses Escape once and rereads; if still blocked, it tries the public mobile URL (`m.facebook.com/profile.php?id=…&sk=reels_tab`) once and uses it only if a readable public grid appears. If the login wall still hides the public grid, keep the Page unresolved with a plain reason that Facebook requires login to view the content; never invent zero Views, never switch Status, and do not stall the run merely to force a login.

Apply `../references/unavailable-content.md` first for confirmed unavailable-content panels on any Page or Reel; skip the entire Page and still finalize an error-bearing report.

Read Page names, Followers and Views from the Reels tab for each supplied Facebook Page. Do not open each Reel just to reread Views.

## Preserve original input metadata

Before browsing, build `statsScope` with `statsScopeFromInput(checkedAt, canonicalInputPages)` from `scripts/page-grid-rules.js`; each input has pageId, name (empty if unknown), and url. Include the entire deduplicated input in original order, even Pages that later show unavailable content. Save it only with this finalized measurement, passing `/stats-fanpage` as the finalizer command. Unresolved failed runs must not replace it.

## Modes and multiple modes

- Parse every `mode:` token in written order; report and stop on an unsupported mode. `active-status` selects the Page scope for the measurement; post-action modes run after measurement in listed order.
- **`mode: active-status`:** load Pages from the active profile's stored `excel` setting with `node scripts/stats-active-pages.js CONVERSATION --json`. Select unique rows of fixed tab `Via` whose `Status` is `Đang làm` (trimmed, accent/case-insensitive), preserving sheet order. Page identity comes from the numeric ID in `Link page` (fallback `Id page`); URL comes from `Link page` (fallback `https://www.facebook.com/profile.php?id=<Id page>`). Ignore all separately supplied Page links and the stored stats scope. Report any `skipped` rows. If `pageCount` is 0, report and stop without opening Facebook.
- **`mode: auto-link`:** after measurement/finalization, apply [Auto-link publishing](../references/auto-link-publishing.md) for `☣️` Reels.
- **Multiple modes in one invocation:** perform one stats measurement. `active-status` supplies its Page scope whenever present (links are ignored regardless of mode position); after measurement, run post-action modes such as `auto-link` in listed order.

## Measurement

Apply `../references/stats-pipeline.md` before the first Page. Prepare the existing runtime and report builder once; retain their state across chunks. Connect one durable snapshot writer and the local comparison queue before dispatch. Keep report processing outside the browser pacer and worker lease; use the bundled builder instead of writing a command-specific report script.

On the OpenCode **Code Mode** transport (`tools.browser.*`), use the packaged [Code Mode runner/reader](stats-code-mode-runner.md) for **every mode** (default, `active-status`, `auto-link`, and multi-mode): reuse retained Facebook tabs (hard ceiling **3**, `maxPageWorkers` capped at 3) and automatically open additional background tabs to fill the worker pool to the Page-count tier (**<10 Pages → 1 worker, <30 Pages → 2 workers, ≥30 Pages → 3 workers**, also capped by Page count) when fewer usable task tabs exist, fill the five placeholders in `assets/stats-code-runner.js`, execute it, append each returned batch, resume `RETRY_LATER` pages with the returned `metadata`, then run the single completion command. Do not write another DOM reader or orchestration loop. The `createStatsPacedGridAdapter` / `runGridQueue` recipe below applies to a Playwright `tab` runtime.

Canonicalize and deduplicate the selected Page/profile inputs (from `active-status`, or otherwise supplied/stored links), preserving input order. Read and apply the `/stats-fanpage` complete-Page override in references/grid-readiness.md as the sole measurement/worker contract. Use `createStatsPacedGridAdapter` with the required `waitForStatsGrid` and bundled scanner. Collect at most the configured first natural unique Reel cards; commit only when each has a full ID and valid Views. Keep the worker on its Page while loading, freeze complete cards and wait only for unresolved fields. Apply `../references/browser-tabs.md`; reuse the retained available browser pool.

Apply the `/stats-fanpage`-only action pause in `references/grid-readiness.md`: give each tab its own `statsActionPauseMs` lane sharing one stop controller, so up to the Page-count worker tier (max 3) navigations can overlap. Await the tab's pause before each retry, reload and next Page/Reel navigation on that tab. Use its `createStatsPacedGridAdapter` wrapper over the shared direct adapter. Do not let a tab start two actions at once or exceed the worker ceiling. Read Views from the Page grid; this rule does not authorize opening individual Reels for measurement. Do not apply this pause policy to `/auto-update-link`.

Followers must never delay a ready Reel snapshot. If not obtained for free in a grid read, store it as unavailable. Commit a confirmed grid of 1–4 readable Reels immediately when no target card is pending; read only the initially visible cards and never scroll to reach the five-card quota (the single zero-card recovery scroll in `grid-readiness.md` is the only exception). If list end is unconfirmed, record one coverage status in the report metadata. Include measured Views in the total, comparison with the same measured Page scope, and chart history. Use `runErrors` only for actual access failures. Follow `grid-readiness.md`. An explicit empty-Reels state or a loaded Page with no Reels tab commits zero; a zero-card read waits `statsZeroGridWaitMs` before deferral. An uninitialized grid never means zero. Freeze each complete snapshot, advance that worker immediately within the configured 40-Page batch, then save the entire batch once; flush the final remainder once. Resume acknowledged batches without rescanning them. Keep one source baseline across all batches and preserve actual card timestamps. Do not reopen a loading Page merely because `retryLimit` was reached: only a real error or readiness timeout enters recovery.

Return visible card `viewsText` for `parseFacebookReelCount` in the stats adapter. On Vietnamese Facebook Reel cards K = 1,000 and T = 1,000,000; `1,2T` = 1,200,000. The report renders millions as M. Keep this input parser separate from the canonical dashboard T = trillion formatter, and never reinterpret existing numeric history.

Define the supported condition wait from unresolved fields in `lastSnapshot` and `excludeSlots`. It must also wake for a ready short grid or observed list-end/empty/error UI. A fifth-card-only selector is invalid: it makes short Pages wait until timeout. An existing card anchor is not proof that its missing Views or ID has appeared. Keep the exact ID+Views pair together and stop waiting as soon as the complete-Page contract is satisfied.

## Linked markers and comparisons

- Preserve a prior ✅ only when the exact Page ID + Reel ID matches. For every other Reel, use linkedMarkerForViews with the strict configured threshold.
- Compare Followers and Views with baselines.full. A new Reel is (Mới), K/H: ?, and 🆕 Reel mới; missing Views stays unavailable.
- Calculate K/H only from two usable exact observations and their timestamps. When the exact Views value is unchanged from the prior observation (or the verified Views delta is `0`), store `velocity.rawPerHour: 0` and `velocity.text: "0"`; never carry a previous K/H value forward. If Views increased but an incoming velocity is the placeholder `0`, recompute it from the exact observations or keep `?` when timestamps are unavailable—never display `0` for a real Views increase. New or unavailable observations remain `?`. Status uses only Views delta and K/H; never use lifetime Views to infer momentum.
- Apply the configured trend, fast, good, light, flat, down, new, and nodata rules in order. Rank the clearest trend by underlying positive K/H, then delta Views, then input/Reel order.
- Choose Followers tăng nhiều nhất from the largest signed Followers change in the current run; show the current count and signed change only when comparable.
- Report the actual measured Reel count, as `{actualCount}/{reelsPerPage}` using the configured maximum; never pad absent Reels, invent Views, or retain older rows as fresh observations.
- Aggregate only Page count, visible Reel count, Followers, and total Views. Omit zero deltas.

## Output

Drain the already-prepared local comparison queue and use the fixed completion procedure in `../references/stats-pipeline.md`. For browser-REPL transport, run `node scripts/stats-report-pipeline.js JOURNAL PREVIOUS_STATE_OR_DASH STATE_BASE_JSON [HTML_BASE]` once; it builds the candidate from structured snapshots and invokes the existing finalizer once. Use `-` only when profile preparation returned an empty baseline. Pass HTML_BASE only when the user requests HTML. Never print captured data to chat for manual re-entry, split-copy Reel arrays, rediscover the schema or write a new builder after the last Page.

On complete success, let the pipeline's single finalizer prepend the prior measurement to history.full and cap it at chartHistoryLimit; do not append history manually or call a second finalizer. History is never cleared on Page-list changes or skipped/error Pages: “Views theo lần thống kê” always plots total Views for each measurement. A skipped Page carries its last saved Views into the total so the chart continues without resetting or pausing; total delta always compares with the previous measurement total. Return the finalizer's exact `chatSummary` and apply the fresh attachment rule in `../references/state-and-output.md`.

Unresolved failed, cancelled, or partial runs do not replace current or baselines. Confirmed unavailable-content skips still produce the report under the output rules above.

## Auto-link mode

Use `/stats-fanpage: mode: auto-link` for the normal measurement followed by story publishing for `☣️` Reels. Complete the measurement and the usual report first, then apply [Auto-link publishing](../references/auto-link-publishing.md).

For each `☣️` Reel, resolve its verified Page name against fixed tab `Via` column `Name page`; use that row's numeric `Id Story` as the `Story` row `STT` for `publish` (`node scripts/auto-link-publish.js match CONVERSATION "<page name>" [--via-csv FILE]`). Do **not** open Reels to read captions or search `Title Facebook`/`Title`/`Story mẫu`. If the Page is missing/duplicated in `Via`, or `Id Story` is empty/invalid, skip and record the lookup reason; never fall back to caption matching.

The mode uses the stored `/setting` values of the active profile (`apiweb`, `excel`; plus optional `sheet_webhook` + `sheet_secret`); never ask for them again when they exist and never hardcode them. The spreadsheet always uses fixed tabs `Story` (stories) and `Via` (status); there is no `sheet` setting. When `sheet_webhook` + `sheet_secret` are configured, `auto-link-publish.js publish` writes `Link Mới` through the shared Apps Script Web App (`update_links`) and verifies via gviz; otherwise the agent uses the browser UI fallback. A Reel without `☣️` and a Reel whose row already holds a `Link Mới` value produce no story and no sheet write. Insert only into the `Link Mới` column of the matched `Story` row.

When `publish` reports a glued `CHAPTER`, repair that document tab with the returned `repair.steps`, verify the export, and re-run the command yourself; never ask the user to fix the document.

When `sheetWrite.mode === "apps-script"`, do not open the spreadsheet tab or write `Link Mới` via DOM; report verified results and any `sheetWrite.errors` in plain Vietnamese (keep the raw objects in output files for diagnostics). In browser fallback mode, close the document tab and the Facebook Reel tabs of a Reel once its link is written and verified, and keep the spreadsheet tab open. Attach the auto-link summary to the normal stats `chatSummary`; it must list only user-meaningful per-Reel results: Page name, part-2 URL and a short plain success/skip/failure reason (no raw Reel/Story IDs, Via row numbers, verification codes or HTTP statuses).
