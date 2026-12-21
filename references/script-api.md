# Script API (read this instead of script sources)

The files under `scripts/` are the implementation. Use this page to call them. Open a `scripts/*.js` source only when a documented call fails or a detail is missing here. The reference files stay the authority for rules.

## CLI entry points

Run with `node scripts/<name> ARGS` from the skill directory.

| Script | Usage | Purpose |
|---|---|---|
| `profile-sync.js` | `status CONVERSATION` · `set USERNAME CONVERSATION` · `prepare CONVERSATION RUN_DIR` · `publish CONVERSATION JSON` · `settings CONVERSATION JSON` · `link-request CONVERSATION PROFILE CHAT_URL_OR_OPENCODE_ID` · `link-approve CONVERSATION CODE CHAT_URL_OR_OPENCODE_ID read-and-publish` · `link-complete CONVERSATION` | All fbtool.site profile API calls using the conversation's `X-FB-Profile-Key`. `settings` with `{}` reads masked; with a JSON object saves the given fields. Internal `updateSettings(conversation, '{}', {reveal: true})` reads full secrets for script use only; never print them. |
| `auto-link-publish.js` | `match CONVERSATION "<page name>" [--via-csv FILE]` · `publish CONVERSATION <STT[,STT...]> [--json FILE] [--concurrency N] [--sheet-csv FILE] [--doc-dir DIR] [--dry-run] [--validate-first]` | Auto-link pipeline. `match` resolves Page name via fixed `Via.Name page` → `Id Story`; `publish` uses that as Story `STT`. Full behaviour in `auto-link-publishing.md`. |
| `doctor.js` | `CONVERSATION [--stt <STT>] [--expect-ip <IP>] [--force] [--deep] [--json]` | Read-only preflight, writes `doctor-state.json`. |
| `snapshot-journal.js` | `JOURNAL` (append `{metadata, results}` from stdin) · `JOURNAL --read` | Scan journal append/read. |
| `stats-report-pipeline.js` | `JOURNAL PREVIOUS_STATE_OR_DASH STATE_BASE_JSON [HTML_BASE]` | Builds the stats candidate and runs the single finalizer. |
| `stats-active-pages.js` | `CONVERSATION [--via-csv FILE] [--json]` | Reads the profile's fixed `Via` sheet (`excel` setting) and returns unique Pages with `Status = Đang làm` in sheet order for `/stats-fanpage: mode: active-status`; ignores supplied Page links. |
| `finalize-state.js` | `CANDIDATE_JSON STATE_BASE_JSON [OUTPUT_BASE_HTML] [COMMAND]` | Validates, seals, writes, prints summary and paths. `COMMAND` is `/stats-fanpage`, `/auto-update-link` or `/tool-mate`. |
| `validate-state.js` | `PATH_TO_JSON` | Validates one state file. |
| `render-dashboard.js` | `STATE_OR_REPORT_JSON OUTPUT_HTML` | Renders the dashboard HTML. |
| `migrate-state.js` | `INPUT_STATE OUTPUT_JSON` | Migrates an older state file. |
| `build-browser-scanner.js` | `OUTPUT.mjs` · `--data-url` | Emits the browser scanner module. |
| `tool-mate.js` | `plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--json]` · `comment RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]` · `finalize CONVERSATION RUN_DIR [--json]` · `post-plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--profiles-json FILE] [--json]` · `sheet-ping CONVERSATION [--json]` · `post CONVERSATION RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]` | Bundled `/tool-mate` pipeline. `plan`/`comment`/`finalize` implement `mode: link-reel`; `post-plan`/`sheet-ping`/`post` implement `mode: post-reel` (eligible Via/Story/folder_video tasks with CTA/dialogue-safe descriptions + relative Via/profile matching, Apps Script webhook ping preflight, posting sequentially per Via, Status update via Apps Script webhook + gviz verification). Full behaviour in `tool-mate.md` under `slash/` and `apps-script-sheet-webhook.md`. |
| `conversation-dir.js` | `[PROJECT_DIR]` | Prints the chat's `CONVERSATION_DIRECTORY`: `<PROJECT_DIR>/.opencode/fb-tool/conversations/<OPENCODE_SESSION_ID>` when the session id is set, otherwise `<PROJECT_DIR>`. Use its output for every script that takes CONVERSATION. |
| `elapsed.js` | `start CONVERSATION` · `finish CONVERSATION` · `status CONVERSATION` | Wall-clock timer for one slash command. `start` writes `.run-timer.json`; `finish` prints `Thời gian thực hiện: XX giờ XX phút XX giây` and removes the marker. |
| `bootstrap.js` | `[--json]` | First-load bootstrap: Node ≥ 18 check, installs/refreshes the OpenCode slash commands globally (project fallback), probes fbtool.site, configures the optional `matelogin-mcp` server. |
| `matelogin-mcp.js` | (no args) | Adds `matelogin-mcp` (`{"type":"local","command":["<MateLogin.exe>","--mcp"]}`) to `~/.config/opencode/opencode.json` when MateLogin is installed and the server is missing; never touches other servers. |
| `install-commands.js` | `[--global] [PROJECT_DIR]` | Copies `commands/*.md` idempotently into `~/.config/opencode/commands/` with `--global`, otherwise into `<PROJECT_DIR>/.opencode/commands/`, so OpenCode lists the fb-tool slash commands in the prompt menu. |

