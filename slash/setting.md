# `/setting`

Store or update the story-publishing configuration for the active profile on fbtool.site. Never keep these values only in the conversation.

## Input

```text
/setting: api: <token>, excel: <Google-Sheets URL>, sheet: <tab name>
```

- `api` — API token of the story website (OnePublish).
- `excel` — Google Sheets link to query.
- `sheet` — tab name inside that spreadsheet.
- Any subset may be sent; fields that are omitted keep their stored value.
- Send an empty value (`api:`) to clear that field.
- Send `/setting` with no fields to show the current values.
- Split values on the next `api:` / `excel:` / `sheet:` label, not on commas, so a URL or sheet name may contain commas.

## Flow

1. Apply `../references/profiles.md`; the conversation must already have a bound profile with an owner or linked key.
2. Validate before calling: `api` 8–512 printable characters; `excel` starts `https://docs.google.com/spreadsheets/d/`; `sheet` 1–100 characters.
3. Save through the site, never a local file:

   ```sh
   node scripts/profile-sync.js settings CONVERSATION '{"api":"TOKEN","excel":"URL","sheet":"NAME"}'
   ```

   Include only the fields the user supplied. Use `{}` to read the current values.
4. Print the returned `settings` with the token masked exactly as the site returns it. Never print, echo or store the full API token in chat.
5. On `403 profile_key_invalid`, the profile key is wrong or revoked; on `404 profile_not_found`, prepare the profile first; on `400 invalid_settings`, report the field named by the site; on `503 settings_unavailable`, keep the values in chat and retry later.

The site stores settings per profile; changing them does not alter the report, history or Linked markers.
