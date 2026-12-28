'use strict';

// Loaded only with `node --require local-preload.js <target-script>` after maybeReexec detected
// machine-local overrides for that script. Only the target script is transformed.
const Module = require('node:module');
const path = require('node:path');
const {renderSource} = require('./local-overrides');

const target = path.resolve(process.argv[1] || '');
const skillRoot = path.resolve(__dirname, '..');
const originalCompile = Module.prototype._compile;

Module.prototype._compile = function compileWithLocalOverrides(content, filename) {
  if (path.resolve(filename) === target) {
    try {
      const rel = path.relative(skillRoot, target).split(path.sep).join('/');
      const rendered = renderSource(rel, {env: process.env, base: content});
      for (const warning of rendered.warnings) process.stderr.write('[fb-tool local-overrides] ' + warning + '\n');
      if (rendered.ok || rendered.fromLocalReplacement) content = rendered.source;
    } catch (error) {
      process.stderr.write('[fb-tool local-overrides] ' + String(error && error.message || error) + '\n');
    }
  }
  return originalCompile.call(this, content, filename);
};
