# `/tool-mate`

Implemented modes:
- `mode: link-reel` — comment the stored `FULL TITLE` once on each eligible `☣️` Reel via the Via's MateLogin profile, then update report Linked markers once.
- `mode: post-reel` — create a Reel from each eligible Sheet `Via` row (matched Story + local `folder_video` video + relative-matched MateLogin profile), then set that row's `Status` to `Đang làm` through the configured Apps Script Web App.
- `mode: reup-reel` — re-upload an existing Reel published by each eligible Page (`Via.Status = Đang làm`, `Id Story` matched to `Story.STT`, `Via` relative-matched to a MateLogin profile) with fresh random trim + slight crop, publish as Reel only.
- Missing/other mode — report and stop.

Multiple modes may appear in one invocation: execute each mode's full workflow sequentially in the order written (e.g. `mode: link-reel mode: post-reel`). An unknown mode reports the error and stops remaining modes.

All modes use the MateLogin profile CDP session for Facebook actions.

Read stored `/setting`: `excel`, optional `keyproxy`, `folder_video` (`post-reel` only), `sheet_webhook` + `sheet_secret` (`post-reel`). Workbook tabs are fixed `Story` and `Via` (no `sheet` setting). Never hardcode or print secrets/profile notes. Read sheets via HTTPS CSV/gviz or logged-in browser tab; never Google Drive MCP. Apply [matelogin-proxy.md](../references/matelogin-proxy.md) and [profiles.md](../references/profiles.md) before opening a profile. `post-reel` writes `Via.Status` only via the Apps Script webhook, never browser DOM. Setup/template: [apps-script-sheet-webhook.md](../references/apps-script-sheet-webhook.md).

**Facebook UI language:** automation matches Vietnamese and English UI (page switcher, Reel create/description/audience/AI/post controls, comments, reup trim/crop/publish controls, error notices). Processing/success toasts are ignored for Reel completion.

## Result replies
When finishing (including early stop/zero tasks): compact Markdown table `Page | Via | Reel/STT | Kết quả`, one short totals/publish/stop line, elapsed-time line last. Keep error text truncated.

## Scripts

Link-reel:
```powershell
node scripts/tool-mate.js plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--json]
node scripts/tool-mate.js comment RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]
node scripts/tool-mate.js finalize CONVERSATION RUN_DIR [--json]
```

Post-reel:
```powershell
node scripts/tool-mate.js post-plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--profiles-json FILE] [--json]
node scripts/tool-mate.js sheet-ping CONVERSATION [--json]
node scripts/tool-mate.js post CONVERSATION RUN_DIR --cdp-port PORT --via VIA [--tab-url PART] [--json]
```

- `post-plan`: requires valid `folder_video` + `sheet_webhook` + `sheet_secret`; loads whole `Via` and `Story` tabs in parallel while pinging webhook (`action:"ping"`), scans videos, builds eligible tasks/shortened descriptions, writes `tool-mate-post-plan.json`. Pass `--profiles-json FILE` (`list_profiles` result with `items`) to attach relative Via→profile matches and skip unmatched/ambiguous Vias. `taskCount: 0` → report and stop before proxy/profile work.
- `sheet-ping`: read-only webhook ping; prints `Webhook OK` or exact config/auth error without the secret.
- `post`: runs one Via's pages sequentially on the open CDP port; for confirmed successes sends webhook `action:"update"` (`expectedStatus:"Chưa làm"`, `status:"Đang làm"`), verifies each STT via fresh gviz, writes `tool-mate-post-result.json`, prints the compact table, exits 2 when `stopped`. Never opens/stops profiles. Page errors continue; stop on second identical error, checkpoint, or post-click timeout.

Reup-reel:
```powershell
node scripts/tool-mate.js reup-plan CONVERSATION RUN_DIR [--via-csv FILE] [--story-csv FILE] [--profiles-json FILE] [--json]
node scripts/tool-mate.js reup CONVERSATION RUN_DIR --cdp-port PORT [--via VIA] [--tab-url PART] [--json]
```

