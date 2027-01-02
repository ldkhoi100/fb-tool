# fb-tool

OpenCode skill for measuring Facebook Fanpage Reels and publishing OnePublish stories.

Version 1.159.

## Install

Place the skill at `.opencode/skills/fb-tool`:

```powershell
git clone https://github.com/ldkhoi100/fb-tool.git .opencode/skills/fb-tool
git -C .opencode/skills/fb-tool pull   # update
```

Requires Node.js 18+ (no npm install; standard library only), OpenCode, and MateLogin for `/tool-mate`.

## First load

Apply the skill (`@fb-tool`). It runs `node scripts/bootstrap.js` automatically: checks Node, installs/refreshes the 7 slash commands (global, project fallback), probes `https://fbtool.site/`, and configures optional `matelogin-mcp` in `~/.config/opencode/opencode.json` if MateLogin is installed (`MATELOGIN_PATH` overrides detection). Re-running is idempotent.

Then supply profile data once per conversation: `/set-username` and `/setting` (`apiweb`, `excel`, `keyproxy`, `folder_video`, `sheet_webhook`, `sheet_secret`). Settings are stored on fbtool.site; each chat keeps its own `profile-binding.json`. Bare `/setting` opens a local masked form for secret fields, saves directly to fbtool.site, live-verifies every changed field (Story token, Sheet tabs/columns, CloudSale key, video folder, Apps Script webhook/secret) with per-field OK/fix reasons on the form and in chat, auto-closes, and posts the result automatically in chat; `sheet_secret: auto` includes the one-time secret + Apps Script instructions and file. `folder_video` is a local path and must match the current machine.

Browser/CDP/DOM drift: each slash workflow reads machine-local notes from `scripts/local-overrides.js notes <workflow>`. If the browser UI/DOM/CDP changes and breaks a workflow, the skill adapts only through the machine-local non-git override store (notes, literal runtime patches, or `files/` replacements) per [references/local-adaptation.md](references/local-adaptation.md); slash usage and structure stay unchanged and tracked files are never edited for a local fix.

## Commands

| Command | Purpose |
|---|---|
| `/set-username: USERNAME` | Register or rename the active profile. |
| `/setting` or `/setting: apiweb: ..., excel: ..., keyproxy: ..., folder_video: ..., sheet_webhook: ..., sheet_secret: ...` | Store settings (fixed tabs `Story`/`Via`; bare `/setting` opens masked local form; `sheet_secret: auto` generates one secret + `apps-script-webhook.gs` + chat instructions). |
| `/stats-fanpage` | Measure Followers and Views for supplied Page links or stored scope (“Views theo lần thống kê” always plots measurement total Views and keeps history across Page-list changes/errors (skipped Pages carry their last saved Views forward); works without forcing a Facebook login for public Pages; dismisses a login prompt once and tries one mobile public fallback when public content is covered; reuses retained Facebook tabs and auto-opens background tabs to fill the Page-tier worker pool: <10 Pages → 1 worker, ≥10 Pages → 2 workers; hard maximum **2** for `/stats-fanpage` (never 3; `/auto-update-link` keeps max 3); on a Facebook access-block/unusual-activity warning waits 2 minutes (`statsAccessBlockWaitMs`), then resumes the same run with max 1 worker); optional modes `active-status` (Pages with `Via.Status = Đang làm` from `excel`, ignoring supplied links) and `auto-link` (publish stories for ☣️ Reels after measurement). Multiple modes may be combined and run in order. Code Mode uses the packaged runner/reader (`references/stats-code-mode-runner.md`). |
| `/auto-update-link` | Update Linked markers for stored ☣️ Reels using the packaged Code Mode link runner/reader (`references/link-code-mode-runner.md`); URL rules reject file names/abbreviations and unwrap Facebook link wrappers locally. |
| `/tool-mate: mode: link-reel` | Comment stored `FULL TITLE` on eligible ☣️ Reels via MateLogin (wait 3s after each verified comment before continuing, `linkPostCommentWaitMs`); update Linked once. |
| `/tool-mate: mode: post-reel` | Create Reels from eligible Sheet `Via`/`Story` + `folder_video` via MateLogin; descriptions auto-fitted below 2450 characters with Facebook-like newline counting (`length + 2×newlines`; Part 1 only, CTA kept, sentence-boundary trimming when dialogue/CTA is too long) and automatically shortened + refilled (up to 3 tries) if Facebook returns a length validation error; clicks Post only when the button is visibly enabled/clickable and no upload progress remains; human-like anti-spam pacing (random 0.9–2.4s pauses before key actions, 7–10s final review before clicking Post, 10–15s cooldown between successful pages within a Via); set Status `Đang làm` via Apps Script webhook + gviz verification. |
| `/tool-mate: mode: reup-reel` | Reupload an existing Page Reel for each eligible `Via.Status = Đang làm` row (matched Story + relative-matched profile): Business Suite Published posts → newest Reel, hoặc quay lại Reel gốc cuối danh sách nếu Reel mới nhất đã mất >25% thời lượng gốc → cắt đầu 0,10–0,60s / đuôi 0,30–1,70s tính từ toàn timeline → crop 0–0,05 inch (30% không crop) (bấm Dọc - Cắt thủ công ngay, nếu sau 2s chưa có khung crop thì thử Original → Dọc - Cắt thủ công tối đa 5 lần) → human-like anti-spam pacing (nghỉ ngẫu nhiên 0,9–2,4s trước khi mở menu tạo Reel và bấm Tiếp; duyệt cuối 1,5–4s sau khi nút đăng sáng rồi kiểm tra lại nút còn sáng/bấm được mới bấm đúng một lần; nghỉ 10–15s sau mỗi Page thành công trước Page kế tiếp trong cùng Via) → publish Reels only. Tasks grouped by Via; finish all Pages on one Via's profile, then next profile. Multiple `/tool-mate` modes may be combined and run in order. |
| `/link-profile` | Link another chat to an existing profile. |
| `/help` | Print the Vietnamese quick-reference table. |

