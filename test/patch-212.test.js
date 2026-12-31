'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempWorkspace, homeFor, rmTemp, runCli, BIN } = require('./helpers');
const { teamHookCommand } = require('../src/lib/team-hook');
const { userHooksPath, userHookCommand } = require('../src/lib/user-hook');
const { readEvents } = require('../src/lib/storage');
const { redactHookText } = require('../src/lib/hook-log');

function readUserHooks(dir) {
  return JSON.parse(fs.readFileSync(userHooksPath(homeFor(dir)), 'utf8'));
}

function runPty(args, options = {}) {
  const script = `
import os, pty, select, time, signal, sys
cwd, timeout, answers = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.environ["TOKENPROF_SKIP_UPDATE_CHECK"] = "1"
    os.environ["HOME"] = sys.argv[0] and os.environ.get("HOME", "")
    os.execvp(sys.executable.replace("python3", "node") if False else "node", ["node", ${JSON.stringify(BIN)}, *${JSON.stringify(args)}])
out = b""
sent = 0
deadline = time.time() + timeout
exited = False
status = None
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.1)
    if fd in r:
        try:
            chunk = os.read(fd, 8192)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
        text = out.decode("utf-8", "replace")
        prompts = text.count("Choice [1]:") + text.count("[y/N]:")
        if sent < len(answers) and prompts > sent:
            os.write(fd, (answers[sent] + "\\n").encode())
            sent += 1
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        exited = True
        status = st
        break
if not exited:
    os.kill(pid, signal.SIGTERM)
    os.waitpid(pid, 0)
print(out.decode("utf-8", "replace"))
print("EXITED", exited)
print("STATUS", status)
`;
  // The python snippet above is awkward; use a dedicated runner instead.
  void script;
  const runner = path.join(options.cwd, '.pty-run.py');
  fs.writeFileSync(
    runner,
    `import os, pty, select, time, signal, sys, json
cwd = sys.argv[1]
home = sys.argv[2]
timeout = float(sys.argv[3])
answers = sys.argv[4:]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.environ["TOKENPROF_SKIP_UPDATE_CHECK"] = "1"
    os.environ["HOME"] = home
    os.environ["USERPROFILE"] = home
    os.execvp("node", ["node", ${JSON.stringify(BIN)}] + ${JSON.stringify(args)})
out = b""
sent = 0
deadline = time.time() + timeout
exited = False
status = None
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if fd in ready:
        try:
            chunk = os.read(fd, 8192)
        except OSError:
            chunk = b""
        if chunk:
            out += chunk
            text = out.decode("utf-8", "replace")
            prompts = text.count("Choice [1]:") + text.count("[y/N]:")
            if sent < len(answers) and prompts > sent:
                os.write(fd, (answers[sent] + "\\n").encode())
                sent += 1
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        exited = True
        status = os.WEXITSTATUS(st) if os.WIFEXITED(st) else 1
        break
if not exited:
    try:
        wpid, st = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            exited = True
            status = os.WEXITSTATUS(st) if os.WIFEXITED(st) else 1
        else:
            os.kill(pid, signal.SIGTERM)
            os.waitpid(pid, 0)
    except ProcessLookupError:
        exited = True
        status = 0
sys.stdout.write(out.decode("utf-8", "replace"))
sys.stdout.write("\\nEXITED %s\\nSTATUS %s\\n" % (exited, status))
`
  );
  const result = spawnSync('python3', [runner, options.cwd, homeFor(options.cwd), String(options.timeout || 6), ...(options.answers || [])], {
    encoding: 'utf8',
    timeout: ((options.timeout || 6) + 2) * 1000,
  });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    exited: /EXITED True/.test(result.stdout || ''),
  };
}

