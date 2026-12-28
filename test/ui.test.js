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
const { startUiServer } = require('../src/commands/ui');
const { formatCompactTokens, formatTokenSummary } = require('../src/lib/format');
const { getAnnotation, readAnnotations } = require('../src/lib/annotations');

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

function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const parsed = new URL(url);
    const opts = {
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    };
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('formatCompactTokens / formatTokenSummary', () => {
  it('formats millions, thousands, and small ints crisply', () => {
    assert.equal(formatCompactTokens(5_096_822), '5.10M');
    assert.equal(formatCompactTokens(4_968_576), '4.97M');
    assert.equal(formatCompactTokens(128_246), '128k');
    assert.equal(formatCompactTokens(37_888), '37.9k');
    assert.equal(formatCompactTokens(20_000), '20.0k');
    assert.equal(formatCompactTokens(420), '420');
  });

  it('formats large waste impact token counts for UI (1.93M, 458k)', () => {
    // Matches dashboard formatImpact / CLI formatImpactCell compact display.
    assert.equal(formatCompactTokens(1_931_916), '1.93M');
    assert.equal(formatCompactTokens(458_352), '458k');
    assert.equal(formatCompactTokens(151_000), '151k');
  });

  it('dashboard formatImpact uses compact tokens (not raw integers)', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '../src/ui/dashboard.html'),
      'utf8'
    );
    const impactFn = html.match(/function formatImpact\(impact\) \{[\s\S]*?\n  \}/);
    assert.ok(impactFn, 'formatImpact helper present in dashboard.html');
    assert.match(impactFn[0], /formatCompactTokens/);
    assert.doesNotMatch(impactFn[0], /Math\.round\(impact\.est_total_tokens\) \+ ' tokens'/);
    assert.match(impactFn[0], /tokenTip/);
  });

  it('builds scannable inspect token summary (cache write only when > 0)', () => {
    const line = formatTokenSummary({
      input_tokens: 5_096_822,
      uncached_input_tokens: 128_246,
      cache_read_input_tokens: 4_968_576,
      cache_creation_input_tokens: 0,
      output_tokens: 37_888,
      cache_read_share_pct: 97.5,
    });
    assert.equal(
      line,
      'Tokens: 5.10M in (128k uncached · 4.97M cache read) · 37.9k out (97.5% cache hit)'
    );

    const withWrite = formatTokenSummary({
      input_tokens: 20_000,
      uncached_input_tokens: 20_000,
      cache_read_input_tokens: 80_000,
      cache_creation_input_tokens: 5_000,
      output_tokens: 3_000,
      cache_read_share_pct: 80,
    });
    assert.match(withWrite, /5\.0k cache write/);
    assert.match(withWrite, /20\.0k in/);
    assert.doesNotMatch(line, /cache write/);
  });
});

