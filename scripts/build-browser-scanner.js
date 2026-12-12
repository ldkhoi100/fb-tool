'use strict';

const {writeFileSync} = require('node:fs');
const {rules, gridSnapshotAction} = require('./report-rules');
const {selectGridCards} = require('./page-grid-rules');
const {createGridScanner} = require('./grid-scan-runtime');
const {createStatsActionPacer, createStatsTabPacer, createStatsPacerController} = require('./stats-pacing');
const adapters = require('./grid-browser-adapter');
const {readConfirmedPageName} = require('./read-page-name');

function buildBrowserScanner() {
  const factories = [gridSnapshotAction, selectGridCards, createGridScanner, createStatsActionPacer, createStatsTabPacer, createStatsPacerController, readConfirmedPageName, ...Object.values(adapters)];
  // Build an orchestration module from the same functions used by Node. The
  // scan helpers use these config names. No source string is sent to the DOM.
  return [
    `const rules = Object.freeze(${JSON.stringify(rules)});`,
    'const RULES = rules;',
    ...factories.map(factory => Function.prototype.toString.call(factory)),
    'const {scanGridPage, runGridQueue} = createGridScanner({rules, selectCards: selectGridCards, snapshotAction: gridSnapshotAction});',
    `export {rules, createGridScanner, scanGridPage, runGridQueue, createStatsActionPacer, createStatsTabPacer, createStatsPacerController, readConfirmedPageName, ${Object.keys(adapters).join(', ')}};`,
    ''
  ].join('\n\n');
}

if (require.main === module) {
  const [target, ...extra] = process.argv.slice(2);
  if (!target || extra.length) {
    console.error('Usage: node scripts/build-browser-scanner.js OUTPUT.mjs | --data-url');
    process.exitCode = 1;
  } else {
    const source = buildBrowserScanner();
    if (target === '--data-url') process.stdout.write(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}\n`);
    else writeFileSync(target, source, 'utf8');
  }
}

module.exports = {buildBrowserScanner};
