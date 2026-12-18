# `/tool-mate`

Use `/tool-mate: mode: link-reel` to post the stored link text as one comment on each eligible `☣️` Reel of the active profile, using the Via/Story Google Sheet and the MateLogin profile for each Via. No other mode is defined yet; if another or missing mode is supplied, report that only `mode: link-reel` is defined and do not open Facebook.

Apply `../references/matelogin-proxy.md` and `../references/profiles.md` before opening a profile. Read the stored `/setting` values of the active profile (`excel`, `sheet`, optional `keyproxy`); never hardcode them, never keep them only in chat, and never print `keyproxy`, proxy credentials or profile notes. Read the spreadsheet over HTTPS CSV/gviz or from the logged-in browser tab; do not use the Google Drive MCP.

## Bundled script

Use the bundled script for the three phases. Run `plan` first, before resolving or opening any MateLogin profile. If `plan` returns zero eligible tasks, report that result (with any skipped/errors) and stop: do not check outbound proxy or open any MateLogin profile, and do not call `comment` or `finalize`. Only Vias that have at least one task in `tool-mate-plan.json` get profile resolution, proxy check, launch and comments. The agent still opens/stops those profiles through `matelogin-mcp` and passes the profile's CDP port to `comment`.

```powershell
node scripts/tool-mate.js plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--json]
node scripts/tool-mate.js comment RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]
node scripts/tool-mate.js finalize CONVERSATION RUN_DIR [--json]
```

- `plan` calls `profile-sync.js prepare` on a fresh RUN_DIR, loads the stored `excel`/`sheet` settings (or local exported CSVs with `--via-csv`/`--story-csv`), maps the `Via` tab and configured Story tab, and writes `tool-mate-plan.json` with eligible tasks plus errors/skipped entries. It prints or returns the task list for review. With `taskCount: 0`, stop here without opening a MateLogin profile.
- `comment` reads `tool-mate-plan.json`, connects to the open MateLogin profile's CDP port, applies current-page-first ordering, uses the account-menu Page rule (including both chooser layouts: search box for more than 9 Pages, direct list for 9 or fewer), posts and verifies one comment per eligible Reel, and writes `tool-mate-result.json`. When the plan contains tasks for more than one Via, run `comment` once per Via with `--via <Via>` and that Via's profile CDP port; results are merged across Via runs. On a checkpoint it stops immediately, writes the partial result, exits with code 2, and leaves the profile open; do not call `finalize` until the user handles it. Per-Reel errors are recorded and the next Reel/Page continues.
- `finalize` reads the plan/result files, changes only successful Reels from `☣️` to `✅`, omits prior `runErrors`, runs the single link-only finalizer with command `/tool-mate`, publishes the fresh report once through `profile-sync.js publish`, and writes `tool-mate-final.json`. With no successful changes it writes `status: "no_changes"` without publishing.
- `--tab-url PART` selects a specific profile tab when several Facebook tabs are open; otherwise the first `https://www.facebook.com/` page target on that CDP port is used.

## Source report and Sheet

- Prepare the active profile with `node scripts/profile-sync.js prepare`; use the pinned report from fbtool.site. Only Reels whose stored marker is `☣️` are candidates. Do not open Reels just to refresh Views or any other metric.
- **Via tab** (tab named `Via`) columns: `STT`, `Status`, `Id Story`, `Id page`, `Name page`, `Link page`, `Via`, `Note`; ignore trailing helper columns without headers.
- **Story tab** (the stored `sheet` tab, for example `Story`) columns: `STT`, `Story mẫu`, `Title`, `Full story`, `Title Facebook`, `Prompt Video 30s`, `Prompt image`, `Noted`, `Video 20s`, `Video 21s`, `Link Mới` (K), `FULL TITLE`, `Column 13`.
- Read `FULL TITLE` as its displayed text, never as a formula. Never write any spreadsheet cell or column in this command; in particular never write `Title Facebook`.
- Match a report Page to `Via.Name page` after trimming, case-insensitively, using the exact Page name. Only Pages with one matching Via row are in the link-reel queue; if several Via rows match the same Page, record an error and leave its Reels `☣️`.
- Match `Via.Id Story` to `Story.STT` by trimmed text equality, never by row position.
- A Reel is eligible only when its matching Via row has a non-empty `Via` name, the Story row exists, and its `Link Mới` is non-empty. A missing Story row or empty `FULL TITLE` is an error for that Page; an empty `Link Mới` is skipped (no comment). All eligible `☣️` Reels of the same Page receive the same `FULL TITLE` content.
- Group candidates by `Via` name in order of first appearance. Finish every Page and Reel of one Via before switching to another; open each MateLogin profile only once. **Current-page-first:** before following that queue, inspect the already open tab. If it is an eligible target Reel (or its target Page), comment on that visible Reel/Page first; do not navigate away or switch Page while an open target Reel is uncommented. That initial current Page/Via takes precedence over the queue order; finish all eligible Reels of the current Page, then continue with the remaining Pages grouped by Via in first-appearance order. Never bounce back and forth between Pages.

