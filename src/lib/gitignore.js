'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TOKENPROF_ENTRY = '.tokenprof/';
const HOOKS_ENTRY = '.cursor/hooks.json';
const GITIGNORE_ENTRIES = [TOKENPROF_ENTRY];
const TEAM_GITIGNORE_ENTRIES = [
  '.tokenprof/sessions.jsonl',
  '.tokenprof/annotations.json',
  '.tokenprof/reports/',
  '.tokenprof/runtime/',
  '!.tokenprof/config.json',
];

function ensureGitignore(workspaceRoot, options = {}) {
  if (options.mode === 'team') return ensureTeamGitignore(workspaceRoot);
  return ensurePersonalGitignore(workspaceRoot);
}

function ensurePersonalGitignore(workspaceRoot) {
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

function ensureTeamGitignore(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  let content = '';
  let existed = false;
  if (fs.existsSync(gitignorePath)) {
    existed = true;
    content = fs.readFileSync(gitignorePath, 'utf8');
  }

  const lines = String(content || '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    // Team hooks are committed, and config.json must stay commitable.
    if (trimmed === '.tokenprof/' || trimmed === '.tokenprof' || trimmed === '/.tokenprof/' || trimmed === '/.tokenprof') {
      continue;
    }
    if (trimmed === HOOKS_ENTRY || trimmed === '.cursor/hooks.json') {
      continue;
    }
    kept.push(line);
  }
  let next = kept.join('\n');
  if (next.length > 0 && !next.endsWith('\n')) next += '\n';

  const missing = TEAM_GITIGNORE_ENTRIES.filter((entry) => !hasIgnoreEntry(next, entry));
  if (missing.length) {
    if (!hasTokenprofBlock(next)) next += '\n# tokenprof local files\n';
    for (const entry of missing) next += `${entry}\n`;
  }

  const updated = next !== content;
  if (updated) fs.writeFileSync(gitignorePath, next, 'utf8');
  return {
    path: gitignorePath,
    created: !existed,
    updated,
    added: missing,
    entries: TEAM_GITIGNORE_ENTRIES,
    mode: 'team',
  };
}

function removeTeamGitignoreEntries(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    return { path: gitignorePath, updated: false, removed: [] };
  }
  const content = fs.readFileSync(gitignorePath, 'utf8');
  const drop = new Set(TEAM_GITIGNORE_ENTRIES.map((entry) => normalizeIgnoreEntry(entry)));
  const removed = [];
  const kept = [];
  for (const line of String(content).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && drop.has(normalizeIgnoreEntry(trimmed))) {
      removed.push(trimmed);
      continue;
    }
    kept.push(line);
  }
  if (!removed.length) return { path: gitignorePath, updated: false, removed: [] };
  let next = kept.join('\n');
  if (content.endsWith('\n') && !next.endsWith('\n')) next += '\n';
  fs.writeFileSync(gitignorePath, next, 'utf8');
  return { path: gitignorePath, updated: true, removed };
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
  TEAM_GITIGNORE_ENTRIES,
  ensureTeamGitignore,
  removeTeamGitignoreEntries,
};
