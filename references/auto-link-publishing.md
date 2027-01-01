# Auto-link publishing

Use for `/stats-fanpage: mode: auto-link`. Run the normal measurement first (if Facebook redirects to `forced_account_switch` / `Chuyển tài khoản`, the stats runner automatically clicks `Tiếp tục`/`Continue`, waits, and reopens the target Page), then publish stories for Reels marked `☣️`. Reels without `☣️` are ignored; when no Reel carries `☣️`, finish with the normal stats report.

Settings come from the active profile's `/setting` values on fbtool.site: `apiweb` (story token) and `excel` (Google Sheets link). The spreadsheet always uses fixed tabs `Story` (stories) and `Via` (status); there is no `sheet` setting. When `sheet_webhook` + `sheet_secret` are also configured, the same Apps Script Web App used by `post-reel` writes the `Link Mới` column through `action: "update_links"`; if they are absent, the agent keeps the browser UI write fallback below. Never hardcode settings and never keep them only in chat memory. See [apps-script-sheet-webhook.md](apps-script-sheet-webhook.md).

## Bundled script

```powershell
node scripts/auto-link-publish.js match CONVERSATION "<page name>" [--via-csv FILE]
node scripts/auto-link-publish.js publish CONVERSATION <STT[,STT...]> [--json FILE] [--concurrency 3] [--sheet-csv FILE] [--doc-dir DIR] [--dry-run] [--validate-first]
```

- `match` loads the fixed `Via` tab columns `A,B,C,E,G` (`STT`, `Status`, `Id Story`, `Name page`, `Via`), resolves the supplied Page name by `Via.Name page` (normalized; see below), and prints `matched`, `pageName`, `stt`/`idStory`, `viaRow`, `viaStt`, `status`, `via` or the failure `reason` (`empty_page_name`, `page_not_found`, `multiple_via_rows`, `missing_id_story`, `invalid_id_story`). It never searches `Story.Title Facebook`, `Title`, `Story mẫu` or a Reel caption. Use it instead of re-implementing the lookup.
- `publish` loads the stored settings, reads each row (`A,C,D,G,K`), exports the document tab, validates the CHAPTER paragraphs, builds the content, generates the image, publishes the story and prints `partUrl` per STT. It requests up to three images concurrently. When `sheet_webhook` + `sheet_secret` are configured, it then sends one batch `action: "update_links"` to the shared Apps Script Web App (`sheet = settings.sheet`, `links = [{stt, link: partUrl}]`), verifies column K via gviz, and adds `sheetWrite` (`mode: "apps-script"`) + `linkWritten` per result; when they are not configured it sets `sheetWrite.mode: "browser-dom"` and leaves the link write to the agent.
- The script returns `doc_chapter_fix_required` with the glued headings. Repair that tab as described below, then run `publish` again for the same STT.
- The script never repairs documents, never opens or closes browser tabs and never uses browser DOM; in Apps Script mode it writes `Link Mới` only through the webhook. The agent handles browser-UI fallback when `sheetWrite.mode === "browser-dom"`.
- Pass `--via-csv FILE` with `match` when the `Via` tab is not link-shared; export the tab from the logged-in browser and save its CSV.
- Pass `--sheet-csv FILE` when the `Story` tab is not link-shared: save the CSV exported from the logged-in browser tab first.
- Pass `--doc-dir DIR` to read `<stt>.html` from that directory instead of downloading the document, for a document that is not link-shared. Export the tab in the browser first and save the HTML with the STT as the file name.
- `--dry-run` validates the document and prints the part titles, paragraph count and content size without generating an image or publishing. Use it to confirm a repaired tab before the real run.
- After the document validates, the script generates the cover image with **exactly one synchronous** `POST /api/image.php` request and waits up to **180 seconds** (`IMAGE_TIMEOUT_MS`). It never auto-retries the image POST (even on 5xx/timeout) because the server/Argolink may already have generated and billed that image; an ambiguous failure is reported and the operator checks Argolink web before deciding whether to rerun. The async `job` polling endpoint is not used because the server's job registry can stay `pending` forever even after Argolink has already produced the image.
- On success the returned image URL is stored in `auto-link-image-cache.json` in the conversation directory (keyed by STT and a hash of the `Prompt image` value) before publishing; if publishing fails, the next `publish` reuses the cached URL while it is still alive (`imageAlive`) and deletes the entry after successful publish.
- Legacy cache entries from the old async version contain a `job` without a `url`. The client checks that job once; if ready it reuses the URL, but if it is still `pending` it stops with `image_failed`/`pendingImageJob` instead of silently generating a second billed image. Check Argolink Generation Tasks and handle that Reel manually; clearing the stale cache entry allows a new paid generation.
- When the document needs a repair, no image is generated yet; repair the document, then run `publish` again so the cover is generated once and used immediately.
- Add `--validate-first` to check the document before spending an image. Use it when a document is likely to need repair; otherwise keep the default flow for speed.

