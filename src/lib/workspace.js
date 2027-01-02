'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Resolve the workspace root for tokenprof data (.tokenprof/).
 *
 * Priority:
 * 1. Explicit `--root` / options.root
 * 2. Multi-root `workspace_roots` with smart matching (path → session → markers → cwd)
 * 3. Other single workspace fields from the payload
 * 4. Walk up from cwd looking for .tokenprof / .cursor / .git
 * 5. cwd
 */
function resolveWorkspaceRoot(options = {}) {
  const payload = options.payload || null;
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();

  if (options.root) {
    return path.resolve(options.root);
  }

  const roots = normalizeWorkspaceRoots(extractWorkspaceRootsList(payload));
  if (roots.length === 1) {
    return roots[0];
  }
  if (roots.length > 1) {
    return resolveAmongWorkspaceRoots(roots, payload, cwd);
  }

  const fromPayload = extractWorkspaceFromPayload(payload);
  if (fromPayload) {
    return path.resolve(fromPayload);
  }

  const walked = walkForWorkspaceMarkers(cwd);
  if (walked) return walked;

  return cwd;
}

/**
 * Legacy helper: first matching workspace field from a payload.
 * For arrays (workspace_roots), returns the first non-empty string.
 * Prefer resolveWorkspaceRoot for multi-root-aware selection.
 */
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

function extractWorkspaceRootsList(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const raw = payload.workspace_roots ?? payload.workspaceRoots;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
}

function normalizeWorkspaceRoots(roots) {
  const seen = new Set();
  const out = [];
  for (const root of roots) {
    const resolved = path.resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function resolveAmongWorkspaceRoots(roots, payload, cwd) {
  // 1. Longest path-prefix match against payload paths (file_path, cwd, …).
  const byPath = matchRootByPayloadPaths(payload, roots);
  if (byPath) return byPath;

  // 2. Prefer an already-instrumented root; session id wins when present.
  const byMarker = matchRootByMarkers(roots, extractSessionIdFromPayload(payload));
  if (byMarker) return byMarker;

  // 3. process.cwd() / options.cwd if it falls inside a workspace root.
  const byCwd = matchRootByPath(cwd, roots);
  if (byCwd) return byCwd;

  // 4. Last resort: first listed root (historical behavior).
  return roots[0];
}

function matchRootByPayloadPaths(payload, roots) {
  if (!payload || typeof payload !== 'object') return null;

  const candidates = collectPayloadPathCandidates(payload);
  let best = null;
  let bestLen = -1;

  for (const candidate of candidates) {
    const matched = matchRootByPath(candidate, roots);
    if (!matched) continue;
    const len = matched.length;
    if (len > bestLen) {
      best = matched;
      bestLen = len;
    }
  }

  return best;
}

function collectPayloadPathCandidates(payload) {
  const found = [];
  const push = (value) => {
    if (typeof value === 'string' && value.trim()) {
      found.push(value.trim());
    }
  };

  const keys = [
    'file_path',
    'filePath',
    'target_file',
    'targetFile',
    'path',
    'working_directory',
    'workingDirectory',
    'cwd',
    'directory',
    'dir',
    'workspace_root',
    'workspaceRoot',
    'target',
    'file',
    'transcript_path',
    'transcriptPath',
    'agent_transcript_path',
    'agentTranscriptPath',
  ];

  for (const key of keys) {
    push(payload[key]);
  }

  const nestedContainers = [
    payload.tool_input,
    payload.toolInput,
    payload.input,
    payload.arguments,
    payload.args,
    payload.tool,
    payload.workspace,
    payload.context,
  ].filter((v) => v && typeof v === 'object');

  for (const container of nestedContainers) {
    for (const key of keys) {
      push(container[key]);
    }
  }

  for (const key of ['edits', 'files', 'file_paths', 'filePaths']) {
    const list = payload[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        for (const field of keys) push(item[field]);
      }
    }
  }

  return found;
}

/**
 * Longest workspace-root prefix that contains `filePath`.
 * Roots must already be absolute/resolved.
 */
function matchRootByPath(filePath, roots) {
  if (!filePath || typeof filePath !== 'string') return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;

  if (!path.isAbsolute(trimmed)) {
    const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
    let named = null;
    let namedLen = -1;
    for (const root of roots) {
      const base = path.basename(root);
      if ((normalized === base || normalized.startsWith(`${base}/`)) && root.length > namedLen) {
        named = root;
        namedLen = root.length;
      }
    }
    if (named) return named;

    const hits = [];
    for (const root of roots) {
      const candidate = path.resolve(root, trimmed);
      if (isPathInsideRoot(candidate, root) && fs.existsSync(candidate)) hits.push(root);
    }
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      hits.sort((a, b) => b.length - a.length);
      return hits[0];
    }
  }

  let resolved;
  try {
    resolved = path.resolve(trimmed);
  } catch {
    return null;
  }

  let best = null;
  let bestLen = -1;
  for (const root of roots) {
    if (isPathInsideRoot(resolved, root) && root.length > bestLen) {
      best = root;
      bestLen = root.length;
    }
  }
  return best;
}

