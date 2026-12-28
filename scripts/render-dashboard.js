#!/usr/bin/env node
'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('fs');
const path = require('path');
const {SCHEMA_NAME, normalizeDeltaTexts, sealState, validateState, toDashboard} = require('./state-lib');
const {rules} = require('./report-rules');

function buildHtml(input) {
  const normalized = normalizeDeltaTexts(input);
  const report = normalized && normalized.schema === SCHEMA_NAME ? toDashboard(validateState(sealState(normalized))) : normalized;
  return renderReport(report);
}

function renderReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('Report root must be an object');
  if (!report.meta || typeof report.meta !== 'object' || !Array.isArray(report.pages)) throw new Error('Report meta/pages are required');
  const template = fs.readFileSync(path.join(__dirname, '..', 'assets', 'fanpage-dashboard-template.html'), 'utf8');
  const token = '__FB_REPORT_DATA__';
  if (template.split(token).length - 1 !== 1) throw new Error(`Expected one ${token} token`);
  const runtimeToken = '__FB_DASHBOARD_RUNTIME__';
  if (template.split(runtimeToken).length - 1 !== 1) throw new Error(`Expected one ${runtimeToken} token`);
  const runtime = fs.readFileSync(path.join(__dirname, '..', 'assets', 'dashboard-runtime.js'), 'utf8');
  const escaped = JSON.stringify(report).replace(/[<>&\u2028\u2029]/g, character => ({
    '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029'
  }[character]));
  const html = template.replace(runtimeToken, runtime).replace(token, escaped);
  if (Buffer.byteLength(html, 'utf8') >= rules.htmlMaxBytes) throw new Error('Dashboard exceeds configured byte limit');
  return html;
}

if (require.main === module) {
  const [, , inputPath, outputPath] = process.argv;
  if (!inputPath || !outputPath) { console.error('Usage: node scripts/render-dashboard.js STATE_OR_REPORT_JSON OUTPUT_HTML'); process.exit(2); }
  try { fs.writeFileSync(outputPath, buildHtml(JSON.parse(fs.readFileSync(inputPath, 'utf8'))), 'utf8'); console.log(outputPath); }
  catch (error) { console.error(error.message); process.exit(1); }
}

function verifyHtmlState(state, html) {
  const match = html.match(/const report = (.*);\r?\n/);
  if (!match) throw new Error('HTML report data missing');
  const embedded = JSON.parse(match[1]);
  if (JSON.stringify(embedded) !== JSON.stringify(toDashboard(state))) throw new Error('JSON/HTML report data mismatch');
  if (embedded.warningThresholdViews !== rules.linkedWarningViewsExclusive) throw new Error('JSON/HTML default warning threshold mismatch');
  for (const page of embedded.pages) for (const reel of page.reels) {
    const expected = reel.linkedKind === 'linked' ? 'linked' : (typeof reel.viewsRaw === 'number' && reel.viewsRaw > embedded.warningThresholdViews ? 'warning' : 'unlinked');
    if (reel.linkedKind !== expected) throw new Error('JSON/HTML Linked classification mismatch');
  }
  return true;
}

function buildVerifiedHtml(state) {
  const html = renderReport(toDashboard(state));
  verifyHtmlState(state, html);
  return html;
}

module.exports = {buildHtml, buildVerifiedHtml, verifyHtmlState};
