'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');

function subagentMapPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'subagents.json');
}

function readSubagentMap(workspaceRoot) {
  const file = subagentMapPath(workspaceRoot);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSubagentMap(workspaceRoot, map) {
  const dir = tokenprofDir(workspaceRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = subagentMapPath(workspaceRoot);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

function parentIdFrom(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const parent =
    payload.parent_conversation_id ||
    payload.parentConversationId ||
    payload.parent_session_id ||
    payload.parentSessionId ||
    null;
  return parent ? String(parent) : null;
}

function childIdsFrom(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const ids = [
    payload.subagent_id,
    payload.subagentId,
    payload.conversation_id,
    payload.conversationId,
    payload.session_id,
    payload.sessionId,
  ];
  const out = [];
  const seen = new Set();
  for (const value of ids) {
    if (value == null || value === '') continue;
    const id = String(value);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Remember that a subagent conversation belongs to a parent session.
 * Later tool hooks from that subagent can then land on the parent ledger.
 */
function rememberSubagent(workspaceRoot, payload) {
  const parent = parentIdFrom(payload);
  if (!parent) return readSubagentMap(workspaceRoot);

  const map = readSubagentMap(workspaceRoot);
  let changed = false;
  for (const child of childIdsFrom(payload)) {
    if (child === parent) continue;
    if (map[child] === parent) continue;
    map[child] = parent;
    changed = true;
  }
  if (changed) writeSubagentMap(workspaceRoot, map);
  return map;
}

function resolveLinkedSessionId(workspaceRoot, payload, fallbackSessionId) {
  const parent = parentIdFrom(payload);
  if (parent) return parent;

  const map = readSubagentMap(workspaceRoot);
  const candidates = [
    payload && (payload.conversation_id || payload.conversationId),
    payload && (payload.session_id || payload.sessionId),
    payload && (payload.subagent_id || payload.subagentId),
    fallbackSessionId,
  ];
  for (const value of candidates) {
    if (value == null || value === '') continue;
    const id = String(value);
    if (map[id]) return map[id];
  }
  return fallbackSessionId || null;
}

module.exports = {
  subagentMapPath,
  readSubagentMap,
  rememberSubagent,
  resolveLinkedSessionId,
  parentIdFrom,
};