describe('2.1.2 init prompts and personal safety', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-212-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo","private":true}\n');
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  });
  afterEach(() => rmTemp(dir));

  it('prints the mode question on a TTY and exits after the answer', () => {
    const result = runPty(['init'], { cwd: dir, answers: ['1'], timeout: 6 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Install mode:/);
    assert.match(result.stdout, /Choice \[1\]:/);
    assert.match(result.stdout, /EXITED True/);
    assert.match(result.stdout, /STATUS 0/);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
    assert.ok(readUserHooks(dir).hooks.postToolUse);
  });

  it('exits immediately when stdin is not a TTY', () => {
    const started = Date.now();
    const result = runCli(['init'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Date.now() - started < 4000);
    assert.doesNotMatch(result.stdout, /Install mode:/);
  });

  it('leaves package.json and the lockfile byte-identical in personal mode', () => {
    const pkg = fs.readFileSync(path.join(dir, 'package.json'));
    const lock = fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'));
    const result = runCli(['init', '--mode', 'personal'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'package.json')), pkg);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'pnpm-lock.yaml')), lock);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
  });
});

describe('2.1.2 team hooks', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-212-team-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo","private":true,"type":"module"}\n');
  });
  afterEach(() => rmTemp(dir));

  it('writes one stable command and does not rewrite hooks.json on the second init', () => {
    const first = runCli(['init', '--mode', 'team'], { cwd: dir });
    assert.equal(first.status, 0, first.stderr);
    const hooksPath = path.join(dir, '.cursor', 'hooks.json');
    const before = fs.readFileSync(hooksPath);
    const past = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(hooksPath, past, past);
    const second = runCli(['init', '--mode', 'team'], { cwd: dir });
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(fs.readFileSync(hooksPath), before);
    assert.equal(fs.statSync(hooksPath).mtime.toISOString(), past.toISOString());
    const hooks = JSON.parse(before.toString('utf8'));
    const command = teamHookCommand();
    for (const event of Object.keys(hooks.hooks)) {
      assert.equal(hooks.hooks[event][0].command, command);
    }
    assert.doesNotMatch(command, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(command, /2\.1\.2/);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'tokenprof-hook.js')), false);
  });

  it('records from a foreign cwd with a pnpm-style symlink and no nvm on PATH', () => {
    for (const type of ['module', 'commonjs']) {
      const root = makeTempWorkspace(`tokenprof-212-${type}-`);
      try {
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', private: true, type }) + '\n');
        const init = runCli(['init', '--mode', 'team'], { cwd: root });
        assert.equal(init.status, 0, init.stderr);

        const store = path.join(root, 'node_modules', '.pnpm', 'tokenprof@2.1.2', 'node_modules', 'tokenprof');
        fs.mkdirSync(path.join(store, 'bin'), { recursive: true });
        fs.cpSync(path.resolve(__dirname, '..', 'bin'), path.join(store, 'bin'), { recursive: true });
        fs.cpSync(path.resolve(__dirname, '..', 'src'), path.join(store, 'src'), { recursive: true });
        fs.copyFileSync(path.resolve(__dirname, '..', 'package.json'), path.join(store, 'package.json'));
        fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
        fs.symlinkSync(path.join('.pnpm', 'tokenprof@2.1.2', 'node_modules', 'tokenprof'), path.join(root, 'node_modules', 'tokenprof'));
        fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
        fs.writeFileSync(path.join(root, 'node_modules', '.bin', 'tokenprof'), '#!/bin/sh\necho shim\n');

        const nodeDir = path.dirname(process.execPath);
        const other = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenprof-cwd-'));
        const hook = spawnSync('sh', ['-c', teamHookCommand()], {
          cwd: other,
          input: JSON.stringify({
            hook_event_name: 'postToolUse',
            conversation_id: `sess-${type}`,
            tool_name: 'Read',
            tool_input: { path: path.join(root, 'a.ts') },
            workspace_roots: [root],
          }),
          encoding: 'utf8',
          env: { ...process.env, PATH: `${nodeDir}:/usr/bin:/bin`, HOME: homeFor(root) },
        });
        assert.equal(hook.status, 0, hook.stderr);
        const events = readEvents(root);
        assert.equal(events.length, 1);
        assert.equal(events[0].session_id, `sess-${type}`);
        fs.rmSync(other, { recursive: true, force: true });
      } finally {
        rmTemp(root);
      }
    }
  });

  it('migrates a legacy .cursor/tokenprof-hook.js wrapper', () => {
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor', 'tokenprof-hook.js'), 'const fs = require("node:fs");\n');
    fs.writeFileSync(
      path.join(dir, '.cursor', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { postToolUse: [{ command: 'node .cursor/tokenprof-hook.js postToolUse' }] },
      }, null, 2) + '\n'
    );
    const result = runCli(['init', '--mode', 'team'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'tokenprof-hook.js')), false);
    const hooks = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
    assert.equal(hooks.hooks.postToolUse[0].command, teamHookCommand());
    assert.match(result.stdout, /migrated:/);
  });
});

