'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { installHooks, buildHookCommand } = require('../lib/hooks');
const { installClaudeHooks } = require('../lib/claude-hooks');
const { ensureGitignore } = require('../lib/gitignore');
const { ensureTokenprofDir } = require('../lib/storage');

async function initCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  ensureTokenprofDir(workspaceRoot);

  const adapter = args.adapter || 'cursor';
  const binPath = path.resolve(__dirname, '../../bin/tokenprof.js');
  if (adapter === 'claude-code') {
    const command = buildHookCommand({
      local: Boolean(args.local),
      command: args.command || null,
      binPath,
      nodePath: process.execPath,
    });
    const result = installClaudeHooks(workspaceRoot, { command });
    const gi = ensureGitignore(workspaceRoot);
    process.stdout.write(
      [
        `Installed passive tokenprof hooks into ${result.file}`,
        `  command: ${result.command} <event> --adapter claude-code --root <dir>`,
        `  events:  ${result.events.join(', ')}`,
        gi.updated ? `Updated ${gi.path} to ignore .tokenprof/` : `.tokenprof/ already ignored in ${gi.path}`,
        'Or import existing transcripts with: tokenprof ingest --adapter claude-code',
        '',
      ].join('\n')
    );
    return;
  }
  if (adapter !== 'cursor') {
    throw new Error('init --adapter must be cursor or claude-code. Use tokenprof ingest for Codex.');
  }

  const result = installHooks(workspaceRoot, {
    local: Boolean(args.local),
    command: args.command || null,
    binPath,
    nodePath: process.execPath,
  });

  const gi = ensureGitignore(workspaceRoot);

  process.stdout.write(
    [
      `Installed passive tokenprof hooks into ${result.file}`,
      `  command: ${result.command} <event> --root <dir>`,
      `  root:    ${result.root}`,
      `  events:  ${result.events.join(', ')}`,
      gi.updated
        ? `Updated ${gi.path} to ignore .tokenprof/`
        : `.tokenprof/ already ignored in ${gi.path}`,
      '',
      'Hooks are 100% passive — they never block or inject warnings into the agent.',
      'Run a coding session, then: tokenprof report | inspect | advise',
      '',
    ].join('\n')
  );
}

module.exports = { initCommand };
