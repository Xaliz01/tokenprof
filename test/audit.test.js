'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { makeTempWorkspace, rmTemp, runCli } = require('./helpers');
const {
  runAudit,
  formatAuditTerminal,
  redactAuditResult,
  buildAuditPrompt,
  auditIgnoreNoise,
  auditInstructionTax,
  auditMcpConfig,
  auditFileSizing,
  auditFileNaming,
  auditAgentErgonomics,
  computeScore,
  charsToTokens,
  loadSessionEvents,
} = require('../src/lib/audit');
const { createRedactor } = require('../src/lib/redact');

function writeFile(dir, relPath, content) {
  const fullPath = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function writeDir(dir, relPath) {
  fs.mkdirSync(path.join(dir, relPath), { recursive: true });
}

function generateLines(n) {
  return Array.from({ length: n }, (_, i) => `const line${i} = ${i};`).join('\n');
}

describe('audit — ignore noise', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-ignore-'); });
  afterEach(() => { rmTemp(dir); });

  it('detects missing .cursorignore when noisy dirs exist', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/bundle.js', 'var x=1;');
    const result = auditIgnoreNoise(dir);
    assert.ok(result.findings.some((f) => f.title.includes('.cursorignore')));
    assert.ok(result.suggestedIgnores.includes('dist/'));
  });

  it('detects unignored lockfiles', () => {
    writeFile(dir, 'package-lock.json', '{}');
    writeFile(dir, 'yarn.lock', '');
    const result = auditIgnoreNoise(dir);
    assert.ok(result.findings.some((f) => f.title.includes('lockfile')));
    assert.ok(result.suggestedIgnores.includes('package-lock.json'));
    assert.ok(result.suggestedIgnores.includes('yarn.lock'));
  });

  it('no lockfile findings when properly ignored', () => {
    writeFile(dir, '.cursorignore', 'package-lock.json\nyarn.lock\n');
    writeFile(dir, 'package-lock.json', '{}');
    writeFile(dir, 'yarn.lock', '');
    const result = auditIgnoreNoise(dir);
    assert.ok(!result.findings.some((f) => f.title.includes('lockfile')));
  });

  it('detects unignored build directories', () => {
    writeDir(dir, 'build');
    writeFile(dir, 'build/output.js', 'var a=1;');
    writeDir(dir, '.next');
    writeFile(dir, '.next/cache.json', '{}');
    const result = auditIgnoreNoise(dir);
    assert.ok(result.findings.some((f) => f.title.includes('build/cache')));
    assert.ok(result.suggestedIgnores.some((e) => e.includes('build')));
  });

  it('detects unignored minified bundles', () => {
    writeFile(dir, 'vendor.min.js', 'var a=1;');
    const result = auditIgnoreNoise(dir);
    assert.ok(result.findings.some((f) => f.title.includes('minified')));
  });

  it('detects unignored source maps', () => {
    writeFile(dir, 'app.js.map', '{}');
    const result = auditIgnoreNoise(dir);
    assert.ok(result.findings.some((f) => f.title.includes('source map')));
    assert.ok(result.suggestedIgnores.includes('*.map'));
  });

  it('detects large data files', () => {
    writeFile(dir, 'fixture.json', 'x'.repeat(60 * 1024));
    const result = auditIgnoreNoise(dir);
    assert.ok(result.findings.some((f) => f.title.includes('Large data')));
  });

  it('notes missing .claudeignore', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/out.js', 'x');
    const result = auditIgnoreNoise(dir);
    assert.ok(result.findings.some((f) => f.title.includes('.claudeignore')));
  });

  it('clean repo produces no findings', () => {
    writeFile(dir, 'src/index.js', 'module.exports = {};');
    writeFile(dir, '.cursorignore', 'dist/\nbuild/\n');
    writeFile(dir, '.gitignore', 'node_modules/\n');
    const result = auditIgnoreNoise(dir);
    assert.equal(result.findings.length, 0);
  });
});

