'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const api = fs.readFileSync(path.join(root, 'references', 'script-api.md'), 'utf8');
const skill = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8');

test('SKILL.md points to the script API and keeps the reading order', () => {
  assert.ok(skill.includes('references/script-api.md'));
  assert.ok(skill.includes('Reading order'));
  assert.ok(skill.includes('Do not open `scripts/*.js` sources'));
});

test('every documented export exists in its script source', () => {
  const lines = api.split('\n');
  let checked = 0;
  for (const line of lines) {
    const match = /^- `([a-z0-9.-]+\.js)`: (.+)$/.exec(line);
    if (!match) continue;
    const file = match[1];
    const source = fs.readFileSync(path.join(root, 'scripts', file), 'utf8');
    const names = [...match[2].matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)].map(m => m[1]);
    assert.ok(names.length > 0, 'no names documented for ' + file);
    for (const name of names) {
      assert.ok(new RegExp('\\b' + name + '\\b').test(source), file + ' is missing documented export ' + name);
      checked += 1;
    }
  }
  assert.ok(checked > 60, 'expected many documented exports');
});

test('every CLI script is listed with a usage line', () => {
  const scripts = fs.readdirSync(path.join(root, 'scripts')).filter(name => name.endsWith('.js'));
  for (const script of scripts) {
    const source = fs.readFileSync(path.join(root, 'scripts', script), 'utf8');
    if (!/require\.main|process\.argv/.test(source)) continue;
    assert.ok(api.includes('`' + script + '`'), 'CLI script not listed: ' + script);
  }
});

test('reference files named in the script API exist and the skill bootstraps on load', () => {
  for (const name of ['auto-link-publishing.md', 'script-api.md']) {
    assert.ok(fs.existsSync(path.join(root, 'references', name)));
  }
  assert.match(skill, /scripts\/bootstrap\.js/);
  assert.match(skill, /Never ask the user to copy command files/);
});

