'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collapsePairedShellEvents } = require('./shell-events');
const { charsToTokens } = require('./waste-impact');

const OBSERVED_COMMAND_CHARS = 180;

const SCRIPT_KINDS = [
  { kind: 'test', re: /\b(test|jest|vitest|mocha|node --test|pytest)\b/i },
  { kind: 'lint', re: /\b(lint|eslint|prettier|ruff|biome)\b/i },
  { kind: 'typecheck', re: /\b(typecheck|type-check|tsc|vue-tsc|pyright|mypy)\b/i },
  { kind: 'build', re: /\b(build|webpack|vite build|next build)\b/i },
];

function exists(root, name) {
  try {
    return fs.existsSync(path.join(root, name));
  } catch {
    return false;
  }
}

function readText(root, name) {
  try {
    return fs.readFileSync(path.join(root, name), 'utf8');
  } catch {
    return null;
  }
}

function detectPackageManager(root, pkg) {
  if (pkg && typeof pkg.packageManager === 'string') {
    const name = pkg.packageManager.split('@')[0].trim();
    if (name) return name;
  }
  if (exists(root, 'pnpm-lock.yaml') || exists(root, 'pnpm-workspace.yaml')) return 'pnpm';
  if (exists(root, 'yarn.lock')) return 'yarn';
  if (exists(root, 'bun.lockb') || exists(root, 'bun.lock')) return 'bun';
  if (exists(root, 'package-lock.json') || exists(root, 'package.json')) return 'npm';
  return null;
}

function invokeScript(packageManager, name) {
  const pm = packageManager || 'npm';
  if (name === 'test' || name === 'start') return `${pm} ${name}`;
  return `${pm} run ${name}`;
}

function classifyScript(name, command) {
  const blob = `${name} ${command}`;
  if (name === 'test' || name.startsWith('test:')) return 'test';
  if (name === 'lint' || name.startsWith('lint:')) return 'lint';
  if (name === 'typecheck' || name === 'check:types' || name === 'types') return 'typecheck';
  for (const entry of SCRIPT_KINDS) {
    if (entry.re.test(blob)) return entry.kind;
  }
  return null;
}

function isAuxiliaryScript(name) {
  return /(^|:)(fix|watch|debug|coverage)$/.test(String(name || '')) || /^test:.+/.test(String(name || ''));
}

function commandPreference(cmd) {
  const name = String(cmd.name || '');
  if (cmd.kind === 'test') return name === 'test' ? 0 : 1;
  if (cmd.kind === 'lint') {
    if (name === 'lint') return 0;
    if (name === 'lint:eslint') return 1;
    return 2;
  }
  if (cmd.kind === 'typecheck') {
    if (name === 'typecheck' || name === 'check:types') return 0;
    return 1;
  }
  return 3;
}

function canonicalCommands(commands) {
  const picked = [];
  for (const kind of ['test', 'lint', 'typecheck']) {
    const ofKind = (commands || [])
      .filter((cmd) => cmd.kind === kind && !isAuxiliaryScript(cmd.name))
      .sort((a, b) => commandPreference(a) - commandPreference(b) || a.name.localeCompare(b.name));
    if (ofKind[0]) picked.push(ofKind[0]);
    if (kind === 'lint') {
      for (const extra of ofKind.slice(1)) picked.push(extra);
    }
  }
  return picked;
}

function detectRunner(command) {
  const cmd = String(command || '').toLowerCase();
  if (/\bvitest\b/.test(cmd)) return 'vitest';
  if (/\bjest\b/.test(cmd)) return 'jest';
  if (/\bnode --test\b/.test(cmd)) return 'node-test';
  if (/\bmocha\b/.test(cmd)) return 'mocha';
  if (/\bpytest\b/.test(cmd)) return 'pytest';
  if (/\bgo test\b/.test(cmd)) return 'go-test';
  if (/\bcargo test\b/.test(cmd)) return 'cargo-test';
  if (/\beslint\b/.test(cmd)) return 'eslint';
  if (/\bruff\b/.test(cmd)) return 'ruff';
  if (/\btsc\b/.test(cmd)) return 'tsc';
  return null;
}

