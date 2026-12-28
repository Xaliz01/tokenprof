'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  makeTempWorkspace,
  rmTemp,
  writeSessions,
  sampleSessionB,
} = require('./helpers');
const { analyzeSession, adviseFromSessions, detectWasteSignals } = require('../src/lib/analyze');
const { groupSessions, readEvents } = require('../src/lib/storage');
const { buildOptimizePrompt, baselineProgress, collectOffenders } = require('../src/lib/optimize');
const { buildOptimizeData } = require('../src/lib/optimize');
const { hottestRereadCount } = require('../src/lib/optimize-verdict');

function healthySessionEvents(sessionId = 'sess-healthy-33333333', metrics = null) {
  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-04T10:00:01.000Z',
      model: 'grok-4',
      tool: 'Read',
      path: 'src/app/subscription/port.ts',
      content_chars: 1200,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-04T10:00:02.000Z',
      model: 'grok-4',
      tool: 'Grep',
      pattern: 'PurchasePort',
      path: 'src/app/subscription',
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-04T10:00:03.000Z',
      model: 'grok-4',
      tool: 'Read',
      path: 'src/app/subscription/use-case.ts',
      content_chars: 1800,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-04T10:00:04.000Z',
      model: 'grok-4',
      tool: 'Read',
      path: '/Users/dev/Development/offers/.cursor/skills/ofp-service-profiles/SKILL.md',
      content_chars: 900,
    },
    {
      adapter: 'cursor',
      event: 'afterShellExecution',
      type: 'shell',
      session_id: sessionId,
      ts: '2026-03-04T10:00:05.000Z',
      model: 'grok-4',
      tool: 'Shell',
      command: 'git status --porcelain && git branch --show-current && git status',
      exit_code: 0,
      stdout_chars: 2910,
      stderr_chars: 0,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-04T10:00:06.000Z',
      model: 'grok-4',
      tool: 'Write',
      path: 'src/app/subscription/use-case.ts',
      content_chars: 220,
    },
    {
      adapter: 'cursor',
      event: 'stop',
      type: 'stop',
      session_id: sessionId,
      ts: '2026-03-04T10:04:00.000Z',
      model: 'grok-4',
      models: ['grok-4'],
      metrics: metrics || {
        input_tokens: 9000,
        output_tokens: 800,
        cache_read_input_tokens: 7500,
        cache_creation_input_tokens: 0,
      },
    },
  ];
}

