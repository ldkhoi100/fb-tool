# /set-username

Machine-local adaptation: before starting, read `node scripts/local-overrides.js notes set-username`; if DOM/API drift breaks this workflow, adapt only through the machine-local override store per `../references/local-adaptation.md` (never edit git-tracked skill files; slash usage/structure stays unchanged).

Syntax: `/set-username: USERNAME`. Run the username workflow in `../references/profiles.md`. Use this command to register a new username in the conversation or rename the conversation's current profile.

- Require a username of 1–32 lowercase ASCII letters or digits. Ask for one if the argument is omitted.
- Use `node scripts/profile-sync.js set USERNAME CONVERSATION_DIRECTORY`. Reuse the same conversation directory for all commands. Keep its private binding out of chat and attachments.
- On `profile_exists`, ask for a different username. Retain the old binding if this was a rename.
- On confirmed rename, say which username is active. The server moved all report data and history to the new name and removed the old path. Use a fresh run directory for subsequent commands, under the new username.
- On ambiguous network failure, retry the same username operation before scanning. Avoid Facebook work, report finalization or a report upload for this command.
