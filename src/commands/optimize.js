'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildOptimizeData, formatOptimize } = require('../lib/optimize');
const { copyToClipboard } = require('../lib/clipboard');
const { resolveOutputTarget, writeCommandOutput } = require('../lib/output');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { readEvents, groupSessions, recentSessions } = require('../lib/storage');
const { discoverProjectConventions } = require('../lib/project-conventions');
const { readBenchConfig } = require('../lib/bench');
const { checkProposedRule, checkExistingRule, formatRuleCheck } = require('../lib/rule-check');
const { buildOptimizeVerdict, formatOptimizeVerdict } = require('../lib/optimize-verdict');

function loadBenchTaskIds(workspaceRoot) {
  try {
    const config = readBenchConfig(workspaceRoot);
    return (config?.tasks || []).map((task) => task && task.id).filter(Boolean);
  } catch {
    return [];
  }
}

async function checkRuleCommand(args, workspaceRoot) {
  if (!args.checkRule || args.checkRule === true) {
    throw new Error('Usage: tokenprof optimize --check-rule <path>');
  }
  const rulePath = path.resolve(args.cwd || process.cwd(), args.checkRule);
  if (!fs.existsSync(rulePath)) {
    throw new Error(`Rule file not found: ${args.checkRule}`);
  }
  const text = fs.readFileSync(rulePath, 'utf8');
  const sessions = recentSessions(groupSessions(readEvents(workspaceRoot)), args.last ?? 10);
  const conventions = discoverProjectConventions(workspaceRoot, {
    sessions,
    benchTasks: loadBenchTaskIds(workspaceRoot),
  });
  const result = args.existing ? checkExistingRule(text) : checkProposedRule(text, conventions);
  const out = args.json ? JSON.stringify(result, null, 2) : formatRuleCheck(result);
  process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  if (!result.ok) process.exitCode = 1;
}

async function verdictCommand(args) {
  const before = args._[0];
  const after = args._[1];
  if (!before || !after) {
    throw new Error('Usage: tokenprof optimize --verdict <before> <after> [--task <id>] [--json]');
  }
  const verdict = buildOptimizeVerdict({
    cwd: args.cwd,
    root: args.root,
    before,
    after,
    task: args.task || null,
  });
  const out = formatOptimizeVerdict(verdict, { json: Boolean(args.json) });
  process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  if (verdict.status === 'no_gain') process.exitCode = 2;
  else if (verdict.status !== 'gain') process.exitCode = 1;
}

async function optimizeCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd, root: args.root });

  if (args.checkRule && args.verdict) {
    throw new Error('Use either --check-rule or --verdict, not both.');
  }
  if (args.checkRule) {
    return checkRuleCommand(args, workspaceRoot);
  }
  if (args.verdict) {
    return verdictCommand(args);
  }

  const sessionId = args.session || args.sessionId || args._[0] || null;

  const result = buildOptimizeData({
    cwd: args.cwd,
    root: args.root,
    file: args.file || null,
    last: args.last ?? 10,
    session: sessionId,
    redact: Boolean(args.redact),
  });

  const target = resolveOutputTarget(args, { command: 'optimize', workspaceRoot });
  // optimize is Markdown-first; --json still supported for machine use.
  const out = formatOptimize(result, {
    md: target.md || !target.json,
    json: target.json,
  });

  if (args.copy) {
    const copied = copyToClipboard(result.prompt || out);
    process.stderr.write(`Copied optimization prompt to clipboard via ${copied.tool}\n`);
  }

  if (target.outPath) {
    writeCommandOutput(target.outPath, out, 'optimize');
  } else if (!args.copy || args.json || args.md) {
    // Always print unless the user only asked to --copy (still print by default for piping).
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  } else {
    // --copy without --out: still print so the prompt is visible / pipeable.
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  }
}

module.exports = { optimizeCommand };
