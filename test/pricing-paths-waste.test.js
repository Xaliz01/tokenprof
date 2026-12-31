'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  makeTempWorkspace,
  rmTemp,
  runCli,
  writeSessions,
  sampleSessionEvents,
} = require('./helpers');
const {
  estimateCost,
  resolveBillableTokens,
  cacheReadSharePercent,
  lookupPricing,
} = require('../src/lib/pricing');
const { toRepoRelativePath } = require('../src/lib/workspace');
const { analyzeSession, adviseFromSessions, collectTokenMetrics } = require('../src/lib/analyze');
const { groupSessions } = require('../src/lib/storage');
const {
  charsToTokens,
  estimateContextReplayImpact,
  estimateRereadImpact,
  formatImpactSuffix,
  groupToolCallsIntoTurns,
  remainingTurnsAfter,
  buildSessionCaps,
  capImpactToSession,
  boundImpactsToSession,
  FALLBACK_BATCH_FACTOR,
} = require('../src/lib/waste-impact');

describe('billable tokens / cost (Cursor inclusive input)', () => {
  it('splits Cursor-style inclusive input without double-counting cache_read', () => {
    // Real-world stop hook shape: input already includes cache_read.
    const metrics = {
      input_tokens: 5_096_822,
      cache_read_input_tokens: 4_968_576,
      cache_creation_input_tokens: 0,
      output_tokens: 37_888,
    };

    const billed = resolveBillableTokens(metrics);
    assert.equal(billed.input_inclusive_of_cache, true);
    assert.equal(billed.uncached_input_tokens, 5_096_822 - 4_968_576); // ~128k
    assert.equal(billed.cache_read_input_tokens, 4_968_576);

    const share = cacheReadSharePercent(metrics);
    assert.ok(share > 97 && share < 98, `expected ~97.5% cache hit, got ${share}`);

    const pricing = lookupPricing('claude-sonnet-4');
    const cost = estimateCost(metrics, 'claude-sonnet-4');

    // Uncached at input rate + cache_read at cacheRead rate + output — NOT full input×input.
    const expected =
      (billed.uncached_input_tokens * pricing.input) / 1e6 +
      (metrics.output_tokens * pricing.output) / 1e6 +
      (metrics.cache_read_input_tokens * pricing.cacheRead) / 1e6;
    assert.equal(cost, Math.round(expected * 1e6) / 1e6);

    const naiveDoubleCount =
      (metrics.input_tokens * pricing.input) / 1e6 +
      (metrics.output_tokens * pricing.output) / 1e6 +
      (metrics.cache_read_input_tokens * pricing.cacheRead) / 1e6;
    assert.ok(cost < naiveDoubleCount / 2, 'fixed cost should be far below double-counted cost');
  });

  it('keeps additive semantics when cache_read exceeds input (legacy records)', () => {
    const metrics = {
      input_tokens: 20_000,
      cache_read_input_tokens: 80_000,
      cache_creation_input_tokens: 5_000,
      output_tokens: 3_000,
    };
    const billed = resolveBillableTokens(metrics);
    assert.equal(billed.input_inclusive_of_cache, false);
    assert.equal(billed.uncached_input_tokens, 20_000);
    assert.equal(cacheReadSharePercent(metrics), 80);
  });

  it('prices current Grok and Composer ids from the Cursor list, not legacy family rates', () => {
    assert.deepEqual(
      {
        input: lookupPricing('grok-4.7').input,
        output: lookupPricing('Grok 4.7').output,
        cacheRead: lookupPricing('grok-4.7').cacheRead,
      },
      { input: 2, output: 6, cacheRead: 0.5 }
    );
    assert.equal(lookupPricing('grok-4.7-fast').input, 4);
    assert.equal(lookupPricing('Grok 4.7 (Fast)').output, 12);
    assert.equal(lookupPricing('composer-2.5').input, 0.5);
    assert.equal(lookupPricing('Composer 2.5 Fast').input, 3);
    assert.equal(lookupPricing('claude-opus-5.5').input, 4);
    assert.equal(lookupPricing('claude-sonnet-4').input, 3);
    assert.equal(lookupPricing('grok-4').input, 3);
  });

  it('recomputes cost retroactively from recorded JSONL stop metrics', () => {
    const dir = makeTempWorkspace('tokenprof-retro-');
    try {
      const events = [
        {
          adapter: 'cursor',
          event: 'stop',
          type: 'stop',
          session_id: 'sess-cursor-inclusive',
          ts: '2026-05-01T12:00:00.000Z',
          model: 'claude-sonnet-4',
          models: ['claude-sonnet-4'],
          // Stale estimated_cost that double-counted — analysis must ignore it.
          estimated_cost: 999,
          metrics: {
            input_tokens: 5096822,
            output_tokens: 37888,
            cache_read_input_tokens: 4968576,
            cache_creation_input_tokens: 0,
          },
        },
      ];
      writeSessions(dir, events);
      const result = runCli(['inspect', 'sess-cursor-inclusive', '--json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);
      assert.equal(data.metrics.uncached_input_tokens, 128246);
      assert.ok(data.metrics.cache_read_share_pct > 97);
      assert.ok(data.estimated_cost < 10, `expected modest cost, got ${data.estimated_cost}`);
      assert.notEqual(data.estimated_cost, 999);
    } finally {
      rmTemp(dir);
    }
  });

  it('collectTokenMetrics exposes uncached + cache-hit share', () => {
    const session = {
      session_id: 's',
      models: ['claude-sonnet-4'],
      events: [
        {
          type: 'stop',
          model: 'claude-sonnet-4',
          metrics: {
            input_tokens: 1000,
            cache_read_input_tokens: 800,
            cache_creation_input_tokens: 50,
            output_tokens: 10,
          },
        },
      ],
    };
    const m = collectTokenMetrics(session);
    assert.equal(m.uncached_input_tokens, 150); // 1000 - 800 - 50
    assert.equal(m.cache_read_share_pct, Math.round((800 / (150 + 800)) * 1000) / 10);
  });
});

describe('repo-relative path display', () => {
  it('formats absolute paths inside the workspace as repo-relative', () => {
    const root = '/Users/dev/project';
    assert.equal(toRepoRelativePath('/Users/dev/project/src/foo.ts', root), 'src/foo.ts');
    assert.equal(toRepoRelativePath('/Users/dev/project/packages/a/b.ts', root), 'packages/a/b.ts');
    assert.equal(toRepoRelativePath('/Users/dev/project', root), '.');
  });

  it('preserves paths outside the workspace root', () => {
    const root = '/Users/dev/project';
    assert.equal(toRepoRelativePath('/etc/hosts', root), '/etc/hosts');
    assert.equal(toRepoRelativePath('/Users/dev/other/file.ts', root), '/Users/dev/other/file.ts');
  });

  it('normalizes already-relative paths', () => {
    assert.equal(toRepoRelativePath('./src/foo.ts', '/tmp/ws'), 'src/foo.ts');
    assert.equal(toRepoRelativePath('src/foo.ts', '/tmp/ws'), 'src/foo.ts');
  });

  it('inspect/report/advise print repo-relative paths for absolute recorded events', () => {
    const dir = makeTempWorkspace('tokenprof-relpath-');
    try {
      const absWidget = path.join(dir, 'packages', 'acme-core', 'src', 'widget.ts');
      fs.mkdirSync(path.dirname(absWidget), { recursive: true });
      fs.writeFileSync(absWidget, 'export const x = 1;\n'.repeat(50), 'utf8');

      const events = sampleSessionEvents().map((e) => {
        if (e.path === 'packages/acme-core/src/widget.ts') {
          return { ...e, path: absWidget };
        }
        return e;
      });
      writeSessions(dir, events);

      const inspect = runCli(['inspect', 'sess-alpha', '--md'], { cwd: dir });
      assert.equal(inspect.status, 0, inspect.stderr);
      assert.ok(
        inspect.stdout.includes('packages/acme-core/src/widget.ts'),
        'expected repo-relative path in inspect'
      );
      assert.ok(!inspect.stdout.includes(absWidget), 'must not print absolute workspace path');

      const report = runCli(['report', '--md'], { cwd: dir });
      assert.equal(report.status, 0, report.stderr);
      if (report.stdout.includes('widget')) {
        assert.ok(!report.stdout.includes(absWidget));
      }

      const advise = runCli(['advise', '--md'], { cwd: dir });
      assert.equal(advise.status, 0, advise.stderr);
      assert.ok(!advise.stdout.includes(absWidget));
    } finally {
      rmTemp(dir);
    }
  });

  it('redact stays leak-free with absolute paths relativized first', () => {
    const dir = makeTempWorkspace('tokenprof-rel-redact-');
    try {
      const absWidget = path.join(dir, 'packages', 'acme-core', 'src', 'widget.ts');
      fs.mkdirSync(path.dirname(absWidget), { recursive: true });
      fs.writeFileSync(absWidget, 'hello', 'utf8');

      const events = sampleSessionEvents().map((e) => {
        if (e.path && e.path.includes('widget.ts')) return { ...e, path: absWidget };
        return e;
      });
      writeSessions(dir, events);

      const result = runCli(['inspect', 'sess-alpha', '--redact', '--md'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!result.stdout.includes(absWidget));
      assert.ok(!result.stdout.includes('packages/acme-core'));
      assert.ok(!result.stdout.includes(dir));
      assert.match(result.stdout, /area-\d+\/file-[a-z]/);
    } finally {
      rmTemp(dir);
    }
  });
});

describe('waste impact estimates', () => {
  it('estimates shell injection + cache-read replay tokens and cost', () => {
    const injected = charsToTokens(12_000); // 3000 tokens
    assert.equal(injected, 3000);

    const impact = estimateContextReplayImpact({
      injectedTokens: injected,
      remainingTurns: 4,
      model: 'claude-sonnet-4',
    });
    assert.equal(impact.injected_tokens, 3000);
    assert.equal(impact.est_replay_tokens, 12_000);
    assert.equal(impact.est_total_tokens, 15_000);
    assert.equal(impact.remaining_turns, 4);

    const pricing = lookupPricing('claude-sonnet-4');
    const expected =
      (3000 * pricing.input) / 1e6 + (12_000 * pricing.cacheRead) / 1e6;
    assert.equal(impact.est_cost, Math.round(expected * 1e6) / 1e6);
    assert.match(formatImpactSuffix(impact), /est\. ~/);
  });

  it('estimates re-read impact from (reads-1)×file_tokens', () => {
    const impact = estimateRereadImpact({
      readCount: 7,
      fileTokens: 1000,
      remainingTurnsAfterFirstExtra: 3,
      model: 'claude-sonnet-4',
    });
    assert.equal(impact.extra_reads, 6);
    assert.equal(impact.injected_tokens, 6000);
    assert.equal(impact.est_replay_tokens, 18_000);
    assert.ok(impact.est_cost > 0);
  });

  it('returns null when size is unavailable (no fabricated numbers)', () => {
    assert.equal(
      estimateRereadImpact({ readCount: 5, fileTokens: 0, model: 'claude-sonnet-4' }),
      null
    );
    assert.equal(
      estimateContextReplayImpact({ injectedTokens: 0, remainingTurns: 10, model: 'x' }),
      null
    );
  });

  it('groups parallel tool calls into LLM turns by start-time window', () => {
    const base = Date.parse('2026-06-01T12:00:00.000Z');
    // Turn 0: 5 parallel reads within 2s; Turn 1: after a 5s gap; Turn 2: another gap
    const timestamps = [
      new Date(base).toISOString(),
      new Date(base + 100).toISOString(),
      new Date(base + 200).toISOString(),
      new Date(base + 300).toISOString(),
      new Date(base + 400).toISOString(),
      new Date(base + 5000).toISOString(),
      new Date(base + 5100).toISOString(),
      new Date(base + 12000).toISOString(),
    ];
    const turns = groupToolCallsIntoTurns(timestamps);
    assert.equal(turns.usedTimestamps, true);
    assert.equal(turns.totalTurns, 3);
    assert.deepEqual(turns.turnIndexByCall, [0, 0, 0, 0, 0, 1, 1, 2]);
    assert.equal(remainingTurnsAfter(0, 3), 2);
    assert.equal(remainingTurnsAfter(1, 3), 1);
    assert.equal(remainingTurnsAfter(2, 3), 0);
  });

  it('falls back to batch factor when timestamps are missing', () => {
    const timestamps = Array(12).fill(null);
    const turns = groupToolCallsIntoTurns(timestamps);
    assert.equal(turns.usedTimestamps, false);
    assert.equal(turns.totalTurns, Math.ceil(12 / FALLBACK_BATCH_FACTOR));
    assert.equal(turns.turnIndexByCall[0], 0);
    assert.equal(turns.turnIndexByCall[5], 1);
    assert.equal(turns.turnIndexByCall[11], 2);
  });

  it('caps individual impact to session totals', () => {
    const raw = estimateRereadImpact({
      readCount: 10,
      fileTokens: 50_000,
      remainingTurnsAfterFirstExtra: 100,
      model: 'claude-sonnet-4',
    });
    assert.ok(raw.est_total_tokens > 5_000_000);

    const caps = buildSessionCaps({
      input_tokens: 5_100_000,
      cache_read_input_tokens: 4_900_000,
      estimated_cost: 4.68,
    });
    const capped = capImpactToSession(raw, caps);
    assert.ok(capped.est_total_tokens <= caps.totalTokens);
    assert.ok(capped.est_replay_tokens <= caps.cacheReadTokens);
    assert.ok(capped.est_cost <= caps.totalCost);
  });

  it('scales aggregate category impacts so the sum never exceeds session totals', () => {
    const caps = buildSessionCaps({
      input_tokens: 100_000,
      cache_read_input_tokens: 80_000,
      estimated_cost: 1.0,
    });
    const items = [
      {
        impact: estimateRereadImpact({
          readCount: 5,
          fileTokens: 20_000,
          remainingTurnsAfterFirstExtra: 10,
          model: 'claude-sonnet-4',
        }),
      },
      {
        impact: estimateRereadImpact({
          readCount: 4,
          fileTokens: 15_000,
          remainingTurnsAfterFirstExtra: 8,
          model: 'claude-sonnet-4',
        }),
      },
    ];
    const before0 = items[0].impact.est_cost;
    const before1 = items[1].impact.est_cost;
    boundImpactsToSession(items, caps);

    const sumTokens = items.reduce((s, i) => s + i.impact.est_total_tokens, 0);
    const sumCost = items.reduce((s, i) => s + i.impact.est_cost, 0);
    assert.ok(sumTokens <= caps.totalTokens + 1); // allow rounding
    assert.ok(sumCost <= caps.totalCost + 1e-6);
    // Relative ranking preserved
    assert.equal(items[0].impact.est_cost >= items[1].impact.est_cost, before0 >= before1);
  });

  it('large re-read in a multi-tool session never exceeds session actual totals', () => {
    const dir = makeTempWorkspace('tokenprof-waste-cap-');
    try {
      const sessionId = 'sess-big-reread';
      const model = 'claude-sonnet-4';
      const base = Date.parse('2026-07-01T10:00:00.000Z');
      const events = [];

      // Turn 0: 6 parallel Read/Grep calls (within 2s) — first full read of a huge file
      for (let i = 0; i < 6; i += 1) {
        events.push({
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: sessionId,
          ts: new Date(base + i * 50).toISOString(),
          model,
          tool: i % 2 === 0 ? 'Read' : 'Grep',
          path: i % 2 === 0 ? 'src/huge-module.ts' : 'src',
          pattern: i % 2 === 0 ? undefined : 'export',
          content_chars: i % 2 === 0 ? 120_000 : undefined,
        });
      }

      // Many more turns of parallel batches that re-read the same huge file
      // (old estimator: remaining_tool_calls ≈ 180 would explode impact).
      let t = base + 10_000;
      for (let turn = 0; turn < 30; turn += 1) {
        for (let j = 0; j < 6; j += 1) {
          events.push({
            adapter: 'cursor',
            event: 'postToolUse',
            type: 'tool',
            session_id: sessionId,
            ts: new Date(t + j * 40).toISOString(),
            model,
            tool: j === 0 ? 'Read' : 'Grep',
            path: j === 0 ? 'src/huge-module.ts' : 'src',
            pattern: j === 0 ? undefined : `pat-${turn}-${j}`,
            content_chars: j === 0 ? 120_000 : undefined,
          });
        }
        t += 10_000;
      }

      events.push({
        adapter: 'cursor',
        event: 'stop',
        type: 'stop',
        session_id: sessionId,
        ts: new Date(t).toISOString(),
        model,
        models: [model],
        metrics: {
          input_tokens: 5_100_000,
          output_tokens: 37_000,
          cache_read_input_tokens: 4_950_000,
          cache_creation_input_tokens: 0,
        },
      });

      writeSessions(dir, events);
      const result = runCli(['inspect', sessionId, '--json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);

      assert.ok(data.total_tool_calls >= 180, `expected many tool calls, got ${data.total_tool_calls}`);
      assert.ok(data.total_llm_turns < data.total_tool_calls, 'turns should be fewer than raw tool calls');
      assert.ok(data.total_llm_turns <= 40, `expected ~31 turns, got ${data.total_llm_turns}`);

      const sessionTokens = data.metrics.input_tokens;
      const sessionCost = data.estimated_cost;
      assert.ok(sessionTokens > 0);
      assert.ok(sessionCost > 0);

      const hot = data.hottest_files.find((f) => f.path.includes('huge-module'));
      assert.ok(hot, 'expected huge-module in hottest files');
      assert.ok(hot.impact, 'expected impact for re-read file');
      assert.ok(
        hot.impact.est_total_tokens <= sessionTokens,
        `re-read est tokens ${hot.impact.est_total_tokens} must not exceed session ${sessionTokens}`
      );
      assert.ok(
        hot.impact.est_cost <= sessionCost,
        `re-read est cost ${hot.impact.est_cost} must not exceed session ${sessionCost}`
      );
      if (data.metrics.cache_read_input_tokens > 0) {
        assert.ok(hot.impact.est_replay_tokens <= data.metrics.cache_read_input_tokens);
      }

      const rereadWaste = data.waste_signals.find((w) => w.type === 'repeated_reads');
      if (rereadWaste && rereadWaste.impact) {
        assert.ok(rereadWaste.impact.est_total_tokens <= sessionTokens);
        assert.ok(rereadWaste.impact.est_cost <= sessionCost);
      }

      // Aggregate of all hottest-file impacts also stays under session totals.
      const sumTokens = data.hottest_files
        .filter((f) => f.impact)
        .reduce((s, f) => s + f.impact.est_total_tokens, 0);
      const sumCost = data.hottest_files
        .filter((f) => f.impact)
        .reduce((s, f) => s + f.impact.est_cost, 0);
      assert.ok(sumTokens <= sessionTokens);
      assert.ok(sumCost <= sessionCost);
    } finally {
      rmTemp(dir);
    }
  });

  it('inspect attaches est. impact to verbose shell and waste signals', () => {
    const dir = makeTempWorkspace('tokenprof-waste-');
    try {
      writeSessions(dir, sampleSessionEvents());
      const result = runCli(['inspect', 'sess-alpha', '--json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);

      const shell = data.verbose_shell[0];
      assert.ok(shell.impact, 'verbose shell should include impact');
      assert.ok(shell.impact.injected_tokens > 0);
      assert.ok(shell.impact.est_cost > 0);
      assert.ok(shell.impact.est_cost_fmt.startsWith('$'));

      const hot = data.hottest_files.find((f) => f.path.includes('widget'));
      assert.ok(hot);
      assert.ok(hot.impact, 're-read file with content_chars should have impact');
      assert.equal(hot.file_tokens, charsToTokens(4000));

      const shellWaste = data.waste_signals.find((w) => w.type === 'large_shell_output');
      assert.ok(shellWaste);
      assert.match(shellWaste.message, /est\. ~/);
      assert.ok(shellWaste.impact);

      const md = runCli(['inspect', 'sess-alpha', '--md'], { cwd: dir });
      assert.match(md.stdout, /est\. ~/);
      assert.match(md.stdout, /Est\. impact/);
    } finally {
      rmTemp(dir);
    }
  });

  it('advise evidence includes est. impact and sorts by estimated cost when present', () => {
    const dir = makeTempWorkspace('tokenprof-advise-impact-');
    try {
      writeSessions(dir, sampleSessionEvents());
      const result = runCli(['advise', '--json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);
      assert.ok(data.bottlenecks.length >= 1);

      const noisy = data.bottlenecks.find((b) => /shell|Noisy/i.test(b.title));
      if (noisy) {
        assert.match(noisy.evidence, /est\. ~/);
        assert.ok(noisy.impact);
      }

      // When multiple bottlenecks have impact, higher est_cost should rank first.
      const withImpact = data.bottlenecks.filter((b) => b.impact && b.impact.est_cost != null);
      for (let i = 1; i < withImpact.length; i += 1) {
        assert.ok(withImpact[i - 1].impact.est_cost >= withImpact[i].impact.est_cost);
      }
    } finally {
      rmTemp(dir);
    }
  });

  it('analyzeSession waste signals sort by impact', () => {
    const events = sampleSessionEvents();
    const session = groupSessions(events)[0];
    const analysis = analyzeSession(session, { workspaceRoot: '/tmp' });
    const withImpact = analysis.waste_signals.filter((s) => s.impact);
    assert.ok(withImpact.length >= 1);
    for (let i = 1; i < analysis.waste_signals.length; i += 1) {
      const prev = analysis.waste_signals[i - 1].impact?.est_cost ?? -1;
      const cur = analysis.waste_signals[i].impact?.est_cost ?? -1;
      assert.ok(prev >= cur);
    }

    const advice = adviseFromSessions([analysis]);
    assert.ok(typeof advice.cache_read_share_pct === 'number');
    assert.ok(Array.isArray(advice.bottlenecks[0].session_ids));
    assert.ok(advice.bottlenecks[0].session_ids.includes(analysis.session_id));
  });
});
