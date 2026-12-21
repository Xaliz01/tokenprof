'use strict';

const { resolveWorkspaceRoot } = require('./workspace');
const { readEvents, groupSessions, findSession } = require('./storage');
const { readEventsFromFile, resolveSessionsFile } = require('./ui-data');
const { analyzeSession, compareSessions } = require('./analyze');
const { sessionOutcome } = require('./annotations');
const { readBenchRuns, summarizeBench } = require('./bench');
const { formatCost } = require('./pricing');

function metricRow(comparison, key) {
  return (comparison.rows || []).find((row) => row.key === key) || null;
}

function driverDropped(before, after) {
  return Number(after) < Number(before);
}

/**
 * Success-gated verdict for the optimize loop.
 * A cheaper failed run is never treated as a gain.
 */
function buildOptimizeVerdict(options = {}) {
  const workspaceRoot = resolveWorkspaceRoot({
    cwd: options.cwd,
    root: options.root,
  });
  const sessionsFile = resolveSessionsFile(workspaceRoot, options.file);
  const events = options.file ? readEventsFromFile(sessionsFile) : readEvents(workspaceRoot);
  const sessions = groupSessions(events);
  const before = findSession(sessions, options.before);
  const after = findSession(sessions, options.after);
  if (!before) {
    const err = new Error(`Session not found: ${options.before}`);
    err.code = 'SESSION_NOT_FOUND';
    throw err;
  }
  if (!after) {
    const err = new Error(`Session not found: ${options.after}`);
    err.code = 'SESSION_NOT_FOUND';
    throw err;
  }

  const outcomeBefore = sessionOutcome(workspaceRoot, before.session_id);
  const outcomeAfter = sessionOutcome(workspaceRoot, after.session_id);
  const taskId = options.task || outcomeBefore.task_id || outcomeAfter.task_id || null;

  const analysisBefore = analyzeSession(before, { workspaceRoot });
  const analysisAfter = analyzeSession(after, { workspaceRoot });
  const comparison = compareSessions(analysisBefore, analysisAfter);

  const reasons = [];
  if (outcomeBefore.success !== true || outcomeAfter.success !== true) {
    reasons.push('Both sessions must be marked successful before a gain can be claimed.');
  }
  if (taskId && (outcomeBefore.task_id !== taskId || outcomeAfter.task_id !== taskId)) {
    reasons.push(`Both sessions must be marked with --task ${taskId}.`);
  }
  if (
    outcomeBefore.task_id &&
    outcomeAfter.task_id &&
    outcomeBefore.task_id !== outcomeAfter.task_id
  ) {
    reasons.push(
      `Sessions belong to different tasks (${outcomeBefore.task_id} vs ${outcomeAfter.task_id}).`
    );
  }

  const shellBefore = analysisBefore.largest_shell_output || 0;
  const shellAfter = analysisAfter.largest_shell_output || 0;
  const readsBefore = (analysisBefore.hottest_files || [])[0]?.read_count || 0;
  const readsAfter = (analysisAfter.hottest_files || [])[0]?.read_count || 0;
  const exploreBefore = analysisBefore.exploration?.before_pct || 0;
  const exploreAfter = analysisAfter.exploration?.before_pct || 0;
  const costBefore = analysisBefore.estimated_cost || 0;
  const costAfter = analysisAfter.estimated_cost || 0;

  const drivers = [
    {
      name: 'largest_shell_output',
      before: shellBefore,
      after: shellAfter,
      dropped: driverDropped(shellBefore, shellAfter),
    },
    {
      name: 'hottest_reads',
      before: readsBefore,
      after: readsAfter,
      dropped: driverDropped(readsBefore, readsAfter),
    },
    {
      name: 'exploration_before_pct',
      before: exploreBefore,
      after: exploreAfter,
      dropped: driverDropped(exploreBefore, exploreAfter),
    },
  ];
  const topDropped = drivers.some((d) => d.dropped && d.before > 0);
  const costDropped = costAfter < costBefore;

  let status = 'gain';
  if (reasons.length) status = 'invalid';
  else if (!topDropped && !costDropped) status = 'no_gain';

  const bench = summarizeBench(readBenchRuns(workspaceRoot));

  return {
    status,
    task_id: taskId,
    before: {
      session_id: before.session_id,
      success: outcomeBefore.success,
      task_id: outcomeBefore.task_id,
    },
    after: {
      session_id: after.session_id,
      success: outcomeAfter.success,
      task_id: outcomeAfter.task_id,
    },
    drivers,
    cost: { before: costBefore, after: costAfter, dropped: costDropped },
    comparison,
    bench,
    reasons,
    shell_row: metricRow(comparison, 'largest_shell'),
  };
}

function formatOptimizeVerdict(verdict, options = {}) {
  if (options.json) return JSON.stringify(verdict, null, 2);

  const lines = ['tokenprof optimize verdict', ''];
  lines.push(
    `Before: ${verdict.before.session_id}  success=${verdict.before.success === true}`
  );
  lines.push(`After:  ${verdict.after.session_id}  success=${verdict.after.success === true}`);
  if (verdict.task_id) lines.push(`Task: ${verdict.task_id}`);
  lines.push('');
  for (const driver of verdict.drivers) {
    lines.push(`${driver.name}: ${driver.before} → ${driver.after}${driver.dropped ? ' (down)' : ''}`);
  }
  lines.push(
    `estimated_cost: ${formatCost(verdict.cost.before)} → ${formatCost(verdict.cost.after)}${
      verdict.cost.dropped ? ' (down)' : ''
    }`
  );

  const comparable = (verdict.bench?.tasks || []).filter((task) => task.comparable);
  if (comparable.length) {
    lines.push('');
    lines.push('Bench:');
    for (const task of comparable) {
      const sign = task.cost_delta_pct > 0 ? '+' : '';
      lines.push(
        `- ${task.task_id}: ${formatCost(task.baseline_cost)} → ${formatCost(task.latest_cost)} (${sign}${task.cost_delta_pct}%)`
      );
    }
  }

  lines.push('');
  if (verdict.status === 'gain') {
    lines.push('Verdict: GAIN — top waste driver or cost dropped, and both tasks succeeded.');
  } else if (verdict.status === 'no_gain') {
    lines.push('Verdict: NO GAIN — both tasks succeeded, but the top waste driver and cost did not drop.');
  } else {
    lines.push('Verdict: INVALID — a cheaper failed or unmarked run is not a win.');
    for (const reason of verdict.reasons) lines.push(`- ${reason}`);
  }
  return lines.join('\n');
}

module.exports = {
  buildOptimizeVerdict,
  formatOptimizeVerdict,
};