describe('audit — instruction tax', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-instr-'); });
  afterEach(() => { rmTemp(dir); });

  it('detects high alwaysApply token tax', () => {
    writeFile(dir, '.cursor/rules/big.mdc',
      '---\nalwaysApply: true\n---\n' + 'x'.repeat(10000));
    const result = auditInstructionTax(dir);
    assert.ok(result.findings.some((f) => f.title.includes('alwaysApply')));
    assert.ok(result.alwaysApply.total_tokens > 2000);
  });

  it('detects .md files in .cursor/rules/', () => {
    writeFile(dir, '.cursor/rules/note.md', '# Just a note');
    const result = auditInstructionTax(dir);
    assert.ok(result.findings.some((f) => f.title.includes('.md files')));
  });

  it('detects orphan .mdc with no scope', () => {
    writeFile(dir, '.cursor/rules/orphan.mdc', '---\n---\nSome guidance');
    const result = auditInstructionTax(dir);
    assert.ok(result.findings.some((f) => f.title.includes('Manual-only')));
  });

  it('detects oversized AGENTS.md', () => {
    writeFile(dir, 'AGENTS.md', 'x'.repeat(20000));
    const result = auditInstructionTax(dir);
    assert.ok(result.findings.some((f) => f.title.includes('AGENTS.md')));
  });

  it('detects duplicate AGENTS.md and CLAUDE.md', () => {
    writeFile(dir, 'AGENTS.md', 'x'.repeat(1000));
    writeFile(dir, 'CLAUDE.md', 'x'.repeat(1000));
    const result = auditInstructionTax(dir);
    assert.ok(result.findings.some((f) => f.title.includes('Duplicate')));
  });

  it('detects legacy .cursorrules coexisting with .cursor/rules/', () => {
    writeFile(dir, '.cursorrules', 'old rules');
    writeFile(dir, '.cursor/rules/new.mdc', '---\nalwaysApply: true\n---\nnew rule');
    const result = auditInstructionTax(dir);
    assert.ok(result.findings.some((f) => f.title.includes('Legacy')));
  });

  it('suggests nested AGENTS.md for monorepos', () => {
    writeFile(dir, 'AGENTS.md', 'x'.repeat(5000));
    writeDir(dir, 'packages/core');
    const result = auditInstructionTax(dir);
    assert.ok(result.findings.some((f) => f.title.includes('nested')));
  });
});

describe('audit — MCP config', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-mcp-'); });
  afterEach(() => { rmTemp(dir); });

  it('detects many MCP servers', () => {
    writeFile(dir, '.cursor/mcp.json', JSON.stringify({
      mcpServers: {
        'server-a': { command: 'a' },
        'server-b': { command: 'b' },
        'server-c': { command: 'c' },
        'server-d': { command: 'd' },
      },
    }));
    const result = auditMcpConfig(dir, null);
    assert.ok(result.findings.some((f) => f.severity === 'high'));
    assert.equal(result.servers, 4);
    assert.equal(result.schemaTokenTax, 4 * 1500);
  });

  it('cross-checks unused servers against session events', () => {
    writeFile(dir, '.cursor/mcp.json', JSON.stringify({
      mcpServers: {
        'used-server': { command: 'a' },
        'unused-server': { command: 'b' },
      },
    }));
    const events = [
      { tool: 'used-server-search', session_id: 's1', ts: '2026-01-01T00:00:00Z' },
    ];
    const result = auditMcpConfig(dir, events);
    assert.ok(result.findings.some((f) =>
      f.title.includes('Unused') && f.message.includes('unused-server')
    ));
  });

  it('no findings for clean config', () => {
    const result = auditMcpConfig(dir, null);
    assert.equal(result.findings.length, 0);
  });
});

