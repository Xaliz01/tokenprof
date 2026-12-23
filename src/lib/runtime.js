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

/**
 * Copy the running tokenprof package into .tokenprof/runtime so hooks keep
 * working after npx cache cleanup or a global uninstall.
 *
 * Safe to call when the current process is already running from that copy:
 * files are staged in a sibling temp dir before the previous copy is replaced.
 */
function installRuntime(workspaceRoot, sourceRoot = packageRoot()) {
  const dest = runtimeDir(workspaceRoot);
  const tmp = `${dest}.tmp`;
  const resolvedSource = path.resolve(sourceRoot);
  const resolvedDest = path.resolve(dest);
  const copyFrom = resolvedSource === resolvedDest ? dest : resolvedSource;

  fs.mkdirSync(tokenprofDir(workspaceRoot), { recursive: true });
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
  return runtimeBinPath(workspaceRoot);
}

module.exports = {
  RUNTIME_ENTRIES,
  packageRoot,
  runtimeDir,
  runtimeBinPath,
  installRuntime,
};