## Preflight before the first run

Run the bundled doctor once per conversation before the first real run:

```powershell
node scripts/doctor.js CONVERSATION [--stt <STT>] [--expect-ip <IP>] [--force] [--deep]
```

It is read-only and costs no credits: it checks Node, the profile binding, the website (version, capabilities, outbound IP), `/setting`, the story token, the fixed `Story` and `Via` tabs/columns, one sample document (parts and glued headings), the saved image key and the cache directory. The sample is the first row whose `Link Mới` is still empty, so it always comes from the configured sheet; `--stt` only overrides it with an STT that exists in that sheet. Warnings are acceptable; a failure means auto-link cannot run yet. It writes `doctor-state.json` and is skipped for six hours unless `--force`. `--deep` additionally generates one real image (~$0.01) to prove the provider and the async job path.

A fresh conversation has no memory of earlier runs, so verify these once and stop with a clear message when one is missing:

1. Active profile and `profile-binding.json` exist in the conversation directory (`scripts/profile-sync.js status CONVERSATION`).
2. `/setting` returns `apiweb` and `excel`. The Excel link must be present; the spreadsheet uses fixed tabs `Story` and `Via` (there is no `sheet` setting).
3. The image key exists: `POST /api/image.php` answering `409 image_key_missing` means the operator must save the Argolink key in the dashboard (**Cấu hình API**).
4. The spreadsheet and the document tabs are readable. The bundled script fetches them over HTTPS, so link-shared files work directly. For private files, export them from the logged-in browser tab and pass `--sheet-csv` / `--doc-dir`.
5. Smoke test once: `match` a known Page name from `Via.Name page`, then `publish <Id Story> --dry-run`. The dry run prints the part titles and never calls the image provider or publishes.

## Resolving a Reel Page to a Story row

For every Reel marked `☣️`, use its verified Page name from the stats report:

1. Do **not** open the Reel to read its caption and do **not** search `Title Facebook`, `Title` or `Story mẫu`.
2. Query the fixed `Via` tab columns `A,B,C,E,G` (`STT`, `Status`, `Id Story`, `Name page`, `Via`), or run `match CONVERSATION "<page name>"`.
3. Normalize `Name page` and the target Page name: lowercase, strip diacritics (`đ→d`), replace non `[a-z0-9]` runs with one space, trim. Match the whole normalized name, not a substring.
4. Require exactly one `Via` row whose normalized `Name page` matches. Read its `Id Story`.
5. If that row has a non-empty numeric `Id Story`, use it unchanged as the `STT` (column A) for the row in the fixed `Story` tab. Pass that STT to `publish`; `publish` then reads the `Story` row (`A,C,D,G,K`) and writes only `Link Mới` (column K).
6. If the Page is missing from `Via`, multiple `Via` rows share the name, or the matching row has no valid `Id Story`, skip that Reel and record the reason (`page_not_found`, `multiple_via_rows`, `missing_id_story`, `invalid_id_story`). Never fall back to caption/`Title Facebook` matching.

Fixed sheet layouts:

