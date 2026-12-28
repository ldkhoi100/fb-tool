'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER_NAME = 'matelogin-mcp';

function configPaths(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const dir = path.join(base, 'opencode');
  return {json: path.join(dir, 'opencode.json'), jsonc: path.join(dir, 'opencode.jsonc')};
}

function candidateExecutables(env = process.env, platform = process.platform) {
  const list = [];
  if (env.MATELOGIN_PATH) list.push(env.MATELOGIN_PATH);
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) list.push(path.join(env.LOCALAPPDATA, 'Programs', 'MateLogin', 'MateLogin.exe'));
    if (env.ProgramFiles) list.push(path.join(env.ProgramFiles, 'MateLogin', 'MateLogin.exe'));
    if (env['ProgramFiles(x86)']) list.push(path.join(env['ProgramFiles(x86)'], 'MateLogin', 'MateLogin.exe'));
  } else if (platform === 'darwin') {
    list.push('/Applications/MateLogin.app/Contents/MacOS/MateLogin');
    list.push(path.join(os.homedir(), 'Applications', 'MateLogin.app', 'Contents', 'MacOS', 'MateLogin'));
  } else {
    list.push('/opt/MateLogin/matelogin', '/usr/bin/matelogin', path.join(os.homedir(), '.local', 'bin', 'matelogin'));
  }
  return list;
}

function findMateLogin({env = process.env, platform = process.platform, exists = fs.existsSync} = {}) {
  for (const candidate of candidateExecutables(env, platform)) {
    try { if (candidate && exists(candidate)) return candidate; } catch { /* keep looking */ }
  }
  return null;
}

function withMateloginServer(config, exePath) {
  const next = config && typeof config === 'object' && !Array.isArray(config) ? JSON.parse(JSON.stringify(config)) : {};
  if (!next.mcp || typeof next.mcp !== 'object' || Array.isArray(next.mcp)) next.mcp = {};
  if (!next.mcp.servers || typeof next.mcp.servers !== 'object' || Array.isArray(next.mcp.servers)) next.mcp.servers = {};
  const existing = next.mcp.servers[SERVER_NAME];
  if (existing && typeof existing === 'object' && Array.isArray(existing.command) && typeof existing.command[0] === 'string' && existing.command[0].trim() !== '') {
    return {config: next, changed: false};
  }
  next.mcp.servers[SERVER_NAME] = {type: 'local', command: [exePath, '--mcp']};
  return {config: next, changed: true};
}

function ensureMateloginConfig({env = process.env, platform = process.platform, exePath, search = findMateLogin, exists = fs.existsSync} = {}) {
  const paths = configPaths(env);
  const result = {status: 'unchanged', server: SERVER_NAME, configPath: null, exePath: null, message: ''};
  const resolvedExe = exePath === undefined ? search({env, platform, exists}) : exePath;
  if (!resolvedExe) {
    result.status = 'no-exe';
    result.message = 'MateLogin chưa được cài (không tìm thấy MateLogin.exe) — bỏ qua MCP, skill vẫn chạy bình thường.';
    return result;
  }
  result.exePath = resolvedExe;
  let file = null;
  if (exists(paths.json)) file = paths.json;
  else if (exists(paths.jsonc)) file = paths.jsonc;
  else file = paths.json;
  result.configPath = file;
  let config = {};
  if (exists(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    try {
      config = JSON.parse(raw);
    } catch {
      result.status = 'unreadable';
      result.message = 'Không đọc được ' + file + ' (có thể là JSONC có chú thích) — không tự sửa. Thêm tay: mcp.servers.' + SERVER_NAME + ' = {type:"local", command:["' + resolvedExe + '","--mcp"]}.';
      return result;
    }
    if (config && typeof config !== 'object' || Array.isArray(config)) config = {};
    const existing = config?.mcp?.servers?.[SERVER_NAME];
    if (existing && Array.isArray(existing.command) && typeof existing.command[0] === 'string' && existing.command[0].trim() !== '') {
      result.status = 'already';
      result.message = 'matelogin-mcp đã có trong ' + file + '.';
      return result;
    }
  }
  const merged = withMateloginServer(config, resolvedExe);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(merged.config, null, 2) + '\n');
  result.status = 'added';
  result.message = 'Đã thêm matelogin-mcp vào ' + file + ' (command: ' + resolvedExe + ' --mcp). Nếu tool chưa xuất hiện, dùng /mcps hoặc /reload.';
  return result;
}

if (require.main === module) {
  const result = ensureMateloginConfig();
  process.stdout.write('MateLogin MCP [' + result.status + ']: ' + result.message + '\n');
}

module.exports = {SERVER_NAME, configPaths, candidateExecutables, findMateLogin, withMateloginServer, ensureMateloginConfig};