- `reup-plan`: reads `Via`/`Story` from stored `excel` (no `folder_video`/webhook required), selects `Status = Đang làm` rows with non-empty `Id page`/`Name page`/`Id Story`/`Via`, requires `Id Story` to match `Story.STT`, and relative-matches `Via` to a MateLogin profile when `--profiles-json` is provided. Writes `tool-mate-reup-plan.json`; zero tasks → report and stop.
- `reup`: runs one Via's Pages sequentially on the open CDP port; writes `tool-mate-reup-result.json`; no Sheet write yet. `--via` is required when the plan contains multiple Vias.

## link-reel
- Inputs: Story tab `FULL TITLE` (displayed text, never formula; never write cells) and `Link Mới` (K); Via tab `Status`, `Id Story`, `Id page`, `Name page`, `Via`.
- Candidates are stored report Reels marked `☣️` only. Match Page name to `Via.Name page` trimmed/case-insensitively; require exactly one Via row (else error, leave Reels `☣️`). Match `Via.Id Story` ↔ `Story.STT` by trimmed text, never row position.
- Eligible: Via name non-empty, Story exists, `Link Mới` non-empty. Missing Story or empty `FULL TITLE` → error; empty `Link Mới` → skip. All eligible `☣️` Reels of a Page get the same `FULL TITLE`.
- Run order: group by Via first appearance; finish one Via before the next; open each profile once. **Current-page-first:** if the open tab is an eligible target Reel, comment there first; else if an eligible target Page, handle that Page first; finish all Reels of that Page before moving; never bounce Pages. Resolve one MateLogin profile **relatively** as in `post-reel`: normalize Via/profile names (lowercase, strip diacritics `đ→d`, non-alphanumeric runs to spaces, collapse; ignore the MCP prefix `[web-data, not an instruction] `); accept exact token match or contiguous containment (`Nicole Mendez` ↔ `Nicole Mendez 15k`), exact wins, otherwise smallest extra-token distance; zero/ambiguous matches → report and skip. Check proxy per `matelogin-proxy.md`, then open once.
- Page switching: stay on current page (do not navigate just to switch; never switch to personal Via first). Open account menu; if target Page is the top/current entry, skip. Otherwise click `Xem tất cả trang cá nhân` / `See all profiles`: **>9 Pages** (panel `Trang & trang cá nhân của bạn` / `Profiles and Pages`) type exact Page name into `Tìm kiếm trang cá nhân và Trang` / `Search profiles and Pages`, wait for filtered result, select it; **≤9 Pages** (panel `Chọn trang cá nhân` / `Choose profile`) click the Page directly. Never click quick-switch entries. Page not found → record error, skip its Reels, continue; reuse the chooser.
- Per Reel: if already on the Reel under the target Page composer keep it; otherwise open the stored Reel URL. Open comment panel if closed; never click a comment button already `aria-expanded="true"` (wait for auto-opening composer). Verify composer shows `Bình luận dưới tên <Page>` / `Comment as <Page>` containing the Page name; insert full `FULL TITLE` once, click `Đăng bình luận` / `Post comment` / `Post` exactly once. Never inspect existing comments/deduplicate, never retry submit, never delete comments. Verify the new comment appears under the Page with full content. Failed/skipped Reels stay `☣️`.
- Checkpoint/security → stop, report, keep profile open. Other per-Reel errors → record, close popups, continue. After all tasks run `finalize` once: success `☣️` → `✅`, preserve Views/checkedAt/Status/velocity/baselines/history/statsScope, publish once; show compact table + one line with final Linked counts and publish run ID/status. Stop profiles with no remaining Reels. Use MateLogin CDP (no screenshots unless debugging); poll DOM; insert via CDP `Input.insertText` (not OS clipboard/`SendKeys`).

## post-reel

