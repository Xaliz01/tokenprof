'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, writeSessions, runCli } = require('./helpers');
const { analyzeSession } = require('../src/lib/analyze');
const { groupSessions, readEvents } = require('../src/lib/storage');
const { buildOptimizeData } = require('../src/lib/optimize');
const { collapsePairedShellEvents } = require('../src/lib/shell-events');

const SESSION_ID = 'c07e6b21-3808-4604-b090-5e594f20ac50';
const LONG_GH_COMMAND = [
  'unset GITHUB_TOKEN',
  'gh pr view 107 --repo kolecto/subscriptions --json number,title,state,baseRefName,headRefName,url,commits',
  "echo '======= origin 1470 ======='",
  'git fetch origin feat/OFP-1470-subscription-cancel-events main',
  'git log --oneline origin/feat/OFP-1470-subscription-cancel-events -8',
].join('\n');

function writeProject(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}

function writeSubscriptionsLikeRepo(dir) {
  const files = {
    'package.json': JSON.stringify({
      name: 'subscriptions',
      packageManager: 'pnpm@9.0.0',
      scripts: {
        test: 'pnpm generate:api && dotenv -e .env.test -- jest',
        'lint:eslint': 'pnpm generate:api && eslint src',
        'lint:prettier': 'prettier --check .',
        'check:types':
          'pnpm generate:api && tsc -p tsconfig.build.json --noEmit && tsc -p tsconfig.scripts.json',
      },
    }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  };
  for (let i = 0; i < 11; i += 1) {
    const name = `${String(i).padStart(2, '0')}-subscriptions-rule.mdc`;
    files[`.cursor/rules/${name}`] = [
      '---',
      i === 1 ? 'alwaysApply: false' : 'alwaysApply: true',
      i === 1 ? 'globs: src/**' : null,
      '---',
      `Keep subscriptions convention ${i} short and reusable.`,
      '',
    ]
      .filter((line) => line != null)
      .join('\n');
  }
  writeProject(dir, files);
}

function pairedShell(sessionId, generationId, ts, command, stdoutChars) {
  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      generation_id: generationId,
      ts,
      model: 'grok-4.7',
      tool: 'Shell',
      command,
      content_chars: stdoutChars,
    },
    {
      adapter: 'cursor',
      event: 'afterShellExecution',
      type: 'shell',
      session_id: sessionId,
      generation_id: generationId,
      ts: ts.replace(/000Z$/, '120Z'),
      model: 'grok-4.7',
      tool: 'Shell',
      command,
      exit_code: 0,
      stdout_chars: stdoutChars,
      stderr_chars: 0,
    },
  ];
}

function longMeasuredSession(sessionId = SESSION_ID) {
  const events = [];
  for (let turn = 0; turn < 45; turn += 1) {
    const generationId = `gen-${turn}`;
    const minute = String(turn).padStart(2, '0');
    const input = 50000 + turn * 5000;
    events.push({
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      generation_id: generationId,
      ts: `2026-03-09T10:${minute}:01.000Z`,
      model: 'grok-4.7',
      tool: 'Read',
      path: 'src/app/subscription/lifecycle/application/__tests__/subscribe-organization.usecase.spec.ts',
      content_chars: 4000,
    });
    if (turn === 2) {
      events.push(...pairedShell(sessionId, generationId, `2026-03-09T10:${minute}:02.000Z`, 'pnpm test', 46512));
    }
    if (turn === 3) {
      events.push(
        ...pairedShell(
          sessionId,
          generationId,
          `2026-03-09T10:${minute}:02.000Z`,
          'pnpm lint:eslint && pnpm lint:prettier',
          5103
        )
      );
    }
    if (turn === 4) {
      events.push(
        ...pairedShell(sessionId, generationId, `2026-03-09T10:${minute}:02.000Z`, LONG_GH_COMMAND, 9049)
      );
    }
    if (turn === 12) {
      events.push({
        adapter: 'cursor',
        event: 'postToolUse',
        type: 'tool',
        session_id: sessionId,
        generation_id: generationId,
        ts: `2026-03-09T10:${minute}:03.000Z`,
        model: 'grok-4.7',
        tool: 'Write',
        path: 'src/app/subscription/lifecycle/application/subscribe-organization.usecase.ts',
        content_chars: 80,
      });
    }
    events.push({
      adapter: 'cursor',
      event: 'stop',
      type: 'stop',
      session_id: sessionId,
      generation_id: generationId,
      ts: `2026-03-09T10:${minute}:50.000Z`,
      model: 'grok-4.7',
      models: ['grok-4.7'],
      metrics: {
        input_tokens: input,
        output_tokens: 1200,
        cache_read_input_tokens: Math.round(input * 0.91),
        cache_creation_input_tokens: 0,
      },
    });
  }
  return events;
}

