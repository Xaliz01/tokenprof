'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  makeTempWorkspace,
  rmTemp,
  writeSessions,
  sampleSessionEvents,
  sampleSessionB,
  runCli,
} = require('./helpers');
const { buildOptimizeData } = require('../src/lib/optimize');
const { discoverProjectConventions } = require('../src/lib/project-conventions');

function writeProject(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}

function remapSessions(events, mapCommand, mapPath) {
  return events.map((event) => ({
    ...event,
    command: event.command && mapCommand ? mapCommand(event.command) : event.command,
    path: event.path && mapPath ? mapPath(event.path) : event.path,
  }));
}

describe('project-specific optimize briefs', () => {
  let nodeDir;
  let pyDir;

  beforeEach(() => {
    nodeDir = makeTempWorkspace('subscriptions-like-');
    pyDir = makeTempWorkspace('billing-api-');

    writeProject(nodeDir, {
      'package.json': JSON.stringify(
        {
          name: 'subscriptions',
          packageManager: 'pnpm@9.0.0',
          scripts: {
            test: 'jest',
            'lint:eslint': 'eslint .',
            'lint:prettier': 'prettier --check .',
          },
        },
        null,
        2
      ),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      '.cursor/rules/existing.mdc': '---\nalwaysApply: true\n---\nKeep PRs small.\n',
    });
    writeSessions(
      nodeDir,
      remapSessions(
        [...sampleSessionEvents(), ...sampleSessionB()],
        (cmd) => (cmd === 'npm test -- packages/acme-core' ? 'pnpm test' : cmd)
      )
    );

    writeProject(pyDir, {
      'pyproject.toml': '[project]\nname = "billing-api"\n[tool.pytest.ini_options]\naddopts = "-q"\n',
      'requirements.txt': 'pytest\nruff\n',
    });
    writeSessions(
      pyDir,
      remapSessions(
        [...sampleSessionEvents(), ...sampleSessionB()],
        (cmd) => (cmd === 'npm test -- packages/acme-core' ? 'pytest -vv' : cmd),
        (p) => p.replace('packages/acme-core', 'src/billing')
      )
    );
  });

  afterEach(() => {
    rmTemp(nodeDir);
    rmTemp(pyDir);
  });

  it('discovers different conventions for different stacks', () => {
    const node = discoverProjectConventions(nodeDir);
    const py = discoverProjectConventions(pyDir);

    assert.equal(node.package_manager, 'pnpm');
    assert.ok(node.commands.some((c) => c.invoke === 'pnpm test' && c.runs === 'jest'));
    assert.ok(node.commands.some((c) => c.invoke === 'pnpm run lint:eslint'));
    assert.ok(node.commands.some((c) => c.invoke === 'pnpm run lint:prettier'));
    assert.ok(
      node.existing_agent_files.some((file) => file.path === '.cursor/rules/existing.mdc')
    );
    assert.ok(node.quiet_hints.some((h) => /Jest/.test(h)));

    assert.equal(py.package_manager, null);
    assert.ok(py.commands.some((c) => c.invoke === 'pytest'));
    assert.ok(py.commands.some((c) => c.invoke === 'ruff check'));
    assert.ok(py.quiet_hints.some((h) => /pytest/.test(h)));
    assert.ok(!py.commands.some((c) => /jest|pnpm/.test(`${c.invoke} ${c.runs}`)));
  });

  it('puts each repo\'s own commands into the optimize brief', () => {
    const node = buildOptimizeData({ cwd: nodeDir, root: nodeDir });
    const py = buildOptimizeData({ cwd: pyDir, root: pyDir });

    assert.match(node.prompt, /## Project conventions/);
    assert.match(node.prompt, /Package manager: `pnpm`/);
    assert.match(node.prompt, /`pnpm test` → runs `jest`/);
    assert.match(node.prompt, /`pnpm run lint:eslint`/);
    assert.match(node.prompt, /`pnpm run lint:prettier`/);
    assert.match(node.prompt, /alwaysApply: true/);
    assert.match(node.prompt, /Existing Cursor rules total:/);
    assert.match(node.prompt, /Jest: iterate with `--testPathPattern=<file>`/);
    assert.match(node.prompt, /\.cursor\/rules\/existing\.mdc/);
    assert.match(node.prompt, /## Required action/);
    assert.match(node.prompt, /Observed session commands/);
    assert.match(node.prompt, /`pnpm test`/);
    assert.doesNotMatch(node.prompt, /`pytest`/);

    assert.match(py.prompt, /## Project conventions/);
    assert.match(py.prompt, /`pytest`/);
    assert.match(py.prompt, /`ruff check`/);
    assert.match(py.prompt, /pytest: iterate with `-q --tb=short`/);
    assert.doesNotMatch(py.prompt, /pnpm test/);
    assert.doesNotMatch(py.prompt, /lint:eslint/);

    assert.match(node.prompt, /sess-alpha-11111111/);
    assert.match(node.prompt, /Largest shell output: \*\*15000\*\* chars/);
    assert.match(node.prompt, /A real gain is a drop in the top waste driver/);
    assert.ok(node.prompt.length < 12_000, 'project brief should stay compact');
    assert.ok(py.prompt.length < 12_000, 'project brief should stay compact');
  });

  it('redacts discovered script commands', () => {
    const result = runCli(['optimize', '--redact'], { cwd: nodeDir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /## Project conventions/);
    assert.doesNotMatch(result.stdout, /pnpm test/);
    assert.doesNotMatch(result.stdout, /lint:eslint/);
    assert.doesNotMatch(result.stdout, /existing\.mdc/);
    assert.doesNotMatch(result.stdout, /Keep PRs small/);
    assert.match(result.stdout, /\[redacted\]/);
    assert.match(result.stdout, /shell:test|shell:lint/);
  });
});

describe('optimize compare loop fixtures', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-optimize-loop-');
    writeProject(dir, {
      'package.json': JSON.stringify({ scripts: { test: 'node --test test/*.test.js' } }),
    });
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('shows a measurable drop after a quieter follow-up session', () => {
    const before = sampleSessionEvents({ session_id: 'sess-before-aaaaaaa' });
    const after = [
      {
        adapter: 'cursor',
        event: 'postToolUse',
        type: 'tool',
        session_id: 'sess-after-bbbbbbbb',
        ts: '2026-03-03T10:00:01.000Z',
        model: 'claude-sonnet-4',
        tool: 'Read',
        path: 'packages/acme-core/src/widget.ts',
        content_chars: 800,
      },
      {
        adapter: 'cursor',
        event: 'postToolUse',
        type: 'tool',
        session_id: 'sess-after-bbbbbbbb',
        ts: '2026-03-03T10:00:02.000Z',
        model: 'claude-sonnet-4',
        tool: 'Write',
        path: 'packages/acme-core/src/widget.ts',
        content_chars: 200,
      },
      {
        adapter: 'cursor',
        event: 'afterShellExecution',
        type: 'shell',
        session_id: 'sess-after-bbbbbbbb',
        ts: '2026-03-03T10:00:03.000Z',
        model: 'claude-sonnet-4',
        tool: 'Shell',
        command: 'npm test -- --test-name-pattern=widget',
        exit_code: 0,
        stdout_chars: 900,
        stderr_chars: 0,
      },
      {
        adapter: 'cursor',
        event: 'stop',
        type: 'stop',
        session_id: 'sess-after-bbbbbbbb',
        ts: '2026-03-03T10:02:00.000Z',
        model: 'claude-sonnet-4',
        models: ['claude-sonnet-4'],
        metrics: {
          input_tokens: 6000,
          output_tokens: 800,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 400,
        },
      },
    ];
    writeSessions(dir, [...before, ...after]);

    const brief = runCli(['optimize', '--session', 'sess-before-aaaaaaa'], { cwd: dir });
    assert.equal(brief.status, 0, brief.stderr);
    assert.match(brief.stdout, /`npm test` → runs `node --test test\/\*\.test\.js`/);
    assert.match(brief.stdout, /sess-before-aaaaaaa/);
    assert.match(brief.stdout, /Largest shell output: \*\*15000\*\* chars/);

    const compare = runCli(['compare', 'sess-before-aaaaaaa', 'sess-after-bbbbbbbb'], { cwd: dir });
    assert.equal(compare.status, 0, compare.stderr);
    assert.match(compare.stdout, /Largest shell output \(chars\)/);
    assert.match(compare.stdout, /15000/);
    assert.match(compare.stdout, /900/);
  });
});
