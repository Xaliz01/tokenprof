'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const {
  installHooks,
  uninstallHooks,
  detectHookInstallMode,
  hooksJsonPath,
  userHooksJsonPath,
  readHooksJson,
  projectHooksAreVacant,
} = require('../lib/hooks');
const { installClaudeHooks } = require('../lib/claude-hooks');
const { ensureGitignore, removeTeamGitignoreEntries } = require('../lib/gitignore');
const { ensureTokenprofDir } = require('../lib/storage');
const { installRuntimeAt, packageRoot, packageVersion, runtimeDir } = require('../lib/runtime');
const {
  detectPackageManager,
  installCommand,
  installArgv,
  removeCommand,
  removeArgv,
  hasTokenprofDependency,
  pinTokenprofDevDependency,
} = require('../lib/package-manager');
const { removeLegacyTeamHooks, teamHookCommand, legacyTeamHookPaths } = require('../lib/team-hook');
const {
  writeUserHook,
  userHookCommand,
  userRuntimeDir,
  userRuntimeBinPath,
  userHookPath,
  removeUserHook,
} = require('../lib/user-hook');
const { canPrompt, promptInitMode, promptYesNo, closePrompt } = require('../lib/prompt');

async function initCommand(args) {
  try {
    return await initCommandInner(args);
  } finally {
    closePrompt();
  }
}

async function initCommandInner(args) {
  if (args.global && args.local) {
    throw new Error('init --global cannot be combined with --local');
  }

  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const mode = await resolveInitMode(args);
  if (mode === 'team') {
    return initTeam(args, workspaceRoot);
  }
  return initPersonal(args, workspaceRoot);
}

async function resolveInitMode(args) {
  if (args.mode) {
    const mode = String(args.mode).toLowerCase();
    if (mode !== 'personal' && mode !== 'team') {
      throw new Error('init --mode must be personal or team');
    }
    return mode;
  }
  if (args.yes) return 'personal';
  if (!canPrompt()) return 'personal';
  return promptInitMode();
}

function personalSetupPresent(workspaceRoot) {
  const userMode = detectUserPersonal(workspaceRoot);
  const projectMode = detectProjectMode(workspaceRoot);
  const repoRuntime = fs.existsSync(path.join(runtimeDir(workspaceRoot), 'bin', 'tokenprof.js'));
  return Boolean(userMode || projectMode === 'personal' || repoRuntime || fs.existsSync(userRuntimeBinPath()));
}

function detectProjectMode(workspaceRoot) {
  try {
    const data = readHooksJson(workspaceRoot);
    if (!data || !data.hooks) return null;
    for (const entries of Object.values(data.hooks)) {
      if (!Array.isArray(entries)) continue;
      const hook = entries.find((entry) => String(entry && entry.command || '').includes('tokenprof'));
      if (!hook) continue;
      const command = String(hook.command || '');
      if (
        command.includes('tokenprof-hook.js') ||
        command.includes('--input-type=commonjs') ||
        command.includes('tokenprof/bin/tokenprof.js')
      ) {
        return 'team';
      }
      return 'personal';
    }
  } catch {
    return null;
  }
  return null;
}

function detectUserPersonal() {
  try {
    const data = readHooksJson(null, userHooksJsonPath());
    if (!data || !data.hooks) return false;
    return Object.values(data.hooks).some(
      (entries) => Array.isArray(entries) && entries.some((entry) => String(entry && entry.command || '').includes('tokenprof'))
    );
  } catch {
    return false;
  }
}

function teamSetupPresent(workspaceRoot) {
  return (
    detectProjectMode(workspaceRoot) === 'team' ||
    legacyTeamHookPaths(workspaceRoot).some((file) => fs.existsSync(file)) ||
    hasTokenprofDependency(workspaceRoot)
  );
}

async function confirmOrPrint(args, question, commands) {
  if (args.yes) return true;
  if (canPrompt()) return promptYesNo(question);
  process.stdout.write(
    ['Confirmation required. Re-run with --yes, or run:', ...commands.map((line) => `  ${line}`), ''].join('\n')
  );
  return false;
}

