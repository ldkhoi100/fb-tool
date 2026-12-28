'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function sourceDir() {
  return path.join(__dirname, '..', 'commands');
}

function globalCommandsDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'opencode', 'commands');
}

function projectCommandsDir(projectDir) {
  return path.join(path.resolve(projectDir || process.cwd()), '.opencode', 'commands');
}

function installCommands(targetDir) {
  const source = sourceDir();
  fs.mkdirSync(targetDir, {recursive: true});
  const updated = [];
  const unchanged = [];
  const names = fs.readdirSync(source).filter(file => file.endsWith('.md')).sort();
  for (const name of names) {
    const from = path.join(source, name);
    const to = path.join(targetDir, name);
    const next = fs.readFileSync(from, 'utf8');
    let current = null;
    try { current = fs.readFileSync(to, 'utf8'); } catch { current = null; }
    if (current === next) { unchanged.push(name); continue; }
    fs.writeFileSync(to, next);
    updated.push(name);
  }
  return {target: targetDir, installed: [...updated, ...unchanged], updated, unchanged};
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const global = args.includes('--global');
  const positional = args.find(arg => !arg.startsWith('--'));
  const target = global ? globalCommandsDir() : projectCommandsDir(positional);
  const result = installCommands(target);
  process.stdout.write('OpenCode commands at ' + result.target + ': ' + result.updated.length + ' updated, ' + result.unchanged.length + ' unchanged\n');
}

module.exports = {installCommands, globalCommandsDir, projectCommandsDir};
