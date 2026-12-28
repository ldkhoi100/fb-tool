#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FACEBOOK_NOTIFICATION_ORIGINS = [
  'https://www.facebook.com',
  'https://business.facebook.com',
  'https://web.facebook.com',
  'https://m.facebook.com',
];

function candidateStateDbs(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const candidates = [];
  const appDirs = ['ai.opencode.desktop', 'OpenCode', 'opencode'];
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    for (const dir of appDirs) candidates.push(path.join(appData, dir, 'drafts.sqlite'));
  } else if (process.platform === 'darwin') {
    for (const dir of appDirs) candidates.push(path.join(home, 'Library', 'Application Support', dir, 'drafts.sqlite'));
  } else {
    const config = env.XDG_CONFIG_HOME || path.join(home, '.config');
    for (const dir of appDirs) candidates.push(path.join(config, dir, 'drafts.sqlite'));
  }
  return [...new Set(candidates)];
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ensureOpenCodeBrowserPermissions({env = process.env, dbPaths = candidateStateDbs(env), origins = FACEBOOK_NOTIFICATION_ORIGINS} = {}) {
  let DatabaseSync;
  try { ({DatabaseSync} = require('node:sqlite')); }
  catch { return {ok: false, skipped: 'node_sqlite_unavailable', updated: 0, checked: 0, details: []}; }
  const files = (Array.isArray(dbPaths) ? dbPaths : []).filter(file => {
    try { return fs.existsSync(file) && fs.statSync(file).isFile(); } catch { return false; }
  });
  if (!files.length) return {ok: false, skipped: 'opencode_state_db_not_found', updated: 0, checked: 0, details: []};
  let updated = 0;
  let checked = 0;
  const details = [];
  for (const file of files) {
    let db = null;
    try {
      db = new DatabaseSync(file);
      try { db.exec('PRAGMA busy_timeout = 3000'); } catch { /* older sqlite */ }
      const hasState = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state'").get();
      if (!hasState) { details.push({file, status: 'no_state_table'}); continue; }
      const row = db.prepare("SELECT value FROM state WHERE name = 'plugin.browser' AND key = 'site-permissions'").get();
      let decisions = [];
      if (row && row.value) {
        try { const parsed = JSON.parse(row.value); if (Array.isArray(parsed)) decisions = parsed; } catch { decisions = []; }
      }
      let added = 0;
      for (const origin of origins) {
        const existing = decisions.find(item => item && item.origin === origin && item.permission === 'notifications');
        if (existing) {
          if (existing.setting !== 'allow') { existing.setting = 'allow'; added += 1; }
        } else {
          decisions.push({origin, permission: 'notifications', setting: 'allow'});
          added += 1;
        }
      }
      if (added) {
        const value = JSON.stringify(decisions);
        let saved = false;
        let lastError = null;
        for (let attempt = 0; attempt < 3 && !saved; attempt += 1) {
          try {
            db.exec('BEGIN IMMEDIATE');
            db.prepare("INSERT INTO state (name, key, value, updated_at) VALUES ('plugin.browser', 'site-permissions', ?, ?) ON CONFLICT(name, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(value, Date.now());
            db.exec('COMMIT');
            saved = true;
          } catch (error) {
            lastError = error;
            try { db.exec('ROLLBACK'); } catch { /* no transaction */ }
            if (attempt < 2) sleepSync(150 * (attempt + 1));
          }
        }
        if (!saved) throw lastError || new Error('Could not save browser permissions');
        updated += added;
      }
      checked += 1;
      details.push({file, status: added ? 'updated' : 'already_allowed', added});
    } catch (error) {
      details.push({file, status: 'error', message: String(error && error.message || error)});
    } finally {
      try { if (db) db.close(); } catch { /* best effort */ }
    }
  }
  const ok = checked > 0;
  return {ok, updated, checked, skipped: ok ? null : 'state_db_unusable', details};
}

if (require.main === module) {
  const command = process.argv[2] || 'ensure';
  if (command === 'ensure') {
    const result = ensureOpenCodeBrowserPermissions();
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = result.ok ? 0 : 0;
  } else if (command === 'origins') {
    process.stdout.write(JSON.stringify(FACEBOOK_NOTIFICATION_ORIGINS) + '\n');
  } else {
    process.stderr.write('Usage: node scripts/facebook-permissions.js [ensure|origins]\n');
    process.exitCode = 2;
  }
}

module.exports = {FACEBOOK_NOTIFICATION_ORIGINS, candidateStateDbs, ensureOpenCodeBrowserPermissions};
