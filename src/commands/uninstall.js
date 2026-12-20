'use strict';

const { resolveWorkspaceRoot } = require('../lib/workspace');
const { uninstallHooks } = require('../lib/hooks');
const { uninstallClaudeHooks } = require('../lib/claude-hooks');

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
  const result = uninstallHooks(workspaceRoot);

  if (result.missing) {
    process.stdout.write(`No .cursor/hooks.json found at ${result.file}\n`);
    return;
  }

  process.stdout.write(
    `Removed ${result.removed} tokenprof hook(s) from ${result.file}\n` +
      'Other hooks were left intact. Session data in .tokenprof/ was not deleted.\n'
  );
}

module.exports = { uninstallCommand };