test('elapsed timer formats the duration and removes the marker on finish', () => {
  const {formatDuration, startTimer, finishTimer} = require('../scripts/elapsed');
  assert.equal(formatDuration(0), 'Thời gian thực hiện: 00 giờ 00 phút 00 giây');
  assert.equal(formatDuration(125000), 'Thời gian thực hiện: 00 giờ 02 phút 05 giây');
  assert.equal(formatDuration(3661000), 'Thời gian thực hiện: 01 giờ 01 phút 01 giây');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fb-timer-'));
  try {
    startTimer(dir, 1000);
    assert.equal(finishTimer(dir, 9000), 'Thời gian thực hiện: 00 giờ 00 phút 08 giây');
    assert.equal(fs.existsSync(path.join(dir, '.run-timer.json')), false);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('bundled OpenCode commands install idempotently into a target commands directory', () => {
  const {installCommands, globalCommandsDir, projectCommandsDir} = require('../scripts/install-commands');
  const source = path.join(root, 'commands');
  const names = fs.readdirSync(source).filter(name => name.endsWith('.md')).sort();
  assert.deepEqual(names, ['auto-update-link.md', 'help.md', 'link-profile.md', 'set-username.md', 'setting.md', 'stats-fanpage.md', 'tool-mate.md']);
  for (const name of names) {
    const body = fs.readFileSync(path.join(source, name), 'utf8');
    const command = name.replace(/\.md$/, '');
    assert.match(body, /^---\n[\s\S]*description:.*\(fb-tool\)/);
    const lines = body.split('\n').filter(line => line.trim() !== '');
    assert.equal(lines[lines.length - 1], '/' + command + ' $ARGUMENTS');
    assert.ok(body.length < 260, 'command template stays short');
  }
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fb-commands-'));
  try {
    const first = installCommands(path.join(dir, '.opencode', 'commands'));
    assert.equal(first.updated.length, names.length);
    assert.equal(first.unchanged.length, 0);
    const second = installCommands(path.join(dir, '.opencode', 'commands'));
    assert.equal(second.updated.length, 0);
    assert.equal(second.unchanged.length, names.length);
    assert.equal(projectCommandsDir(dir), path.join(dir, '.opencode', 'commands'));
    assert.equal(globalCommandsDir({XDG_CONFIG_HOME: path.join(dir, 'cfg')}), path.join(dir, 'cfg', 'opencode', 'commands'));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('bootstrap checks Node, installs commands globally, probes the site and keeps MCP optional', async () => {
  const {bootstrap, MIN_NODE_MAJOR} = require('../scripts/bootstrap');
  assert.ok(MIN_NODE_MAJOR >= 18);
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fb-boot-'));
  const stubMcp = () => ({status: 'no-exe', server: 'matelogin-mcp', message: 'skipped'});
  try {
    const result = await bootstrap({projectDir: dir, env: {XDG_CONFIG_HOME: path.join(dir, 'cfg')}, checkSite: async () => true, ensureMcp: stubMcp});
    assert.equal(result.nodeOk, true);
    assert.equal(result.commandsScope, 'global');
    assert.equal(result.commands.updated.length, 7);
    assert.equal(result.siteOk, true);
    assert.equal(result.mcp.status, 'no-exe');
    assert.ok(fs.existsSync(path.join(dir, 'cfg', 'opencode', 'commands', 'stats-fanpage.md')));
    assert.ok(fs.existsSync(path.join(dir, 'cfg', 'opencode', 'commands', 'tool-mate.md')));
    const second = await bootstrap({projectDir: dir, env: {XDG_CONFIG_HOME: path.join(dir, 'cfg')}, checkSite: async () => true, ensureMcp: stubMcp});
    assert.equal(second.commands.updated.length, 0);
    assert.equal(second.commands.unchanged.length, 7);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('matelogin MCP config is added once and preserves other servers', () => {
  const {withMateloginServer, ensureMateloginConfig, candidateExecutables} = require('../scripts/matelogin-mcp');
  const base = {mcp: {servers: {browse: {type: 'local', command: ['browse.exe', 'mcp']}}}, theme: 'dark'};
  const added = withMateloginServer(base, 'C:\\Tools\\MateLogin.exe');
  assert.equal(added.changed, true);
  assert.deepEqual(added.config.mcp.servers['matelogin-mcp'], {type: 'local', command: ['C:\\Tools\\MateLogin.exe', '--mcp']});
  assert.deepEqual(added.config.mcp.servers.browse, base.mcp.servers.browse);
  assert.equal(added.config.theme, 'dark');
  const again = withMateloginServer(added.config, 'C:\\Other\\MateLogin.exe');
  assert.equal(again.changed, false);
  assert.equal(again.config.mcp.servers['matelogin-mcp'].command[0], 'C:\\Tools\\MateLogin.exe');

  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fb-mcp-'));
  try {
    const env = {XDG_CONFIG_HOME: path.join(dir, 'cfg'), LOCALAPPDATA: path.join(dir, 'appdata')};
    const missing = ensureMateloginConfig({env, platform: 'win32', search: () => null});
    assert.equal(missing.status, 'no-exe');
    const exe = path.join(dir, 'MateLogin.exe');
    const first = ensureMateloginConfig({env, platform: 'win32', search: () => exe});
    assert.equal(first.status, 'added');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'cfg', 'opencode', 'opencode.json'), 'utf8'));
    assert.deepEqual(saved.mcp.servers['matelogin-mcp'], {type: 'local', command: [exe, '--mcp']});
    const second = ensureMateloginConfig({env, platform: 'win32', search: () => exe});
    assert.equal(second.status, 'already');
    assert.ok(candidateExecutables({LOCALAPPDATA: 'C:\\L'}, 'win32').some(p => p.endsWith('MateLogin.exe')));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('conversation directory is scoped to the OpenCode session', () => {
  const {conversationDir} = require('../scripts/conversation-dir');
  const base = path.join(__dirname, 'demo-project');
  assert.equal(conversationDir(base, ''), path.resolve(base));
  assert.equal(conversationDir(base, 'short'), path.resolve(base));
  assert.equal(conversationDir(base, 'ses_abc12345'), path.join(path.resolve(base), '.opencode', 'fb-tool', 'conversations', 'ses_abc12345'));
  assert.ok(skill.includes('conversation-dir.js'));
});
