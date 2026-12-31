'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  listExistingAgentFiles,
  summarizeAlwaysOnRules,
  discoverProjectConventions,
  formatProjectConventions,
} = require('./project-conventions');

const CHARS_PER_TOKEN = 4;
function charsToTokens(chars) {
  return Math.ceil((Number(chars) || 0) / CHARS_PER_TOKEN);
}

const NOISY_DIRS = [
  'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.svelte-kit',
  '.turbo', '.vercel', '.output', '__pycache__', '.pytest_cache',
  'target', '.cache', '.parcel-cache', 'storybook-static',
];

const LOCKFILES = [
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
  'Cargo.lock', 'poetry.lock', 'composer.lock', 'Gemfile.lock',
  'go.sum', 'bun.lockb', 'bun.lock',
];

const MINIFIED_PATTERNS = ['.min.js', '.min.css', '.bundle.js'];
const MAP_EXT = '.map';
const SNAP_EXT = '.snap';

const LARGE_DATA_EXTS = new Set(['.json', '.sql', '.csv', '.tsv', '.xml', '.ndjson', '.jsonl']);
const LARGE_DATA_THRESHOLD = 50 * 1024;

const GENERIC_STEMS = new Set([
  'utils', 'helpers', 'types', 'constants', 'config', 'service', 'index',
]);

const OVERSIZED_WARNING = 400;
const OVERSIZED_HIGH = 800;

const MCP_TOKENS_PER_SERVER = 1500;

const IGNORE_KINDS = new Set(['lockfile', 'build', 'snap', 'map', 'minified', 'orm-meta']);
const TEST_KINDS = new Set(['test', 'mock', 'integration']);
const GENERATED_DUMP_CAP = 8;
const SOURCE_LIKE_KINDS = new Set(['source', 'docs']);
const SOURCE_EXTS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.kts',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.php',
  '.swift', '.scala', '.sh', '.bash', '.zsh',
  '.vue', '.svelte', '.css', '.scss', '.less',
]);
const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst', '.html', '.htm']);

const TEST_DOC_RE = /\b(test|npm test|pnpm test|yarn test|pytest|jest|vitest|cargo test|go test)\b/;
const BUILD_DOC_RE = /\b(build|npm run build|pnpm run build|make build|cargo build)\b/;
const LINT_DOC_RE = /\b(lint|eslint|ruff|prettier|biome)\b/;

function exists(dir, name) {
  try { return fs.existsSync(path.join(dir, name)); } catch { return false; }
}

function readText(filePath) {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return null; }
}

function statSafe(filePath) {
  try { return fs.statSync(filePath); } catch { return null; }
}

function normalizeRel(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function escapeRegex(text) {
  return String(text).replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegexSource(glob) {
  let i = 0;
  let out = '';
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (c === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += escapeRegex(c);
    i += 1;
  }
  return out;
}

function compileIgnorePattern(raw) {
  let pattern = String(raw || '').trim();
  if (!pattern || pattern.startsWith('#')) return null;
  let negate = false;
  if (pattern.startsWith('!')) {
    negate = true;
    pattern = pattern.slice(1).trim();
  }
  if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
    pattern = pattern.slice(1);
  }
  if (!pattern) return null;
  let dirOnly = false;
  if (pattern.endsWith('/')) {
    dirOnly = true;
    pattern = pattern.slice(0, -1);
  }
  let anchored = false;
  if (pattern.startsWith('/')) {
    anchored = true;
    pattern = pattern.slice(1);
  }
  if (!pattern) return null;
  return {
    negate,
    dirOnly,
    anchored: anchored || pattern.includes('/'),
    source: globToRegexSource(pattern),
  };
}

function compiledPatternMatches(relPath, compiled, isDir) {
  const rel = normalizeRel(relPath);
  if (!rel || !compiled) return false;
  const re = compiled.anchored
    ? new RegExp(`^${compiled.source}(?:/.*)?$`)
    : new RegExp(`(?:^|/)${compiled.source}(?:/.*)?$`);

  if (compiled.dirOnly) {
    if (isDir && re.test(rel)) return true;
    const parts = rel.split('/');
    const last = isDir ? parts.length : parts.length - 1;
    for (let i = 1; i <= last; i++) {
      const parent = parts.slice(0, i).join('/');
      if (re.test(parent)) return true;
    }
    return false;
  }

  return re.test(rel);
}

function isIgnored(relPath, ignorePatterns, isDir = false) {
  let ignored = false;
  for (const raw of ignorePatterns || []) {
    const compiled = compileIgnorePattern(raw);
    if (!compiled) continue;
    if (compiledPatternMatches(relPath, compiled, isDir)) {
      ignored = !compiled.negate;
    }
  }
  return ignored;
}

function loadIgnorePatterns(dir, filename) {
  const text = readText(path.join(dir, filename));
  if (!text) return [];
  return text.split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.tokenprof', '__pycache__', '.hg', '.svn']);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.svg',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.o', '.a',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.mp3', '.mp4', '.avi', '.mov', '.mkv', '.wav', '.ogg',
  '.wasm', '.pyc', '.class', '.jar',
]);

function isBinaryExt(ext) {
  return BINARY_EXTS.has(ext.toLowerCase());
}

function walkSourceFiles(dir, combinedIgnore, rootDir) {
  const files = [];
  const queue = [dir];

  while (queue.length) {
    const current = queue.shift();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (isIgnored(relPath, combinedIgnore, true)) continue;
        queue.push(fullPath);
      } else if (entry.isFile()) {
        if (isIgnored(relPath, combinedIgnore, false)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (isBinaryExt(ext)) continue;
        files.push({ path: relPath, fullPath, ext });
      }
    }
  }
  return files;
}

function isNamedOrmMetaDir(relPath) {
  const rel = normalizeRel(relPath).toLowerCase();
  return /(^|\/)migrations\/meta(\/|$)/.test(rel) || /(^|\/)drizzle\/meta(\/|$)/.test(rel);
}

function ormMetaDir(relPath) {
  const rel = normalizeRel(relPath);
  const lower = rel.toLowerCase();
  const idx = lower.lastIndexOf('/meta/');
  if (idx >= 0) return rel.slice(0, idx + '/meta'.length) + '/';
  if (lower.startsWith('meta/')) return 'meta/';
  if (lower.endsWith('/meta')) return rel + '/';
  return null;
}

function isKnownDrizzleMetaFile(relPath) {
  const rel = normalizeRel(relPath);
  const lower = rel.toLowerCase();
  const base = path.basename(lower);
  const inMeta = isNamedOrmMetaDir(rel) || /(^|\/)meta\//.test(lower);
  if (!inMeta) return false;
  if (base === '_journal.json') return true;
  if (base.endsWith('_snapshot.json')) return true;
  return false;
}

function isOrmMetaPath(relPath) {
  return isKnownDrizzleMetaFile(relPath);
}

function isUnknownOrmMetaPath(relPath) {
  const rel = normalizeRel(relPath);
  if (!rel || rel.endsWith('/')) return false;
  return isNamedOrmMetaDir(rel) && !isKnownDrizzleMetaFile(rel);
}

function classifyTestLikePath(relPath) {
  const rel = normalizeRel(relPath);
  const base = path.basename(rel).toLowerCase();
  const parts = rel.split('/').map((part) => part.toLowerCase());
  if (parts.includes('__mocks__') || /\.mock\./.test(base) || /\.mock\.[^.]+$/.test(base)) {
    return 'mock';
  }
  if (
    parts.some((part) => part === 'integ' || part === 'integration' || part === 'e2e')
    || /\.integ\./.test(base)
    || /\.integration\./.test(base)
  ) {
    return 'integration';
  }
  if (
    parts.some((part) => part === '__tests__' || part === 'test' || part === 'tests' || part === 'spec' || part === 'specs')
    || /\.(spec|test)\./.test(base)
  ) {
    return 'test';
  }
  return null;
}

function isBroadGlob(globs) {
  return String(globs || '')
    .split(',')
    .map((part) => part.trim())
    .some((part) => part.includes('*') || part.includes('?'));
}

function formatCappedList(items, cap = GENERATED_DUMP_CAP) {
  const list = items || [];
  if (list.length <= cap) return list.join(', ');
  return `${list.slice(0, cap).join(', ')} and ${list.length - cap} more`;
}

