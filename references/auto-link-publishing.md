# Auto-link publishing

Use for `/stats-fanpage: mode: auto-link`. Run the normal measurement first, then publish stories for Reels marked `☣️`. Reels without `☣️` are ignored; when no Reel carries `☣️`, finish with the normal stats report.

Settings come from the active profile's `/setting` values on Hostinger: `api` (story token), `excel` (Google Sheets link) and `sheet` (**Excel tab name**, for example `StoryNew`). Never hardcode them and never keep them only in chat memory.

## Bundled script

```powershell
node scripts/auto-link-publish.js match CONVERSATION "<reel caption>"
node scripts/auto-link-publish.js publish CONVERSATION <STT[,STT...]> [--json FILE] [--concurrency 3] [--sheet-csv FILE] [--dry-run] [--validate-first]
```

- `match` loads columns `A,B,C,E,K`, applies the matching rules below and prints `matched`, `best` (`stt`, `row`, `score`, `field`, `linkMoi`) and up to five `candidates`. Use it instead of re-implementing the comparison.
- `publish` loads the stored settings, reads each row (`A,C,D,G,K`), exports the document tab, validates the CHAPTER paragraphs, builds the content, generates the image, publishes the story and prints `partUrl` per STT. It requests up to three images concurrently.
- The script returns `doc_chapter_fix_required` with the glued headings. Repair that tab as described below, then run `publish` again for the same STT.
- The script never writes the spreadsheet, never repairs documents and never opens or closes browser tabs; those steps stay with the agent.
- Pass `--sheet-csv FILE` when the spreadsheet is not link-shared: save the CSV exported from the logged-in browser tab first.
- `--dry-run` validates the document and prints the part titles, paragraph count and content size without generating an image or publishing. Use it to confirm a repaired tab before the real run.
- The script starts an asynchronous image job as soon as the row is read and keeps working on the document while the provider renders. The job id is stored in `auto-link-image-cache.json` in the conversation directory, keyed by STT and a hash of the `Prompt image` value.
- When the document needs a repair, the job keeps rendering on the server while you repair the tab. The next `publish` run finds the finished job and publishes without waiting for an image, so the repair time overlaps the render instead of adding to it.
- `imageJob` appears in the `doc_chapter_fix_required` result. Keep the cache file between runs.
- Add `--validate-first` to check the document before spending an image. Use it when a document is likely to need repair; otherwise keep the default parallel order for speed.

## Matching a Reel to a sheet row

1. Open the Reel and read its caption. If Facebook shows a translation control (`Ẩn bản dịch` / `See original`), switch to the original caption before reading.
2. Normalize: lowercase, strip diacritics, replace every non `[a-z0-9]` run with one space, trim.
3. In the sheet, strip a leading `PART n` / `PART n:` prefix from `Title Facebook` before comparing.
4. Compare only the **beginning** of the text: count consecutive matching words from the first word. A row that matches later in the sentence is not a match.
5. Required score is `min(15, captionWordCount)`. A caption shorter than 15 words must match completely.
6. Try columns in this order: `Title Facebook`, then `Title`, then `Story mẫu`.
7. When several rows reach the score, take the longest prefix match. Ties keep the lowest sheet row.
8. No row reaches the score: skip this Reel and continue with the next `☣️` Reel.

The sheet layout is fixed: `STT`, `Story mẫu`, `Title`, `Full story`, `Title Facebook`, `Prompt Video 30s`, `Prompt image`, `Noted`, `Video 20s`, `Video 21s`, `Link Mới`, `FULL TITLE`, `Column 13`. Read and write only `Link Mới` (column K). Never write any other column, in particular never `Title Facebook`.

## Skip conditions

- `Link Mới` already holds a link: skip the Reel without publishing and continue with the next `☣️` Reel.
- Reel has no `☣️`: skip without reading the sheet.

## Read the sheet

Query only the columns needed, for example `tq=select A,C,D,E,G,K where A = 204` for one STT, or `select A,C,D,E,G,K` once per run for matching. Never download the full sheet: the unused text columns make it many times larger. Read `Full story` to get both the document id and the `tab=` id.

## Model the document

Take the document id and the `tab=` id from `Full story`. Export only that tab: `/document/d/<docId>/export?format=html&tab=<tabId>`. Never match tabs by title and never merge other tabs.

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
4. Close the document tab, then run the same `publish` command again. The cover image comes from the cache, so the repair costs no second image.
5. Repair only the tab of the STT being processed. If the tab is read-only or the verification still fails, stop with `doc_chapter_fix_failed` and report the exact heading; never publish from a broken document.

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

`POST /api/image.php?profile=<profile>` with the profile write key:

```json
{"prompt": "<Prompt image column>", "aspect_ratio": "16:9", "resolution": "1k"}
```

The Argolink key stays on the server; the response returns `{"status":"image_ready","url":"..."}`. Use that URL directly as `image_url`. Start this request before exporting the document and run both concurrently.

## Publish

`POST https://storyify.thenineagency.com/api/stories` with the token from `api`:

```json
{"title": "<Title column>", "content": "<built content>", "status": "published", "image_url": "<image url>"}
```

Keep the returned story id and parts. Take the part with `number: 2` for the link. When a document yields only one part, use part `1` and report a warning.

## Write the link

1. Find the STT's document tab id in the sheet (`Ctrl+F` on the unique `t.` id) so the correct row is selected.
2. Move to column K of that row and verify the cell address and that it is empty.
3. Enter edit mode and set the whole URL atomically; verify the editor text equals the URL before committing.
4. Commit, then verify with `tq=select A,K where A = <stt>`.

Never type the URL character by character: Sheets drops `:` and `.` under fast synthetic typing.

## Browser tabs

The run creates one spreadsheet tab, one document tab per repaired document and Facebook Reel tabs. After the link is written and verified for a Reel, close the document tab and the Facebook Reel tabs opened for that Reel, and keep the spreadsheet tab open. The user explicitly asked for this cleanup; it is allowed even below the Facebook worker ceiling. Never close tabs the user opened for something else.

## Timing and retries

- Sheet query for one STT: well under a second; never reload the full sheet to verify a cell.
- Image generation dominates (roughly 20-35 seconds) and accepts up to three concurrent requests.
- Publishing takes about 5 seconds per story.
- Retry a 5xx or timeout once for the image and publish steps. Never retry `422` or any validation error.
- Stop the run at the first failed step of a Reel, report the step, and do not publish that story.

## Final summary

Keep the normal `/stats-fanpage` summary and append, per Reel that received a link: Reel id, Fanpage name, matched STT, story id, part-2 URL and the verification result. List skipped Reels with the reason (`no ☣️`, `no matching row`, `link already present`, or the failing step).
