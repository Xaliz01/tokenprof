'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { installHooks, buildHookCommand, detectHookInstallMode } = require('../lib/hooks');
const { installClaudeHooks } = require('../lib/claude-hooks');
const { ensureGitignore } = require('../lib/gitignore');
const { ensureTokenprofDir } = require('../lib/storage');
const { installRuntime, packageRoot, packageVersion } = require('../lib/runtime');
const {
  detectPackageManager,
  installCommand,
  installArgv,
  pinTokenprofDevDependency,
} = require('../lib/package-manager');
const { writeTeamHook } = require('../lib/team-hook');
const { stdinIsTty, promptInitMode, promptYesNo } = require('../lib/prompt');

async function initCommand(args) {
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
  if (!stdinIsTty()) return 'personal';
  return promptInitMode();
}

async function initPersonal(args, workspaceRoot) {
  ensureTokenprofDir(workspaceRoot);

  const adapter = args.adapter || 'cursor';
  const resolved = resolveInitCommand(args, workspaceRoot);

  if (adapter === 'claude-code') {
    const result = installClaudeHooks(workspaceRoot, { command: resolved.command });
    const gi = ensureGitignore(workspaceRoot);
    process.stdout.write(
      [
        `Installed passive tokenprof hooks into ${result.file}`,
        `  mode:    personal`,
        `  version: ${packageVersion()}`,
        `  command: ${result.command} <event> --adapter claude-code --root <dir>`,
        resolved.runtime ? `  runtime: ${resolved.runtime}` : null,
        `  events:  ${result.events.join(', ')}`,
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

  const result = installHooks(workspaceRoot, {
    global: Boolean(args.global),
    command: resolved.commandOverride,
    binPath: resolved.binPath,
    nodePath: process.execPath,
  });

  const gi = ensureGitignore(workspaceRoot);

  process.stdout.write(
    [
      `Installed passive tokenprof hooks into ${result.file}`,
      `  mode:    personal`,
      `  version: ${packageVersion()}`,
      `  command: ${result.command} <event> --root <dir>`,
      resolved.runtime ? `  runtime: ${resolved.runtime}` : null,
      `  root:    ${result.root}`,
      `  events:  ${result.events.join(', ')}`,
      gitignoreMessage(gi),
      '',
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

  ensureTokenprofDir(workspaceRoot);
  const existingMode = detectHookInstallMode(workspaceRoot);
  if (existingMode === 'personal') {
    process.stdout.write(
      'Personal tokenprof hooks are already installed. Switching to team mode replaces them so sessions are not recorded twice.\n'
    );
    if (!args.yes && stdinIsTty()) {
      const migrate = await promptYesNo('Replace personal hooks with team hooks?');
      if (!migrate) {
        process.stdout.write('Left personal hooks unchanged.\n');
        return;
      }
    }
  }

  const version = packageVersion();
  const manager = detectPackageManager(workspaceRoot);
  const pinned = pinTokenprofDevDependency(workspaceRoot, version);
  const hookFile = writeTeamHook(workspaceRoot);
  const result = installHooks(workspaceRoot, { mode: 'team' });
  const gi = ensureGitignore(workspaceRoot, { mode: 'team' });
  const command = installCommand(manager, version);

  let installed = false;
  if (args.yes) {
    installed = runPackageInstall(manager, version, workspaceRoot);
  } else if (stdinIsTty()) {
    const runNow = await promptYesNo(`Run \`${command}\` now?`);
    if (runNow) installed = runPackageInstall(manager, version, workspaceRoot);
  }

  process.stdout.write(
    [
      `Installed team tokenprof hooks into ${result.file}`,
      `  mode:    team`,
      `  version: ${version}`,
      `  command: ${result.command} <event>`,
      `  wrapper: ${hookFile}`,
      `  package: ${pinned.file} (devDependency tokenprof@${version})`,
      `  manager: ${manager}`,
      `  events:  ${result.events.join(', ')}`,
      gitignoreMessage(gi),
      existingMode === 'personal' ? '  migrated: personal hooks were replaced' : null,
      '',
      'tokenprof itself does not use the network. Install the pinned package with:',
      `  ${command}`,
      installed ? 'Package manager install finished.' : 'Run that command before teammates start a coding session.',
      'If node_modules/tokenprof is missing, the committed hook exits 0 and records nothing.',
      'Commit .cursor/hooks.json, .cursor/tokenprof-hook.js, package.json, and the lockfile.',
      'Keep .tokenprof/sessions.jsonl, annotations, and reports private.',
      '',
    ]
      .filter((line) => line != null)
      .join('\n')
  );
}

function runPackageInstall(manager, version, workspaceRoot) {
  const spec = installArgv(manager, version);
  const result = spawnSync(spec.command, spec.args, {
    cwd: workspaceRoot,
    stdio: 'inherit',
  });
  return result.status === 0;
}

function resolveInitCommand(args, workspaceRoot) {
  if (args.command) {
    return {
      command: args.command,
      commandOverride: args.command,
      binPath: path.resolve(__dirname, '../../bin/tokenprof.js'),
      runtime: null,
    };
  }

  if (args.global) {
    return {
      command: 'tokenprof hook',
      commandOverride: null,
      binPath: path.resolve(__dirname, '../../bin/tokenprof.js'),
      runtime: null,
    };
  }

  const binPath = installRuntime(workspaceRoot, packageRoot());
  return {
    command: buildHookCommand({
      binPath,
      nodePath: process.execPath,
    }),
    commandOverride: null,
    binPath,
    runtime: path.dirname(path.dirname(binPath)),
  };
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

module.exports = { initCommand, resolveInitMode };
