'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { moveSession } = require('../lib/move-session');

function moveSessionCommand(args) {
  const sessionId = args.sessionId || (args._ && args._[0]);
  const dest = args.to;
  if (!sessionId || !dest) {
    throw new Error('Usage: tokenprof move-session <session_id> --to <dir>');
  }
  const from = resolveWorkspaceRoot({ cwd: args.cwd, root: args.root });
  const result = moveSession(sessionId, from, path.resolve(dest));
  process.stdout.write(`Moved ${result.moved} event(s) for ${result.sessionId} to ${result.to}\n`);
}

module.exports = { moveSessionCommand };
