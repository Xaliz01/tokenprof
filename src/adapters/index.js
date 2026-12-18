'use strict';

const { CursorAdapter } = require('./cursor');

/**
 * Adapter registry. V1 ships Cursor only; claude-code / codex can register later
 * without changing core profiler or CLI command logic.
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

  for (const adapter of adapters.values()) {
    if (adapter.supportedEvents.includes(eventName)) {
      return adapter;
    }
  }
  return null;
}

// Built-in registrations
registerAdapter(new CursorAdapter());

// Future:
// registerAdapter(new ClaudeCodeAdapter());
// registerAdapter(new CodexAdapter());

module.exports = {
  registerAdapter,
  getAdapter,
  listAdapters,
  resolveAdapter,
  adapters,
};