- `Via`: `STT`, `Status`, `Id Story`, `Id page`, `Name page`, `Link page`, `Via`, `Note`. Read only.
- `Story`: `STT`, `Story mẫu`, `Title`, `Full story`, `Title Facebook`, `Prompt Video 30s`, `Prompt image`, `Noted`, `Video 20s`, `Video 21s`, `Link Mới`, `FULL TITLE`, `Column 13`. Read only `A,C,D,G,K` for the resolved STT; write only `Link Mới` (K). Never write another column, in particular never `Title Facebook`.

## Skip conditions

- `Link Mới` already holds a link: skip the Reel without publishing and continue with the next `☣️` Reel.
- Reel has no `☣️`: skip without reading the sheet.
- Page has no matching `Via` row, multiple `Via` rows, or no valid `Id Story`: skip and record the lookup reason; never search `Title Facebook` as a fallback.

## Read the sheet

Query only the columns needed: `Via` via `select A,B,C,E,G`, and one `Story` row via `select A,C,D,G,K where A = <Id Story>`. Never download the full `Story` tab. Read `Full story` to get both the document id and the `tab=` id.

## Model the document

Take the document id and the `tab=` id from `Full story`. Export only that tab: `/document/d/<docId>/export?format=html&tab=<tabId>`. Never match tabs by title and never merge other tabs. When the document is not link-shared, export the tab in the browser and pass `--doc-dir` with `<stt>.html` files.

Paragraphs arrive as `<p>` blocks; ignore empty blocks and decode HTML entities.

## CHAPTER paragraphs

A chapter heading is `CHAPTER <n>: <title>`, `PART <n>: <title>`, or a combination such as `CHAPTER 3: PART 3: <title>`. Strip every repeated `CHAPTER`/`PART`/`PHAN` prefix from the title and keep only the chapter number and the title itself; never emit a part heading that repeats the prefix. A document is publishable only when every heading is its own paragraph.

Treat the document as broken when either:

- a block contains `CHAPTER <n>` that does not start at the block's first character, or
- a block starts with a heading and continues with body text after the title.

`publish` returns `doc_chapter_fix_required` together with a ready `repair` object. **Repair it yourself and continue; never ask the user to edit the document.**

1. Open `https://docs.google.com/document/d/<repair.docId>/edit?tab=<repair.tabId>` in the browser.
2. Run every step of `repair.steps` in order:
   - `Ctrl+F`, type the exact `step.find` text, `Enter`, `Esc`. Docs Find searches **every tab** and jumps to the matching one, so a partial query such as `CHAPTER 5` can land in another tab. Confirm the document sidebar highlights the expected tab before continuing, and type the full heading because it is unique across tabs.
   - `collapse: "start"` → `ArrowLeft` collapses the selection to the heading start; `collapse: "end"` → `ArrowRight` collapses it to the heading end.
   - `Enter` splits the paragraph at the caret. Wait about a second between the collapse and `Enter`; pressing `Enter` while the heading is still selected deletes the heading.
3. When the heading is glued after the last sentence of a paragraph and the split would move that sentence's full stop, place the caret just after the punctuation instead: find the last words of that sentence, then `ArrowRight` twice before `Enter`.
4. Export the same tab after each split and verify that every heading is a standalone paragraph and no block carries an inline `CHAPTER`. If a heading disappeared, press `Ctrl+Z` immediately and retry with longer waits.
5. Close the document tab, then run the same `publish` command again. No cover image was spent before the repair, so this publish generates the image once.
6. Repair only the tab of the STT being processed. If the tab is read-only or the verification still fails, stop with `doc_chapter_fix_failed` and report the exact heading; never publish from a broken document.

Google Docs renders text on a canvas, so headings can only be located with the document find bar and repaired with keyboard editing; verification always uses the exported HTML.

## Build the story content

Each chapter becomes one part:

```
<p>PART <n> - <chapter title></p>
<p>paragraph</p>
...
```

Escape `&`, `<` and `>` in every text node. `/api/stories` splits parts on the `PART n - ` headings. Stop with an error when no part is produced.

