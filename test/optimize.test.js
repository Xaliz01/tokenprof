'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  makeTempWorkspace,
  rmTemp,
  writeSessions,
  sampleSessionEvents,
  sampleSessionB,
  runCli,
} = require('./helpers');
const {
  buildOptimizePrompt,
  buildOptimizeResult,
  buildOptimizeData,
  collectOffenders,
  formatOptimize,
} = require('../src/lib/optimize');
const { analyzeSession } = require('../src/lib/analyze');
const { groupSessions, readEvents } = require('../src/lib/storage');
const { parseArgs } = require('../src/cli');
const { startUiServer } = require('../src/commands/ui');

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      })
      .on('error', reject);
  });
}

describe('parseArgs --session / --copy', () => {
  it('parses --session and --copy for optimize', () => {
    const args = parseArgs(['--session', 'sess-alpha', '--copy', '--last', '3']);
    assert.equal(args.session, 'sess-alpha');
    assert.equal(args.copy, true);
    assert.equal(args.last, 3);
  });
});

describe('optimize prompt generation', () => {
  let dir;
  let analyses;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-optimize-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
    const sessions = groupSessions(readEvents(dir));
    analyses = sessions.map((s) => analyzeSession(s, { workspaceRoot: dir }));
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('builds a Markdown prompt with instructions, metrics, advise, and offenders', () => {
    const prompt = buildOptimizePrompt(analyses);
    assert.match(prompt, /# tokenprof optimization brief/);
    assert.match(prompt, /## Your task/);
    assert.match(prompt, /\.cursor\/rules/);
    assert.match(prompt, /tokenprof compare/);
    assert.match(prompt, /## Scope/);
    assert.match(prompt, /## Top waste drivers/);
    assert.match(prompt, /## Required action/);
    assert.match(prompt, /## Concrete offenders/);
    assert.match(prompt, /## How to close the loop/);
    assert.match(prompt, /English only/);
    assert.match(prompt, /reusable/);
    assert.match(prompt, /examples.*waste patterns/i);
    assert.match(prompt, /project-specific conventions/);
    assert.match(prompt, /alwaysApply: false/);
    assert.match(prompt, /alwaysApply: true/);
    assert.match(prompt, /globs/);
    assert.match(prompt, /multi-root workspace/);
    assert.match(prompt, /command that runs/);
    assert.match(prompt, /Do \*\*not\*\* restate defaults/);
    assert.doesNotMatch(prompt, /write outputs to files/i);
    assert.ok(prompt.length < 12_000, 'prompt should stay compact');
  });

  it('includes the repository name when provided', () => {
    const prompt = buildOptimizePrompt(analyses, { repo: 'subscriptions' });
    assert.match(prompt, /Repository: `subscriptions`/);
  });

  it('scopes a single-session prompt', () => {
    const one = analyses.filter((a) => /alpha/i.test(a.session_id));
    assert.ok(one.length === 1);
    const prompt = buildOptimizePrompt(one, { sessionId: one[0].session_id });
    assert.match(prompt, /Target session/);
    assert.match(prompt, new RegExp(one[0].session_id));
    assert.match(prompt, /reusable English rule/);
    assert.doesNotMatch(prompt, /\| Session \| Cost \|/);
  });

  it('handles empty / no-waste sessions without throwing', () => {
    const emptyPrompt = buildOptimizePrompt([]);
    assert.match(emptyPrompt, /No session data found/);
    assert.match(emptyPrompt, /tokenprof init/);

    const clean = {
      session_id: 'sess-clean',
      models: ['claude-sonnet-4'],
      estimated_cost: 0.01,
      estimated_cost_fmt: '$0.0100',
      metrics: {
        input_tokens: 100,
        uncached_input_tokens: 100,
        cache_read_input_tokens: 0,
        output_tokens: 50,
        cache_read_share_pct: 0,
      },
      total_tool_calls: 2,
      tools: { Read: 1, Write: 1 },
      exploration: { before_first_write: 1, after_first_write: 0, before_pct: 100 },
      hottest_files: [],
      verbose_shell: [],
      waste_signals: [],
      grep_count: 0,
      largest_shell_output: 0,
    };
    const prompt = buildOptimizePrompt([clean]);
    assert.match(prompt, /no new rule is needed/i);
    assert.match(prompt, /_No concrete file\/shell offenders/);
    assert.doesNotMatch(prompt, /High cache-read share/);
  });

  it('deduplicates offenders and sorts by impact', () => {
    const offenders = collectOffenders(analyses);
    assert.ok(Array.isArray(offenders));
    const keys = offenders.map((o) => o.key);
    assert.equal(keys.length, new Set(keys).size);
  });

  it('JSON result keeps prompt and structured fields', () => {
    const result = buildOptimizeResult(analyses);
    assert.equal(typeof result.prompt, 'string');
    assert.ok(result.sessions_analyzed >= 2);
    assert.ok(result.metrics);
    assert.ok(result.advice);
    assert.ok(Array.isArray(result.offenders));
    const json = formatOptimize(result, { json: true });
    const parsed = JSON.parse(json);
    assert.equal(parsed.sessions_analyzed, result.sessions_analyzed);
    assert.ok(parsed.prompt.includes('tokenprof optimization brief'));
  });
});

describe('tokenprof optimize CLI', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-optimize-cli-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('prints a Markdown prompt for recent sessions', () => {
    const result = runCli(['optimize'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tokenprof optimization brief/);
    assert.match(result.stdout, /Top waste drivers/);
    assert.match(result.stdout, new RegExp(`Repository: \`${path.basename(dir)}\``));
    assert.match(result.stdout, /Filter noisy commands at the source/);
  });

  it('supports --session scoping', () => {
    const result = runCli(['optimize', '--session', 'sess-alpha'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Target session/);
    assert.match(result.stdout, /sess-alpha-11111111/);
  });

  it('supports positional session id', () => {
    const result = runCli(['optimize', 'sess-beta'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /sess-beta-22222222/);
  });

  it('redacts proprietary paths and commands', () => {
    const result = runCli(['optimize', '--redact'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /AcmeCorpSecretWidget/);
    assert.doesNotMatch(result.stdout, /packages\/acme-core/);
    assert.doesNotMatch(result.stdout, /internalBillingPipeline/);
    assert.match(result.stdout, /Repository: `repo`/);
    assert.doesNotMatch(result.stdout, new RegExp(path.basename(dir)));
  });

  it('writes default -o path under .tokenprof/reports/', () => {
    const result = runCli(['optimize', '-o'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote optimize output to /);
    const reportsDir = path.join(dir, '.tokenprof', 'reports');
    assert.ok(fs.existsSync(reportsDir));
    const files = fs.readdirSync(reportsDir).filter((f) => f.startsWith('optimize-') && f.endsWith('.md'));
    assert.equal(files.length, 1);
    const body = fs.readFileSync(path.join(reportsDir, files[0]), 'utf8');
    assert.match(body, /tokenprof optimization brief/);
  });

  it('writes explicit --out path', () => {
    const outPath = path.join(dir, 'out', 'brief.md');
    const result = runCli(['optimize', '--out', outPath], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(outPath));
    assert.match(fs.readFileSync(outPath, 'utf8'), /## Your task/);
  });

  it('supports --json', () => {
    const result = runCli(['optimize', '--json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.ok(data.prompt);
    assert.ok(data.metrics);
    assert.ok(Array.isArray(data.advice.bottlenecks));
  });

  it('errors on unknown session', () => {
    const result = runCli(['optimize', '--session', 'missing-xyz'], { cwd: dir });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Session not found/);
  });

  it('handles empty workspace', () => {
    const empty = makeTempWorkspace('tokenprof-optimize-empty-');
    try {
      const result = runCli(['optimize'], { cwd: empty });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /No session data found/);
    } finally {
      rmTemp(empty);
    }
  });

  it('lists optimize in --help', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /tokenprof optimize/);
    assert.match(result.stdout, /--copy/);
    assert.match(result.stdout, /--session/);
    assert.match(result.stdout, /--check-rule/);
    assert.match(result.stdout, /--verdict/);
  });
});

describe('GET /api/optimize', () => {
  let dir;
  let started;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-optimize-ui-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(async () => {
    if (started) {
      await started.close();
      started = null;
    }
    rmTemp(dir);
  });

  it('returns a prompt for recent sessions', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    const res = await httpGet(`${started.url}/api/optimize`);
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.ok(data.prompt.includes('tokenprof optimization brief'));
    assert.ok(data.sessions_analyzed >= 2);
    assert.equal(data.session_id, null);
    assert.match(data.prompt, /Repository:/);
    assert.match(data.prompt, /globs/);
  });

  it('scopes with ?session= and respects --redact lock', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
      redact: true,
    });
    const res = await httpGet(`${started.url}/api/optimize?session=sess-alpha&redact=0`);
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.redact, true);
    assert.equal(data.redact_locked, true);
    assert.match(data.session_id, /sess-alpha/);
    assert.doesNotMatch(data.prompt, /AcmeCorpSecretWidget/);
    assert.doesNotMatch(data.prompt, /packages\/acme-core/);
  });

  it('returns 404 for unknown session', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    const res = await httpGet(`${started.url}/api/optimize?session=nope`);
    assert.equal(res.status, 404);
    const data = JSON.parse(res.body);
    assert.match(data.error, /Session not found/);
  });

  it('dashboard HTML includes optimize copy controls', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '../src/ui/dashboard.html'),
      'utf8'
    );
    assert.match(html, /id="optimizeCopyBtn"/);
    assert.match(html, /Copy optimization prompt/);
    assert.match(html, /sessionOptimizeBtn/);
    assert.match(html, /\/api\/optimize/);
    assert.match(html, /function copyOptimizePrompt/);
    assert.match(html, /Copied!/);
  });
});

describe('buildOptimizeData', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-optimize-data-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('loads from workspace and applies --last', () => {
    const all = buildOptimizeData({ cwd: dir, root: dir, last: 10 });
    assert.ok(all.sessions_analyzed >= 2);
    const one = buildOptimizeData({ cwd: dir, root: dir, last: 1 });
    assert.equal(one.sessions_analyzed, 1);
  });
});