describe('audit — file sizing', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-sizing-'); });
  afterEach(() => { rmTemp(dir); });

  it('flags files over 800 lines as high', () => {
    writeFile(dir, 'big.js', generateLines(900));
    const result = auditFileSizing(dir, null);
    assert.ok(result.findings.some((f) => f.severity === 'high' && f.title.includes('800')));
    assert.ok(result.oversized.length >= 1);
    assert.ok(result.oversized[0].lines >= 900);
  });

  it('flags files over 400 lines as medium', () => {
    writeFile(dir, 'medium.js', generateLines(500));
    const result = auditFileSizing(dir, null);
    assert.ok(result.findings.some((f) => f.severity === 'medium'));
  });

  it('cross-references oversized files with session reads', () => {
    writeFile(dir, 'hot.js', generateLines(900));
    const events = [
      { tool: 'Read', path: 'hot.js', session_id: 's1', ts: '2026-01-01T00:00:00Z' },
      { tool: 'Read', path: 'hot.js', session_id: 's1', ts: '2026-01-01T00:00:01Z' },
      { tool: 'Read', path: 'hot.js', session_id: 's1', ts: '2026-01-01T00:00:02Z' },
    ];
    const result = auditFileSizing(dir, events);
    assert.ok(result.findings.some((f) => f.title.includes('hotspot')));
  });

  it('ignores files inside node_modules', () => {
    writeDir(dir, 'node_modules/big');
    writeFile(dir, 'node_modules/big/index.js', generateLines(1000));
    const result = auditFileSizing(dir, null);
    assert.equal(result.oversized.length, 0);
  });

  it('no findings for small files', () => {
    writeFile(dir, 'small.js', generateLines(50));
    const result = auditFileSizing(dir, null);
    assert.equal(result.findings.length, 0);
  });
});

describe('audit — file naming', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-naming-'); });
  afterEach(() => { rmTemp(dir); });

  it('detects generic filename collisions', () => {
    writeFile(dir, 'src/a/utils.js', '');
    writeFile(dir, 'src/b/utils.js', '');
    writeFile(dir, 'src/c/utils.js', '');
    writeFile(dir, 'src/d/utils.js', '');
    const result = auditFileNaming(dir);
    assert.ok(result.findings.some((f) => f.title.includes('utils')));
  });

  it('detects high index file count', () => {
    for (let i = 0; i < 12; i++) {
      writeFile(dir, `src/pkg${i}/index.js`, '');
    }
    const result = auditFileNaming(dir);
    assert.ok(result.findings.some((f) => f.title.includes('index')));
  });

  it('no findings with descriptive names', () => {
    writeFile(dir, 'src/auth-service.js', '');
    writeFile(dir, 'src/billing-controller.js', '');
    const result = auditFileNaming(dir);
    assert.equal(result.findings.length, 0);
  });
});

describe('audit — agent ergonomics', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-ergo-'); });
  afterEach(() => { rmTemp(dir); });

  it('flags missing AGENTS.md and CLAUDE.md', () => {
    const result = auditAgentErgonomics(dir);
    assert.ok(result.findings.some((f) => f.title.includes('No AGENTS.md')));
  });

  it('flags missing test commands in AGENTS.md', () => {
    writeFile(dir, 'AGENTS.md', 'This is a project. Use clean code.');
    const result = auditAgentErgonomics(dir);
    assert.ok(result.findings.some((f) => f.title.includes('test commands')));
  });

  it('no test-command finding when AGENTS.md documents tests', () => {
    writeFile(dir, 'AGENTS.md', 'Run tests with: npm test\nLint: eslint .');
    const result = auditAgentErgonomics(dir);
    assert.ok(!result.findings.some((f) => f.title.includes('test commands')));
  });

  it('detects placeholder test script in package.json', () => {
    writeFile(dir, 'AGENTS.md', 'Run npm test.');
    writeFile(dir, 'package.json', JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }));
    const result = auditAgentErgonomics(dir);
    assert.ok(result.findings.some((f) => f.title.includes('Placeholder')));
  });

  it('notes missing tokenprof hooks', () => {
    const result = auditAgentErgonomics(dir);
    assert.ok(result.findings.some((f) => f.title.includes('hooks')));
  });
});

