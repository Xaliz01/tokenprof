'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath } = require('../lib/workspace');
const { readEvents, groupLinkedSessions, findSession } = require('../lib/storage');
const { analyzeSession } = require('../lib/analyze');
const { formatInspect } = require('../lib/format');
const { createRedactor } = require('../lib/redact');
const { resolveOutputTarget, writeCommandOutput } = require('../lib/output');

async function inspectCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const events = readEvents(workspaceRoot);
  const sessions = groupLinkedSessions(events, workspaceRoot);
  const session = findSession(sessions, args.sessionId || args._[0]);

  if (!session) {
    throw new Error(
      args.sessionId
        ? `Session not found: ${args.sessionId}`
        : 'No sessions found. Install hooks with `tokenprof init` and run an agent session.'
    );
  }

  let analysis = analyzeSession(session, { workspaceRoot, excludeModels: args.excludeModels || [] });

  if (args.redact) {
    const repoName = path.basename(workspaceRoot);
    const redactor = createRedactor({ repoName });
    for (const e of session.events) {
      if (e.path) redactor.redactPath(toRepoRelativePath(e.path, workspaceRoot));
      if (e.pattern) redactor.redactGrep(e.pattern);
      if (e.command) redactor.redactShell(e.command);
    }
    for (const f of analysis.hottest_files) redactor.redactPath(f.path);
    for (const sh of analysis.verbose_shell) redactor.redactShell(sh.command);
    seedActorRedaction(redactor, analysis.subagents);
    analysis = redactor.redactObject(analysis);
    if (analysis.subagents && Array.isArray(analysis.subagents.children)) {
      analysis.subagents.children = analysis.subagents.children.map((child) => ({
        ...child,
        task: child.task ? redactor.redactText(String(child.task)) : child.task,
      }));
    }
  }

  const target = resolveOutputTarget(args, { command: 'inspect', workspaceRoot });
  const out = formatInspect(analysis, { md: target.md, json: target.json });
  if (target.outPath) {
    writeCommandOutput(target.outPath, out, 'inspect');
  } else {
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  }
}

function seedActorRedaction(redactor, subagents) {
  const actors = [];
  if (subagents && subagents.parent) actors.push(subagents.parent);
  for (const child of (subagents && subagents.children) || []) actors.push(child);
  for (const actor of actors) {
    for (const file of actor.hottest_files || []) {
      if (file.path) redactor.redactPath(file.path);
    }
    for (const shell of actor.verbose_shell || []) {
      if (shell.command) redactor.redactShell(shell.command);
    }
  }
}

module.exports = { inspectCommand };