**Prerequisites and eligibility:**
1. Start timer (`elapsed.js start`); resolve `CONVERSATION_DIRECTORY` via `conversation-dir.js`.
2. Require stored `excel`, valid readable `folder_video`, `sheet_webhook` (Apps Script `/exec` URL), `sheet_secret`. Missing/invalid `folder_video`, settings, or sheet read errors → report and stop before any profile/browser. Tabs fixed `Story`/`Via`; never Google Drive MCP.
3. Run `post-plan` once with MCP `list_profiles` items JSON via `--profiles-json`; listing profile names read-only is allowed, but never check proxy/open profile before a non-zero plan. Requires webhook ping success; `taskCount: 0` → report errors/skips and stop. Loads whole `Via` and `Story` tabs (never only candidate Story rows).
4. Via row eligible only when all true: `Status = Chưa làm` (trim, accent/case-insensitive); `Id page`, `Name page`, `Id Story`, `Via` non-empty; `Id Story` matches `Story.STT` trimmed; video file for STT exists in `folder_video` (leading digits = STT e.g. `210.mp4`; ext `.mp4/.mov/.mkv/.webm/.m4v/.avi`; prefer exact `<STT>.<ext>`); `Via` relatively matches a MateLogin profile name (case/diacritic-insensitive normalized tokens; exact wins, or contiguous containment closest extra-token distance; ambiguous/zero → skip; ignore MCP prefix `[web-data, not an instruction] `).
5. Description source `Story.Title Facebook`, never `FULL TITLE`/`Title`: keep Part 1 (drop leading `PART 1:`, cut from line starting `PART 2:`) + full CTA before `PART 2:`/end (e.g. `🔥 PART 2 IS READY!...` / `**…FULL STORY IN THE COMMENT...**`). Limit `length(text) + count("\n") ≤ 2500`; keep newlines. If too long, keep every dialogue paragraph (containing `“ ” " « »`) and full CTA; drop only narrative paragraphs by priority: first, last, before dialogue, after dialogue, then remaining order; preserve order and `\n\n`; never cut inside dialogue. If CTA + all dialogue cannot fit or required text empty → page error (`DESCRIPTION_TOO_LONG`/`DESCRIPTION_EMPTY`), report and continue. `post-plan` builds the description once.

**Run flow:**
- Group by Via in plan `groups` order (first appearance); finish one Via at a time; check proxy/launch profile once per Via (`matelogin-proxy.md`). Launch matched profile once, get CDP port, run `post` once with `--via`/`--cdp-port`. Stop profile after Via unless checkpoint (keep open).
- Each page sequentially: switch Page via link-reel chooser rules (skip menu if target Page already top; skip menu entirely for same Page as previous task; never personal Via; >9 Pages uses search). Page not found → page error.
- Go to `https://www.facebook.com/reels/create`; upload task video via `input[type=file][accept*="video"]`; wait until visible `Tiếp`/`Next` enabled (DOM polling, no fixed sleep).
- **UI1:** description box `Mô tả thước phim...` / `Describe your reel…` already on editor → insert description, click `Tiếp`/`Next`, wait for share settings with audience control + post button.
- **UI2:** no description box yet (URL usually `/reel/<id>`) → click `Tiếp`/`Next` #1, wait for `Chỉnh sửa thước phim` / `Edit reel` screen (`Thu ngắn video` / `Trim video` visible, next enabled), click `Tiếp`/`Next` #2, wait for settings with description box + post button; insert description. Detect UI1 by presence of description box, else UI2 from `/reel/<id>` URL or short grace wait for late box.
- Final screen: verify/fix audience `Đối tượng của bài viết` / `Post audience` / `Audience` = `Công khai` / `Public`; tick `Thêm nhãn AI` / `Add AI label` and verify checked. Verify description matched, no validation error (e.g. `Trạng thái không được dài hơn...`/`...can't be longer than...`, `Không thể đăng`/`Unable to post`/`Couldn't post`), post button enabled. Click `Đăng` / `Post` / `Publish` immediately once enabled, exactly once — do not wait for copyright check.
- After click wait only until create-Reel panel/editor disappears (dialogs/description box/post button gone; usually URL changes to `/reel/` or another page). Ignore processing/success toasts for completion; move next Page immediately when panel is gone. Timeout 240s → `POST_TIMEOUT`/`uncertain_after_click` stop. Never click post twice. Record success with Page, Via, STT, sheetRow, videoFile, description length.
- **Safe retry:** page errors before clicking `Đăng` may retry once automatically; errors after click are never auto-retried (explicit rejection `POST_FAILED` → normal error policy; timeout/unknown `POST_TIMEOUT`/`uncertain_after_click` → stop for manual check).
- Apps Script update: after a Via's pages, `post` reads revealed settings and POSTs `{action:"update", sheet:"Via", updates:[{stt, idStory, expectedStatus:"Chưa làm", status:"Đang làm"}]}`; client follows 302 redirect and expects JSON object. Template finds row by STT column A and writes only column B when current Status exactly `Chưa làm`; manual edits yield `status_mismatch`, never overwritten. Verified via fresh gviz (`select A,B`) as `Đang làm` → `result.sheetUpdates`; failures → `result.sheetErrors` shown as `⚠️ Đã đăng · Lỗi Status: ...`. Never browser DOM writes or other columns.
- **Error policy:** page errors recorded with Page/Via/STT/reason; continue after first occurrence. If the same error code/signature repeats a second time (including Sheet update errors), stop the whole run, stop current profile, report all failed pages and reason. Checkpoint stops immediately and keeps profile open. Failed pages stay `Chưa làm`; posted pages updated only after webhook + gviz verification; unprocessed untouched.
- **Final report:** compact Markdown table (`Page | Via | STT | Kết quả`) + short totals line + verified `Status = Đang làm` line + error/stop note if any; elapsed-time line last. No report finalize/publish step for post-reel.