describe('optimize waste heuristics', () => {
  it('does not treat a high cache-hit rate or a few pre-write reads as waste', () => {
    const dir = makeTempWorkspace('tokenprof-healthy-');
    try {
      writeSessions(dir, healthySessionEvents());
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });

      assert.equal(analysis.waste_signals.length, 0);
      assert.ok(analysis.metrics.cache_read_share_pct > 80);
      assert.ok(analysis.exploration.before_first_write < 12);
      assert.equal(analysis.exploration.before_pct, 100);

      const advice = adviseFromSessions([analysis]);
      assert.equal(advice.bottlenecks.length, 1);
      assert.match(advice.bottlenecks[0].title, /No major waste/);
      assert.doesNotMatch(advice.bottlenecks.map((b) => b.title).join('\n'), /cache-read share/i);
      assert.doesNotMatch(advice.bottlenecks.map((b) => b.title).join('\n'), /exploration/i);

      const prompt = buildOptimizePrompt([analysis], { repo: 'subscriptions' });
      assert.match(prompt, /no new rule is needed/i);
      assert.match(prompt, /higher is better/);
      assert.doesNotMatch(prompt, /High cache-read share/);
      assert.doesNotMatch(prompt, /Hottest re-read: `.*SKILL\.md` × \*\*1\*\*/);
      assert.match(prompt, /Hottest re-read: none/);
    } finally {
      rmTemp(dir);
    }
  });

  it('flags large prompt volume per turn without calling cache-hit a waste driver', () => {
    const dir = makeTempWorkspace('tokenprof-large-prompt-');
    try {
      writeSessions(
        dir,
        healthySessionEvents('sess-healthy-33333333', {
          input_tokens: 302000,
          output_tokens: 3300,
          cache_read_input_tokens: 252000,
          cache_creation_input_tokens: 0,
        })
      );
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      assert.ok(analysis.input_tokens_per_turn >= 40000);

      const advice = adviseFromSessions([analysis]);
      const promptDriver = advice.bottlenecks.find((b) => /prompt volume per turn/i.test(b.title));
      assert.ok(promptDriver, 'expected large prompt volume driver');
      assert.match(promptDriver.evidence, /higher is better/);
      assert.match(promptDriver.experiment, /Do not add another always-on rule/);
    } finally {
      rmTemp(dir);
    }
  });

  it('ignores single reads and out-of-repo paths when ranking re-reads', () => {
    const dir = makeTempWorkspace('tokenprof-reread-scope-');
    try {
      writeSessions(dir, healthySessionEvents());
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      const outside = analysis.hottest_files.find((f) => /offers/.test(f.path));
      assert.ok(outside);
      assert.equal(outside.read_count, 1);
      assert.equal(outside.outside_repo, true);

      const baseline = baselineProgress([analysis]);
      assert.equal(baseline.hottest_reads, 0);
      assert.equal(baseline.hottest_path, null);
      assert.equal(collectOffenders([analysis]).filter((o) => o.kind === 'file').length, 0);
    } finally {
      rmTemp(dir);
    }
  });

  it('still flags repeated in-repo reads and noisy shell output', () => {
    const dir = makeTempWorkspace('tokenprof-real-waste-');
    try {
      writeSessions(dir, sampleSessionB());
      const extraReads = [1, 2, 3, 4].map((n) => ({
        adapter: 'cursor',
        event: 'postToolUse',
        type: 'tool',
        session_id: 'sess-beta-22222222',
        ts: `2026-03-02T10:00:00.${n}00Z`,
        model: 'gpt-4o',
        tool: 'Read',
        path: 'packages/acme-core/src/widget.ts',
      }));
      writeSessions(dir, [...extraReads, ...sampleSessionB()]);
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      assert.ok(analysis.hottest_files.some((f) => f.read_count >= 5 && !f.outside_repo));
      const advice = adviseFromSessions([analysis]);
      assert.ok(advice.bottlenecks.some((b) => /re-read/i.test(b.title)));
    } finally {
      rmTemp(dir);
    }
  });

  it('requires a write and a high absolute count before flagging exploration', () => {
    const signals = detectWasteSignals({
      hottestFiles: [],
      verboseShell: [],
      writes: new Map(),
      greps: [],
      explorationBefore: 5,
      explorationBeforePct: 100,
      firstWriteIndex: 5,
      totalToolCalls: 6,
      tools: {},
    });
    assert.equal(signals.filter((s) => s.type === 'heavy_exploration').length, 0);

    const thrash = detectWasteSignals({
      hottestFiles: [],
      verboseShell: [],
      writes: new Map([['src/a.ts', 1]]),
      greps: [],
      explorationBefore: 12,
      explorationBeforePct: 80,
      firstWriteIndex: 12,
      totalToolCalls: 14,
      tools: {},
    });
    assert.equal(thrash.some((s) => s.type === 'heavy_exploration'), true);

    const readOnly = detectWasteSignals({
      hottestFiles: [],
      verboseShell: [],
      writes: new Map(),
      greps: [],
      explorationBefore: 20,
      explorationBeforePct: 100,
      firstWriteIndex: -1,
      totalToolCalls: 20,
      tools: {},
    });
    assert.equal(readOnly.filter((s) => s.type === 'heavy_exploration').length, 0);
  });
});