function isContractPath(relPath) {
  const rel = normalizeRel(relPath);
  const base = path.basename(rel).toLowerCase();
  if (base === 'openapi.json' || base === 'openapi.yaml' || base === 'openapi.yml') return true;
  if (base === 'swagger.json' || base === 'swagger.yaml' || base === 'swagger.yml') return true;
  if (base.endsWith('.schema.json')) return true;
  return false;
}

function classifyAuditPath(relPath) {
  const rel = normalizeRel(relPath);
  const base = path.basename(rel);
  const ext = path.extname(base).toLowerCase();
  const parts = rel.split('/');

  if (LOCKFILES.includes(base)) return 'lockfile';
  if (base.endsWith(SNAP_EXT)) return 'snap';
  if (base.endsWith(MAP_EXT)) return 'map';
  if (MINIFIED_PATTERNS.some((p) => base.endsWith(p))) return 'minified';
  if (parts.some((part) => NOISY_DIRS.includes(part))) return 'build';
  if (isOrmMetaPath(rel)) return 'orm-meta';
  if (isUnknownOrmMetaPath(rel)) return 'orm-unknown';
  if (isContractPath(rel)) return 'contract';
  if (DOC_EXTS.has(ext)) return 'docs';
  const testLike = classifyTestLikePath(rel);
  if (testLike) return testLike;
  if (SOURCE_EXTS.has(ext)) return 'source';
  return 'source';
}

function hasClaudeCodeUse(dir) {
  return exists(dir, 'CLAUDE.md')
    || exists(dir, '.claude')
    || exists(dir, '.claude/settings.json')
    || exists(dir, '.claude/settings.local.json');
}

function formatSizedFile(file) {
  return `${file.path} (${file.lines} lines, ~${file.tokens} tokens)`;
}

function instructionCoverage(text) {
  const lower = String(text || '').toLowerCase();
  return {
    test: TEST_DOC_RE.test(lower),
    build: BUILD_DOC_RE.test(lower),
    lint: LINT_DOC_RE.test(lower),
  };
}

function coverageComplete(coverage) {
  return Boolean(coverage && coverage.test && (coverage.build || coverage.lint));
}

function formatDiscoveredScripts(conventions) {
  const commands = (conventions && conventions.commands) || [];
  if (!commands.length) return '';
  return commands.map((cmd) => `${cmd.kind}: ${cmd.invoke}`).join('; ');
}

function collectRuleCoverage(dir, agentFiles) {
  const ruleFiles = (agentFiles || []).filter((f) => String(f.path || '').startsWith('.cursor/rules/'));
  if (!ruleFiles.length) return { hasRules: false, coverage: { test: false, build: false, lint: false }, alwaysApply: [] };
  let blob = '';
  const alwaysApply = [];
  for (const file of ruleFiles) {
    blob += `\n${readText(path.join(dir, file.path)) || ''}`;
    if (file.always_apply === true) alwaysApply.push(file.path);
  }
  return {
    hasRules: true,
    coverage: instructionCoverage(blob),
    alwaysApply,
    ruleFiles: ruleFiles.map((f) => f.path),
  };
}

