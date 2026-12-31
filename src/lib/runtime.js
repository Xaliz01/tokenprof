'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');

const RUNTIME_ENTRIES = ['bin', 'src', 'package.json'];

function packageRoot() {
  return path.resolve(__dirname, '../..');
}

function runtimeDir(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'runtime');
}

function runtimeBinPath(workspaceRoot) {
  return path.join(runtimeDir(workspaceRoot), 'bin', 'tokenprof.js');
}

function readPackageVersion(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function packageVersion(root = packageRoot()) {
  return readPackageVersion(root);
}

/**
 * Compare dotted numeric versions. Returns 1 if a > b, -1 if a < b, 0 if equal
 * or either value is missing.
 */
function compareVersions(a, b) {
  if (!a || !b) return 0;
  const pa = String(a)
    .split('.')
    .map((part) => parseInt(part, 10) || 0);
  const pb = String(b)
    .split('.')
    .map((part) => parseInt(part, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function isCopiedRuntimeRoot(workspaceRoot, root = packageRoot()) {
  return path.resolve(root) === path.resolve(runtimeDir(workspaceRoot));
}

/**
 * Copy the running tokenprof package into .tokenprof/runtime so hooks keep
 * working after npx cache cleanup or a global uninstall.
 *
 * Safe to call when the current process is already running from that copy:
 * files are staged in a sibling temp dir before the previous copy is replaced.
 */
function installRuntimeAt(dest, sourceRoot = packageRoot()) {
  return copyRuntime(dest, sourceRoot);
}

function installRuntime(workspaceRoot, sourceRoot = packageRoot()) {
  const dest = runtimeDir(workspaceRoot);
  return copyRuntime(dest, sourceRoot, workspaceRoot);
}

function copyRuntime(dest, sourceRoot = packageRoot(), workspaceRoot = null) {
  const tmp = `${dest}.tmp`;
  const resolvedSource = path.resolve(sourceRoot);
  const resolvedDest = path.resolve(dest);
  const copyFrom = resolvedSource === resolvedDest ? dest : resolvedSource;

  if (workspaceRoot) fs.mkdirSync(tokenprofDir(workspaceRoot), { recursive: true });
  else fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });

  for (const name of RUNTIME_ENTRIES) {
    const from = path.join(copyFrom, name);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, path.join(tmp, name), { recursive: true });
  }

  const stagedBin = path.join(tmp, 'bin', 'tokenprof.js');
  if (!fs.existsSync(stagedBin)) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`Unable to copy tokenprof runtime from ${copyFrom}`);
  }

  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
  return path.join(dest, 'bin', 'tokenprof.js');
}

/**
 * If this workspace already has a copied runtime and the current process is a
 * newer tokenprof launched from outside that copy, replace the copy.
 *
 * The copied runtime never refreshes itself: re-running init or any other
 * command from `.tokenprof/runtime/` keeps the installed files as they are.
 * First install still goes through `tokenprof init`.
 */
function maybeRefreshRuntime(workspaceRoot, options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || packageRoot());
  const dest = runtimeDir(workspaceRoot);
  const runningVersion = packageVersion(sourceRoot);
  const copiedVersion = packageVersion(dest);

  if (!fs.existsSync(runtimeBinPath(workspaceRoot))) {
    return {
      refreshed: false,
      reason: 'no-runtime',
      runningVersion,
      copiedVersion,
    };
  }

  if (isCopiedRuntimeRoot(workspaceRoot, sourceRoot)) {
    return {
      refreshed: false,
      reason: 'running-from-runtime',
      runningVersion,
      copiedVersion,
    };
  }

  const missingCopiedVersion = !copiedVersion;
  const newer = compareVersions(runningVersion, copiedVersion) > 0;
  if (!missingCopiedVersion && !newer) {
    return {
      refreshed: false,
      reason: 'not-newer',
      runningVersion,
      copiedVersion,
    };
  }

  installRuntime(workspaceRoot, sourceRoot);
  return {
    refreshed: true,
    reason: missingCopiedVersion ? 'missing-version' : 'newer',
    from: copiedVersion,
    to: runningVersion,
    runningVersion,
    copiedVersion: runningVersion,
  };
}

function refreshRuntimeMessage(result) {
  if (!result || !result.refreshed) return null;
  const from = result.from || 'unknown';
  const to = result.to || result.runningVersion || 'unknown';
  return `Updated .tokenprof/runtime from ${from} to ${to}`;
}

module.exports = {
  RUNTIME_ENTRIES,
  packageRoot,
  runtimeDir,
  runtimeBinPath,
  readPackageVersion,
  packageVersion,
  compareVersions,
  isCopiedRuntimeRoot,
  installRuntime,
  installRuntimeAt,
  maybeRefreshRuntime,
  refreshRuntimeMessage,
};
