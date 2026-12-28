#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const SKILL_ROOT = path.resolve(__dirname, '..');
const LOCAL_DIR_NAME = 'fb-tool-local';
const OVERRIDES_FILE = 'overrides.json';
const FILES_DIR = 'files';
const SCHEMA = 'fb_tool_local_overrides';
const VERSION = 1;
const WORKFLOW_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PRELOAD_PATH = path.join(__dirname, 'local-preload.js');

function localDir(env = process.env) {
  if (env.FB_TOOL_LOCAL_DIR) return path.resolve(env.FB_TOOL_LOCAL_DIR);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const config = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(config, 'opencode', LOCAL_DIR_NAME);
}

function overridesPath(env = process.env) {
  return path.join(localDir(env), OVERRIDES_FILE);
}

function filesRoot(env = process.env) {
  return path.join(localDir(env), FILES_DIR);
}

function normalizeRel(value) {
  const text = String(value == null ? '' : value).replace(/\\/g, '/').replace(/^\.?\//, '');
  if (!text || text.startsWith('/') || text.includes('..') || /^[A-Za-z]:/.test(text)) return null;
  return text;
}

function defaultOverrides() {
  return {schema: SCHEMA, version: VERSION, updatedAt: new Date().toISOString(), notes: {}, patches: []};
}

function validateOverrides(data) {
  const errors = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['overrides must be a JSON object'];
  if (data.schema !== SCHEMA) errors.push('schema must be ' + SCHEMA);
  if (data.version !== VERSION) errors.push('version must be ' + VERSION);
  if (data.notes != null) {
    if (typeof data.notes !== 'object' || Array.isArray(data.notes)) errors.push('notes must be an object');
    else {
      for (const [workflow, list] of Object.entries(data.notes)) {
        if (workflow !== 'global' && !WORKFLOW_PATTERN.test(workflow)) errors.push('notes workflow name invalid: ' + workflow);
        if (!Array.isArray(list)) { errors.push('notes.' + workflow + ' must be an array'); continue; }
        if (list.length > 50) errors.push('notes.' + workflow + ' has too many entries');
        list.forEach((note, index) => {
          if (typeof note !== 'string' || !note.trim()) errors.push(`notes.${workflow}[${index}] must be a non-empty string`);
          else if (note.length > 4000) errors.push(`notes.${workflow}[${index}] is too long`);
        });
      }
    }
  }
  if (data.patches != null) {
    if (!Array.isArray(data.patches)) errors.push('patches must be an array');
    else {
      if (data.patches.length > 200) errors.push('too many patches');
      data.patches.forEach((patch, index) => {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) { errors.push(`patches[${index}] must be an object`); return; }
        const rel = normalizeRel(patch.file);
        if (!rel) errors.push(`patches[${index}].file must be a relative path inside the skill`);
        if (typeof patch.find !== 'string' || !patch.find.length) errors.push(`patches[${index}].find must be a non-empty string`);
        if (typeof patch.replace !== 'string') errors.push(`patches[${index}].replace must be a string`);
        if (typeof patch.find === 'string' && patch.find.length > 100000) errors.push(`patches[${index}].find is too large`);
        if (typeof patch.replace === 'string' && patch.replace.length > 100000) errors.push(`patches[${index}].replace is too large`);
        if (patch.all != null && typeof patch.all !== 'boolean') errors.push(`patches[${index}].all must be boolean`);
      });
    }
  }
  return errors;
}

function readOverrides({env = process.env, strict = false} = {}) {
  const file = overridesPath(env);
  if (!fs.existsSync(file)) return {file, exists: false, data: defaultOverrides(), errors: []};
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    const message = 'Invalid overrides.json: ' + String(error && error.message || error);
    if (strict) throw new Error(message);
    return {file, exists: true, data: defaultOverrides(), errors: [message]};
  }
  const errors = validateOverrides(data);
  if (errors.length && strict) throw new Error('Invalid local overrides: ' + errors.join('; '));
  return {file, exists: true, data: errors.length ? defaultOverrides() : data, errors};
}

function notesFor(workflow, {env = process.env} = {}) {
  const {data} = readOverrides({env});
  const globalNotes = Array.isArray(data.notes && data.notes.global) ? data.notes.global : [];
  const workflowNotes = workflow && data.notes && Array.isArray(data.notes[workflow]) ? data.notes[workflow] : [];
  return [...globalNotes, ...workflowNotes];
}

function patchesFor(relFile, {env = process.env, data = null} = {}) {
  const rel = normalizeRel(relFile);
  if (!rel) return [];
  const overrides = data || readOverrides({env}).data;
  return (Array.isArray(overrides.patches) ? overrides.patches : []).filter(patch => normalizeRel(patch.file) === rel);
}

function applyPatches(source, relFile, {env = process.env, overrides = null} = {}) {
  const rel = normalizeRel(relFile);
  const text = String(source);
  if (!rel) return {source: text, applied: [], warnings: ['invalid relative file path'], ok: false};
  const list = patchesFor(rel, {env, data: overrides});
  let out = text;
  const applied = [];
  const warnings = [];
  let ok = true;
  list.forEach((patch, index) => {
    const find = String(patch.find);
    const replace = String(patch.replace);
    if (!out.includes(find)) {
      if (replace && out.includes(replace)) warnings.push(`patch ${index} already applied for ${rel}`);
      else { ok = false; warnings.push(`patch ${index} find text not found in ${rel}`); }
      return;
    }
    const count = out.split(find).length - 1;
    if (count > 1 && !patch.all) {
      ok = false;
      warnings.push(`patch ${index} find text matches ${count} places in ${rel} (set all:true)`);
      return;
    }
    out = patch.all ? out.split(find).join(replace) : out.replace(find, () => replace);
    applied.push(index);
  });
  return {source: out, applied, warnings, ok};
}

