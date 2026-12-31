'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, runCli, writeSessions, sampleSessionEvents, sampleSessionB } = require('./helpers');
const { CursorAdapter } = require('../src/adapters/cursor');
const { analyzeSession, collectTokenMetrics } = require('../src/lib/analyze');
const { eventsFromClaudeTranscript } = require('../src/adapters/claude-code');
const { eventsFromCodexRollout } = require('../src/adapters/codex');
const { groupSessions } = require('../src/lib/storage');

describe('per-turn attribution', () => {
  it('records generation_id and measures decoded tool_output', () => {
    const adapter = new CursorAdapter();
    const event = adapter.normalize(
      'postToolUse',
      {
        conversation_id: 'conv-turn',
        generation_id: 'gen-1',
        tool_name: 'Read',
        tool_input: { path: 'src/app.ts' },
        tool_output: JSON.stringify({ content: 'hello world' }),
      },
      { workspaceRoot: '/tmp', now: '2026-01-01T00:00:00.000Z' }
    );
    assert.equal(event.generation_id, 'gen-1');
    assert.equal(event.content_chars, 'hello world'.length);

    const timed = adapter.normalize(
      'postToolUse',
      {
        conversation_id: 'conv-turn',
        generation_id: 'gen-1',
        tool_name: 'Read',
        tool_input: { path: 'src/app.ts' },
        tool_output: JSON.stringify({ content: 'hello world' }),
        duration: 240,
        tool_use_id: 'tool-read-1',
        transcript_path: '/tmp/agent-transcripts/conv-turn/conv-turn.jsonl',
      },
      { workspaceRoot: '/tmp', now: '2026-01-01T00:00:00.240Z' }
    );
    assert.equal(timed.duration_ms, 240);
    assert.equal(timed.tool_use_id, 'tool-read-1');
    assert.equal(timed.transcript_path, '/tmp/agent-transcripts/conv-turn/conv-turn.jsonl');
  });

  it('dedupes stop metrics that share a generation_id', () => {
    const metrics = collectTokenMetrics({
      models: ['claude-sonnet-4'],
      events: [
        {
          type: 'stop',
          generation_id: 'gen-1',
          metrics: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 },
        },
        {
          type: 'stop',
          generation_id: 'gen-1',
          metrics: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 },
        },
        {
          type: 'stop',
          generation_id: 'gen-2',
          metrics: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 },
        },
      ],
    });
    assert.equal(metrics.input_tokens, 150);
    assert.equal(metrics.output_tokens, 15);
  });

  it('groups turns by start time and cuts replay at preCompact', () => {
    const adapter = new CursorAdapter();
    const compact = adapter.normalize(
      'preCompact',
      { conversation_id: 's', generation_id: 'g2', context_tokens: 120000, trigger: 'auto' },
      { now: '2026-01-01T00:00:03.000Z' }
    );
    assert.equal(compact.type, 'compact');
    assert.equal(compact.context_tokens, 120000);

    const session = {
      session_id: 's',
      models: ['claude-sonnet-4'],
      events: [
        { type: 'tool', tool: 'Read', path: 'a.ts', generation_id: 'g1', ts: '2026-01-01T00:00:01.000Z', duration_ms: 100, content_chars: 4000 },
        { type: 'tool', tool: 'Read', path: 'a.ts', generation_id: 'g2', ts: '2026-01-01T00:00:02.000Z', duration_ms: 100, content_chars: 4000 },
        compact,
        { type: 'tool', tool: 'Write', path: 'a.ts', generation_id: 'g3', ts: '2026-01-01T00:00:04.000Z', duration_ms: 100 },
        {
          type: 'stop',
          generation_id: 'g1',
          metrics: { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      ],
    };
    const analysis = analyzeSession(session, {});
    assert.equal(analysis.turn_source, 'timestamp');
    assert.equal(analysis.total_llm_turns, 3);
    assert.equal(analysis.compactions, 1);
    const hot = analysis.hottest_files.find((file) => file.path === 'a.ts');
    assert.ok(hot);
    assert.equal(hot.repeated, true);
  });
});