async function initPersonal(args, workspaceRoot) {
  let teamRemoved = false;
  if (teamSetupPresent(workspaceRoot)) {
    const manager = detectPackageManager(workspaceRoot);
    const remove = removeCommand(manager);
    const ok = await confirmOrPrint(
      args,
      'This repo has a shared team tokenprof setup. Remove it and switch to personal hooks?',
      [
        'tokenprof init --mode personal --yes',
        remove,
      ]
    );
    if (!ok) {
      process.stdout.write('Left the team setup unchanged.\n');
      return;
    }
    const removedHooks = uninstallHooks(workspaceRoot);
    const removedFiles = removeLegacyTeamHooks(workspaceRoot);
    const gi = removeTeamGitignoreEntries(workspaceRoot);
    const removedRuntime = removeStaleRepoRuntime(workspaceRoot);
    process.stdout.write(
      [
        'Removed shared team tokenprof setup:',
        projectHooksMessage(removedHooks),
        ...removedFiles.map((file) => `  wrapper: ${file}`),
        gi.removed.length ? `  gitignore: ${gi.removed.join(', ')}` : null,
        removedRuntime ? `  runtime: removed ${removedRuntime}` : null,
        '',
      ]
        .filter((line) => line != null)
        .join('\n')
    );
    if (hasTokenprofDependency(workspaceRoot)) {
      const removedDep = runPackageManager(removeArgv(manager), workspaceRoot);
      if (removedDep) process.stdout.write(`Removed tokenprof with \`${remove}\`.\n`);
      else process.stdout.write(`Could not run \`${remove}\`. Run it yourself so the lockfile is updated.\n`);
    }
    teamRemoved = true;
  }

  ensureTokenprofDir(workspaceRoot);
  const adapter = args.adapter || 'cursor';

  if (adapter === 'claude-code') {
    const runtimeBin = installRuntimeAt(userRuntimeDir(), packageRoot());
    const command = args.command || `${process.execPath} ${runtimeBin} hook`;
    const result = installClaudeHooks(workspaceRoot, { command });
    const gi = ensureGitignore(workspaceRoot);
    process.stdout.write(
      [
        `Installed passive tokenprof hooks into ${result.file}`,
        `  mode:    personal`,
        `  version: ${packageVersion()}`,
        `  command: ${result.command} <event> --adapter claude-code --root <dir>`,
        `  runtime: ${userRuntimeDir()}`,
        gitignoreMessage(gi),
        'Or import existing transcripts with: tokenprof ingest --adapter claude-code',
        '',
      ]
        .filter(Boolean)
        .join('\n')
    );
    return;
  }
  if (adapter !== 'cursor') {
    throw new Error('init --adapter must be cursor or claude-code. Use tokenprof ingest for Codex.');
  }

  // Legacy personal installs wrote machine-local hooks into the workspace file.
  // Move them off that file so Cursor does not treat them as project hooks.
  let projectHooks = describeExistingProjectHooks(workspaceRoot);
  if (detectProjectMode(workspaceRoot) === 'personal' || vacantProjectHooks(workspaceRoot)) {
    projectHooks = uninstallHooks(workspaceRoot);
  }

  const staleRuntime = teamRemoved
    ? { path: runtimeDir(workspaceRoot), removed: false, left: false }
    : await cleanStaleRepoRuntime(args, workspaceRoot);

  let command;
  let runtime = null;
  if (args.command) {
    command = args.command;
  } else if (args.global) {
    command = 'tokenprof hook';
  } else {
    const runtimeBin = installRuntimeAt(userRuntimeDir(), packageRoot());
    const hookFile = require('../lib/user-hook').userHookPath();
    const previousHook = fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : null;
    writeUserHook({ runtimeBin });
    args.hookUpgraded = Boolean(previousHook && previousHook !== fs.readFileSync(hookFile, 'utf8'));
    command = userHookCommand();
    runtime = userRuntimeDir();
  }

  const result = installHooks(workspaceRoot, {
    mode: 'personal',
    command,
    hooksFile: userHooksJsonPath(),
  });
  const gi = ensureGitignore(workspaceRoot);

  process.stdout.write(
    [
      `Installed passive tokenprof hooks into ${result.file}`,
      `  mode:    personal`,
      `  version: ${packageVersion()}`,
      `  command: ${result.command}`,
      runtime ? `  runtime: ${runtime}` : null,
      args.hookUpgraded ? '  hook:    upgraded personal hook script' : null,
      `  root:    ${workspaceRoot}`,
      `  events:  ${result.events.join(', ')}`,
      projectHooksMessage(projectHooks),
      staleRuntime.removed ? `  removed stale repo runtime: ${staleRuntime.path}` : null,
      staleRuntime.left ? `  left stale repo runtime: ${staleRuntime.path}` : null,
      staleRuntime.left ? '  Re-run with --yes to remove that unused .tokenprof/runtime copy.' : null,
      gitignoreMessage(gi),
      '',
      'Personal hooks live in the user hooks file, not in the repository.',
      'Hooks are 100% passive — they never block or inject warnings into the agent.',
      'Run a coding session, then: tokenprof report | inspect | advise',
      '',
    ]
      .filter((line) => line != null)
      .join('\n')
  );
}