`/stats-fanpage` (all modes) and `/auto-update-link` (normal Facebook link scan) always run Facebook work in the OpenCode browser — never MateLogin/CDP; the exception is an explicit user request to convert stored `☣️` markers directly to `✅` (all or named Pages/Reels), which skips the browser and uses `scripts/auto-link-direct.js` to update only those markers, finalize with `/auto-update-link`, and publish. `/tool-mate` uses the MateLogin profile CDP session; `post-reel` writes Sheet `Status` only via the Apps Script webhook. UI automation supports both Vietnamese and English Facebook UI; `post-reel` clicks `Đăng`/`Post`/`Publish` exactly once only when the button is visibly enabled/clickable and no upload progress remains, advances when the create-Reel panel disappears, and runs with human-like anti-spam pacing (random 0.9–2.4s pauses before key UI actions, 7–10s final review after the Post button lights up, 10–15s cooldown between successful pages within a Via; configurable in `config/rules.json`); `reup-reel` picks the newest Reel (or restarts from the original last-row Reel when >25% of original duration is cut), trims 0.10–0.60s head / 0.30–1.70s tail from full timeline edges, clicks `Dọc – Cắt thủ công` immediately with Original→Manual retry up to 5 times if crop video doesn't show within 2s (plus one recovery that reopens `Create reel` for the same Reel, redoes the trim to the same targets and selects Manual Cropping again if the Create video dialog vanishes completely after the layout click), crops 0–0.05 inch maximum with 30% no-crop (0 inch), unchecks Stories, publishes Reels only, and accepts the native leave-site dialog. `reup-reel` also applies human-like pacing: random 0.9–2.4s pauses before opening the Reel menu and Next clicks; a 1.5–4s final review after the publish button lights up before re-checking it is still enabled/clickable; and a 10–15s cooldown between successful Pages within a Via (configurable in `config/rules.json`; no Via warm-up). `/tool-mate` Page switching falls back to the chooser search box (`Tìm kiếm trang cá nhân và Trang` / `Search profiles and Pages`) whenever the target Page is not visible in the chooser list, retrying the search up to 2 times before treating the Page as not found. Common Page-switch settle rule: after every successful Page switch/open in `/tool-mate` (`link-reel`/`post-reel` chooser, `reup-reel` direct Page open) and `/stats-fanpage` (including `auto-link`), wait `pageSwitchSettleMs` (default 1.5 seconds) before reading or acting. Common safe CDP input rule in `/tool-mate`: important clicks use trusted `Input.dispatchMouseEvent` with safe-point detection (scroll into view, intersect viewport, scan `document.elementFromPoint`), trim/crop drags use real CDP mouse drags, text uses real click + `Ctrl+A` + single `Input.insertText`; if the viewport is below 1920×1080 (small monitor, Windows scaling, zoom), `ensureMinimumViewport` normalizes it via `Emulation.setDeviceMetricsOverride` before acting. DOM `.click()`/synthetic in-page `MouseEvent` are not used for important steps (only the reup publish overlay fallback). Common Via-isolation rule for all `/tool-mate` modes (`link-reel`, `post-reel`, `reup-reel`): a Facebook/Via-level error (checkpoint, repeated error, uncertain click, proxy/profile failure) skips only that Via (checkpoint keeps that profile open) and the run continues with the next Via — one Via never aborts the whole run; merged results record per-Via stops in `viaStops`. Only genuine Facebook-side failures (`CHECKPOINT`/security verification, `POST_FAILED`, `REUP_PUBLISH_FAILED`) set every row of that Via in sheet `Via` to `Tạm ngưng` via the Apps Script webhook + gviz verification (`viaSuspends`; use `mark-via-stopped` only for other agent-detected Facebook-side failures); if the webhook is missing or fails, report a warning and still continue. Non-Facebook/UI-automation/skill errors and proxy/profile launch failures (crop frame missing, publish button obscured, editor not open, upload/file rejection, caption mismatch, validation errors, repeated UI errors, timeouts) must NOT change any Status — only report them in the final result and continue with the next Via. Apps Script setup: [references/apps-script-sheet-webhook.md](references/apps-script-sheet-webhook.md).

## Auto-link CLI

```powershell
node scripts/auto-link-publish.js match CONVERSATION "<page name>" [--via-csv FILE]
node scripts/auto-link-publish.js publish CONVERSATION 204,205 [--dry-run]
```

`match` resolves the Page name via `Via.Name page` → numeric `Id Story` → Story `STT`; it does not search `Title Facebook` or Reel captions. `CONVERSATION` is resolved by `node scripts/conversation-dir.js` (per-chat binding). See [references/auto-link-publishing.md](references/auto-link-publishing.md).

## Tests

```powershell
node --test tests/quick.test.js tests/grid-scan.test.js tests/grid-browser-adapter.test.js tests/stats-report-pipeline.test.js tests/auto-link.test.js tests/tool-mate.test.js tests/script-api.test.js
```