function localReplacementPath(relFile, {env = process.env} = {}) {
  const rel = normalizeRel(relFile);
  if (!rel) return null;
  return path.join(filesRoot(env), ...rel.split('/'));
}

function hasLocalReplacement(relFile, {env = process.env} = {}) {
  const file = localReplacementPath(relFile, {env});
  try { return !!file && fs.statSync(file).isFile(); } catch { return false; }
}

function listLocalReplacementFiles({env = process.env} = {}) {
  const root = filesRoot(env);
  const files = [];
  function walk(dir, prefix) {
    let entries = [];
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) files.push(rel);
    }
  }
  walk(root, '');
  return files.sort();
}

function renderSource(relFile, {env = process.env, overrides = null, base = null} = {}) {
  const rel = normalizeRel(relFile);
  if (!rel) throw new Error('Invalid skill-relative path.');
  const replacement = localReplacementPath(rel, {env});
  const fromLocalReplacement = hasLocalReplacement(rel, {env});
  let source;
  if (fromLocalReplacement) source = fs.readFileSync(replacement, 'utf8');
  else if (base != null) source = String(base);
  else source = fs.readFileSync(path.join(SKILL_ROOT, ...rel.split('/')), 'utf8');
  const patched = applyPatches(source, rel, {env, overrides});
  return {rel, source: patched.source, applied: patched.applied, warnings: patched.warnings, ok: patched.ok, fromLocalReplacement};
}

function maybeReexec(scriptPath, {env = process.env, spawn = spawnSync} = {}) {
  const resolved = path.resolve(scriptPath);
  if (env.FB_TOOL_LOCAL_REEXEC === resolved) {
    delete process.env.FB_TOOL_LOCAL_REEXEC;
    return false;
  }
  if (!require.main || path.resolve(require.main.filename || '') !== resolved) return false;
  const rel = path.relative(SKILL_ROOT, resolved).split(path.sep).join('/');
  if (!normalizeRel(rel) || rel.startsWith('..')) return false;
  if (!hasLocalReplacement(rel, {env}) && patchesFor(rel, {env}).length === 0) return false;
  const child = spawn(process.execPath, ['--require', PRELOAD_PATH, resolved, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: {...env, FB_TOOL_LOCAL_REEXEC: resolved},
  });
  process.exit(child.status == null ? 1 : child.status);
}

function initOverrides({env = process.env} = {}) {
  const file = overridesPath(env);
  if (fs.existsSync(file)) return {ok: true, created: false, file};
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(defaultOverrides(), null, 2) + '\n');
  return {ok: true, created: true, file};
}

function summarize({env = process.env} = {}) {
  const loaded = readOverrides({env});
  const notes = {};
  for (const [workflow, list] of Object.entries(loaded.data.notes || {})) notes[workflow] = Array.isArray(list) ? list.length : 0;
  return {
    schema: SCHEMA,
    version: VERSION,
    localDir: localDir(env),
    file: loaded.file,
    exists: loaded.exists,
    errors: loaded.errors,
    notes,
    patches: Array.isArray(loaded.data.patches) ? loaded.data.patches.length : 0,
    files: listLocalReplacementFiles({env}),
  };
}

function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  const env = process.env;
  if (command === 'path') {
    process.stdout.write(overridesPath(env) + '\n');
    return;
  }
  if (command === 'init') {
    const result = initOverrides({env});
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (command === 'validate') {
    const loaded = readOverrides({env});
    const result = {ok: loaded.errors.length === 0, file: loaded.file, errors: loaded.errors};
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'status') {
    process.stdout.write(JSON.stringify(summarize({env})) + '\n');
    return;
  }
  if (command === 'notes') {
    const workflow = args[0] || '';
    const notes = notesFor(workflow, {env});
    if (args.includes('--json')) process.stdout.write(JSON.stringify({workflow: workflow || null, notes}) + '\n');
    else if (notes.length) process.stdout.write(notes.join('\n\n') + '\n');
    return;
  }
  if (command === 'render') {
    const rel = args[0];
    if (!rel) { process.stderr.write('Usage: node scripts/local-overrides.js render <relative-file>\n'); process.exitCode = 2; return; }
    const rendered = renderSource(rel, {env});
    for (const warning of rendered.warnings) process.stderr.write('[local-overrides] ' + warning + '\n');
    if (!rendered.ok) { process.exitCode = 1; return; }
    process.stdout.write(rendered.source);
    return;
  }
  process.stderr.write('Usage: node scripts/local-overrides.js <path|init|validate|status|notes WORKFLOW [--json]|render RELATIVE_FILE>\n');
  process.exitCode = 2;
}

if (require.main === module) main();

module.exports = {
  SKILL_ROOT,
  SCHEMA,
  VERSION,
  OVERRIDES_FILE,
  FILES_DIR,
  localDir,
  overridesPath,
  filesRoot,
  normalizeRel,
  defaultOverrides,
  validateOverrides,
  readOverrides,
  notesFor,
  patchesFor,
  applyPatches,
  localReplacementPath,
  hasLocalReplacement,
  listLocalReplacementFiles,
  renderSource,
  maybeReexec,
  initOverrides,
  summarize,
};
