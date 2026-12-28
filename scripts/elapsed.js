'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const fs = require('node:fs');
const path = require('node:path');

const TIMER_NAME = '.run-timer.json';

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return 'Thời gian thực hiện: ' + pad(hours) + ' giờ ' + pad(minutes) + ' phút ' + pad(seconds) + ' giây';
}

function timerPath(conversation) {
  return path.join(path.resolve(conversation), TIMER_NAME);
}

function startTimer(conversation, now = Date.now()) {
  const file = timerPath(conversation);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({startedAt: now}));
  return now;
}

function finishTimer(conversation, now = Date.now()) {
  const file = timerPath(conversation);
  let startedAt = now;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Number.isFinite(data.startedAt)) startedAt = data.startedAt;
    fs.rmSync(file, {force: true});
  } catch {
    startedAt = now;
  }
  return formatDuration(now - startedAt);
}

function peekTimer(conversation, now = Date.now()) {
  try {
    const data = JSON.parse(fs.readFileSync(timerPath(conversation), 'utf8'));
    if (Number.isFinite(data.startedAt)) return formatDuration(now - data.startedAt);
  } catch {
    /* no timer running */
  }
  return null;
}

if (require.main === module) {
  const [action, conversation] = process.argv.slice(2);
  if (!action || !conversation || !['start', 'finish', 'status'].includes(action)) {
    console.error('Usage: node scripts/elapsed.js <start|finish|status> CONVERSATION_DIRECTORY');
    process.exit(2);
  }
  if (action === 'start') {
    startTimer(conversation);
    process.stdout.write('timer started\n');
  } else if (action === 'finish') {
    process.stdout.write(finishTimer(conversation) + '\n');
  } else {
    process.stdout.write((peekTimer(conversation) || 'no timer running') + '\n');
  }
}

module.exports = {formatDuration, startTimer, finishTimer, peekTimer};
