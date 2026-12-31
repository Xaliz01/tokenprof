'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
function shellQuote(filePath) {
  if (/[\s'"\\$`]/.test(filePath)) {
    return `'${String(filePath).replace(/'/g, `'\\''`)}'`;
  }
  return String(filePath);
}

function userCursorDir(home = os.homedir()) {
  return path.join(home, '.cursor');
}

function userHooksPath(home = os.homedir()) {
  return path.join(userCursorDir(home), 'hooks.json');
}

function userHookPath(home = os.homedir()) {
  return path.join(userCursorDir(home), 'tokenprof-hook.cjs');
}

function userRuntimeDir(home = os.homedir()) {
  return path.join(userCursorDir(home), 'tokenprof', 'runtime');
}

function userRuntimeBinPath(home = os.homedir()) {
  return path.join(userRuntimeDir(home), 'bin', 'tokenprof.js');
}

function userHookSource() {
  return `'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const runtimeBin = ${JSON.stringify('__RUNTIME_BIN__')};

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function parsePayload(raw) {
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function existingDir(value) {
  try {
    return value && fs.existsSync(value) && fs.statSync(value).isDirectory()
      ? path.resolve(value)
      : null;
  } catch {
    return null;
  }
}

function projectRoot(payload) {
  const raw = payload && (payload.workspace_roots || payload.workspaceRoots);
  const roots = Array.isArray(raw) ? raw.map(existingDir).filter(Boolean) : [];
  if (roots.length === 1) return roots[0];
  if (roots.length > 1) {
    const cwd = path.resolve(process.cwd());
    const match = roots.find((root) => cwd === root || cwd.startsWith(root + path.sep));
    return match || roots[0];
  }
  let dir = path.resolve(process.cwd());
  for (;;) {
    if (
      fs.existsSync(path.join(dir, '.tokenprof')) ||
      fs.existsSync(path.join(dir, '.git')) ||
      fs.existsSync(path.join(dir, 'package.json'))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(process.cwd());
    dir = parent;
  }
}

function logError(root, message) {
  try {
    const dir = path.join(root, '.tokenprof');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'hook-errors.log');
    try {
      if (fs.statSync(file).size > 65536) fs.renameSync(file, file + '.1');
    } catch {
      // Missing log does not need rotation.
    }
    const home = process.env.HOME || '';
    let line = String(message || 'hook failed');
    if (home) line = line.split(home).join('~');
    line = line.replace(/\\b(token|secret|password|authorization)\\s*[:=]\\s*\\S+/gi, '$1=[redacted]');
    fs.appendFileSync(file, new Date().toISOString() + ' ' + line.replace(/\\s+/g, ' ').slice(0, 500) + '\\n');
  } catch {
    // Never block the agent.
  }
}

const raw = readStdin();
const payload = parsePayload(raw);
const eventName = String(payload.hook_event_name || '').trim();
const root = projectRoot(payload);

function allow() {
  if (eventName === 'subagentStart') process.stdout.write('{"permission":"allow"}\\n');
}

if (!fs.existsSync(runtimeBin)) {
  logError(root, 'personal runtime missing');
  allow();
  process.exit(0);
}

const args = [runtimeBin, 'hook'];
if (eventName) args.push(eventName);
args.push('--root', root);
const result = spawnSync(process.execPath, args, {
  cwd: root,
  input: raw,
  encoding: 'utf8',
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status !== 0) {
  logError(root, result.stderr || (result.error && result.error.message) || 'hook failed');
  allow();
}
process.exit(0);
`;
}

function writeUserHook(options = {}) {
  const home = options.home || require('node:os').homedir();
  const runtimeBin = options.runtimeBin || userRuntimeBinPath(home);
  const file = userHookPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const source = userHookSource().split(JSON.stringify('__RUNTIME_BIN__')).join(JSON.stringify(runtimeBin));
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (previous !== source) fs.writeFileSync(file, source, 'utf8');
  return file;
}

function userHookCommand(options = {}) {
  const home = options.home || require('node:os').homedir();
  const nodePath = options.nodePath || process.execPath;
  return `${shellQuote(nodePath)} ${shellQuote(userHookPath(home))}`;
}

function removeUserHook(home = require('node:os').homedir()) {
  const file = userHookPath(home);
  if (!fs.existsSync(file)) return { file, removed: false };
  fs.unlinkSync(file);
  return { file, removed: true };
}

module.exports = {
  userCursorDir,
  userHooksPath,
  userHookPath,
  userRuntimeDir,
  userRuntimeBinPath,
  userHookSource,
  writeUserHook,
  userHookCommand,
  removeUserHook,
};
