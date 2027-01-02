'use strict';

const { resolveWorkspaceRoot } = require('../lib/workspace');
const { uninstallHooks, userHooksJsonPath, detectHookInstallMode } = require('../lib/hooks');
const { uninstallClaudeHooks } = require('../lib/claude-hooks');
const { removeTeamHook } = require('../lib/team-hook');
const {
  detectPackageManager,
  removeCommand,
  removeArgv,
  hasTokenprofDependency,
} = require('../lib/package-manager');
const { removeUserHook } = require('../lib/user-hook');
const { canPrompt, promptYesNo, closePrompt } = require('../lib/prompt');
const { spawnSync } = require('node:child_process');

async function uninstallCommand(args) {
  try {
    return await uninstallCommandInner(args);
  } finally {
    closePrompt();
  }
}

async function uninstallCommandInner(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  if (args.adapter === 'claude-code') {
    const result = uninstallClaudeHooks(workspaceRoot);
    if (result.missing) {
      process.stdout.write(`No .claude/settings.json found at ${result.file}\n`);
      return;
    }
    process.stdout.write(`Removed ${result.removed} tokenprof hook(s) from ${result.file}\n`);
    return;
  }

  const mode = detectHookInstallMode(workspaceRoot);
  const project = uninstallHooks(workspaceRoot);
  const user = uninstallHooks(workspaceRoot, { hooksFile: userHooksJsonPath() });
  const wrapper = removeTeamHook(workspaceRoot);
  const userWrapper = mode === 'team' ? { removed: false } : removeUserHook();

  const lines = [];
  if (project.missing && user.missing && !wrapper.removed && !userWrapper.removed) {
    lines.push(`No tokenprof hooks found in ${project.file} or ${user.file}`);
  } else {
    if (project.deleted) lines.push(`Deleted ${project.file} because no hooks remained`);
    else if (!project.missing) lines.push(`Removed ${project.removed} tokenprof hook(s) from ${project.file}`);
    if (!user.missing) lines.push(`Removed ${user.removed} tokenprof hook(s) from ${user.file}`);
    lines.push('Other hooks were left intact. Session data in .tokenprof/ was not deleted.');
    if (wrapper.removed) lines.push(`Removed legacy team wrapper under ${workspaceRoot}`);
    if (userWrapper.removed) lines.push(`Removed ${userWrapper.file}`);
  }

  if (mode === 'team' || hasTokenprofDependency(workspaceRoot)) {
    const manager = detectPackageManager(workspaceRoot);
    const command = removeCommand(manager);
    let run = Boolean(args.yes);
    if (!run && canPrompt()) {
      run = await promptYesNo(`Remove tokenprof from this repo with \`${command}\`?`);
    }
    if (run) {
      const result = spawnSync(removeArgv(manager).command, removeArgv(manager).args, {
        cwd: workspaceRoot,
        stdio: 'inherit',
      });
      if (result.status === 0) lines.push(`Removed tokenprof with \`${command}\`.`);
      else lines.push(`Could not run \`${command}\`. Run it yourself so the lockfile is updated.`);
    } else {
      lines.push(`Dependency left in place. Remove it with:\n  ${command}`);
    }
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

module.exports = { uninstallCommand };
