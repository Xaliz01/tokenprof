'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { detectHookInstallMode, readHooksJson, hooksJsonPath, userHooksJsonPath, projectHooksAreVacant } = require('../lib/hooks');
const { runtimeDir } = require('../lib/runtime');
const { userHookPath, userRuntimeBinPath } = require('../lib/user-hook');
const { teamHookCommand, legacyTeamHookPaths } = require('../lib/team-hook');
const { readHookStatus, hookErrorsPath } = require('../lib/hook-log');
const { sessionsPath } = require('../lib/workspace');
const { hasTokenprofDependency, detectPackageManager } = require('../lib/package-manager');
const { findMisplacedSessions, moveSession } = require('../lib/move-session');
const { canPrompt, promptYesNo, closePrompt } = require('../lib/prompt');

async function doctorCommand(args) {
  try {
    return await doctorCommandInner(args);
  } finally {
    closePrompt();
  }
}

async function doctorCommandInner(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd, root: args.root });
  const mode = detectHookInstallMode(workspaceRoot) || 'none';
  const projectHooks = hooksJsonPath(workspaceRoot);
  const userHooks = userHooksJsonPath();
  const lines = [
    `mode: ${mode}`,
    `workspace: ${workspaceRoot}`,
    `project hooks: ${describeHooks(projectHooks)}`,
    `user hooks: ${describeHooks(userHooks)}`,
    `user wrapper: ${fs.existsSync(userHookPath()) ? userHookPath() : 'missing'}`,
    `user runtime: ${fs.existsSync(userRuntimeBinPath()) ? userRuntimeBinPath() : 'missing'}`,
    `repo runtime: ${describeRepoRuntime(workspaceRoot)}`,
    `legacy team wrapper: ${legacyTeamHookPaths(workspaceRoot).filter((file) => fs.existsSync(file)).join(', ') || 'none'}`,
    `package manager: ${detectPackageManager(workspaceRoot)}`,
    `tokenprof dependency: ${hasTokenprofDependency(workspaceRoot) ? 'yes' : 'no'}`,
    `node: ${describeNode()}`,
    `package bin: ${describePackageBin(workspaceRoot)}`,
    `team command stable: ${projectCommandStable(projectHooks) ? 'yes' : 'no'}`,
    `last hook: ${describeStatus(workspaceRoot)}`,
    `sessions: ${sessionsPath(workspaceRoot)}`,
    `hook errors: ${fs.existsSync(hookErrorsPath(workspaceRoot)) ? hookErrorsPath(workspaceRoot) : 'none'}`,
  ];
  const misplaced = findMisplacedSessions(workspaceRoot);
  for (const item of misplaced) {
    lines.push(`misplaced session: ${item.sessionId} tool paths are under ${item.to}`);
    lines.push(`  move with: tokenprof move-session ${item.sessionId} --to ${item.to}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);

  if (args.fix && misplaced.length) {
    let run = Boolean(args.yes);
    if (!run && canPrompt()) {
      run = await promptYesNo(`Move ${misplaced.length} misplaced session(s) to the matching project?`);
    }
    if (!run) {
      process.stdout.write('Left misplaced sessions in place. Re-run with --yes to move them.\n');
      return;
    }
    for (const item of misplaced) {
      const moved = moveSession(item.sessionId, workspaceRoot, item.to);
      process.stdout.write(`Moved ${moved.moved} event(s) for ${moved.sessionId} to ${moved.to}\n`);
    }
  }
}

function describeRepoRuntime(workspaceRoot) {
  const dir = runtimeDir(workspaceRoot);
  if (!fs.existsSync(dir)) return 'none';
  return `${dir} (unused by personal hooks; remove with tokenprof init --mode personal --yes)`;
}

function describeHooks(file) {
  if (!fs.existsSync(file)) return `${file} (missing)`;
  try {
    const data = readHooksJson(null, file);
    if (projectHooksAreVacant(data)) return `${file} (empty)`;
    const commands = [];
    for (const entries of Object.values((data && data.hooks) || {})) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (entry && String(entry.command || '').includes('tokenprof')) commands.push(entry.command);
      }
    }
    return `${file} (${commands.length} tokenprof command(s))`;
  } catch (err) {
    return `${file} (invalid: ${err.message})`;
  }
}

function describeNode() {
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8' });
  const found = which.status === 0 ? String(which.stdout || '').trim().split(/\r?\n/)[0] : 'not on PATH';
  return `${process.version} execPath=${process.execPath} path=${found}`;
}

function describePackageBin(workspaceRoot) {
  const candidate = path.join(workspaceRoot, 'node_modules', 'tokenprof', 'bin', 'tokenprof.js');
  try {
    const real = fs.realpathSync(candidate);
    return `${candidate} -> ${real}`;
  } catch {
    return 'missing';
  }
}

function projectCommandStable(file) {
  if (!fs.existsSync(file)) return false;
  try {
    const data = readHooksJson(null, file);
    const expected = teamHookCommand();
    const commands = [];
    for (const entries of Object.values((data && data.hooks) || {})) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (entry && String(entry.command || '').includes('tokenprof')) commands.push(entry.command);
      }
    }
    return commands.length > 0 && commands.every((command) => command === expected);
  } catch {
    return false;
  }
}

function describeStatus(workspaceRoot) {
  const status = readHookStatus(workspaceRoot);
  if (!status) return 'none';
  return `${status.event || 'unknown'} ok=${status.ok} at ${status.ts}`;
}

module.exports = { doctorCommand };
