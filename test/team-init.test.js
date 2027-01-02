'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempWorkspace, rmTemp, runCli } = require('./helpers');
const { detectPackageManager, installCommand } = require('../src/lib/package-manager');
const { resolveInitMode } = require('../src/commands/init');
const { readHooksJson } = require('../src/lib/hooks');
const { teamHookCommand, teamHookPath } = require('../src/lib/team-hook');
const { readEvents } = require('../src/lib/storage');
const { lookupPricing, setPricingOverrides } = require('../src/lib/pricing');

describe('init mode selection', () => {
  it('uses --mode when provided', async () => {
    assert.equal(await resolveInitMode({ mode: 'team' }), 'team');
    assert.equal(await resolveInitMode({ mode: 'personal' }), 'personal');
  });

  it('defaults to personal when stdin is not a TTY and no flag is set', async () => {
    const previous = process.env.TOKENPROF_FORCE_TTY;
    delete process.env.TOKENPROF_FORCE_TTY;
    try {
      assert.equal(await resolveInitMode({}), 'personal');
    } finally {
      if (previous == null) delete process.env.TOKENPROF_FORCE_TTY;
      else process.env.TOKENPROF_FORCE_TTY = previous;
    }
  });

  it('asks on a TTY and accepts team', async () => {
    const previous = process.env.TOKENPROF_FORCE_TTY;
    process.env.TOKENPROF_FORCE_TTY = '1';
    const dir = makeTempWorkspace('tokenprof-mode-tty-');
    try {
      const result = runCli(['init'], {
        cwd: dir,
        input: '2\nn\n',
        env: { TOKENPROF_FORCE_TTY: '1' },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Install mode:/);
      assert.match(result.stdout, /mode:\s+team/);
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      assert.equal(pkg.devDependencies.tokenprof, require('../package.json').version);
    } finally {
      if (previous == null) delete process.env.TOKENPROF_FORCE_TTY;
      else process.env.TOKENPROF_FORCE_TTY = previous;
      rmTemp(dir);
    }
  });
});

describe('package manager detection', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-pm-');
  });
  afterEach(() => {
    rmTemp(dir);
  });

  it('detects npm, pnpm, yarn, and bun from lockfiles', () => {
    assert.equal(detectPackageManager(dir), 'npm');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n');
    assert.equal(detectPackageManager(dir), 'npm');
    fs.writeFileSync(path.join(dir, 'yarn.lock'), '# yarn\n');
    assert.equal(detectPackageManager(dir), 'yarn');
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    assert.equal(detectPackageManager(dir), 'pnpm');
    fs.writeFileSync(path.join(dir, 'bun.lock'), '');
    assert.equal(detectPackageManager(dir), 'bun');
    assert.equal(installCommand('pnpm', '2.1.0'), 'pnpm add -D tokenprof@2.1.0');
    assert.equal(installCommand('yarn', '2.1.0'), 'yarn add -D tokenprof@2.1.0');
    assert.equal(installCommand('bun', '2.1.0'), 'bun add -d tokenprof@2.1.0');
    assert.equal(installCommand('npm', '2.1.0'), 'npm install --save-dev tokenprof@2.1.0');
  });
});