## Library exports (`require('./scripts/<name>')`)

- `state-lib.js`: `RULES`, `SCHEMA_NAME`, `META_KEYS`, `UNCONFIRMED_GRID_COMPLETION`, `sealState`, `validateState`, `validateStatsScope`, `calculatePayloadHash`, `upgradeStateShape`, `toDashboard`, `baselineFromCurrent`, `emptyHistory`, `appendHistory`, `dashboardCheckedAt`, `dashboardCompactNumber`, `canonicalCompactText`, `normalizeCompactMetricDisplays`, `normalizeDeltaTexts`, `normalizeUnchangedVelocity`, `velocityIsUnchanged`, `buildChatSummary`, `measurementSkipped`, `hasUnconfirmedGrid`, `isLegacyGridComparison`, `reportAccessErrors`, `compareMeasuredPages`.
- `report-rules.js`: `rules`, `parseDisplayedCount`, `linkedMarkerForViews`, `totalViewsIcon`, `applyLinkedMarkers`, `selectNewestUniqueCards`, `gridSnapshotAction`.
- `page-grid-rules.js`: `statsScopeFromInput`, `selectGridCards`, `sanitizePageName`.
- `grid-browser-adapter.js`: `parseFacebookReelCount`, `createDirectDomReader`, `createDirectGridAdapter`, `createStatsPacedGridAdapter`.
- `grid-scan-runtime.js`: `createGridScanner`, `scanGridPage`, `runGridQueue`.
- `stats-report-pipeline.js`: `createStatsReportBuilder`, `createStatsReportPipeline`.
- `stats-active-pages.js`: `normalizeStatus`, `extractActiveStatusPages`, `loadActiveStatusPages`.
- `stats-pacing.js`: `createStatsActionPacer`, `createStatsTabPacer`, `createStatsPacerController`.
- `url-rules.js`: `clean`, `canonicalize`, `extractTextCandidates`, `isQualifying`, `collectQualifyingUrls`, `pageCommentLinkDecision`.
- Packaged Code Mode readers/runners live under `assets/`: `stats-code-reader.js` (`readStatsGrid`, `parseFacebookReelCount`), `stats-code-runner.js`, `link-code-reader.js` (`readActiveReel`), `link-code-runner.js`. See `references/stats-code-mode-runner.md` and `references/link-code-mode-runner.md`.
- `snapshot-journal.js`: `createSnapshotJournal`, `readJournal`, `summarize`.
- `state-files.js`: `jsonStateBasePath`, `versionBasePath`, `versionedPath`, `readLatestState`, `readPreparedState`.
- `render-dashboard.js`: `buildHtml`, `buildVerifiedHtml`, `verifyHtmlState`.
- `build-browser-scanner.js`: `buildBrowserScanner`.
- `finalize-state.js`: `finalizeState`, `writeNewFile`.
- `profile-sync.js`: `profileStatus`, `setUsername`, `prepare`, `publish`, `requestChatLink`, `approveChatLink`, `completeChatLink`, `updateSettings`, `parseSettingsChanges`, `parseSettingsChangesWithMeta`, `generateSheetSecret`, `appsScriptTemplateForSecret`, `validSheetWebhookUrl`, `recipientId`, `recipientFingerprint`, `ensureRunDirectory`.
- `tool-mate.js`: `buildToolMateTasks`, `groupCurrentFirst`, `buildLinkOnlyCandidate`, `isCheckpointPage`, `parseCurrentContext`, `resultSummary`, `planToolMate`, `commentToolMate`, `finalizeToolMate`, `runCommentFlow`, `CdpClient`, `normalizeNameKey`, `matchViaProfile`, `fbUiLength`, `splitTitleFacebook`, `buildPostReelDescription`, `parseViaCsvRows`, `scanVideoFolder`, `buildPostReelTasks`, `createErrorRepeatGuard`, `buildSheetStatusUpdates`, `requireSheetWebhookSettings`, `requestSheetWebhookOnce`, `callSheetWebhook`, `pingSheetWebhook`, `verifyViaStatuses`, `applySheetStatusUpdates`, `runPostFlow`, `postResultSummary`, `planPostReel`, `postToolMate`, `resolveReupTableColumns`, `parseReupDurationText`, `postUploadRejectedMessage`, `postUploadBusyState`, `friendlyErrorMessage`, `selectToolMateTarget`, `priorStopForVia`.
- `auto-link-publish.js`: `parseCsv`, `csvToObjects`, `normalize`, `stripChapterPrefixes`, `matchViaPage`, `parseDocument`, `buildContent`, `hashPrompt`, `imageCachePath`, `readImageCache`, `rememberImageJob`, `IMAGE_JOB_TIMEOUT_MS`, `buildLinkUpdatePayload`, `verifyLinksViaGviz`, `writeLinksViaWebhook`.
- `sheet-webhook.js`: `requireSheetWebhookSettings`, `requestSheetWebhookOnce`, `callSheetWebhook`, `pingSheetWebhook`.
- `doctor.js`: `maskSecret`, `missingColumns`, `missingViaColumns`, `parseCsv`.
- `conversation-dir.js`: `conversationDir`.
- `elapsed.js`: `formatDuration`, `startTimer`, `finishTimer`, `peekTimer`.
- `install-commands.js`: `installCommands`, `globalCommandsDir`, `projectCommandsDir`.
- `bootstrap.js`: `bootstrap`, `siteReachable`, `MIN_NODE_MAJOR`.
- `matelogin-mcp.js`: `SERVER_NAME`, `configPaths`, `candidateExecutables`, `findMateLogin`, `withMateloginServer`, `ensureMateloginConfig`.