describe('tokenprof ui', () => {
  let dir;
  let started;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-ui-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(async () => {
    if (started) {
      await started.close();
      started = null;
    }
    rmTemp(dir);
  });

  it('serves dashboard HTML on port 0 with no external script/link CDNs', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    assert.ok(started.port > 0);
    assert.equal(started.host, '127.0.0.1');
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const res = await httpGet(started.url + '/');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.match(res.body, /tokenprof/);
    assert.match(res.body, /<script>/);
    assert.doesNotMatch(res.body, /<script[^>]+src=["']https?:\/\//i);
    assert.doesNotMatch(res.body, /<link[^>]+href=["']https?:\/\//i);
    assert.doesNotMatch(res.body, /fonts\.googleapis|cdn\.|unpkg\.|jsdelivr/i);
    assert.match(res.body, /id="adviseSession"/);
    assert.match(res.body, /All sessions/);
    assert.match(res.body, /advise_by_session/);
    assert.match(res.body, /function renderTurns/);
    assert.match(res.body, /function renderSubagents/);
    assert.match(res.body, /function compareEstimateRows/);
    assert.match(res.body, /function metric\(/);
    assert.match(res.body, /Subagent cost estimate/);
    assert.match(res.body, /function renderActorWasteDetail/);
    assert.match(res.body, /Re-reads/);
    assert.match(res.body, /id="filterTask"/);
    assert.match(res.body, /All tasks/);
    assert.match(res.body, /Session cost/);
    assert.match(res.body, /Parent agent/);
    assert.match(res.body, /Parent input tokens/);
    assert.match(res.body, /Parent tool calls/);
    assert.match(res.body, /Subagent tool calls/);
    assert.match(res.body, /Subagents started/);
    assert.match(res.body, /Subagent conversations are folded into the parent/);
    assert.match(res.body, /panel-header">Turns/);
    assert.match(res.body, /Before and after the first write/);
    assert.match(res.body, /compare-summary/);
    assert.match(res.body, /id="tabOptimize"/);
    assert.match(res.body, /id="viewOptimize"/);
    assert.match(res.body, /function renderOptimize/);
    assert.match(res.body, /id="tabAudit"/);
    assert.match(res.body, /id="viewAudit"/);
    assert.match(res.body, /kpi-label">Readiness score/);
    assert.match(res.body, /kpi-label">Fixed tokens\/turn/);
    assert.match(res.body, /Copy audit prompt/);
    assert.match(res.body, /\/api\/verdict/);
    assert.match(res.body, /toLocaleString/);
    assert.match(res.body, /function displaySignalMessage/);
    assert.match(res.body, /displaySignalMessage\(s\.message/);
    assert.match(res.body, /id="appVersion"/);
    assert.match(res.body, /Running tokenprof version/);
  });

  it('GET /api/data returns sessions, details, and advise', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    const res = await httpGet(started.url + '/api/data');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.empty, false);
    assert.equal(data.version, require('../package.json').version);
    assert.ok(Array.isArray(data.sessions));
    assert.ok(data.sessions.length >= 2);
    assert.ok(data.details['sess-alpha-11111111']);
    assert.ok(data.details['sess-alpha-11111111'].exploration);
    assert.ok(Array.isArray(data.details['sess-alpha-11111111'].hottest_files));
    assert.ok(Array.isArray(data.details['sess-alpha-11111111'].verbose_shell));
    assert.ok(Array.isArray(data.details['sess-alpha-11111111'].waste_signals));
    assert.ok(Array.isArray(data.details['sess-alpha-11111111'].turns));
    assert.equal(typeof data.details['sess-alpha-11111111'].total_llm_turns, 'number');
    assert.ok(data.advise);
    assert.ok(Array.isArray(data.advise.bottlenecks));
    assert.ok(data.advise_by_session);
    assert.ok(data.advise_by_session['sess-alpha-11111111']);
    assert.ok(Array.isArray(data.advise_by_session['sess-alpha-11111111'].bottlenecks));
    assert.equal(data.advise_by_session['sess-alpha-11111111'].sessions_analyzed, 1);
    assert.ok(
      (data.advise.bottlenecks || []).every((b) => Array.isArray(b.session_ids)),
      'aggregate advise bottlenecks list concerned sessions'
    );
    assert.ok(data.overview.total_sessions >= 2);
    assert.ok(data.sessions.every((session) => session.subagents && Array.isArray(session.subagents.children)));
    assert.equal(data.sessions[0].outcome.marked, false);
    assert.ok(data.loop);
    assert.ok(data.loop.conventions);
    assert.ok(Array.isArray(data.loop.rule_checks));
    assert.ok(data.loop.bench);
    assert.ok(Array.isArray(data.loop.bench.tasks));
    // Raw integers preserved in JSON API
    assert.equal(typeof data.details['sess-alpha-11111111'].metrics.input_tokens, 'number');
    assert.ok(data.details['sess-alpha-11111111'].metrics.input_tokens > 1000);
  });

  it('GET /api/data?redact=1 anonymizes paths and commands', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    const res = await httpGet(started.url + '/api/data?redact=1');
    const data = JSON.parse(res.body);
    assert.equal(data.redact, true);
    assert.equal(data.repo, 'repo');
    const detail = data.details['sess-alpha-11111111'];
    assert.ok(detail.hottest_files[0].path.startsWith('area-'));
    assert.ok(detail.verbose_shell[0].command.startsWith('shell:'));
    const blob = JSON.stringify(data);
    assert.ok(!blob.includes('packages/acme-core/src/widget.ts'));
    assert.ok(!blob.includes('AcmeCorpSecretWidget'));
    assert.ok(!blob.includes('npm test -- packages/acme-core'));
    assert.ok(data.loop);
    assert.ok(!JSON.stringify(data.loop).includes('npm test -- packages/acme-core'));
  });

  it('server --redact locks redaction even when ?redact=0', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
      redact: true,
    });
    const res = await httpGet(started.url + '/api/data?redact=0');
    const data = JSON.parse(res.body);
    assert.equal(data.redact, true);
    assert.equal(data.redact_locked, true);
    const blob = JSON.stringify(data);
    assert.ok(!blob.includes('packages/acme-core'));
    assert.ok(!blob.includes('AcmeCorpSecretWidget'));
    assert.ok(!blob.includes('npm test -- packages/acme-core'));
    assert.ok(!blob.includes('internalBillingPipeline'));
  });

  it('empty sessions show empty-state payload', async () => {
    const emptyDir = makeTempWorkspace('tokenprof-ui-empty-');
    try {
      const emptyStarted = await startUiServer({
        port: 0,
        portExplicit: true,
        root: emptyDir,
        cwd: emptyDir,
      });
      try {
        const res = await httpGet(emptyStarted.url + '/api/data');
        const data = JSON.parse(res.body);
        assert.equal(data.empty, true);
        assert.equal(data.sessions.length, 0);
        assert.ok(data.advise);
      } finally {
        await emptyStarted.close();
      }
    } finally {
      rmTemp(emptyDir);
    }
  });

  it('folds subagent conversations into parent sessions for the dashboard', async () => {
    const foldDir = makeTempWorkspace('tokenprof-ui-fold-');
    writeSessions(foldDir, [
      {
        session_id: 'parent-ui',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'src/a.ts',
        ts: '2026-03-01T10:00:00.000Z',
      },
      {
        session_id: 'parent-ui',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'task-ui',
        subagent_type: 'explore',
        task: 'Explore UI',
        ts: '2026-03-01T10:00:02.000Z',
      },
      {
        session_id: 'child-ui',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Grep',
        pattern: 'login',
        ts: '2026-03-01T10:00:04.000Z',
      },
      {
        session_id: 'parent-ui',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'task-ui',
        subagent_type: 'explore',
        child_conversation_id: 'child-ui',
        task: 'Explore UI',
        status: 'completed',
        ts: '2026-03-01T10:00:08.000Z',
      },
    ]);
    let foldStarted;
    try {
      foldStarted = await startUiServer({
        port: 0,
        portExplicit: true,
        root: foldDir,
        cwd: foldDir,
      });
      const res = await httpGet(foldStarted.url + '/api/data');
      const data = JSON.parse(res.body);
      assert.equal(data.sessions.length, 1);
      assert.equal(data.sessions[0].session_id, 'parent-ui');
      assert.equal(data.sessions[0].subagents.started, 1);
      assert.equal(data.sessions[0].subagents.subagent_tool_calls, 1);
      assert.equal(data.details['parent-ui'].subagents.children.length, 1);
      assert.equal(data.details['parent-ui'].subagents.parent.tool_calls, 1);
      assert.equal(data.details['parent-ui'].subagents.children[0].tool_calls, 1);
      assert.equal(data.details['parent-ui'].subagents.children[0].grep_count, 1);
      assert.ok(Array.isArray(data.details['parent-ui'].subagents.children[0].waste_signals));
      assert.equal(data.details['child-ui'], undefined);
    } finally {
      if (foldStarted) await foldStarted.close();
      rmTemp(foldDir);
    }
  });

  it('supports --file override for sessions JSONL', async () => {
    const custom = path.join(dir, 'custom-sessions.jsonl');
    const fs = require('node:fs');
    fs.writeFileSync(
      custom,
      sampleSessionB()
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
      file: custom,
    });
    const res = await httpGet(started.url + '/api/data');
    const data = JSON.parse(res.body);
    assert.equal(data.sessions.length, 1);
    assert.equal(data.sessions[0].session_id, 'sess-beta-22222222');
  });

  it('GET /api/verdict is invalid until both sessions are marked successful', async () => {
    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    const unmarked = await httpGet(
      started.url + '/api/verdict?before=sess-alpha-11111111&after=sess-beta-22222222'
    );
    assert.equal(unmarked.status, 200);
    const verdict = JSON.parse(unmarked.body);
    assert.equal(verdict.status, 'invalid');
    assert.ok(verdict.reasons.length >= 1);

    const missing = await httpGet(started.url + '/api/verdict?before=sess-alpha-11111111');
    assert.equal(missing.status, 400);
  });

  it('dashboard loop reports project commands, rule checks, and a success-gated gain', async () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'ui-loop-demo',
        packageManager: 'pnpm@9.0.0',
        scripts: { test: 'jest' },
      })
    );
    fs.mkdirSync(path.join(dir, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.cursor', 'rules', 'token-hygiene.mdc'),
      [
        '---',
        'alwaysApply: true',
        '---',
        'Run `pnpm test -- --testPathPattern=<file> --silent` while iterating.',
        '',
      ].join('\n')
    );
    const { setAnnotation } = require('../src/lib/annotations');
    setAnnotation(dir, 'sess-alpha-11111111', { task_id: 'widget', success: true });
    setAnnotation(dir, 'sess-beta-22222222', { task_id: 'widget', success: true });

    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    const dataRes = await httpGet(started.url + '/api/data');
    const data = JSON.parse(dataRes.body);
    assert.equal(data.sessions.find((s) => s.session_id === 'sess-alpha-11111111').outcome.success, true);
    assert.equal(data.loop.conventions.package_manager, 'pnpm');
    assert.ok(data.loop.conventions.commands.some((cmd) => cmd.invoke === 'pnpm test'));
    assert.equal(data.loop.rule_checks.length, 1);
    assert.equal(data.loop.rule_checks[0].ok, true);

    const verdictRes = await httpGet(
      started.url + '/api/verdict?before=sess-alpha-11111111&after=sess-beta-22222222&task=widget'
    );
    assert.equal(verdictRes.status, 200);
    const verdict = JSON.parse(verdictRes.body);
    assert.equal(verdict.status, 'gain');
    assert.equal(verdict.before.success, true);
    assert.equal(verdict.after.success, true);
  });

  it('help lists the ui command', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tokenprof ui/);
    assert.match(result.stdout, /--port/);
    assert.match(result.stdout, /--no-open/);
  });
});

