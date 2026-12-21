'use strict';

const fs = require('node:fs');
const path = require('node:path');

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
  for (const entry of SCRIPT_KINDS) {
    if (entry.re.test(blob)) return entry.kind;
  }
  return null;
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

function listExistingAgentFiles(root) {
  const found = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md', '.cursorrules']) {
    if (exists(root, name)) found.push(name);
  }
  const rulesDir = path.join(root, '.cursor', 'rules');
  try {
    if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
      for (const name of fs.readdirSync(rulesDir).sort()) {
        if (name.endsWith('.mdc') || name.endsWith('.md')) {
          found.push(`.cursor/rules/${name}`);
        }
      }
    }
  } catch {
    // Ignore unreadable rule directories.
  }
  return found.slice(0, 8);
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

/**
 * Discover durable, local project conventions for an optimize brief.
 * Reads only well-known manifest files; never walks the source tree.
 */
function discoverProjectConventions(workspaceRoot) {
  const root = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  const pkg = readPackageJson(root);
  const packageManager = detectPackageManager(root, pkg);
  const commands = [
    ...collectNodeCommands(root, pkg, packageManager),
    ...collectPythonCommands(root),
    ...collectOtherCommands(root),
  ];

  // Keep the brief small: prefer test/lint/typecheck, then build.
  const rank = { test: 0, lint: 1, typecheck: 2, build: 3 };
  commands.sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) || a.name.localeCompare(b.name));

  return {
    package_manager: packageManager,
    commands: commands.slice(0, 8),
    quiet_hints: quietHints(commands),
    existing_agent_files: listExistingAgentFiles(root),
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

  if (conventions.existing_agent_files && conventions.existing_agent_files.length) {
    lines.push(
      `- Existing agent files: ${conventions.existing_agent_files.map((f) => `\`${f}\``).join(', ')}. Do not duplicate guidance already covered there.`
    );
  } else {
    lines.push('- Existing agent files: none discovered.');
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
  return {
    package_manager: conventions.package_manager || null,
    commands,
    quiet_hints: conventions.quiet_hints || [],
    existing_agent_files: (conventions.existing_agent_files || []).map((_, i) => `agent-file-${i + 1}`),
  };
}

module.exports = {
  discoverProjectConventions,
  formatProjectConventions,
  redactProjectConventions,
};
