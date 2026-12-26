'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseRuleScope, listExistingAgentFiles, summarizeAlwaysOnRules } = require('./project-conventions');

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

function exists(dir, name) {
  try { return fs.existsSync(path.join(dir, name)); } catch { return false; }
}

function readText(filePath) {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return null; }
}

function statSafe(filePath) {
  try { return fs.statSync(filePath); } catch { return null; }
}

function isIgnored(relPath, ignorePatterns) {
  const parts = relPath.split('/');
  for (const pattern of ignorePatterns) {
    if (!pattern || pattern.startsWith('#')) continue;
    const trimmed = pattern.replace(/\/$/, '');
    for (const part of parts) {
      if (part === trimmed) return true;
    }
    if (relPath === trimmed) return true;
  }
  return false;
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
        if (isIgnored(relPath, combinedIgnore)) continue;
        queue.push(fullPath);
      } else if (entry.isFile()) {
        if (isIgnored(relPath, combinedIgnore)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (isBinaryExt(ext)) continue;
        files.push({ path: relPath, fullPath, ext });
      }
    }
  }
  return files;
}

function auditIgnoreNoise(dir) {
  const findings = [];
  const hasCursorignore = exists(dir, '.cursorignore');
  const hasClaudeignore = exists(dir, '.claudeignore');
  const gitignorePatterns = loadIgnorePatterns(dir, '.gitignore');
  const cursorignorePatterns = hasCursorignore ? loadIgnorePatterns(dir, '.cursorignore') : [];
  const allIgnore = [...gitignorePatterns, ...cursorignorePatterns];
  const suggestedIgnores = [];

  const presentNoisyDirs = NOISY_DIRS.filter((d) => exists(dir, d));
  const unignoredNoisyDirs = presentNoisyDirs.filter((d) => !isIgnored(d, allIgnore));

  const presentLockfiles = LOCKFILES.filter((f) => exists(dir, f));
  const unignoredLockfiles = presentLockfiles.filter((f) => !isIgnored(f, allIgnore));

  const unignoredMinified = [];
  const unignoredMaps = [];
  const unignoredSnaps = [];
  const unignoredLargeData = [];

  const sourceFiles = walkSourceFiles(dir, [], dir);
  for (const file of sourceFiles) {
    const name = path.basename(file.path);
    if (MINIFIED_PATTERNS.some((p) => name.endsWith(p)) && !isIgnored(file.path, allIgnore)) {
      unignoredMinified.push(file.path);
    }
    if (name.endsWith(MAP_EXT) && !isIgnored(file.path, allIgnore)) {
      unignoredMaps.push(file.path);
    }
    if (name.endsWith(SNAP_EXT) && !isIgnored(file.path, allIgnore)) {
      unignoredSnaps.push(file.path);
    }
    if (LARGE_DATA_EXTS.has(file.ext)) {
      const stat = statSafe(file.fullPath);
      if (stat && stat.size > LARGE_DATA_THRESHOLD && !isIgnored(file.path, allIgnore)) {
        unignoredLargeData.push({ path: file.path, size: stat.size });
      }
    }
  }

  const noisyArtifacts = unignoredNoisyDirs.length + unignoredLockfiles.length +
    unignoredMinified.length + unignoredMaps.length;

  if (!hasCursorignore && noisyArtifacts > 0) {
    findings.push({
      severity: 'high',
      axis: 'ignore',
      title: 'Missing .cursorignore',
      message: `No .cursorignore found but ${noisyArtifacts} noisy artifact(s) exist. Create one to prevent agents from reading build outputs, lockfiles, and minified bundles.`,
      suggestion: 'Create a .cursorignore file with the suggested entries below.',
    });
  }

  if (unignoredNoisyDirs.length) {
    for (const d of unignoredNoisyDirs) suggestedIgnores.push(d + '/');
    findings.push({
      severity: 'high',
      axis: 'ignore',
      title: 'Unignored build/cache directories',
      message: `${unignoredNoisyDirs.length} build/cache director${unignoredNoisyDirs.length === 1 ? 'y' : 'ies'} present and not ignored: ${unignoredNoisyDirs.join(', ')}. These flood agent grep/read with generated code.`,
      suggestion: `Add to .cursorignore: ${unignoredNoisyDirs.map((d) => d + '/').join(', ')}`,
    });
  }

  if (unignoredLockfiles.length) {
    for (const f of unignoredLockfiles) suggestedIgnores.push(f);
    findings.push({
      severity: 'medium',
      axis: 'ignore',
      title: 'Unignored lockfiles',
      message: `${unignoredLockfiles.length} lockfile(s) not ignored: ${unignoredLockfiles.join(', ')}. Each can be 10k+ lines and pollutes grep results.`,
      suggestion: `Add to .cursorignore: ${unignoredLockfiles.join(', ')}`,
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
      message: `${unignoredMinified.length} minified/bundle file(s) found and not ignored.`,
      suggestion: 'Add *.min.js, *.min.css, *.bundle.js to .cursorignore.',
    });
  }

  if (unignoredMaps.length) {
    if (!suggestedIgnores.includes('*.map')) suggestedIgnores.push('*.map');
    findings.push({
      severity: 'info',
      axis: 'ignore',
      title: 'Unignored source maps',
      message: `${unignoredMaps.length} source map file(s) (.map) not ignored.`,
      suggestion: 'Add *.map to .cursorignore.',
    });
  }

  if (unignoredSnaps.length) {
    if (!suggestedIgnores.includes('*.snap')) suggestedIgnores.push('*.snap');
    findings.push({
      severity: 'info',
      axis: 'ignore',
      title: 'Unignored snapshot files',
      message: `${unignoredSnaps.length} snapshot file(s) (.snap) not ignored.`,
      suggestion: 'Add *.snap to .cursorignore.',
    });
  }

  if (unignoredLargeData.length) {
    findings.push({
      severity: 'medium',
      axis: 'ignore',
      title: 'Large data/fixture files not ignored',
      message: `${unignoredLargeData.length} data file(s) over 50 KB not ignored: ${unignoredLargeData.slice(0, 5).map((f) => f.path).join(', ')}${unignoredLargeData.length > 5 ? '...' : ''}.`,
      suggestion: 'Add large data files or their directories to .cursorignore.',
    });
  }

  if (!hasClaudeignore && !hasCursorignore && noisyArtifacts > 0) {
    findings.push({
      severity: 'info',
      axis: 'ignore',
      title: 'No .claudeignore either',
      message: 'Claude Code also supports .claudeignore for the same purpose.',
    });
  }

  return { findings, suggestedIgnores };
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

  if (alwaysApplyFiles.length > 0 && (alwaysApplyLines > 500 || alwaysApplyTokens > 2000)) {
    findings.push({
      severity: 'high',
      axis: 'instructions',
      title: 'High alwaysApply rule tax',
      message: `${alwaysApplyFiles.length} alwaysApply rule(s) totalling ~${alwaysApplyTokens} tokens (~${alwaysApplyTotalChars} chars). This is injected on every turn of every session. Consider converting some to glob-scoped rules.`,
      suggestion: 'Review alwaysApply rules and convert file-specific guidance to glob-scoped .mdc rules.',
    });
  } else if (alwaysApplyFiles.length > 3) {
    findings.push({
      severity: 'medium',
      axis: 'instructions',
      title: 'Many alwaysApply rules',
      message: `${alwaysApplyFiles.length} rules have alwaysApply: true. Each adds to the fixed context tax on every turn.`,
      suggestion: 'Consider converting file-specific alwaysApply rules to glob-scoped rules.',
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
      total_chars: alwaysApplyTotalChars,
      total_tokens: alwaysApplyTokens,
    },
    totalRuleFiles: mdcFiles.length,
    agentFiles,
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
      });
    }
  }

  oversized.sort((a, b) => b.lines - a.lines);

  if (oversized.length) {
    const high = oversized.filter((f) => f.severity === 'high');
    const warn = oversized.filter((f) => f.severity === 'warning');

    if (high.length) {
      findings.push({
        severity: 'high',
        axis: 'file-sizing',
        title: 'Token bomb files (>800 lines)',
        message: `${high.length} source file(s) exceed 800 lines. Each full read consumes ${high[0] ? '~' + high[0].tokens + '+' : 'many'} tokens. Top: ${high.slice(0, 5).map((f) => `${f.path} (${f.lines} lines)`).join(', ')}.`,
        suggestion: 'Split large files into focused modules. Use offset/limit reads for files that must stay large.',
      });
    }
    if (warn.length) {
      findings.push({
        severity: 'medium',
        axis: 'file-sizing',
        title: 'Oversized source files (>400 lines)',
        message: `${warn.length} source file(s) between 400–800 lines. Consider splitting for better agent ergonomics.`,
        suggestion: 'Split logic into smaller, focused modules when feasible.',
      });
    }
  }

  if (sessionEvents && sessionEvents.length && oversized.length) {
    const readCounts = new Map();
    for (const event of sessionEvents) {
      if ((event.tool === 'Read' || event.type === 'tool') && event.path) {
        const rel = event.path.replace(/\\/g, '/');
        const normed = rel.startsWith('/') ? path.relative(dir, rel).replace(/\\/g, '/') : rel;
        readCounts.set(normed, (readCounts.get(normed) || 0) + 1);
      }
    }

    const hotspots = oversized
      .map((f) => ({ ...f, readCount: readCounts.get(f.path) || 0 }))
      .filter((f) => f.readCount >= 2)
      .sort((a, b) => b.readCount * b.tokens - a.readCount * a.tokens);

    if (hotspots.length) {
      findings.push({
        severity: 'high',
        axis: 'file-sizing',
        title: 'Oversized file hotspots (session cross-reference)',
        message: `${hotspots.length} oversized file(s) are also frequently read in sessions. Top: ${hotspots.slice(0, 3).map((f) => `${f.path} (${f.lines} lines, read ${f.readCount}x)`).join(', ')}.`,
        suggestion: 'These are high-impact targets for splitting or using offset/limit reads.',
        hotspots: hotspots.slice(0, 10),
      });
    }
  }

  return { findings, oversized: oversized.slice(0, 20) };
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