describe('success-gated compare and bench', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-bench-');
    writeSessions(dir, [...sampleSessionEvents(), ...sampleSessionB()]);
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('refuses compare --require-success until both sessions passed', () => {
    const blocked = runCli(['compare', 'sess-alpha', 'sess-beta', '--require-success'], { cwd: dir });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /require-success/);

    assert.equal(runCli(['mark', 'sess-alpha', '--task', 'fix-login', '--pass'], { cwd: dir }).status, 0);
    assert.equal(runCli(['mark', 'sess-beta', '--task', 'fix-login', '--fail'], { cwd: dir }).status, 0);
    const failed = runCli(['compare', 'sess-alpha', 'sess-beta', '--require-success', '--task', 'fix-login'], { cwd: dir });
    assert.notEqual(failed.status, 0);

    assert.equal(runCli(['mark', 'sess-beta', '--task', 'fix-login', '--pass'], { cwd: dir }).status, 0);
    const ok = runCli(['compare', 'sess-alpha', 'sess-beta', '--require-success', '--task', 'fix-login'], { cwd: dir });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Success gate/);
    assert.match(ok.stdout, /fix-login/);
  });

  it('records bench runs and excludes failures from the cost delta', () => {
    fs.writeFileSync(
      path.join(dir, 'tokenprof.bench.json'),
      JSON.stringify({ tasks: [{ id: 'fix-login', check: 'node -e "process.exit(0)"' }] }, null, 2)
    );
    const first = runCli(['bench', 'record', 'sess-alpha', '--task', 'fix-login'], { cwd: dir });
    assert.equal(first.status, 0, first.stderr);

    fs.writeFileSync(
      path.join(dir, 'tokenprof.bench.json'),
      JSON.stringify({ tasks: [{ id: 'fix-login', check: 'node -e "process.exit(1)"' }] }, null, 2)
    );
    const failed = runCli(['bench', 'record', 'sess-beta', '--task', 'fix-login'], { cwd: dir });
    assert.notEqual(failed.status, 0);

    const report = runCli(['bench', 'report'], { cwd: dir });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /1\/2 passing/);
    assert.match(report.stdout, /two successful runs/);
  });
});