describe('audit — full runAudit', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-full-'); });
  afterEach(() => { rmTemp(dir); });

  it('returns a complete audit result', () => {
    writeFile(dir, 'src/index.js', 'module.exports = {};');
    const result = runAudit(dir);
    assert.ok(typeof result.score === 'number');
    assert.ok(result.score >= 0 && result.score <= 100);
    assert.ok(typeof result.fixed_context_tax === 'object');
    assert.ok(Array.isArray(result.findings));
    assert.ok(Array.isArray(result.suggested_cursorignore));
    assert.ok(result.details.ignore);
    assert.ok(result.details.instructions);
    assert.ok(result.details.mcp);
    assert.ok(result.details.file_sizing);
    assert.ok(result.details.naming);
    assert.ok(result.details.ergonomics);
  });

  it('score 100 for well-configured repo', () => {
    writeFile(dir, 'AGENTS.md', 'Run tests: npm test\nLint: eslint .\nBuild: npm run build');
    writeFile(dir, '.cursorignore', 'dist/\nbuild/\nnode_modules/\n*.min.js\n*.map\n');
    writeFile(dir, '.gitignore', 'node_modules/\n.tokenprof/\n');
    writeFile(dir, '.cursor/hooks.json', '{"tokenprof": true}');
    writeFile(dir, 'src/auth-controller.js', 'module.exports = {};');
    const result = runAudit(dir);
    assert.equal(result.score, 100);
  });

  it('low score for poorly configured repo', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/bundle.js', 'var x=1;');
    writeFile(dir, 'package-lock.json', '{}');
    writeFile(dir, 'big.js', generateLines(900));
    const result = runAudit(dir);
    assert.ok(result.score < 70);
  });

  it('cross-references sessions when .tokenprof/sessions.jsonl exists', () => {
    writeFile(dir, 'hot.js', generateLines(900));
    writeFile(dir, '.tokenprof/sessions.jsonl',
      JSON.stringify({ tool: 'Read', path: 'hot.js', session_id: 's1', ts: '2026-01-01T00:00:00Z' }) + '\n' +
      JSON.stringify({ tool: 'Read', path: 'hot.js', session_id: 's1', ts: '2026-01-01T00:00:01Z' }) + '\n'
    );
    const result = runAudit(dir);
    assert.ok(result.has_session_data);
    assert.equal(result.session_events_count, 2);
  });

  it('uses --sessions override path', () => {
    writeFile(dir, 'custom-sessions.jsonl',
      JSON.stringify({ tool: 'Read', path: 'x.js', session_id: 's1', ts: '2026-01-01T00:00:00Z' }) + '\n'
    );
    const result = runAudit(dir, { sessions: path.join(dir, 'custom-sessions.jsonl') });
    assert.ok(result.has_session_data);
    assert.equal(result.session_events_count, 1);
  });
});

describe('audit — formatting', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-fmt-'); });
  afterEach(() => { rmTemp(dir); });

  it('formatAuditTerminal returns readable text', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/x.js', 'x');
    const result = runAudit(dir);
    const text = formatAuditTerminal(result);
    assert.ok(text.includes('tokenprof audit'));
    assert.ok(text.includes('/100'));
    assert.ok(text.includes('tokens/turn'));
  });

  it('--json returns valid JSON', () => {
    const result = runAudit(dir);
    const json = formatAuditTerminal(result, { json: true });
    const parsed = JSON.parse(json);
    assert.ok(typeof parsed.score === 'number');
    assert.ok(Array.isArray(parsed.findings));
  });
});

describe('audit — redaction', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-redact-'); });
  afterEach(() => { rmTemp(dir); });

  it('redacts directory name', () => {
    writeFile(dir, 'src/secret-module.js', generateLines(500));
    const result = runAudit(dir);
    const redactor = createRedactor({ repoName: path.basename(dir) });
    for (const f of result.details.file_sizing.oversized || []) {
      redactor.redactPath(f.path);
    }
    const redacted = redactAuditResult(result, redactor);
    assert.equal(redacted.directory, 'repo');
    assert.ok(!JSON.stringify(redacted).includes('secret-module'));
  });

  it('redacts MCP server names', () => {
    writeFile(dir, '.cursor/mcp.json', JSON.stringify({
      mcpServers: { 'corp-internal-db': { command: 'x' } },
    }));
    const result = runAudit(dir);
    const redactor = createRedactor({ repoName: path.basename(dir) });
    for (const c of result.details.mcp.configs || []) {
      for (const s of c.servers) redactor.redactGrep(s);
    }
    const redacted = redactAuditResult(result, redactor);
    assert.ok(!JSON.stringify(redacted.details.mcp.configs).includes('corp-internal'));
  });

  it('redacts file paths in oversized list', () => {
    writeFile(dir, 'src/proprietary-logic.js', generateLines(500));
    const result = runAudit(dir);
    const redactor = createRedactor({ repoName: path.basename(dir) });
    for (const f of result.details.file_sizing.oversized || []) {
      redactor.redactPath(f.path);
    }
    const redacted = redactAuditResult(result, redactor);
    for (const f of redacted.details.file_sizing.oversized) {
      assert.ok(!f.path.includes('proprietary'));
    }
  });

  it('redacts agent file paths and excerpts', () => {
    writeFile(dir, 'AGENTS.md', 'Internal company workflow: deploy to prod');
    const result = runAudit(dir);
    const redactor = createRedactor({ repoName: path.basename(dir) });
    const redacted = redactAuditResult(result, redactor);
    for (const f of redacted.details.instructions.agentFiles || []) {
      assert.ok(!f.path.includes('AGENTS'));
      assert.equal(f.excerpt, '[redacted]');
    }
  });
});

