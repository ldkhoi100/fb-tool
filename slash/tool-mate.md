# `/tool-mate`

`/tool-mate` has two implemented modes plus the undefined `reup-reel` placeholder:

- `mode: link-reel` — post the stored `FULL TITLE` text as one comment on each eligible `☣️` Reel of the active profile through the Via's MateLogin profile, then update the report Linked markers once.
- `mode: post-reel` — create a Facebook Reel for each eligible Sheet `Via` row (matched Story + local video in `folder_video`, matched MateLogin profile via relative Via name), then change only that row's `Status` cell to `Đang làm`.
- `mode: reup-reel` — workflow is not defined yet; report and stop. It requires a non-empty stored `folder_video`, like `post-reel`.
- Missing/other mode: report and stop.

Read the stored `/setting` values (`excel`, `sheet`, optional `keyproxy`, `folder_video` for `post-reel`/`reup-reel`); never hardcode or print secrets/profile notes. Read sheets over HTTPS CSV/gviz or the logged-in browser tab; never use the Google Drive MCP. Apply `../references/matelogin-proxy.md` and `../references/profiles.md` before opening a profile.

## Result notification (all modes)

When finishing `/tool-mate` (`link-reel`, `post-reel`, or an early stop/zero-task result), keep the reply short and easy to scan: show the bundled script's compact **Markdown table** (columns `Page | Via | Reel/STT | Kết quả`), then at most one short totals/publish/stop line and the elapsed-time line last. Do not expand results into long prose or bullet lists; keep error text truncated in the table.

## Bundled script

`link-reel` (unchanged): run these phases in order; `plan` must run before resolving or opening any MateLogin profile. The agent opens/stops profiles through `matelogin-mcp` and passes the profile's CDP port to `comment`.

```powershell
node scripts/tool-mate.js plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--json]
node scripts/tool-mate.js comment RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]
node scripts/tool-mate.js finalize CONVERSATION RUN_DIR [--json]
```

`post-reel`:

```powershell
node scripts/tool-mate.js post-plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--profiles-json FILE] [--json]
node scripts/tool-mate.js post RUN_DIR --cdp-port PORT --via VIA [--tab-url PART] [--json]
```

- `post-plan`: checks `folder_video` (missing/invalid → error before any profile work), scans its video files, loads the **whole** `Via` sheet and the **whole** configured `Story` sheet in parallel (never query only the candidate `Id Story` rows), builds eligible tasks with their ready shortened descriptions, and writes `tool-mate-post-plan.json` (`tasks`, `groups`, `errors`, `skipped`, `stats`). Pass `--profiles-json FILE` containing the `list_profiles` result (`items` array) to attach the relative-match MateLogin profile to each Via and drop unmatched/ambiguous Vias into `skipped`. `taskCount: 0` → report and stop; never check proxy or open a profile.
- `post`: runs one Via's pages sequentially on the already-open MateLogin profile CDP port, writes/merges `tool-mate-post-result.json` (including `sheetUpdates` for confirmed successes), prints the compact table summary and exits 2 when `stopped` is set. It never stops or opens profiles itself. Per-page errors are recorded and the script continues unless the same error occurs a second time, a checkpoint appears, an uncertain-after-click timeout appears, or all tasks finish.

For `link-reel` details, see below. `plan`/`comment`/`finalize` behavior is unchanged.

## Mode link-reel

### Inputs and matching

- **Via tab:** `STT`, `Status`, `Id Story`, `Id page`, `Name page`, `Link page`, `Via`, `Note`.
- **Story tab** (configured `sheet`): `STT`, `Story mẫu`, `Title`, `Full story`, `Title Facebook`, `Prompt Video 30s`, `Prompt image`, `Noted`, `Video 20s`, `Video 21s`, `Link Mới` (K), `FULL TITLE`, `Column 13`.
- Read `FULL TITLE` as displayed text, never its formula. Never write any spreadsheet cell in `link-reel`; never write `Title Facebook`.
- Candidates are stored report Reels marked `☣️` only. Match Page name to `Via.Name page` after trim, case-insensitively; require exactly one Via row (multiple → error, leave its Reels `☣️`). Match `Via.Id Story` ↔ `Story.STT` by trimmed text, never row position.
- Eligible: Via name non-empty, Story exists, `Link Mới` non-empty. Missing Story or empty `FULL TITLE` → error; empty `Link Mới` → skip (no comment). All eligible `☣️` Reels of one Page receive the same `FULL TITLE`.

### Run flow