function auditIgnoreNoise(dir) {
  const findings = [];
  const hasCursorignore = exists(dir, '.cursorignore');
  const hasClaudeignore = exists(dir, '.claudeignore');
  const claudeCodeUse = hasClaudeCodeUse(dir);
  const gitignorePatterns = loadIgnorePatterns(dir, '.gitignore');
  const cursorignorePatterns = hasCursorignore ? loadIgnorePatterns(dir, '.cursorignore') : [];
  const allIgnore = [...gitignorePatterns, ...cursorignorePatterns];
  const suggestedIgnores = [];
  const suggestedContracts = [];

  const presentNoisyDirs = NOISY_DIRS.filter((d) => exists(dir, d));
  const unignoredNoisyDirs = presentNoisyDirs.filter((d) => !isIgnored(d, allIgnore, true));

  const sourceFiles = walkSourceFiles(dir, [], dir);
  const unignoredLockfiles = [];
  const unignoredMinified = [];
  const unignoredMaps = [];
  const unignoredSnaps = [];
  const unignoredOrmMeta = [];
  const unknownOrmMeta = [];
  const unignoredLargeData = [];
  const unignoredContracts = [];
  const sizedContracts = [];

  for (const file of sourceFiles) {
    const name = path.basename(file.path);
    const kind = classifyAuditPath(file.path);
    if (kind === 'lockfile' && !isIgnored(file.path, allIgnore)) {
      unignoredLockfiles.push(file.path);
    }
    if (MINIFIED_PATTERNS.some((p) => name.endsWith(p)) && !isIgnored(file.path, allIgnore)) {
      unignoredMinified.push(file.path);
    }
    if (name.endsWith(MAP_EXT) && !isIgnored(file.path, allIgnore)) {
      unignoredMaps.push(file.path);
    }
    if (name.endsWith(SNAP_EXT) && !isIgnored(file.path, allIgnore)) {
      unignoredSnaps.push(file.path);
    }
    if (kind === 'orm-meta' && !isIgnored(file.path, allIgnore)) {
      unignoredOrmMeta.push(file.path);
    }
    if (kind === 'orm-unknown' && !isIgnored(file.path, allIgnore)) {
      unknownOrmMeta.push(file.path);
    }
    const stat = (kind === 'contract' || LARGE_DATA_EXTS.has(file.ext))
      ? statSafe(file.fullPath)
      : null;
    if (kind === 'contract' && !isIgnored(file.path, allIgnore)) {
      const text = readText(file.fullPath);
      const lines = text ? text.split('\n').length : 0;
      if ((stat && stat.size > LARGE_DATA_THRESHOLD) || lines >= OVERSIZED_WARNING) {
        sizedContracts.push(file.path);
      }
    }
    if (stat && stat.size > LARGE_DATA_THRESHOLD && !isIgnored(file.path, allIgnore)) {
      if (kind === 'contract') {
        unignoredContracts.push({ path: file.path, size: stat.size });
      } else if (
        kind !== 'orm-meta'
        && kind !== 'orm-unknown'
        && kind !== 'lockfile'
        && LARGE_DATA_EXTS.has(file.ext)
      ) {
        unignoredLargeData.push({ path: file.path, size: stat.size });
      }
    }
  }

  const noisyArtifacts = unignoredNoisyDirs.length + unignoredLockfiles.length +
    unignoredMinified.length + unignoredMaps.length + unignoredSnaps.length +
    unignoredOrmMeta.length + unignoredLargeData.length;

  if (!hasCursorignore && noisyArtifacts > 0) {
    findings.push({
      severity: 'high',
      axis: 'ignore',
      title: 'Missing .cursorignore',
      message: `No .cursorignore found but ${noisyArtifacts} noisy artifact(s) exist. Create one to prevent agents from reading build outputs, lockfiles, snapshots, and generated files.`,
      suggestion: 'Create a .cursorignore file with the suggested entries below.',
      counts_toward_score: false,
    });
  }

  if (unignoredNoisyDirs.length) {
    for (const d of unignoredNoisyDirs) suggestedIgnores.push(d + '/');
    findings.push({
      severity: 'high',
      axis: 'ignore',
      title: 'Unignored build/cache directories',
      message: `${unignoredNoisyDirs.length} build/cache director${unignoredNoisyDirs.length === 1 ? 'y' : 'ies'} present and not ignored: ${unignoredNoisyDirs.join(', ')}. These flood agent grep/read with generated code.`,
      suggestion: `Add to .cursorignore: ${unignoredNoisyDirs.map((d) => d + '/').join(', ')}. Do not edit generated files in those directories.`,
    });
  }

  if (unignoredLockfiles.length) {
    for (const f of unignoredLockfiles) suggestedIgnores.push(f);
    findings.push({
      severity: 'medium',
      axis: 'ignore',
      title: 'Unignored lockfiles',
      message: `${unignoredLockfiles.length} lockfile(s) not ignored: ${unignoredLockfiles.join(', ')}. Each can be 10k+ lines and pollutes grep results. Do not split or edit lockfiles.`,
      suggestion: 'Add the lockfiles named above to .cursorignore.',
    });
  }

  if (unignoredMinified.length) {
    for (const f of unignoredMinified) {
      const ext = path.extname(f);
      const stem = f.endsWith('.bundle.js') ? '*.bundle.js' : `*${ext.replace('.', '.min.')}`;
      if (!suggestedIgnores.includes(stem)) suggestedIgnores.push(stem);
    }
    findings.push({
      severity: 'medium',
      axis: 'ignore',
      title: 'Unignored minified bundles',
      message: `${unignoredMinified.length} minified/bundle file(s) found and not ignored: ${unignoredMinified.slice(0, 8).join(', ')}${unignoredMinified.length > 8 ? '...' : ''}.`,
      suggestion: 'Add *.min.js, *.min.css, *.bundle.js to .cursorignore. Do not split generated bundles.',
    });
  }

  if (unignoredMaps.length) {
    if (!suggestedIgnores.includes('*.map')) suggestedIgnores.push('*.map');
    findings.push({
      severity: 'info',
      axis: 'ignore',
      title: 'Unignored source maps',
      message: `${unignoredMaps.length} source map file(s) (.map) not ignored: ${unignoredMaps.slice(0, 8).join(', ')}${unignoredMaps.length > 8 ? '...' : ''}.`,
      suggestion: 'Add *.map to .cursorignore.',
    });
  }

  if (unignoredSnaps.length) {
    if (!suggestedIgnores.includes('*.snap')) suggestedIgnores.push('*.snap');
    findings.push({
      severity: 'info',
      axis: 'ignore',
      title: 'Unignored snapshot files',
      message: `${unignoredSnaps.length} snapshot file(s) (.snap) not ignored: ${unignoredSnaps.join(', ')}.`,
      suggestion: 'Add *.snap to .cursorignore. Do not split snapshot files.',
    });
  }

  if (unignoredOrmMeta.length) {
    const unknownByDir = new Map();
    for (const filePath of unknownOrmMeta) {
      const dir = ormMetaDir(filePath) || filePath;
      if (!unknownByDir.has(dir)) unknownByDir.set(dir, []);
      unknownByDir.get(dir).push(filePath);
    }
    const generatedByDir = new Map();
    for (const filePath of unignoredOrmMeta) {
      const dir = ormMetaDir(filePath) || filePath;
      if (!generatedByDir.has(dir)) generatedByDir.set(dir, []);
      generatedByDir.get(dir).push(filePath);
    }

    const namedGenerated = [];
    const collapsedDirs = [];
    for (const [dir, files] of generatedByDir) {
      const unknowns = unknownByDir.get(dir) || [];
      if (unknowns.length) {
        const journals = files.filter((p) => path.basename(p).toLowerCase() === '_journal.json');
        const snapshots = files.filter((p) => path.basename(p).toLowerCase().endsWith('_snapshot.json'));
        for (const journal of journals) {
          if (!suggestedIgnores.includes(journal)) suggestedIgnores.push(journal);
          namedGenerated.push(journal);
        }
        if (snapshots.length && snapshots.length <= GENERATED_DUMP_CAP) {
          for (const snapshot of snapshots) {
            if (!suggestedIgnores.includes(snapshot)) suggestedIgnores.push(snapshot);
            namedGenerated.push(snapshot);
          }
        } else if (snapshots.length) {
          const glob = `${dir}*_snapshot.json`;
          if (!suggestedIgnores.includes(glob)) suggestedIgnores.push(glob);
          namedGenerated.push(`${glob} (${snapshots.length} snapshots)`);
        }
      } else if (!suggestedIgnores.includes(dir)) {
        suggestedIgnores.push(dir);
        collapsedDirs.push(dir);
      } else {
        collapsedDirs.push(dir);
      }
    }

    const namedUnknowns = unknownOrmMeta.slice();
    const messageParts = [
      `${unignoredOrmMeta.length} generated ORM metadata file(s) not ignored.`,
    ];
    if (collapsedDirs.length) {
      messageParts.push(`Standard Drizzle metadata can be ignored as ${collapsedDirs.join(', ')}.`);
    }
    if (namedGenerated.length) {
      messageParts.push(`Name snapshots and the journal instead of hiding the directory: ${formatCappedList(namedGenerated)}.`);
    }
    if (namedUnknowns.length) {
      messageParts.push(`Unknown files under migrations/meta need confirmation before ignore: ${formatCappedList(namedUnknowns)}.`);
    }
    findings.push({
      severity: 'medium',
      axis: 'ignore',
      title: 'Unignored ORM migration metadata',
      message: `${messageParts.join(' ')} These generated files are migration artifacts. Do not split or edit them.`,
      suggestion: namedUnknowns.length
        ? 'Ignore named Drizzle snapshots and _journal.json. Confirm unknown metadata files before adding them to .cursorignore.'
        : `Add to .cursorignore: ${collapsedDirs.join(', ') || namedGenerated.join(', ')}. Do not split or edit migration metadata.`,
    });
  }

  if (unknownOrmMeta.length && !unignoredOrmMeta.length) {
    findings.push({
      severity: 'info',
      axis: 'ignore',
      title: 'Unknown migration metadata files',
      message: `${unknownOrmMeta.length} file(s) under migrations/meta are not recognized Drizzle snapshots or _journal.json: ${formatCappedList(unknownOrmMeta)}. Confirm before ignoring them.`,
      suggestion: 'Leave unknown metadata files readable until a human confirms they are generated.',
    });
  }

  if (unignoredLargeData.length) {
    for (const f of unignoredLargeData) {
      if (!suggestedIgnores.includes(f.path)) suggestedIgnores.push(f.path);
    }
    findings.push({
      severity: 'medium',
      axis: 'ignore',
      title: 'Large data/fixture files not ignored',
      message: `${unignoredLargeData.length} data file(s) over 50 KB not ignored: ${unignoredLargeData.slice(0, 5).map((f) => f.path).join(', ')}${unignoredLargeData.length > 5 ? '...' : ''}.`,
      suggestion: `Add to .cursorignore: ${unignoredLargeData.slice(0, 8).map((f) => f.path).join(', ')}`,
    });
  }

  for (const f of unignoredContracts) {
    if (!suggestedContracts.includes(f.path)) suggestedContracts.push(f.path);
  }
  for (const contractPath of sizedContracts) {
    if (!suggestedContracts.includes(contractPath)) suggestedContracts.push(contractPath);
  }

  if (!hasClaudeignore && claudeCodeUse && (noisyArtifacts > 0 || suggestedIgnores.length > 0)) {
    findings.push({
      severity: 'info',
      axis: 'ignore',
      title: 'No .claudeignore',
      message: 'This repository shows Claude Code use. Claude Code also supports .claudeignore for the same ignore list as .cursorignore.',
      suggestion: 'Create .claudeignore with the same entries as .cursorignore and keep the two files in sync.',
    });
  }

  return {
    findings,
    suggestedIgnores,
    suggestedContracts,
    hasClaudeCode: claudeCodeUse,
  };
}

