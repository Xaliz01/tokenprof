'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');

function annotationsPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'annotations.json');
}

function readAnnotations(workspaceRoot) {
  const file = annotationsPath(workspaceRoot);
  if (!fs.existsSync(file)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeAnnotations(workspaceRoot, data) {
  const dir = tokenprofDir(workspaceRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = annotationsPath(workspaceRoot);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return file;
}

function getAnnotation(workspaceRoot, sessionId) {
  const all = readAnnotations(workspaceRoot);
  return all[sessionId] || null;
}

function setAnnotation(workspaceRoot, sessionId, patch) {
  const all = readAnnotations(workspaceRoot);
  const prev = all[sessionId] || {};
  all[sessionId] = {
    ...prev,
    ...patch,
    session_id: sessionId,
    updated_at: new Date().toISOString(),
  };
  writeAnnotations(workspaceRoot, all);
  return all[sessionId];
}

function sessionOutcome(workspaceRoot, sessionId) {
  const note = getAnnotation(workspaceRoot, sessionId);
  if (!note) {
    return { task_id: null, success: null, check: null, marked: false, tags: [] };
  }
  return {
    task_id: note.task_id || null,
    success: typeof note.success === 'boolean' ? note.success : null,
    check: note.check || null,
    exit_code: note.exit_code ?? null,
    marked: true,
    tags: Array.isArray(note.tags) ? note.tags : [],
  };
}

module.exports = {
  annotationsPath,
  readAnnotations,
  writeAnnotations,
  getAnnotation,
  setAnnotation,
  sessionOutcome,
};