describe('existing rule quality in the optimize brief', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-existing-rules-');
    fs.mkdirSync(path.join(dir, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.cursor', 'rules', '00-context.mdc'),
      [
        '---',
        'alwaysApply: true',
        '---',
        '**subscriptions repository only.** Ignore this rule when the change targets another repository.',
        '',
      ].join('\n')
    );
    writeSessions(dir, healthySessionEvents());
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('lists existing rules that combine alwaysApply with a repo-only disclaimer', () => {
    const result = buildOptimizeData({ cwd: dir, root: dir });
    assert.ok(result.existing_rule_checks.some((check) => check.ok === false));
    assert.match(result.prompt, /Existing Cursor rules that fail the optimize quality bar/);
    assert.match(result.prompt, /00-context\.mdc/);
    assert.match(result.prompt, /alwaysApply: true/);
    assert.match(result.prompt, /no new rule is needed|Fix these before adding a new always-on rule|Shorten or scope/);
    assert.match(result.prompt, /Do \*\*not\*\* add another always-on rule/);
  });
});

describe('prompt ranking and credible tokens per turn', () => {
  it('ranks large prompt volume above a cheap re-read and asks to shorten rules', () => {
    const dir = makeTempWorkspace('tokenprof-prompt-rank-');
    try {
      fs.mkdirSync(path.join(dir, '.cursor', 'rules'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.cursor', 'rules', 'too-long.mdc'),
        `---\nalwaysApply: true\n---\n${'Architecture note. '.repeat(200)}\n`
      );
      writeSessions(
        dir,
        healthySessionEvents('sess-healthy-33333333', {
          input_tokens: 302000,
          output_tokens: 3300,
          cache_read_input_tokens: 252000,
          cache_creation_input_tokens: 0,
        })
      );
      const result = buildOptimizeData({ cwd: dir, root: dir });
      assert.match(result.advice.bottlenecks[0].title, /prompt volume per turn/i);
      assert.ok(result.advice.bottlenecks[0].impact);
      assert.match(result.prompt, /Shorten or scope the existing/);
      assert.match(result.prompt, /Do \*\*not\*\* add another always-on rule/);
      assert.match(result.prompt, /Exploration before first Write/);
    } finally {
      rmTemp(dir);
    }
  });

  it('does not treat a session total divided by too few turns as prompt size', () => {
    const dir = makeTempWorkspace('tokenprof-undercount-turns-');
    try {
      const sessionId = 'sess-undercount-44444444';
      const events = [];
      for (let i = 0; i < 40; i += 1) {
        events.push({
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: sessionId,
          generation_id: 'gen-shared',
          ts: `2026-03-05T10:${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 === 0 ? '00' : '03'}.000Z`,
          model: 'grok-4',
          tool: 'Read',
          path: `src/file-${i}.ts`,
          content_chars: 400,
        });
      }
      events.push({
        adapter: 'cursor',
        event: 'stop',
        type: 'stop',
        session_id: sessionId,
        ts: '2026-03-05T10:10:00.000Z',
        model: 'grok-4',
        models: ['grok-4'],
        metrics: {
          input_tokens: 7230000,
          output_tokens: 58200,
          cache_read_input_tokens: 6600000,
          cache_creation_input_tokens: 0,
        },
      });
      writeSessions(dir, events);
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      assert.ok(analysis.input_tokens_per_turn > 0);
      assert.ok(analysis.input_tokens_per_turn < 1000000);
      assert.ok(analysis.input_tokens_per_turn < 7230000 / 4);
      assert.equal(analysis.input_tokens_per_turn_reliable, true);
    } finally {
      rmTemp(dir);
    }
  });
});

describe('canonical project commands', () => {
  it('keeps one command per family and leaves room for git', () => {
    const dir = makeTempWorkspace('tokenprof-canonical-');
    try {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'subscriptions',
          packageManager: 'pnpm@9.0.0',
          scripts: {
            test: 'jest',
            'test:watch': 'jest --watch',
            'test:debug': 'jest --runInBand',
            'test:coverage': 'jest --coverage',
            'lint:eslint': 'eslint src',
            'lint:eslint:fix': 'eslint src --fix',
            'check:types': 'tsc --noEmit',
          },
        })
      );
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
      const events = [];
      for (let i = 0; i < 8; i += 1) {
        events.push({
          adapter: 'cursor',
          event: 'afterShellExecution',
          type: 'shell',
          session_id: 'sess-canonical-55555555',
          ts: `2026-03-06T10:00:0${i}.000Z`,
          model: 'grok-4',
          tool: 'Shell',
          command: `pnpm test -- --testPathPattern=file-${i}`,
          exit_code: 0,
          stdout_chars: 7000 + i,
          stderr_chars: 0,
        });
      }
      events.push({
        adapter: 'cursor',
        event: 'afterShellExecution',
        type: 'shell',
        session_id: 'sess-canonical-55555555',
        ts: '2026-03-06T10:00:10.000Z',
        model: 'grok-4',
        tool: 'Shell',
        command: 'git diff',
        exit_code: 0,
        stdout_chars: 18000,
        stderr_chars: 0,
      });
      events.push({
        adapter: 'cursor',
        event: 'stop',
        type: 'stop',
        session_id: 'sess-canonical-55555555',
        ts: '2026-03-06T10:02:00.000Z',
        model: 'grok-4',
        models: ['grok-4'],
        metrics: {
          input_tokens: 9000,
          output_tokens: 400,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 0,
        },
      });
      writeSessions(dir, events);
      const result = buildOptimizeData({ cwd: dir, root: dir });
      const invokes = result.project_conventions.commands.map((cmd) => cmd.invoke);
      assert.deepEqual(invokes, ['pnpm test', 'pnpm run lint:eslint', 'pnpm run check:types']);
      assert.match(result.prompt, /git: `git diff`/);
      assert.match(result.prompt, /Git: start with `git status --porcelain`/);
      assert.doesNotMatch(result.prompt, /test:watch/);
      assert.doesNotMatch(result.prompt, /lint:eslint:fix/);
      assert.ok(result.prompt.length < 12_000, 'canonical brief should stay compact');
    } finally {
      rmTemp(dir);
    }
  });
});

