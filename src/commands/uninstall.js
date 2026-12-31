'use strict';

const { resolveWorkspaceRoot } = require('../lib/workspace');
const { uninstallHooks, detectHookInstallMode } = require('../lib/hooks');
const { uninstallClaudeHooks } = require('../lib/claude-hooks');
const { removeTeamHook } = require('../lib/team-hook');
const { removeTokenprofDevDependency } = require('../lib/package-manager');

async function uninstallCommand(args) {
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
  const result = uninstallHooks(workspaceRoot);
  const wrapper = removeTeamHook(workspaceRoot);
  const dep = mode === 'team' ? removeTokenprofDevDependency(workspaceRoot) : { removed: false };

  if (result.missing && !wrapper.removed) {
    process.stdout.write(`No .cursor/hooks.json found at ${result.file}\n`);
    return;
  }

  const lines = [
    `Removed ${result.removed} tokenprof hook(s) from ${result.file}`,
    'Other hooks were left intact. Session data in .tokenprof/ was not deleted.',
  ];
  if (wrapper.removed) {
    lines.push(`Removed ${wrapper.file}`);
  }
  if (dep.removed) {
    lines.push('Removed tokenprof from package.json devDependencies. The lockfile and node_modules were left unchanged.');
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

module.exports = { uninstallCommand };
