'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

// Local scan output, never a finalized report. Use one writer per run.
const fs = require('node:fs');
const crypto = require('node:crypto');
const identity = page => typeof page === 'string' ? page : String(page?.pageId || page?.id || page?.url || '');
const encode = data => {
  const payload = JSON.stringify(data);
  return JSON.stringify({payload, sha256: crypto.createHash('sha256').update(payload).digest('hex')}) + '\n';
};
function readJournal(file, metadata) {
  const bytes = fs.readFileSync(file);
  const end = bytes.lastIndexOf(10) + 1;
  const records = bytes.subarray(0, end).toString('utf8').split('\n').filter(Boolean).map(line => {
    const item = JSON.parse(line);
    if (crypto.createHash('sha256').update(item.payload).digest('hex') !== item.sha256) throw new Error('Snapshot journal checksum mismatch');
    return JSON.parse(item.payload);
  });
  const header = records.shift();
  if (!header || header.type !== 'run') throw new Error('Missing snapshot run metadata');
  if (metadata && JSON.stringify(header.metadata) !== JSON.stringify(metadata)) throw new Error('Snapshot run metadata mismatch');
  const scope = header.metadata.scope;
  const latest = new Map();
  for (const record of records) {
    const result = record.result;
    if (record.type !== 'page' || !result || !scope.includes(identity(result.page))) throw new Error('Invalid Page snapshot');
    latest.set(identity(result.page), result);
  }
  return {metadata: header.metadata, validBytes: end, checkpoint: {scope, results: scope.filter(id => latest.has(id)).map(id => latest.get(id))}};
}
function createSnapshotJournal(file, metadata) {
  if (!metadata?.runKey || !metadata.command || !metadata.sourceRunId || !Array.isArray(metadata.scope) || new Set(metadata.scope).size !== metadata.scope.length) throw new Error('Pass fixed runKey, command, sourceRunId and unique scope');
  let handle;
  try {
    handle = fs.openSync(file, 'wx');
    fs.writeFileSync(handle, encode({type: 'run', metadata}));
    fs.fsyncSync(handle);
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  finally { if (handle !== undefined) fs.closeSync(handle); }
  const loaded = readJournal(file, metadata);
  // A torn final append was never acknowledged. Retain every complete record.
  if (fs.statSync(file).size !== loaded.validBytes) fs.truncateSync(file, loaded.validBytes);
  const scope = new Set(metadata.scope);
  return {
    checkpoint: loaded.checkpoint,
    mode: loaded.metadata.mode,
    append(results) {
      const list = Array.isArray(results) ? results : [results];
      for (const result of list) if (!scope.has(identity(result?.page)) || !['committed', 'skipped', 'deferred'].includes(result?.kind)) throw new Error('Invalid Page snapshot');
      if (!list.length) return;
      const fd = fs.openSync(file, 'a');
      try {
        fs.writeFileSync(fd, list.map(result => encode({type: 'page', result})).join(''));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
  };
}
function summarize(checkpoint) {
  const measured = checkpoint.results.filter(r => r.kind === 'committed' && !r.commitPending);
  const skipped = checkpoint.results.filter(r => r.kind === 'skipped');
  return {measured: measured.length, skipped: skipped.length, pending: checkpoint.scope.length - measured.length - skipped.length,
    viewsSubtotal: measured.reduce((sum, r) => sum + (r.cards || []).reduce((n, c) => n + c.views, 0), 0)};
}
if (require.main === module) {
  try {
    const file = process.argv[2];
    if (process.argv[3] === '--read') process.stdout.write(JSON.stringify(readJournal(file)) + '\n');
    else {
      const {metadata, results} = JSON.parse(fs.readFileSync(0, 'utf8'));
      createSnapshotJournal(file, metadata).append(results || []);
      process.stdout.write(JSON.stringify(summarize(readJournal(file).checkpoint)) + '\n');
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {createSnapshotJournal, readJournal, summarize};