async function initTeam(args, workspaceRoot) {
  const adapter = args.adapter || 'cursor';
  if (adapter !== 'cursor') {
    throw new Error('team mode currently installs Cursor hooks. Use --mode personal for Claude Code.');
  }

  const personalOutside = detectUserPersonal() || fs.existsSync(userHookPath()) || fs.existsSync(userRuntimeBinPath());
  const personalInside = detectProjectMode(workspaceRoot) === 'personal' || fs.existsSync(path.join(runtimeDir(workspaceRoot), 'bin', 'tokenprof.js'));
  if (personalOutside || personalInside) {
    const commands = ['tokenprof init --mode team --yes'];
    const ok = await confirmOrPrint(
      args,
      personalOutside
        ? 'Personal tokenprof hooks are installed for this user, outside the repo. Remove them and switch to team hooks?'
        : 'Personal tokenprof hooks are already installed. Replace them with team hooks?',
      commands
    );
    if (!ok) {
      process.stdout.write('Left personal hooks unchanged.\n');
      return;
    }
  }

  ensureTokenprofDir(workspaceRoot);
  const removed = [];
  if (detectProjectMode(workspaceRoot) === 'personal') {
    const result = uninstallHooks(workspaceRoot);
    if (result.removed) removed.push(`${result.removed} personal hook(s) from ${result.file}`);
  }
  if (personalOutside) {
    const userResult = uninstallHooks(workspaceRoot, { hooksFile: userHooksJsonPath() });
    if (userResult.removed) removed.push(`${userResult.removed} user hook(s) from ${userResult.file}`);
    const wrapper = removeUserHook();
    if (wrapper.removed) removed.push(wrapper.file);
  }
  const repoRuntime = runtimeDir(workspaceRoot);
  if (fs.existsSync(repoRuntime)) {
    fs.rmSync(repoRuntime, { recursive: true, force: true });
    removed.push(repoRuntime);
  }

  const version = packageVersion();
  const manager = detectPackageManager(workspaceRoot);
  const pinned = pinTokenprofDevDependency(workspaceRoot, version);
  const migrated = removeLegacyTeamHooks(workspaceRoot);
  const result = installHooks(workspaceRoot, { mode: 'team', command: teamHookCommand() });
  const gi = ensureGitignore(workspaceRoot, { mode: 'team' });
  const command = installCommand(manager, version);

  let installed = false;
  if (args.yes) {
    installed = runPackageManager(installArgv(manager, version), workspaceRoot);
  } else if (canPrompt()) {
    const runNow = await promptYesNo(`Run \`${command}\` now?`);
    if (runNow) installed = runPackageManager(installArgv(manager, version), workspaceRoot);
  }

  process.stdout.write(
    [
      `Installed team tokenprof hooks into ${result.file}`,
      `  mode:    team`,
      `  version: ${version}`,
      `  command: ${result.command}`,
      `  package: ${pinned.file} (devDependency tokenprof@${version})`,
      `  manager: ${manager}`,
      `  events:  ${result.events.join(', ')}`,
      gitignoreMessage(gi),
      migrated.length ? `  migrated: removed ${migrated.join(', ')}` : null,
      removed.length ? `  removed personal setup: ${removed.join(', ')}` : null,
      '',
      'tokenprof itself does not use the network. Install the pinned package with:',
      `  ${command}`,
      installed ? 'Package manager install finished.' : 'Run that command before teammates start a coding session.',
      'If node_modules/tokenprof is missing, the hook exits 0 and records nothing.',
      'Cursor asks once to approve project hooks from .cursor/hooks.json. The team command stays the same on every machine, so Cursor does not need to ask again unless that file changes.',
      'Commit .cursor/hooks.json, package.json, and the lockfile.',
      'Keep .tokenprof/sessions.jsonl, annotations, and reports private.',
      'Recorded sessions stay in .tokenprof/.',
      '',
    ]
      .filter((line) => line != null)
      .join('\n')
  );
}