function readPackageJson(root) {
  const raw = readText(root, 'package.json');
  if (!raw) return null;
  try {
    const pkg = JSON.parse(raw);
    return pkg && typeof pkg === 'object' ? pkg : null;
  } catch {
    return null;
  }
}

function collectNodeCommands(root, pkg, packageManager) {
  const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const commands = [];
  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command !== 'string' || !command.trim()) continue;
    const kind = classifyScript(name, command);
    if (!kind) continue;
    commands.push({
      kind,
      name,
      invoke: invokeScript(packageManager, name),
      runs: command.trim(),
      runner: detectRunner(command),
    });
  }
  return commands;
}

function collectPythonCommands(root) {
  const commands = [];
  const pyproject = readText(root, 'pyproject.toml') || '';
  const requirements = `${readText(root, 'requirements.txt') || ''}\n${readText(root, 'requirements-dev.txt') || ''}`;
  const blob = `${pyproject}\n${requirements}`;
  const hasPytest =
    exists(root, 'pytest.ini') ||
    exists(root, 'conftest.py') ||
    /\bpytest\b/i.test(blob);
  const hasRuff = exists(root, 'ruff.toml') || /\bruff\b/i.test(blob);
  if (hasPytest) {
    commands.push({
      kind: 'test',
      name: 'pytest',
      invoke: 'pytest',
      runs: 'pytest',
      runner: 'pytest',
    });
  }
  if (hasRuff) {
    commands.push({
      kind: 'lint',
      name: 'ruff',
      invoke: 'ruff check',
      runs: 'ruff check',
      runner: 'ruff',
    });
  }
  return commands;
}

function collectOtherCommands(root) {
  const commands = [];
  if (exists(root, 'go.mod')) {
    commands.push({
      kind: 'test',
      name: 'go test',
      invoke: 'go test ./...',
      runs: 'go test ./...',
      runner: 'go-test',
    });
  }
  if (exists(root, 'Cargo.toml')) {
    commands.push({
      kind: 'test',
      name: 'cargo test',
      invoke: 'cargo test',
      runs: 'cargo test',
      runner: 'cargo-test',
    });
  }
  const makefile = readText(root, 'Makefile') || readText(root, 'makefile');
  if (makefile && /^test\s*:/m.test(makefile) && !commands.some((c) => c.kind === 'test')) {
    commands.push({
      kind: 'test',
      name: 'make test',
      invoke: 'make test',
      runs: 'make test',
      runner: detectRunner(makefile),
    });
  }
  return commands;
}