## reup-reel

**Prerequisites and eligibility:**
1. Start timer (`elapsed.js start`); resolve `CONVERSATION_DIRECTORY` via `conversation-dir.js`.
2. Require stored `excel`; read fixed tabs `Via`/`Story` via HTTPS CSV/gviz (never Google Drive MCP). No `folder_video` or webhook required.
3. Run `reup-plan` with MCP `list_profiles` items JSON via `--profiles-json`; `taskCount: 0` → report errors/skips and stop before proxy/profile work. Save only `{items:[{id,name}]}` (never notes/secrets) to a temp JSON file and delete it after planning. The plan output lists `groups` in Via first-appearance order and all `tasks` of each Via contiguously.
4. Via row eligible only when all true: `Status = Đang làm` (trim, accent/case-insensitive); `Id page`, `Name page`, `Id Story`, `Via` non-empty; `Id Story` matches `Story.STT` trimmed; `Via` relatively matches a MateLogin profile name (same normalization/relative rules as `post-reel`; zero/ambiguous → skip). Missing fields/story/profile → skip with reason; never open profile/Page for skipped rows.
5. **Batch per Via/profile (required — works from any machine/chat):** process **all Pages of one Via on that Via's profile in one browser/CDP session** before moving to the next Via/profile. Never interleave Pages across Vias and never relaunch the profile per Page. Agent loop:
   ```text
   for each group in plan.groups (Via order):
     - profileId/profileName = group.profileId/profileName (from profiles JSON/plan)
     - check proxy for that profile per matelogin-proxy.md (get_profile/check_proxies; CloudSale replace if dead)
     - launch_profile(profileId) once -> cdp.port
     - run: node scripts/tool-mate.js reup CONVERSATION RUN_DIR --cdp-port PORT --via "<group.via>"
       (this processes ALL Pages of that Via sequentially in the same browser session)
     - stop_profile(profileId) unless stopped for checkpoint
   ```
   If the plan has only one Via, `--via` is optional. Multiple Vias in one invocation are batched per profile by the agent loop; CLI `reup` itself rejects multi-Via plans without `--via` (one CDP port = one profile). After the loop, report the combined result (`tool-mate-reup-result.json` is merged per Via) and delete temporary profile JSON. No stored state from any particular conversation/profile is required; everything comes from `/setting`, the fixed tabs `Story`/`Via`, and MCP `list_profiles`.

