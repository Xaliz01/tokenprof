'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { readHooksJson, isTokenprofHook, userHooksJsonPath } = require('../lib/hooks');
const { claudeSettingsPath, isTokenprofClaudeHook } = require('../lib/claude-hooks');
const { runtimeDir, runtimeBinPath, packageVersion, compareVersions } = require('../lib/runtime');
const { fetchLatestVersion } = require('../lib/update-check');
const { initCommand } = require('./init');

const DELEGATED_ENV = 'TOKENPROF_UPDATE_DELEGATED';

async function updateCommand(args) {
  if (args.global && args.local) {
    throw new Error('update --global cannot be combined with --local');
  }

  const delegated = process.env[DELEGATED_ENV] === '1';
  if (!delegated) {
    const latest = await fetchLatestVersion();
    const current = packageVersion();
    if (latest && current && compareVersions(current, latest) < 0) {
      return runLatestUpdate(args, latest);
    }
  }

  return applyLocalUpdate(args);
}

function runLatestUpdate(args, latest) {
  const runner = process.env.TOKENPROF_UPDATE_RUNNER || 'npx';
  const updateArgv = rebuildUpdateArgv(args);
  const spawnCmd = runner.endsWith('.js') ? process.execPath : runner;
  const spawnArgs = runner.endsWith('.js')
    ? [runner, 'update', ...updateArgv]
    : runner === 'npx'
      ? ['--yes', 'tokenprof@latest', 'update', ...updateArgv]
      : ['update', ...updateArgv];

  process.stderr.write(`Fetching tokenprof@latest (${latest}) and running update\n`);

  const result = spawnSync(spawnCmd, spawnArgs, {
    cwd: args.cwd || process.cwd(),
    stdio: 'inherit',
    env: { ...process.env, [DELEGATED_ENV]: '1' },
  });

  if (result.error) {
    throw new Error(`Unable to run latest tokenprof: ${result.error.message}`);
  }
  if (result.status) {
    process.exitCode = result.status;
  }
}

function rebuildUpdateArgv(args) {
  const argv = [];
  if (args.global) argv.push('--global');
  if (args.local) argv.push('--local');
  if (args.command) argv.push('--command', args.command);
  if (args.adapter) argv.push('--adapter', args.adapter);
  if (args.root) argv.push('--root', args.root);
  return argv;
}

async function applyLocalUpdate(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd, root: args.root });
  const detected = detectInstall(workspaceRoot);
  const initArgs = {
    ...args,
    cwd: workspaceRoot,
    mode: detected.mode === 'team' ? 'team' : args.mode,
    yes: Boolean(args.yes),
    global: Boolean(args.global || (!args.command && !args.local && detected.mode === 'global')),
    command: args.command || (!args.global && !args.local ? detected.command : null),
    adapter: args.adapter || detected.adapter || 'cursor',
  };

  const hadRuntime = fs.existsSync(runtimeBinPath(workspaceRoot));
  const previousVersion = hadRuntime ? readCopiedVersion(workspaceRoot) : null;

  await initCommand(initArgs);

  if (hadRuntime && fs.existsSync(runtimeBinPath(workspaceRoot))) {
    const { installRuntime, packageRoot } = require('../lib/runtime');
    installRuntime(workspaceRoot, packageRoot());
  }

  const nextVersion = packageVersion();
  const lines = [`Updated tokenprof to ${nextVersion}`];
  if (initArgs.global) {
    lines.push('Hooks still call tokenprof from PATH (--global).');
  } else if (initArgs.command) {
    lines.push('Hooks still use the custom --command invocation.');
  } else if (fs.existsSync(require('../lib/user-hook').userRuntimeBinPath())) {
    lines.push('Cursor hooks keep using the user runtime.');
  } else if (fs.existsSync(runtimeBinPath(workspaceRoot))) {
    const copied = readCopiedVersion(workspaceRoot) || nextVersion;
    if (previousVersion && previousVersion !== copied) {
      lines.push(`Refreshed .tokenprof/runtime/ from ${previousVersion} to ${copied}`);
    } else {
      lines.push(`Refreshed .tokenprof/runtime/ (${copied})`);
    }
    lines.push('Cursor hooks keep using the copied runtime.');
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function detectInstall(workspaceRoot) {
  const cursor = detectCursorInstall(workspaceRoot);
  const claude = detectClaudeInstall(workspaceRoot);
  if (cursor.present) return cursor;
  if (claude.present) return claude;
  if (fs.existsSync(runtimeDir(workspaceRoot))) {
    return { present: true, mode: 'runtime', adapter: 'cursor', command: null };
  }
  return { present: false, mode: 'runtime', adapter: 'cursor', command: null };
}

function detectCursorInstall(workspaceRoot) {
  const files = [null, userHooksJsonPath()];
  for (const hooksFile of files) {
    let data;
    try {
      data = hooksFile ? readHooksJson(workspaceRoot, hooksFile) : readHooksJson(workspaceRoot);
    } catch {
      data = null;
    }
    if (!data || !data.hooks) continue;
    for (const entries of Object.values(data.hooks)) {
      if (!Array.isArray(entries)) continue;
      const hook = entries.find(isTokenprofHook);
      if (!hook) continue;
      return { present: true, adapter: 'cursor', ...classifyHookCommand(hook.command, workspaceRoot) };
    }
  }
  return { present: false, mode: 'runtime', adapter: 'cursor', command: null };
}

function detectClaudeInstall(workspaceRoot) {
  const file = claudeSettingsPath(workspaceRoot);
  if (!fs.existsSync(file)) {
    return { present: false, mode: 'runtime', adapter: 'claude-code', command: null };
  }
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { present: false, mode: 'runtime', adapter: 'claude-code', command: null };
  }
  const hooks = settings && settings.hooks;
  if (!hooks || typeof hooks !== 'object') {
    return { present: false, mode: 'runtime', adapter: 'claude-code', command: null };
  }
  for (const entries of Object.values(hooks)) {
    if (!Array.isArray(entries)) continue;
    const group = entries.find(isTokenprofClaudeHook);
    if (!group) continue;
    const nested = Array.isArray(group.hooks) ? group.hooks : [group];
    const command = nested.map((hook) => hook && hook.command).find(Boolean);
    return {
      present: true,
      adapter: 'claude-code',
      ...classifyHookCommand(command, workspaceRoot),
    };
  }
  return { present: false, mode: 'runtime', adapter: 'claude-code', command: null };
}

function classifyHookCommand(command, workspaceRoot) {
  const cmd = String(command || '');
  if (/^tokenprof hook\b/.test(cmd.trim())) {
    return { mode: 'global', command: null };
  }
  const runtimeBin = runtimeBinPath(workspaceRoot);
  if (
    cmd.includes('tokenprof-hook.js') ||
    cmd.includes('--input-type=commonjs') ||
    cmd.includes('tokenprof/bin/tokenprof.js')
  ) {
    return { mode: 'team', command: null };
  }
  if (cmd.includes(runtimeBin) || cmd.includes('.tokenprof/runtime/')) {
    return { mode: 'runtime', command: null };
  }
  const custom = extractCustomCommand(cmd);
  if (custom) return { mode: 'command', command: custom };
  return { mode: 'runtime', command: null };
}

function extractCustomCommand(command) {
  const match = String(command || '').match(/^(.*?)\s+hook\b/);
  return match ? match[1].trim() : null;
}

function readCopiedVersion(workspaceRoot) {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(runtimeDir(workspaceRoot), 'package.json'), 'utf8')
    );
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

module.exports = { updateCommand, detectInstall };
