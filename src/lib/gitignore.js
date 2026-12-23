'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TOKENPROF_ENTRY = '.tokenprof/';
const HOOKS_ENTRY = '.cursor/hooks.json';
const GITIGNORE_ENTRIES = [TOKENPROF_ENTRY, HOOKS_ENTRY];

function ensureGitignore(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  let content = '';
  let existed = false;

  if (fs.existsSync(gitignorePath)) {
    existed = true;
    content = fs.readFileSync(gitignorePath, 'utf8');
  }

  const missing = GITIGNORE_ENTRIES.filter((entry) => !hasIgnoreEntry(content, entry));
  if (missing.length === 0) {
    return {
      path: gitignorePath,
      created: !existed,
      updated: false,
      added: [],
      entries: GITIGNORE_ENTRIES,
    };
  }

  let next = content;
  if (next.length > 0 && !next.endsWith('\n')) next += '\n';
  if (!hasTokenprofBlock(next)) {
    next += '\n# tokenprof local files\n';
  }
  for (const entry of missing) {
    next += `${entry}\n`;
  }

  fs.writeFileSync(gitignorePath, next, 'utf8');
  return {
    path: gitignorePath,
    created: !existed,
    updated: true,
    added: missing,
    entries: GITIGNORE_ENTRIES,
  };
}

function hasTokenprofEntry(content) {
  return hasIgnoreEntry(content, TOKENPROF_ENTRY);
}

function hasHooksEntry(content) {
  return hasIgnoreEntry(content, HOOKS_ENTRY);
}

function hasIgnoreEntry(content, entry) {
  const lines = String(content || '').split(/\r?\n/);
  const normalized = normalizeIgnoreEntry(entry);
  return lines.some((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return false;
    if (normalizeIgnoreEntry(trimmed) === normalized) return true;
    // A parent directory ignore already covers the generated file.
    if (normalized === HOOKS_ENTRY && (trimmed === '.cursor/' || trimmed === '.cursor' || trimmed === '/.cursor/' || trimmed === '/.cursor')) {
      return true;
    }
    return false;
  });
}

function hasTokenprofBlock(content) {
  return /(?:^|\n)# tokenprof local (?:session data|files)\n/.test(content);
}

function normalizeIgnoreEntry(entry) {
  return String(entry || '')
    .trim()
    .replace(/^\//, '')
    .replace(/\/$/, '');
}

module.exports = {
  ensureGitignore,
  hasTokenprofEntry,
  hasHooksEntry,
  hasIgnoreEntry,
  TOKENPROF_ENTRY,
  HOOKS_ENTRY,
  GITIGNORE_ENTRIES,
};
