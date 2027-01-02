'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sessionsPath, tokenprofDir, matchRootByPath } = require('./workspace');
const { readEvents, writeEvents } = require('./storage');
const { readSubagentMap, writeSubagentMap } = require('./subagents');
const { hookStatusPath } = require('./hook-log');

function eventPaths(event) {
  const found = [];
  for (const key of ['path', 'file_path', 'filePath', 'cwd', 'working_directory']) {
    if (typeof event[key] === 'string' && event[key].trim()) found.push(event[key].trim());
  }
  return found;
}

function looksLikeProject(dir) {
  return (
    fs.existsSync(path.join(dir, '.git')) ||
    fs.existsSync(path.join(dir, 'package.json')) ||
    fs.existsSync(path.join(dir, '.tokenprof'))
  );
}

function containingProject(filePath, currentRoot) {
  if (!filePath || !path.isAbsolute(filePath)) return null;
  let dir = path.resolve(filePath);
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isFile()) dir = path.dirname(dir);
  } catch {
    dir = path.dirname(dir);
  }
  const stop = path.parse(dir).root;
  while (dir && dir !== stop) {
    if (dir !== path.resolve(currentRoot) && looksLikeProject(dir)) return dir;
    dir = path.dirname(dir);
  }
  return null;
}

function findMisplacedSessions(workspaceRoot) {
  const events = readEvents(workspaceRoot);
  const bySession = new Map();
  for (const event of events) {
    const id = event.session_id;
    if (!id) continue;
    if (!bySession.has(id)) bySession.set(id, []);
    bySession.get(id).push(event);
  }

  const found = [];
  for (const [sessionId, sessionEvents] of bySession) {
    const destinations = new Set();
    let pathCount = 0;
    for (const event of sessionEvents) {
      for (const candidate of eventPaths(event)) {
        const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(workspaceRoot, candidate);
        if (path.isAbsolute(candidate) && matchRootByPath(absolute, [path.resolve(workspaceRoot)])) continue;
        let project = path.isAbsolute(candidate) ? containingProject(absolute, workspaceRoot) : null;
        if (!project && !path.isAbsolute(candidate)) {
          const first = candidate.split(/[/\\]/)[0];
          const sibling = path.join(path.dirname(path.resolve(workspaceRoot)), first);
          if (first && sibling !== path.resolve(workspaceRoot) && looksLikeProject(sibling)) project = sibling;
        }
        if (!project) continue;
        pathCount += 1;
        destinations.add(project);
      }
    }
    if (pathCount > 0 && destinations.size === 1) {
      found.push({ sessionId, to: [...destinations][0], events: sessionEvents.length });
    }
  }
  return found;
}

function moveSession(sessionId, fromRoot, toRoot) {
  const source = path.resolve(fromRoot);
  const dest = path.resolve(toRoot);
  if (source === dest) throw new Error('Source and destination are the same directory');
  if (!fs.existsSync(dest) || !fs.statSync(dest).isDirectory()) {
    throw new Error(`Destination does not exist: ${dest}`);
  }

  const events = readEvents(source);
  const moving = events.filter((event) => event.session_id === sessionId || event.source_conversation_id === sessionId);
  if (!moving.length) throw new Error(`No session ${sessionId} in ${sessionsPath(source)}`);
  const staying = events.filter((event) => event.session_id !== sessionId && event.source_conversation_id !== sessionId);
  writeEvents(source, staying);
  const existing = readEvents(dest);
  writeEvents(dest, existing.concat(moving));

  const sourceMap = readSubagentMap(source);
  const destMap = readSubagentMap(dest);
  let movedLinks = 0;
  for (const [child, parent] of Object.entries(sourceMap)) {
    if (child === sessionId || parent === sessionId || moving.some((event) => event.session_id === child || event.source_conversation_id === child)) {
      destMap[child] = parent;
      delete sourceMap[child];
      movedLinks += 1;
    }
  }
  if (movedLinks) {
    writeSubagentMap(dest, destMap);
    writeSubagentMap(source, sourceMap);
  }

  const sourceStatus = hookStatusPath(source);
  const destStatus = hookStatusPath(dest);
  if (fs.existsSync(sourceStatus) && !fs.existsSync(destStatus)) {
    fs.mkdirSync(tokenprofDir(dest), { recursive: true });
    fs.copyFileSync(sourceStatus, destStatus);
  }

  return { sessionId, moved: moving.length, links: movedLinks, from: source, to: dest };
}

module.exports = { findMisplacedSessions, moveSession };
