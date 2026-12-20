'use strict';

const { CursorAdapter } = require('./cursor');
const { ClaudeCodeAdapter } = require('./claude-code');
const { CodexAdapter } = require('./codex');

/**
 * Adapter registry. Core profiler commands consume the normalized event shape,
 * so Cursor, Claude Code, and Codex can share report / inspect / compare.
 */
const adapters = new Map();

function registerAdapter(adapter) {
  adapters.set(adapter.id, adapter);
  return adapter;
}

function getAdapter(id) {
  return adapters.get(id) || null;
}

function listAdapters() {
  return [...adapters.keys()];
}

function resolveAdapter(eventName, hint) {
  if (hint && adapters.has(hint)) return adapters.get(hint);

  // PascalCase hook names are Claude Code. camelCase stays on Cursor so a
  // missing hint cannot silently switch adapters.
  if (eventName && /^[A-Z]/.test(eventName)) {
    const claude = adapters.get('claude-code');
    if (claude && claude.supportedEvents.includes(eventName)) return claude;
  }

  const cursor = adapters.get('cursor');
  if (cursor && cursor.supportedEvents.includes(eventName)) return cursor;

  for (const adapter of adapters.values()) {
    if (adapter.supportedEvents.includes(eventName)) {
      return adapter;
    }
  }
  return null;
}

// Built-in registrations
registerAdapter(new CursorAdapter());
registerAdapter(new ClaudeCodeAdapter());
registerAdapter(new CodexAdapter());

module.exports = {
  registerAdapter,
  getAdapter,
  listAdapters,
  resolveAdapter,
  adapters,
};
