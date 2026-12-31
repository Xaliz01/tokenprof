'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, writeSessions, sampleSessionB } = require('./helpers');
const { analyzeSession, adviseFromSessions, detectWasteSignals } = require('../src/lib/analyze');
const { groupSessions, readEvents } = require('../src/lib/storage');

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
      path: 'src/app/port.ts',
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
      path: 'src/app',
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-04T10:00:03.000Z',
      model: 'grok-4',
      tool: 'Read',
      path: 'src/app/use-case.ts',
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
      path: '/tmp/other-repo/docs/guide.md',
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
      path: 'src/app/use-case.ts',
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

describe('advise from measured sessions', () => {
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
      assert.match(advice.bottlenecks[0].experiment, /tokenprof compare/);
      assert.doesNotMatch(advice.bottlenecks.map((b) => b.title).join('\n'), /cache-read share/i);
      assert.doesNotMatch(advice.bottlenecks.map((b) => b.title).join('\n'), /exploration/i);
      assert.doesNotMatch(JSON.stringify(advice), /save tokens|token savings|rewritten prompt/i);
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
      assert.match(promptDriver.experiment, /tokenprof inspect/);
      assert.match(promptDriver.experiment, /tokenprof compare/);
      assert.doesNotMatch(promptDriver.experiment, /save tokens|rewritten prompt/i);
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
      const outside = analysis.hottest_files.find((f) => /guide\.md/.test(f.path));
      assert.ok(outside);
      assert.equal(outside.read_count, 1);
      assert.equal(outside.outside_repo, true);

      const advice = adviseFromSessions([analysis]);
      assert.equal(
        advice.bottlenecks.some((item) => /re-read/i.test(item.title)),
        false
      );
    } finally {
      rmTemp(dir);
    }
  });

  it('still flags repeated in-repo reads and noisy shell output', () => {
    const dir = makeTempWorkspace('tokenprof-real-waste-');
    try {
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
      assert.match(reread.experiment, /tokenprof compare/);
    } finally {
      rmTemp(dir);
    }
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
      assert.match(hot.experiment, /tokenprof compare/);
      assert.doesNotMatch(hot.experiment, /Split large files into focused modules/);
      assert.ok(!analyses.some((analysis) =>
        (analysis.hottest_files || []).some((file) => file.path === 'src/app.ts' && file.read_count >= 2)
      ));
    } finally {
      rmTemp(dir);
    }
  });
});