describe('inspect/report/compare compact token display', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-fmt-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('inspect terminal uses compact token summary (not in= raw)', () => {
    const result = runCli(['inspect', 'sess-alpha'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Tokens: .+ in \(.+ uncached · .+ cache read/);
    assert.doesNotMatch(result.stdout, /Tokens: in=\d+/);
    assert.match(result.stdout, /cache hit\)/);
  });

  it('inspect --md uses compact tokens; --json keeps raw integers', () => {
    const md = runCli(['inspect', 'sess-alpha', '--md'], { cwd: dir });
    assert.equal(md.status, 0, md.stderr);
    assert.match(md.stdout, /Tokens: .+ in \(/);
    assert.doesNotMatch(md.stdout, /in=\d+ uncached=/);

    const json = runCli(['inspect', 'sess-alpha', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr);
    const data = JSON.parse(json.stdout);
    assert.equal(data.metrics.input_tokens, 20000);
    assert.equal(data.metrics.cache_read_input_tokens, 80000);
  });

  it('report tables use compact token cells', () => {
    const result = runCli(['report'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\b20\.0k\b/);
    assert.match(result.stdout, /\b80\.0k\b/);
    assert.doesNotMatch(result.stdout, /\b20000\b/);
  });

  it('compare terminal/md compact token metrics; json keeps raw a_raw', () => {
    const term = runCli(['compare', 'sess-alpha', 'sess-beta'], { cwd: dir });
    assert.equal(term.status, 0, term.stderr);
    assert.match(term.stdout, /Input tokens/);
    assert.match(term.stdout, /\b20\.0k\b/);
    assert.match(term.stdout, /\b5\.0k\b/);

    const json = runCli(['compare', 'sess-alpha', 'sess-beta', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr);
    const data = JSON.parse(json.stdout);
    const inputRow = data.rows.find((r) => /Input tokens/i.test(r.metric));
    assert.ok(inputRow);
    assert.equal(inputRow.a_raw, 20000);
    assert.equal(inputRow.b_raw, 5000);
  });
});

describe('tokenprof ui — session approve & tag API', () => {
  let dir;
  let started;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-ui-approve-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(async () => {
    if (started) {
      await started.close();
      started = null;
    }
    rmTemp(dir);
  });

  it('POST /api/sessions/:id/approve sets success=true and persists', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: true });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.session_id, 'sess-alpha-11111111');
    assert.equal(body.success, true);

    const annotation = getAnnotation(dir, 'sess-alpha-11111111');
    assert.equal(annotation.success, true);
    assert.equal(annotation.source, 'ui');
  });

  it('POST /api/sessions/:id/approve sets success=false (fail)', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: false });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.success, false);
  });

  it('POST /api/sessions/:id/approve with null clears approval', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: true });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: null });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.success, null);
  });

  it('POST /api/sessions/:id/approve with task_id persists it', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', {
      approved: true,
      task_id: 'fix-login',
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.task_id, 'fix-login');

    const annotation = getAnnotation(dir, 'sess-alpha-11111111');
    assert.equal(annotation.task_id, 'fix-login');
  });

  it('POST /api/sessions/:id/approve returns 400 for invalid body', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: 'yes' });
    assert.equal(res.status, 400);
    const body = JSON.parse(res.body);
    assert.match(body.error, /approved/);
  });

  it('POST /api/sessions/:id/approve returns 404 for unknown session', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/nonexistent-session/approve', { approved: true });
    assert.equal(res.status, 404);
  });

  it('POST /api/sessions/:id/tags sets tags', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', {
      tags: ['baseline', 'v1'],
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tags, ['baseline', 'v1']);

    const annotation = getAnnotation(dir, 'sess-alpha-11111111');
    assert.deepEqual(annotation.tags, ['baseline', 'v1']);
  });

  it('POST /api/sessions/:id/tags add/remove incrementally', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', { tags: ['baseline', 'v1'] });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', {
      add: ['v2'],
      remove: ['v1'],
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tags, ['baseline', 'v2']);
  });

  it('POST /api/sessions/:id/tags returns 400 for invalid body', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', { wrong: true });
    assert.equal(res.status, 400);
  });

  it('POST /api/sessions/:id/tags deduplicates tags', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', {
      tags: ['baseline', 'baseline', 'v1'],
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tags, ['baseline', 'v1']);
  });

  it('POST returns 404 for unknown route', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/unknown', {});
    assert.equal(res.status, 404);
  });

  it('POST returns 400 for invalid session id characters', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpPost(started.url + '/api/sessions/' + encodeURIComponent('sess<script>') + '/approve', { approved: true });
    assert.equal(res.status, 400);
    const body = JSON.parse(res.body);
    assert.match(body.error, /Invalid session id/);
  });

  it('GET /api/data includes tags in outcome', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: true });
    await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', { tags: ['baseline'] });
    const res = await httpGet(started.url + '/api/data');
    const data = JSON.parse(res.body);
    const session = data.sessions.find((s) => s.session_id === 'sess-alpha-11111111');
    assert.ok(session);
    assert.equal(session.outcome.success, true);
    assert.deepEqual(session.outcome.tags, ['baseline']);
  });

  it('approve and tags survive server restart', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: true, task_id: 'widget' });
    await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', { tags: ['stable'] });
    await started.close();
    started = null;

    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpGet(started.url + '/api/data');
    const data = JSON.parse(res.body);
    const session = data.sessions.find((s) => s.session_id === 'sess-alpha-11111111');
    assert.equal(session.outcome.success, true);
    assert.equal(session.outcome.task_id, 'widget');
    assert.deepEqual(session.outcome.tags, ['stable']);
  });
});

