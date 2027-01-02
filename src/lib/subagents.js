'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');

function subagentMapPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'subagents.json');
}

function readSubagentMap(workspaceRoot) {
  if (!workspaceRoot) return {};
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

function asId(value) {
  if (value == null || value === '') return null;
  return String(value);
}

function parentIdFrom(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const conversation = asId(
    payload.conversation_id || payload.conversationId || payload.session_id || payload.sessionId
  );
  const candidates = [
    payload.parent_conversation_id,
    payload.parentConversationId,
    payload.parent_session_id,
    payload.parentSessionId,
    payload.parent_agent_id,
    payload.parentAgentId,
  ];
  for (const value of candidates) {
    const parent = asId(value);
    if (!parent) continue;
    // Cursor currently repeats the parent conversation id on subagentStart.
    // A parent field that equals this hook's own conversation is not a child link.
    if (conversation && parent === conversation && !isChildHook(payload)) continue;
    return parent;
  }
  return null;
}

function isChildHook(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const conversation = asId(
    payload.conversation_id || payload.conversationId || payload.session_id || payload.sessionId
  );
  const parent = asId(
    payload.parent_conversation_id ||
      payload.parentConversationId ||
      payload.parent_agent_id ||
      payload.parentAgentId
  );
  if (parent && conversation && parent !== conversation) return true;
  if (payload.parent_tool_call_id || payload.parentToolCallId) return true;
  const transcript = payload.transcript_path || payload.transcriptPath || '';
  return /[/\\]subagents[/\\]/.test(String(transcript));
}

function childIdsFrom(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const ids = [
    payload.subagent_id,
    payload.subagentId,
    payload.child_conversation_id,
    payload.childConversationId,
    payload.child_session_id,
    payload.childSessionId,
    payload.conversation_id,
    payload.conversationId,
    payload.session_id,
    payload.sessionId,
    childIdFromTranscript(payload.transcript_path || payload.transcriptPath),
    childIdFromTaskOutput(payload),
  ];
  const out = [];
  const seen = new Set();
  for (const value of ids) {
    const id = asId(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function childIdFromTranscript(transcriptPath) {
  if (!transcriptPath) return null;
  const normalized = String(transcriptPath).replace(/\\/g, '/');
  const match = normalized.match(/\/subagents\/([^/]+?)(?:\.[^./]+)?$/);
  return match ? match[1] : null;
}

function parentIdFromTranscript(transcriptPath) {
  if (!transcriptPath) return null;
  const normalized = String(transcriptPath).replace(/\\/g, '/');
  const match = normalized.match(/\/agent-transcripts\/([^/]+)\/subagents\//);
  return match ? match[1] : null;
}

function parseJsonObject(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function childIdFromTaskOutput(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tool = String(payload.tool_name || payload.toolName || payload.tool || '').toLowerCase();
  if (tool && tool !== 'task') return null;
  const output = parseJsonObject(payload.tool_output || payload.toolOutput || payload.result);
  if (!output) return null;
  return asId(
    output.agentId ||
      output.agent_id ||
      output.conversation_id ||
      output.conversationId ||
      output.child_conversation_id ||
      output.childConversationId
  );
}

function rememberLink(map, child, parent) {
  if (!child || !parent || child === parent) return false;
  if (map[child] === parent) return false;
  map[child] = parent;
  return true;
}

function resolveRootId(id, map) {
  let current = asId(id);
  if (!current) return null;
  const seen = new Set();
  while (map[current] && !seen.has(current)) {
    seen.add(current);
    current = map[current];
  }
  return current;
}

/**
 * Remember that a subagent conversation belongs to a parent session.
 * Later tool hooks from that subagent can then land on the parent ledger.
 */
function rememberSubagent(workspaceRoot, payload) {
  const map = readSubagentMap(workspaceRoot);
  const parent =
    parentIdFrom(payload) ||
    parentIdFromTranscript(payload && (payload.transcript_path || payload.transcriptPath)) ||
    asId(payload && (payload.conversation_id || payload.conversationId));
  if (!parent) return map;

  let changed = false;
  const parentToolCall = asId(payload && (payload.parent_tool_call_id || payload.parentToolCallId));
  const linkedParent =
    (parentToolCall && map[parentToolCall]) ||
    parentIdFrom(payload) ||
    parentIdFromTranscript(payload && (payload.transcript_path || payload.transcriptPath)) ||
    parent;

  for (const child of childIdsFrom(payload)) {
    if (rememberLink(map, child, resolveRootId(linkedParent, map) || linkedParent)) changed = true;
  }

  const conversation = asId(
    payload && (payload.conversation_id || payload.conversationId || payload.session_id || payload.sessionId)
  );
  if (conversation && linkedParent && conversation !== linkedParent) {
    if (rememberLink(map, conversation, resolveRootId(linkedParent, map) || linkedParent)) {
      changed = true;
    }
  }

  if (changed) writeSubagentMap(workspaceRoot, map);
  return map;
}

function resolveLinkedSessionId(workspaceRoot, payload, fallbackSessionId) {
  const map = readSubagentMap(workspaceRoot);
  const parent =
    parentIdFrom(payload) ||
    parentIdFromTranscript(payload && (payload.transcript_path || payload.transcriptPath));
  if (parent) return resolveRootId(parent, map) || parent;

  const parentToolCall = asId(payload && (payload.parent_tool_call_id || payload.parentToolCallId));
  if (parentToolCall && map[parentToolCall]) {
    return resolveRootId(map[parentToolCall], map) || map[parentToolCall];
  }

  const candidates = [
    payload && (payload.conversation_id || payload.conversationId),
    payload && (payload.session_id || payload.sessionId),
    payload && (payload.subagent_id || payload.subagentId),
    payload && (payload.child_conversation_id || payload.childConversationId),
    childIdFromTranscript(payload && (payload.transcript_path || payload.transcriptPath)),
    fallbackSessionId,
  ];
  for (const value of candidates) {
    const id = asId(value);
    if (!id) continue;
    if (map[id]) return resolveRootId(map[id], map) || map[id];
  }
  return fallbackSessionId || null;
}

function eventParentId(event) {
  if (!event || typeof event !== 'object') return null;
  const parent =
    event.parent_conversation_id ||
    event.parent_agent_id ||
    parentIdFromTranscript(event.transcript_path);
  const sessionId = asId(event.session_id);
  if (parent && sessionId && String(parent) !== sessionId) return String(parent);
  if (parent && event.source_conversation_id) return String(parent);
  return parent && !sessionId ? String(parent) : null;
}

function collectEventLinks(events, map) {
  for (const event of events || []) {
    const parent =
      eventParentId(event) ||
      (event.parent_tool_call_id && map[event.parent_tool_call_id]) ||
      null;
    const root = parent ? resolveRootId(parent, map) || parent : null;

    if (root) {
      rememberLink(map, asId(event.source_conversation_id), root);
      rememberLink(map, asId(event.child_conversation_id), root);
      rememberLink(map, asId(event.subagent_id), root);
      rememberLink(map, childIdFromTranscript(event.transcript_path), root);
      // A child tool hook may carry only parent_conversation_id. The child
      // conversation id is then the event session id, and that id still has
      // to fold onto the parent or the child's writes never reach inspect.
      if (event.session_id && event.session_id !== root) {
        rememberLink(map, asId(event.session_id), root);
      }
    }

    if (event.child_conversation_id && event.session_id) {
      rememberLink(map, asId(event.child_conversation_id), resolveRootId(event.session_id, map) || event.session_id);
    }

    const taskChild = childIdFromTaskOutput({
      tool_name: event.tool,
      tool_output: event.tool_output,
    });
    if (taskChild && event.session_id) {
      rememberLink(map, taskChild, resolveRootId(event.session_id, map) || event.session_id);
    }
  }
  return map;
}

function buildLinkMap(workspaceRoot, events) {
  const map = { ...readSubagentMap(workspaceRoot) };
  collectEventLinks(events, map);
  // Resolve nested links so a grandchild lands on the top parent.
  for (const child of Object.keys(map)) {
    map[child] = resolveRootId(map[child], map) || map[child];
  }
  return map;
}

function foldEventsOntoParents(events, map) {
  return (events || []).map((event) => {
    const original = asId(event.session_id || event.conversation_id);
    if (!original) return event;
    const parent = map[original] ? resolveRootId(map[original], map) || map[original] : null;
    if (!parent || parent === original) return event;
    return {
      ...event,
      session_id: parent,
      source_conversation_id: event.source_conversation_id || original,
    };
  });
}

function isSubagentLifecycle(event) {
  return (
    event.type === 'subagent_start' ||
    event.event === 'subagentStart' ||
    event.type === 'subagent_stop' ||
    event.event === 'subagentStop'
  );
}

function isParentTurnEnd(event) {
  return (
    event &&
    (event.type === 'stop' || event.event === 'stop' || event.event === 'afterAgentResponse') &&
    !event.source_conversation_id &&
    !event.subagent_id
  );
}

function sessionTimeMs(session, field) {
  const ts = session && session[field];
  const ms = ts ? Date.parse(ts) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

function parentSubagentWindow(session) {
  const starts = [];
  const stops = [];
  for (const event of session.events || []) {
    const ms = event.ts ? Date.parse(event.ts) : NaN;
    if (Number.isNaN(ms)) continue;
    if (event.type === 'subagent_start' || event.event === 'subagentStart') starts.push(ms);
    if (event.type === 'subagent_stop' || event.event === 'subagentStop') stops.push(ms);
  }
  if (!starts.length && !stops.length) return null;
  const start = starts.length ? Math.min(...starts) : sessionTimeMs(session, 'started_at');
  const end = stops.length
    ? Math.max(...stops)
    : sessionTimeMs(session, 'ended_at');
  return { start, end };
}

/**
 * Older Cursor builds emit subagent tool hooks on a fresh conversation id with
 * no parent field. If exactly one parent session had an open subagent around
 * that child conversation, attach the child to that parent.
 */
function attachOrphanSubagentSessions(events, groupSessions) {
  const sessions = groupSessions(events);
  const parents = sessions
    .map((session) => ({ session, window: parentSubagentWindow(session) }))
    .filter((entry) => entry.window);

  if (!parents.length) return events;

  const parentIds = new Set(parents.map((entry) => entry.session.session_id));
  const orphanToParent = new Map();

  for (const session of sessions) {
    if (parentIds.has(session.session_id)) continue;
    if ((session.events || []).some(isSubagentLifecycle)) continue;
    // A later parent session can finish inside the previous subagent window.
    // Cursor subagent conversations do not emit their own stop, so a stop
    // means this is a separate parent session and must not be folded in.
    if ((session.events || []).some(isParentTurnEnd)) continue;
    const start = sessionTimeMs(session, 'started_at');
    const end = sessionTimeMs(session, 'ended_at');
    if (start == null) continue;

    const matches = parents.filter((entry) => {
      const windowStart = entry.window.start == null ? -Infinity : entry.window.start - 2000;
      const windowEnd = entry.window.end == null ? Infinity : entry.window.end + 5000;
      const childEnd = end == null ? start : end;
      return start >= windowStart && childEnd <= windowEnd;
    });
    if (matches.length === 1) {
      orphanToParent.set(session.session_id, matches[0].session.session_id);
    }
  }

  if (!orphanToParent.size) return events;
  return foldEventsOntoParents(events, Object.fromEntries(orphanToParent));
}

module.exports = {
  subagentMapPath,
  readSubagentMap,
  writeSubagentMap,
  rememberSubagent,
  resolveLinkedSessionId,
  parentIdFrom,
  childIdsFrom,
  childIdFromTranscript,
  parentIdFromTranscript,
  childIdFromTaskOutput,
  buildLinkMap,
  foldEventsOntoParents,
  attachOrphanSubagentSessions,
  resolveRootId,
};