## Generate the cover image

`publish` calls `/api/image.php` synchronously with the profile write key:

```json
{"prompt": "<Prompt image column>", "aspect_ratio": "16:9", "resolution": "1k"}
```

- The request normally returns HTTP 200 with `{url}` in 20–35 seconds (Argolink Seedream 5.5). The client waits up to **180 seconds** (`IMAGE_TIMEOUT_MS`) and sends **at most one** image-generation POST per publish attempt; it never auto-retries a timeout/5xx image request, because a retry can create a second billed Argolink image for the same Reel.
- The async job mode (`async: true`, `job` + `GET ...&job=<id>`) is intentionally not used: the server's job record can remain `state: "pending"` indefinitely even when Argolink shows the task `Succeeded` in under a minute, so polling it only ends in a false 60s timeout.
- `409 image_key_missing` → the operator must save the Argolink key in the dashboard. `502 image_failed` with `upstreamStatus` 401/403 → the provider IP allowlist no longer matches the server; report it instead of retrying. Other 4xx validation errors are never retried.
- The Argolink key never leaves the server; the client only receives the file URL.

## Publish

`POST https://storyify.thenineagency.com/api/stories` with the token from `apiweb`:

```json
{"title": "<Title column>", "content": "<built content>", "status": "published", "image_url": "<image url>"}
```

Keep the returned story id and parts. Take the part with `number: 2` for the link. When a document yields only one part, use part `1` and report a warning.

## Write the link

### Preferred: shared Apps Script webhook (`sheetWrite.mode === "apps-script"`)

When `sheet_webhook` + `sheet_secret` are configured, `publish` already called the shared Apps Script with `action: "update_links"` and fixed `sheet = "Story"`, passing `stt` + `link = partUrl` for every `status: "published"` result. The Apps Script finds the row by **STT in column A**, writes only column K (`Link Mới`) when the cell is currently empty, and returns `link_present` without overwriting a manual value. The script then verifies each written STT with a fresh gviz query and records `output.sheetWrite = {mode: "apps-script", ok, results, errors}` plus `linkWritten: true/false` and `linkWriteCode/linkWriteError` on each result.

- When `sheetWrite.mode === "apps-script"`, **do not open the spreadsheet tab and do not write `Link Mới` via DOM**. Tell the user briefly in Vietnamese which stories had `Link Mới` updated and which failed; keep the raw `sheetWrite` objects (`linkWritten`, `sheetWrite.errors`, codes) in the output files for diagnostics.
- Close the document tab and Facebook Reel tabs of each Reel as required; no spreadsheet tab is needed for webhook mode.
- A published result with `linkWritten: false` in Apps Script mode is an error to report briefly to the user in plain Vietnamese, not a cue to fall back to DOM.

### Fallback: browser DOM (`sheetWrite.mode === "browser-dom"`)

Use only when `sheet_webhook`/`sheet_secret` are not configured:

1. `Ctrl+F` the STT's document tab id (the unique `t.…` value) and press `Enter`, then `Esc`, so the matching row is selected in column D. Confirm the name box shows `D<row>`.
2. Press `ArrowRight` until the name box shows `K<row>`; read the formula bar and stop when the cell is not empty (already linked).
3. Click the formula bar, set the whole URL in one operation, read it back to confirm it matches exactly, then press `Enter`. The formula bar element alternates between `combobox` and `textbox` in the accessibility tree, so locate it by `in banner "Thanh trình đơn" value=` while excluding the name box (`value="K12"`), the title box, the zoom box, the font-size box and the table-name box.
4. Verify with `tq=select A,K where A = <stt>` and append a cache-buster (`&cb=<ticks>`); Google caches the CSV for a while and a stale answer looks like a failed write.

Never type the URL character by character: Sheets drops `:` and `.` under fast synthetic typing, and dropped characters still commit a wrong link.

## Browser tabs