describe('tokenprof ui — --redact blocks mutations', () => {
  let dir;
  let started;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-ui-redact-mut-');
    writeSessions(dir, [...sampleSessionEvents()]);
  });

  afterEach(async () => {
    if (started) {
      await started.close();
      started = null;
    }
    rmTemp(dir);
  });

  it('POST /api/sessions/:id/approve returns 403 in --redact mode', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir, redact: true });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/approve', { approved: true });
    assert.equal(res.status, 403);
    const body = JSON.parse(res.body);
    assert.match(body.error, /redact/i);
  });

  it('POST /api/sessions/:id/tags returns 403 in --redact mode', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir, redact: true });
    const res = await httpPost(started.url + '/api/sessions/sess-alpha-11111111/tags', { tags: ['test'] });
    assert.equal(res.status, 403);
  });

  it('existing annotations remain visible (but not mutable) in --redact mode', async () => {
    const { setAnnotation } = require('../src/lib/annotations');
    setAnnotation(dir, 'sess-alpha-11111111', { success: true, task_id: 'widget', tags: ['baseline'] });

    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir, redact: true });
    const res = await httpGet(started.url + '/api/data');
    const data = JSON.parse(res.body);
    const session = data.sessions.find((s) => s.session_id === 'sess-alpha-11111111');
    assert.equal(session.outcome.success, true);
    assert.deepEqual(session.outcome.tags, ['baseline']);
    assert.equal(data.redact_locked, true);
  });

  it('dashboard HTML includes approve button and tag input markup', async () => {
    started = await startUiServer({ port: 0, portExplicit: true, root: dir, cwd: dir });
    const res = await httpGet(started.url + '/');
    assert.match(res.body, /data-approve-id/);
    assert.match(res.body, /tagInput/);
    assert.match(res.body, /filterStatus/);
    assert.match(res.body, /filterTag/);
    assert.match(res.body, /filterTask/);
    assert.match(res.body, /taskInput/);
    assert.match(res.body, /isMutationAllowed/);
    assert.match(res.body, /tag-pill/);
    assert.match(res.body, /approve-btn/);
  });
});
