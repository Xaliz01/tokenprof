'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BIN = path.resolve(__dirname, '../bin/tokenprof.js');
const homes = new Map();

function makeTempWorkspace(prefix = 'tokenprof-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, '.home');
  fs.mkdirSync(home, { recursive: true });
  homes.set(dir, home);
  return dir;
}

function homeFor(dir) {
  if (homes.has(dir)) return homes.get(dir);
  const home = path.join(dir, '.home');
  fs.mkdirSync(home, { recursive: true });
  homes.set(dir, home);
  return home;
}

function rmTemp(dir) {
  homes.delete(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function runCli(args, options = {}) {
  const cwd = options.cwd || process.cwd();
  const home = (options.env && options.env.HOME) || options.home || (options.cwd ? homeFor(options.cwd) : process.env.HOME);
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input: options.input,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, ...(options.env || {}) },
  });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error,
  };
}

function writeSessions(workspaceRoot, events) {
  const dir = path.join(workspaceRoot, '.tokenprof');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sessions.jsonl');
  const body = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

function sampleSessionEvents(overrides = {}) {
  const sessionId = overrides.session_id || 'sess-alpha-11111111';
  const model = overrides.model || 'claude-sonnet-4';
  const base = overrides.base_ts || '2026-03-01T10:00:00.000Z';

  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-01T10:00:01.000Z',
      model,
      tool: 'Grep',
      pattern: 'AcmeCorpSecretWidget',
      path: 'packages/acme-core/src/widget.ts',
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-01T10:00:02.000Z',
      model,
      tool: 'Read',
      path: 'packages/acme-core/src/widget.ts',
      content_chars: 4000,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-01T10:00:03.000Z',
      model,
      tool: 'Read',
      path: 'packages/acme-core/src/widget.ts',
      offset: 1,
      limit: 40,
      content_chars: 800,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-01T10:00:04.000Z',
      model,
      tool: 'Read',
      path: 'packages/acme-core/src/widget.ts',
      content_chars: 4000,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-01T10:00:05.000Z',
      model,
      tool: 'Grep',
      pattern: 'internalBillingPipeline',
      path: 'packages/acme-core',
    },
    {
      adapter: 'cursor',
      event: 'afterShellExecution',
      type: 'shell',
      session_id: sessionId,
      ts: '2026-03-01T10:00:06.000Z',
      model,
      tool: 'Shell',
      command: 'npm test -- packages/acme-core',
      exit_code: 0,
      stdout_chars: 12000,
      stderr_chars: 200,
    },
    {
      adapter: 'cursor',
      event: 'afterShellExecution',
      type: 'shell',
      session_id: sessionId,
      ts: '2026-03-01T10:00:07.000Z',
      model,
      tool: 'Shell',
      command: 'npm test -- packages/acme-core',
      exit_code: 0,
      stdout_chars: 15000,
      stderr_chars: 0,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-01T10:00:08.000Z',
      model,
      tool: 'Write',
      path: 'packages/acme-core/src/widget.ts',
      content_chars: 400,
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-01T10:00:09.000Z',
      model,
      tool: 'Read',
      path: 'packages/acme-core/src/helper.ts',
    },
    {
      adapter: 'cursor',
      event: 'stop',
      type: 'stop',
      session_id: sessionId,
      ts: '2026-03-01T10:05:00.000Z',
      model,
      models: [model],
      metrics: {
        // Additive-style counters (cache_read > input) — legacy / separate reporting.
        input_tokens: 20000,
        output_tokens: 3000,
        cache_read_input_tokens: 80000,
        cache_creation_input_tokens: 5000,
      },
      estimated_cost: 0.1,
    },
  ];
}

function sampleSessionB() {
  const sessionId = 'sess-beta-22222222';
  const model = 'gpt-4o';
  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-02T10:00:01.000Z',
      model,
      tool: 'Read',
      path: 'packages/acme-core/src/widget.ts',
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      ts: '2026-03-02T10:00:02.000Z',
      model,
      tool: 'Write',
      path: 'packages/acme-core/src/widget.ts',
    },
    {
      adapter: 'cursor',
      event: 'afterShellExecution',
      type: 'shell',
      session_id: sessionId,
      ts: '2026-03-02T10:00:03.000Z',
      model,
      tool: 'Shell',
      command: 'npx tsc --noEmit',
      exit_code: 0,
      stdout_chars: 400,
      stderr_chars: 0,
    },
    {
      adapter: 'cursor',
      event: 'stop',
      type: 'stop',
      session_id: sessionId,
      ts: '2026-03-02T10:02:00.000Z',
      model,
      models: [model],
      metrics: {
        // Cursor-style inclusive input (input >= cache_read): uncached = 2500.
        input_tokens: 5000,
        output_tokens: 1200,
        cache_read_input_tokens: 2000,
        cache_creation_input_tokens: 500,
      },
    },
  ];
}

module.exports = {
  BIN,
  makeTempWorkspace,
  homeFor,
  rmTemp,
  runCli,
  writeSessions,
  sampleSessionEvents,
  sampleSessionB,
};
