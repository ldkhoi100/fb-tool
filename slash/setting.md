# `/setting`

Store or update the profile configuration on fbtool.site: story-publishing settings, optional local video folder and the Apps Script Sheet webhook for `mode: post-reel`. Never keep these values only in the conversation.

## Fields (each is a separate field with its own short description)

| Field | Short description shown in the `/setting` form | Notes |
|---|---|---|
| `apiweb` | Token OnePublish để đăng truyện tự động | Secret input; required for `auto-link` |
| `excel` | Link Google Sheets chứa dữ liệu truyện (`https://docs.google.com/spreadsheets/d/...`) | Text input |
| `sheet` | Tên tab chứa truyện trong Sheet (ví dụ `Story`) | Text input |
| `keyproxy` | Khóa CloudSale để đổi IP khi proxy MateLogin chết (tuỳ chọn) | Secret input; optional |
| `folder_video` | Thư mục video trên máy, ví dụ `C:\Users\Admin\Downloads\Video\axcel\not_done` (tuỳ chọn) | Absolute path; required for `post-reel`/`reup-reel` |
| `sheet_webhook` | URL Apps Script Web App kết thúc bằng `/exec` để ghi `Status` tab `Via` (`post-reel`) và `Link Mới` tab Story (`auto-link`) | Text input; separate field |
| `sheet_secret` | Secret trùng với `SECRET` trong Apps Script; nhập tay hoặc chọn `auto` để hệ thống tự tạo | Secret input; separate field |

`sheet_webhook` and `sheet_secret` are **two independent fields**: always collect, display and save them as separate fields (never merge them into one input, one question or one combined value). Every field of `/setting` gets its own short description from the table above.

## Input

```text
/setting: apiweb: <token>, excel: <Google-Sheets URL>, sheet: <tab name>, keyproxy: <CloudSale key>, folder_video: <folder path>, sheet_webhook: <Apps Script /exec URL>, sheet_secret: <SECRET|auto>
```

- Any subset may be sent; omitted fields keep their stored value.
- `sheet_webhook` is only the URL; `sheet_secret` is a separate field and accepts either a manual secret (8-512 printable characters) or the literal `auto` (case-insensitive) to generate one automatically.
- Send an empty value (`apiweb:`) to clear a field.
- Split values on the next `apiweb:` / `excel:` / `sheet:` / `keyproxy:` / `folder_video:` / `sheet_webhook:` / `sheet_secret:` label, not on commas, so a URL, sheet name or Windows path may contain commas or spaces.

## Answer form first

When `/setting` is sent **without values** (a bare `/setting`), or with only some fields, do not make the user type everything in the chat message. Open the question tool **once** with **one separate question per field** (separate `questions[]` entries; never combine fields) and put the field name + short description from the table above in each question. Control options:

- `apiweb` — secret/password input, never echoed back; short description above.
- `excel` — text input for the Google Sheets link; short description above.
- `sheet` — text input for the tab name; short description above.
- `keyproxy` — secret/password input (optional); short description above.
- `folder_video` — text input for the absolute local video folder (optional); short description above.
- `sheet_webhook` — **its own** text input for the Apps Script Web App URL ending `/exec` (writes `Via` `Status` for `post-reel` and Story `Link Mới` for `auto-link`); short description above.
- `sheet_secret` — **its own** field with an explicit option **`auto`** (description: “Tự tạo secret ngẫu nhiên, lưu mã hoá và trả về cho bạn copy vào Apps Script”), plus manual input option; short description above. Never merge it with `sheet_webhook`.

For text/secret fields, keep the question short and rely on the description; include a “Giữ nguyên” option where useful (the question tool adds free-form input automatically). An empty answer keeps the stored value; a user who wants to clear a field says so explicitly and the agent sends an empty string. If the question tool is not available, ask each missing field separately in chat with the same short description.

## Flow

1. Apply `../references/profiles.md`; the conversation must already have a bound profile with an owner or linked key.
2. Collect missing values with the separate-field form above; show current masked values in the opening message. Validate before calling: `apiweb`, `keyproxy` and manual `sheet_secret` are 8-512 printable characters; `excel` starts `https://docs.google.com/spreadsheets/d/`; `sheet` 1-100 characters; `folder_video` up to 1024 printable characters; `sheet_webhook` is `https://script.google.com/macros/s/.../exec` (or `/a/macros/<domain>/s/.../exec`). `sheet_secret` may be `auto`.
3. Save through the site, never a local file:

   ```sh
   node scripts/profile-sync.js settings CONVERSATION '{"apiweb":"TOKEN","excel":"URL","sheet":"NAME","keyproxy":"CLOUDSALE_KEY","folder_video":"PATH_TO_FOLDER","sheet_webhook":"WEBHOOK_URL","sheet_secret":"SECRET_OR_auto"}'
   ```

   Include only the fields the user supplied. Use `{}` to read the current values. JSON-escape backslashes in a Windows `folder_video` path (`C:\\Users\\...`). `sheet_webhook` and `sheet_secret` stay separate JSON fields.
4. `sheet_secret: auto`: `profile-sync.js` generates a random URL-safe secret, saves it encrypted on fbtool.site (the normal masked `settings.sheet_secret` is returned) and returns the generated value once in `generated.sheet_secret` (CLI JSON). Immediately show that generated secret clearly once to the user in a short code block, with: “Copy chuỗi này vào `const SECRET = '...'` trong Apps Script rồi cập nhật deployment.” It is already saved encrypted for this profile; the user only needs to paste it into the Sheet script. Never write it to a file/report/skill.
5. Print the returned `settings` with `apiweb`, `keyproxy` and `sheet_secret` masked exactly as the site returns them. Never print a manual/stored API token, CloudSale key or `sheet_secret` in chat (the single generated-`auto` value above is the only exception). `apiweb`, `keyproxy` and `sheet_secret` are stored encrypted on fbtool.site; `keyproxy` is used by `references/matelogin-proxy.md`; `sheet_secret` is used internally by `/tool-mate: mode: post-reel` for the Apps Script webhook. `folder_video` and `sheet_webhook` are plain stored values.
6. On `403 profile_key_invalid`, the profile key is wrong or revoked; on `404 profile_not_found`, prepare the profile first; on `400 invalid_settings`, report the field named by the site; on `503 settings_unavailable`, keep the non-secret values ready and retry later (if `auto` was used, generate/save again on retry).

The site stores settings per profile; changing them does not alter the report, history or Linked markers.