function runPackageManager(spec, workspaceRoot) {
  const result = spawnSync(spec.command, spec.args, {
    cwd: workspaceRoot,
    stdio: 'inherit',
  });
  return result.status === 0;
}

function vacantProjectHooks(workspaceRoot) {
  const file = hooksJsonPath(workspaceRoot);
  if (!fs.existsSync(file)) return false;
  try {
    return projectHooksAreVacant(readHooksJson(workspaceRoot));
  } catch {
    return false;
  }
}

function describeExistingProjectHooks(workspaceRoot) {
  const file = hooksJsonPath(workspaceRoot);
  if (!fs.existsSync(file)) {
    return { file, removed: 0, missing: true, wrote: false, deleted: false };
  }
  return { file, removed: 0, missing: false, wrote: false, deleted: false, kept: true };
}

function projectHooksMessage(result) {
  if (!result) return '  project hooks: none';
  if (result.deleted) return `  project hooks: deleted ${result.file}`;
  if (result.missing) return '  project hooks: none (personal init does not create .cursor/hooks.json)';
  if (result.removed) return `  project hooks: removed ${result.removed} tokenprof hook(s) from ${result.file}`;
  return `  project hooks: left ${result.file} unchanged`;
}

function removeStaleRepoRuntime(workspaceRoot) {
  const dir = runtimeDir(workspaceRoot);
  if (!fs.existsSync(dir)) return null;
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

async function cleanStaleRepoRuntime(args, workspaceRoot) {
  const dir = runtimeDir(workspaceRoot);
  if (!fs.existsSync(dir)) return { path: dir, removed: false, left: false };
  const ok = await confirmOrPrint(
    args,
    `Remove unused repo runtime at ${dir}? Personal hooks use the user runtime instead.`,
    ['tokenprof init --mode personal --yes']
  );
  if (!ok) return { path: dir, removed: false, left: true };
  fs.rmSync(dir, { recursive: true, force: true });
  return { path: dir, removed: true, left: false };
}

function gitignoreMessage(gi) {
  if (gi.mode === 'team') {
    const ignored = gi.entries.filter((entry) => !String(entry).startsWith('!'));
    const kept = gi.entries
      .filter((entry) => String(entry).startsWith('!'))
      .map((entry) => String(entry).slice(1));
    const ignoreLine = gi.updated
      ? `Updated ${gi.path} to ignore ${ignored.join(', ')}`
      : `${ignored.join(', ')} already ignored in ${gi.path}`;
    if (!kept.length) return ignoreLine;
    return `${ignoreLine}\nKept in Git: ${kept.join(', ')}`;
  }
  if (gi.updated) {
    return `Updated ${gi.path} to ignore ${gi.entries.join(' and ')}`;
  }
  return `${gi.entries.join(' and ')} already ignored in ${gi.path}`;
}

module.exports = { initCommand, resolveInitMode, teamSetupPresent, personalSetupPresent };
