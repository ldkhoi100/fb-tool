'use strict';

const {installCommands, globalCommandsDir, projectCommandsDir} = require('./install-commands');
const {site: SITE} = require('../config/fbtool.json');

const MIN_NODE_MAJOR = 18;

async function siteReachable(site = SITE, timeoutMs = 10000) {
  try {
    const url = new URL('/api/settings.php?profile=check', site);
    const response = await fetch(url, {headers: {'X-FB-Profile-Key': '0'.repeat(64)}, signal: AbortSignal.timeout(timeoutMs)});
    return response.status === 403 || response.status === 200;
  } catch {
    return false;
  }
}

async function bootstrap({projectDir = process.cwd(), env = process.env, checkSite = siteReachable} = {}) {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const result = {node: process.versions.node, nodeOk: nodeMajor >= MIN_NODE_MAJOR, commands: null, commandsScope: null, site: SITE, siteOk: false};
  try {
    result.commands = installCommands(globalCommandsDir(env));
    result.commandsScope = 'global';
  } catch {
    result.commands = installCommands(projectCommandsDir(projectDir));
    result.commandsScope = 'project';
  }
  result.siteOk = await checkSite();
  return result;
}

if (require.main === module) {
  bootstrap().then(result => {
    const lines = [
      'Node ' + result.node + (result.nodeOk ? ' OK' : ' — cần Node ' + MIN_NODE_MAJOR + ' trở lên'),
      'Slash commands (' + result.commandsScope + '): ' + result.commands.updated.length + ' updated, ' + result.commands.unchanged.length + ' unchanged → ' + result.commands.target,
      'fbtool.site: ' + (result.siteOk ? 'reachable' : 'UNREACHABLE'),
    ];
    process.stdout.write(lines.join('\n') + '\n');
    if (!result.nodeOk) process.exitCode = 1;
  }).catch(error => {
    process.stderr.write('bootstrap failed: ' + error.message + '\n');
    process.exit(1);
  });
}

module.exports = {bootstrap, siteReachable, MIN_NODE_MAJOR};
