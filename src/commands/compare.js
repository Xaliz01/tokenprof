'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath } = require('../lib/workspace');
const { readEvents, groupSessions, findSession } = require('../lib/storage');
const { analyzeSession, compareSessions } = require('../lib/analyze');
const { formatCompare } = require('../lib/format');
const { createRedactor } = require('../lib/redact');

async function compareCommand(args) {
  const aId = args.sessionA || args._[0];
  const bId = args.sessionB || args._[1];
  if (!aId || !bId) {
    throw new Error('Usage: tokenprof compare <sessionA> <sessionB> [--md] [--redact] [--json]');
  }

  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const sessions = groupSessions(readEvents(workspaceRoot));
  const sessionA = findSession(sessions, aId);
  const sessionB = findSession(sessions, bId);

  if (!sessionA) throw new Error(`Session not found: ${aId}`);
  if (!sessionB) throw new Error(`Session not found: ${bId}`);

  let analysisA = analyzeSession(sessionA, { workspaceRoot });
  let analysisB = analyzeSession(sessionB, { workspaceRoot });

  if (args.redact) {
    const repoName = path.basename(workspaceRoot);
    const redactor = createRedactor({ repoName });
    for (const s of [sessionA, sessionB]) {
      for (const e of s.events) {
        if (e.path) redactor.redactPath(toRepoRelativePath(e.path, workspaceRoot));
        if (e.pattern) redactor.redactGrep(e.pattern);
        if (e.command) redactor.redactShell(e.command);
      }
    }
    analysisA = redactor.redactObject(analysisA);
    analysisB = redactor.redactObject(analysisB);
  }

  const comparison = compareSessions(analysisA, analysisB);
  const out = formatCompare(comparison, { md: args.md, json: args.json });
  process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
}

module.exports = { compareCommand };