function auditInstructionTax(dir) {
  const findings = [];
  const agentFiles = listExistingAgentFiles(dir);
  const alwaysOnRules = summarizeAlwaysOnRules(agentFiles);

  const mdcFiles = agentFiles.filter((f) => f.path.startsWith('.cursor/rules/'));
  const mdInRules = mdcFiles.filter((f) => f.path.endsWith('.md'));
  const realMdc = mdcFiles.filter((f) => f.path.endsWith('.mdc'));

  const alwaysApplyFiles = realMdc.filter((f) => f.always_apply === true);
  let alwaysApplyTotalChars = 0;
  for (const f of alwaysApplyFiles) {
    alwaysApplyTotalChars += f.chars || 0;
  }
  const alwaysApplyTokens = charsToTokens(alwaysApplyTotalChars);
  const alwaysApplyLines = Math.ceil(alwaysApplyTotalChars / 80);
  const alwaysApplyPaths = alwaysApplyFiles.map((f) => f.path);

  const globScopedFiles = realMdc.filter((f) => f.always_apply !== true && f.globs);
  const broadGlobFiles = globScopedFiles.filter((f) => isBroadGlob(f.globs));
  let globTotalChars = 0;
  for (const f of broadGlobFiles) {
    globTotalChars += f.chars || 0;
  }
  const globRuleSummary = {
    files: broadGlobFiles.length,
    paths: broadGlobFiles.map((f) => f.path),
    total_chars: globTotalChars,
    total_tokens: charsToTokens(globTotalChars),
  };

  if (alwaysApplyFiles.length > 0 && (alwaysApplyLines > 500 || alwaysApplyTokens > 2000)) {
    findings.push({
      severity: 'high',
      axis: 'instructions',
      title: 'High alwaysApply rule tax',
      message: `${alwaysApplyFiles.length} alwaysApply rule(s) totalling ~${alwaysApplyTokens} tokens (~${alwaysApplyTotalChars} chars): ${alwaysApplyPaths.join(', ')}. This is injected on every turn of every session. Consider converting some to glob-scoped rules.`,
      suggestion: `Review alwaysApply rules (${alwaysApplyPaths.join(', ')}) and convert file-specific guidance to glob-scoped .mdc rules.`,
    });
  } else if (alwaysApplyFiles.length > 3) {
    findings.push({
      severity: 'medium',
      axis: 'instructions',
      title: 'Many alwaysApply rules',
      message: `${alwaysApplyFiles.length} rules have alwaysApply: true: ${alwaysApplyPaths.join(', ')}. Each adds to the fixed context tax on every turn.`,
      suggestion: 'Consider converting file-specific alwaysApply rules to glob-scoped rules.',
    });
  }

  if (alwaysApplyTokens === 0 && broadGlobFiles.length) {
    findings.push({
      severity: 'info',
      axis: 'instructions',
      title: 'Glob-scoped rule size',
      message: `${broadGlobFiles.length} broad glob-scoped rule(s) totalling ~${globRuleSummary.total_tokens} tokens (~${globTotalChars} chars). Fixed alwaysApply tax is ~0, but Cursor can still load several matching globs together while coding. This size is informational and is not added to fixed tokens/turn.`,
      suggestion: 'Keep glob-scoped rules narrow. Do not treat this glob-rule size as fixed per-turn tax.',
    });
  }

  if (mdInRules.length) {
    findings.push({
      severity: 'medium',
      axis: 'instructions',
      title: 'Plain .md files in .cursor/rules/',
      message: `${mdInRules.length} plain .md file(s) in .cursor/rules/ will be ignored by Cursor (requires .mdc with frontmatter): ${mdInRules.map((f) => path.basename(f.path)).join(', ')}.`,
      suggestion: 'Rename to .mdc and add frontmatter (alwaysApply, globs, or description).',
    });
  }

  const orphanMdc = realMdc.filter(
    (f) => f.always_apply !== true && !f.globs && !f.description
  );
  if (orphanMdc.length) {
    const hasDescription = orphanMdc.filter((f) => {
      const text = readText(path.join(dir, f.path));
      if (!text) return false;
      const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (!match) return false;
      return /^description:/m.test(match[1]);
    });
    const trueOrphans = orphanMdc.filter((f) => !hasDescription.includes(f));
    if (trueOrphans.length) {
      findings.push({
        severity: 'info',
        axis: 'instructions',
        title: 'Manual-only .mdc rules',
        message: `${trueOrphans.length} .mdc file(s) have no alwaysApply, globs, or description — they activate only via manual @-mention: ${trueOrphans.map((f) => path.basename(f.path)).join(', ')}.`,
        suggestion: 'Add alwaysApply: true, globs, or a description field if they should activate automatically.',
      });
    }
  }

  const agentsMd = agentFiles.find((f) => f.path === 'AGENTS.md');
  const claudeMd = agentFiles.find((f) => f.path === 'CLAUDE.md');
  const cursorrules = agentFiles.find((f) => f.path === '.cursorrules');

  if (agentsMd && agentsMd.chars > 16000) {
    const lines = Math.ceil(agentsMd.chars / 80);
    findings.push({
      severity: 'high',
      axis: 'instructions',
      title: 'AGENTS.md exceeds recommended size',
      message: `AGENTS.md is ~${lines} lines (~${charsToTokens(agentsMd.chars)} tokens). Codex limits to 32 KB. Large root files add to every turn's fixed context.`,
      suggestion: 'Split into nested AGENTS.md files in package/app directories for monorepos.',
    });
  } else if (agentsMd && agentsMd.chars > 8000) {
    findings.push({
      severity: 'medium',
      axis: 'instructions',
      title: 'AGENTS.md is getting large',
      message: `AGENTS.md is ~${charsToTokens(agentsMd.chars)} tokens. Consider splitting per-package guidance into nested files.`,
      suggestion: 'Use nested AGENTS.md files for large monorepos.',
    });
  }

  if (claudeMd && claudeMd.chars > 16000) {
    findings.push({
      severity: 'high',
      axis: 'instructions',
      title: 'CLAUDE.md exceeds recommended size',
      message: `CLAUDE.md is ~${charsToTokens(claudeMd.chars)} tokens. Large files increase fixed context tax.`,
      suggestion: 'Keep CLAUDE.md as a thin import (@AGENTS.md) and move shared guidance to AGENTS.md.',
    });
  }

  if (agentsMd && claudeMd && agentsMd.chars > 500 && claudeMd.chars > 500) {
    findings.push({
      severity: 'medium',
      axis: 'instructions',
      title: 'Duplicate instruction files',
      message: 'Both AGENTS.md and CLAUDE.md have substantial content. Agents read both, duplicating context.',
      suggestion: 'Use AGENTS.md as the single source; make CLAUDE.md a thin import with @AGENTS.md.',
    });
  }

  if (cursorrules && mdcFiles.length > 0) {
    findings.push({
      severity: 'medium',
      axis: 'instructions',
      title: 'Legacy .cursorrules coexists with .cursor/rules/',
      message: '.cursorrules is a legacy file. When .cursor/rules/ exists, it adds redundant context.',
      suggestion: 'Migrate .cursorrules content into scoped .mdc rules and delete .cursorrules.',
    });
  }

  const hasPackages = exists(dir, 'packages');
  const hasApps = exists(dir, 'apps');
  const hasServices = exists(dir, 'services');
  if ((hasPackages || hasApps || hasServices) && agentsMd && agentsMd.chars > 4000) {
    const dirs = [hasPackages && 'packages/', hasApps && 'apps/', hasServices && 'services/'].filter(Boolean);
    findings.push({
      severity: 'info',
      axis: 'instructions',
      title: 'Consider nested AGENTS.md for monorepo',
      message: `Monorepo structure detected (${dirs.join(', ')}) with a ${charsToTokens(agentsMd.chars)}-token root AGENTS.md. Nested files scope instructions to the relevant package.`,
      suggestion: `Add AGENTS.md files inside ${dirs.join(', ')} subdirectories with package-specific guidance.`,
    });
  }

  return {
    findings,
    alwaysApply: {
      files: alwaysApplyFiles.length,
      paths: alwaysApplyPaths,
      total_chars: alwaysApplyTotalChars,
      total_tokens: alwaysApplyTokens,
    },
    globRules: globRuleSummary,
    totalRuleFiles: mdcFiles.length,
    agentFiles,
    alwaysOnRules,
  };
}