describe('team init / uninstall', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-team-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample-app', private: true }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  });
  afterEach(() => {
    rmTemp(dir);
  });

  it('writes shareable hooks, pins the current version, and prints the install command', () => {
    const result = runCli(['init', '--mode', 'team'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pnpm add -D tokenprof@/);
    assert.match(result.stdout, /does not use the network/);
    assert.match(result.stdout, /ignore .*\.tokenprof\/sessions\.jsonl/);
    assert.match(result.stdout, /Kept in Git: \.tokenprof\/config\.json/);
    assert.doesNotMatch(result.stdout, /ignore .*!\.tokenprof\/config\.json/);

    const hooks = readHooksJson(dir);
    assert.equal(hooks.hooks.postToolUse[0].command, teamHookCommand());
    assert.equal(hooks.hooks.subagentStart[0].command, teamHookCommand());
    assert.equal(fs.existsSync(teamHookPath(dir)), false);
    assert.doesNotMatch(teamHookCommand(), /\/Users\/|\/home\/|tokenprof@/);

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(pkg.devDependencies.tokenprof, require('../package.json').version);
    assert.equal(fs.existsSync(path.join(dir, '.tokenprof', 'runtime')), false);
  });

  it('updates team gitignore idempotently and keeps config.json commitable', () => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '.tokenprof/\n.cursor/hooks.json\nnode_modules/\n');
    const first = runCli(['init', '--mode', 'team'], { cwd: dir });
    const second = runCli(['init', '--mode', 'team'], { cwd: dir });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.match(first.stdout, /Kept in Git: \.tokenprof\/config\.json/);
    assert.match(second.stdout, /already ignored/);
    assert.match(second.stdout, /Kept in Git: \.tokenprof\/config\.json/);
    assert.doesNotMatch(second.stdout, /!\.tokenprof\/config\.json/);
    const gi = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.equal((gi.match(/^\.tokenprof\/sessions\.jsonl$/gm) || []).length, 1);
    assert.equal((gi.match(/^!\.tokenprof\/config\.json$/gm) || []).length, 1);
    assert.doesNotMatch(gi, /^\.tokenprof\/$/m);
    assert.doesNotMatch(gi, /^\.cursor\/hooks\.json$/m);
    assert.match(gi, /node_modules\//);
  });

  it('no-ops when node_modules/tokenprof is missing', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const hook = spawnSync('sh', ['-c', teamHookCommand()], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'postToolUse', conversation_id: 'sess-missing', tool_name: 'Read', workspace_roots: [dir] }),
      encoding: 'utf8',
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout, '');
    assert.equal(readEvents(dir).length, 0);

    const start = spawnSync('sh', ['-c', teamHookCommand()], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'subagentStart', workspace_roots: [dir] }),
      encoding: 'utf8',
    });
    assert.equal(start.status, 0, start.stderr);
    assert.equal(start.stdout, '{"permission":"allow"}\n');
  });

  it('replaces personal hooks so sessions are not recorded twice', () => {
    const personal = runCli(['init', '--mode', 'personal'], { cwd: dir });
    assert.equal(personal.status, 0, personal.stderr);
    const team = runCli(['init', '--mode', 'team', '--yes'], {
      cwd: dir,
      env: { PATH: '/usr/bin:/bin' },
    });
    // --yes may try the package manager; hooks must still be team-only.
    const hooks = readHooksJson(dir);
    const commands = hooks.hooks.postToolUse.map((entry) => entry.command);
    assert.equal(commands.length, 1);
    assert.equal(commands[0], teamHookCommand());
    assert.match(team.stdout + team.stderr, /Personal tokenprof hooks|mode:\s+team/);
  });

  it('uninstalls team hooks and prints the package-manager removal command', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const before = fs.readFileSync(path.join(dir, 'package.json'));
    const result = runCli(['uninstall'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
    assert.match(result.stdout, /Deleted .*hooks\.json/);
    assert.match(result.stdout, /pnpm remove -D tokenprof/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'package.json')), before);
  });

  it('uninstalls personal hooks without touching package.json', () => {
    runCli(['init', '--mode', 'personal'], { cwd: dir });
    const result = runCli(['uninstall'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(pkg.devDependencies, undefined);
    assert.equal(fs.existsSync(teamHookPath(dir)), false);
  });
});

describe('shared config', () => {
  it('applies pricing overrides from .tokenprof/config.json', () => {
    setPricingOverrides({
      'example-model': { input: 9, output: 9, cacheRead: 1, cacheWrite: 1 },
    });
    const priced = lookupPricing('example-model');
    assert.equal(priced.input, 9);
    setPricingOverrides({});
  });
});
