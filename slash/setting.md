# `/setting`

Machine-local adaptation: before starting, read `node scripts/local-overrides.js notes setting`; if UI/DOM drift breaks this workflow, adapt only through the machine-local override store per `../references/local-adaptation.md` (never edit git-tracked skill files; slash usage/structure stays unchanged).

Store or update the profile configuration on fbtool.site: story-publishing settings, optional local video folder and the Apps Script Sheet webhook for `mode: post-reel`. Never keep these values only in the conversation.

## Fields (each is a separate field with its own short description)

| Field | Short description shown in the `/setting` form | Notes |
|---|---|---|
| `apiweb` | Token OnePublish để đăng truyện tự động | Secret/password input; required for `auto-link` |
| `excel` | Link Google Sheets chứa dữ liệu truyện (`https://docs.google.com/spreadsheets/d/...`) | Text input; fixed tabs `Story` and `Via` |
| `keyproxy` | Khóa CloudSale để đổi IP khi proxy MateLogin chết (tuỳ chọn) | Secret/password input; optional |
| `folder_video` | Thư mục video trên máy, ví dụ `C:\Users\Admin\Downloads\Video\axcel\not_done` (tuỳ chọn) | Absolute path; required for `post-reel` |
| `sheet_webhook` | URL Apps Script Web App kết thúc bằng `/exec` để ghi `Status` tab `Via` (`post-reel`) và `Link Mới` tab `Story` (`auto-link`) | Text input; separate field |
| `sheet_secret` | Secret trùng với `SECRET` trong Apps Script; nhập tay hoặc chọn `auto` để hệ thống tự tạo | Secret/password input; separate field |

`sheet_webhook` and `sheet_secret` are **two independent fields**: always collect, display and save them as separate fields (never merge them into one input, one question or one combined value). Every field of `/setting` gets its own short description from the table above.

There is **no `sheet` setting**: the spreadsheet always uses the fixed tabs `Story` (stories) and `Via` (status rows); never ask for or write a tab-name field.

## Input

```text
/setting: apiweb: <token>, excel: <Google-Sheets URL>, keyproxy: <CloudSale key>, folder_video: <folder path>, sheet_webhook: <Apps Script /exec URL>, sheet_secret: <SECRET|auto>
```

- Any subset may be sent; omitted fields keep their stored value.
- Split values on the next `apiweb:` / `excel:` / `keyproxy:` / `folder_video:` / `sheet_webhook:` / `sheet_secret:` label, not on commas, so a URL or Windows path may contain commas or spaces.
- **Inline values present:** save exactly the supplied fields through `profile-sync.js settings` (do not open the local form). An explicit empty value (`apiweb:`) clears that stored field.
- **Bare `/setting` (no inline values):** open the masked local form below; never ask `apiweb`, `keyproxy` or `sheet_secret` through the plain question tool or chat. To fill missing fields interactively, use bare `/setting`.

## Masked local form (bare `/setting`)

1. Resolve `CONVERSATION_DIRECTORY` via `conversation-dir.js` and confirm the conversation already has a bound profile (owner or linked key). Secret fields are **never** prefilled or echoed into the page/chat; the form only shows whether each secret is already stored.
2. Start the local form helper **as a background/asynchronous job** (do not block the current turn):

   ```sh
   node scripts/setting-form.js CONVERSATION [--timeout-ms 600000]
   ```

   The helper binds only `127.0.0.1` with a one-time random token, writes `<CONVERSATION>/setting-form-ready.json` containing the local `url`, then waits for Save, Cancel or timeout. It reuses `profile-sync.js` settings validation/saving, so values go directly to fbtool.site and manual secrets never enter chat/model output. Give the background shell/job a timeout longer than `--timeout-ms` (e.g. 660000 ms for the default 600000 ms) so the helper is not stopped early.
