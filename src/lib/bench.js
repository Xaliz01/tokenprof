'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tokenprofDir } = require('./workspace');

const BENCH_FILE = 'tokenprof.bench.json';

function benchConfigPath(workspaceRoot) {
  return path.join(workspaceRoot, BENCH_FILE);
}

function benchRunsPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'bench-runs.jsonl');
}

function defaultBenchConfig() {
  return {
    tasks: [
      {
        id: 'example-task',
        check: 'npm test',
        note: 'Replace with a real task id and a command that exits 0 only when the task succeeded.',
      },
    ],
  };
}

function readBenchConfig(workspaceRoot) {
  const file = benchConfigPath(workspaceRoot);
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || !Array.isArray(data.tasks)) {
    throw new Error(`${BENCH_FILE} must contain a "tasks" array`);
  }
  return data;
}

function writeBenchConfig(workspaceRoot, config) {
  const file = benchConfigPath(workspaceRoot);
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return file;
}

function findTask(config, taskId) {
  if (!config) return null;
  return (config.tasks || []).find((task) => task && task.id === taskId) || null;
}

function runCheck(command, cwd) {
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
  });
  return {
    command,
    exit_code: result.status == null ? 1 : result.status,
    success: result.status === 0,
    signal: result.signal || null,
    error: result.error ? result.error.message : null,
  };
}

function appendBenchRun(workspaceRoot, run) {
  const dir = tokenprofDir(workspaceRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = benchRunsPath(workspaceRoot);
  fs.appendFileSync(file, JSON.stringify(run) + '\n', 'utf8');
  return file;
}

function readBenchRuns(workspaceRoot) {
  const file = benchRunsPath(workspaceRoot);
  if (!fs.existsSync(file)) return [];
  const runs = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      runs.push(JSON.parse(trimmed));
    } catch {
      // skip corrupt lines
    }
  }
  return runs;
}

/**
 * For each task, compare the first successful run with the latest successful run.
 * Failed runs are counted and excluded from the cost delta.
 */
function summarizeBench(runs) {
  const byTask = new Map();
  for (const run of runs || []) {
    const taskId = run.task_id || 'unknown';
    if (!byTask.has(taskId)) byTask.set(taskId, []);
    byTask.get(taskId).push(run);
  }

  const tasks = [];
  for (const [taskId, taskRuns] of byTask.entries()) {
    const passing = taskRuns.filter((run) => run.success === true);
    const baseline = passing[0] || null;
    const latest = passing.length ? passing[passing.length - 1] : null;
    const baseCost = baseline ? Number(baseline.estimated_cost) || 0 : null;
    const latestCost = latest ? Number(latest.estimated_cost) || 0 : null;
    let pct = null;
    if (baseCost && latest && baseline.session_id !== latest.session_id) {
      pct = Math.round(((latestCost - baseCost) / baseCost) * 1000) / 10;
    }
    tasks.push({
      task_id: taskId,
      runs: taskRuns.length,
      passing: passing.length,
      failed: taskRuns.length - passing.length,
      baseline_session: baseline ? baseline.session_id : null,
      latest_session: latest ? latest.session_id : null,
      baseline_cost: baseCost,
      latest_cost: latestCost,
      cost_delta_pct: pct,
      comparable: Boolean(baseline && latest && baseline.session_id !== latest.session_id),
    });
  }

  tasks.sort((a, b) => a.task_id.localeCompare(b.task_id));
  return { tasks };
}

module.exports = {
  BENCH_FILE,
  benchConfigPath,
  benchRunsPath,
  defaultBenchConfig,
  readBenchConfig,
  writeBenchConfig,
  findTask,
  runCheck,
  appendBenchRun,
  readBenchRuns,
  summarizeBench,
};
