'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TOKENPROF_ENTRY = '.tokenprof/';

function ensureGitignore(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  let content = '';
  let existed = false;

  if (fs.existsSync(gitignorePath)) {
    existed = true;
    content = fs.readFileSync(gitignorePath, 'utf8');
  }

  if (hasTokenprofEntry(content)) {
    return { path: gitignorePath, created: !existed, updated: false };
  }

  let next = content;
  if (next.length > 0 && !next.endsWith('\n')) next += '\n';
  next += `\n# tokenprof local session data\n${TOKENPROF_ENTRY}\n`;

  fs.writeFileSync(gitignorePath, next, 'utf8');
  return { path: gitignorePath, created: !existed, updated: true };
}

function hasTokenprofEntry(content) {
  const lines = content.split(/\r?\n/);
  return lines.some((line) => {
    const trimmed = line.trim();
    return (
      trimmed === '.tokenprof/' ||
      trimmed === '.tokenprof' ||
      trimmed === '/.tokenprof/' ||
      trimmed === '/.tokenprof'
    );
  });
}

module.exports = {
  ensureGitignore,
  hasTokenprofEntry,
  TOKENPROF_ENTRY,
};
