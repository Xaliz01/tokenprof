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
  runCli,
} = require('./helpers');
const { checkProposedRule } = require('../src/lib/rule-check');
const { collectObservedCommands } = require('../src/lib/project-conventions');
const { buildOptimizeData } = require('../src/lib/optimize');

function writeProject(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}

function shellEvent(sessionId, ts, command, stdoutChars) {
  return {
    adapter: 'cursor',
    event: 'afterShellExecution',
    type: 'shell',
    session_id: sessionId,
    ts,
    model: 'claude-sonnet-4',
    tool: 'Shell',
    command,
    exit_code: 0,
    stdout_chars: stdoutChars,
    stderr_chars: 0,
  };
}

function quieterSession(sessionId) {
  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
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
      session_id: sessionId,
      ts: '2026-03-03T10:00:02.000Z',
      model: 'claude-sonnet-4',
      tool: 'Write',
      path: 'packages/acme-core/src/widget.ts',
      content_chars: 200,
    },
    shellEvent(sessionId, '2026-03-03T10:00:03.000Z', 'pnpm test -- --testPathPattern=widget --silent', 900),
    {
      adapter: 'cursor',
      event: 'stop',
      type: 'stop',
      session_id: sessionId,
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
}

describe('observed commands and existing rule excerpts', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-optimize-observed-');
    writeProject(dir, {
      'package.json': JSON.stringify({
        name: 'subscriptions',
        packageManager: 'pnpm@9.0.0',
        scripts: { test: 'jest', 'lint:eslint': 'eslint .' },
      }),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      'AGENTS.md': 'Use the billing port in src/billing/port.ts before editing adapters.\n',
      '.cursor/rules/existing.mdc': '---\nalwaysApply: true\n---\nKeep subscription PRs small and scoped.\n',
      'tokenprof.bench.json': JSON.stringify({
        tasks: [{ id: 'renew-plan', check: 'pnpm test -- --silent' }],
      }),
    });
    const before = sampleSessionEvents({ session_id: 'sess-before-aaaaaaa' }).map((event) => ({
      ...event,
      command: event.command === 'npm test -- packages/acme-core' ? 'pnpm test' : event.command,
    }));
    writeSessions(dir, [
      ...before,
      shellEvent('sess-before-aaaaaaa', '2026-03-01T10:00:10.000Z', 'git diff', 18000),
      shellEvent('sess-before-aaaaaaa', '2026-03-01T10:00:11.000Z', 'gh pr view 42', 2200),
    ]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('keeps git, GitHub CLI, and test commands from the session', () => {
    const observed = collectObservedCommands([
      {
        events: [
          shellEvent('s', 't1', 'pnpm test', 15000),
          shellEvent('s', 't2', 'git diff', 18000),
          shellEvent('s', 't3', 'gh pr view 42', 2200),
          shellEvent('s', 't4', 'echo hi', 3),
        ],
      },
    ]);
    assert.ok(observed.some((item) => item.kind === 'test' && item.command === 'pnpm test'));
    assert.ok(observed.some((item) => item.kind === 'git' && item.command === 'git diff'));
    assert.ok(observed.some((item) => item.kind === 'github' && item.command === 'gh pr view 42'));
    assert.ok(!observed.some((item) => item.command === 'echo hi'));
  });

  it('puts observed commands, rule excerpts, and bench tasks in the brief', () => {
    const result = buildOptimizeData({ cwd: dir, root: dir });
    assert.match(result.prompt, /Observed session commands/);
    assert.match(result.prompt, /git: `git diff`/);
    assert.match(result.prompt, /github: `gh pr view 42`/);
    assert.match(result.prompt, /Git: start with `git status --porcelain`/);
    assert.match(result.prompt, /GitHub: use `gh pr view --json/);
    assert.match(result.prompt, /AGENTS\.md`/);
    assert.match(result.prompt, /Use the billing port/);
    assert.match(result.prompt, /\.cursor\/rules\/existing\.mdc/);
    assert.match(result.prompt, /Bench tasks: `renew-plan`/);
    assert.match(result.prompt, /tokenprof optimize --verdict/);
    assert.match(result.prompt, /tokenprof optimize --check-rule/);
    assert.ok(result.prompt.length < 12_000, 'brief should stay compact');
  });
});

