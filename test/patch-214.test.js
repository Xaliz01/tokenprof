'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, homeFor, rmTemp, runCli } = require('./helpers');
const { teamHookCommand } = require('../src/lib/team-hook');
const { userHooksPath } = require('../src/lib/user-hook');

function projectHooks(dir) {
  return path.join(dir, '.cursor', 'hooks.json');
}

function writeProjectHooks(dir, data) {
  fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
  fs.writeFileSync(projectHooks(dir), JSON.stringify(data, null, 2) + '\n');
}

describe('2.1.4 project hooks cleanup', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-214-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo","private":true}\n');
  });
  afterEach(() => rmTemp(dir));

  it('personal init does not create a project hooks file', () => {
    const result = runCli(['init', '--mode', 'personal'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(projectHooks(dir)), false);
    assert.match(result.stdout, /project hooks: none/);
    assert.equal(fs.existsSync(userHooksPath(homeFor(dir))), true);
  });

  it('deletes the project hooks file when team hooks were the only entries', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    assert.equal(fs.existsSync(projectHooks(dir)), true);
    const result = runCli(['init', '--mode', 'personal', '--yes'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(fs.existsSync(projectHooks(dir)), false);
    assert.match(result.stdout, /project hooks: deleted/);
    const user = JSON.parse(fs.readFileSync(userHooksPath(homeFor(dir)), 'utf8'));
    assert.equal(user.hooks.stop[0].command.includes('tokenprof-hook.cjs'), true);
  });

  it('keeps other project hooks when switching from team to personal', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const hooks = JSON.parse(fs.readFileSync(projectHooks(dir), 'utf8'));
    hooks.hooks.postToolUse.push({ command: 'echo keep-project' });
    hooks.note = 'keep-me';
    fs.writeFileSync(projectHooks(dir), JSON.stringify(hooks, null, 2) + '\n');

    const result = runCli(['init', '--mode', 'personal', '--yes'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const kept = JSON.parse(fs.readFileSync(projectHooks(dir), 'utf8'));
    assert.equal(kept.note, 'keep-me');
    assert.deepEqual(kept.hooks.postToolUse, [{ command: 'echo keep-project' }]);
    assert.equal(JSON.stringify(kept).includes('tokenprof'), false);
    assert.match(result.stdout, /project hooks: removed/);
  });

  it('deletes the project hooks file again after personal to team to personal', () => {
    runCli(['init', '--mode', 'personal'], { cwd: dir });
    runCli(['init', '--mode', 'team', '--yes'], { cwd: dir, env: { PATH: '/usr/bin:/bin' } });
    assert.equal(JSON.parse(fs.readFileSync(projectHooks(dir), 'utf8')).hooks.stop[0].command, teamHookCommand());
    const result = runCli(['init', '--mode', 'personal', '--yes'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(fs.existsSync(projectHooks(dir)), false);
  });

  it('uninstall deletes an empty project hooks file and keeps other hooks', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const removed = runCli(['uninstall', '--yes'], { cwd: dir, env: { PATH: '/usr/bin:/bin' } });
    assert.equal(removed.status, 0, removed.stderr + removed.stdout);
    assert.equal(fs.existsSync(projectHooks(dir)), false);
    assert.match(removed.stdout, /Deleted .*hooks\.json/);

    writeProjectHooks(dir, {
      version: 1,
      hooks: {
        stop: [{ command: teamHookCommand() }, { command: 'echo keep-project' }],
      },
    });
    const kept = runCli(['uninstall', '--yes'], { cwd: dir });
    assert.equal(kept.status, 0, kept.stderr);
    const data = JSON.parse(fs.readFileSync(projectHooks(dir), 'utf8'));
    assert.deepEqual(data.hooks.stop, [{ command: 'echo keep-project' }]);
  });

  it('removes a leftover empty project hooks file on personal init', () => {
    writeProjectHooks(dir, { version: 1, hooks: {} });
    const result = runCli(['init', '--mode', 'personal'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(projectHooks(dir)), false);
    assert.match(result.stdout, /project hooks: deleted/);
  });

  it('removes a stale repo runtime with --yes and reports it otherwise', () => {
    const runtime = path.join(dir, '.tokenprof', 'runtime');
    fs.mkdirSync(path.join(runtime, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(runtime, 'src', 'lib'), { recursive: true });

    const doctor = runCli(['doctor'], { cwd: dir });
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /repo runtime: .*unused by personal hooks/);

    const left = runCli(['init', '--mode', 'personal'], { cwd: dir });
    assert.equal(left.status, 0, left.stderr);
    assert.equal(fs.existsSync(runtime), true);
    assert.match(left.stdout, /left stale repo runtime/);
    assert.match(left.stdout, /--yes/);

    const cleaned = runCli(['init', '--mode', 'personal', '--yes'], { cwd: dir });
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.equal(fs.existsSync(runtime), false);
    assert.match(cleaned.stdout, /removed stale repo runtime/);
    assert.equal(fs.existsSync(path.join(dir, '.tokenprof', 'sessions.jsonl')), false);
  });
});
