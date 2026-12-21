'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, runCli } = require('./helpers');
const { hasTokenprofEntry } = require('../src/lib/gitignore');
const { isTokenprofHook, readHooksJson } = require('../src/lib/hooks');

describe('init / uninstall', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace();
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('creates hooks.json with passive postToolUse, afterShellExecution, stop, preCompact', () => {
    const result = runCli(['init'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    const hooksPath = path.join(dir, '.cursor', 'hooks.json');
    assert.ok(fs.existsSync(hooksPath));
    const data = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.equal(data.version, 1);
    assert.ok(Array.isArray(data.hooks.postToolUse));
    assert.ok(Array.isArray(data.hooks.afterShellExecution));
    assert.ok(Array.isArray(data.hooks.afterAgentResponse));
    assert.ok(Array.isArray(data.hooks.stop));
    assert.ok(Array.isArray(data.hooks.preCompact));
    assert.ok(Array.isArray(data.hooks.subagentStart));
    assert.ok(Array.isArray(data.hooks.subagentStop));
    assert.ok(data.hooks.postToolUse.every(isTokenprofHook));
    assert.match(data.hooks.postToolUse[0].command, /tokenprof hook postToolUse/);
    assert.match(data.hooks.stop[0].command, /tokenprof hook stop/);
    assert.match(data.hooks.afterAgentResponse[0].command, /tokenprof hook afterAgentResponse/);
    assert.match(data.hooks.preCompact[0].command, /tokenprof hook preCompact/);
    assert.match(data.hooks.subagentStart[0].command, /tokenprof hook subagentStart/);
    assert.match(data.hooks.subagentStop[0].command, /tokenprof hook subagentStop/);
  });

  it('merges safely with existing non-tokenprof hooks', () => {
    const cursorDir = path.join(dir, '.cursor');
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(
      path.join(cursorDir, 'hooks.json'),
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

    const result = runCli(['init', '--local'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    const data = readHooksJson(dir);
    assert.equal(data.hooks.beforeSubmitPrompt[0].command, 'echo keep-me');
    assert.ok(data.hooks.postToolUse.some((h) => h.command === 'echo custom-hook'));
    assert.ok(data.hooks.postToolUse.some(isTokenprofHook));
    assert.match(data.hooks.postToolUse.find(isTokenprofHook).command, /node /);
    assert.match(data.hooks.postToolUse.find(isTokenprofHook).command, /tokenprof\.js hook postToolUse/);
  });

  it('supports --command custom invocation and embeds --root', () => {
    const result = runCli(['init', '--command', '/opt/node/bin/node /opt/tokenprof/bin/tokenprof.js hook'], {
      cwd: dir,
    });
    assert.equal(result.status, 0, result.stderr);
    const data = readHooksJson(dir);
    assert.equal(
      data.hooks.stop[0].command,
      `/opt/node/bin/node /opt/tokenprof/bin/tokenprof.js hook stop --root ${dir}`
    );
  });

  it('embeds --root <workspace> in every generated hook command', () => {
    const result = runCli(['init'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = readHooksJson(dir);
    for (const event of ['postToolUse', 'afterShellExecution', 'afterAgentResponse', 'stop', 'preCompact', 'subagentStart', 'subagentStop']) {
      const cmd = data.hooks[event][0].command;
      assert.match(cmd, new RegExp(`tokenprof hook ${event}`));
      assert.match(cmd, /--root /);
      assert.ok(cmd.includes(dir), `expected --root to include workspace path in: ${cmd}`);
    }
  });

  it('embeds process.execPath when using --local', () => {
    const result = runCli(['init', '--local'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = readHooksJson(dir);
    const cmd = data.hooks.postToolUse.find(isTokenprofHook).command;
    assert.ok(cmd.startsWith(process.execPath) || cmd.startsWith(`'${process.execPath}'`));
    assert.match(cmd, /tokenprof\.js hook postToolUse/);
    assert.match(cmd, /--root /);
  });

  it('adds .tokenprof/ to .gitignore without duplicates', () => {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
    runCli(['init'], { cwd: dir });
    runCli(['init'], { cwd: dir });
    const gi = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.ok(hasTokenprofEntry(gi));
    const matches = gi.match(/^\.tokenprof\/$/gm) || [];
    assert.equal(matches.length, 1);
    assert.match(gi, /node_modules\//);
  });

  it('creates .gitignore when missing', () => {
    runCli(['init'], { cwd: dir });
    const gi = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.ok(hasTokenprofEntry(gi));
  });

  it('uninstall removes only tokenprof hooks', () => {
    const cursorDir = path.join(dir, '.cursor');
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
    const afterInit = readHooksJson(dir);
    assert.ok(afterInit.hooks.postToolUse.length >= 2);

    const result = runCli(['uninstall'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    const data = readHooksJson(dir);
    assert.ok(data.hooks.postToolUse.every((h) => !isTokenprofHook(h)));
    assert.ok(data.hooks.stop.every((h) => !isTokenprofHook(h)));
    assert.equal(data.hooks.postToolUse[0].command, 'echo keep');
    assert.equal(data.hooks.stop[0].command, 'echo also-keep');
  });

  it('uninstall cleanly removes hooks that include --root', () => {
    runCli(['init', '--local'], { cwd: dir });
    const afterInit = readHooksJson(dir);
    assert.ok(afterInit.hooks.postToolUse.every((h) => h.command.includes('--root')));
    assert.ok(afterInit.hooks.stop.every((h) => h.command.includes('--root')));

    // Also leave a legacy-shaped tokenprof hook to prove both shapes are detected.
    afterInit.hooks.afterShellExecution.push({
      command: 'tokenprof hook afterShellExecution',
    });
    fs.writeFileSync(
      path.join(dir, '.cursor', 'hooks.json'),
      JSON.stringify(afterInit, null, 2) + '\n'
    );

    const result = runCli(['uninstall'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);

    const data = readHooksJson(dir);
    for (const event of Object.keys(data.hooks || {})) {
      assert.ok(
        (data.hooks[event] || []).every((h) => !isTokenprofHook(h)),
        `tokenprof hook left behind for ${event}`
      );
    }
  });
});
