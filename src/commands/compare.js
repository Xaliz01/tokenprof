'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath } = require('../lib/workspace');
const { loadSessions, findSession } = require('../lib/storage');
const { analyzeSession, compareSessions } = require('../lib/analyze');
const { formatCompare } = require('../lib/format');
const { createRedactor } = require('../lib/redact');
const { resolveOutputTarget, writeCommandOutput } = require('../lib/output');
const { sessionOutcome } = require('../lib/annotations');

async function compareCommand(args) {
  const aId = args.sessionA || args._[0];
  const bId = args.sessionB || args._[1];
  if (!aId || !bId) {
    throw new Error(
      'Usage: tokenprof compare <sessionA> <sessionB> [--md] [--redact] [--json] [-o|--out [path]]'
    );
  }

  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const sessions = loadSessions(workspaceRoot);
  const sessionA = findSession(sessions, aId);
  const sessionB = findSession(sessions, bId);

  if (!sessionA) throw new Error(`Session not found: ${aId}`);
  if (!sessionB) throw new Error(`Session not found: ${bId}`);

  const outcomeA = sessionOutcome(workspaceRoot, sessionA.session_id);
  const outcomeB = sessionOutcome(workspaceRoot, sessionB.session_id);
  if (args.task) {
    if (outcomeA.task_id !== args.task || outcomeB.task_id !== args.task) {
      throw new Error(
        `Both sessions must be marked with --task ${args.task} before a task comparison.`
      );
    }
  }
  if (args.requireSuccess) {
    if (outcomeA.success !== true || outcomeB.success !== true) {
      throw new Error(
        'compare --require-success needs both sessions marked successful. Failed or unmarked runs are excluded.'
      );
    }
    if (outcomeA.task_id && outcomeB.task_id && outcomeA.task_id !== outcomeB.task_id) {
      throw new Error(
        `Sessions belong to different tasks (${outcomeA.task_id} vs ${outcomeB.task_id}).`
      );
    }
  }

  let analysisA = analyzeSession(sessionA, { workspaceRoot, excludeModels: args.excludeModels || [] });
  let analysisB = analyzeSession(sessionB, { workspaceRoot, excludeModels: args.excludeModels || [] });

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
  comparison.task_id = outcomeA.task_id || outcomeB.task_id || null;
  comparison.success_a = outcomeA.success;
  comparison.success_b = outcomeB.success;
  comparison.require_success = Boolean(args.requireSuccess);
  const target = resolveOutputTarget(args, { command: 'compare', workspaceRoot });
  const out = formatCompare(comparison, { md: target.md, json: target.json });
  if (target.outPath) {
    writeCommandOutput(target.outPath, out, 'compare');
  } else {
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  }
}

module.exports = { compareCommand };
