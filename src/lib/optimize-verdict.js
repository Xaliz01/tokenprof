'use strict';

const { resolveWorkspaceRoot } = require('./workspace');
const { readEvents, groupLinkedSessions, findSession } = require('./storage');
const { readEventsFromFile, resolveSessionsFile } = require('./ui-data');
const {
  analyzeSession,
  compareSessions,
  adviseFromSessions,
  EXPLORATION_WASTE_MIN_CALLS,
  LARGE_PROMPT_TOKENS_PER_TURN,
  NO_WASTE_TITLE,
} = require('./analyze');
const { sessionOutcome } = require('./annotations');
const { readBenchRuns, summarizeBench } = require('./bench');
const { formatCost } = require('./pricing');

function metricRow(comparison, key) {
  return (comparison.rows || []).find((row) => row.key === key) || null;
}

function hottestRereadCount(analysis) {
  let max = 0;
  for (const file of analysis?.hottest_files || []) {
    const reads = Number(file.read_count) || 0;
    if (reads < 2 || file.outside_repo) continue;
    if (reads > max) max = reads;
  }
  return max;
}

function driverDropped(before, after) {
  return Number(after) < Number(before);
}

function topDriverKind(analysis) {
  const advice = adviseFromSessions([analysis]);
  const top = (advice.bottlenecks || []).find((b) => b && b.title !== NO_WASTE_TITLE);
  const title = String(top?.title || '');
  if (/prompt volume/i.test(title)) return 'input_tokens_per_turn';
  if (/noisy shell/i.test(title)) return 'largest_shell_output';
  if (/re-read/i.test(title)) return 'hottest_reads';
  if (/exploration/i.test(title)) return 'exploration_before_write';
  if (/search-heavy/i.test(title)) return 'grep_count';
  return null;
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
  const sessions = groupLinkedSessions(events, workspaceRoot);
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
  const readsBefore = hottestRereadCount(analysisBefore);
  const readsAfter = hottestRereadCount(analysisAfter);
  const exploreBefore = analysisBefore.exploration?.before_first_write || 0;
  const exploreAfter = analysisAfter.exploration?.before_first_write || 0;
  const promptBefore = analysisBefore.input_tokens_per_turn || 0;
  const promptAfter = analysisAfter.input_tokens_per_turn || 0;
  const grepBefore = analysisBefore.grep_count || 0;
  const grepAfter = analysisAfter.grep_count || 0;
  const costBefore = analysisBefore.estimated_cost || 0;
  const costAfter = analysisAfter.estimated_cost || 0;
  const targeted = topDriverKind(analysisBefore);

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
      dropped: readsBefore >= 2 && driverDropped(readsBefore, readsAfter),
    },
    {
      name: 'exploration_before_write',
      before: exploreBefore,
      after: exploreAfter,
      dropped:
        exploreBefore >= EXPLORATION_WASTE_MIN_CALLS &&
        driverDropped(exploreBefore, exploreAfter),
    },
    {
      name: 'input_tokens_per_turn',
      before: promptBefore,
      after: promptAfter,
      dropped:
        promptBefore >= LARGE_PROMPT_TOKENS_PER_TURN &&
        driverDropped(promptBefore, promptAfter),
    },
    {
      name: 'grep_count',
      before: grepBefore,
      after: grepAfter,
      dropped: grepBefore >= 15 && driverDropped(grepBefore, grepAfter),
    },
  ];
  const targetedDriver = drivers.find((d) => d.name === targeted) || null;
  const topDropped = targetedDriver
    ? Boolean(targetedDriver.dropped && targetedDriver.before > 0)
    : drivers.some((d) => d.dropped && d.before > 0);
  const costDropped = costAfter < costBefore;

  let status = 'gain';
  if (reasons.length) status = 'invalid';
  else if (!topDropped) status = 'no_gain';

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
    top_driver: targeted,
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
  if (verdict.top_driver) {
    lines.push(`Top driver: ${verdict.top_driver}`);
  }
  if (verdict.status === 'gain') {
    lines.push('Verdict: GAIN — the top waste driver dropped, and both tasks succeeded.');
  } else if (verdict.status === 'no_gain') {
    lines.push('Verdict: NO GAIN — both tasks succeeded, but the top waste driver did not drop.');
  } else {
    lines.push('Verdict: INVALID — a cheaper failed or unmarked run is not a win.');
    for (const reason of verdict.reasons) lines.push(`- ${reason}`);
  }
  return lines.join('\n');
}

module.exports = {
  buildOptimizeVerdict,
  formatOptimizeVerdict,
  hottestRereadCount,
};