function parseRuleScope(text) {
  const match = String(text || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { always_apply: null, globs: null };
  const frontmatter = match[1];
  let alwaysApply = null;
  const always = frontmatter.match(/^alwaysApply:\s*(true|false)\s*$/m);
  if (always) alwaysApply = always[1] === 'true';

  let globs = null;
  const inline = frontmatter.match(/^globs:\s*(.+)$/m);
  if (inline && inline[1].trim() && inline[1].trim() !== '|' && inline[1].trim() !== '>') {
    globs = inline[1].trim().replace(/^['"]|['"]$/g, '');
  } else if (/^globs:\s*$/m.test(frontmatter)) {
    const items = [];
    let inGlobs = false;
    for (const line of frontmatter.split(/\r?\n/)) {
      if (/^globs:\s*$/.test(line)) {
        inGlobs = true;
        continue;
      }
      if (!inGlobs) continue;
      const item = line.match(/^\s*-\s*(.+)$/);
      if (item) items.push(item[1].trim().replace(/^['"]|['"]$/g, ''));
      else if (/^\S/.test(line)) break;
    }
    if (items.length) globs = items.join(', ');
  }
  return { always_apply: alwaysApply, globs };
}

function excerptAgentFile(text) {
  const body = String(text || '')
    .replace(/^---[\s\S]*?---\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!body) return '';
  return body.length <= 120 ? body : `${body.slice(0, 119)}…`;
}

function listExistingAgentFiles(root) {
  const found = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md', '.cursorrules']) {
    if (!exists(root, name)) continue;
    const text = readText(root, name) || '';
    found.push({
      path: name,
      chars: text.length,
      excerpt: excerptAgentFile(text),
    });
  }
  const rulesDir = path.join(root, '.cursor', 'rules');
  try {
    if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
      for (const name of fs.readdirSync(rulesDir).sort()) {
        if (name.endsWith('.mdc') || name.endsWith('.md')) {
          const rel = `.cursor/rules/${name}`;
          const text = readText(root, rel) || '';
          const scope = parseRuleScope(text);
          found.push({
            path: rel,
            chars: text.length,
            excerpt: '',
            always_apply: scope.always_apply,
            globs: scope.globs,
          });
        }
      }
    }
  } catch {
    // Ignore unreadable rule directories.
  }
  return found;
}

function summarizeAlwaysOnRules(files) {
  const rules = (files || []).filter((file) => {
    const filePath = typeof file === 'string' ? file : file?.path;
    return typeof filePath === 'string' && filePath.startsWith('.cursor/rules/');
  });
  const chars = rules.reduce((sum, file) => sum + (typeof file === 'string' ? 0 : Number(file.chars) || 0), 0);
  return {
    files: rules.length,
    chars,
    tokens: charsToTokens(chars),
    always_apply_files: rules.filter((file) => file && file.always_apply === true).length,
  };
}

function truncateObservedCommand(command, limit = OBSERVED_COMMAND_CHARS) {
  const oneLine = String(command || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, limit - 1)}…`;
}

function classifyObservedCommand(command) {
  const cmd = String(command || '').trim();
  const lower = cmd.toLowerCase();
  if (/^git\b/.test(lower)) return 'git';
  if (/^gh\b/.test(lower)) return 'github';
  if (
    /\b((npm|pnpm|yarn|bun)\s+(test|run\s+test)|jest|vitest|pytest|go test|cargo test|node --test|make test)\b/.test(
      lower
    )
  ) {
    return 'test';
  }
  if (/\b(eslint|lint|ruff|prettier|biome)\b/.test(lower)) return 'lint';
  if (/\b(tsc|typecheck|type-check|pyright|mypy)\b/.test(lower)) return 'typecheck';
  return 'other';
}

function shellOutputChars(event) {
  const stdout = Number(event.stdout_chars ?? event.output_chars ?? 0) || 0;
  const stderr = Number(event.stderr_chars ?? 0) || 0;
  if (stdout || stderr) return stdout + stderr;
  if (typeof event.stdout === 'string' || typeof event.stderr === 'string') {
    return String(event.stdout || '').length + String(event.stderr || '').length;
  }
  return 0;
}

/**
 * Collect durable commands actually run in the analyzed sessions.
 * Git / GitHub CLI / test / lint commands are kept even when their output is small.
 */
function collectObservedCommands(sessions) {
  const byCommand = new Map();
  for (const session of sessions || []) {
    for (const event of collapsePairedShellEvents(session.events || [])) {
      const command = event.command || event.cmd || null;
      if (!command) continue;
      const key = String(command).trim();
      if (!key) continue;
      const cur = byCommand.get(key) || {
        command: key,
        kind: classifyObservedCommand(key),
        runs: 0,
        max_output_chars: 0,
      };
      cur.runs += 1;
      cur.max_output_chars = Math.max(cur.max_output_chars, shellOutputChars(event));
      byCommand.set(key, cur);
    }
  }

  const rank = { test: 0, lint: 1, typecheck: 2, git: 3, github: 4, other: 5 };
  const caps = { test: 2, lint: 1, typecheck: 1, git: 2, github: 1, other: 1 };
  const kept = [];
  const used = { test: 0, lint: 0, typecheck: 0, git: 0, github: 0, other: 0 };
  const ranked = [...byCommand.values()]
    .filter((item) => item.kind !== 'other' || item.runs >= 2 || item.max_output_chars >= 5000)
    .sort((a, b) => {
      const kindDelta = (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9);
      if (kindDelta !== 0) return kindDelta;
      if (b.max_output_chars !== a.max_output_chars) return b.max_output_chars - a.max_output_chars;
      return b.runs - a.runs;
    });
  for (const item of ranked) {
    const kind = caps[item.kind] != null ? item.kind : 'other';
    if (used[kind] >= caps[kind]) continue;
    kept.push(item);
    used[kind] += 1;
  }
  return kept;
}

function quietHints(commands) {
  const runners = new Set(commands.map((c) => c.runner).filter(Boolean));
  const hints = [];
  if (runners.has('jest')) {
    hints.push('Jest: iterate with `--testPathPattern=<file>` and `--silent`; run the full suite once at the end.');
  }
  if (runners.has('vitest')) {
    hints.push('Vitest: iterate on the touched file and keep the reporter compact; run the full suite once at the end.');
  }
  if (runners.has('pytest')) {
    hints.push('pytest: iterate with `-q --tb=short` and a single test path; run the full suite once at the end.');
  }
  if (runners.has('node-test')) {
    hints.push('node --test: iterate with `--test-name-pattern` or a single file; keep the summary, not the full log.');
  }
  if (runners.has('go-test')) {
    hints.push('go test: scope to the touched package instead of `./...` while iterating.');
  }
  if (runners.has('cargo-test')) {
    hints.push('cargo test: use `--quiet` and a single test name while iterating.');
  }
  if (runners.has('eslint') || runners.has('ruff')) {
    hints.push('Lint: run the repo lint command for a verdict; after `--fix`, keep only remaining errors.');
  }
  return hints;
}

function observedHints(observed) {
  const kinds = new Set((observed || []).map((item) => item.kind));
  const hints = [];
  if (kinds.has('git')) {
    hints.push('Git: start with `git status --porcelain` and `git diff --stat`, then scope with `git diff -- <paths>`.');
  }
  if (kinds.has('github')) {
    hints.push('GitHub: use `gh pr view --json <fields>` and filter review comments with `--jq` plus `head`.');
  }
  return hints;
}

/**
 * Discover durable, local project conventions for an optimize brief.
 * Reads well-known manifests and existing agent files; never walks the source tree.
 * Session events contribute observed commands (test, lint, git, GitHub CLI).
 */
function discoverProjectConventions(workspaceRoot, options = {}) {
  const root = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  const pkg = readPackageJson(root);
  const packageManager = detectPackageManager(root, pkg);
  const commands = [
    ...collectNodeCommands(root, pkg, packageManager),
    ...collectPythonCommands(root),
    ...collectOtherCommands(root),
  ];

  const observed = collectObservedCommands(options.sessions || []);
  const benchTasks = Array.isArray(options.benchTasks) ? options.benchTasks : [];
  const existingAgentFiles = listExistingAgentFiles(root);

  return {
    package_manager: packageManager,
    commands: canonicalCommands(commands),
    observed_commands: observed,
    quiet_hints: [...quietHints(commands), ...observedHints(observed)],
    existing_agent_files: existingAgentFiles,
    always_on_rules: summarizeAlwaysOnRules(existingAgentFiles),
    bench_tasks: benchTasks,
  };
}

function formatProjectConventions(conventions) {
  const lines = [];
  lines.push('## Project conventions');
  lines.push(
    'These commands and files were discovered in this repository. Use them in the rule. Do not invent commands from another stack.'
  );

  if (!conventions) {
    lines.push('_No workspace conventions were loaded._');
    return lines;
  }

  if (conventions.package_manager) {
    lines.push(`- Package manager: \`${conventions.package_manager}\``);
  }

  if (!conventions.commands || !conventions.commands.length) {
    lines.push('- No test/lint/typecheck commands discovered from local manifests.');
  } else {
    for (const cmd of conventions.commands) {
      const runs = cmd.runs && cmd.runs !== cmd.invoke ? ` → runs \`${cmd.runs}\`` : '';
      lines.push(`- ${cmd.kind}: \`${cmd.invoke}\`${runs}`);
    }
  }

  for (const hint of conventions.quiet_hints || []) {
    lines.push(`- Quiet/scoped hint: ${hint}`);
  }

  if (conventions.observed_commands && conventions.observed_commands.length) {
    lines.push('- Observed session commands:');
    for (const item of conventions.observed_commands) {
      lines.push(
        `  - ${item.kind}: \`${truncateObservedCommand(item.command)}\` — ${item.runs} run(s), max output ${item.max_output_chars} chars`
      );
    }
  }

  if (conventions.existing_agent_files && conventions.existing_agent_files.length) {
    lines.push('- Existing agent files. Do not duplicate guidance already covered there:');
    for (const file of conventions.existing_agent_files) {
      const filePath = typeof file === 'string' ? file : file.path;
      const chars = typeof file === 'string' ? 0 : Number(file.chars) || 0;
      const excerpt = typeof file === 'string' ? '' : file.excerpt;
      const size = chars ? `${chars} chars` : '';
      const always =
        file && typeof file === 'object' && file.always_apply != null
          ? `alwaysApply: ${file.always_apply}`
          : '';
      const globs = file && typeof file === 'object' && file.globs ? `globs: ${file.globs}` : '';
      const meta = [size, always, globs].filter(Boolean).join(', ');
      lines.push(`  - \`${filePath}\`${meta ? ` (${meta})` : ''}${excerpt ? `: ${excerpt}` : ''}`);
    }
    const alwaysOn = conventions.always_on_rules || summarizeAlwaysOnRules(conventions.existing_agent_files);
    if (alwaysOn.files) {
      lines.push(
        `- Existing Cursor rules total: **${alwaysOn.files}** files, **${alwaysOn.chars}** chars (~${alwaysOn.tokens} tokens/turn if loaded in full).`
      );
    }
  } else {
    lines.push('- Existing agent files: none discovered.');
  }

  if (conventions.bench_tasks && conventions.bench_tasks.length) {
    lines.push(
      `- Bench tasks: ${conventions.bench_tasks.map((id) => `\`${id}\``).join(', ')}. Record before/after with \`tokenprof bench record <session> --task <id>\`.`
    );
  }

  return lines;
}

