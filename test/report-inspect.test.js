'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  makeTempWorkspace,
  rmTemp,
  runCli,
  writeSessions,
  sampleSessionEvents,
  sampleSessionB,
} = require('./helpers');

describe('CLI version and help', () => {
  it('prints the package version', () => {
    const result = runCli(['--version']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), require('../package.json').version);
    assert.equal(require('../package.json').version, '2.1.5');
  });

  it('help lists profiler commands and omits optimize', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tokenprof report/);
    assert.match(result.stdout, /tokenprof inspect/);
    assert.match(result.stdout, /tokenprof compare/);
    assert.match(result.stdout, /tokenprof advise/);
    assert.match(result.stdout, /tokenprof audit/);
    assert.match(result.stdout, /tokenprof ui/);
    assert.match(result.stdout, /--mode personal\|team/);
    assert.match(result.stdout, /--yes/);
    assert.doesNotMatch(result.stdout, /optimize/);
    assert.doesNotMatch(result.stdout, /--session <id>/);
    assert.doesNotMatch(result.stdout, /--check-rule/);
    assert.doesNotMatch(result.stdout, /--verdict/);
  });

  it('rejects the removed optimize command', () => {
    const result = runCli(['optimize']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown command "optimize"/);
  });
});

describe('report / inspect / compare / advise', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-report-');
    // Name the temp workspace like a proprietary repo for redact leakage tests
    // (basename of dir is random; we also embed proprietary strings in events)
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('report lists recent sessions as terminal table', () => {
    const result = runCli(['report', '--last', '5'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Session/);
    assert.match(result.stdout, /sess-alpha/);
    assert.match(result.stdout, /sess-beta/);
    assert.match(result.stdout, /Cost/);
  });

  it('report --json and --md', () => {
    const json = runCli(['report', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.ok(Array.isArray(parsed.sessions));
    assert.ok(parsed.sessions.length >= 2);

    const md = runCli(['report', '--md'], { cwd: dir });
    assert.equal(md.status, 0, md.stderr);
    assert.match(md.stdout, /## tokenprof report/);
    assert.match(md.stdout, /\|/);
  });

  it('inspect defaults to most recent session', () => {
    const result = runCli(['inspect', '--json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.session_id, 'sess-beta-22222222');
    assert.ok(data.exploration);
    assert.ok(Array.isArray(data.hottest_files));
    assert.ok(Array.isArray(data.verbose_shell));
    assert.ok(Array.isArray(data.waste_signals));
  });

  it('inspect supports session id prefix and autopsy fields', () => {
    const result = runCli(['inspect', 'sess-alpha', '--json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.session_id, 'sess-alpha-11111111');
    assert.ok(data.exploration.before_first_write >= 1);
    assert.ok(data.tools.Read >= 1);
    assert.ok(data.tools.Grep >= 1);
    assert.ok(data.tools.Write >= 1);
    assert.ok(data.tools.Shell >= 1);
    assert.ok(data.hottest_files.some((f) => f.path.includes('widget.ts')));
    assert.ok(data.verbose_shell[0].max_output_chars >= 15000);
    assert.ok(data.metrics.input_tokens > 0);
  });

  it('inspect --md renders markdown autopsy', () => {
    const result = runCli(['inspect', 'sess-alpha', '--md'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Session inspect/);
    assert.match(result.stdout, /Exploration vs Execution/);
    assert.match(result.stdout, /hottest files/i);
  });

  it('compare shows deltas and percentage changes', () => {
    const result = runCli(['compare', 'sess-alpha', 'sess-beta', '--json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.session_a, 'sess-alpha-11111111');
    assert.equal(data.session_b, 'sess-beta-22222222');
    assert.ok(data.rows.length >= 8);
    const cost = data.rows.find((r) => /cost/i.test(r.metric));
    assert.ok(cost);
    assert.equal(typeof cost.pct_change, 'number');

    const md = runCli(['compare', 'sess-alpha', 'sess-beta', '--md'], { cwd: dir });
    assert.equal(md.status, 0, md.stderr);
    assert.match(md.stdout, /Compare/);
    assert.match(md.stdout, /\| Metric/);
  });

  it('advise returns quantified bottlenecks', () => {
    const result = runCli(['advise', '--last', '10', '--json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.ok(data.sessions_analyzed >= 2);
    assert.ok(Array.isArray(data.bottlenecks));
    assert.ok(data.bottlenecks.length >= 1);
    assert.ok(data.bottlenecks.length <= 4);
    assert.ok(data.bottlenecks[0].title);
    assert.ok(data.bottlenecks[0].evidence);
    assert.ok(data.bottlenecks[0].experiment);
  });

  it('advise --md is paste-ready', () => {
    const result = runCli(['advise', '--md'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tokenprof advise/);
    assert.match(result.stdout, /Evidence/);
  });
});

describe('--redact leakage guards', () => {
  let dir;
  const secrets = [
    'AcmeCorpSecretWidget',
    'internalBillingPipeline',
    'packages/acme-core/src/widget.ts',
    'packages/acme-core/src/helper.ts',
    'npm test -- packages/acme-core',
  ];

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-redact-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  function assertNoLeak(output, label, { expectTokens = true } = {}) {
    for (const secret of secrets) {
      assert.ok(
        !output.includes(secret),
        `${label} leaked secret: ${secret}\n---\n${output.slice(0, 800)}`
      );
    }
    if (expectTokens) {
      assert.ok(
        /area-\d+|file-[a-z]|shell:|pattern-\d+/i.test(output),
        `${label} missing redacted tokens`
      );
    }
  }

  it('report --redact never leaks proprietary strings', () => {
    const result = runCli(['report', '--redact', '--md'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assertNoLeak(result.stdout, 'report');
  });

  it('inspect --redact never leaks paths, greps, or shell commands', () => {
    const result = runCli(['inspect', 'sess-alpha', '--redact', '--md'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assertNoLeak(result.stdout, 'inspect');

    const json = runCli(['inspect', 'sess-alpha', '--redact', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr);
    assertNoLeak(json.stdout, 'inspect-json');
    const data = JSON.parse(json.stdout);
    assert.ok(data.hottest_files[0].path.startsWith('area-'));
    assert.ok(data.verbose_shell[0].command.startsWith('shell:'));
  });

  it('compare --redact and advise --redact never leak', () => {
    const compare = runCli(['compare', 'sess-alpha', 'sess-beta', '--redact', '--md'], { cwd: dir });
    assert.equal(compare.status, 0, compare.stderr);
    // Compare tables are numeric; still must not leak secrets.
    assertNoLeak(compare.stdout, 'compare', { expectTokens: false });

    const advise = runCli(['advise', '--redact', '--md'], { cwd: dir });
    assert.equal(advise.status, 0, advise.stderr);
    assertNoLeak(advise.stdout, 'advise', { expectTokens: false });
    // When hot-file advice is present it must use redacted paths only.
    if (/Hot files|re-read/i.test(advise.stdout)) {
      assert.match(advise.stdout, /area-\d+\/file-[a-z]/);
    }
  });

  it('redaction preserves extensions and directory grouping', () => {
    const result = runCli(['inspect', 'sess-alpha', '--redact', '--json'], { cwd: dir });
    const data = JSON.parse(result.stdout);
    const paths = data.hottest_files.map((f) => f.path);
    assert.ok(paths.some((p) => p.endsWith('.ts')));
    const areas = new Set(paths.map((p) => p.split('/')[0]));
    assert.ok(areas.size >= 1);
  });
});