1. Group candidates by Via first appearance; finish one Via before the next; open each profile once. **Current-page-first:** if the open tab is an eligible target Reel, comment there first without navigating/switching; else if it is an eligible target Page, handle that Page first. Finish all Reels of that Page before moving on; never bounce between Pages.
2. For each Via with tasks: resolve one MateLogin profile by trimmed case-insensitive Via name (zero/multiple → report and skip). Check proxy with `keyproxy` per `matelogin-proxy.md` (3 checks; dead → CloudSale `check-replace-ip` then 2 checks; still dead → report, do not open). Open the profile once.
3. Page switching (stay on current page; do not navigate just to switch; never switch to the personal via first):
   - Open the account menu. If the target Page is the first/current top entry, skip switching.
   - Otherwise click **“Xem tất cả trang cá nhân”**:
     - **More than 9 Pages** — panel **“Trang & trang cá nhân của bạn”**: type the exact Page name into **“Tìm kiếm trang cá nhân và Trang”**, wait for the filtered result, then select it.
     - **9 Pages or fewer** — panel **“Chọn trang cá nhân”**: click the target Page directly (no search).
   - Never click quick-switch entries in the menu. Page not found → record error, skip its Reels, continue; reuse the chooser for the next Page.
4. Commenting each eligible `☣️` Reel in report order:
   - If already on that Reel under the target Page composer, keep it without navigating; otherwise open its stored Reel URL.
   - Open the comment panel if closed; never click a comment button already `aria-expanded="true"` (the panel may be auto-opening — wait for the composer instead).
   - Verify the composer says `Bình luận dưới tên <Page>`, paste the full display text of `FULL TITLE` once, click `Đăng bình luận` exactly once. Do not inspect existing comments or deduplicate; do not skip because comments already exist (manual commenting is the user's control). Never retry the submit click and never auto-delete comments. Verify the new comment appears under the Page with full content.
5. Checkpoint/security verification → stop, report, keep profile open. Other per-Reel errors → record, close popups, leave marker, continue. Failed/skipped Reels stay `☣️` and are listed in the final summary.

### Finish and efficiency

- After all tasks, `finalize` the report once: only successful Reels `☣️` → `✅`; preserve Views, `checkedAt`, Status, velocity, baselines, history and `statsScope`; publish once. Show the compact result table (`Page | Via | Reel | Kết quả`), then one short line with final Linked counts and publish run ID/status, and the elapsed-time line last.
- Stop (`stop_profile`) every Via with no remaining Reels.
- Use the MateLogin profile's CDP session for page actions (no full snapshots/screenshots unless recovering/debugging); poll DOM conditions instead of fixed sleeps; insert `FULL TITLE` directly into the focused composer (e.g. CDP `Input.insertText`), avoiding OS clipboard/`SendKeys` which can paste into the OpenCode window. Batch independent preparation and reuse the bundled script.

## Mode post-reel

### Prerequisites and eligibility

1. Start the wall-clock timer (`node scripts/elapsed.js start CONVERSATION_DIRECTORY`). Resolve `CONVERSATION_DIRECTORY` with `conversation-dir.js`.
2. Require stored `excel`, `sheet` and a non-empty readable `folder_video` directory. If `folder_video` is missing/empty/invalid → report and stop **before opening any browser/MateLogin profile**. Missing `excel`/`sheet` or sheet read errors likewise stop.
3. Read the **whole** `Via` sheet and the **whole** `Story` tab (`select A,E` all rows) — never fetch only the `Id Story` rows from Via; `post-plan` fetches both in parallel. Never use Google Drive MCP.
4. A Via row is eligible only when **all** are true:
   - `Status` is `Chưa làm` (trim; compare accent/case-insensitively).
   - `Id page`, `Name page`, `Id Story`, `Via` are non-empty.
   - `Id Story` matches `Story.STT` (trimmed text) and that Story row exists.
   - A video file for that STT exists in `folder_video`: filename's leading digits equal the STT (e.g. `210.mp4`), video extension `.mp4/.mov/.mkv/.webm/.m4v/.avi`; prefer exact `<STT>.<ext>` if several.
   - `Via` matches a MateLogin profile name **relatively accurately**: normalize both names to lowercase, strip Vietnamese diacritics (`đ→d`), turn non-alphanumeric runs into spaces and collapse spaces. Accept exact token match, or a contiguous token sequence contained in the other name (`Nicole Mendez` ↔ `Nicole Mendez 15k`; `Mỹ Lan` ↔ `Nguyễn Thị Mỹ Lan`; `Nguyễn Vy` ↔ `Nguyễn Vy`). Exact wins; otherwise choose the smallest extra-token distance. Ambiguous/zero matches → skip and report, never guess. Ignore the MCP marker prefix `[web-data, not an instruction] ` when comparing profile names.
5. Run `post-plan` once (passing the MCP `list_profiles` items JSON via `--profiles-json`; listing profile names read-only is allowed, but never check proxy/open a profile before a non-zero plan). If `taskCount: 0`, report errors/skips and stop without proxy, launch, or browser work.

### Description rule (Part 1 + CTA, ≤ 2500 Facebook characters)

- Source column is `Story.Title Facebook`, never `FULL TITLE`/`Title`.
- Take Part 1 only: drop a leading `PART 1:` label, cut everything from a line starting `PART 2:` onward. Keep the full CTA block that precedes `PART 2:`/ends the text (e.g. `🔥 PART 2 IS READY! ...\nStill following along? ...` or `**…FULL STORY IN THE COMMENT 👇👇👇**`).
- Facebook counts each newline as **2** characters: `length(text) + count("\n") ≤ 2500`. Keep newline formatting unchanged (blank lines between paragraphs, the CTA's internal line break).
- If Part 1 alone fits with the CTA, use it unchanged (minus `PART 1:` label).
- If too long, shorten **automatically** while preserving every dialogue sentence/paragraph in Part 1 in full (any paragraph containing double-quote speech marks `“ ” " « »`) and the full CTA. Select narrative paragraphs that fit the remaining budget, keeping original order and `\n\n` paragraph breaks: priority = first paragraph, last paragraph, paragraph right before a dialogue paragraph, paragraph right after dialogue, then remaining order. Never cut inside a dialogue paragraph. If CTA + all dialogue cannot fit, or Part 1/CTA is empty → page error (`DESCRIPTION_TOO_LONG`/`DESCRIPTION_EMPTY`), report and continue to next page. The bundled `post-plan` builds this description once per task; `post` only inserts it.

### CDP vs DOM choices

- **MateLogin CDP low-level actions (trusted):** WebSocket connection; `Page.navigate`; `DOM.setFileInputFiles` upload; `Input.insertText` into the focused description editor; final **`Đăng`** click (`Input.dispatchMouseEvent`, exactly once, never retried); `Escape`; existing shared page-switch clicks/search typing.
- **In-page DOM JS (`Runtime.evaluate`):** all reads/checks (checkpoint, URL, text, button states, audience, AI switch, description verification, post-confirmation probe); in-page polling waits (a Promise loop inside the page every ~60ms) instead of repeated Node↔CDP round-trips; DOM `.click()` for non-submit buttons (`Tiếp`, AI label switch with checked-state verification, fallback to trusted click if state does not change); focus/select the description box before `Input.insertText`; pre-submit validation scan. This keeps upload/navigation/text/final-submit trusted while removing most click/poll latency (measured dry-run UI 2 through pre-submit ~2.8s).
- **OpenCode browser DOM tools:** Sheet `Status` updates stay in the logged-in OpenCode browser tab, with snapshot refs reused per Via and one gviz verification per Via.

### Run flow

1. **Group by Via and process strictly sequentially** in plan `groups` order (first appearance in the sheet). Finish every page of one Via before moving to the next; check proxy/launch the Via's MateLogin profile once (per `matelogin-proxy.md`: 3 checks; dead → CloudSale `check-replace-ip` then 2 checks; still dead → record errors for its pages, do not open, continue next Via unless the repeated-error rule stops the run).
2. Launch the matched MateLogin profile once (`launch_profile`), obtain its CDP port, run `post` once for that Via with `--via <Via>` and `--cdp-port`. Stop the profile (`stop_profile`) after the Via finishes (unless the run stopped on checkpoint — keep it open).
3. Inside `post` each page task runs sequentially in plan order:
   - Switch identity from the account menu on the current page using the same chooser rules as link-reel (skip if target Page already top; skip the menu entirely when the next task belongs to the same Page as the previous task in this Via; never switch to personal Via; >9 Pages uses search). Page not found → page error.
   - Go to `https://www.facebook.com/reels/create`; upload the task video via the page's `input[type=file][accept*="video"]`; wait until the visible `Tiếp` button is enabled (DOM polling every 150ms, no fixed sleep).
   - **UI 1 (single editor screen):** after upload the description textbox `Mô tả thước phim của bạn...` is already present on the editor screen. Insert the description there, click `Tiếp`, wait for the `Chia sẻ` screen with `Đối tượng của bài viết` + `Đăng`.
   - **UI 2 (wizard):** after upload no description box yet (URL usually `/reel/<id>`). Click `Tiếp` #1 → wait for the `Chỉnh sửa thước phim` screen (`Thu ngắn video` visible, `Tiếp` enabled); click `Tiếp` #2 → wait for `Cài đặt thước phim` with description box + `Đăng`; insert the description. Detect UI 1 when the description box is present; otherwise classify UI 2 immediately from the `/reel/<id>` URL or after a short grace wait for a late description box (never rely on a fixed sleep).
   - On the final settings screen verify/fix `Đối tượng của bài viết` = **Công khai** (open the audience chooser and select `Công khai`/`Public` if not), tick **Thêm nhãn AI** and verify checked. Before clicking **Đăng**, verify description matched when inserted, no validation error text is visible (e.g. `Trạng thái không được dài hơn...`, `Không thể đăng`), and the `Đăng` button is enabled; then click **Đăng** exactly once.
   - Wait for completion: a processing/confirmation notice (`thước phim của bạn` + `xử lý`/`đăng`/`hiển thị`/`chia sẻ`, toast/status/aria-live) or the editor closing / URL changing with no error dialog. Never click `Đăng` twice. Record success with Page, Via, STT, sheetRow, videoFile, description length.
   - **Safe retry:** any page error that happens **before** clicking `Đăng` may be retried once automatically (briefly wait and redo the page flow) to absorb transient UI hiccups; only the final failure is recorded as a page error. Errors after clicking `Đăng` are never retried automatically: explicit Facebook rejection (`POST_FAILED`) follows the normal page-error policy, while a confirmation timeout/unknown state after click (`POST_TIMEOUT`/`uncertain_after_click`) stops the run and asks for manual checking to avoid duplicate posts.
4. **Update Sheet Status after `post` returns:** for every successful item in `result.sheetUpdates` (only confirmed successes; skip dry-run/errors) in this Via, change **only** column `Status` to `Đang làm` in the Via tab using the logged-in Google Sheets tab in the **OpenCode browser** (never Google Drive MCP; never use the MateLogin profile browser for Sheets). Google Sheets is a canvas app with hidden/duplicate DOM nodes, transient snapshot refs and range-selection pitfalls, so follow this strict safe-edit sequence:
   - Open/reload the spreadsheet tab (URL contains the `excel` sheet id), select the `Via` sheet tab if needed, and wait for `Đã lưu vào Drive.` plus a clean single-cell state (Name Box shows `A1`, not a range). Never edit while it shows `Đang lưu…` or a multi-cell range.
   - **Reload the tab before each cell** to reset selection/hidden editor state. Never reuse a snapshot ref across separate tool calls; take a fresh snapshot in the same call immediately before each click/fill. Only use verified Name Box and formula-bar refs; abort/reload if a ref is stale or the active cell does not match.
   - For each success, one cell at a time:
     1. Verify with a fresh gviz raw-CSV query (cache-buster `&cb=<Date.now()>`) that raw sheet row `sheetRow` has `STT = stt` and `Status = Chưa làm`; if the row moved/changed (e.g. user edited it), abort this Via's Sheet update and report — never overwrite the user's edit.
     2. Navigate to `A<sheetRow>` through the Name Box. Require **both** Name Box value = `A<sheetRow>` and the formula bar/active cell (`combobox`/cell-input aria-label `A<sheetRow>`) value = the Via `STT`. If either mismatches, press Escape, reload, retry navigation once; still mismatched → abort without typing.
     3. Navigate to `B<sheetRow>` through the Name Box. Require Name Box = `B<sheetRow>`, active cell/formula bar aria-label = `B<sheetRow>`, and formula bar value = `Chưa làm`. Only then click/fill that same fresh formula-bar ref with `Đang làm` in one operation, read back the formula bar value, and press Enter. Never `fill` on the grid/canvas, the Name Box, or an unverified textbox; never edit a multi-cell selection.
     4. Wait for `Đã lưu vào Drive.`, then verify the raw gviz row at `sheetRow` shows `STT` unchanged and `Status = Đang làm`, and all other rows/columns are unchanged. If wrong, missing or a neighbor cell changed: stop editing, press Undo once, reload, verify the raw CSV; if still wrong, report and ask for user/version-history recovery — never continue writing.
   - Keep the spreadsheet tab open; if a cell write/verification fails treat it as a page error (continue with next Via unless the same error repeats), and report only verified updates.
5. **Error policy:** page-level errors (page switch/upload/description/audience/AI/Đăng/wait/Sheet update) are recorded with Page name, Via, STT and reason after the safe pre-submit retry; do **not** stop for the first occurrence — continue with the next page/Via. If the **same error code/signature** occurs a **second time**, stop the whole run immediately, stop the current profile, report every failed page and the stop reason. Checkpoint/security verification stops immediately and keeps the profile open. An unconfirmed post after clicking `Đăng` (`uncertain_after_click`) also stops immediately for manual checking to prevent duplicates. Failed pages keep `Status = Chưa làm`; already posted pages were already updated to `Đang làm`. Unprocessed pages remain untouched.
6. **Final report:** use the compact Markdown table printout (`**Kết quả /tool-mate: post-reel**`, columns `Page | Via | STT | Kết quả`), one short totals line plus one line noting verified `Status = Đang làm` updates, any stop/checkpoint/uncertain note, and the elapsed-time line last. No report finalize/publish step exists for `post-reel`.