describe('claude and codex ingest', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-ingest-ext-');
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('dedupes Claude usage by message id and keeps tool sizes', () => {
    const transcript = path.join(dir, 'sess.jsonl');
    const usage = {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 5,
    };
    const rows = [
      {
        type: 'assistant',
        timestamp: '2026-04-01T00:00:01.000Z',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4',
          usage,
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }],
        },
      },
      {
        type: 'assistant',
        timestamp: '2026-04-01T00:00:01.000Z',
        message: { id: 'msg-1', model: 'claude-sonnet-4', usage, content: [{ type: 'text', text: 'ok' }] },
      },
      {
        type: 'user',
        timestamp: '2026-04-01T00:00:02.000Z',
        message: { content: [{ type: 'tool_result', content: 'file body' }] },
      },
    ];
    fs.writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const events = eventsFromClaudeTranscript(transcript, 'sess');
    const stops = events.filter((event) => event.type === 'stop');
    assert.equal(stops.length, 1);
    assert.equal(stops[0].metrics.input_tokens, 100);
    const read = events.find((event) => event.tool === 'Read');
    assert.equal(read.content_chars, 'file body'.length);

    const analysis = analyzeSession(groupSessions(events)[0], {});
    assert.equal(analysis.metrics.input_tokens, 100);
    assert.equal(read.generation_id, 'msg-1');
    assert.equal(stops[0].generation_id, 'msg-1');
    assert.equal(analysis.turns[0].measured, true);
    assert.equal(analysis.turns[0].metrics.input_tokens, 100);
  });

  it('measures Claude turns when the transcript also carries a prompt id', () => {
    const transcript = path.join(dir, 'prompt.jsonl');
    const rows = [
      {
        type: 'assistant',
        timestamp: '2026-04-01T00:00:01.000Z',
        promptId: 'prompt-1',
        message: {
          id: 'msg-a',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 40, output_tokens: 8, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }],
        },
      },
      {
        type: 'assistant',
        timestamp: '2026-04-01T00:00:04.000Z',
        promptId: 'prompt-1',
        message: {
          id: 'msg-b',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 60, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }],
        },
      },
    ];
    fs.writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const events = eventsFromClaudeTranscript(transcript, 'sess');
    const analysis = analyzeSession(groupSessions(events)[0], {});
    assert.equal(analysis.metrics.input_tokens, 100);
    assert.equal(analysis.turns.length, 2);
    assert.deepEqual(analysis.turns.map((turn) => turn.generation_id), ['msg-a', 'msg-b']);
    assert.equal(analysis.turns.every((turn) => turn.measured), true);
    assert.equal(analysis.turns[0].metrics.input_tokens, 40);
    assert.equal(analysis.turns[1].metrics.input_tokens, 60);
  });

  it('keeps the last Codex cumulative token snapshot', () => {
    const rollout = path.join(dir, 'rollout.jsonl');
    const rows = [
      { type: 'session_meta', payload: { cwd: dir, model: 'gpt-5' } },
      { type: 'function_call', timestamp: '2026-04-01T00:00:01.000Z', payload: { type: 'function_call', name: 'shell', arguments: '{"command":"npm test"}' } },
      { type: 'function_call_output', payload: { type: 'function_call_output', output: 'FAIL '.repeat(20) } },
      { payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } } } },
      { payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 250, cached_input_tokens: 80, output_tokens: 30 } } } },
    ];
    fs.writeFileSync(rollout, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const parsed = eventsFromCodexRollout(rollout);
    const stops = parsed.events.filter((event) => event.type === 'stop');
    assert.equal(stops.length, 1);
    assert.equal(stops[0].metrics.input_tokens, 250);
    assert.equal(stops[0].metrics.cache_read_input_tokens, 80);
    const shell = parsed.events.find((event) => event.type === 'shell');
    assert.equal(shell.command, 'npm test');
    assert.ok(shell.stdout_chars > 0);
    assert.equal(stops[0].generation_id, shell.generation_id);
    const analysis = analyzeSession(groupSessions(parsed.events)[0], {});
    assert.equal(analysis.turns.length, 1);
    assert.equal(analysis.turns[0].measured, true);
    assert.equal(analysis.turns[0].metrics.input_tokens, 250);
  });

  it('measures an older Codex snapshot stored as session:final', () => {
    const analysis = analyzeSession({
      session_id: 'rollout',
      models: ['gpt-5'],
      events: [
        {
          adapter: 'codex',
          type: 'shell',
          tool: 'Shell',
          session_id: 'rollout',
          generation_id: 'rollout:1',
          command: 'npm test',
          stdout_chars: 12,
          ts: '2026-04-01T00:00:01.000Z',
        },
        {
          adapter: 'codex',
          type: 'stop',
          session_id: 'rollout',
          generation_id: 'rollout:final',
          model: 'gpt-5',
          metrics: { input_tokens: 250, output_tokens: 30, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 },
        },
      ],
    }, {});
    assert.equal(analysis.turns[0].measured, true);
    assert.equal(analysis.turns[0].metrics.input_tokens, 250);
  });

  it('ingests a Claude transcript directory into the workspace ledger', () => {
    const projects = path.join(dir, 'claude-projects');
    const slug = dir.replace(/[\\/]/g, '-');
    const sessionDir = path.join(projects, slug);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'abc.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-04-01T00:00:01.000Z',
        message: {
          id: 'msg-9',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'TODO' } }],
        },
      }) + '\n'
    );

    const result = runCli(['ingest', '--adapter', 'claude-code'], {
      cwd: dir,
      env: { TOKENPROF_CLAUDE_DIR: projects },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Ingested/);
    const report = runCli(['report', '--json'], { cwd: dir });
    assert.equal(report.status, 0, report.stderr);
    const data = JSON.parse(report.stdout);
    assert.equal(data.sessions.length, 1);
    assert.equal(data.sessions[0].input_tokens, 12);

    const again = runCli(['ingest', '--adapter', 'claude-code'], {
      cwd: dir,
      env: { TOKENPROF_CLAUDE_DIR: projects },
    });
    assert.equal(again.status, 0, again.stderr);
    const reportAgain = runCli(['report', '--json'], { cwd: dir });
    const againData = JSON.parse(reportAgain.stdout);
    assert.equal(againData.sessions.length, 1);
    assert.equal(againData.sessions[0].input_tokens, 12);
  });

  it('matches parallel Claude tool results by tool_use_id', () => {
    const transcript = path.join(dir, 'parallel.jsonl');
    const rows = [
      {
        type: 'assistant',
        timestamp: '2026-04-01T00:00:01.000Z',
        message: {
          id: 'msg-par',
          model: 'claude-sonnet-4',
          content: [
            { type: 'tool_use', id: 'tool-a', name: 'Read', input: { file_path: 'a.ts' } },
            { type: 'tool_use', id: 'tool-b', name: 'Read', input: { file_path: 'b.ts' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-04-01T00:00:02.000Z',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-b', content: 'bbbb' },
            { type: 'tool_result', tool_use_id: 'tool-a', content: 'aaaaaaaa' },
          ],
        },
      },
    ];
    fs.writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const events = eventsFromClaudeTranscript(transcript, 'sess');
    const a = events.find((event) => event.path === 'a.ts');
    const b = events.find((event) => event.path === 'b.ts');
    assert.equal(a.content_chars, 8);
    assert.equal(b.content_chars, 4);
  });

  it('records a Claude PostToolUse hook when --adapter is omitted', () => {
    const result = runCli(['hook', 'PostToolUse', '--root', dir], {
      cwd: dir,
      input: JSON.stringify({
        session_id: 'claude-live',
        prompt_id: 'prompt-live',
        tool_name: 'Read',
        tool_input: { file_path: 'src/a.ts' },
        tool_response: { content: 'hello' },
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const events = fs.readFileSync(path.join(dir, '.tokenprof', 'sessions.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(events.length, 1);
    assert.equal(events[0].adapter, 'claude-code');
    assert.equal(events[0].generation_id, 'prompt-live');
    assert.equal(events[0].content_chars, 5);
  });

  it('reads Claude Stop usage from transcript_path and keys it by prompt_id', () => {
    const transcript = path.join(dir, 'live.jsonl');
    fs.writeFileSync(
      transcript,
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-04-01T00:00:01.000Z',
        promptId: 'prompt-live',
        message: {
          id: 'msg-live',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 80, output_tokens: 12, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/a.ts' } }],
        },
      }) + '\n'
    );

    assert.equal(runCli(['hook', 'PostToolUse', '--adapter', 'claude-code', '--root', dir], {
      cwd: dir,
      input: JSON.stringify({
        session_id: 'claude-live',
        prompt_id: 'prompt-live',
        tool_name: 'Read',
        tool_input: { file_path: 'src/a.ts' },
        tool_response: { content: 'hello' },
      }),
    }).status, 0);

    const stop = runCli(['hook', 'Stop', '--adapter', 'claude-code', '--root', dir], {
      cwd: dir,
      input: JSON.stringify({
        session_id: 'claude-live',
        prompt_id: 'prompt-live',
        transcript_path: transcript,
        cwd: dir,
      }),
    });
    assert.equal(stop.status, 0, stop.stderr);

    const inspect = runCli(['inspect', 'claude-live', '--json'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    const data = JSON.parse(inspect.stdout);
    assert.equal(data.metrics.input_tokens, 80);
    assert.equal(data.turns.length, 1);
    assert.equal(data.turns[0].generation_id, 'prompt-live');
    assert.equal(data.turns[0].measured, true);
    assert.equal(data.turns[0].metrics.input_tokens, 80);
  });

  it('does not mark a Claude Stop as measured when usage is missing', () => {
    assert.equal(runCli(['hook', 'PostToolUse', '--adapter', 'claude-code', '--root', dir], {
      cwd: dir,
      input: JSON.stringify({
        session_id: 'claude-empty',
        prompt_id: 'prompt-empty',
        tool_name: 'Read',
        tool_input: { file_path: 'src/a.ts' },
        tool_response: { content: 'hello' },
      }),
    }).status, 0);

    const stop = runCli(['hook', 'Stop', '--adapter', 'claude-code', '--root', dir], {
      cwd: dir,
      input: JSON.stringify({
        session_id: 'claude-empty',
        prompt_id: 'prompt-empty',
        cwd: dir,
      }),
    });
    assert.equal(stop.status, 0, stop.stderr);

    const inspect = runCli(['inspect', 'claude-empty', '--json'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    const data = JSON.parse(inspect.stdout);
    assert.equal(data.turns.length, 1);
    assert.equal(data.turns[0].measured, false);
    assert.equal(data.metrics.input_tokens, 0);
  });

  it('skips Codex rollouts with a missing or foreign cwd', () => {
    const sessions = path.join(dir, 'codex-sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const writeRollout = (name, cwd) => {
      const rows = [
        { type: 'session_meta', payload: { ...(cwd ? { cwd } : {}), model: 'gpt-5' } },
        { type: 'function_call', payload: { type: 'function_call', name: 'shell', arguments: '{"command":"echo hi"}', session_id: name } },
        { payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9, output_tokens: 1 } } } },
      ];
      fs.writeFileSync(path.join(sessions, `${name}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    };
    writeRollout('match', dir);
    writeRollout('missing', null);
    writeRollout('foreign', path.join(dir, 'other-workspace'));

    const result = runCli(['ingest', '--adapter', 'codex'], {
      cwd: dir,
      env: { TOKENPROF_CODEX_DIR: sessions },
    });
    assert.equal(result.status, 0, result.stderr);
    const report = runCli(['report', '--json'], { cwd: dir });
    const data = JSON.parse(report.stdout);
    assert.equal(data.sessions.length, 1);
    assert.equal(data.sessions[0].session_id, 'match');
  });
});
