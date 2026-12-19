# `/setting`

Store or update the profile configuration on fbtool.site: story-publishing settings, optional local video folder and the Apps Script Sheet webhook for `mode: post-reel`. Never keep these values only in the conversation.

## Input

```text
/setting: apiweb: <token>, excel: <Google-Sheets URL>, sheet: <tab name>, keyproxy: <CloudSale key>, folder_video: <folder path>, sheet_webhook: <Apps Script /exec URL>, sheet_secret: <SECRET>
```

- `apiweb` - API token of the story website (OnePublish).
- `excel` - Google Sheets link to query.
- `sheet` - tab name inside that spreadsheet.
- `keyproxy` - CloudSale API key (`X-Api-Key`) used when opening MateLogin profiles to check a dead proxy and replace its origin IP. Optional; required only for that proxy flow.
- `folder_video` - absolute folder path on the user's computer where downloaded videos are saved (for example `C:\Users\Admin\Downloads\Video\axcel\not_done`). Optional; `/tool-mate: mode: post-reel` and `/tool-mate: mode: reup-reel` cannot run without it.
- `sheet_webhook` - Apps Script Web App URL `https://script.google.com/macros/s/.../exec` used by `/tool-mate: mode: post-reel` to update the `Via` tab `Status` column to `Đang làm`. Required for `post-reel`; see `../references/apps-script-sheet-webhook.md`.
- `sheet_secret` - shared secret matching `SECRET` in that Apps Script (8-512 printable characters); stored encrypted on fbtool.site, masked when read and never printed.
- Any subset may be sent; fields that are omitted keep their stored value.
- Send an empty value (`apiweb:`) to clear that field.
- Split values on the next `apiweb:` / `excel:` / `sheet:` / `keyproxy:` / `folder_video:` / `sheet_webhook:` / `sheet_secret:` label, not on commas, so a URL, sheet name or Windows path may contain commas or spaces.

## Answer form first

When `/setting` is sent **without values** (a bare `/setting`), or with only some fields, do not make the user type values in the chat message. Open the question tool once as a form with one input per missing field and let the user paste them there:

- `apiweb` — password/secret style input, never echoed back.
- `excel` — text input, Google Sheets link.
- `sheet` — text input, tab name.
- `keyproxy` - password/secret style input, never echoed back (optional).
- `folder_video` - text input, absolute local video folder path (optional).
- `sheet_webhook` - text input, Apps Script Web App URL ending `/exec` (optional; required for `/tool-mate: mode: post-reel`).
- `sheet_secret` - password/secret style input, never echoed back (optional; required with `sheet_webhook`).

An empty answer keeps the stored value; a user who wants to clear a field says so explicitly and the agent sends an empty string. If the question tool is not available, fall back to asking for the missing values in chat.

## Flow

1. Apply `../references/profiles.md`; the conversation must already have a bound profile with an owner or linked key.
2. When values are missing from the command, collect them with the answer form above; the current masked values can be shown in the message that opens the form. Validate before calling: `apiweb`, `keyproxy` and `sheet_secret` 8-512 printable characters; `excel` starts `https://docs.google.com/spreadsheets/d/`; `sheet` 1-100 characters; `folder_video` up to 1024 printable characters; `sheet_webhook` is `https://script.google.com/macros/s/.../exec` (or `/a/macros/<domain>/s/.../exec`).
3. Save through the site, never a local file:

   ```sh
   node scripts/profile-sync.js settings CONVERSATION '{"apiweb":"TOKEN","excel":"URL","sheet":"NAME","keyproxy":"CLOUDSALE_KEY","folder_video":"PATH_TO_FOLDER","sheet_webhook":"WEBHOOK_URL","sheet_secret":"SECRET"}'
   ```

   Include only the fields the user supplied. Use `{}` to read the current values. JSON-escape backslashes in a Windows `folder_video` path (`C:\\Users\\...`).
4. Print the returned `settings` with `apiweb`, `keyproxy` and `sheet_secret` masked exactly as the site returns them. Never print, echo or store the full API token, CloudSale key or `sheet_secret` in chat. They are stored encrypted on fbtool.site; `keyproxy` is only used by `references/matelogin-proxy.md` when a command opens a MateLogin profile, and `sheet_secret` is used internally by `/tool-mate: mode: post-reel` for the Apps Script webhook. `folder_video` and `sheet_webhook` are plain stored values.
5. On `403 profile_key_invalid`, the profile key is wrong or revoked; on `404 profile_not_found`, prepare the profile first; on `400 invalid_settings`, report the field named by the site; on `503 settings_unavailable`, keep the values in chat and retry later.

The site stores settings per profile; changing them does not alter the report, history or Linked markers.