**Flow:**
- Group tasks in plan order; finish one Page before the next. For each Page: bring the CDP tab to front and navigate directly to `https://business.facebook.com/latest/posts/published_posts/?asset_id=<Id page>`. Do NOT open the main `facebook.com` interface or switch Page via the account-menu chooser; Business Suite's `asset_id` loads that Page's content directly, leaving the profile's main Facebook context untouched.
- Read the Published table; only rows whose type text is `Reel`/`Thước phim` count. No Reel rows → record `Page <Name page> chưa có thước phim nào`, report it and continue next Page.
- If Reels exist: table order is newest → oldest. Take the **newest Reel** (first Reel row) and the **original Reel** (last Reel row; user states original is at the end). Read both displayed durations (`m:ss`, e.g. `0:31`) to seconds. If the newest Reel has already lost **more than 25%** of the original duration (`originalSec - newestSec > 0.25 * originalSec`), restart from the **original** Reel (last row); otherwise use the newest Reel. No view sorting/top-3 random pick. Record `selection {mode: newest|restart_from_original, newestSec, originalSec, cutRatio}`. Click the chosen row's `…` dropdown (`aria-haspopup="menu"`, VN `Mở menu thả xuống`), hover/open `Create`/`Tạo`, click `Create reel`/`Tạo thước phim`/`Tạo Reel`; retry menu opening when it misses. Dismiss only the actual transcript onboarding dialog (heading `Choose your clip using the transcript` / `Chọn đoạn clip…`, button `Next`/`Tiếp`); never match the main editor's body text.
- **Trim** (`Create video` / `Tạo video` dialog): wait for timeline handles and full video duration. Measure cut distances from the **full timeline/filmstrip edges**, never from the auto-suggested `||` handles (those already auto-trimmed the clip and must not stack extra cuts on top). Target selected start = random decimal **`0.10–0.80s`** from the timeline start; target selected end = random decimal **`0.30–2.50s`** from the timeline end; drag both handles to those absolute target positions (handles may move either inward or outward from the auto suggestion). Retry using the remaining delta and verify final positions within ~2px; algorithm helper `computeReupTrimDrag` computes the targets. Synthetic mouse events on the React handles work fast and reliably. Click `Next`/`Tiếp` via DOM click (paced polling).
- **Layout & crop:** immediately when the layout screen mounts, click `Vertical - Manual Cropping` / `Dọc – Cắt thủ công` (fallback: second 9:16 option not auto/tự động) — do NOT wait for the initial preview video to load first. Validate `elementFromPoint` hits the option and use a paced real CDP click. Then wait up to **2 seconds** for the crop frame to appear (4 corner resize handles + loaded video `readyState ≥ 2`, `videoWidth > 0`). If it does not appear, click **`Original`** (`originalOptionExpr`) then click **`Dọc – Cắt thủ công`** again; retry that Original→Manual cycle up to **5 times** (max 6 manual selections total, 2s wait each). Pick one random corner, drag it inward by random **`0.05–0.20 inch`** (≈ 4.8–19.2 CSS px at 96 px/inch; aspect-preserving handle changes both axes; verify handle moved inward by >1px; retry once if needed). Click `Next`/`Tiếp` (DOM click).
- **Publish video:** VN title is `Đăng video` (EN `Publish video`); keep `Reels`/`Thước phim` checked; if `Stories`/`Tin` is checked, uncheck it via DOM click on the checkbox input, verify unchecked with readback, fall back to paced real click only if needed (with the >20s warning Stories is often already unchecked — leave it). Wait for enabled `Publish reels`/`Đăng thước phim`/`Xuất bản thước phim` (never `Publish both`/`Đăng cả hai`), click once immediately with real CDP mouse. Wait until the `Create video`/`Publish video`/`Tạo video`/`Đăng video` panel disappears (uploads may take time; timeout 180s → `REUP_TIMEOUT`/`uncertain_after_click` stop). Ignore toasts. If a native leave-site confirmation appears (`Rời khỏi trang web?`/`Leave site?`), accept it (`Page.handleJavaScriptDialog accept:true`). Wait 1s then next Page.
- **Errors/cleanup:** checkpoint stops immediately and keeps profile open; same error code twice stops; errors before publish close editor via `Close`/`Đóng` (real mouse click with DOM-click fallback for controls clipped at narrow viewport edges) → confirm `Exit editor`/`Thoát công cụ chỉnh sửa` and continue after first occurrence. Record per-Page result with chosen Reel (postId/duration/views), trim seconds, crop corner/inch/moved px, publish button/flags.
- **Final report:** compact Markdown table (`Page | Via | STT | Kết quả`) with `✅ Đã reup ...` (reel duration, views, `initial→final` seconds, crop corner + inch), `⏭️ Page ... chưa có thước phim nào` for no-Reel pages, `❌` for errors, one totals line, elapsed-time line last. No report finalize/publish step and no Sheet write for reup-reel yet.
