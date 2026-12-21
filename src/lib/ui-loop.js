'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveWorkspaceRoot } = require('./workspace');
const { readEvents, groupSessions, recentSessions } = require('./storage');
const { readEventsFromFile, resolveSessionsFile } = require('./ui-data');
const {
  discoverProjectConventions,
  redactProjectConventions,
} = require('./project-conventions');
const { readBenchConfig, readBenchRuns, summarizeBench } = require('./bench');
const { checkProposedRule } = require('./rule-check');

function loadBenchTaskIds(workspaceRoot) {
  try {
    const config = readBenchConfig(workspaceRoot);
    return (config?.tasks || []).map((task) => task && task.id).filter(Boolean);
  } catch {
    return [];
  }
}

function loadSessions(workspaceRoot, options) {
  const sessionsFile = resolveSessionsFile(workspaceRoot, options.file);
  const events = options.file ? readEventsFromFile(sessionsFile) : readEvents(workspaceRoot);
  return recentSessions(groupSessions(events), options.last ?? 50);
}

function isRuleFile(filePath) {
  return /^\.cursor\/rules\/.+\.(mdc|md)$/.test(String(filePath || ''));
}

/**
 * Compact loop payload for the local dashboard:
 * project conventions, quality checks on existing Cursor rules, and bench summary.
 */
function buildUiLoop(options = {}) {
  const workspaceRoot = resolveWorkspaceRoot({
    cwd: options.cwd,
    root: options.root,
  });
  const sessions = loadSessions(workspaceRoot, options);
  const discovered = discoverProjectConventions(workspaceRoot, {
    sessions,
    benchTasks: loadBenchTaskIds(workspaceRoot),
  });

  const ruleChecks = [];
  for (const file of discovered.existing_agent_files || []) {
    const rel = typeof file === 'string' ? file : file.path;
    if (!isRuleFile(rel)) continue;
    let text = '';
    try {
      text = fs.readFileSync(path.join(workspaceRoot, rel), 'utf8');
    } catch {
      continue;
    }
    const result = checkProposedRule(text, discovered);
    ruleChecks.push({
      path: rel,
      ok: result.ok,
      chars: result.chars,
      issues: result.issues,
    });
  }

  const bench = summarizeBench(readBenchRuns(workspaceRoot));
  const forceRedact = Boolean(options.redact);
  const wantRedact = forceRedact || Boolean(options.requestRedact);

  if (!wantRedact) {
    return {
      conventions: discovered,
      rule_checks: ruleChecks,
      bench,
    };
  }

  const { createRedactor } = require('./redact');
  const redactor = createRedactor({ repoName: path.basename(workspaceRoot) });
  for (const cmd of discovered.commands || []) {
    if (cmd.invoke) redactor.redactShell(cmd.invoke);
    if (cmd.runs) redactor.redactShell(cmd.runs);
  }
  for (const item of discovered.observed_commands || []) {
    if (item.command) redactor.redactShell(item.command);
  }

  return {
    conventions: redactProjectConventions(discovered, redactor),
    rule_checks: ruleChecks.map((check, i) => ({
      path: `agent-file-${i + 1}`,
      ok: check.ok,
      chars: check.chars,
      issues: check.issues,
    })),
    bench: {
      tasks: (bench.tasks || []).map((task, i) => ({
        ...task,
        task_id: `task-${i + 1}`,
      })),
    },
  };
}

module.exports = {
  buildUiLoop,
  isRuleFile,
};
