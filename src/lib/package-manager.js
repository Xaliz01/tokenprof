'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LOCKFILES = [
  { file: 'bun.lockb', manager: 'bun' },
  { file: 'bun.lock', manager: 'bun' },
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'package-lock.json', manager: 'npm' },
];

function detectPackageManager(workspaceRoot) {
  for (const entry of LOCKFILES) {
    if (fs.existsSync(path.join(workspaceRoot, entry.file))) {
      return entry.manager;
    }
  }
  return 'npm';
}

function installCommand(manager, version) {
  const spec = `tokenprof@${version}`;
  if (manager === 'pnpm') return `pnpm add -D ${spec}`;
  if (manager === 'yarn') return `yarn add -D ${spec}`;
  if (manager === 'bun') return `bun add -d ${spec}`;
  return `npm install --save-dev ${spec}`;
}

function installArgv(manager, version) {
  const spec = `tokenprof@${version}`;
  if (manager === 'pnpm') return { command: 'pnpm', args: ['add', '-D', spec] };
  if (manager === 'yarn') return { command: 'yarn', args: ['add', '-D', spec] };
  if (manager === 'bun') return { command: 'bun', args: ['add', '-d', spec] };
  return { command: 'npm', args: ['install', '--save-dev', spec] };
}

function removeCommand(manager) {
  if (manager === 'pnpm') return 'pnpm remove -D tokenprof';
  if (manager === 'yarn') return 'yarn remove tokenprof';
  if (manager === 'bun') return 'bun remove tokenprof';
  return 'npm uninstall -D tokenprof';
}

function removeArgv(manager) {
  if (manager === 'pnpm') return { command: 'pnpm', args: ['remove', '-D', 'tokenprof'] };
  if (manager === 'yarn') return { command: 'yarn', args: ['remove', 'tokenprof'] };
  if (manager === 'bun') return { command: 'bun', args: ['remove', 'tokenprof'] };
  return { command: 'npm', args: ['uninstall', '-D', 'tokenprof'] };
}

function hasTokenprofDependency(workspaceRoot) {
  const { data } = readPackageJson(workspaceRoot);
  if (!data || typeof data !== 'object') return false;
  const groups = [data.devDependencies, data.dependencies, data.optionalDependencies];
  return groups.some((group) => group && group.tokenprof != null);
}

function readPackageJson(workspaceRoot) {
  const file = path.join(workspaceRoot, 'package.json');
  if (!fs.existsSync(file)) return { file, data: null };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { file, data };
}

function writePackageJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

/**
 * Pin tokenprof in devDependencies. Creates package.json when the repo has none.
 * Does not run a package manager and does not touch the network.
 */
function pinTokenprofDevDependency(workspaceRoot, version) {
  const { file, data } = readPackageJson(workspaceRoot);
  const pkg = data && typeof data === 'object' ? data : {
    name: path.basename(workspaceRoot) || 'app',
    private: true,
  };
  if (!pkg.devDependencies || typeof pkg.devDependencies !== 'object') {
    pkg.devDependencies = {};
  }
  const previous = pkg.devDependencies.tokenprof || null;
  pkg.devDependencies.tokenprof = String(version);
  writePackageJson(file, pkg);
  return { file, previous, version: String(version), created: data == null };
}

function removeTokenprofDevDependency(workspaceRoot) {
  const { file, data } = readPackageJson(workspaceRoot);
  if (!data || !data.devDependencies || data.devDependencies.tokenprof == null) {
    return { file, removed: false };
  }
  delete data.devDependencies.tokenprof;
  if (Object.keys(data.devDependencies).length === 0) {
    delete data.devDependencies;
  }
  writePackageJson(file, data);
  return { file, removed: true };
}

module.exports = {
  detectPackageManager,
  installCommand,
  installArgv,
  removeCommand,
  removeArgv,
  hasTokenprofDependency,
  pinTokenprofDevDependency,
  removeTokenprofDevDependency,
  readPackageJson,
};
