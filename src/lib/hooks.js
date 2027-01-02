'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TOKENPROF_MARKER = 'tokenprof';
const HOOK_EVENTS = [
  'postToolUse',
  'afterShellExecution',
  'afterAgentResponse',
  'stop',
  'preCompact',
  'subagentStart',
  'subagentStop',
];

function hooksJsonPath(workspaceRoot) {
  return path.join(workspaceRoot, '.cursor', 'hooks.json');
}

function userHooksJsonPath(home) {
  const os = require('node:os');
  return path.join(home || os.homedir(), '.cursor', 'hooks.json');
}

function buildHookCommand(options = {}) {
  if (options.command) return options.command;

  // PATH lookup is opt-in: Cursor hooks run outside the interactive shell,
  // so `tokenprof` and a modern `node` are often missing from PATH.
  if (options.global) return 'tokenprof hook';

  // Default / --local: pin the Node binary used at init time and an absolute
  // script path so Cursor's non-interactive environment can launch the hook.
  const nodePath = options.nodePath || process.execPath;
  const binPath = options.binPath || path.resolve(__dirname, '../../bin/tokenprof.js');
  return `${shellQuote(nodePath)} ${shellQuote(binPath)} hook`;
}

function shellQuote(filePath) {
  // Quote if spaces or special chars; keep absolute paths usable on Unix.
  if (/[\s'"\\$`]/.test(filePath)) {
    return `'${String(filePath).replace(/'/g, `'\\''`)}'`;
  }
  return String(filePath);
}

function isTokenprofHook(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const cmd = String(entry.command || '');
  return cmd.includes(TOKENPROF_MARKER);
}

/**
 * Build per-event hook entries.
 * baseCommand is e.g. "tokenprof hook" or "<node> <bin> hook".
 * When root is set, appends ` --root <quoted-root>` so multi-root
 * Cursor windows always write into the repo that ran `init`.
 */
function makeTokenprofHooks(baseCommand, options = {}) {
  const rootSuffix =
    options.root != null && String(options.root).trim()
      ? ` --root ${shellQuote(path.resolve(String(options.root).trim()))}`
      : '';

  const hooks = {};
  for (const event of HOOK_EVENTS) {
    hooks[event] = [
      {
        command: `${baseCommand} ${event}${rootSuffix}`,
      },
    ];
  }
  return hooks;
}

function readHooksJson(workspaceRoot, hooksFile) {
  const file = hooksFile || hooksJsonPath(workspaceRoot);
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    const error = new Error(`Invalid JSON in ${file}: ${err.message}`);
    error.code = 'INVALID_HOOKS_JSON';
    throw error;
  }
}

function writeHooksJson(workspaceRoot, data, hooksFile) {
  const file = hooksFile || hooksJsonPath(workspaceRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = JSON.stringify(data, null, 2) + '\n';
  if (fs.existsSync(file)) {
    const current = fs.readFileSync(file, 'utf8');
    if (current === next) return { file, wrote: false };
    // Same hook data with different formatting still changes the bytes Cursor
    // watches. Skip the write when the parsed content already matches.
    try {
      if (stableStringify(JSON.parse(current)) === stableStringify(data)) {
        return { file, wrote: false };
      }
    } catch {
      // Invalid JSON is replaced below.
    }
  }
  fs.writeFileSync(file, next, 'utf8');
  return { file, wrote: true };
}

function stableStringify(value) {
  return JSON.stringify(value);
}

/**
 * Merge tokenprof hooks into existing hooks.json, preserving other hooks.
 */
function installHooks(workspaceRoot, options = {}) {
  const root = path.resolve(workspaceRoot);
  const team = options.mode === 'team';
  const hooksFile = options.hooksFile || (team ? hooksJsonPath(root) : userHooksJsonPath(options.home));
  const baseCommand = options.command || (team ? require('./team-hook').teamHookCommand() : buildHookCommand(options));
  const tokenprofHooks = makeStableHooks(baseCommand);

  let existing = null;
  try {
    existing = readHooksJson(root, hooksFile);
  } catch (err) {
    throw err;
  }
  if (!existing || typeof existing !== 'object') {
    existing = { version: 1, hooks: {} };
  }

  const next = {
    ...existing,
    version: existing.version || 1,
    hooks: { ...(existing.hooks && typeof existing.hooks === 'object' ? existing.hooks : {}) },
  };

  for (const event of HOOK_EVENTS) {
    const current = Array.isArray(next.hooks[event])
      ? next.hooks[event].filter((h) => !isTokenprofHook(h))
      : [];
    next.hooks[event] = [...current, ...tokenprofHooks[event]];
  }

  const written = writeHooksJson(root, next, hooksFile);
  return {
    file: written.file,
    wrote: written.wrote,
    command: baseCommand,
    events: HOOK_EVENTS,
    root,
    mode: team ? 'team' : 'personal',
  };
}

function makeStableHooks(command) {
  const hooks = {};
  for (const event of HOOK_EVENTS) {
    hooks[event] = [{ command }];
  }
  return hooks;
}

function makeTeamHooks() {
  return makeStableHooks(require('./team-hook').teamHookCommand());
}

function projectHooksAreVacant(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  for (const key of Object.keys(data)) {
    if (key === 'version' || key === 'hooks') continue;
    return false;
  }
  const hooks = data.hooks;
  if (hooks == null) return true;
  if (typeof hooks !== 'object' || Array.isArray(hooks)) return false;
  for (const entries of Object.values(hooks)) {
    if (entries == null) continue;
    if (!Array.isArray(entries) || entries.length > 0) return false;
  }
  return true;
}

function hookModeFromData(data) {
  if (!data || !data.hooks) return null;
  for (const entries of Object.values(data.hooks)) {
    if (!Array.isArray(entries)) continue;
    const hook = entries.find(isTokenprofHook);
    if (!hook) continue;
    const command = String(hook.command || '');
    if (
      command.includes('tokenprof-hook.js') ||
      command.includes('tokenprof/bin/tokenprof.js') ||
      command.includes('--input-type=commonjs')
    ) {
      return 'team';
    }
    return 'personal';
  }
  return null;
}

function detectHookInstallMode(workspaceRoot, options = {}) {
  let projectMode = null;
  try {
    projectMode = hookModeFromData(readHooksJson(workspaceRoot));
  } catch {
    projectMode = null;
  }
  if (projectMode) return projectMode;

  let userMode = null;
  try {
    userMode = hookModeFromData(readHooksJson(workspaceRoot, userHooksJsonPath(options.home)));
  } catch {
    userMode = null;
  }
  return userMode;
}

/**
 * Remove only tokenprof hooks; leave other hooks intact.
 * Detects both legacy (`tokenprof hook <event>`) and new
 * (`… hook <event> --root <dir>`) command shapes via the tokenprof marker.
 */
function uninstallHooks(workspaceRoot, options = {}) {
  const hooksFile = options.hooksFile || hooksJsonPath(workspaceRoot);
  let existing;
  try {
    existing = readHooksJson(workspaceRoot, hooksFile);
  } catch (err) {
    throw err;
  }
  if (!existing || typeof existing !== 'object') {
    return { file: hooksFile, removed: 0, missing: true, wrote: false, deleted: false };
  }

  let removed = 0;
  if (existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks)) {
    for (const event of Object.keys(existing.hooks)) {
      const list = existing.hooks[event];
      if (!Array.isArray(list)) continue;
      const kept = list.filter((h) => {
        if (isTokenprofHook(h)) {
          removed += 1;
          return false;
        }
        return true;
      });
      if (kept.length === 0) {
        delete existing.hooks[event];
      } else {
        existing.hooks[event] = kept;
      }
    }
  }

  const projectFile = hooksJsonPath(workspaceRoot);
  const isProjectFile = path.resolve(hooksFile) === path.resolve(projectFile);
  if (isProjectFile && projectHooksAreVacant(existing)) {
    fs.unlinkSync(hooksFile);
    return { file: hooksFile, removed, missing: false, wrote: false, deleted: true };
  }

  if (!existing.hooks) {
    return { file: hooksFile, removed, missing: removed === 0, wrote: false, deleted: false };
  }

  const written = writeHooksJson(workspaceRoot, existing, hooksFile);
  return { file: written.file, removed, missing: false, wrote: written.wrote, deleted: false };
}

module.exports = {
  HOOK_EVENTS,
  TOKENPROF_MARKER,
  hooksJsonPath,
  userHooksJsonPath,
  buildHookCommand,
  shellQuote,
  isTokenprofHook,
  makeTokenprofHooks,
  readHooksJson,
  writeHooksJson,
  installHooks,
  uninstallHooks,
  makeTeamHooks,
  makeStableHooks,
  detectHookInstallMode,
  hookModeFromData,
  projectHooksAreVacant,
};