function auditMcpConfig(dir, sessionEvents) {
  const findings = [];
  const mcpConfigs = [];

  for (const name of ['.cursor/mcp.json', '.mcp.json']) {
    const text = readText(path.join(dir, name));
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      const servers = parsed.mcpServers || parsed.servers || parsed;
      if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
        const names = Object.keys(servers);
        mcpConfigs.push({ file: name, servers: names });
      }
    } catch { /* skip malformed */ }
  }

  const claudeSettings = readText(path.join(dir, '.claude', 'settings.json'));
  if (claudeSettings) {
    try {
      const parsed = JSON.parse(claudeSettings);
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        const names = Object.keys(parsed.mcpServers);
        mcpConfigs.push({ file: '.claude/settings.json', servers: names });
      }
    } catch { /* skip */ }
  }

  const allServers = new Set();
  let totalServers = 0;
  for (const config of mcpConfigs) {
    for (const name of config.servers) {
      allServers.add(name);
      totalServers += 1;
    }
  }

  const schemaTokenTax = totalServers * MCP_TOKENS_PER_SERVER;

  if (totalServers > 3) {
    findings.push({
      severity: 'high',
      axis: 'mcp',
      title: 'Many project-level MCP servers',
      message: `${totalServers} MCP server(s) configured across ${mcpConfigs.length} config file(s). Estimated baseline schema tax: ~${schemaTokenTax} tokens/turn. Risk of premature compaction and high fixed context cost.`,
      suggestion: 'Disable project-level MCP servers you do not use frequently. Move rarely-used ones to user-level config.',
    });
  } else if (totalServers > 0) {
    findings.push({
      severity: 'info',
      axis: 'mcp',
      title: 'MCP server configuration',
      message: `${totalServers} MCP server(s) configured. Estimated baseline schema tax: ~${schemaTokenTax} tokens/turn.`,
    });
  }

  if (sessionEvents && sessionEvents.length && allServers.size) {
    const invokedServers = new Set();
    for (const event of sessionEvents) {
      if (event.tool) {
        const tool = String(event.tool);
        for (const server of allServers) {
          if (tool.toLowerCase().includes(server.toLowerCase()) ||
              (event.mcp_server && event.mcp_server === server)) {
            invokedServers.add(server);
          }
        }
      }
      if (event.mcp_server) invokedServers.add(event.mcp_server);
    }

    const unused = [...allServers].filter((s) => !invokedServers.has(s));
    if (unused.length) {
      findings.push({
        severity: 'medium',
        axis: 'mcp',
        title: 'Unused MCP servers (session cross-check)',
        message: `${unused.length} configured MCP server(s) were never invoked across ${sessionEvents.length} recorded events: ${unused.join(', ')}. Their schema still adds ~${unused.length * MCP_TOKENS_PER_SERVER} tokens/turn.`,
        suggestion: `Disable unused servers: ${unused.join(', ')}. Move them to user-level config if occasionally needed.`,
      });
    }
  }

  return {
    findings,
    servers: totalServers,
    schemaTokenTax,
    configs: mcpConfigs,
  };
}

function sizingAdvice(kind) {
  if (IGNORE_KINDS.has(kind)) {
    return 'Ignore these generated or lock files. Never split or edit them.';
  }
  if (kind === 'contract') {
    return 'Use Grep, jq, or offset/limit reads. Do not ignore a contract unless a human confirms, and do not split it as if it were application source.';
  }
  if (kind === 'docs') {
    return 'Prefer offset/limit reads for long docs. Split only if a human confirms the file is hand-maintained source.';
  }
  if (TEST_KINDS.has(kind)) {
    return 'These are tests, mocks, or integration files, not production source. Split a very large test only if needed. Do not treat 400-line specs like business modules.';
  }
  if (kind === 'orm-unknown') {
    return 'Confirm whether this metadata file is generated before ignoring or splitting it.';
  }
  return 'Split named source files into focused modules when feasible. Use offset/limit reads for files that must stay large. Confirm before splitting a module.';
}

function auditFileSizing(dir, sessionEvents) {
  const findings = [];
  const gitignorePatterns = loadIgnorePatterns(dir, '.gitignore');
  const cursorignorePatterns = exists(dir, '.cursorignore')
    ? loadIgnorePatterns(dir, '.cursorignore')
    : [];
  const combinedIgnore = [...gitignorePatterns, ...cursorignorePatterns];
  const sourceFiles = walkSourceFiles(dir, combinedIgnore, dir);

  const oversized = [];
  for (const file of sourceFiles) {
    const text = readText(file.fullPath);
    if (!text) continue;
    const lineCount = text.split('\n').length;
    if (lineCount >= OVERSIZED_WARNING) {
      oversized.push({
        path: file.path,
        lines: lineCount,
        chars: text.length,
        tokens: charsToTokens(text.length),
        severity: lineCount >= OVERSIZED_HIGH ? 'high' : 'warning',
        kind: classifyAuditPath(file.path),
      });
    }
  }

  oversized.sort((a, b) => b.lines - a.lines);

  const sourceHigh = oversized.filter((f) => f.severity === 'high' && SOURCE_LIKE_KINDS.has(f.kind));
  const sourceWarn = oversized.filter((f) => f.severity === 'warning' && SOURCE_LIKE_KINDS.has(f.kind));
  const testHigh = oversized.filter((f) => f.severity === 'high' && TEST_KINDS.has(f.kind));
  const testWarn = oversized.filter((f) => f.severity === 'warning' && TEST_KINDS.has(f.kind));
  const unknownMetaOversized = oversized.filter((f) => f.kind === 'orm-unknown');
  const unknownMetaPresent = sourceFiles.some((file) => classifyAuditPath(file.path) === 'orm-unknown');
  const contractOversized = oversized.filter((f) => f.kind === 'contract');
  const ignoreOversized = oversized.filter((f) => IGNORE_KINDS.has(f.kind));

  if (sourceHigh.length) {
    const realSource = sourceHigh.filter((f) => f.kind === 'source');
    const docs = sourceHigh.filter((f) => f.kind === 'docs');
    const parts = [];
    if (realSource.length) {
      parts.push(`Source files that may be split: ${realSource.map(formatSizedFile).join(', ')}.`);
    }
    if (docs.length) {
      parts.push(`Long docs: ${docs.map(formatSizedFile).join(', ')}. Prefer offset/limit reads.`);
    }
    findings.push({
      severity: 'high',
      axis: 'file-sizing',
      title: 'Token bomb files (>800 lines)',
      message: `${sourceHigh.length} file(s) exceed 800 lines. ${parts.join(' ')}`,
      suggestion: realSource.length
        ? 'Split only the production source files named above if needed. Confirm before splitting a module. Never split lockfiles, generated artifacts, or migration metadata.'
        : 'Use offset/limit reads for these long docs. Do not split generated files.',
    });
  }
  if (sourceWarn.length) {
    findings.push({
      severity: 'medium',
      axis: 'file-sizing',
      title: 'Oversized files (400–800 lines)',
      message: `${sourceWarn.length} file(s) between 400–800 lines: ${sourceWarn.map(formatSizedFile).join(', ')}.`,
      suggestion: sourceWarn.some((f) => f.kind === 'source')
        ? 'Consider splitting the production source files named above when feasible. Confirm before splitting a module.'
        : 'Prefer offset/limit reads for these long files.',
    });
  }
  if (testHigh.length) {
    findings.push({
      severity: 'high',
      axis: 'file-sizing',
      title: 'Large test, mock, or integration files (>800 lines)',
      message: `${testHigh.length} test, mock, or integration file(s) exceed 800 lines: ${testHigh.map((f) => `${formatSizedFile(f)} [${f.kind}]`).join(', ')}. These are not production source.`,
      suggestion: sizingAdvice('test'),
    });
  }
  if (testWarn.length) {
    findings.push({
      severity: 'info',
      axis: 'file-sizing',
      title: 'Oversized test, mock, or integration files (400–800 lines)',
      message: `${testWarn.length} test, mock, or integration file(s) between 400–800 lines: ${testWarn.map((f) => `${formatSizedFile(f)} [${f.kind}]`).join(', ')}. Keep them out of the production split bucket.`,
      suggestion: 'Do not split 400-line specs as if they were business modules. Prefer offset/limit reads unless a human asks to split a test.',
    });
  }
  if (unknownMetaOversized.length) {
    findings.push({
      severity: 'info',
      axis: 'file-sizing',
      title: 'Large unknown migration metadata files',
      message: `${unknownMetaOversized.length} oversized file(s) under migrations/meta are not recognized Drizzle snapshots or _journal.json: ${unknownMetaOversized.map(formatSizedFile).join(', ')}.`,
      suggestion: sizingAdvice('orm-unknown'),
    });
  }
  if (ignoreOversized.length) {
    const ormFiles = ignoreOversized.filter((f) => f.kind === 'orm-meta');
    const otherGenerated = ignoreOversized.filter((f) => f.kind !== 'orm-meta');
    const dumpParts = [];
    if (ormFiles.length && !unknownMetaPresent) {
      const ormDirs = [...new Set(ormFiles.map((f) => ormMetaDir(f.path) || f.path))];
      dumpParts.push(`ORM metadata collapsed to ${ormDirs.join(', ')} (${ormFiles.length} file(s))`);
    } else if (ormFiles.length) {
      dumpParts.push(formatCappedList(ormFiles.map((f) => `${f.path} [${f.kind}]`)));
    }
    if (otherGenerated.length) {
      dumpParts.push(formatCappedList(otherGenerated.map((f) => `${formatSizedFile(f)} [${f.kind}]`)));
    }
    findings.push({
      severity: 'medium',
      axis: 'file-sizing',
      title: 'Large generated or lock files should be ignored',
      message: `${ignoreOversized.length} oversized lockfile, snapshot, map, build, or ORM metadata file(s): ${dumpParts.join('. ')}.`,
      suggestion: 'Add the generated paths already named in Suggested .cursorignore. Never split or edit lockfiles, generated artifacts, or migration metadata.',
    });
  }

  if (sessionEvents && sessionEvents.length && oversized.length) {
    const readStats = new Map();
    for (const event of sessionEvents) {
      if (event.tool !== 'Read' || !event.path) continue;
      const rel = event.path.replace(/\\/g, '/');
      const normed = rel.startsWith('/') ? path.relative(dir, rel).replace(/\\/g, '/') : rel;
      const cur = readStats.get(normed) || { readCount: 0, sessions: new Set() };
      cur.readCount += 1;
      if (event.session_id) cur.sessions.add(event.session_id);
      readStats.set(normed, cur);
    }

    const hotspots = oversized
      .map((f) => {
        const stats = readStats.get(f.path) || { readCount: 0, sessions: new Set() };
        return {
          ...f,
          readCount: stats.readCount,
          sessionCount: stats.sessions.size || (stats.readCount ? 1 : 0),
        };
      })
      .filter((f) => f.readCount >= 2)
      .sort((a, b) => b.readCount * b.tokens - a.readCount * a.tokens);

    if (hotspots.length) {
      findings.push({
        severity: 'high',
        axis: 'file-sizing',
        title: 'Oversized file hotspots (session cross-reference)',
        message: `${hotspots.length} oversized file(s) are also frequently read in sessions. Top: ${hotspots.slice(0, 5).map((f) => `${f.path} (${f.lines} lines, ~${f.tokens} tokens, ${f.readCount} Read(s) across ${f.sessionCount} session(s), ${f.kind})`).join(', ')}.`,
        suggestion: hotspots.every((f) => IGNORE_KINDS.has(f.kind))
          ? 'Ignore these generated or lock files. Never split them.'
          : 'Classify each hotspot before acting: ignore generated/lock files, use Grep/jq or offset reads for contracts, split only named production source files after confirmation, and treat tests, mocks, and integration files separately.',
        hotspots: hotspots.slice(0, 10),
      });
    }
  }

  return {
    findings,
    oversized: oversized.slice(0, 20),
    contracts: contractOversized.map((f) => f.path),
  };
}

