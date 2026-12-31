'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempWorkspace, rmTemp, runCli, BIN } = require('./helpers');
const { runtimeDir, runtimeBinPath } = require('../src/lib/runtime');
const { readHooksJson } = require('../src/lib/hooks');
const {
  runtimeStaleWarning,
  publishedStaleWarning,
  UPDATE_COMMAND,
} = require('../src/lib/update-check');

const CURRENT_VERSION = require('../package.json').version;

function readRuntimeVersion(dir) {
  return JSON.parse(fs.readFileSync(path.join(runtimeDir(dir), 'package.json'), 'utf8')).version;
}

function stampRuntime(dir, version, marker) {
  const pkgPath = path.join(runtimeDir(dir), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = version;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  if (marker) {
    fs.writeFileSync(path.join(runtimeDir(dir), 'src', 'ui', 'dashboard.html'), marker, 'utf8');
  }
}

describe('stale version warnings', () => {
  it('builds a published-version warning without failing', () => {
    const warning = publishedStaleWarning('1.13.0', '1.14.0');
    assert.match(warning, /1\.13\.0 is older than the published 1\.14\.0/);
    assert.match(warning, new RegExp(UPDATE_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(publishedStaleWarning('1.14.0', '1.14.0'), null);
    assert.equal(publishedStaleWarning('1.15.1', '1.14.0'), null);
  });

  it('warns on a user-facing command when the CLI is older than npm', () => {
    const dir = makeTempWorkspace();
    try {
      const init = runCli(['init'], { cwd: dir });
      assert.equal(init.status, 0, init.stderr);

      const report = runCli(['report'], {
        cwd: dir,
        env: {
          TOKENPROF_FORCE_UPDATE_CHECK: '1',
          TOKENPROF_LATEST_VERSION: '9.9.9',
        },
      });
      assert.equal(report.status, 0, report.stderr);
      assert.match(report.stderr, new RegExp(`${CURRENT_VERSION} is older than the published 9\\.9\\.9`));
      assert.match(report.stderr, /npx tokenprof@latest update/);
    } finally {
      rmTemp(dir);
    }
  });

  it('warns when .tokenprof/runtime is older than the CLI being run', () => {
    const dir = makeTempWorkspace();
    try {
      runCli(['init'], { cwd: dir });
      const { installRuntime } = require('../src/lib/runtime');
      installRuntime(dir);
      stampRuntime(dir, '1.0.0', 'stale-runtime\n');

      const report = runCli(['report'], { cwd: dir });
      assert.equal(report.status, 0, report.stderr);
      assert.match(
        report.stderr,
        new RegExp(`\\.tokenprof/runtime/ is 1\\.0\\.0, older than this CLI \\(${CURRENT_VERSION}\\)`)
      );
      assert.match(report.stderr, /Updated \.tokenprof\/runtime from 1\.0\.0 to /);
      assert.equal(readRuntimeVersion(dir), CURRENT_VERSION);
    } finally {
      rmTemp(dir);
    }
  });

  it('does not fail the command solely because of a warning', () => {
    const dir = makeTempWorkspace();
    try {
      runCli(['init'], { cwd: dir });
      const report = runCli(['report', '--json'], {
        cwd: dir,
        env: {
          TOKENPROF_FORCE_UPDATE_CHECK: '1',
          TOKENPROF_LATEST_VERSION: '9.9.9',
        },
      });
      assert.equal(report.status, 0, report.stderr);
      JSON.parse(report.stdout);
      assert.match(report.stderr, /older than the published 9\.9\.9/);
    } finally {
      rmTemp(dir);
    }
  });

  it('does not check npm or warn on hook invocations', () => {
    const dir = makeTempWorkspace();
    try {
      runCli(['init'], { cwd: dir });
      require('../src/lib/runtime').installRuntime(dir);
      stampRuntime(dir, '1.0.0');

      const hook = spawnSync(
        process.execPath,
        [BIN, 'hook', 'postToolUse', '--root', dir],
        {
          cwd: dir,
          input: JSON.stringify({
            conversation_id: 'sess-no-warn',
            tool_name: 'Read',
            tool_input: { path: path.join(dir, 'file.ts') },
          }),
          encoding: 'utf8',
          env: {
            ...process.env,
            TOKENPROF_FORCE_UPDATE_CHECK: '1',
            TOKENPROF_LATEST_VERSION: '9.9.9',
          },
        }
      );
      assert.equal(hook.status, 0, hook.stderr);
      assert.equal(hook.stderr.includes('older than'), false);
      assert.equal(hook.stdout.includes('older than'), false);
      assert.equal(readRuntimeVersion(dir), '1.0.0');
    } finally {
      rmTemp(dir);
    }
  });

  it('runtimeStaleWarning is silent when versions match', () => {
    const dir = makeTempWorkspace();
    try {
      runCli(['init'], { cwd: dir });
      assert.equal(runtimeStaleWarning(dir, CURRENT_VERSION), null);
    } finally {
      rmTemp(dir);
    }
  });
});

describe('tokenprof update', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace();
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('lists update in --help', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tokenprof update/);
  });

  it('refreshes the copied runtime and hooks without writing package.json', () => {
    const init = runCli(['init'], { cwd: dir });
    assert.equal(init.status, 0, init.stderr);
    const { installRuntime } = require('../src/lib/runtime');
    installRuntime(dir);
    stampRuntime(dir, '1.0.0', 'stale-runtime\n');
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.cursor', 'hooks.json'),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            postToolUse: [
              {
                command: `${process.execPath} ${runtimeBinPath(dir)} hook postToolUse --root ${dir}`,
              },
            ],
          },
        },
        null,
        2
      ) + '\n'
    );

    const update = runCli(['update'], { cwd: dir });
    assert.equal(update.status, 0, update.stderr);
    assert.equal(readRuntimeVersion(dir), CURRENT_VERSION);
    const restored = fs.readFileSync(path.join(runtimeDir(dir), 'src', 'ui', 'dashboard.html'), 'utf8');
    assert.notEqual(restored, 'stale-runtime\n');
    assert.equal(fs.existsSync(path.join(dir, 'package.json')), false);

    const { homeFor } = require('./helpers');
    const { userHooksPath } = require('../src/lib/user-hook');
    const hooks = JSON.parse(fs.readFileSync(userHooksPath(homeFor(dir)), 'utf8'));
    assert.ok(hooks.hooks.stop);
    assert.match(hooks.hooks.stop[0].command, /tokenprof-hook\.cjs/);
    assert.match(update.stdout, /Updated tokenprof to /);
    assert.match(update.stdout, /user runtime/);
  });

  it('keeps a --global install on PATH hooks and does not add a runtime copy requirement', () => {
    const init = runCli(['init', '--global'], { cwd: dir });
    assert.equal(init.status, 0, init.stderr);

    const update = runCli(['update'], { cwd: dir });
    assert.equal(update.status, 0, update.stderr);
    const { homeFor } = require('./helpers');
    const { userHooksPath } = require('../src/lib/user-hook');
    const hooks = JSON.parse(fs.readFileSync(userHooksPath(homeFor(dir)), 'utf8'));
    assert.equal(hooks.hooks.postToolUse[0].command, 'tokenprof hook');
    assert.equal(fs.existsSync(runtimeDir(dir)), false);
    assert.equal(fs.existsSync(path.join(dir, 'package.json')), false);
  });

  it('fetches latest tokenprof when the running CLI is behind npm', () => {
    runCli(['init'], { cwd: dir });
    const marker = path.join(dir, 'delegated.txt');
    const runner = path.join(dir, 'fake-latest.js');
    fs.writeFileSync(
      runner,
      `'use strict';
const fs = require('node:fs');
fs.writeFileSync(process.env.TOKENPROF_UPDATE_MARKER, process.argv.slice(2).join(' ') + '\\n');
process.stdout.write('delegated-update\\n');
`,
      'utf8'
    );

    const update = runCli(['update'], {
      cwd: dir,
      env: {
        TOKENPROF_FORCE_UPDATE_CHECK: '1',
        TOKENPROF_LATEST_VERSION: '9.9.9',
        TOKENPROF_UPDATE_RUNNER: runner,
        TOKENPROF_UPDATE_MARKER: marker,
      },
    });
    assert.equal(update.status, 0, update.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'update');
    assert.match(update.stdout, /delegated-update/);
    assert.match(update.stderr, /Fetching tokenprof@latest/);
  });

  it('does not recurse when the latest process is already delegated', () => {
    runCli(['init'], { cwd: dir });
    require('../src/lib/runtime').installRuntime(dir);
    stampRuntime(dir, '1.0.0', 'stale-runtime\n');

    const update = runCli(['update'], {
      cwd: dir,
      env: {
        TOKENPROF_FORCE_UPDATE_CHECK: '1',
        TOKENPROF_LATEST_VERSION: '9.9.9',
        TOKENPROF_UPDATE_DELEGATED: '1',
      },
    });
    assert.equal(update.status, 0, update.stderr);
    assert.equal(readRuntimeVersion(dir), CURRENT_VERSION);
    assert.equal(update.stdout.includes('delegated-update'), false);
  });
});