describe('2.1.2 migrations and uninstall', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-212-mig-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo","private":true}\n');
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    fs.writeFileSync(path.join(dir, '.tokenprof-keep'), 'keep\n');
  });
  afterEach(() => rmTemp(dir));

  function installFakePnpm() {
    const binDir = path.join(dir, '.fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const log = path.join(dir, 'pnpm-args.txt');
    fs.writeFileSync(
      path.join(binDir, 'pnpm'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\nnode -e 'const fs=require("fs"); const p="package.json"; const pkg=JSON.parse(fs.readFileSync(p,"utf8")); if(pkg.devDependencies){ delete pkg.devDependencies.tokenprof; if(!Object.keys(pkg.devDependencies).length) delete pkg.devDependencies;} fs.writeFileSync(p, JSON.stringify(pkg,null,2)+"\\n"); fs.writeFileSync("pnpm-lock.yaml", "lockfileVersion: 9\\nimporters: {}\\n");'\n`
    );
    fs.chmodSync(path.join(binDir, 'pnpm'), 0o755);
    return { binDir, log };
  }

  it('asks before removing a team setup and leaves it when the answer is no', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const hooksBefore = fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'));
    const result = runCli(['init', '--mode', 'personal'], {
      cwd: dir,
      input: 'n\n',
      env: { TOKENPROF_FORCE_TTY: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /shared team tokenprof setup/);
    assert.deepEqual(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json')), hooksBefore);
  });

  it('removes the team setup after confirmation and does not edit the lockfile by hand', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    fs.mkdirSync(path.join(dir, '.tokenprof'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.tokenprof', 'sessions.jsonl'), '{"session_id":"keep"}\n');
    const fake = installFakePnpm();
    const result = runCli(['init', '--mode', 'personal', '--yes'], {
      cwd: dir,
      env: { PATH: `${fake.binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(fs.readFileSync(path.join(fake.log), 'utf8').trim().split('\n').join(' '), 'remove -D tokenprof');
    assert.equal(fs.readFileSync(path.join(dir, '.tokenprof', 'sessions.jsonl'), 'utf8'), '{"session_id":"keep"}\n');
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')) ? JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'))).includes('tokenprof') : false, false);
    assert.ok(readUserHooks(dir).hooks.stop);
  });

  it('prints removal commands for a team repo when personal init is non-interactive', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const before = fs.readFileSync(path.join(dir, 'package.json'));
    const result = runCli(['init', '--mode', 'personal'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pnpm remove -D tokenprof/);
    assert.match(result.stdout, /--yes/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'package.json')), before);
    assert.ok(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')));
  });

  it('asks before removing personal hooks when switching to team', () => {
    runCli(['init', '--mode', 'personal'], { cwd: dir });
    const result = runCli(['init', '--mode', 'team'], {
      cwd: dir,
      input: 'n\n',
      env: { TOKENPROF_FORCE_TTY: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Personal tokenprof hooks/);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
    assert.ok(readUserHooks(dir).hooks.stop);
  });

  it('removes personal setup when switching to team with --yes and keeps sessions', () => {
    runCli(['init', '--mode', 'personal'], { cwd: dir });
    fs.writeFileSync(path.join(dir, '.tokenprof', 'sessions.jsonl'), '{"session_id":"keep"}\n');
    const result = runCli(['init', '--mode', 'team', '--yes'], {
      cwd: dir,
      env: { PATH: '/usr/bin:/bin' },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /removed personal setup/);
    assert.equal(fs.readFileSync(path.join(dir, '.tokenprof', 'sessions.jsonl'), 'utf8'), '{"session_id":"keep"}\n');
    const user = readUserHooks(dir);
    const left = Object.values(user.hooks || {}).flat().some((entry) => String(entry.command || '').includes('tokenprof'));
    assert.equal(left, false);
    const hooks = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
    assert.equal(hooks.hooks.postToolUse[0].command, teamHookCommand());
  });

  it('prints what to do when team init finds personal hooks and stdin is not a TTY', () => {
    runCli(['init', '--mode', 'personal'], { cwd: dir });
    const result = runCli(['init', '--mode', 'team'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tokenprof init --mode team --yes/);
    assert.equal(fs.existsSync(path.join(dir, '.cursor', 'hooks.json')), false);
  });

  it('uninstalls a team dependency through the package manager', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const fake = installFakePnpm();
    const lockBefore = fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8');
    const result = runCli(['uninstall', '--yes'], {
      cwd: dir,
      env: { PATH: `${fake.binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(fs.readFileSync(fake.log, 'utf8').trim().split('\n').join(' '), 'remove -D tokenprof');
    assert.notEqual(fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8'), lockBefore);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(pkg.devDependencies, undefined);
  });

  it('redacts secrets in hook error text', () => {
    assert.equal(redactHookText('boom token=secret-value'), 'boom token=[redacted]');
  });

  it('writes a redacted hook-errors.log when a team hook process fails', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const bin = path.join(dir, 'node_modules', 'tokenprof', 'bin', 'tokenprof.js');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, 'process.stderr.write("boom token=secret-value\\n"); process.exit(2);\n');
    const hook = spawnSync('sh', ['-c', teamHookCommand()], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'postToolUse', workspace_roots: [dir] }),
      encoding: 'utf8',
    });
    assert.equal(hook.status, 0, hook.stderr);
    const log = fs.readFileSync(path.join(dir, '.tokenprof', 'hook-errors.log'), 'utf8');
    assert.match(log, /token=\[redacted\]/);
    assert.doesNotMatch(log, /secret-value/);
  });

  it('writes a redacted hook-errors.log when a personal hook process fails', () => {
    runCli(['init', '--mode', 'personal'], { cwd: dir });
    const runtimeBin = path.join(homeFor(dir), '.cursor', 'tokenprof', 'runtime', 'bin', 'tokenprof.js');
    fs.writeFileSync(runtimeBin, 'process.stderr.write("boom password=hunter2\\n"); process.exit(2);\n');
    const hook = spawnSync('sh', ['-c', userHookCommand({ home: homeFor(dir) })], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'postToolUse', workspace_roots: [dir] }),
      encoding: 'utf8',
      env: { ...process.env, HOME: homeFor(dir), USERPROFILE: homeFor(dir) },
    });
    assert.equal(hook.status, 0, hook.stderr);
    const log = fs.readFileSync(path.join(dir, '.tokenprof', 'hook-errors.log'), 'utf8');
    assert.match(log, /password=\[redacted\]/);
    assert.doesNotMatch(log, /hunter2/);
  });

  it('doctor reports mode, hook files, and session path', () => {
    runCli(['init', '--mode', 'team'], { cwd: dir });
    const result = runCli(['doctor'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /mode: team/);
    assert.match(result.stdout, /project hooks:/);
    assert.match(result.stdout, /user hooks:/);
    assert.match(result.stdout, /sessions:/);
    assert.match(result.stdout, /team command stable: yes/);
  });
});