function isPathInsideRoot(absPath, root) {
  if (absPath === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return absPath.startsWith(prefix);
}

function matchRootByMarkers(roots, sessionId) {
  if (sessionId) {
    const withSession = roots.filter((root) => sessionsFileContainsSession(root, sessionId));
    if (withSession.length === 1) return withSession[0];
    if (withSession.length > 1) {
      // Prefer the instrumented one among session matches.
      const instrumented = withSession.find(rootLooksInstrumented);
      return instrumented || withSession[0];
    }
  }

  const instrumented = roots.filter(rootLooksInstrumented);
  if (instrumented.length >= 1) return instrumented[0];
  return null;
}

function rootLooksInstrumented(root) {
  if (fs.existsSync(path.join(root, '.tokenprof'))) return true;
  const hooksFile = path.join(root, '.cursor', 'hooks.json');
  if (!fs.existsSync(hooksFile)) return false;
  try {
    const raw = fs.readFileSync(hooksFile, 'utf8');
    return raw.includes('tokenprof');
  } catch {
    return false;
  }
}

function sessionsFileContainsSession(root, sessionId) {
  const file = path.join(root, '.tokenprof', 'sessions.jsonl');
  if (!fs.existsSync(file)) return false;
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(sessionId)) return false;
    // Confirm it's actually a session_id field value, not a coincidental substring.
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed);
        const id = event.session_id || event.conversation_id || event.sessionId;
        if (id === sessionId) return true;
      } catch {
        // skip corrupt lines
      }
    }
  } catch {
    return false;
  }
  return false;
}

function extractSessionIdFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const id =
    payload.parent_conversation_id ||
    payload.parentConversationId ||
    payload.parent_agent_id ||
    payload.parentAgentId ||
    payload.conversation_id ||
    payload.conversationId ||
    payload.session_id ||
    payload.sessionId ||
    payload.composerId ||
    payload.composer_id ||
    payload.generation_id ||
    payload.generationId ||
    null;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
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

/**
 * Format a file path for CLI display.
 * Paths inside the workspace root become repo-relative (posix separators).
 * Paths outside the root are left unchanged (still absolute / as recorded).
 */
function toRepoRelativePath(filePath, workspaceRoot) {
  if (filePath == null || typeof filePath !== 'string') return filePath;
  if (!filePath) return filePath;
  if (!workspaceRoot) return normalizeDisplaySeparators(filePath);

  const trimmed = filePath.trim();
  if (!trimmed) return filePath;

  if (!path.isAbsolute(trimmed)) {
    return normalizeDisplaySeparators(trimmed.replace(/^\.[/\\]/, ''));
  }

  let root;
  let resolved;
  try {
    root = path.resolve(workspaceRoot);
    resolved = path.resolve(trimmed);
  } catch {
    return filePath;
  }

  if (!isPathInsideRoot(resolved, root) && resolved !== root) {
    return filePath;
  }

  if (resolved === root) return '.';
  return normalizeDisplaySeparators(path.relative(root, resolved));
}

function normalizeDisplaySeparators(p) {
  return String(p).replace(/\\/g, '/');
}

module.exports = {
  resolveWorkspaceRoot,
  extractWorkspaceFromPayload,
  extractWorkspaceRootsList,
  normalizeWorkspaceRoots,
  matchRootByPath,
  matchRootByPayloadPaths,
  matchRootByMarkers,
  collectPayloadPathCandidates,
  extractSessionIdFromPayload,
  walkForWorkspaceMarkers,
  tokenprofDir,
  sessionsPath,
  toRepoRelativePath,
  isPathInsideRoot,
  sessionsFileContainsSession,
};
