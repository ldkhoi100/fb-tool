# `/setting`

Store or update the story-publishing configuration for the active profile on fbtool.site. Never keep these values only in the conversation.

## Input

```text
/setting: apiweb: <token>, excel: <Google-Sheets URL>, sheet: <tab name>, keyproxy: <CloudSale key>
```

- `apiweb` — API token of the story website (OnePublish).
- `excel` — Google Sheets link to query.
- `sheet` — tab name inside that spreadsheet.
- `keyproxy` — CloudSale API key (`X-Api-Key`) used when opening MateLogin profiles to check a dead proxy and replace its origin IP. Optional; required only for that proxy flow.
- Any subset may be sent; fields that are omitted keep their stored value.
- Send an empty value (`apiweb:`) to clear that field.
- Split values on the next `apiweb:` / `excel:` / `sheet:` / `keyproxy:` label, not on commas, so a URL or sheet name may contain commas.

## Answer form first

When `/setting` is sent **without values** (a bare `/setting`), or with only some fields, do not make the user type values in the chat message. Open the question tool once as a form with one input per missing field and let the user paste them there:

- `apiweb` — password/secret style input, never echoed back.
- `excel` — text input, Google Sheets link.
- `sheet` — text input, tab name.
- `keyproxy` — password/secret style input, never echoed back (optional).

An empty answer keeps the stored value; a user who wants to clear a field says so explicitly and the agent sends an empty string. If the question tool is not available, fall back to asking for the missing values in chat.

## Flow

1. Apply `../references/profiles.md`; the conversation must already have a bound profile with an owner or linked key.
2. When values are missing from the command, collect them with the answer form above; the current masked values can be shown in the message that opens the form. Validate before calling: `apiweb` and `keyproxy` 8–512 printable characters; `excel` starts `https://docs.google.com/spreadsheets/d/`; `sheet` 1–100 characters.
3. Save through the site, never a local file:

   ```sh
   node scripts/profile-sync.js settings CONVERSATION '{"apiweb":"TOKEN","excel":"URL","sheet":"NAME","keyproxy":"CLOUDSALE_KEY"}'
   ```

   Include only the fields the user supplied. Use `{}` to read the current values.
4. Print the returned `settings` with `apiweb` and `keyproxy` masked exactly as the site returns them. Never print, echo or store the full API token or CloudSale key in chat. Both are stored encrypted on fbtool.site; `keyproxy` is only used by `references/matelogin-proxy.md` when a command opens a MateLogin profile.
5. On `403 profile_key_invalid`, the profile key is wrong or revoked; on `404 profile_not_found`, prepare the profile first; on `400 invalid_settings`, report the field named by the site; on `503 settings_unavailable`, keep the values in chat and retry later.

The site stores settings per profile; changing them does not alter the report, history or Linked markers.
