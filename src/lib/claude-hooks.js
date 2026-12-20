'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { shellQuote } = require('./hooks');

const CLAUDE_EVENTS = ['PostToolUse', 'Stop', 'PreCompact'];

function claudeSettingsPath(workspaceRoot) {
  return path.join(workspaceRoot, '.claude', 'settings.json');
}

function isTokenprofClaudeHook(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const hooks = Array.isArray(entry.hooks) ? entry.hooks : [entry];
  return hooks.some((hook) => String(hook.command || '').includes('tokenprof'));
}

function makeClaudeHook(command, eventName, root) {
  const rootSuffix = root ? ` --root ${shellQuote(path.resolve(root))}` : '';
  return {
    hooks: [
      {
        type: 'command',
        command: `${command} ${eventName} --adapter claude-code${rootSuffix}`,
      },
    ],
  };
}

function installClaudeHooks(workspaceRoot, options = {}) {
  const root = path.resolve(workspaceRoot);
  const command = options.command || 'tokenprof hook';
  const file = claudeSettingsPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  let settings = {};
  if (fs.existsSync(file)) {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};

  for (const eventName of CLAUDE_EVENTS) {
    const current = Array.isArray(settings.hooks[eventName])
      ? settings.hooks[eventName].filter((entry) => !isTokenprofClaudeHook(entry))
      : [];
    settings.hooks[eventName] = [...current, makeClaudeHook(command, eventName, root)];
  }

  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { file, events: CLAUDE_EVENTS, root, command };
}

function uninstallClaudeHooks(workspaceRoot) {
  const file = claudeSettingsPath(workspaceRoot);
  if (!fs.existsSync(file)) return { file, removed: 0, missing: true };
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  let removed = 0;
  if (settings.hooks && typeof settings.hooks === 'object') {
    for (const eventName of Object.keys(settings.hooks)) {
      const list = settings.hooks[eventName];
      if (!Array.isArray(list)) continue;
      const kept = list.filter((entry) => {
        if (isTokenprofClaudeHook(entry)) {
          removed += 1;
          return false;
        }
        return true;
      });
      if (kept.length) settings.hooks[eventName] = kept;
      else delete settings.hooks[eventName];
    }
  }
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { file, removed, missing: false };
}

module.exports = {
  CLAUDE_EVENTS,
  claudeSettingsPath,
  installClaudeHooks,
  uninstallClaudeHooks,
  isTokenprofClaudeHook,
};
