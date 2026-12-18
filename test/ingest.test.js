'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, runCli } = require('./helpers');
const { CursorAdapter } = require('../src/adapters/cursor');
const { resolveWorkspaceRoot } = require('../src/lib/workspace');
const { readEvents, groupSessions } = require('../src/lib/storage');
const { estimateCost, lookupPricing } = require('../src/lib/pricing');

describe('Cursor hook ingestion', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-ingest-');
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('normalizes postToolUse Read with path/offset/limit', () => {
    const adapter = new CursorAdapter();
    const event = adapter.normalize(
      'postToolUse',
      {
        conversation_id: 'conv-1',
        model: 'claude-sonnet-4',
        tool_name: 'Read',
        tool_input: { path: 'src/app.ts', offset: 10, limit: 50 },
        timestamp: '2026-01-01T00:00:00.000Z',
      },
      { workspaceRoot: dir, now: '2026-01-01T00:00:00.000Z' }
    );

    assert.equal(event.type, 'tool');
    assert.equal(event.tool, 'Read');
    assert.equal(event.path, 'src/app.ts');
    assert.equal(event.offset, 10);
    assert.equal(event.limit, 50);
    assert.equal(event.session_id, 'conv-1');
    assert.equal(event.adapter, 'cursor');
  });

  it('normalizes Grep patterns from postToolUse', () => {
    const adapter = new CursorAdapter();
    const event = adapter.normalize(
      'postToolUse',
      {
        sessionId: 's2',
        toolName: 'Grep',
        input: { pattern: 'TODO|FIXME', glob: '**/*.ts' },
      },
      { workspaceRoot: dir, now: '2026-01-01T00:00:00.000Z' }
    );
    assert.equal(event.pattern, 'TODO|FIXME');
    assert.equal(event.glob, '**/*.ts');
  });

  it('normalizes afterShellExecution with exit code and output sizes', () => {
    const adapter = new CursorAdapter();
    const event = adapter.normalize(
      'afterShellExecution',
      {
        conversation_id: 'conv-1',
        command: 'npm test',
        exit_code: 1,
        stdout: 'x'.repeat(1000),
        stderr: 'e'.repeat(20),
      },
      { workspaceRoot: dir, now: '2026-01-01T00:00:00.000Z' }
    );
    assert.equal(event.type, 'shell');
    assert.equal(event.command, 'npm test');
    assert.equal(event.exit_code, 1);
    assert.equal(event.stdout_chars, 1000);
    assert.equal(event.stderr_chars, 20);
  });

  it('normalizes stop token metrics and pricing estimate', () => {
    const adapter = new CursorAdapter();
    const event = adapter.normalize(
      'stop',
      {
        conversation_id: 'conv-1',
        model: 'claude-opus-4',
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 100,
        },
      },
      { workspaceRoot: dir, now: '2026-01-01T00:00:00.000Z' }
    );
    assert.equal(event.type, 'stop');
    assert.equal(event.metrics.input_tokens, 1000);
    assert.equal(event.metrics.output_tokens, 500);
    assert.equal(event.metrics.cache_read_input_tokens, 2000);
    assert.equal(event.metrics.cache_creation_input_tokens, 100);

    const cost = estimateCost(event.metrics, event.model);
    const pricing = lookupPricing('claude-opus-4');
    assert.ok(pricing.input > 0);
    assert.ok(cost > 0);
  });

  it('resolves multi-root workspace from payload workspace_roots', () => {
    const nested = path.join(dir, 'apps', 'web');
    fs.mkdirSync(nested, { recursive: true });
    const root = resolveWorkspaceRoot({
      payload: { workspace_roots: [dir] },
      cwd: nested,
    });
    assert.equal(root, path.resolve(dir));
  });

  it('hook command appends events to sessions.jsonl without failing agent', () => {
    const payload = {
      conversation_id: 'hook-sess-1',
      model: 'gpt-4o',
      tool_name: 'Read',
      tool_input: { path: 'README.md' },
      workspace_root: dir,
      timestamp: '2026-04-01T12:00:00.000Z',
    };

    const result = runCli(['hook', 'postToolUse'], {
      cwd: dir,
      input: JSON.stringify(payload),
    });
    assert.equal(result.status, 0, result.stderr);
    // Passive: no agent-facing warning JSON required
    assert.ok(!/block|warning|deny/i.test(result.stdout));

    const events = readEvents(dir);
    assert.equal(events.length, 1);
    assert.equal(events[0].session_id, 'hook-sess-1');
    assert.equal(events[0].path, 'README.md');
  });

  it('hook stop records estimated_cost', () => {
    const payload = {
      conversation_id: 'hook-sess-2',
      model: 'gemini-2.5-pro',
      workspace_roots: [dir],
      token_usage: {
        input_tokens: 10000,
        output_tokens: 2000,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 1000,
      },
    };
    const result = runCli(['hook', 'stop'], {
      cwd: dir,
      input: JSON.stringify(payload),
    });
    assert.equal(result.status, 0, result.stderr);
    const events = readEvents(dir);
    assert.equal(events[0].type, 'stop');
    assert.ok(events[0].estimated_cost > 0);
  });

  it('groups sessions by session_id', () => {
    const file = path.join(dir, '.tokenprof', 'sessions.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ session_id: 'a', ts: '2026-01-01T00:00:00.000Z', type: 'tool', tool: 'Read' }),
        JSON.stringify({ session_id: 'b', ts: '2026-01-01T01:00:00.000Z', type: 'tool', tool: 'Write' }),
        JSON.stringify({ session_id: 'a', ts: '2026-01-01T00:01:00.000Z', type: 'stop', metrics: { input_tokens: 1 } }),
      ].join('\n') + '\n'
    );
    const sessions = groupSessions(readEvents(dir));
    assert.equal(sessions.length, 2);
    assert.equal(sessions.find((s) => s.session_id === 'a').events.length, 2);
  });

  it('pricing falls back gracefully for unknown models', () => {
    const pricing = lookupPricing('totally-unknown-model-xyz');
    assert.equal(pricing.match, 'default');
    assert.ok(estimateCost({ input_tokens: 1000, output_tokens: 100 }, 'mystery') > 0);
  });
});
