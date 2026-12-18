'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath } = require('../lib/workspace');
const { readEvents, groupSessions, recentSessions } = require('../lib/storage');
const { analyzeSession, adviseFromSessions } = require('../lib/analyze');
const { formatAdvise } = require('../lib/format');
const { createRedactor } = require('../lib/redact');
const { resolveOutputTarget, writeCommandOutput } = require('../lib/output');

async function adviseCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const sessions = recentSessions(groupSessions(readEvents(workspaceRoot)), args.last ?? 10);
  let analyses = sessions.map((s) => analyzeSession(s, { workspaceRoot }));

  const target = resolveOutputTarget(args, { command: 'advise', workspaceRoot });

  if (args.redact) {
    const repoName = path.basename(workspaceRoot);
    const redactor = createRedactor({ repoName });
    for (const s of sessions) {
      for (const e of s.events) {
        if (e.path) redactor.redactPath(toRepoRelativePath(e.path, workspaceRoot));
        if (e.pattern) redactor.redactGrep(e.pattern);
        if (e.command) redactor.redactShell(e.command);
      }
    }
    analyses = analyses.map((a) => redactor.redactObject(a));
    const advice = redactor.redactObject(adviseFromSessions(analyses));
    const out = formatAdvise(advice, { md: target.md, json: target.json });
    if (target.outPath) {
      writeCommandOutput(target.outPath, out, 'advise');
    } else {
      process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
    }
    return;
  }

  const advice = adviseFromSessions(analyses);
  const out = formatAdvise(advice, { md: target.md, json: target.json });
  if (target.outPath) {
    writeCommandOutput(target.outPath, out, 'advise');
  } else {
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  }
}

module.exports = { adviseCommand };