function auditFileNaming(dir) {
  const findings = [];
  const gitignorePatterns = loadIgnorePatterns(dir, '.gitignore');
  const cursorignorePatterns = exists(dir, '.cursorignore')
    ? loadIgnorePatterns(dir, '.cursorignore')
    : [];
  const combinedIgnore = [...gitignorePatterns, ...cursorignorePatterns];
  const sourceFiles = walkSourceFiles(dir, combinedIgnore, dir);

  const stemCounts = new Map();
  const indexCount = { total: 0, dirs: new Set() };

  for (const file of sourceFiles) {
    const base = path.basename(file.path);
    const stem = base.replace(/\.[^.]+$/, '').toLowerCase();
    if (GENERIC_STEMS.has(stem)) {
      if (!stemCounts.has(stem)) stemCounts.set(stem, []);
      stemCounts.get(stem).push(file.path);
    }
    if (stem === 'index') {
      indexCount.total += 1;
      indexCount.dirs.add(path.dirname(file.path));
    }
  }

  for (const [stem, files] of stemCounts) {
    if (stem === 'index') {
      if (files.length > 10) {
        findings.push({
          severity: 'medium',
          axis: 'naming',
          title: `High index.* file count (${files.length})`,
          message: `${files.length} index files across ${indexCount.dirs.size} directories. This degrades grep precision — agents must open each to disambiguate.`,
          suggestion: 'Use descriptive filenames (e.g. auth-controller.ts instead of index.ts) where possible.',
        });
      }
    } else if (files.length >= 4) {
      findings.push({
        severity: 'medium',
        axis: 'naming',
        title: `Generic filename collision: ${stem}.* (${files.length} files)`,
        message: `${files.length} files named ${stem}.* across different directories: ${files.slice(0, 5).join(', ')}${files.length > 5 ? '...' : ''}. Agents waste turns disambiguating during grep/glob searches.`,
        suggestion: `Rename to domain-specific names (e.g. auth-${stem}.ts, billing-${stem}.ts).`,
      });
    }
  }

  return { findings };
}

function auditAgentErgonomics(dir, conventions) {
  const findings = [];
  const discovered = conventions || discoverProjectConventions(dir);
  const scriptList = formatDiscoveredScripts(discovered);

  const hasAgentsMd = exists(dir, 'AGENTS.md');
  const hasClaudeMd = exists(dir, 'CLAUDE.md');
  const agentFiles = listExistingAgentFiles(dir);
  const ruleInfo = collectRuleCoverage(dir, agentFiles);

  if (!hasAgentsMd && !hasClaudeMd) {
    if (ruleInfo.hasRules) {
      const alwaysNames = ruleInfo.alwaysApply.length
        ? ruleInfo.alwaysApply.join(', ')
        : 'none';
      const covered = coverageComplete(ruleInfo.coverage);
      findings.push({
        severity: covered ? 'info' : 'medium',
        axis: 'ergonomics',
        title: covered
          ? 'Cursor rules already cover agent commands'
          : 'Check existing Cursor rules before adding AGENTS.md',
        message: covered
          ? `.cursor/rules already exist (${ruleInfo.ruleFiles.join(', ')}). alwaysApply files: ${alwaysNames}. The existing Cursor rules already document test/build/lint commands.`
          : `.cursor/rules already exist (${ruleInfo.ruleFiles.join(', ')}). alwaysApply files: ${alwaysNames}. Check those rules for test/build/lint coverage before adding a root AGENTS.md.`,
        suggestion: covered
          ? 'Do not add a new AGENTS.md. The existing Cursor rules already document test/build/lint commands.'
          : `If the existing rules do not document test/build/lint commands, add a short AGENTS.md${scriptList ? ` with: ${scriptList}` : ''}. Keep the file short and do not duplicate the existing rules.`,
      });
    } else {
      findings.push({
        severity: 'high',
        axis: 'ergonomics',
        title: 'No AGENTS.md or CLAUDE.md',
        message: 'No root agent instruction file found. Without one, agents spend turns discovering how to test, build, and lint.',
        suggestion: `Create a short AGENTS.md documenting targeted test/build/lint commands and project conventions${scriptList ? `: ${scriptList}` : ''}. Keep the file short.`,
      });
    }
  } else {
    const file = hasAgentsMd ? 'AGENTS.md' : 'CLAUDE.md';
    const text = readText(path.join(dir, file)) || '';
    const coverage = instructionCoverage(text);

    if (!coverage.test) {
      findings.push({
        severity: 'medium',
        axis: 'ergonomics',
        title: `${file} missing test commands`,
        message: `${file} does not document how to run tests. Agents will guess and may run expensive discovery loops.`,
        suggestion: `Add targeted test commands to ${file}${scriptList ? ` (${scriptList})` : ' (e.g. "Run tests: npm test")'}. Keep the file short.`,
      });
    }
    if (!coverage.build && !coverage.lint) {
      findings.push({
        severity: 'info',
        axis: 'ergonomics',
        title: `${file} missing build/lint docs`,
        message: `${file} does not document build or lint commands.`,
        suggestion: `Add build/lint commands to ${file}${scriptList ? ` (${scriptList})` : ''} for faster agent onboarding. Keep the file short.`,
      });
    }
  }

  const pkgPath = path.join(dir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readText(pkgPath) || '{}');
      const scripts = pkg.scripts || {};
      if (scripts.test && /\bexit\s+1\b/.test(scripts.test)) {
        findings.push({
          severity: 'medium',
          axis: 'ergonomics',
          title: 'Placeholder test script in package.json',
          message: 'package.json test script contains "exit 1" (npm init default). Agents will fail when attempting to verify changes.',
          suggestion: 'Replace with an actual test command or remove if not applicable.',
        });
      }
    } catch { /* skip */ }
  }

  const hasHooks = exists(dir, '.cursor/hooks.json');
  if (!hasHooks) {
    findings.push({
      severity: 'info',
      axis: 'ergonomics',
      title: 'No tokenprof hooks installed',
      message: 'No .cursor/hooks.json found. Install tokenprof hooks with `tokenprof init` for passive session measurement.',
      suggestion: 'Run `tokenprof init` to enable session measurement.',
    });
  }

  return { findings };
}

