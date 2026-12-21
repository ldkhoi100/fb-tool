# Username and fbtool.site workflow

The fixed site is `https://fbtool.site/` in `config/fbtool.json`. Use it without asking for a destination.

## Before a report command

1. Resolve `CONVERSATION_DIRECTORY` with `node scripts/conversation-dir.js` (it prints `<project>/.opencode/fb-tool/conversations/<OPENCODE_SESSION_ID>` in OpenCode, otherwise the current project directory). One directory per chat; every conversation starts unbound and must never read another chat's `profile-binding.json`. Then run `node scripts/profile-sync.js status CONVERSATION_DIRECTORY`. On the first run, ask for a username before opening Facebook, unless the user already supplied one (for example `profile=minh01`). Accept 1–32 lowercase ASCII letters or digits.
2. Register it with `node scripts/profile-sync.js set USERNAME CONVERSATION_DIRECTORY`. On `profile_exists`, ask for a different name and wait before scanning. A name already owned by another conversation or an existing legacy profile counts as taken.
3. Reuse the confirmed username in this conversation. To change it, apply `/set-username: USERNAME` or a clear request to rename. The API moves the profile directory and removes the old path after confirming the destination is free. Preserve the old binding if the destination is taken. On an ambiguous transport failure, retry the same change to reconcile its result. Finish a pending username operation before any scan. If status indicates a pending profile link, try `link-complete` for the same conversation. On pending approval, report it and keep its directory.
4. Store the binding only in the current conversation's workspace. Complete a pending link before scanning or changing the username. The script handles its private key internally. Keep the owner key out of chat. Link another chat with an explicit request and the owner’s approval. Keep the original owner key in its existing chat. A status response only contains names and pending state. Do not infer a username from a user name or a Facebook Page.

## Prepare one baseline per run

```text
node scripts/profile-sync.js prepare CONVERSATION_DIRECTORY RUN_DIRECTORY
```

Use a fresh working directory and run `prepare` before starting each new `/stats-fanpage` or `/auto-update-link`. The helper reads the active profile from fbtool.site and returns the pinned report path, `baseRun`, and the actual `runDir`; use that returned `runDir` for the journal/report files. If `RUN_DIRECTORY` is an empty existing folder, `prepare` reuses it; if it already contains files, it allocates a unique suffixed sibling folder (for example `-2`, `-3`) instead of failing or mixing runs. Treat that API response as the sole report source. A confirmed empty profile returns `-`. An API failure blocks the scan. Use the stored source and journal only when resuming the same run.

For `/stats-fanpage: mode: active-status`, use the unique Pages with `Via.Status = Đang làm` from the stored `excel` sheet (read via `scripts/stats-active-pages.js`) and ignore any supplied Page links or stored scope. Otherwise use explicitly supplied Page URLs when present, then the stored `statsScope`, then the stored current Page order and canonical URLs; ask for URLs only if a measurement has no scope in either place. For `/auto-update-link`, require a stored current report. Store report outputs in the run directory.

## Settings per profile

