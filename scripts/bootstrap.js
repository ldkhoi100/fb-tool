'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const {installCommands, globalCommandsDir, projectCommandsDir} = require('./install-commands');
const {ensureMateloginConfig} = require('./matelogin-mcp');
const {ensureOpenCodeBrowserPermissions} = require('./facebook-permissions');
const {site: SITE} = require('../config/fbtool.json');

const MIN_NODE_MAJOR = 18;

async function siteReachable(site = SITE, timeoutMs = 10000) {
  try {
    const url = new URL('/api/settings.php?profile=check', site);
    const response = await fetch(url, {headers: {'X-FB-Profile-Key': '0'.repeat(64)}, signal: AbortSignal.timeout(timeoutMs)});
    return response.status >= 200 && response.status < 500;
  } catch {
    return false;
  }
}

async function bootstrap({projectDir = process.cwd(), env = process.env, checkSite = siteReachable, ensureMcp = ensureMateloginConfig, searchMcp = undefined} = {}) {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const result = {node: process.versions.node, nodeOk: nodeMajor >= MIN_NODE_MAJOR, commands: null, commandsScope: null, site: SITE, siteOk: false, mcp: null, browserPermissions: null};
  try {
    result.commands = installCommands(globalCommandsDir(env));
    result.commandsScope = 'global';
  } catch {
    result.commands = installCommands(projectCommandsDir(projectDir));
    result.commandsScope = 'project';
  }
  try {
    result.mcp = ensureMcp({env, search: searchMcp || require('./matelogin-mcp').findMateLogin});
  } catch (error) {
    result.mcp = {status: 'error', server: 'matelogin-mcp', message: 'Không cấu hình được MCP: ' + error.message + ' — skill vẫn chạy bình thường.'};
  }
  try {
    result.browserPermissions = ensureOpenCodeBrowserPermissions({env});
  } catch (error) {
    result.browserPermissions = {ok: false, skipped: 'error', message: String(error && error.message || error)};
  }
  result.siteOk = await checkSite();
  return result;
}

if (require.main === module) {
  const asJson = process.argv.includes('--json');
  bootstrap().then(result => {
    if (asJson) {
      process.stdout.write(JSON.stringify(result) + '\n');
    } else {
      const lines = [
        'Node ' + result.node + (result.nodeOk ? ' OK' : ' — cần Node ' + MIN_NODE_MAJOR + ' trở lên'),
        'Slash commands (' + result.commandsScope + '): ' + result.commands.updated.length + ' updated, ' + result.commands.unchanged.length + ' unchanged → ' + result.commands.target,
        'fbtool.site: ' + (result.siteOk ? 'reachable' : 'UNREACHABLE'),
        'MateLogin MCP [' + (result.mcp ? result.mcp.status : 'skipped') + ']: ' + (result.mcp ? result.mcp.message : ''),
        'Facebook notifications (OpenCode browser): ' + (result.browserPermissions && result.browserPermissions.ok ? (result.browserPermissions.updated ? 'saved allow (' + result.browserPermissions.updated + ')' : 'already allowed') : 'skipped'),
      ];
      process.stdout.write(lines.join('\n') + '\n');
    }
    if (!result.nodeOk) process.exitCode = 1;
  }).catch(error => {
    process.stderr.write('bootstrap failed: ' + error.message + '\n');
    process.exit(1);
  });
}

module.exports = {bootstrap, siteReachable, MIN_NODE_MAJOR};
