# fb-tool

OpenCode skill for measuring Facebook Fanpage Reels and publishing OnePublish stories.

Version 1.92.

## Install

The skill must live at `.opencode/skills/fb-tool` inside the project.

```powershell
# first time
git clone https://github.com/ldkhoi100/fb-tool.git .opencode/skills/fb-tool

# update an existing copy
git -C .opencode/skills/fb-tool pull
```

Requires Node.js 18 or newer. No npm install step; the scripts use the Node standard library only.

### First load on a machine or chat

Just apply the skill (`@fb-tool` or ask to use fb-tool). Its `SKILL.md` runs `node scripts/bootstrap.js`, which checks Node, installs/refreshes the slash commands globally (project fallback), probes fbtool.site, and configures the optional `matelogin-mcp` server in `~/.config/opencode/opencode.json` (local command `"<MateLogin.exe>" --mcp`, auto-detected; override with `MATELOGIN_PATH`). Nothing is copied by hand. If MateLogin is missing or the MCP is not connected, fb-tool still works normally; only features that explicitly need MateLogin MCP stay unavailable. After that the only inputs are the operator's own data: a username (`/set-username`) and `/setting` (story token, sheet link, tab name) — both stored on fbtool.site, not on the machine.

The OpenCode browser tools (browser extension connected) are still required for the Facebook/Sheets/Docs UI work of `/stats-fanpage`, `/auto-update-link` and `/tool-mate: mode: link-reel`; the skill cannot install that for you. `/stats-fanpage` (all modes) and `/auto-update-link` must always run their Facebook work in the OpenCode browser — never through MateLogin/CDP, another browser or synthesized data. `/tool-mate` modes `link-reel` and `post-reel` use the MateLogin profile CDP session for Facebook; `post-reel` updates Sheet `Status` only via the Apps Script Web App webhook, not browser DOM. The Argolink image key lives on fbtool.site and is shared by every machine.

### OpenCode slash menu

OpenCode lists a slash command only when it exists under `~/.config/opencode/commands/` or `<project>/.opencode/commands/`; it does not read `commands/` inside a skill, and `git clone` cannot run code by itself. After cloning, the skill installs its slash commands automatically the first time it is loaded (its `SKILL.md` tells the agent to run the installer). Each command template is just `/<command> $ARGUMENTS`, so the composer stays minimal and the agent picks up the fb-tool skill from its description.

To install or refresh them manually:

```powershell
node scripts/install-commands.js --global   # every project on this machine (~/.config/opencode/commands)
node scripts/install-commands.js            # only the current project (.opencode/commands)
```

The installer is idempotent: it only writes files whose content changed. `/stats-fanpage`, `/set-username`, `/setting`, `/link-profile`, `/auto-update-link` and `/tool-mate` then appear in the prompt menu; OpenCode reloads them without a restart (or type `/reload`).

## Commands

- `/set-username: USERNAME` — register or rename the active profile.
- `/stats-fanpage` — measure Followers and Views.
- `/stats-fanpage: mode: check-name` — measure and verify Fanpage names.
- `/stats-fanpage: mode: auto-link` — measure, then publish stories for `☣️` Reels and write the part-2 link into the `Link Mới` column.
- `/auto-update-link` — update Linked markers for stored ☣️ Reels.
- `/tool-mate: mode: link-reel` — comment the stored Sheet `FULL TITLE` link on eligible ☣️ Reels through MateLogin, then update Linked markers once. Uses bundled `scripts/tool-mate.js` (`plan`, `comment`, `finalize`).
- `/tool-mate: mode: post-reel` — create a Reel from eligible Sheet `Via`/`Story` rows + local videos in `folder_video`, through the relatively matched MateLogin profile (sequentially by Via), then update only `Status` to `Đang làm` through the configured Apps Script Web App webhook (`sheet_webhook` + `sheet_secret`) with gviz verification. Uses `post-plan`, `sheet-ping`, `post`. When `sheet_webhook` + `sheet_secret` are configured, the same Apps Script Web App writes `Link Mới` via `action: "update_links"` and verifies via gviz (`sheetWrite.mode: "apps-script"`); otherwise fallback browser DOM. The setup guide is [references/apps-script-sheet-webhook.md](references/apps-script-sheet-webhook.md). All `/tool-mate` Facebook UI automation accepts both Vietnamese and English Facebook UI (page switching, Reel create/description/audience/AI/posting controls, commenting controls, and error notices; processing/success toasts are ignored for Reel post completion). Reel posting clicks `Đăng`/`Post`/`Publish` immediately once that button is enabled (without waiting for the copyright check or processing toast), then moves to the next Page as soon as the create-Reel panel/editor disappears. Each post records `elapsedMs` (total task time) and `confirmation.elapsedMs` (click `Đăng`→panel gone); the result table shows a `Thời gian` column. `mode: reup-reel` is not defined yet; both modes require `folder_video`.
- `/setting: apiweb: ..., excel: ..., keyproxy: ..., folder_video: ..., sheet_webhook: ..., sheet_secret: ...` - store the profile configuration on fbtool.site (`excel` = Google Sheets link; workbook always uses fixed tabs `Story` and `Via`, no `sheet` setting; `keyproxy` = CloudSale API key used before opening MateLogin profiles to check a dead proxy and replace its origin IP, per `references/matelogin-proxy.md`; `folder_video` = optional absolute local folder path for downloaded videos, required by `/tool-mate` modes `post-reel` and `reup-reel`; `sheet_webhook` = Apps Script Web App `/exec` URL and `sheet_secret` = its matching encrypted secret, required by `/tool-mate: mode: post-reel` and also used by `/stats-fanpage: mode: auto-link` to update `Link Mới` without browser DOM).
- `/link-profile` — link another chat to an existing profile.

## Auto-link publishing

```powershell
node scripts/auto-link-publish.js match CONVERSATION "<reel caption>"
node scripts/auto-link-publish.js publish CONVERSATION 204,205 [--dry-run]
```

`CONVERSATION` is the directory that holds `profile-binding.json` for the current chat. Resolve it with `node scripts/conversation-dir.js`: in OpenCode it returns `.opencode/fb-tool/conversations/<OPENCODE_SESSION_ID>`, so each chat has its own binding. Settings are read from fbtool.site, so no secret is stored in the repository.

See [references/auto-link-publishing.md](references/auto-link-publishing.md) for the matching rules, the CHAPTER repair procedure and the tab cleanup rule.

## Tests

```powershell
node --test tests/quick.test.js tests/grid-scan.test.js tests/grid-browser-adapter.test.js tests/stats-report-pipeline.test.js tests/auto-link.test.js tests/tool-mate.test.js tests/script-api.test.js
```
