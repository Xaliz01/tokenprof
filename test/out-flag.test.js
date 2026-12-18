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
  sampleSessionB,
} = require('./helpers');
const { parseArgs } = require('../src/cli');
const {
  resolveOutputTarget,
  inferFormatFromOutPath,
  defaultOutPath,
} = require('../src/lib/output');

describe('parseArgs --out / -o', () => {
  it('parses --out path, --out=path, and -o path', () => {
    assert.equal(parseArgs(['--out', 'a.md']).out, 'a.md');
    assert.equal(parseArgs(['--out=b.json']).out, 'b.json');
    assert.equal(parseArgs(['-o', 'c.md']).out, 'c.md');
  });

  it('parses bare --out / -o as true (default path)', () => {
    assert.equal(parseArgs(['--out']).out, true);
    assert.equal(parseArgs(['-o']).out, true);
    assert.equal(parseArgs(['--out', '--redact']).out, true);
    assert.equal(parseArgs(['-o', '--json']).out, true);
    assert.equal(parseArgs(['--redact', '--out']).out, true);
  });

  it('infers format from out path when --md/--json omitted', () => {
    assert.deepEqual(inferFormatFromOutPath('x.md', {}), { md: true, json: false });
    assert.deepEqual(inferFormatFromOutPath('x.markdown', {}), { md: true, json: false });
    assert.deepEqual(inferFormatFromOutPath('x.json', {}), { md: false, json: true });
    assert.deepEqual(inferFormatFromOutPath(null, {}), { md: true, json: false });
    // Explicit flags win
    assert.deepEqual(inferFormatFromOutPath('x.json', { md: true }), { md: true, json: false });
    assert.deepEqual(inferFormatFromOutPath('x.md', { json: true }), { md: false, json: true });
  });

  it('resolveOutputTarget uses .tokenprof/reports for bare --out', () => {
    const root = '/tmp/ws-example';
    const target = resolveOutputTarget(
      { out: true },
      { command: 'inspect', workspaceRoot: root, now: new Date('2026-12-18T18:43:00.000Z') }
    );
    assert.equal(target.md, true);
    assert.equal(target.json, false);
    assert.equal(
      target.outPath,
      path.join(root, '.tokenprof', 'reports', 'inspect-20261218-184300.md')
    );

    const jsonTarget = resolveOutputTarget(
      { out: true, json: true },
      { command: 'report', workspaceRoot: root, now: new Date('2026-12-18T18:43:00.000Z') }
    );
    assert.equal(jsonTarget.json, true);
    assert.match(jsonTarget.outPath, /report-20261218-184300\.json$/);
  });
});

describe('CLI --out file writing', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-out-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('inspect --out report.md writes markdown and confirms on stdout', () => {
    const outPath = path.join(dir, 'artifacts', 'deep', 'report.md');
    const result = runCli(['inspect', 'sess-alpha', '--out', outPath], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote inspect output to /);
    assert.ok(result.stdout.includes(outPath));
    assert.ok(fs.existsSync(outPath), 'nested dirs should be created');
    const body = fs.readFileSync(outPath, 'utf8');
    assert.match(body, /Session inspect|sess-alpha/i);
    assert.match(body, /\|/); // markdown table
  });

  it('inspect --out=summary.json auto-infers JSON', () => {
    const outPath = path.join(dir, 'summary.json');
    const result = runCli(['inspect', 'sess-alpha', `--out=${outPath}`], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote inspect output to /);
    const data = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(data.session_id, 'sess-alpha-11111111');
  });

  it('report -o writes with .md inference and --redact compatibility', () => {
    const outPath = path.join(dir, 'out', 'report.md');
    const result = runCli(['report', '-o', outPath, '--redact'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote report output to /);
    const body = fs.readFileSync(outPath, 'utf8');
    assert.match(body, /tokenprof report/i);
    assert.ok(!body.includes('AcmeCorpSecretWidget'));
    assert.ok(!body.includes('packages/acme-core'));
  });

  it('compare --out writes JSON when path ends with .json', () => {
    const outPath = path.join(dir, 'cmp.json');
    const result = runCli(['compare', 'sess-alpha', 'sess-beta', '--out', outPath], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote compare output to /);
    const data = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(data.session_a, 'sess-alpha-11111111');
    assert.equal(data.session_b, 'sess-beta-22222222');
  });

  it('advise --out nested/dir/advice.md works with --md explicit override of .md path', () => {
    const outPath = path.join(dir, 'nested', 'dir', 'advice.md');
    const result = runCli(['advise', '--out', outPath, '--md'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote advise output to /);
    const body = fs.readFileSync(outPath, 'utf8');
    assert.match(body, /advise|bottleneck|Try next/i);
  });

  it('bare --out writes default Markdown under .tokenprof/reports/', () => {
    const result = runCli(['inspect', 'sess-alpha', '--out'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote inspect output to /);
    assert.match(result.stdout, /\.tokenprof[/\\]reports[/\\]inspect-\d{8}-\d{6}\.md/);

    const reportsDir = path.join(dir, '.tokenprof', 'reports');
    assert.ok(fs.existsSync(reportsDir));
    const files = fs.readdirSync(reportsDir).filter((f) => f.startsWith('inspect-') && f.endsWith('.md'));
    assert.equal(files.length, 1);
    const body = fs.readFileSync(path.join(reportsDir, files[0]), 'utf8');
    assert.match(body, /Session inspect|sess-alpha/i);
  });

  it('bare --out --json writes default JSON under .tokenprof/reports/', () => {
    const result = runCli(['report', '--out', '--json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote report output to /);
    assert.match(result.stdout, /\.tokenprof[/\\]reports[/\\]report-\d{8}-\d{6}\.json/);

    const reportsDir = path.join(dir, '.tokenprof', 'reports');
    const files = fs.readdirSync(reportsDir).filter((f) => f.startsWith('report-') && f.endsWith('.json'));
    assert.equal(files.length, 1);
    const data = JSON.parse(fs.readFileSync(path.join(reportsDir, files[0]), 'utf8'));
    assert.ok(Array.isArray(data.sessions));
  });

  it('bare -o --redact defaults to Markdown reports path', () => {
    const result = runCli(['advise', '-o', '--redact'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote advise output to /);
    const reportsDir = path.join(dir, '.tokenprof', 'reports');
    const files = fs.readdirSync(reportsDir).filter((f) => f.startsWith('advise-') && f.endsWith('.md'));
    assert.equal(files.length, 1);
    const body = fs.readFileSync(path.join(reportsDir, files[0]), 'utf8');
    assert.ok(!body.includes('AcmeCorpSecretWidget'));
  });

  it('--help mentions --out and default reports path', () => {
    const result = runCli(['--help'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--out/);
    assert.match(result.stdout, /\.tokenprof\/reports/);
  });

  it('defaultOutPath builds expected filename', () => {
    const p = defaultOutPath('/repo', 'inspect', 'md', new Date('2026-12-18T18:43:00.000Z'));
    assert.equal(p, path.join('/repo', '.tokenprof', 'reports', 'inspect-20261218-184300.md'));
  });
});