function computeScore(findings) {
  let score = 100;
  for (const f of findings) {
    if (f.counts_toward_score === false) continue;
    if (f.severity === 'high') score -= 12;
    else if (f.severity === 'medium') score -= 5;
    else if (f.severity === 'info') score -= 1;
  }
  return Math.max(0, Math.min(100, score));
}

function computeFixedContextTax(instructionResult, mcpResult) {
  const alwaysApplyTokens = instructionResult.alwaysApply.total_tokens || 0;
  const mcpTokens = mcpResult.schemaTokenTax || 0;
  return {
    always_apply_tokens: alwaysApplyTokens,
    mcp_schema_tokens: mcpTokens,
    total_tokens: alwaysApplyTokens + mcpTokens,
  };
}

function loadSessionEvents(dir, sessionsPath) {
  const file = sessionsPath || path.join(dir, '.tokenprof', 'sessions.jsonl');
  const text = readText(file);
  if (!text) return [];
  const events = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { events.push(JSON.parse(trimmed)); } catch { /* skip */ }
  }
  return events;
}

/**
 * Run the full audit against a target directory.
 */
function runAudit(dir, options = {}) {
  const targetDir = path.resolve(dir || '.');
  const sessionsFile = options.sessions || null;
  const sessionEvents = loadSessionEvents(targetDir, sessionsFile);
  const hasSessionData = sessionEvents.length > 0;
  const conventions = discoverProjectConventions(targetDir);

  const ignoreResult = auditIgnoreNoise(targetDir);
  const instructionResult = auditInstructionTax(targetDir);
  const mcpResult = auditMcpConfig(targetDir, hasSessionData ? sessionEvents : null);
  const fileSizingResult = auditFileSizing(targetDir, hasSessionData ? sessionEvents : null);
  const namingResult = auditFileNaming(targetDir);
  const ergonomicsResult = auditAgentErgonomics(targetDir, conventions);

  const allFindings = [
    ...ignoreResult.findings,
    ...instructionResult.findings,
    ...mcpResult.findings,
    ...fileSizingResult.findings,
    ...namingResult.findings,
    ...ergonomicsResult.findings,
  ];

  const score = computeScore(allFindings);
  const contextTax = computeFixedContextTax(instructionResult, mcpResult);
  const suggestedContracts = [...ignoreResult.suggestedContracts];
  for (const contractPath of fileSizingResult.contracts || []) {
    if (!suggestedContracts.includes(contractPath)) {
      suggestedContracts.push(contractPath);
    }
  }

  return {
    directory: targetDir,
    score,
    fixed_context_tax: contextTax,
    has_session_data: hasSessionData,
    session_events_count: sessionEvents.length,
    findings: allFindings,
    suggested_cursorignore: ignoreResult.suggestedIgnores,
    suggested_contracts: suggestedContracts,
    suggested_claudeignore: ignoreResult.hasClaudeCode ? ignoreResult.suggestedIgnores : [],
    has_claude_code: ignoreResult.hasClaudeCode,
    project_conventions: conventions,
    details: {
      ignore: ignoreResult,
      instructions: instructionResult,
      mcp: mcpResult,
      file_sizing: fileSizingResult,
      naming: namingResult,
      ergonomics: ergonomicsResult,
    },
  };
}

function formatAuditTerminal(result, options = {}) {
  if (options.json) {
    return JSON.stringify(result, null, 2);
  }

  const lines = [];
  const h = (t) => `\n=== ${t} ===`;

  lines.push(`tokenprof audit — ${path.basename(result.directory)}`);
  lines.push(`LLM-readiness score: ${result.score}/100`);
  lines.push(`Fixed context tax: ~${result.fixed_context_tax.total_tokens} tokens/turn`);
  if (result.fixed_context_tax.always_apply_tokens) {
    lines.push(`  alwaysApply rules: ~${result.fixed_context_tax.always_apply_tokens} tokens`);
  }
  if (result.fixed_context_tax.mcp_schema_tokens) {
    lines.push(`  MCP schema: ~${result.fixed_context_tax.mcp_schema_tokens} tokens`);
  }
  const globRules = result.details?.instructions?.globRules;
  if (!result.fixed_context_tax.always_apply_tokens && globRules && globRules.files) {
    lines.push(`  glob-scoped rules: ~${globRules.total_tokens} tokens (informational, not fixed tax)`);
  }
  if (result.has_session_data) {
    lines.push(`Session data: ${result.session_events_count} events (cross-referencing enabled)`);
  }

  const high = result.findings.filter((f) => f.severity === 'high');
  const medium = result.findings.filter((f) => f.severity === 'medium');
  const info = result.findings.filter((f) => f.severity === 'info');

  if (high.length) {
    lines.push(h('High severity'));
    for (const f of high) {
      lines.push(`  [high] ${f.title}`);
      lines.push(`         ${f.message}`);
      if (f.suggestion) lines.push(`         Fix: ${f.suggestion}`);
    }
  }

  if (medium.length) {
    lines.push(h('Medium severity'));
    for (const f of medium) {
      lines.push(`  [medium] ${f.title}`);
      lines.push(`           ${f.message}`);
      if (f.suggestion) lines.push(`           Fix: ${f.suggestion}`);
    }
  }

  if (info.length) {
    lines.push(h('Info'));
    for (const f of info) {
      lines.push(`  [info] ${f.title}`);
      lines.push(`         ${f.message}`);
      if (f.suggestion) lines.push(`         Fix: ${f.suggestion}`);
    }
  }

  if (!result.findings.length) {
    lines.push('\nNo issues found. Repository is well-configured for LLM agents.');
  }

  if (result.suggested_cursorignore.length) {
    lines.push(h('Suggested .cursorignore'));
    lines.push('# Generated by tokenprof audit');
    for (const entry of result.suggested_cursorignore) {
      lines.push(entry);
    }
  }

  if (result.suggested_contracts && result.suggested_contracts.length) {
    lines.push(h('Contracts (confirm before ignoring)'));
    for (const entry of result.suggested_contracts) {
      lines.push(entry);
    }
  }

  if (result.has_claude_code && result.suggested_claudeignore && result.suggested_claudeignore.length) {
    lines.push(h('Suggested .claudeignore'));
    lines.push('# Keep in sync with .cursorignore');
    for (const entry of result.suggested_claudeignore) {
      lines.push(entry);
    }
  }

  return lines.join('\n');
}

