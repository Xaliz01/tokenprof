'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Resolve the workspace root for tokenprof data (.tokenprof/).
 * Prefer explicit workspace/root fields from hook payloads, then walk
 * up from cwd looking for .tokenprof or .cursor, else fall back to cwd.
 */
function resolveWorkspaceRoot(options = {}) {
  const payload = options.payload || null;
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();

  const fromPayload = extractWorkspaceFromPayload(payload);
  if (fromPayload) {
    return path.resolve(fromPayload);
  }

  const walked = walkForWorkspaceMarkers(cwd);
  if (walked) return walked;

  return cwd;
}

function extractWorkspaceFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;

  const candidates = [
    payload.workspace_roots,
    payload.workspaceRoots,
    payload.workspace_root,
    payload.workspaceRoot,
    payload.root,
    payload.cwd,
    payload.workspace?.root,
    payload.workspace?.path,
    payload.repo?.root,
    payload.project?.root,
  ];

  for (const value of candidates) {
    if (Array.isArray(value) && value.length > 0) {
      const first = value.find((v) => typeof v === 'string' && v.trim());
      if (first) return first.trim();
    }
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }

  return null;
}

function walkForWorkspaceMarkers(startDir) {
  let dir = path.resolve(startDir);
  const { root } = path.parse(dir);

  while (true) {
    if (fs.existsSync(path.join(dir, '.tokenprof'))) return dir;
    if (fs.existsSync(path.join(dir, '.cursor', 'hooks.json'))) return dir;
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (dir === root) break;
    dir = path.dirname(dir);
  }

  return null;
}

function tokenprofDir(workspaceRoot) {
  return path.join(workspaceRoot, '.tokenprof');
}

function sessionsPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'sessions.jsonl');
}

module.exports = {
  resolveWorkspaceRoot,
  extractWorkspaceFromPayload,
  walkForWorkspaceMarkers,
  tokenprofDir,
  sessionsPath,
};