describe('shell hook pairs and prompt attribution', () => {
  it('counts a Cursor postToolUse/afterShellExecution pair as one shell run', () => {
    const dir = makeTempWorkspace('tokenprof-shell-pair-');
    try {
      const sessionId = 'sess-shell-pair-66666666';
      const command =
        'unset GITHUB_TOKEN\ngh pr view 107 --json number,title,state\necho claim\ngit show origin/feat/example:src/app.ts';
      writeSessions(dir, [
        {
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: sessionId,
          ts: '2026-03-07T10:00:01.000Z',
          model: 'grok-4',
          tool: 'Shell',
          command,
          content_chars: 9000,
        },
        {
          adapter: 'cursor',
          event: 'afterShellExecution',
          type: 'shell',
          session_id: sessionId,
          ts: '2026-03-07T10:00:01.200Z',
          model: 'grok-4',
          tool: 'Shell',
          command,
          exit_code: 0,
          stdout_chars: 9049,
          stderr_chars: 0,
        },
        {
          adapter: 'cursor',
          event: 'stop',
          type: 'stop',
          session_id: sessionId,
          ts: '2026-03-07T10:01:00.000Z',
          model: 'grok-4',
          models: ['grok-4'],
          metrics: {
            input_tokens: 12000,
            output_tokens: 400,
            cache_read_input_tokens: 8000,
            cache_creation_input_tokens: 0,
          },
        },
      ]);
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      assert.equal(analysis.total_tool_calls, 1);
      assert.equal(analysis.tools.Shell, 1);
      assert.equal(analysis.verbose_shell[0].run_count, 1);
      assert.equal(analysis.verbose_shell[0].max_output_chars, 9049);

      const result = buildOptimizeData({ cwd: dir, root: dir, session: sessionId });
      assert.match(result.prompt, /1 run\(s\), max output 9049 chars/);
      assert.doesNotMatch(result.prompt, /2 run\(s\), max output 9049 chars/);
      assert.ok(
        result.project_conventions.observed_commands.every((item) => item.command.length <= 180)
      );
    } finally {
      rmTemp(dir);
    }
  });

  it('does not blame small passing Cursor rules for a long-session prompt', () => {
    const dir = makeTempWorkspace('tokenprof-small-rules-');
    try {
      fs.mkdirSync(path.join(dir, '.cursor', 'rules'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.cursor', 'rules', '00-context.mdc'),
        '---\nalwaysApply: true\n---\nKeep subscription PRs small and scoped.\n'
      );
      fs.writeFileSync(
        path.join(dir, '.cursor', 'rules', '10-hex.mdc'),
        '---\nalwaysApply: false\nglobs: src/**\n---\nDomain code does not import adapters.\n'
      );
      writeSessions(
        dir,
        healthySessionEvents('sess-healthy-33333333', {
          input_tokens: 302000,
          output_tokens: 3300,
          cache_read_input_tokens: 252000,
          cache_creation_input_tokens: 0,
        })
      );
      const result = buildOptimizeData({ cwd: dir, root: dir });
      assert.match(result.advice.bottlenecks[0].title, /prompt volume per turn/i);
      assert.match(result.prompt, /alwaysApply: true/);
      assert.match(result.prompt, /alwaysApply: false, globs: src\/\*\*/);
      assert.match(result.prompt, /Existing Cursor rules total: \*\*2\*\* files/);
      assert.match(result.prompt, /Local Cursor rules total/);
      assert.match(result.prompt, /conversation history and tool output/);
      assert.match(result.prompt, /driven mainly by session length/);
      assert.match(result.prompt, /Split long tasks or start a new chat/);
      assert.doesNotMatch(result.prompt, /Shorten or scope the existing `.cursor\/rules` files first/);
      assert.doesNotMatch(result.prompt, /existing Cursor rules named above/);
      assert.match(result.prompt, /Exploration before first Write/);
    } finally {
      rmTemp(dir);
    }
  });

  it('aggregates re-read impact and labels hottest files by count vs impact', () => {
    const dir = makeTempWorkspace('tokenprof-reread-aggregate-');
    try {
      const sessionId = 'sess-reread-77777777';
      const events = [];
      for (let i = 0; i < 9; i += 1) {
        events.push({
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: sessionId,
          ts: `2026-03-08T10:00:${String(i).padStart(2, '0')}.000Z`,
          model: 'grok-4',
          tool: 'Read',
          path: 'src/small-hot.ts',
          content_chars: 400,
        });
      }
      for (let i = 0; i < 5; i += 1) {
        events.push({
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: sessionId,
          ts: `2026-03-08T10:01:${String(i).padStart(2, '0')}.000Z`,
          model: 'grok-4',
          tool: 'Read',
          path: 'src/large-hot.ts',
          content_chars: 20000,
        });
      }
      events.push({
        adapter: 'cursor',
        event: 'postToolUse',
        type: 'tool',
        session_id: sessionId,
        ts: '2026-03-08T10:02:00.000Z',
        model: 'grok-4',
        tool: 'Write',
        path: 'src/large-hot.ts',
        content_chars: 80,
      });
      events.push({
        adapter: 'cursor',
        event: 'stop',
        type: 'stop',
        session_id: sessionId,
        ts: '2026-03-08T10:03:00.000Z',
        model: 'grok-4',
        models: ['grok-4'],
        metrics: {
          input_tokens: 40000,
          output_tokens: 800,
          cache_read_input_tokens: 10000,
          cache_creation_input_tokens: 0,
        },
      });
      writeSessions(dir, events);
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      const advice = adviseFromSessions([analysis]);
      const reread = advice.bottlenecks.find((item) => /re-read/i.test(item.title));
      assert.ok(reread);
      assert.match(reread.evidence, /highest estimated re-read impact/);
      assert.match(reread.evidence, /2 hot file\(s\) detected/);
      assert.match(reread.evidence, /Hottest by read count: "src\/small-hot.ts"(?: \[source\])? ×9/);

      const prompt = buildOptimizePrompt([analysis], { repo: 'demo' });
      assert.match(prompt, /Hottest re-read by count: `src\/small-hot.ts` × \*\*9\*\*/);
      assert.match(prompt, /Highest-impact re-read: `src\/large-hot.ts`/);
    } finally {
      rmTemp(dir);
    }
  });
});

describe('optimize verdict re-read floor', () => {
  it('does not treat a single hottest read as a re-read driver', () => {
    assert.equal(
      hottestRereadCount({
        hottest_files: [{ path: 'src/a.ts', read_count: 1 }],
      }),
      0
    );
    assert.equal(
      hottestRereadCount({
        hottest_files: [{ path: 'src/a.ts', read_count: 3 }],
      }),
      3
    );
  });
});

describe('advise classifies re-read files', () => {
  it('does not treat lockfile or contract re-reads as split targets', () => {
    const dir = makeTempWorkspace('tokenprof-advise-classify-');
    try {
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lock\n'.repeat(900));
      fs.writeFileSync(path.join(dir, 'openapi.json'), '{"ok":true}\n'.repeat(900));
      fs.writeFileSync(path.join(dir, 'MIGRATION.md'), 'migrate\n'.repeat(432));
      const events = [];
      for (const sessionId of ['sess-a', 'sess-b']) {
        for (let i = 0; i < 3; i++) {
          events.push({
            adapter: 'cursor',
            event: 'postToolUse',
            type: 'tool',
            session_id: sessionId,
            ts: `2026-03-05T10:00:0${i}.000Z`,
            tool: 'Read',
            path: 'pnpm-lock.yaml',
          });
          events.push({
            adapter: 'cursor',
            event: 'postToolUse',
            type: 'tool',
            session_id: sessionId,
            ts: `2026-03-05T10:01:0${i}.000Z`,
            tool: 'Read',
            path: 'openapi.json',
          });
        }
        events.push({
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: sessionId,
          ts: '2026-03-05T10:02:00.000Z',
          tool: 'Write',
          path: 'src/app.ts',
        });
        events.push({
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: sessionId,
          ts: '2026-03-05T10:02:01.000Z',
          tool: 'Write',
          path: 'src/app.ts',
        });
      }
      writeSessions(dir, events);
      const sessions = groupSessions(readEvents(dir));
      const analyses = sessions.map((session) => analyzeSession(session, { workspaceRoot: dir }));
      const advice = adviseFromSessions(analyses);
      const hot = advice.bottlenecks.find((b) => /re-read/i.test(b.title));
      assert.ok(hot, 'expected a re-read bottleneck');
      assert.match(hot.evidence, /pnpm-lock\.yaml|openapi\.json/);
      assert.match(hot.evidence, /\[lockfile|\[contract/);
      assert.match(hot.experiment, /never split them/);
      assert.match(hot.experiment, /confirm before ignoring/);
      assert.match(hot.experiment, /Do not chase an audit score/);
      assert.doesNotMatch(hot.experiment, /Split large files into focused modules/);
      assert.ok(!analyses.some((analysis) =>
        (analysis.hottest_files || []).some((file) => file.path === 'src/app.ts' && file.read_count >= 2)
      ));

      const prompt = buildOptimizePrompt(analyses, { repo: 'fixture', advice });
      assert.match(prompt, /pnpm-lock\.yaml/);
      assert.match(prompt, /\[lockfile; ignore; never split\]/);
      assert.match(prompt, /\[contract; Grep\/jq\/offset; confirm before ignore\]/);
    } finally {
      rmTemp(dir);
    }
  });
});