describe('audit — CLI integration', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-cli-'); });
  afterEach(() => { rmTemp(dir); });

  it('tokenprof audit runs and exits 0', () => {
    writeFile(dir, 'src/index.js', 'module.exports = {};');
    const { status, stdout } = runCli(['audit', dir]);
    assert.equal(status, 0);
    assert.ok(stdout.includes('tokenprof audit'));
    assert.ok(stdout.includes('/100'));
  });

  it('tokenprof audit --json returns valid JSON', () => {
    writeFile(dir, 'src/index.js', 'module.exports = {};');
    const { status, stdout } = runCli(['audit', dir, '--json']);
    assert.equal(status, 0);
    const parsed = JSON.parse(stdout);
    assert.ok(typeof parsed.score === 'number');
  });

  it('tokenprof audit --redact anonymizes output', () => {
    writeFile(dir, 'src/secret-file.js', generateLines(500));
    const { status, stdout } = runCli(['audit', dir, '--redact', '--json']);
    assert.equal(status, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.directory, 'repo');
    assert.ok(!stdout.includes('secret-file'));
  });

  it('tokenprof audit --sessions <path> uses custom sessions file', () => {
    const sessionsFile = path.join(dir, 'my-sessions.jsonl');
    writeFile(dir, 'my-sessions.jsonl',
      JSON.stringify({ tool: 'Read', path: 'x.js', session_id: 's1', ts: '2026-01-01T00:00:00Z' }) + '\n'
    );
    const { status, stdout } = runCli(['audit', dir, '--sessions', sessionsFile, '--json']);
    assert.equal(status, 0);
    const parsed = JSON.parse(stdout);
    assert.ok(parsed.has_session_data);
  });

  it('tokenprof --help includes audit', () => {
    const { stdout } = runCli(['--help']);
    assert.ok(stdout.includes('tokenprof audit'));
  });
});