3. Bounded-wait until `setting-form-ready.json` or `setting-form-result.json` exists. If only `setting-form-result.json` exists (startup failure), read it, delete it, report the failure in chat and stop. Otherwise read `url` from the ready file and open it with the OpenCode in-app browser tools (`tabs.open({url})`); keep the returned tab ID internally. Do not use the question tool for these fields and never print the URL/token/tab ID or local paths.
4. The HTML form shows all fields (secret fields masked with `type="password"`, optional show/hide toggle, clear checkbox when a value already exists, non-secret current values prefilled). On **Lưu cấu hình**, the helper saves directly to fbtool.site, then **immediately verifies every changed field is actually working** (`scripts/settings-check.js`): `apiweb` → Story API `/me`, `excel` → read both `Story`/`Via` tabs and required columns, `keyproxy` → CloudSale orders API, `folder_video` → directory readable (+ video count), `sheet_webhook`/`sheet_secret` → Apps Script webhook ping. The HTML displays success (green) or failure (red, short Vietnamese reason), and when saved-but-some-fields-not-working displays a warning with per-field OK/⚠️/❌ reasons; it calls `window.close()` after the server-provided delay (failure/warning stays longer). After opening the tab, end the turn immediately with one short Vietnamese sentence; do not poll the helper or run extra checks while waiting for background completion.
5. When the background job finishes (automatic completion notification), its final stdout line is a safe JSON summary: `{ok, outcome, message, field, changedFields, secretAction, scriptFile, hasGeneratedSecret, verification, resultFile}` where `verification` is `{ok, needsFix, results:[{field,status,message}]}`. Use that line directly to reply:
   - `hasGeneratedSecret: false`: do **not** open/read `setting-form-result.json`; delete both ready/result files in the cleanup shell step.
   - `hasGeneratedSecret: true`: read only `generatedSheetSecret` from the result file, then delete both ready/result files in that same cleanup shell step.
   - Close the browser tab with `tabs.close` if it is still open; run the cleanup shell step and tab close in parallel in one turn when tools allow. Do not add extra checks, file reads, re-listing or verbose analysis before replying. Never print manual secrets, raw HTTP/API codes, internal error slugs or raw tool output.
6. Post the result **immediately and automatically in this chat** (no extra user prompt, keep it short):
   - `outcome: "saved"`: `Đã lưu cấu hình lên fbtool.site` plus the saved field names from `changedFields` (plain names). **Always include the verification outcome for every changed field** from `verification.results` (✅/⚠️/❌ + short message). If `verification.needsFix` or `verification.ok` is false, explicitly warn: “Đã lưu nhưng các trường sau chưa hoạt động — vui lòng sửa bằng `/setting`” and show each failed/warn field with its reason; do not claim everything is working. Then handle `secretAction`:
     - `"auto"`: show `generatedSheetSecret` (from the result file) **once** in a short code block with: “Copy chuỗi này vào `const SECRET = '...'` trong Apps Script rồi cập nhật deployment.” Also attach `scriptFile` (`apps-script-webhook.gs`, already filled with `SECRET`) as a clickable file and include short Apps Script steps: mở Google Sheet → Tiện ích mở rộng → Apps Script → dán/ghi đè file → cập nhật deployment. This generated secret is the only exception allowed to appear in chat; never write it to a report/skill or print it again later.
     - `"manual"`: attach `scriptFile` (`apps-script-webhook.gs` with the manual secret filled) and briefly tell the user to paste/replace it in Apps Script and update deployment; never print the manual secret.
     - `"cleared"`: state briefly that `sheet_secret` was cleared (the stale Apps Script file was removed by the helper).
   - `outcome: "failed"`: `Chưa lưu được cấu hình: <message>` (already a short Vietnamese reason; include field name if present). Send no secret/file.
   - `outcome: "cancelled"`: `Đã huỷ nhập cấu hình; không có thay đổi nào được lưu.`
   - `outcome: "expired"`: `Phiên nhập cấu hình đã hết hạn; chưa lưu thay đổi nào.`
7. If the browser tool is unavailable, say briefly that the local form could not be opened, cancel/clean up the helper session and report that nothing was saved. Never fall back to asking secret values in chat.

## Inline-value flow

