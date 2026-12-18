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
      remainingSteps: 4,
      model: 'claude-sonnet-4',
    });
    assert.equal(impact.injected_tokens, 3000);
    assert.equal(impact.est_replay_tokens, 12_000);
    assert.equal(impact.est_total_tokens, 15_000);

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
      remainingStepsAfterFirstExtra: 3,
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
      estimateContextReplayImpact({ injectedTokens: 0, remainingSteps: 10, model: 'x' }),
      null
    );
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
  });
});
