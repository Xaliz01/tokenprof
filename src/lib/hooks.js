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

function readHooksJson(workspaceRoot) {
  const file = hooksJsonPath(workspaceRoot);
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

function writeHooksJson(workspaceRoot, data) {
  const cursorDir = path.join(workspaceRoot, '.cursor');
  fs.mkdirSync(cursorDir, { recursive: true });
  const file = hooksJsonPath(workspaceRoot);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return file;
}

/**
 * Merge tokenprof hooks into existing hooks.json, preserving other hooks.
 */
function installHooks(workspaceRoot, options = {}) {
  const root = path.resolve(workspaceRoot);
  const team = options.mode === 'team';
  const baseCommand = team ? 'node .cursor/tokenprof-hook.js' : buildHookCommand(options);
  const tokenprofHooks = team
    ? makeTeamHooks()
    : makeTokenprofHooks(baseCommand, { root });

  let existing = readHooksJson(root);
  if (!existing || typeof existing !== 'object') {
    existing = { version: 1, hooks: {} };
  }

  if (!existing.version) existing.version = 1;
  if (!existing.hooks || typeof existing.hooks !== 'object') {
    existing.hooks = {};
  }

  for (const event of HOOK_EVENTS) {
    const current = Array.isArray(existing.hooks[event])
      ? existing.hooks[event].filter((h) => !isTokenprofHook(h))
      : [];
    existing.hooks[event] = [...current, ...tokenprofHooks[event]];
  }

  const file = writeHooksJson(root, existing);
  return { file, command: baseCommand, events: HOOK_EVENTS, root, mode: team ? 'team' : 'personal' };
}

function makeTeamHooks() {
  const hooks = {};
  for (const event of HOOK_EVENTS) {
    hooks[event] = [{ command: `node .cursor/tokenprof-hook.js ${event}` }];
  }
  return hooks;
}

function detectHookInstallMode(workspaceRoot) {
  let data;
  try {
    data = readHooksJson(workspaceRoot);
  } catch {
    return null;
  }
  if (!data || !data.hooks) return null;
  for (const entries of Object.values(data.hooks)) {
    if (!Array.isArray(entries)) continue;
    const hook = entries.find(isTokenprofHook);
    if (!hook) continue;
    if (String(hook.command || '').includes('tokenprof-hook.js')) return 'team';
    return 'personal';
  }
  return null;
}

/**
 * Remove only tokenprof hooks; leave other hooks intact.
 * Detects both legacy (`tokenprof hook <event>`) and new
 * (`… hook <event> --root <dir>`) command shapes via the tokenprof marker.
 */
function uninstallHooks(workspaceRoot) {
  const existing = readHooksJson(workspaceRoot);
  if (!existing || !existing.hooks) {
    return { file: hooksJsonPath(workspaceRoot), removed: 0, missing: true };
  }

  let removed = 0;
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

  const file = writeHooksJson(workspaceRoot, existing);
  return { file, removed, missing: false };
}

module.exports = {
  HOOK_EVENTS,
  TOKENPROF_MARKER,
  hooksJsonPath,
  buildHookCommand,
  shellQuote,
  isTokenprofHook,
  makeTokenprofHooks,
  readHooksJson,
  writeHooksJson,
  installHooks,
  uninstallHooks,
  makeTeamHooks,
  detectHookInstallMode,
};