function redactAuditResult(result, redactor) {
  const redactFindings = (findings) =>
    findings.map((f) => ({
      ...f,
      message: redactor.redactText(f.message),
      suggestion: f.suggestion ? redactor.redactText(f.suggestion) : undefined,
      title: redactor.redactText(f.title),
    }));

  const redactedSuggest = result.suggested_cursorignore.map((e) => redactor.redactText(e));
  const redactedContracts = (result.suggested_contracts || []).map((e) => redactor.redactText(e));
  const redactedClaude = (result.suggested_claudeignore || []).map((e) => redactor.redactText(e));

  return {
    ...result,
    directory: 'repo',
    findings: redactFindings(result.findings),
    suggested_cursorignore: redactedSuggest,
    suggested_contracts: redactedContracts,
    suggested_claudeignore: redactedClaude,
    project_conventions: result.project_conventions
      ? {
          ...result.project_conventions,
          existing_agent_files: (result.project_conventions.existing_agent_files || []).map((f, i) => ({
            path: `agent-file-${i + 1}`,
            chars: f.chars,
            excerpt: '[redacted]',
            always_apply: f.always_apply,
            globs: f.globs ? '[redacted]' : null,
          })),
        }
      : result.project_conventions,
    details: {
      ignore: {
        findings: redactFindings(result.details.ignore.findings),
        suggestedIgnores: redactedSuggest,
        suggestedContracts: redactedContracts,
        hasClaudeCode: result.details.ignore.hasClaudeCode,
      },
      instructions: {
        ...result.details.instructions,
        findings: redactFindings(result.details.instructions.findings),
        alwaysApply: result.details.instructions.alwaysApply
          ? {
              ...result.details.instructions.alwaysApply,
              paths: (result.details.instructions.alwaysApply.paths || []).map((_, i) => `always-apply-${i + 1}`),
            }
          : result.details.instructions.alwaysApply,
        globRules: result.details.instructions.globRules
          ? {
              ...result.details.instructions.globRules,
              paths: (result.details.instructions.globRules.paths || []).map((_, i) => `glob-rule-${i + 1}`),
            }
          : result.details.instructions.globRules,
        agentFiles: (result.details.instructions.agentFiles || []).map((f, i) => ({
          path: `agent-file-${i + 1}`,
          chars: f.chars,
          excerpt: '[redacted]',
          always_apply: f.always_apply,
          globs: f.globs ? '[redacted]' : null,
        })),
      },
      mcp: {
        ...result.details.mcp,
        findings: redactFindings(result.details.mcp.findings),
        configs: (result.details.mcp.configs || []).map((c) => ({
          file: c.file,
          servers: c.servers.map((_, i) => `mcp-server-${i + 1}`),
        })),
      },
      file_sizing: {
        findings: redactFindings(result.details.file_sizing.findings),
        oversized: (result.details.file_sizing.oversized || []).map((f) => ({
          ...f,
          path: redactor.redactPath(f.path),
        })),
      },
      naming: {
        findings: redactFindings(result.details.naming.findings),
      },
      ergonomics: {
        findings: redactFindings(result.details.ergonomics.findings),
      },
    },
  };
}

function agentsMdStillWarranted(result) {
  return (result.findings || []).some((f) => {
    const blob = `${f.title} ${f.suggestion || ''} ${f.message || ''}`;
    return /add a short AGENTS\.md|Create a short AGENTS\.md|Create AGENTS\.md/i.test(blob);
  });
}

function buildAuditPrompt(result) {
  const lines = [];

  lines.push('# tokenprof audit — repository readiness brief');
  lines.push('');
  lines.push('This brief lists repository facts measured by tokenprof audit: ignore gaps, instruction-file sizes, MCP config, oversized files, and naming collisions.');
  lines.push('It does not claim a token saving. After any change, re-run `tokenprof audit`. When session data exists, verify workflow cost with `tokenprof compare`.');
  lines.push('');
  lines.push('## Guardrails');
  lines.push('');
  lines.push('- Do not modify lockfiles, generated artifacts, or migration metadata.');
  lines.push('- Do not chase the readiness score. A higher number is not success by itself.');
  lines.push('- Confirm with a human before adding a contract or schema to `.cursorignore`, and before splitting a module.');
  lines.push('- Classify each large file before acting: ignore lockfiles, build output, `.snap`, maps, and Drizzle snapshots/_journal.json; confirm unknown files under migrations/meta before ignoring them; use Grep/jq or offset reads for contracts; split only named production source files; treat tests, mocks, and integration files separately.');
  lines.push('- Re-running `tokenprof audit` is a measurement, not the goal.');
  lines.push('');
  lines.push(`**Readiness score:** ${result.score}/100`);
  lines.push(`**Fixed context tax:** ~${result.fixed_context_tax.total_tokens} tokens/turn`);
  if (result.fixed_context_tax.always_apply_tokens) {
    lines.push(`  - alwaysApply rules: ~${result.fixed_context_tax.always_apply_tokens} tokens`);
  }
  if (result.fixed_context_tax.mcp_schema_tokens) {
    lines.push(`  - MCP schema overhead: ~${result.fixed_context_tax.mcp_schema_tokens} tokens`);
  }
  const alwaysApplyPaths = result.details?.instructions?.alwaysApply?.paths || [];
  if (alwaysApplyPaths.length) {
    lines.push(`  - alwaysApply files: ${alwaysApplyPaths.map((p) => `\`${p}\``).join(', ')}`);
  }
  const globRules = result.details?.instructions?.globRules;
  if (!result.fixed_context_tax.always_apply_tokens && globRules && globRules.files) {
    lines.push(`  - glob-scoped rules: ~${globRules.total_tokens} tokens across ${globRules.files} broad glob rule(s). Informational only; not included in fixed tax.`);
  }
  lines.push('');

  const high = result.findings.filter((f) => f.severity === 'high');
  const medium = result.findings.filter((f) => f.severity === 'medium');
  const info = result.findings.filter((f) => f.severity === 'info');

  if (high.length) {
    lines.push('## High-priority fixes');
    lines.push('');
    for (const f of high) {
      lines.push(`### ${f.title}`);
      lines.push(f.message);
      if (f.suggestion) lines.push(`**Action:** ${f.suggestion}`);
      lines.push('');
    }
  }

  if (medium.length) {
    lines.push('## Medium-priority fixes');
    lines.push('');
    for (const f of medium) {
      lines.push(`### ${f.title}`);
      lines.push(f.message);
      if (f.suggestion) lines.push(`**Action:** ${f.suggestion}`);
      lines.push('');
    }
  }

  if (info.length) {
    lines.push('## Informational');
    lines.push('');
    for (const f of info) {
      lines.push(`- **${f.title}:** ${f.message}${f.suggestion ? ' → ' + f.suggestion : ''}`);
    }
    lines.push('');
  }

  if (result.suggested_cursorignore.length) {
    lines.push('## Suggested .cursorignore');
    lines.push('');
    lines.push('Create or append to `.cursorignore`. These entries are noise and generated artifacts, not contracts:');
    lines.push('');
    lines.push('```');
    lines.push('# Generated by tokenprof audit');
    for (const entry of result.suggested_cursorignore) {
      lines.push(entry);
    }
    lines.push('```');
    lines.push('');
  }

  if (result.suggested_contracts && result.suggested_contracts.length) {
    lines.push('## Contracts and schemas');
    lines.push('');
    lines.push('Keep these readable with Grep, jq, or offset reads. Do not add them to `.cursorignore` unless a human confirms:');
    lines.push('');
    for (const entry of result.suggested_contracts) {
      lines.push(`- \`${entry}\``);
    }
    lines.push('');
  }

  if (result.has_claude_code && result.suggested_claudeignore && result.suggested_claudeignore.length) {
    lines.push('## Suggested .claudeignore');
    lines.push('');
    lines.push('This repository shows Claude Code use. Create or append to `.claudeignore` and keep it in sync with `.cursorignore`:');
    lines.push('');
    lines.push('```');
    lines.push('# Generated by tokenprof audit — keep in sync with .cursorignore');
    for (const entry of result.suggested_claudeignore) {
      lines.push(entry);
    }
    lines.push('```');
    lines.push('');
  }

  if (agentsMdStillWarranted(result) && result.project_conventions) {
    for (const line of formatProjectConventions(result.project_conventions)) {
      lines.push(line);
    }
    lines.push('');
    lines.push('If you add AGENTS.md, keep it short and use the discovered commands above. Do not invent commands from another stack.');
    lines.push('');
  }

  if (!result.findings.length) {
    lines.push('No issues found. This repository is well-configured for LLM coding agents.');
  }

  lines.push('---');
  lines.push('After applying safe fixes, re-run `tokenprof audit` to measure the repository facts again. When sessions exist, use `tokenprof compare` to check whether a later run actually cost less. Do not treat a higher score as the goal, and do not ignore contracts or split generated files to raise it.');

  return lines.join('\n');
}

module.exports = {
  runAudit,
  formatAuditTerminal,
  redactAuditResult,
  buildAuditPrompt,
  auditIgnoreNoise,
  auditInstructionTax,
  auditMcpConfig,
  auditFileSizing,
  auditFileNaming,
  auditAgentErgonomics,
  computeScore,
  computeFixedContextTax,
  loadSessionEvents,
  charsToTokens,
  walkSourceFiles,
  loadIgnorePatterns,
  isIgnored,
  classifyAuditPath,
  IGNORE_KINDS,
  TEST_KINDS,
  NOISY_DIRS,
  LOCKFILES,
  OVERSIZED_WARNING,
  OVERSIZED_HIGH,
  MCP_TOKENS_PER_SERVER,
};