## Behaviour that callers rely on

- `createStatsPacedGridAdapter({pacer, waitForStatsGrid, ...adapterOptions})` wraps `createDirectGridAdapter`; it rejects a missing pacer or wait function.
- `runGridQueue(pages, workers, options)` accepts `onCommit`, `onCheckpoint`, `checkpoint`, `holdWorkerForCommit`; `onCommit` may be async and is drained before the worker is reused unless `holdWorkerForCommit` is set.
- `createDirectGridAdapter({tab, rules, readGrid, readArgs})` requires `readGrid` to be a function (source strings are rejected) and exposes `readDom(reader, args)`.
- `finalize-state.js` only accepts `/stats-fanpage`, `/auto-update-link` and `/tool-mate` as the command argument.
- `tool-mate.js` link-reel plan/comment/finalize write `tool-mate-plan.json`, `tool-mate-result.json` and `tool-mate-final.json` inside RUN_DIR. `plan` must run before opening any profile; zero eligible tasks stops without profile work. `comment` requires the already-open MateLogin profile CDP port and never stops the profile; `finalize` uses the `/tool-mate` link-only finalizer view and publishes once. post-reel `post-plan`/`post` write `tool-mate-post-plan.json`/`tool-mate-post-result.json`; `post-plan` validates `folder_video`, requires `sheet_webhook` + `sheet_secret`, pings the Apps Script webhook, loads the full Story tab in parallel with Via, writes shortened descriptions, and requires zero browser/profile work when `taskCount` is 0; `post` takes CONVERSATION + RUN_DIR, runs one Via on an already-open CDP port, retries once only for errors before clicking Đăng, stops on the second identical page error (exit 2), checkpoint, or uncertain-after-click timeout, then updates Status through the Apps Script webhook (handling 302 redirects) and verifies via gviz, returning `sheetUpdates`, `sheetUpdateResults`, `sheetErrors`; it never stops/opens profiles itself or edits Sheets via browser DOM. Both summary functions return compact Markdown tables.
- `profile-sync.js` reads the profile key from `<CONVERSATION>/profile-binding.json`; never accept a key on the command line. `settings` accepts `"sheet_secret":"auto"`: it generates a 43-char URL-safe secret, saves it encrypted and returns it once in `generated.sheet_secret` (CLI JSON) for the agent to show the user for Apps Script; normal reads keep it masked. Whenever a non-empty `sheet_secret` is set, `settings` also writes `<CONVERSATION>/apps-script-webhook.gs` from `assets/apps-script-webhook.gs` with `const SECRET` filled in and returns `scriptFile`; the agent sends that file (clickable path) in the notification step so the user can copy the whole script into Apps Script.
- `auto-link-publish.js match` reads fixed `Via` columns A,B,C,E,G and resolves a Page name against `Via.Name page` (normalized) to the row's numeric `Id Story`/`matchViaPage` result; no caption/`Title Facebook` search. `publish` uses that `Id Story` as the Story `STT`, and writes `Link Mới` via the shared Apps Script webhook (`action: "update_links"`, fixed `sheet = "Story"`, links `{stt, link: partUrl}`) and verifies gviz when `sheet_webhook` + `sheet_secret` are configured; output `sheetWrite.mode` is `apps-script` (per-result `linkWritten`) or `browser-dom` when the webhook is not configured. Webhook verifies row by STT and refuses to overwrite non-empty `Link Mới` (`link_present`). `sheet-webhook.js` holds the shared redirect-aware HTTP client for both `post-reel` and `auto-link`.
