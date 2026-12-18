'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { formatCost } = require('../src/lib/pricing');
const {
  formatCompare,
  formatCompareDelta,
  formatComparePct,
  formatDelta,
  formatRelativePctSuffix,
  isPercentageMetricLabel,
  relativePctChange,
} = require('../src/lib/format');
const { compareSessions } = require('../src/lib/analyze');

describe('formatCost sign placement', () => {
  it('places minus before $ for negative amounts', () => {
    assert.equal(formatCost(-0.403), '-$0.4030');
    assert.equal(formatCost(-0.063), '-$0.0630');
    assert.equal(formatCost(-0.005), '-$0.005000');
  });

  it('keeps positive and zero currency formatting', () => {
    assert.equal(formatCost(0.403), '$0.4030');
    assert.equal(formatCost(1.5245), '$1.5245');
    assert.equal(formatCost(0), '$0.000000');
  });
});

describe('relativePctChange / formatRelativePctSuffix', () => {
  it('computes positive, negative, and zero relative changes', () => {
    assert.equal(relativePctChange(1.5245, 1.1217), -26.4);
    assert.equal(relativePctChange(1.1217, 1.5245), 35.9);
    assert.equal(relativePctChange(100, 100), 0);
    assert.equal(relativePctChange(89, 87), -2.2);
    assert.equal(relativePctChange(5, 3), -40);
  });

  it('returns null when baseline A === 0 (omit relative %)', () => {
    assert.equal(relativePctChange(0, 10), null);
    assert.equal(relativePctChange(0, 0), null);
    assert.equal(formatRelativePctSuffix(0, 10), '');
    assert.equal(formatRelativePctSuffix(0, 0), '');
  });

  it('formats signed parenthetical suffixes', () => {
    assert.equal(formatRelativePctSuffix(1.5245, 1.1217), ' (-26.4%)');
    assert.equal(formatRelativePctSuffix(1.1217, 1.5245), ' (+35.9%)');
    assert.equal(formatRelativePctSuffix(100, 100), ' (0%)');
    assert.equal(formatRelativePctSuffix(1_550_000, 1_044_000), ' (-32.6%)');
  });
});

describe('isPercentageMetricLabel', () => {
  it('detects percentage metrics so relative % is not duplicated', () => {
    assert.equal(isPercentageMetricLabel('Cache-read share %'), true);
    assert.equal(isPercentageMetricLabel('Cache-hit %'), true);
    assert.equal(isPercentageMetricLabel('Exploration %'), true);
    assert.equal(isPercentageMetricLabel('Estimated cost (USD)'), false);
    assert.equal(isPercentageMetricLabel('Input tokens'), false);
    assert.equal(isPercentageMetricLabel('Tool calls'), false);
  });
});