describe('optimize --check-rule', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-check-rule-');
    writeProject(dir, {
      'package.json': JSON.stringify({
        packageManager: 'pnpm@9.0.0',
        scripts: { test: 'jest' },
      }),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    });
    writeSessions(dir, sampleSessionEvents());
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('rejects the failure modes seen on real optimize output', () => {
    const bad = [
      '---',
      'alwaysApply: true',
      '---',
      'This rule applies to the subscriptions repository only.',
      'Redirect the test output to a temp file, then summarize it.',
      'Stop once the edit is named.',
      'Do not paste the full test log.',
    ].join('\n');
    const result = checkProposedRule(bad, {
      commands: [{ invoke: 'pnpm test', runs: 'jest', runner: 'jest' }],
    });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((issue) => /alwaysApply/.test(issue)));
    assert.ok(result.issues.some((issue) => /temp file|command that runs/.test(issue)));
    assert.ok(result.issues.some((issue) => /stop as soon as one edit/.test(issue)));
    assert.ok(result.issues.some((issue) => /too late/.test(issue)));
    assert.ok(result.issues.some((issue) => /discovered project command/.test(issue)));
  });

  it('accepts a short scoped rule that uses the repo test command', () => {
    const good = [
      '---',
      'description: Keep Jest output small',
      'globs: subscriptions/**',
      'alwaysApply: false',
      '---',
      'While iterating, run `pnpm test -- --testPathPattern=<file> --silent`.',
      'Start from the files named by the task, then expand when contracts require it.',
    ].join('\n');
    const file = path.join(dir, 'good.mdc');
    fs.writeFileSync(file, good);
    const cli = runCli(['optimize', '--check-rule', file], { cwd: dir });
    assert.equal(cli.status, 0, cli.stderr + cli.stdout);
    assert.match(cli.stdout, /PASS/);
  });

  it('exits 1 when the CLI check fails', () => {
    const file = path.join(dir, 'bad.mdc');
    fs.writeFileSync(
      file,
      '---\nalwaysApply: true\n---\nThis rule is for this repository only.\n'
    );
    const cli = runCli(['optimize', '--check-rule', file], { cwd: dir });
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /FAIL/);
  });

  it('lets a shortened existing architecture rule pass without a test command', () => {
    const file = path.join(dir, 'architecture.mdc');
    fs.writeFileSync(
      file,
      '---\nalwaysApply: true\n---\nKeep hexagonal boundaries: domain code does not import adapters.\n'
    );
    const proposed = runCli(['optimize', '--check-rule', file], { cwd: dir });
    assert.equal(proposed.status, 1);
    const existing = runCli(['optimize', '--check-rule', file, '--existing'], { cwd: dir });
    assert.equal(existing.status, 0, existing.stderr + existing.stdout);
    assert.match(existing.stdout, /PASS/);
  });
});

describe('optimize --verdict', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-verdict-');
    writeProject(dir, {
      'package.json': JSON.stringify({ scripts: { test: 'jest' } }),
    });
    writeSessions(dir, [
      ...sampleSessionEvents({ session_id: 'sess-before-aaaaaaa' }),
      ...quieterSession('sess-after-bbbbbbbb'),
    ]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('refuses a verdict until both sessions are marked successful', () => {
    const blocked = runCli(['optimize', '--verdict', 'sess-before-aaaaaaa', 'sess-after-bbbbbbbb'], {
      cwd: dir,
    });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /INVALID/);
    assert.match(blocked.stdout, /marked successful/);
  });

  it('reports GAIN after a quieter successful follow-up', () => {
    assert.equal(
      runCli(['mark', 'sess-before-aaaaaaa', '--task', 'renew-plan', '--pass'], { cwd: dir }).status,
      0
    );
    assert.equal(
      runCli(['mark', 'sess-after-bbbbbbbb', '--task', 'renew-plan', '--pass'], { cwd: dir }).status,
      0
    );
    const verdict = runCli(
      ['optimize', '--verdict', 'sess-before-aaaaaaa', 'sess-after-bbbbbbbb', '--task', 'renew-plan'],
      { cwd: dir }
    );
    assert.equal(verdict.status, 0, verdict.stderr + verdict.stdout);
    assert.match(verdict.stdout, /GAIN/);
    assert.match(verdict.stdout, /largest_shell_output: 15000 → 900/);
  });

  it('does not treat a cheaper failed run as a win', () => {
    assert.equal(
      runCli(['mark', 'sess-before-aaaaaaa', '--task', 'renew-plan', '--pass'], { cwd: dir }).status,
      0
    );
    assert.equal(
      runCli(['mark', 'sess-after-bbbbbbbb', '--task', 'renew-plan', '--fail'], { cwd: dir }).status,
      0
    );
    const verdict = runCli(
      ['optimize', '--verdict', 'sess-before-aaaaaaa', 'sess-after-bbbbbbbb', '--task', 'renew-plan'],
      { cwd: dir }
    );
    assert.equal(verdict.status, 1);
    assert.match(verdict.stdout, /INVALID/);
  });

  it('reports NO GAIN when success is marked but waste did not drop', () => {
    writeSessions(dir, [
      ...sampleSessionEvents({ session_id: 'sess-before-aaaaaaa' }),
      ...sampleSessionEvents({ session_id: 'sess-after-bbbbbbbb' }),
    ]);
    assert.equal(runCli(['mark', 'sess-before-aaaaaaa', '--task', 'renew-plan', '--pass'], { cwd: dir }).status, 0);
    assert.equal(runCli(['mark', 'sess-after-bbbbbbbb', '--task', 'renew-plan', '--pass'], { cwd: dir }).status, 0);
    const verdict = runCli(
      ['optimize', '--verdict', 'sess-before-aaaaaaa', 'sess-after-bbbbbbbb'],
      { cwd: dir }
    );
    assert.equal(verdict.status, 2, verdict.stderr + verdict.stdout);
    assert.match(verdict.stdout, /NO GAIN/);
  });
});
