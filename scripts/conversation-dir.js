'use strict';
if (require.main === module) require('./local-overrides').maybeReexec(__filename);

const path = require('node:path');

const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;

function conversationDir(base = process.cwd(), sessionId = process.env.OPENCODE_SESSION_ID) {
  const root = path.resolve(base);
  if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) {
    return path.join(root, '.opencode', 'fb-tool', 'conversations', sessionId);
  }
  return root;
}

if (require.main === module) {
  const base = process.argv[2] ? process.argv[2] : process.cwd();
  process.stdout.write(conversationDir(base) + '\n');
}

module.exports = {conversationDir};