describe('formatCompareDelta / formatComparePct', () => {
  function costRow(a, b) {
    const delta = b - a;
    return {
      metric: 'Estimated cost (USD)',
      a: formatCost(a),
      b: formatCost(b),
      a_raw: a,
      b_raw: b,
      delta: formatCost(delta),
      delta_raw: delta,
      pct_change: relativePctChange(a, b) ?? (b === 0 ? 0 : 100),
    };
  }

  function tokenRow(a, b) {
    const delta = b - a;
    return {
      metric: 'Input tokens',
      a,
      b,
      a_raw: a,
      b_raw: b,
      delta,
      delta_raw: delta,
      pct_change: relativePctChange(a, b) ?? (b === 0 ? 0 : 100),
    };
  }

  function countRow(label, a, b) {
    const delta = b - a;
    return {
      metric: label,
      a,
      b,
      a_raw: a,
      b_raw: b,
      delta,
      delta_raw: delta,
      pct_change: relativePctChange(a, b) ?? (b === 0 ? 0 : 100),
    };
  }

  function pctRow(a, b) {
    const delta = b - a;
    return {
      metric: 'Cache-read share %',
      a,
      b,
      a_raw: a,
      b_raw: b,
      delta,
      delta_raw: delta,
      pct_change: relativePctChange(a, b) ?? (b === 0 ? 0 : 100),
    };
  }

  it('formats negative cost delta with -$ and relative %', () => {
    const row = costRow(1.5245, 1.1217);
    assert.equal(formatCompareDelta(row), '-$0.4028 (-26.4%)');
    assert.equal(formatComparePct(row), '-26.4%');
  });

  it('formats positive cost delta with +$ and relative %', () => {
    const row = costRow(1.1217, 1.5245);
    assert.equal(formatCompareDelta(row), '+$0.4028 (+35.9%)');
    assert.equal(formatComparePct(row), '+35.9%');
  });

  it('formats token and count deltas with relative %', () => {
    assert.equal(formatCompareDelta(tokenRow(1_550_000, 1_044_000)), '-506k (-32.6%)');
    assert.equal(formatCompareDelta(countRow('Total tool calls', 89, 87)), '-2 (-2.2%)');
    assert.equal(formatCompareDelta(countRow('Waste count', 5, 3)), '-2 (-40%)');
    assert.equal(formatCompareDelta(countRow('Total tool calls', 87, 89)), '+2 (+2.3%)');
  });

  it('omits relative % when A === 0', () => {
    const cost = costRow(0, 0.5);
    assert.equal(formatCompareDelta(cost), '+$0.5000');
    assert.equal(formatComparePct(cost), '—');

    const tokens = tokenRow(0, 1000);
    assert.equal(formatCompareDelta(tokens), '+1.0k');
    assert.equal(formatComparePct(tokens), '—');

    const zeroBoth = countRow('Total tool calls', 0, 0);
    assert.equal(formatCompareDelta(zeroBoth), '0');
    assert.equal(formatComparePct(zeroBoth), '—');
  });

  it('keeps percentage metrics without a second relative %', () => {
    const row = pctRow(97.5, 80);
    assert.equal(formatCompareDelta(row), '-17.5');
    assert.equal(formatComparePct(row), '—');
    assert.equal(formatRelativePctSuffix(97.5, 80), ' (-17.9%)'); // helper still works
    // But compare formatters must not append it for % metrics:
    assert.doesNotMatch(formatCompareDelta(row), /\(-17/);
  });

  it('formatDelta does not invert currency sign', () => {
    assert.equal(formatDelta(-0.403, formatCost(-0.403)), '-$0.4030');
    assert.equal(formatDelta(0.403, formatCost(0.403)), '+$0.4030');
    assert.doesNotMatch(formatDelta(-0.403, formatCost(-0.403)), /^\$\-/);
  });
});

describe('compareSessions + formatCompare integration', () => {
  it('keeps JSON keys and includes pct_change; terminal embeds relative %', () => {
    const a = {
      session_id: 'sess-a',
      models: ['claude'],
      estimated_cost: 1.5245,
      metrics: {
        input_tokens: 1_550_000,
        uncached_input_tokens: 100_000,
        cache_read_input_tokens: 1_450_000,
        cache_read_share_pct: 93.5,
        output_tokens: 10_000,
      },
      total_tool_calls: 89,
      tools: { Read: 10, Grep: 5, Write: 3, Shell: 2 },
      exploration: { before_first_write: 5 },
      largest_shell_output: 1000,
      duration_ms: 5000,
    };
    const b = {
      session_id: 'sess-b',
      models: ['claude'],
      estimated_cost: 1.1217,
      metrics: {
        input_tokens: 1_044_000,
        uncached_input_tokens: 50_000,
        cache_read_input_tokens: 994_000,
        cache_read_share_pct: 95.2,
        output_tokens: 8_000,
      },
      total_tool_calls: 87,
      tools: { Read: 8, Grep: 4, Write: 2, Shell: 1 },
      exploration: { before_first_write: 3 },
      largest_shell_output: 800,
      duration_ms: 4000,
    };

    const comparison = compareSessions(a, b);
    const cost = comparison.rows.find((r) => /cost/i.test(r.metric));
    assert.ok(cost);
    assert.equal(typeof cost.pct_change, 'number');
    assert.equal(typeof cost.a_raw, 'number');
    assert.equal(typeof cost.b_raw, 'number');
    assert.equal(typeof cost.delta_raw, 'number');
    assert.ok('delta' in cost);

    const json = JSON.parse(formatCompare(comparison, { json: true }));
    assert.ok(json.rows.some((r) => r.metric === cost.metric));
    assert.equal(typeof json.rows[0].pct_change, 'number');

    const term = formatCompare(comparison);
    assert.match(term, /-\$0\.4028 \(-26\.4%\)/);
    assert.match(term, /-506k \(-32\.6%\)/);
    assert.match(term, /-2 \(-2\.2%\)/);
    // Percentage metric: absolute pp delta only, no relative suffix in Δ; % column is —
    assert.match(term, /Cache-read share %/);
    assert.doesNotMatch(term, /Cache-read share %[^\n]*\(\+/);
    assert.doesNotMatch(term, /Cache-read share %[^\n]*\(-/);
  });

  it('omits relative % in terminal when A cost is 0', () => {
    const a = {
      session_id: 'sess-a',
      models: [],
      estimated_cost: 0,
      metrics: {
        input_tokens: 0,
        uncached_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_read_share_pct: 0,
        output_tokens: 0,
      },
      total_tool_calls: 0,
      tools: {},
      exploration: { before_first_write: 0 },
      largest_shell_output: 0,
      duration_ms: 0,
    };
    const b = {
      ...a,
      session_id: 'sess-b',
      estimated_cost: 0.5,
      metrics: { ...a.metrics, input_tokens: 1000 },
      total_tool_calls: 2,
    };
    const comparison = compareSessions(a, b);
    const term = formatCompare(comparison);
    const costLine = term.split('\n').find((l) => /Estimated cost/.test(l));
    assert.ok(costLine);
    assert.match(costLine, /\+\$0\.5000/);
    assert.doesNotMatch(costLine, /\(\+/);
    assert.match(costLine, /—/);

    const inputLine = term.split('\n').find((l) => /Input tokens/.test(l));
    assert.ok(inputLine);
    assert.doesNotMatch(inputLine, /\(\+/);
  });
});

describe('dashboard compare relative % (source contract)', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '../src/ui/dashboard.html'),
    'utf8'
  );

  it('defines relative % helpers and uses them for non-pct metrics only', () => {
    assert.match(html, /function relativePctChange\(/);
    assert.match(html, /function formatRelativePctSuffix\(/);
    assert.match(html, /if \(a === 0\) return null/);
    assert.match(html, /if \(fmt !== 'pct'\) \{\s*deltaDisplay \+= formatRelativePctSuffix/);
  });

  it('places currency minus before $', () => {
    assert.match(html, /var sign = v < 0 \? '-' : ''/);
    assert.match(html, /return sign \+ '\$' \+ abs\.toFixed\(4\)/);
  });

  it('keeps exact token tooltips on A/B and delta badge', () => {
    assert.match(html, /function tokenTip\(/);
    assert.match(html, /fmt === 'tokens'\s*\?\s*' title="'/);
  });
});
