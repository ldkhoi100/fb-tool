'use strict';

const fs = require('node:fs');
const path = require('node:path');

function installCommands(projectDir) {
  const source = path.join(__dirname, '..', 'commands');
  const target = path.join(path.resolve(projectDir), '.opencode', 'commands');
  fs.mkdirSync(target, {recursive: true});
  const installed = [];
  for (const name of fs.readdirSync(source).filter(file => file.endsWith('.md')).sort()) {
    fs.copyFileSync(path.join(source, name), path.join(target, name));
    installed.push(name);
  }
  return {target, installed};
}

if (require.main === module) {
  const projectDir = process.argv[2] || process.cwd();
  const {target, installed} = installCommands(projectDir);
  process.stdout.write('Installed ' + installed.length + ' OpenCode commands into ' + target + '\n');
}

module.exports = {installCommands};