function unmeasuredSession() {
  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: 'sess-unmeasured-88888888',
      ts: '2026-03-09T11:00:01.000Z',
      model: 'grok-4.7',
      tool: 'Read',
      path: 'src/app.ts',
      content_chars: 200,
    },
    {
      adapter: 'cursor',
      event: 'stop',
      type: 'stop',
      session_id: 'sess-unmeasured-88888888',
      ts: '2026-03-09T11:00:10.000Z',
      model: 'grok-4.7',
      models: ['grok-4.7'],
    },
  ];
}

describe('optimize brief non-regression', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-nonreg-');
    writeSubscriptionsLikeRepo(dir);
    writeSessions(dir, [...longMeasuredSession(), ...unmeasuredSession()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('keeps v1.8.0 brief invariants on a scoped measured session', () => {
    const result = buildOptimizeData({ cwd: dir, root: dir, session: SESSION_ID });
    const prompt = result.prompt;

    assert.equal(result.metrics.measured_sessions, 1);
    assert.ok(result.metrics.avg_input_tokens_per_turn >= 40000);
    assert.ok(result.metrics.avg_input_tokens_per_turn < 1000000);
    assert.match(prompt, /across \*\*1\*\* measured session/);
    assert.doesNotMatch(prompt, /unmeasured/);
    assert.match(prompt, /`pnpm run check:types`/);
    assert.match(prompt, /`pnpm run lint:eslint`/);
    assert.match(prompt, /`pnpm run lint:prettier`/);
    assert.equal(
      (prompt.match(/\.cursor\/rules\/\d{2}-subscriptions-rule\.mdc/g) || []).length,
      11
    );
    assert.match(prompt, /## Required action/);
    assert.match(prompt, /higher is better/);
    assert.doesNotMatch(prompt, /High cache-read share/);
    assert.ok(prompt.length < 12_000, `brief grew to ${prompt.length} chars`);
  });

  it('does not blame small passing rules for long-session prompt volume', () => {
    const result = buildOptimizeData({ cwd: dir, root: dir, session: SESSION_ID });
    const prompt = result.prompt;

    assert.match(result.advice.bottlenecks[0].title, /prompt volume per turn/i);
    assert.match(prompt, /alwaysApply: true/);
    assert.match(prompt, /alwaysApply: false, globs: src\/\*\*/);
    assert.match(prompt, /Existing Cursor rules total: \*\*11\*\* files/);
    assert.match(prompt, /Local Cursor rules total/);
    assert.match(prompt, /conversation history and tool output/);
    assert.match(prompt, /driven mainly by session length/);
    assert.match(prompt, /Split long tasks or start a new chat/);
    assert.doesNotMatch(prompt, /Shorten or scope the existing `.cursor\/rules` files first/);
    assert.doesNotMatch(prompt, /existing Cursor rules named above/);
    assert.match(prompt, /Exploration before first Write/);
  });

  it('counts paired Cursor shell hooks as one run and truncates observed commands', () => {
    const session = groupSessions(readEvents(dir)).find((item) => item.session_id === SESSION_ID);
    const analysis = analyzeSession(session, { workspaceRoot: dir });
    const collapsed = collapsePairedShellEvents(session.events);
    const rawShellEvents = session.events.filter(
      (event) => event.event === 'postToolUse' && event.tool === 'Shell'
    ).length;
    const collapsedShells = collapsed.filter(
      (event) => event.type === 'shell' || event.event === 'afterShellExecution'
    ).length;

    assert.equal(rawShellEvents, 3);
    assert.equal(collapsedShells, 3);
    assert.equal(analysis.tools.Shell, 3);
    assert.ok(analysis.verbose_shell.every((item) => item.run_count === 1));
    assert.equal(analysis.verbose_shell.find((item) => item.command === 'pnpm test').max_output_chars, 46512);

    const result = buildOptimizeData({ cwd: dir, root: dir, session: SESSION_ID });
    assert.match(result.prompt, /test: `pnpm test` — 1 run\(s\), max output 46512 chars/);
    assert.doesNotMatch(result.prompt, /2 run\(s\)/);
    const observedLine = result.prompt
      .split('\n')
      .find((line) => line.includes('gh pr view 107'));
    assert.ok(observedLine, 'expected the long GitHub CLI command in the brief');
    const displayed = observedLine.match(/`([^`]+)`/);
    assert.ok(displayed);
    assert.ok(displayed[1].length <= 180, `observed command stayed ${displayed[1].length} chars`);
    assert.match(displayed[1], /…$/);
    assert.doesNotMatch(result.prompt, /git log --oneline origin\/feat\/OFP-1470-subscription-cancel-events -8/);
  });

  it('still shortens rules that fail the quality bar', () => {
    fs.writeFileSync(
      path.join(dir, '.cursor', 'rules', '99-too-long.mdc'),
      `---\nalwaysApply: true\n---\n${'Architecture note. '.repeat(200)}\n`
    );
    const result = buildOptimizeData({ cwd: dir, root: dir, session: SESSION_ID });
    assert.match(result.prompt, /fail the optimize quality bar/);
    assert.match(result.prompt, /Shorten or scope the existing `.cursor\/rules` files that fail the quality bar/);
    assert.match(result.prompt, /Do \*\*not\*\* add another always-on rule/);
  });

  it('keeps a real second run when the same command is executed twice', () => {
    const sessionId = 'sess-two-real-runs-99999999';
    writeSessions(dir, [
      ...pairedShell(sessionId, 'gen-a', '2026-03-09T12:00:01.000Z', 'pnpm test', 8000),
      ...pairedShell(sessionId, 'gen-b', '2026-03-09T12:01:01.000Z', 'pnpm test', 8100),
      {
        adapter: 'cursor',
        event: 'stop',
        type: 'stop',
        session_id: sessionId,
        generation_id: 'gen-b',
        ts: '2026-03-09T12:01:10.000Z',
        model: 'grok-4.7',
        models: ['grok-4.7'],
        metrics: {
          input_tokens: 9000,
          output_tokens: 300,
          cache_read_input_tokens: 4000,
          cache_creation_input_tokens: 0,
        },
      },
    ]);
    const session = groupSessions(readEvents(dir)).find((item) => item.session_id === sessionId);
    const analysis = analyzeSession(session, { workspaceRoot: dir });
    assert.equal(analysis.tools.Shell, 2);
    assert.equal(analysis.verbose_shell[0].run_count, 2);
  });

  it('still analyzes an unpaired afterShellExecution from older sessions', () => {
    const sessionId = 'sess-legacy-shell-aaaaaaaa';
    writeSessions(dir, [
      {
        adapter: 'cursor',
        event: 'afterShellExecution',
        type: 'shell',
        session_id: sessionId,
        ts: '2026-03-09T13:00:01.000Z',
        model: 'grok-4.7',
        tool: 'Shell',
        command: 'pnpm test',
        exit_code: 0,
        stdout_chars: 12000,
        stderr_chars: 0,
      },
      {
        adapter: 'cursor',
        event: 'stop',
        type: 'stop',
        session_id: sessionId,
        ts: '2026-03-09T13:00:10.000Z',
        model: 'grok-4.7',
        models: ['grok-4.7'],
        metrics: {
          input_tokens: 8000,
          output_tokens: 200,
          cache_read_input_tokens: 3000,
          cache_creation_input_tokens: 0,
        },
      },
    ]);
    const session = groupSessions(readEvents(dir)).find((item) => item.session_id === sessionId);
    const analysis = analyzeSession(session, { workspaceRoot: dir });
    assert.equal(analysis.tools.Shell, 1);
    assert.equal(analysis.verbose_shell[0].run_count, 1);
    assert.equal(analysis.largest_shell_output, 12000);
  });
});

describe('optimize CLI non-regression', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-nonreg-cli-');
    writeSubscriptionsLikeRepo(dir);
    writeSessions(dir, longMeasuredSession());
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('prints a compact scoped brief from the CLI', () => {
    const version = runCli(['--version'], { cwd: dir });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), '1.10.1');

    const brief = runCli(['optimize', '--session', SESSION_ID], { cwd: dir });
    assert.equal(brief.status, 0, brief.stderr);
    assert.match(brief.stdout, /# tokenprof optimization brief/);
    assert.match(brief.stdout, /driven mainly by session length/);
    assert.match(brief.stdout, /1 run\(s\), max output 46512 chars/);
    assert.ok(brief.stdout.length < 12_000);

    const inspect = runCli(['inspect', SESSION_ID, '--json'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    const data = JSON.parse(inspect.stdout);
    assert.equal(data.tools.Shell, 3);
    assert.ok(data.input_tokens_per_turn > 0);
    assert.ok(data.input_tokens_per_turn < 1000000);

    const advise = runCli(['advise', '--json'], { cwd: dir });
    assert.equal(advise.status, 0, advise.stderr);
    const advice = JSON.parse(advise.stdout);
    assert.ok(advice.bottlenecks.some((item) => /prompt volume per turn/i.test(item.title)));
  });
});
