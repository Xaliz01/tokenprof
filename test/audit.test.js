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
  isIgnored,
  classifyAuditPath,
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

  it('does not recommend .claudeignore without Claude Code use', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/out.js', 'x');
    const result = auditIgnoreNoise(dir);
    assert.ok(!result.findings.some((f) => f.title.includes('.claudeignore')));
  });

  it('notes missing .claudeignore when Claude Code is in use', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/out.js', 'x');
    writeFile(dir, 'CLAUDE.md', 'Run tests with npm test');
    const result = auditIgnoreNoise(dir);
    const finding = result.findings.find((f) => f.title.includes('.claudeignore'));
    assert.ok(finding);
    assert.ok(finding.suggestion.includes('sync'));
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
    const finding = result.findings.find((f) => f.severity === 'medium');
    assert.ok(finding);
    assert.ok(finding.message.includes('medium.js'));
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
    assert.ok(prompt.includes('does not claim a token saving'));
    assert.ok(prompt.includes('tokenprof compare'));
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

  it('--redact prompt does not leak contract or alwaysApply paths', () => {
    writeFile(dir, 'secret.schema.json', 'x'.repeat(60 * 1024));
    writeFile(dir, '.cursor/rules/secret-rule.mdc',
      '---\nalwaysApply: true\n---\n' + 'x'.repeat(10000));
    const result = runAudit(dir);
    const redactor = createRedactor({ repoName: path.basename(dir) });
    for (const f of result.details.file_sizing.oversized || []) {
      redactor.redactPath(f.path);
    }
    for (const entry of result.suggested_contracts || []) redactor.redactPath(entry);
    for (const entry of result.details.instructions.alwaysApply?.paths || []) {
      redactor.redactPath(entry);
    }
    const prompt = buildAuditPrompt(redactAuditResult(result, redactor));
    assert.ok(!prompt.includes('secret.schema'));
    assert.ok(!prompt.includes('secret-rule'));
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

describe('audit — safer brief', () => {
  let dir;
  beforeEach(() => { dir = makeTempWorkspace('audit-safe-'); });
  afterEach(() => { rmTemp(dir); });

  it('matches gitignore globs such as *.snap', () => {
    assert.equal(isIgnored('fixtures/ui.snap', ['*.snap']), true);
    assert.equal(isIgnored('src/app.js', ['*.snap']), false);
    writeFile(dir, '.gitignore', '*.snap\n');
    writeFile(dir, 'ui.snap', 'snapshot');
    const result = auditIgnoreNoise(dir);
    assert.ok(!result.findings.some((f) => f.title.includes('snapshot')));
  });

  it('detects nested lockfiles and never recommends splitting them', () => {
    writeFile(dir, 'packages/app/pnpm-lock.yaml', generateLines(900));
    const ignore = auditIgnoreNoise(dir);
    assert.ok(ignore.findings.some((f) => f.title.includes('lockfile')));
    assert.ok(ignore.suggestedIgnores.includes('packages/app/pnpm-lock.yaml'));
    const sizing = auditFileSizing(dir, null);
    const splitFinding = sizing.findings.find((f) => f.title.includes('Token bomb'));
    assert.equal(splitFinding, undefined);
    const ignoreFinding = sizing.findings.find((f) => f.title.includes('generated or lock'));
    assert.ok(ignoreFinding);
    assert.ok(ignoreFinding.message.includes('packages/app/pnpm-lock.yaml'));
    assert.ok(!/split large files/i.test(ignoreFinding.suggestion));
  });

  it('classifies contracts for filtered access and keeps them out of suggested ignore', () => {
    writeFile(dir, 'openapi.json', 'x'.repeat(60 * 1024));
    writeFile(dir, 'api.schema.json', generateLines(900) + '\n' + 'x'.repeat(60 * 1024));
    const result = runAudit(dir);
    assert.ok(!result.findings.some((f) => (f.severity === 'high' || f.severity === 'medium') && /contract|schema/i.test(f.title)));
    assert.ok(!result.suggested_cursorignore.includes('openapi.json'));
    assert.ok(!result.suggested_cursorignore.includes('api.schema.json'));
    assert.ok(result.suggested_contracts.includes('openapi.json'));
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('## Contracts and schemas'));
    assert.ok(prompt.includes('openapi.json'));
    assert.ok(/Grep|jq|offset/i.test(prompt));
    assert.ok(/human confirms/i.test(prompt));
    assert.ok(!/Split large files into focused modules/.test(prompt));
    assert.ok(!/Large contract\/schema files/.test(prompt));
  });

  it('sends ORM metadata to ignore advice, never split', () => {
    writeFile(dir, 'drizzle/migrations/meta/0000_snapshot.json', generateLines(900));
    const result = runAudit(dir);
    assert.ok(result.findings.some((f) => /ORM|migration metadata/i.test(f.title + f.message)));
    assert.ok(result.suggested_cursorignore.some((e) => e.includes('meta')));
    const prompt = buildAuditPrompt(result);
    assert.ok(!/Split only these source files if needed: drizzle\/migrations\/meta/.test(prompt));
    assert.ok(/never split/i.test(prompt) || /Never split/.test(prompt));
  });

  it('names source files and prints per-file token estimates', () => {
    writeFile(dir, 'src/big.js', generateLines(900));
    writeFile(dir, 'src/medium.js', generateLines(500));
    const result = runAudit(dir);
    const high = result.findings.find((f) => f.title.includes('800'));
    const warn = result.findings.find((f) => f.title.includes('400'));
    assert.ok(high.message.includes('src/big.js'));
    assert.ok(/~\d+ tokens/.test(high.message));
    assert.ok(!/Each full read consumes/.test(high.message));
    assert.ok(warn.message.includes('src/medium.js'));
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('src/big.js'));
    assert.ok(prompt.includes('src/medium.js'));
    assert.ok(!prompt.includes('Each full read consumes'));
  });

  it('prints alwaysApply rule paths', () => {
    writeFile(dir, '.cursor/rules/big.mdc',
      '---\nalwaysApply: true\n---\n' + 'x'.repeat(10000));
    const result = auditInstructionTax(dir);
    const finding = result.findings.find((f) => f.title.includes('alwaysApply'));
    assert.ok(finding.message.includes('.cursor/rules/big.mdc'));
  });

  it('prints .snap paths', () => {
    writeFile(dir, 'tests/ui.snap', 'exports[`a`] = `1`;\n');
    const result = auditIgnoreNoise(dir);
    const finding = result.findings.find((f) => f.title.includes('snapshot'));
    assert.ok(finding.message.includes('tests/ui.snap'));
  });

  it('counts hotspot Reads only and prints sessions and tokens', () => {
    writeFile(dir, 'hot.js', generateLines(900));
    const events = [
      { tool: 'Write', type: 'tool', path: 'hot.js', session_id: 's1' },
      { tool: 'Edit', type: 'tool', path: 'hot.js', session_id: 's1' },
      { tool: 'StrReplace', type: 'tool', path: 'hot.js', session_id: 's2' },
      { tool: 'Read', type: 'tool', path: 'hot.js', session_id: 's1' },
      { tool: 'Read', type: 'tool', path: 'hot.js', session_id: 's2' },
    ];
    const result = auditFileSizing(dir, events);
    const finding = result.findings.find((f) => f.title.includes('hotspot'));
    assert.ok(finding);
    assert.ok(finding.message.includes('2 Read'));
    assert.ok(finding.message.includes('2 session'));
    assert.ok(/~\d+ tokens/.test(finding.message));
    assert.equal(finding.hotspots[0].readCount, 2);
    assert.equal(finding.hotspots[0].sessionCount, 2);
  });

  it('does not treat Write-only events as hotspot reads', () => {
    writeFile(dir, 'hot.js', generateLines(900));
    const events = [
      { tool: 'Write', type: 'tool', path: 'hot.js', session_id: 's1' },
      { tool: 'Write', type: 'tool', path: 'hot.js', session_id: 's1' },
      { tool: 'Edit', type: 'tool', path: 'hot.js', session_id: 's1' },
    ];
    const result = auditFileSizing(dir, events);
    assert.ok(!result.findings.some((f) => f.title.includes('hotspot')));
  });

  it('puts guardrails above findings and does not chase the score', () => {
    writeDir(dir, 'dist');
    writeFile(dir, 'dist/x.js', 'x');
    const prompt = buildAuditPrompt(runAudit(dir));
    const guard = prompt.indexOf('## Guardrails');
    const findings = prompt.search(/## High-priority|## Medium-priority|## Informational/);
    assert.ok(guard >= 0);
    assert.ok(findings > guard);
    assert.ok(/Do not modify lockfiles, generated artifacts, or migration metadata/.test(prompt));
    assert.ok(/Do not chase the readiness score/.test(prompt));
    assert.ok(/Confirm with a human before adding a contract/.test(prompt));
    assert.ok(/measurement, not the goal/.test(prompt));
    assert.ok(!/verify the score improved/.test(prompt));
  });

  it('does not recommend AGENTS.md until existing rules are checked', () => {
    writeFile(dir, '.cursor/rules/workflow.mdc',
      '---\nalwaysApply: true\n---\nRun tests with npm test. Lint with npm run lint. Build with npm run build.\n');
    writeFile(dir, 'package.json', JSON.stringify({
      scripts: { test: 'node --test', lint: 'eslint .', build: 'node -e "0"' },
    }));
    const result = auditAgentErgonomics(dir);
    assert.ok(!result.findings.some((f) => f.title.includes('No AGENTS.md')));
    const finding = result.findings.find((f) => /Cursor rules/.test(f.title));
    assert.ok(finding);
    assert.ok(finding.message.includes('.cursor/rules/workflow.mdc'));
    assert.ok(/already document test\/build\/lint/.test(finding.message));
    assert.ok(!/Check those rules for test\/build\/lint coverage before adding/.test(finding.message));
    assert.ok(/Do not add a new AGENTS.md/.test(finding.suggestion));
  });

  it('includes discovered scripts when AGENTS.md is still warranted', () => {
    writeFile(dir, '.cursor/rules/style.mdc',
      '---\nalwaysApply: true\n---\nPrefer small functions.\n');
    writeFile(dir, 'package.json', JSON.stringify({
      scripts: { test: 'node --test test/*.test.js', lint: 'eslint .' },
    }));
    const ergo = auditAgentErgonomics(dir);
    const finding = ergo.findings.find((f) => /AGENTS\.md/.test(f.title + f.suggestion));
    assert.ok(finding);
    assert.ok(/npm test|npm run/.test(finding.suggestion));
    const prompt = buildAuditPrompt(runAudit(dir));
    assert.ok(prompt.includes('## Project conventions'));
    assert.ok(/npm test/.test(prompt));
    assert.ok(/keep it short/i.test(prompt));
  });

  it('does not double-count a missing .cursorignore and the lockfile that caused it', () => {
    writeFile(dir, 'package-lock.json', '{}');
    const result = runAudit(dir);
    const missing = result.findings.find((f) => f.title === 'Missing .cursorignore');
    const lock = result.findings.find((f) => f.title.includes('lockfile'));
    assert.ok(missing);
    assert.ok(lock);
    assert.equal(missing.counts_toward_score, false);
    const scored = result.findings.filter((f) => f.counts_toward_score !== false);
    assert.equal(result.score, computeScore(scored));
    const withDoubleCount = computeScore(result.findings.map((f) => ({ ...f, counts_toward_score: true })));
    assert.ok(result.score > withDoubleCount);
  });

  it('emits a ready .claudeignore block only with Claude Code use', () => {
    writeFile(dir, 'package-lock.json', '{}');
    const without = buildAuditPrompt(runAudit(dir));
    assert.ok(!without.includes('## Suggested .claudeignore'));
    writeFile(dir, '.claude/settings.json', '{}');
    const withClaude = runAudit(dir);
    const prompt = buildAuditPrompt(withClaude);
    assert.ok(prompt.includes('## Suggested .claudeignore'));
    assert.ok(prompt.includes('keep it in sync with `.cursorignore`') || prompt.includes('keep it in sync with .cursorignore') || /keep it in sync with `.cursorignore`/.test(prompt));
    assert.ok(withClaude.suggested_claudeignore.includes('package-lock.json'));
  });

  it('classifies lockfiles, snaps, maps, and contracts', () => {
    assert.equal(classifyAuditPath('pnpm-lock.yaml'), 'lockfile');
    assert.equal(classifyAuditPath('ui.snap'), 'snap');
    assert.equal(classifyAuditPath('app.js.map'), 'map');
    assert.equal(classifyAuditPath('openapi.json'), 'contract');
    assert.equal(classifyAuditPath('foo.schema.json'), 'contract');
    assert.equal(classifyAuditPath('migrations/meta/0000_snapshot.json'), 'orm-meta');
    assert.equal(classifyAuditPath('migrations/meta/_journal.json'), 'orm-meta');
    assert.equal(classifyAuditPath('migrations/meta/_column-comments.json'), 'orm-unknown');
    assert.equal(classifyAuditPath('src/app.js'), 'source');
    assert.equal(classifyAuditPath('src/app.spec.ts'), 'test');
    assert.equal(classifyAuditPath('src/app.mock.ts'), 'mock');
    assert.equal(classifyAuditPath('tests/integ/flow.ts'), 'integration');
  });

  it('reproduces a Gemini-like brief without unsafe split advice', () => {
    writeFile(dir, 'pnpm-lock.yaml', generateLines(900));
    writeFile(dir, 'openapi.json', 'x'.repeat(60 * 1024) + '\n' + generateLines(900));
    writeFile(dir, 'src/modules/org/organization-page.schema.json', generateLines(900) + '\n' + 'x'.repeat(60 * 1024));
    writeFile(dir, 'src/modules/org/migrations/meta/0000_snapshot.json', generateLines(834));
    writeFile(dir, 'tests/ui.snap', 'exports[`page`] = `ok`;\n');
    writeFile(dir, '.cursor/rules/always.mdc', '---\nalwaysApply: true\n---\n' + 'R'.repeat(11670));
    writeFile(dir, 'MIGRATION.md', generateLines(432));
    writeFile(dir, 'src/a.ts', generateLines(520));
    writeFile(dir, 'src/b.ts', generateLines(610));
    writeFile(dir, 'package.json', JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } }));
    const events = [];
    for (let i = 0; i < 10; i++) {
      events.push({ tool: 'Read', type: 'tool', path: 'MIGRATION.md', session_id: 's1' });
    }
    events.push({ tool: 'Write', type: 'tool', path: 'MIGRATION.md', session_id: 's1' });
    events.push({ tool: 'Edit', type: 'tool', path: 'MIGRATION.md', session_id: 's1' });
    writeFile(dir, '.tokenprof/sessions.jsonl', events.map((e) => JSON.stringify(e)).join('\n') + '\n');

    const result = runAudit(dir);
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('## Guardrails'));
    assert.ok(prompt.includes('.cursor/rules/always.mdc'));
    assert.ok(prompt.includes('tests/ui.snap'));
    assert.ok(prompt.includes('src/a.ts'));
    assert.ok(prompt.includes('src/b.ts'));
    assert.ok(prompt.includes('MIGRATION.md'));
    assert.ok(/10 Read\(s\) across 1 session/.test(prompt));
    assert.ok(/~\d+ tokens/.test(prompt));
    assert.ok(!prompt.includes('Each full read consumes'));
    assert.ok(prompt.includes('pnpm-lock.yaml'));
    assert.ok(prompt.includes('openapi.json'));
    assert.ok(prompt.includes('organization-page.schema.json'));
    assert.ok(prompt.includes('src/modules/org/migrations/meta/') || prompt.includes('0000_snapshot.json'));
    assert.ok(!/Split only the production source files named above if needed:[^\n]*(pnpm-lock|openapi|schema\.json|0000_snapshot)/.test(prompt));
    assert.ok(!result.suggested_cursorignore.includes('openapi.json'));
    assert.ok(result.suggested_contracts.includes('openapi.json'));
    assert.ok(/Check existing Cursor rules before adding AGENTS.md/.test(prompt));
    assert.ok(!prompt.includes('.claudeignore'));
  });

  it('prints each production source path once and does not cap split lists', () => {
    writeFile(dir, 'src/alpha.js', generateLines(900));
    writeFile(dir, 'src/beta.js', generateLines(500));
    const prompt = buildAuditPrompt(runAudit(dir));
    const high = prompt.split('### Token bomb files (>800 lines)')[1].split('###')[0];
    const warn = prompt.split('### Oversized files (400–800 lines)')[1].split('###')[0];
    assert.equal((high.match(/src\/alpha\.js/g) || []).length, 1);
    assert.equal((warn.match(/src\/beta\.js/g) || []).length, 1);
    assert.ok(high.includes('src/alpha.js'));
    assert.ok(warn.includes('src/beta.js'));
  });

  it('collapses standard migrations/meta dumps and caps generated dumps', () => {
    for (let i = 0; i < 12; i++) {
      writeFile(dir, `pkg/migrations/meta/${String(i).padStart(4, '0')}_snapshot.json`, generateLines(900));
    }
    writeFile(dir, 'pkg/migrations/meta/_journal.json', generateLines(20));
    writeFile(dir, 'pnpm-lock.yaml', generateLines(900));
    const result = runAudit(dir);
    assert.ok(result.suggested_cursorignore.includes('pkg/migrations/meta/'));
    const generated = result.findings.find((f) => f.title.includes('generated or lock'));
    assert.ok(generated);
    assert.ok(generated.message.includes('pkg/migrations/meta/'));
    assert.ok(!generated.message.includes('0000_snapshot.json'));
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('pkg/migrations/meta/'));
    assert.ok((prompt.match(/0000_snapshot\.json/g) || []).length === 0);
  });

  it('keeps unknown migrations/meta files readable and names snapshots plus the journal', () => {
    writeFile(dir, 'migrations/meta/0000_snapshot.json', generateLines(900));
    writeFile(dir, 'migrations/meta/_journal.json', '{"entries":[]}');
    writeFile(dir, 'migrations/meta/_column-comments.json', generateLines(500));
    const result = runAudit(dir);
    assert.ok(!result.suggested_cursorignore.includes('migrations/meta/'));
    assert.ok(result.suggested_cursorignore.includes('migrations/meta/0000_snapshot.json'));
    assert.ok(result.suggested_cursorignore.includes('migrations/meta/_journal.json'));
    assert.ok(!result.suggested_cursorignore.includes('migrations/meta/_column-comments.json'));
    const orm = result.findings.find((f) => /ORM|migration metadata/i.test(f.title));
    assert.ok(orm);
    assert.ok(orm.message.includes('_column-comments.json'));
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('_column-comments.json'));
    assert.ok(!/Split only the production source files named above[^\n]*_column-comments/.test(prompt));
  });

  it('separates tests, mocks, and integration files from production split advice', () => {
    writeFile(dir, 'src/service.ts', generateLines(900));
    writeFile(dir, 'src/service.spec.ts', generateLines(900));
    writeFile(dir, 'src/service.mock.ts', generateLines(500));
    writeFile(dir, 'tests/integ/flow.ts', generateLines(500));
    writeFile(dir, 'src/small.spec.ts', generateLines(500));
    const result = runAudit(dir);
    const productionHigh = result.findings.find((f) => f.title.includes('Token bomb'));
    const productionWarn = result.findings.find((f) => f.title === 'Oversized files (400–800 lines)');
    const testHigh = result.findings.find((f) => f.title.includes('Large test, mock, or integration'));
    const testWarn = result.findings.find((f) => f.title.includes('Oversized test, mock, or integration'));
    assert.ok(productionHigh.message.includes('src/service.ts'));
    assert.ok(!productionHigh.message.includes('service.spec.ts'));
    assert.equal(productionWarn, undefined);
    assert.ok(testHigh.message.includes('src/service.spec.ts'));
    assert.ok(testWarn.message.includes('src/service.mock.ts'));
    assert.ok(testWarn.message.includes('tests/integ/flow.ts'));
    assert.ok(testWarn.message.includes('src/small.spec.ts'));
    const prompt = buildAuditPrompt(result);
    assert.ok(prompt.includes('src/service.ts'));
    assert.ok(prompt.includes('src/service.spec.ts'));
    assert.ok(/not production source/i.test(prompt));
  });

  it('adds an informational glob-rule size note when alwaysApply tax is ~0', () => {
    for (let i = 0; i < 3; i++) {
      writeFile(dir, `.cursor/rules/glob-${i}.mdc`,
        '---\nalwaysApply: false\nglobs: src/**/*.ts\n---\n' + 'g'.repeat(2000));
    }
    const result = runAudit(dir);
    assert.equal(result.fixed_context_tax.always_apply_tokens, 0);
    assert.equal(result.fixed_context_tax.total_tokens, 0);
    const finding = result.findings.find((f) => f.title === 'Glob-scoped rule size');
    assert.ok(finding);
    assert.equal(finding.severity, 'info');
    assert.ok(finding.message.includes('not added to fixed tokens/turn') || /not added to fixed/.test(finding.message));
    const prompt = buildAuditPrompt(result);
    assert.ok(/glob-scoped rules: ~\d+ tokens/.test(prompt));
    assert.ok(prompt.includes('Informational only; not included in fixed tax'));
    const terminal = formatAuditTerminal(result);
    assert.ok(terminal.includes('Fixed context tax: ~0 tokens/turn'));
    assert.ok(/glob-scoped rules: ~\d+ tokens/.test(terminal));
  });

  it('does not add glob-rule tokens into a non-zero alwaysApply tax', () => {
    writeFile(dir, '.cursor/rules/always.mdc', '---\nalwaysApply: true\n---\n' + 'a'.repeat(400));
    writeFile(dir, '.cursor/rules/glob.mdc', '---\nalwaysApply: false\nglobs: src/**/*.ts\n---\n' + 'g'.repeat(4000));
    const result = runAudit(dir);
    assert.ok(result.fixed_context_tax.always_apply_tokens > 0);
    assert.equal(
      result.fixed_context_tax.total_tokens,
      result.fixed_context_tax.always_apply_tokens + result.fixed_context_tax.mcp_schema_tokens
    );
    assert.ok(!result.findings.some((f) => f.title === 'Glob-scoped rule size'));
  });
});