The browser fallback run creates one spreadsheet tab, one document tab per repaired document and Facebook Reel tabs. After the link is written and verified for a Reel, close the document tab and the Facebook Reel tabs opened for that Reel, and keep the spreadsheet tab open. The webhook mode opens no spreadsheet tab. The user explicitly asked for this cleanup; it is allowed even below the Facebook worker ceiling. Never close tabs the user opened for something else.

## Timing and retries

- Sheet query for one STT: well under a second; never reload the full sheet to verify a cell.
- Image generation dominates (roughly 20-35 seconds) and accepts up to three concurrent requests.
- Publishing takes about 5 seconds per story.
- The image POST is never auto-retried (one POST per publish attempt) to prevent double image charges; only the story publish step retries a 5xx/timeout once. Never retry `409`, `422`, or any other 4xx validation error.
- Stop the run at the first failed step of a Reel, report the step, and do not publish that story.

## Known pitfalls

- Sheets drops `:` and `.` when keys are sent quickly; never type a link, always set the value in one operation.
- The formula-bar element alternates between `combobox` and `textbox`; locate it by its `value`, never by role alone.
- Docs Find searches every tab and can switch tabs; use the full heading, then confirm the sidebar highlights the expected tab.
- `Enter` while a heading is still selected deletes the heading; collapse the selection first and wait about a second.
- `gviz` answers are cached; add a cache-buster when verifying a write.
- `publish` skips an STT whose `Link Mới` is filled; clear that cell first when a test needs a fresh link.
- The server's async `job` status can stay `pending` forever after Argolink already finished; keep using the synchronous `POST /api/image.php` → `{url}` response (with the 180s timeout) instead of waiting on job polling.

## Status to action

| Status | Action |
|---|---|
| `row_not_found` | The STT (`Via.Id Story`) is missing from the fixed `Story` tab; check the `excel` link in `/setting`. |
| `empty_page_name` | The stats Page name is empty; use a verified Page name. |
| `page_not_found` | No `Via` row has that `Name page`. |
| `multiple_via_rows` | More than one `Via` row has that `Name page`; resolve the duplicate before publishing. |
| `missing_id_story` | The matching `Via` row has an empty `Id Story`. |
| `invalid_id_story` | The matching `Via.Id Story` is not a numeric Story STT. |
| `skipped_link_present` | Already linked; continue with the next Reel. |
| `doc_link_invalid` | `Full story` lacks the document id or `tab=` value; fix the row. |
| `no_chapters` | The tab has no `CHAPTER`/`PART` heading; check the tab id. |
| `doc_chapter_fix_required` | Repair with `repair.steps`, verify the export, run `publish` again. |
| `image_failed` | Synchronous image request failed or timed out after 180s; only one image POST was sent and it is not auto-retried to avoid double billing. Check `image_key_missing`, provider IP allowlist, key quota, and Argolink Generation Tasks for whether the image was actually created before rerunning. A successfully generated image URL is cached before publish and reused if publish fails. |
| `publish_failed` | The one retry already ran; tell the user briefly that publishing failed and stop; omit raw HTTP status unless the user asks for technical diagnostics. |
| `LINK_UPDATE_LINK_PRESENT` | `Link Mới` already has a manual value; webhook left it unchanged — report it. |
| `LINK_UPDATE_ROW_NOT_FOUND` | STT missing in fixed `Story` tab. |
| `LINK_UPDATE_VERIFY_FAILED` | Cell K did not match the published URL on gviz verification; report it. |
| `LINK_UPDATE_UNAUTHORIZED` | `sheet_secret` mismatch; update deployment / `/setting`. |

## Final summary

Keep the normal `/stats-fanpage` `chatSummary`; append only user-meaningful results for Reels that received a link: Page name, link (part-2 URL), and a short plain result. For skipped/failed Reels, state a short plain Vietnamese reason (for example “không đủ điều kiện”, “không tìm thấy Page trong bảng Via”, “Link Mới đã có sẵn”, or a plain description of the failing step). Do not print raw Reel/Story IDs, internal Via row numbers, webhook verification codes, HTTP statuses, or internal error slugs.
