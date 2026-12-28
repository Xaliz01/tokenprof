'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { installHooks, buildHookCommand } = require('../lib/hooks');
const { installClaudeHooks } = require('../lib/claude-hooks');
const { ensureGitignore } = require('../lib/gitignore');
const { ensureTokenprofDir } = require('../lib/storage');
const { installRuntime, packageRoot, packageVersion } = require('../lib/runtime');

async function initCommand(args) {
  if (args.global && args.local) {
    throw new Error('init --global cannot be combined with --local');
  }

  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  ensureTokenprofDir(workspaceRoot);

  const adapter = args.adapter || 'cursor';
  const resolved = resolveInitCommand(args, workspaceRoot);

  if (adapter === 'claude-code') {
    const result = installClaudeHooks(workspaceRoot, { command: resolved.command });
    const gi = ensureGitignore(workspaceRoot);
    process.stdout.write(
      [
        `Installed passive tokenprof hooks into ${result.file}`,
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
  if (gi.updated) {
    return `Updated ${gi.path} to ignore ${gi.entries.join(' and ')}`;
  }
  return `${gi.entries.join(' and ')} already ignored in ${gi.path}`;
}

module.exports = { initCommand };