describe('audit — /api/audit endpoint', () => {
  let dir;
  let server;
  let port;
  beforeEach(async () => {
    dir = makeTempWorkspace('audit-api-');
    writeFile(dir, 'src/index.js', 'module.exports = {};');
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/x.js', 'x');
    const { createUiServer } = require('../src/commands/ui');
    server = createUiServer({ root: dir });
    await new Promise((resolve, reject) => {
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
      server.once('error', reject);
    });
  });
  afterEach(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    rmTemp(dir);
  });

  it('GET /api/audit returns 200 with audit data', async () => {
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/api/audit`, (res) => {
        assert.equal(res.statusCode, 200);
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => { resolve(JSON.parse(data)); });
      }).on('error', reject);
    });
    assert.ok(typeof body.score === 'number');
    assert.ok(Array.isArray(body.findings));
  });

  it('GET /api/audit?redact=1 redacts', async () => {
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/api/audit?redact=1`, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => { resolve(JSON.parse(data)); });
      }).on('error', reject);
    });
    assert.equal(body.directory, 'repo');
    assert.ok(body.redact);
  });

  it('server started with --redact locks audit redaction', async () => {
    const { createUiServer: create } = require('../src/commands/ui');
    const redactServer = create({ root: dir, redact: true });
    await new Promise((resolve, reject) => {
      redactServer.listen(0, '127.0.0.1', resolve);
      redactServer.once('error', reject);
    });
    const redactPort = redactServer.address().port;
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${redactPort}/api/audit`, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => { resolve(JSON.parse(data)); });
      }).on('error', reject);
    });
    assert.equal(body.directory, 'repo');
    assert.ok(body.redact);
    await new Promise((resolve) => { redactServer.close(resolve); });
  });
});

describe('audit — scoring', () => {
  it('perfect score for no findings', () => {
    assert.equal(computeScore([]), 100);
  });

  it('high findings deduct 12', () => {
    assert.equal(computeScore([{ severity: 'high' }]), 88);
  });

  it('medium findings deduct 5', () => {
    assert.equal(computeScore([{ severity: 'medium' }]), 95);
  });

  it('info findings deduct 1', () => {
    assert.equal(computeScore([{ severity: 'info' }]), 99);
  });

  it('score floors at 0', () => {
    const many = Array.from({ length: 20 }, () => ({ severity: 'high' }));
    assert.equal(computeScore(many), 0);
  });
});

describe('audit — prompt builder', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-prompt-'); });
  afterEach(() => { rmTemp(dir); });

  it('builds a Markdown prompt from audit results', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/x.js', 'x');
    writeFile(dir, 'package-lock.json', '{}');
    const result = runAudit(dir);
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('# tokenprof audit'));
    assert.ok(prompt.includes('Readiness score'));
    assert.ok(prompt.includes('/100'));
    assert.ok(prompt.includes('High-priority') || prompt.includes('Medium-priority'));
    assert.ok(prompt.includes('.cursorignore'));
    assert.ok(prompt.includes('tokenprof audit'));
  });

  it('clean repo prompt says no issues', () => {
    writeFile(dir, 'AGENTS.md', 'Run tests: npm test\nLint: eslint .\nBuild: npm run build');
    writeFile(dir, '.cursorignore', 'dist/\nbuild/\n');
    writeFile(dir, '.gitignore', 'node_modules/\n');
    writeFile(dir, '.cursor/hooks.json', '{"tokenprof": true}');
    writeFile(dir, 'src/app.js', 'module.exports = {};');
    const result = runAudit(dir);
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('No issues found'));
  });

  it('--redact prompt does not leak paths', () => {
    writeFile(dir, 'src/secret-module.js', generateLines(500));
    const result = runAudit(dir);
    const redactor = createRedactor({ repoName: path.basename(dir) });
    for (const f of result.details.file_sizing.oversized || []) {
      redactor.redactPath(f.path);
    }
    const redacted = redactAuditResult(result, redactor);
    const prompt = buildAuditPrompt(redacted);
    assert.ok(!prompt.includes('secret-module'));
  });

  it('CLI --copy flag is accepted', () => {
    const { parseArgs } = require('../src/cli');
    const args = parseArgs(['--copy']);
    assert.equal(args.copy, true);
    const { stdout } = runCli(['--help']);
    assert.ok(stdout.includes('tokenprof audit'));
    assert.ok(stdout.includes('--copy'));
  });
});

describe('audit — /api/audit prompt field', () => {
  let dir;
  let server;
  let port;
  beforeEach(async () => {
    dir = makeTempWorkspace('audit-api-prompt-');
    writeFile(dir, 'src/index.js', 'module.exports = {};');
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/x.js', 'x');
    const { createUiServer } = require('../src/commands/ui');
    server = createUiServer({ root: dir });
    await new Promise((resolve, reject) => {
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
      server.once('error', reject);
    });
  });
  afterEach(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    rmTemp(dir);
  });

  it('GET /api/audit includes prompt field', async () => {
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/api/audit`, (res) => {
        assert.equal(res.statusCode, 200);
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => { resolve(JSON.parse(data)); });
      }).on('error', reject);
    });
    assert.ok(typeof body.prompt === 'string');
    assert.ok(body.prompt.includes('tokenprof audit'));
    assert.ok(body.prompt.length > 50);
  });
});

describe('audit — utility', () => {
  it('charsToTokens converts correctly', () => {
    assert.equal(charsToTokens(400), 100);
    assert.equal(charsToTokens(0), 0);
    assert.equal(charsToTokens(3), 1);
  });

  it('loadSessionEvents handles missing file', () => {
    const events = loadSessionEvents('/nonexistent-path-xyz', null);
    assert.deepEqual(events, []);
  });

  it('loadSessionEvents handles corrupt lines', () => {
    const dir = makeTempWorkspace('audit-sessions-');
    try {
      writeFile(dir, '.tokenprof/sessions.jsonl',
        '{"valid": true}\nbad json\n{"also": "valid"}\n'
      );
      const events = loadSessionEvents(dir, null);
      assert.equal(events.length, 2);
    } finally {
      rmTemp(dir);
    }
  });
});
