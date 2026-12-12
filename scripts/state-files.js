'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {sealState, validateState} = require('./state-lib');

function versionBasePath(inputPath) {
  const {dir, name, ext} = path.parse(path.resolve(inputPath));
  return path.join(dir, name.replace(/_\d{10,}$/, '') + ext);
}

function jsonStateBasePath(inputPath) {
  const {dir, name, ext} = path.parse(versionBasePath(inputPath));
  if (ext !== '.json' && ext !== '.txt') throw new Error('State base path must use .json');
  return path.join(dir, name + '.json');
}

function versionedPath(basePath, timestamp) {
  const {dir, name, ext} = path.parse(basePath);
  return path.join(dir, `${name}_${timestamp}${ext}`);
}

function readPreparedState(basePath) {
  const manifest = path.join(path.dirname(basePath), 'profile-source.json');
  if (!fs.existsSync(manifest)) return undefined;

  const {baseRun} = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (baseRun === 'initial') return null;
  const state = validateState(JSON.parse(fs.readFileSync(basePath, 'utf8')));
  if (!state.current || state.integrity.runId !== baseRun) {
    throw new Error('Prepared profile report does not match its API baseline');
  }
  return state;
}

function readLatestState(inputPath) {
  const {dir, name} = path.parse(jsonStateBasePath(inputPath));
  if (!fs.existsSync(dir)) return null;

  const candidates = [];
  for (const filename of fs.readdirSync(dir)) {
    const {name: stem, ext} = path.parse(filename);
    if (ext !== '.json' && ext !== '.txt') continue;
    const suffix = stem.startsWith(name + '_') ? stem.slice(name.length + 1) : '';
    if (stem !== name && !/^\d+$/.test(suffix)) continue;
    candidates.push({filename, timestamp: suffix ? Number(suffix) : -1, isJson: ext === '.json'});
  }
  candidates.sort((left, right) => right.timestamp - left.timestamp || right.isJson - left.isJson);

  let firstError;
  for (const {filename} of candidates) {
    try {
      const filePath = path.join(dir, filename);
      const state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {path: filePath, state: validateState(sealState(state))};
    } catch (error) {
      firstError ||= error;
    }
  }
  if (firstError) throw firstError;
  return null;
}

module.exports = {jsonStateBasePath, versionBasePath, versionedPath, readLatestState, readPreparedState};
