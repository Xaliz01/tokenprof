'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir, sessionsPath } = require('./workspace');
const {
  buildLinkMap,
  foldEventsOntoParents,
  attachOrphanSubagentSessions,
} = require('./subagents');

function ensureTokenprofDir(workspaceRoot) {
  const dir = tokenprofDir(workspaceRoot);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function appendEvent(workspaceRoot, event) {
  ensureTokenprofDir(workspaceRoot);
  const file = sessionsPath(workspaceRoot);
  const line = JSON.stringify(event) + '\n';
  fs.appendFileSync(file, line, 'utf8');
  return file;
}

function writeEvents(workspaceRoot, events) {
  ensureTokenprofDir(workspaceRoot);
  const file = sessionsPath(workspaceRoot);
  const body = (events || []).map((event) => JSON.stringify(event)).join('\n');
  fs.writeFileSync(file, body ? body + '\n' : '', 'utf8');
  return file;
}

function readEvents(workspaceRoot) {
  const file = sessionsPath(workspaceRoot);
  if (!fs.existsSync(file)) return [];

  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return [];

  const events = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Skip corrupt lines rather than failing the whole report.
    }
  }
  return events;
}

/**
 * Group flat events into sessions keyed by session_id.
 * Returns sessions sorted by started_at ascending.
 */
function groupSessions(events) {
  const map = new Map();

  for (const event of events) {
    const id = event.session_id || event.conversation_id || 'unknown';
    if (!map.has(id)) {
      map.set(id, {
        session_id: id,
        events: [],
        started_at: null,
        ended_at: null,
        models: new Set(),
        adapter: event.adapter || null,
      });
    }
    const session = map.get(id);
    session.events.push(event);

    const ts = event.ts || event.timestamp || null;
    if (ts) {
      if (!session.started_at || ts < session.started_at) session.started_at = ts;
      if (!session.ended_at || ts > session.ended_at) session.ended_at = ts;
    }

    if (event.model) session.models.add(event.model);
    if (Array.isArray(event.models)) {
      for (const m of event.models) session.models.add(m);
    }
    if (event.adapter) session.adapter = event.adapter;
  }

  const sessions = [...map.values()].map((s) => ({
    ...s,
    models: [...s.models],
  }));

  sessions.sort((a, b) => {
    const aTs = a.started_at || '';
    const bTs = b.started_at || '';
    return aTs.localeCompare(bTs);
  });

  return sessions;
}

/**
 * Fold subagent conversations onto the parent session that launched them,
 * then group. Child ids stay on each event as source_conversation_id.
 */
function groupLinkedSessions(events, workspaceRoot) {
  const map = buildLinkMap(workspaceRoot, events);
  const folded = foldEventsOntoParents(events, map);
  const attached = attachOrphanSubagentSessions(folded, groupSessions);
  return groupSessions(attached);
}

function loadSessions(workspaceRoot) {
  return groupLinkedSessions(readEvents(workspaceRoot), workspaceRoot);
}

function sessionOwnsId(session, needle) {
  if (!session || !needle) return false;
  if (String(session.session_id || '').toLowerCase() === needle) return true;
  for (const event of session.events || []) {
    const ids = [
      event.source_conversation_id,
      event.child_conversation_id,
      event.subagent_id,
    ];
    if (ids.some((id) => id && String(id).toLowerCase() === needle)) return true;
  }
  return false;
}

function findSession(sessions, idOrPrefix) {
  if (!idOrPrefix) {
    return sessions.length ? sessions[sessions.length - 1] : null;
  }

  const needle = String(idOrPrefix).toLowerCase();
  const exact = sessions.find((s) => s.session_id.toLowerCase() === needle);
  if (exact) return exact;

  const owned = sessions.filter((s) => sessionOwnsId(s, needle));
  if (owned.length === 1) return owned[0];

  const matches = sessions.filter((s) =>
    s.session_id.toLowerCase().startsWith(needle)
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const err = new Error(
      `Ambiguous session id prefix "${idOrPrefix}" matches ${matches.length} sessions: ${matches
        .map((m) => m.session_id)
        .join(', ')}`
    );
    err.code = 'AMBIGUOUS_SESSION';
    throw err;
  }
  return null;
}

function recentSessions(sessions, last = 10) {
  const n = Math.max(0, Number(last) || 10);
  if (n === 0) return [];
  return sessions.slice(-n);
}

module.exports = {
  ensureTokenprofDir,
  appendEvent,
  writeEvents,
  readEvents,
  groupSessions,
  groupLinkedSessions,
  loadSessions,
  findSession,
  recentSessions,
  sessionsPath,
  tokenprofDir,
};
