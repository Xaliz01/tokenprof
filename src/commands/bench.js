'use strict';

const { resolveWorkspaceRoot } = require('../lib/workspace');
const { readEvents, groupSessions, findSession } = require('../lib/storage');
const { analyzeSession } = require('../lib/analyze');
const { setAnnotation } = require('../lib/annotations');
const {
  BENCH_FILE,
  defaultBenchConfig,
  readBenchConfig,
  writeBenchConfig,
  findTask,
  runCheck,
  appendBenchRun,
  readBenchRuns,
  summarizeBench,
} = require('../lib/bench');
const { formatCost } = require('../lib/pricing');

async function benchCommand(args) {
  const action = args._[0] || 'report';
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });

  if (action === 'init') {
    const existing = readBenchConfig(workspaceRoot);
    if (existing) {
      process.stdout.write(`${BENCH_FILE} already exists\n`);
      return;
    }
    const file = writeBenchConfig(workspaceRoot, defaultBenchConfig());
    process.stdout.write(`Wrote ${file}\n`);
    return;
  }

  if (action === 'record') {
    const sessionArg = args.sessionId || args._[1];
    const taskId = args.task;
    if (!sessionArg || !taskId) {
      throw new Error('Usage: tokenprof bench record <session-id> --task <id>');
    }
    const config = readBenchConfig(workspaceRoot);
    if (!config) throw new Error(`Missing ${BENCH_FILE}. Run tokenprof bench init.`);
    const task = findTask(config, taskId);
    if (!task) throw new Error(`Unknown bench task: ${taskId}`);
    if (!task.check) throw new Error(`Bench task ${taskId} has no check command`);

    const session = findSession(groupSessions(readEvents(workspaceRoot)), sessionArg);
    if (!session) throw new Error(`Session not found: ${sessionArg}`);
    const analysis = analyzeSession(session, { workspaceRoot });
    const check = runCheck(task.check, workspaceRoot);
    const run = {
      task_id: taskId,
      session_id: session.session_id,
      success: check.success,
      exit_code: check.exit_code,
      check: task.check,
      estimated_cost: analysis.estimated_cost,
      input_tokens: analysis.metrics.input_tokens,
      recorded_at: new Date().toISOString(),
    };
    appendBenchRun(workspaceRoot, run);
    setAnnotation(workspaceRoot, session.session_id, {
      task_id: taskId,
      success: check.success,
      check: task.check,
      exit_code: check.exit_code,
      source: 'bench',
    });
    process.stdout.write(
      `Recorded ${session.session_id} task=${taskId} success=${check.success} cost=${formatCost(analysis.estimated_cost)}\n`
    );
    if (!check.success) process.exitCode = 1;
    return;
  }

  if (action === 'report') {
    const summary = summarizeBench(readBenchRuns(workspaceRoot));
    if (args.json) {
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      return;
    }
    if (!summary.tasks.length) {
      process.stdout.write('No bench runs recorded. Use tokenprof bench record <session> --task <id>.\n');
      return;
    }
    const lines = ['tokenprof bench report', ''];
    for (const task of summary.tasks) {
      lines.push(`${task.task_id}: ${task.passing}/${task.runs} passing`);
      if (!task.comparable) {
        lines.push('  Need two successful runs before a cost delta is comparable.');
        continue;
      }
      const sign = task.cost_delta_pct > 0 ? '+' : '';
      lines.push(
        `  baseline ${task.baseline_session} ${formatCost(task.baseline_cost)} → latest ${task.latest_session} ${formatCost(task.latest_cost)} (${sign}${task.cost_delta_pct}%)`
      );
      lines.push('  Failed runs are excluded from the cost delta.');
    }
    process.stdout.write(lines.join('\n') + '\n');
    return;
  }

  throw new Error('Usage: tokenprof bench <init|record|report>');
}

module.exports = { benchCommand };
