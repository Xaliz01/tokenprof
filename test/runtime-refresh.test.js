'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempWorkspace, rmTemp, runCli } = require('./helpers');
const {
  runtimeDir,
  runtimeBinPath,
  compareVersions,
  maybeRefreshRuntime,
  packageRoot,
} = require('../src/lib/runtime');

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
    // Stamp a file the CLI does not need so a copied runtime can still run.
    fs.writeFileSync(path.join(runtimeDir(dir), 'src', 'ui', 'dashboard.html'), marker, 'utf8');
  }
}

function readRuntimeMarker(dir) {
  return fs.readFileSync(path.join(runtimeDir(dir), 'src', 'ui', 'dashboard.html'), 'utf8');
}

describe('compareVersions', () => {
  it('orders dotted numeric versions', () => {
    assert.equal(compareVersions('1.13.0', '1.12.1'), 1);
    assert.equal(compareVersions('1.12.1', '1.13.0'), -1);
    assert.equal(compareVersions('1.13.0', '1.13.0'), 0);
    assert.equal(compareVersions('2.0.0', '1.99.9'), 1);
  });
});

describe('runtime refresh', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace();
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('first init copies the running version into .tokenprof/runtime without touching package.json', () => {
    const result = runCli(['init'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readRuntimeVersion(dir), CURRENT_VERSION);
    assert.equal(fs.existsSync(path.join(dir, 'package.json')), false);
    assert.match(result.stdout, new RegExp(`version: ${CURRENT_VERSION}`));
  });

  it('a newer command refreshes a stale copied runtime', () => {
    const init = runCli(['init'], { cwd: dir });
    assert.equal(init.status, 0, init.stderr);
    stampRuntime(dir, '1.0.0', 'stale-runtime\n');

    const report = runCli(['report'], { cwd: dir });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stderr, /Updated \.tokenprof\/runtime from 1\.0\.0 to /);
    assert.equal(readRuntimeVersion(dir), CURRENT_VERSION);
    const restored = readRuntimeMarker(dir);
    assert.notEqual(restored, 'stale-runtime\n');
    assert.match(restored, /tokenprof/);
  });

  it('does not refresh when the copied runtime is already current or newer', () => {
    runCli(['init'], { cwd: dir });
    stampRuntime(dir, CURRENT_VERSION, 'keep-current\n');

    const same = runCli(['report'], { cwd: dir });
    assert.equal(same.status, 0, same.stderr);
    assert.equal(same.stderr.includes('Updated .tokenprof/runtime'), false);
    assert.equal(readRuntimeMarker(dir), 'keep-current\n');

    stampRuntime(dir, '9.9.9', 'keep-newer\n');
    const olderCli = runCli(['report'], { cwd: dir });
    assert.equal(olderCli.status, 0, olderCli.stderr);
    assert.equal(readRuntimeVersion(dir), '9.9.9');
    assert.equal(readRuntimeMarker(dir), 'keep-newer\n');
  });

  it('does not refresh by running a command from the copied older runtime', () => {
    runCli(['init'], { cwd: dir });
    stampRuntime(dir, '1.0.0', 'stale-runtime\n');

    const fromCopy = spawnSync(process.execPath, [runtimeBinPath(dir), 'report'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(fromCopy.status, 0, fromCopy.stderr);
    assert.equal(readRuntimeVersion(dir), '1.0.0');
    assert.equal(readRuntimeMarker(dir), 'stale-runtime\n');
  });

  it('does not upgrade by re-running init from the copied older runtime', () => {
    runCli(['init'], { cwd: dir });
    stampRuntime(dir, '1.0.0', 'stale-runtime\n');

    const fromCopy = spawnSync(process.execPath, [runtimeBinPath(dir), 'init'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(fromCopy.status, 0, fromCopy.stderr);
    assert.equal(readRuntimeVersion(dir), '1.0.0');
    assert.equal(readRuntimeMarker(dir), 'stale-runtime\n');
  });

  it('hooks do not refresh the copied runtime', () => {
    runCli(['init'], { cwd: dir });
    stampRuntime(dir, '1.0.0', 'stale-runtime\n');

    const hook = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../bin/tokenprof.js'), 'hook', 'postToolUse', '--root', dir],
      {
        cwd: dir,
        input: JSON.stringify({
          conversation_id: 'sess-no-refresh',
          tool_name: 'Read',
          tool_input: { path: path.join(dir, 'file.ts') },
        }),
        encoding: 'utf8',
      }
    );
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(readRuntimeVersion(dir), '1.0.0');
    assert.equal(readRuntimeMarker(dir), 'stale-runtime\n');
  });

  it('maybeRefreshRuntime skips workspaces that were never initialized', () => {
    const result = maybeRefreshRuntime(dir, { sourceRoot: packageRoot() });
    assert.equal(result.refreshed, false);
    assert.equal(result.reason, 'no-runtime');
    assert.equal(fs.existsSync(runtimeDir(dir)), false);
  });
});