## Per-Via flow

1. For each Via that has at least one task in `tool-mate-plan.json` (skip Vias with no tasks without opening or checking any profile): resolve one MateLogin profile for the `Via` name (trimmed, case-insensitive search). Zero or multiple ambiguous matches: report and skip that Via. Apply `../references/matelogin-proxy.md` with `keyproxy`: check the proxy up to 3 times; if dead, find the CloudSale order and call `check-replace-ip`, then check up to 2 more times; if still dead, report and do not open.
2. Open the profile once. Stay on the current page for account switching; do not navigate to another Facebook link just to change account or Page, and do not switch to the personal via first.
3. Before switching Page, check the already open tab: if it is an eligible target Reel and the composer is under that target Page, keep it and go straight to step 4 without navigating or switching Page. Otherwise open the account menu on the current page. If the target Page name is the first entry at the top (currently selected), skip switching Page. Otherwise choose **“Xem tất cả trang cá nhân”** and handle the two possible chooser layouts:
   - **More than 9 Pages:** panel **“Trang & trang cá nhân của bạn”** with a search box **“Tìm kiếm trang cá nhân và Trang”** — type the exact target Page name into that search box, wait for the filtered result, then select the target Page. Do not scan only the visible rows; later Pages are hidden until searched.
   - **9 Pages or fewer:** panel **“Chọn trang cá nhân”** — click the target Page directly in the visible list; do not search in this layout.
   Do not click quick-switch shortcut entries in the account menu. If the Page cannot be found, record the Page error, skip its Reels, and continue with the next Page; in the same Via reuse the chooser, and for another Via return to step 1.
4. For each eligible `☣️` Reel of the Page in report order: if it is not already open, open its stored Reel URL; open the comment panel if it is closed, verify the composer says `Bình luận dưới tên <Page>`, then paste the full display text of `FULL TITLE` and submit **exactly one** comment as that Page. Never comment as the personal profile, and never type the content character by character. Do not wait for or inspect existing comments to deduplicate, and do not skip based on existing comments — manual commenting is the user's own control. Submit at most once per Reel, never retry the submit click, and never delete comments automatically. Verify the new comment appears under the Page with the complete text (title, `NEXT PART 2`, link and closing) before continuing.
5. On a checkpoint or security verification, stop immediately, report it, and keep the profile open for the user. For other per-Reel errors, record the error, close popups automatically, leave that Reel's marker unchanged, and continue with the next Reel. A failed or skipped Reel stays `☣️` and is listed in the final summary.

## Update the report once and finish

- After all Vias, Pages and Reels are processed, update the fbtool.site state exactly once using the link-only finalizer transaction with command `/tool-mate` (the bundled `tool-mate.js finalize` command does this: build the candidate from the prepared report, change only successful Reels from `☣️` to `✅`, omit prior `runErrors`, run `node scripts/finalize-state.js CANDIDATE STATE_BASE /tool-mate`, then `node scripts/profile-sync.js publish`). Preserve Views, `checkedAt`, Status, velocity, baselines, history and `statsScope`. Failed and skipped Reels remain `☣️` and are listed with reasons.
- Print the final summary: successful Reels and Pages, failed/skipped Reels with reasons, the final Linked counts, and the publish run ID/status. Include the elapsed-time line last as for every slash command.
- Stop the profile (`stop_profile`) for every Via that has no remaining Reels.

## Efficient execution

- Process the currently open eligible Page/Reel first and finish all eligible Reels of that Page before moving to another Page; never bounce between Pages or navigate away from an open target Reel without commenting on it.
- Use the MateLogin profile's CDP session for all in-page actions in one loop per run instead of repeated full snapshots/screenshots; poll compact DOM conditions rather than using fixed sleeps.
- Insert `FULL TITLE` directly into the focused comment box of the target profile page (for example with CDP `Input.insertText`). Avoid OS clipboard/`SendKeys`: foreground focus can switch to the OpenCode window and paste into the wrong app. If OS keys are ever used, verify the foreground window belongs to the profile before sending anything.
- Batch independent preparation (Sheet fetch over HTTP, report preparation, profile list/proxy check) and combine report prepare + link-only finalize + publish + verification in one process. Reuse the same automation script across runs.
- Do not take screenshots or dump full accessibility snapshots unless needed for recovery or debugging.
