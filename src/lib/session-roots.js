'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  extractWorkspaceRootsList,
  normalizeWorkspaceRoots,
  matchRootByPayloadPaths,
  extractSessionIdFromPayload,
  sessionsFileContainsSession,
} = require('./workspace');

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;

function userTokenprofDir(home = os.homedir()) {
  return path.join(home, '.cursor', 'tokenprof');
}

function sessionRootsPath(home = os.homedir()) {
  return path.join(userTokenprofDir(home), 'session-roots.json');
}

function pendingSessionsPath(home = os.homedir()) {
  return path.join(userTokenprofDir(home), 'pending-sessions.json');
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function pruneMap(map, now = Date.now()) {
  const entries = Object.entries(map || {}).filter(([, value]) => {
    const updated = value && typeof value === 'object' ? Date.parse(value.updated || value.at || 0) : 0;
    return !updated || now - updated <= MAX_AGE_MS;
  });
  entries.sort((a, b) => {
    const left = Date.parse((a[1] && (a[1].updated || a[1].at)) || 0) || 0;
    const right = Date.parse((b[1] && (b[1].updated || b[1].at)) || 0) || 0;
    return right - left;
  });
  return Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

function readSessionRoots(home) {
  return pruneMap(readJson(sessionRootsPath(home)));
}

function rememberSessionRoot(sessionId, root, home) {
  if (!sessionId || !root) return;
  const map = readSessionRoots(home);
  map[sessionId] = { root: path.resolve(root), updated: new Date().toISOString() };
  writeJson(sessionRootsPath(home), pruneMap(map));
}

function lookupSessionRoot(sessionId, home) {
  if (!sessionId) return null;
  const entry = readSessionRoots(home)[sessionId];
  const root = entry && typeof entry === 'object' ? entry.root : null;
  return typeof root === 'string' && root ? root : null;
}

function readPending(home) {
  return pruneMap(readJson(pendingSessionsPath(home)));
}

function bufferPendingEvent(sessionId, eventName, payload, home) {
  if (!sessionId) return;
  const pending = readPending(home);
  const current = pending[sessionId] && Array.isArray(pending[sessionId].events) ? pending[sessionId].events : [];
  current.push({ eventName, payload, at: new Date().toISOString() });
  pending[sessionId] = { events: current.slice(-50), updated: new Date().toISOString() };
  writeJson(pendingSessionsPath(home), pruneMap(pending));
}

function takePendingEvents(sessionId, home) {
  if (!sessionId) return [];
  const pending = readPending(home);
  const entry = pending[sessionId];
  if (!entry) return [];
  delete pending[sessionId];
  writeJson(pendingSessionsPath(home), pruneMap(pending));
  return Array.isArray(entry.events) ? entry.events : [];
}

function overrideRoot() {
  const value = process.env.TOKENPROF_ROOT;
  if (!value || !String(value).trim()) return null;
  try {
    const resolved = path.resolve(String(value).trim());
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) return resolved;
  } catch {
    return null;
  }
  return null;
}

function existingRoots(payload) {
  return normalizeWorkspaceRoots(extractWorkspaceRootsList(payload)).filter((root) => {
    try {
      return fs.existsSync(root) && fs.statSync(root).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * Choose the workspace for one hook event.
 * Multi-root events with no path evidence are buffered instead of written to roots[0].
 */
function attributeHookRoot(payload, options = {}) {
  const forced = overrideRoot();
  if (forced) return { root: forced, confidence: 'override', flush: [] };

  const roots = existingRoots(payload);
  const sessionId = extractSessionIdFromPayload(payload);
  const home = options.home;
  const byPath = roots.length ? matchRootByPayloadPaths(payload, roots) : null;
  if (byPath) {
    if (sessionId) rememberSessionRoot(sessionId, byPath, home);
    return { root: byPath, confidence: 'path', flush: takePendingEvents(sessionId, home), sessionId };
  }

  const sticky = lookupSessionRoot(sessionId, home);
  if (sticky && (roots.length === 0 || roots.includes(path.resolve(sticky)))) {
    return { root: path.resolve(sticky), confidence: 'session', flush: [], sessionId };
  }

  if (roots.length === 1) {
    if (sessionId) rememberSessionRoot(sessionId, roots[0], home);
    return { root: roots[0], confidence: 'single', flush: takePendingEvents(sessionId, home), sessionId };
  }

  if (roots.length > 1 && sessionId) {
    const recorded = roots.filter((root) => sessionsFileContainsSession(root, sessionId));
    if (recorded.length === 1) {
      rememberSessionRoot(sessionId, recorded[0], home);
      return {
        root: recorded[0],
        confidence: 'session',
        flush: takePendingEvents(sessionId, home),
        sessionId,
      };
    }
  }

  if (roots.length > 1) {
    const eventName = String(options.eventName || payload.hook_event_name || '');
    if (eventName === 'stop') {
      return {
        root: roots[0],
        confidence: 'low',
        flush: takePendingEvents(sessionId, home),
        sessionId,
      };
    }
    bufferPendingEvent(sessionId || 'unknown', eventName, payload, home);
    return { root: null, confidence: 'pending', flush: [], sessionId, buffered: true };
  }

  if (options.rootFlag) {
    return { root: path.resolve(options.rootFlag), confidence: 'flag', flush: [], sessionId };
  }
  return { root: null, confidence: 'none', flush: [], sessionId };
}

module.exports = {
  userTokenprofDir,
  sessionRootsPath,
  pendingSessionsPath,
  rememberSessionRoot,
  lookupSessionRoot,
  bufferPendingEvent,
  takePendingEvents,
  attributeHookRoot,
  overrideRoot,
};