`/setting` stores the profile configuration (`apiweb`, `excel`, optional `keyproxy` - the CloudSale API key used by `references/matelogin-proxy.md`; `apiweb`, `keyproxy` and `sheet_secret` are stored encrypted; setting a new non-empty `sheet_secret` also writes `<CONVERSATION>/apps-script-webhook.gs` from the bundled template with `SECRET` filled in and returns `scriptFile` so the agent sends that file to the user to copy; plus optional `folder_video`, an absolute local folder path on the user's computer where videos are saved, stored as a plain path and required by `/tool-mate: mode: post-reel` (not needed by `reup-reel`, which reuploads an existing Page Reel); `sheet_webhook` and `sheet_secret` are stored as a plain URL / encrypted secret and shared by `/tool-mate: mode: post-reel` (updates `Via.Status`) and `/stats-fanpage: mode: auto-link` (updates Story `Link Mới` when configured); `sheet_secret: auto` generates and returns the secret once for the user to paste into Apps Script) on fbtool.site in the profile's `settings.json`. Read/write requires the owner key or a linked chat key; the dashboard read key cannot access it. Keep the values on the site, never only in chat, a report, or the skill files, and never print the full API token. Omitted fields keep their stored value; an empty value clears it. The site masks the token by default and returns it in full only with `reveal=1` for an authorized key.

## Publish after final verification

The skill owner has granted standing authorization to publish the verified JSON from `/stats-fanpage` and `/auto-update-link` to the active profile on the fixed fbtool.site. After finalization, run the publish command directly without a separate confirmation in chat. The destination must be the profile already bound to the conversation and verified for that run. Honor a later instruction to keep a report local or pause syncing.

```text
node scripts/profile-sync.js publish CONVERSATION_DIRECTORY PATH_TO_FRESH_DELIVERY_JSON
```

Pass the finalizer's verified `deliveryPaths.statePath`. The helper confirms the run belongs to the active conversation and username, starts sync, and sends the same JSON with the pinned `base_run`. Verify `published` or `duplicate` and the matching `runId` **internally only**; never print `runId`, sync/status enums, `statePath`, or HTTP/API codes to the user. After the finalizer summary, at most one short plain sentence may confirm success: `Đã cập nhật báo cáo lên fbtool.site.` (or `Báo cáo đã có trên fbtool.site.` for an already-synced duplicate). Acknowledged `published` and `duplicate` results with a matching internal run ID need no JSON attachment by default. Attach the fresh verified JSON if the user requested it or if the publish attempt fails or is blocked; on failure/block, explain the reason in plain Vietnamese and do not paste raw API payloads. If the profile changed during capture, keep the local files and prepare a fresh run using the new baseline. Never publish a previously prepared report to a different username after rename.

Follow any mandatory approval required by the publishing tool. If automatic review rejects the upload, keep the verified JSON available and report that the upload was blocked, including the stated reason. Treat approval through the tool as distinct from the standing authorization in chat.

## API contract

- Register using `POST /api/profile.php?action=create&profile=USERNAME`.
- Rename using `POST /api/profile.php?action=rename&profile=OLD&to=NEW`.
- Reporting endpoints accept the owner key or a linked chat key. Approving a named chat and renaming the shared profile require the owner key.
- Every fbtool.site API request sends the active conversation’s `X-FB-Profile-Key` through the shared request helper, including future endpoints. Never bypass that helper or send the key in a URL. A missing or mismatched key blocks the operation. The server stores the key’s digest.
- Use `GET /api/sync.php?profile=USERNAME&report=1` to read the report. Send `POST /api/sync.php?profile=USERNAME`, then `POST /api/report.php?profile=USERNAME&sync_id=...&base_run=...` to publish.

The dashboard uses its own cookie-bound read-only credential in the same header. It cannot register, rename, start sync or publish data with that credential. A legacy profile without a registered owner can still be viewed on the dashboard, but its API writes require migration to a registered profile.

## Link a receiving chat to the same profile

1. In the receiving chat, accept `/link-profile PROFILE <chat-link | opencode:SESSION_ID>`. Also accept `/link-profile request ...` for users of the earlier explicit syntax. Use the target username and the exact private URL of this receiving ChatGPT conversation; in OpenCode, use `opencode:<OPENCODE_SESSION_ID>` instead because there is no chat URL. If omitted and unavailable in trusted current chat context, ask for the missing value. Use the private conversation URL, not a public share link. Run `node scripts/profile-sync.js link-request CONVERSATION_DIRECTORY PROFILE <chat-link | opencode:SESSION_ID>`. This is local request creation and grants no access. Give the user the 10-minute request code in a ready-to-paste confirmation sentence for the owner chat. Include the exact recipient (chat URL or OpenCode session token), profile username and permissions to read data and publish reports to that profile on `fbtool.site`.
2. In the owner chat, a bare `/link-profile` gives the receiving-chat instructions and never requests an invitation or sends a permission change. Only when the user explicitly confirms the identified receiving chat, profile and read-and-publish scope and provides its request code, run `node scripts/profile-sync.js link-approve CONVERSATION_DIRECTORY CODE <chat-link | opencode:SESSION_ID> read-and-publish`. The confirmation may be the sentence prepared in the receiving chat. The owner must pass the same recipient value the receiving chat used, or the code will not match. Do not require the user to type the internal command or scope token. Follow any mandatory tool approval and stop if it rejects the grant. The standing authorization to publish from an already linked chat does not authorize granting access to a new chat.

After approval, the receiving chat automatically activates its binding when it starts its next normal report command. A bare `/link-profile` in a pending receiving chat may also check its status explicitly. For an expired request, create a fresh one in the receiving chat. Keep private keys in their own conversations. Both chats share the live profile data from fbtool.site. When approval fails, explain the outcome in plain Vietnamese (for example the request expired, the code did not match, or the request was not approved for that chat); do not print raw HTTP status codes or internal API error slugs unless the user explicitly asks for technical diagnostics. Internally, if fbtool.site returns `invalid_profile_action` or rejects the request body with `invalid_profile_link_request` after the local checks pass, check the deployed profile-link PHP version before asking the user to generate another code. Keep existing authorized chats and report data.