function redactProjectConventions(conventions, redactor) {
  if (!conventions) return conventions;
  const commands = (conventions.commands || []).map((cmd) => {
    if (cmd.invoke) redactor.redactShell(cmd.invoke);
    if (cmd.runs) redactor.redactShell(cmd.runs);
    return {
      ...cmd,
      invoke: cmd.invoke ? redactor.redactShell(cmd.invoke) : cmd.invoke,
      runs: cmd.runs ? redactor.redactShell(cmd.runs) : cmd.runs,
      name: cmd.kind || 'command',
    };
  });
  const observed = (conventions.observed_commands || []).map((item) => ({
    ...item,
    command: item.command ? redactor.redactShell(item.command) : item.command,
  }));
  return {
    package_manager: conventions.package_manager || null,
    commands,
    observed_commands: observed,
    quiet_hints: conventions.quiet_hints || [],
    existing_agent_files: (conventions.existing_agent_files || []).map((file, i) => ({
      path: `agent-file-${i + 1}`,
      chars: typeof file === 'string' ? 0 : Number(file.chars) || 0,
      excerpt: '[redacted]',
      always_apply: typeof file === 'object' ? file.always_apply : null,
      globs: typeof file === 'object' && file.globs ? '[redacted]' : null,
    })),
    always_on_rules: conventions.always_on_rules || summarizeAlwaysOnRules(conventions.existing_agent_files),
    bench_tasks: (conventions.bench_tasks || []).map((_, i) => `task-${i + 1}`),
  };
}

module.exports = {
  discoverProjectConventions,
  formatProjectConventions,
  redactProjectConventions,
  collectObservedCommands,
  excerptAgentFile,
  canonicalCommands,
  parseRuleScope,
  summarizeAlwaysOnRules,
  truncateObservedCommand,
  listExistingAgentFiles,
};