function auditAgentErgonomics(dir) {
  const findings = [];

  const hasAgentsMd = exists(dir, 'AGENTS.md');
  const hasClaudeMd = exists(dir, 'CLAUDE.md');

  if (!hasAgentsMd && !hasClaudeMd) {
    findings.push({
      severity: 'high',
      axis: 'ergonomics',
      title: 'No AGENTS.md or CLAUDE.md',
      message: 'No root agent instruction file found. Without one, agents spend turns discovering how to test, build, and lint.',
      suggestion: 'Create AGENTS.md documenting targeted test/build/lint commands and project conventions.',
    });
  } else {
    const file = hasAgentsMd ? 'AGENTS.md' : 'CLAUDE.md';
    const text = readText(path.join(dir, file)) || '';
    const lower = text.toLowerCase();
    const hasTestDocs = /\b(test|npm test|pytest|jest|vitest|cargo test|go test)\b/.test(lower);
    const hasBuildDocs = /\b(build|npm run build|make build|cargo build)\b/.test(lower);
    const hasLintDocs = /\b(lint|eslint|ruff|prettier|biome)\b/.test(lower);

    if (!hasTestDocs) {
      findings.push({
        severity: 'medium',
        axis: 'ergonomics',
        title: `${file} missing test commands`,
        message: `${file} does not document how to run tests. Agents will guess and may run expensive discovery loops.`,
        suggestion: `Add targeted test commands to ${file} (e.g. "Run tests: npm test").`,
      });
    }
    if (!hasBuildDocs && !hasLintDocs) {
      findings.push({
        severity: 'info',
        axis: 'ergonomics',
        title: `${file} missing build/lint docs`,
        message: `${file} does not document build or lint commands.`,
        suggestion: `Add build/lint commands to ${file} for faster agent onboarding.`,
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

  const ignoreResult = auditIgnoreNoise(targetDir);
  const instructionResult = auditInstructionTax(targetDir);
  const mcpResult = auditMcpConfig(targetDir, hasSessionData ? sessionEvents : null);
  const fileSizingResult = auditFileSizing(targetDir, hasSessionData ? sessionEvents : null);
  const namingResult = auditFileNaming(targetDir);
  const ergonomicsResult = auditAgentErgonomics(targetDir);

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

  return {
    directory: targetDir,
    score,
    fixed_context_tax: contextTax,
    has_session_data: hasSessionData,
    session_events_count: sessionEvents.length,
    findings: allFindings,
    suggested_cursorignore: ignoreResult.suggestedIgnores,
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

  return {
    ...result,
    directory: 'repo',
    findings: redactFindings(result.findings),
    suggested_cursorignore: redactedSuggest,
    details: {
      ignore: {
        findings: redactFindings(result.details.ignore.findings),
        suggestedIgnores: redactedSuggest,
      },
      instructions: {
        ...result.details.instructions,
        findings: redactFindings(result.details.instructions.findings),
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

function buildAuditPrompt(result) {
  const lines = [];

  lines.push('# tokenprof audit — repository readiness brief');
  lines.push('');
  lines.push('Use this brief to fix the LLM/AI-agent readiness issues found in this repository.');
  lines.push('Apply the fixes in priority order (high → medium → info). Each fix is concrete and self-contained.');
  lines.push('');
  lines.push(`**Readiness score:** ${result.score}/100`);
  lines.push(`**Fixed context tax:** ~${result.fixed_context_tax.total_tokens} tokens/turn`);
  if (result.fixed_context_tax.always_apply_tokens) {
    lines.push(`  - alwaysApply rules: ~${result.fixed_context_tax.always_apply_tokens} tokens`);
  }
  if (result.fixed_context_tax.mcp_schema_tokens) {
    lines.push(`  - MCP schema overhead: ~${result.fixed_context_tax.mcp_schema_tokens} tokens`);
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
    lines.push('Create or append to `.cursorignore`:');
    lines.push('');
    lines.push('```');
    lines.push('# Generated by tokenprof audit');
    for (const entry of result.suggested_cursorignore) {
      lines.push(entry);
    }
    lines.push('```');
    lines.push('');
  }

  if (!result.findings.length) {
    lines.push('No issues found. This repository is well-configured for LLM coding agents.');
  }

  lines.push('---');
  lines.push('After applying fixes, re-run `tokenprof audit` to verify the score improved.');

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
  NOISY_DIRS,
  LOCKFILES,
  OVERSIZED_WARNING,
  OVERSIZED_HIGH,
  MCP_TOKENS_PER_SERVER,
};
