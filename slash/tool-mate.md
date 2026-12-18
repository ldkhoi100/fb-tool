# `/tool-mate`

`/tool-mate: mode: link-reel` posts the stored `FULL TITLE` text as one comment on each eligible `☣️` Reel of the active profile, using the Via/Story Google Sheet and each Via's MateLogin profile. Only `mode: link-reel` is implemented yet. `mode: post-reel` and `mode: reup-reel` require a non-empty stored `folder_video`; if missing/invalid, report and stop without opening a browser/profile — their workflows are not defined yet. For another or missing mode, report and stop.

Read the stored `/setting` values (`excel`, `sheet`, optional `keyproxy`, optional `folder_video` for future `post-reel`/`reup-reel`); never hardcode or print secrets/profile notes. Read sheets over HTTPS CSV/gviz or the logged-in browser tab; never use the Google Drive MCP. Apply `../references/matelogin-proxy.md` and `../references/profiles.md` before opening a profile.

## Bundled script

Run these phases in order; `plan` must run before resolving or opening any MateLogin profile. The agent opens/stops profiles through `matelogin-mcp` and passes the profile's CDP port to `comment`.

```powershell
node scripts/tool-mate.js plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--json]
node scripts/tool-mate.js comment RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]
node scripts/tool-mate.js finalize CONVERSATION RUN_DIR [--json]
```

- `plan`: prepares a fresh RUN_DIR with the pinned report, loads the Sheet/settings (or local CSVs), writes `tool-mate-plan.json` (`tasks`, `errors`, `skipped`). If `taskCount: 0`, report and stop — no proxy check, no profile launch, no `comment`/`finalize`.
- `comment`: runs the CDP page flow, writes/merges `tool-mate-result.json`. With multiple Vias, run once per Via with `--via <Via>` and that Via's profile CDP port. Checkpoint → stop immediately, write partial result, exit 2, keep profile open. Per-Reel errors are recorded and the loop continues.
- `finalize`: changes only successful Reels `☣️` → `✅`, omits prior `runErrors`, runs the link-only finalizer `/tool-mate`, publishes once via `profile-sync.js publish`, writes `tool-mate-final.json`. No successful changes → `status: "no_changes"`, no publish.
- `--tab-url PART` selects a specific Facebook tab; otherwise the first `https://www.facebook.com/` page target is used.

## Inputs and matching

- **Via tab:** `STT`, `Status`, `Id Story`, `Id page`, `Name page`, `Link page`, `Via`, `Note`.
- **Story tab** (configured `sheet`): `STT`, `Story mẫu`, `Title`, `Full story`, `Title Facebook`, `Prompt Video 30s`, `Prompt image`, `Noted`, `Video 20s`, `Video 21s`, `Link Mới` (K), `FULL TITLE`, `Column 13`.
- Read `FULL TITLE` as displayed text, never its formula. Never write any spreadsheet cell; never write `Title Facebook`.
- Candidates are stored report Reels marked `☣️` only. Match Page name to `Via.Name page` after trim, case-insensitively; require exactly one Via row (multiple → error, leave its Reels `☣️`). Match `Via.Id Story` ↔ `Story.STT` by trimmed text, never row position.
- Eligible: Via name non-empty, Story exists, `Link Mới` non-empty. Missing Story or empty `FULL TITLE` → error; empty `Link Mới` → skip (no comment). All eligible `☣️` Reels of one Page receive the same `FULL TITLE`.

## Run flow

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

## Finish and efficiency

- After all tasks, `finalize` the report once: only successful Reels `☣️` → `✅`; preserve Views, `checkedAt`, Status, velocity, baselines, history and `statsScope`; publish once. Print the final summary (successes, failed/skipped with reasons, final Linked counts, publish run ID/status) and the elapsed-time line last.
- Stop (`stop_profile`) every Via with no remaining Reels.
- Use the MateLogin profile's CDP session for page actions (no full snapshots/screenshots unless recovering/debugging); poll DOM conditions instead of fixed sleeps; insert `FULL TITLE` directly into the focused composer (e.g. CDP `Input.insertText`), avoiding OS clipboard/`SendKeys` which can paste into the OpenCode window. Batch independent preparation and reuse the bundled script.