When `/setting:` includes explicit values, save those values directly through the site:

1. Apply `../references/profiles.md`; the conversation must already have a bound profile with an owner or linked key.
2. Validate before calling: `apiweb`, `keyproxy` and manual `sheet_secret` are 8–512 printable characters; `excel` starts `https://docs.google.com/spreadsheets/d/`; `folder_video` up to 1024 printable characters; `sheet_webhook` is `https://script.google.com/macros/s/.../exec` (or `/a/macros/<domain>/s/.../exec`). `sheet_secret` may be `auto`. Do not include a `sheet` field.
3. Save through the site, never a local file:

   ```sh
   node scripts/profile-sync.js settings CONVERSATION '{"apiweb":"TOKEN","excel":"URL","keyproxy":"CLOUDSALE_KEY","folder_video":"PATH_TO_FOLDER","sheet_webhook":"WEBHOOK_URL","sheet_secret":"SECRET_OR_auto"}'
   ```

   Include only the fields the user supplied. Use `{}` to read the current values. JSON-escape backslashes in a Windows `folder_video` path (`C:\\Users\\...`). `sheet_webhook` and `sheet_secret` stay separate JSON fields. On a save, `profile-sync.js settings` automatically runs the same live verification as the form and returns `verification: {ok, needsFix, results:[{field,status,message}]}` (or separately run `node scripts/settings-check.js CONVERSATION --fields <changed fields> --json`; it exits 1 when a field needs fixing).
4. `sheet_secret: auto`: `profile-sync.js` generates a random URL-safe secret, saves it encrypted on fbtool.site, writes `apps-script-webhook.gs` with `const SECRET = ...` filled, and returns the generated value once in `generated.sheet_secret` with `scriptFile`. Immediately show that generated secret once in a short code block with the Apps Script instruction and attach `scriptFile` as a clickable file link (same instructions as the form flow). Never print a manual/stored secret.
5. **Send the Apps Script file whenever `sheet_secret` is set to a new non-empty value** (manual or `auto`): `profile-sync.js` writes the standalone template `assets/apps-script-webhook.gs` to `<CONVERSATION_DIRECTORY>/apps-script-webhook.gs` with `const SECRET = <value>;` filled in and returns `scriptFile`. Attach that file so the user can click/copy the whole script; do not paste the whole long script into chat unless asked. Do not send the file when other fields change without `sheet_secret`; if `sheet_secret` is cleared, the stale file is removed.
6. Report the saved field names and only masked secret values (`apiweb`, `keyproxy`, `sheet_secret` exactly as the site masks them). **Always report the verification result per changed field** from `verification.results`: ✅ hoạt động, ⚠️/cần chú ý, ❌/chưa hoạt động kèm lý do ngắn và gợi ý sửa (`/setting` lại field đó, kiểm tra quyền Sheet, deploy Apps Script `/exec`/secret, tạo lại token…). If `verification.needsFix` or `verification.ok` is false, explicitly say “Đã lưu nhưng có trường chưa hoạt động — cần sửa” instead of reporting plain success.  Never print manual API tokens, CloudSale keys or manual `sheet_secret` in chat (the single generated-`auto` value above is the only exception). `apiweb`, `keyproxy` and `sheet_secret` are stored encrypted on fbtool.site; `keyproxy` is used by `references/matelogin-proxy.md`; `sheet_secret` is used internally by `/tool-mate: mode: post-reel` and `/stats-fanpage: mode: auto-link`. `folder_video` and `sheet_webhook` are plain stored values.
7. Handle configuration failures internally: `403 profile_key_invalid` (profile key wrong/revoked), `404 profile_not_found` (prepare profile first), `400 invalid_settings` (report the field named by the site), `503 settings_unavailable` (keep non-secret values ready and retry later; if `auto` was used, generate/save again on retry). Tell the user in plain Vietnamese which setting or action needs attention; do not print raw HTTP/API status codes or internal error slugs unless they explicitly ask for diagnostics.

The site stores settings per profile; changing them does not alter the report, history or Linked markers.
