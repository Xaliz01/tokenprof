'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempWorkspace, homeFor, rmTemp, runCli } = require('./helpers');
const { hasTokenprofEntry, hasHooksEntry } = require('../src/lib/gitignore');
const { isTokenprofHook, readHooksJson } = require('../src/lib/hooks');
const { userRuntimeBinPath, userRuntimeDir, userHooksPath } = require('../src/lib/user-hook');

function readUserHooks(dir) {
  return JSON.parse(fs.readFileSync(userHooksPath(homeFor(dir)), 'utf8'));
}

function withHome(dir, fn) {
  const previous = process.env.HOME;
  process.env.HOME = homeFor(dir);
  try {
    return fn();
  } finally {
    process.env.HOME = previous;
  }
}
const { readEvents } = require('../src/lib/storage');

describe('init / uninstall', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace();
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('creates user hooks with a pinned runtime command and never writes the workspace hooks file', () => {
    const result = runCli(['init'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
    const data = readUserHooks(dir);
    assert.equal(data.version, 1);
    for (const event of ['postToolUse', 'afterShellExecution', 'afterAgentResponse', 'stop', 'preCompact', 'subagentStart', 'subagentStop']) {
      assert.ok(Array.isArray(data.hooks[event]));
      assert.ok(data.hooks[event].every(isTokenprofHook));
    }

    const runtimeBin = withHome(dir, () => userRuntimeBinPath());
    assert.ok(fs.existsSync(runtimeBin));
    const cmd = data.hooks.postToolUse[0].command;
    assert.ok(cmd.startsWith(process.execPath) || cmd.startsWith(`'${process.execPath}'`));
    assert.match(cmd, /tokenprof-hook\.cjs/);
    assert.equal(data.hooks.stop[0].command, cmd);
    assert.match(result.stdout, /runtime:/);
    assert.match(result.stdout, /version:/);
    const runtimePkg = JSON.parse(
      fs.readFileSync(path.join(withHome(dir, () => userRuntimeDir()), 'package.json'), 'utf8')
    );
    assert.equal(runtimePkg.version, require('../package.json').version);
    assert.equal(fs.existsSync(path.join(dir, 'package.json')), false);
  });

  it('copies a runnable runtime that can ingest a hook payload', () => {
    const init = runCli(['init'], { cwd: dir });
    assert.equal(init.status, 0, init.stderr);

    const payload = {
      conversation_id: 'sess-runtime-copy',
      tool_name: 'Read',
      tool_input: { path: path.join(dir, 'file.ts') },
      timestamp: '2026-05-01T12:00:00.000Z',
    };
    const hook = spawnSync(
      process.execPath,
      [withHome(dir, () => userRuntimeBinPath()), 'hook', 'postToolUse', '--root', dir],
      { cwd: dir, input: JSON.stringify(payload), encoding: 'utf8' }
    );
    assert.equal(hook.status, 0, hook.stderr);
    const events = readEvents(dir);
    assert.equal(events.length, 1);
    assert.equal(events[0].session_id, 'sess-runtime-copy');
  });

  it('re-running init refreshes the copied runtime in place', () => {
    runCli(['init'], { cwd: dir });
    const marker = path.join(withHome(dir, () => userRuntimeDir()), 'src', 'cli.js');
    fs.writeFileSync(marker, 'stale-runtime\n', 'utf8');

    const again = runCli(['init'], { cwd: dir });
    assert.equal(again.status, 0, again.stderr);
    const restored = fs.readFileSync(marker, 'utf8');
    assert.notEqual(restored, 'stale-runtime\n');
    assert.match(restored, /tokenprof/);
  });

  it('can re-init from the copied runtime without deleting itself mid-copy', () => {
    const first = runCli(['init'], { cwd: dir });
    assert.equal(first.status, 0, first.stderr);

    const again = spawnSync(process.execPath, [withHome(dir, () => userRuntimeBinPath()), 'init'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, HOME: homeFor(dir), USERPROFILE: homeFor(dir) },
    });
    assert.equal(again.status, 0, again.stderr);
    assert.ok(fs.existsSync(withHome(dir, () => userRuntimeBinPath())));
    const data = readUserHooks(dir);
    assert.match(data.hooks.stop[0].command, /tokenprof-hook\.cjs/);
  });

  it('keeps --local as an alias for the pinned default install', () => {
    const result = runCli(['init', '--local'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = readUserHooks(dir);
    const cmd = data.hooks.postToolUse.find(isTokenprofHook).command;
    assert.ok(cmd.startsWith(process.execPath) || cmd.startsWith(`'${process.execPath}'`));
    assert.match(cmd, /tokenprof-hook\.cjs/);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
  });

  it('installs PATH-based hooks with --global', () => {
    const result = runCli(['init', '--global'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = readUserHooks(dir);
    assert.equal(data.hooks.postToolUse[0].command, 'tokenprof hook');
    assert.equal(fs.existsSync(path.join(dir, '.tokenprof', 'runtime')), false);
  });

  it('rejects combining --global and --local', () => {
    const result = runCli(['init', '--global', '--local'], { cwd: dir });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--global cannot be combined with --local/);
  });

  it('merges safely with existing non-tokenprof hooks', () => {
    const userCursor = path.join(homeFor(dir), '.cursor');
    fs.mkdirSync(userCursor, { recursive: true });
    const workspaceHooks = path.join(dir, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(workspaceHooks), { recursive: true });
    const workspaceBody = JSON.stringify({ version: 1, hooks: { postToolUse: [{ command: 'echo workspace-hook' }] } }, null, 2) + '\n';
    fs.writeFileSync(workspaceHooks, workspaceBody);
    fs.writeFileSync(
      path.join(userCursor, 'hooks.json'),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            postToolUse: [{ command: 'echo custom-hook' }],
            beforeSubmitPrompt: [{ command: 'echo keep-me' }],
          },
        },
        null,
        2
      )
    );

    const result = runCli(['init'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    assert.equal(fs.readFileSync(workspaceHooks, 'utf8'), workspaceBody);
    const data = readUserHooks(dir);
    assert.equal(data.hooks.beforeSubmitPrompt[0].command, 'echo keep-me');
    assert.ok(data.hooks.postToolUse.some((h) => h.command === 'echo custom-hook'));
    assert.ok(data.hooks.postToolUse.some(isTokenprofHook));
  });

  it('supports --command custom invocation and embeds --root', () => {
    const result = runCli(['init', '--command', '/opt/node/bin/node /opt/tokenprof/bin/tokenprof.js hook'], {
      cwd: dir,
    });
    assert.equal(result.status, 0, result.stderr);
    const data = readUserHooks(dir);
    assert.equal(
      data.hooks.stop[0].command,
      '/opt/node/bin/node /opt/tokenprof/bin/tokenprof.js hook'
    );
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
  });

  it('uses one stable user hook command for every event', () => {
    const result = runCli(['init'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = readUserHooks(dir);
    const commands = new Set();
    for (const event of ['postToolUse', 'afterShellExecution', 'afterAgentResponse', 'stop', 'preCompact', 'subagentStart', 'subagentStop']) {
      commands.add(data.hooks[event][0].command);
    }
    assert.equal(commands.size, 1);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
  });

  it('adds .tokenprof/ to .gitignore without duplicates', () => {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
    runCli(['init'], { cwd: dir });
    runCli(['init'], { cwd: dir });
    const gi = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.ok(hasTokenprofEntry(gi));
    assert.equal((gi.match(/^\.tokenprof\/$/gm) || []).length, 1);
    assert.match(gi, /node_modules\//);
  });

  it('leaves .tokenprof/ ignored when it is already present', () => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '.tokenprof/\n');
    runCli(['init'], { cwd: dir });
    const gi = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.ok(hasTokenprofEntry(gi));
    assert.equal((gi.match(/^\.tokenprof\/$/gm) || []).length, 1);
  });

  it('creates .gitignore when missing', () => {
    runCli(['init'], { cwd: dir });
    const gi = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.ok(hasTokenprofEntry(gi));
  });

  it('uninstall removes only tokenprof hooks', () => {
    const cursorDir = path.join(homeFor(dir), '.cursor');
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(
      path.join(cursorDir, 'hooks.json'),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            postToolUse: [{ command: 'echo keep' }],
            stop: [{ command: 'echo also-keep' }],
          },
        },
        null,
        2
      )
    );

    runCli(['init'], { cwd: dir });
    const afterInit = readUserHooks(dir);
    assert.ok(afterInit.hooks.postToolUse.length >= 2);

    const result = runCli(['uninstall'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    const data = readUserHooks(dir);
    assert.ok(data.hooks.postToolUse.every((h) => !isTokenprofHook(h)));
    assert.ok(data.hooks.stop.every((h) => !isTokenprofHook(h)));
    assert.equal(data.hooks.postToolUse[0].command, 'echo keep');
    assert.equal(data.hooks.stop[0].command, 'echo also-keep');
  });

  it('uninstall cleanly removes user tokenprof hooks', () => {
    runCli(['init'], { cwd: dir });
    const afterInit = readUserHooks(dir);
    afterInit.hooks.afterShellExecution.push({
      command: 'tokenprof hook afterShellExecution',
    });
    fs.writeFileSync(
      userHooksPath(homeFor(dir)),
      JSON.stringify(afterInit, null, 2) + '\n'
    );

    const result = runCli(['uninstall'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    const data = readUserHooks(dir);
    for (const event of Object.keys(data.hooks || {})) {
      assert.ok(
        (data.hooks[event] || []).every((h) => !isTokenprofHook(h)),
        `tokenprof hook left behind for ${event}`
      );
    }
  });

  it('pins Claude Code hooks to the copied runtime by default', () => {
    const result = runCli(['init', '--adapter', 'claude-code'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    const command = settings.hooks.PostToolUse[0].hooks[0].command;
    assert.ok(command.includes(withHome(dir, () => userRuntimeBinPath())));
    assert.match(command, /--adapter claude-code/);
    const gi = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.ok(hasTokenprofEntry(gi));
  });
});
