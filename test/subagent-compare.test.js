'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { makeTempWorkspace, rmTemp, runCli, writeSessions } = require('./helpers');
const { readEvents, loadSessions, findSession } = require('../src/lib/storage');
const { analyzeSession, compareSessions } = require('../src/lib/analyze');
const { readSubagentMap } = require('../src/lib/subagents');
const { formatCompare } = require('../src/lib/format');

function hook(dir, event, payload) {
  return runCli(['hook', event, '--root', dir], {
    cwd: dir,
    input: JSON.stringify(payload),
  });
}

describe('subagent session linking for compare', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-subcmp-');
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('folds a real Cursor child conversation onto the parent after subagentStop', () => {
    hook(dir, 'postToolUse', {
      conversation_id: 'parent-a',
      generation_id: 'gen-parent',
      tool_name: 'Read',
      tool_input: { path: 'README.md' },
      workspace_root: dir,
    });
    hook(dir, 'subagentStart', {
      conversation_id: 'parent-a',
      parent_conversation_id: 'parent-a',
      generation_id: 'parent-a',
      session_id: 'parent-a',
      subagent_id: 'tool-task-1',
      tool_call_id: 'tool-task-1',
      subagent_type: 'explore',
      task: 'Explore auth',
      workspace_root: dir,
    });
    hook(dir, 'postToolUse', {
      conversation_id: 'child-a',
      generation_id: 'gen-child',
      tool_name: 'Grep',
      tool_input: { pattern: 'login' },
      workspace_root: dir,
    });
    hook(dir, 'subagentStop', {
      conversation_id: 'parent-a',
      parent_conversation_id: 'parent-a',
      subagent_id: 'tool-task-1',
      subagent_type: 'explore',
      child_conversation_id: 'child-a',
      status: 'completed',
      duration_ms: 1200,
      task: 'Explore auth',
      workspace_root: dir,
    });

    const map = readSubagentMap(dir);
    assert.equal(map['child-a'], 'parent-a');
    assert.equal(map['tool-task-1'], 'parent-a');

    const sessions = loadSessions(dir);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].session_id, 'parent-a');
    assert.equal(findSession(sessions, 'child-a').session_id, 'parent-a');

    const analysis = analyzeSession(sessions[0], { workspaceRoot: dir });
    assert.equal(analysis.subagents.started, 1);
    assert.equal(analysis.subagents.parent_tool_calls, 1);
    assert.equal(analysis.subagents.subagent_tool_calls, 1);
    assert.equal(analysis.subagents.children.length, 1);
    assert.equal(analysis.subagents.children[0].tool_calls, 1);
    assert.equal(analysis.tools.Read, 1);
    assert.equal(analysis.tools.Grep, 1);

    const report = runCli(['report'], { cwd: dir });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /parent-a/);
    assert.doesNotMatch(report.stdout, /child-a/);
    assert.match(report.stdout, /Subs/);

    const inspect = runCli(['inspect', 'child-a'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.match(inspect.stdout, /Session: parent-a/);
    assert.match(inspect.stdout, /1 parent · 1 subagent/);
    assert.match(inspect.stdout, /explore/);
  });

  it('links a child conversation from parent_agent_id and transcript_path', () => {
    hook(dir, 'subagentStart', {
      conversation_id: 'parent-b',
      parent_conversation_id: 'parent-b',
      subagent_id: 'tool-task-2',
      subagent_type: 'shell',
      workspace_root: dir,
    });
    const tool = hook(dir, 'postToolUse', {
      conversation_id: 'child-b',
      parent_agent_id: 'parent-b',
      parent_tool_call_id: 'tool-task-2',
      transcript_path: `${dir}/agent-transcripts/parent-b/subagents/child-b.jsonl`,
      tool_name: 'Shell',
      tool_input: { command: 'ls' },
      workspace_root: dir,
    });
    assert.equal(tool.status, 0, tool.stderr);

    const events = readEvents(dir);
    const shell = events.find((event) => event.tool === 'Shell');
    assert.equal(shell.session_id, 'parent-b');
    assert.equal(shell.source_conversation_id, 'child-b');
    assert.equal(loadSessions(dir).length, 1);
  });

  it('folds an older unlinked child conversation when only one parent window matches', () => {
    writeSessions(dir, [
      {
        session_id: 'parent-old',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'src/a.ts',
        ts: '2026-03-01T10:00:00.000Z',
      },
      {
        session_id: 'parent-old',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'tool-old',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:05.000Z',
      },
      {
        session_id: 'child-old',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Grep',
        pattern: 'auth',
        ts: '2026-03-01T10:00:08.000Z',
      },
      {
        session_id: 'parent-old',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'tool-old',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:20.000Z',
      },
    ]);

    const sessions = loadSessions(dir);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].session_id, 'parent-old');
    const analysis = analyzeSession(sessions[0], { workspaceRoot: dir });
    assert.equal(analysis.subagents.subagent_tool_calls, 1);
    assert.equal(analysis.tools.Grep, 1);
  });

  it('does not fold a later parent session into an earlier subagent window', () => {
    writeSessions(dir, [
      {
        session_id: 'parent-explore',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'tool-explore',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:00.000Z',
      },
      {
        session_id: 'parent-explore',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'tool-explore',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:04.000Z',
      },
      {
        session_id: 'parent-explore',
        type: 'stop',
        event: 'stop',
        ts: '2026-03-01T10:00:05.000Z',
        metrics: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
      {
        session_id: 'parent-main',
        type: 'tool',
        event: 'postToolUse',
        tool: 'MCP:docs:search',
        ts: '2026-03-01T10:00:06.000Z',
      },
      {
        session_id: 'parent-main',
        type: 'stop',
        event: 'stop',
        ts: '2026-03-01T10:00:07.000Z',
        metrics: { input_tokens: 5000, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    ]);

    const sessions = loadSessions(dir);
    assert.equal(sessions.length, 2);
    assert.deepEqual(sessions.map((session) => session.session_id).sort(), ['parent-explore', 'parent-main']);
    const main = analyzeSession(findSession(sessions, 'parent-main'), { workspaceRoot: dir });
    assert.equal(main.metrics.input_tokens, 5000);
    assert.equal(main.subagents.subagent_tool_calls, 0);
  });

  it('records the subagent model and transcript path from Cursor subagent hooks', () => {
    hook(dir, 'subagentStart', {
      conversation_id: 'parent-model',
      parent_conversation_id: 'parent-model',
      subagent_id: 'tool-model',
      subagent_type: 'explore',
      model: 'composer-2.5',
      subagent_model: 'claude-opus-5',
      workspace_root: dir,
    });
    hook(dir, 'subagentStop', {
      conversation_id: 'parent-model',
      parent_conversation_id: 'parent-model',
      subagent_id: 'tool-model',
      subagent_type: 'explore',
      model: 'composer-2.5',
      subagent_model: 'claude-opus-5',
      transcript_path: `${dir}/agent-transcripts/parent-model/parent-model.jsonl`,
      agent_transcript_path: `${dir}/agent-transcripts/parent-model/subagents/child-model.jsonl`,
      workspace_root: dir,
    });
    const events = readEvents(dir);
    const start = events.find((event) => event.event === 'subagentStart');
    const stop = events.find((event) => event.event === 'subagentStop');
    assert.equal(start.model, 'claude-opus-5');
    assert.equal(stop.model, 'claude-opus-5');
    assert.match(stop.transcript_path, /subagents\/child-model\.jsonl$/);
  });

  it('warns that compare cost is parent-only when a session used a subagent', () => {
    writeSessions(dir, [
      {
        session_id: 'parent-warn',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'tool-warn',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:00.000Z',
      },
      {
        session_id: 'parent-warn',
        type: 'stop',
        event: 'stop',
        model: 'composer-2.5',
        ts: '2026-03-01T10:00:02.000Z',
        metrics: { input_tokens: 200, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
      {
        session_id: 'parent-plain',
        type: 'stop',
        event: 'stop',
        model: 'composer-2.5',
        ts: '2026-03-01T11:00:00.000Z',
        metrics: { input_tokens: 800, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    ]);
    const comparison = compareSessions(
      analyzeSession(findSession(loadSessions(dir), 'parent-plain'), { workspaceRoot: dir }),
      analyzeSession(findSession(loadSessions(dir), 'parent-warn'), { workspaceRoot: dir })
    );
    assert.match(comparison.subagent_warning, /parent-only/);
    assert.match(comparison.subagent_warning, /Cost with subagent estimate/);
    const text = formatCompare(comparison);
    assert.match(text, /parent-only/);
  });

  it('compares two parent sessions by parent and subagent work', () => {
    writeSessions(dir, [
      {
        session_id: 'sess-one',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'a.ts',
        ts: '2026-03-01T10:00:00.000Z',
      },
      {
        session_id: 'sess-one',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-one',
        subagent_type: 'explore',
        task: 'Explore one',
        ts: '2026-03-01T10:00:01.000Z',
      },
      {
        session_id: 'sess-one',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Grep',
        pattern: 'one',
        source_conversation_id: 'child-one',
        ts: '2026-03-01T10:00:02.000Z',
      },
      {
        session_id: 'sess-one',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'sub-one',
        child_conversation_id: 'child-one',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:03.000Z',
      },
      {
        session_id: 'sess-two',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'b.ts',
        ts: '2026-03-01T11:00:00.000Z',
      },
      {
        session_id: 'sess-two',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Write',
        path: 'b.ts',
        ts: '2026-03-01T11:00:01.000Z',
      },
      {
        session_id: 'sess-two',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-two-a',
        subagent_type: 'explore',
        ts: '2026-03-01T11:00:02.000Z',
      },
      {
        session_id: 'sess-two',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-two-b',
        subagent_type: 'shell',
        ts: '2026-03-01T11:00:02.500Z',
      },
      {
        session_id: 'sess-two',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Grep',
        pattern: 'two',
        source_conversation_id: 'child-two-a',
        ts: '2026-03-01T11:00:03.000Z',
      },
      {
        session_id: 'sess-two',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'c.ts',
        source_conversation_id: 'child-two-a',
        ts: '2026-03-01T11:00:04.000Z',
      },
      {
        session_id: 'sess-two',
        type: 'shell',
        event: 'afterShellExecution',
        tool: 'Shell',
        command: 'npm test',
        source_conversation_id: 'child-two-b',
        stdout_chars: 20,
        ts: '2026-03-01T11:00:05.000Z',
      },
    ]);

    const sessions = loadSessions(dir);
    const a = analyzeSession(findSession(sessions, 'sess-one'), { workspaceRoot: dir });
    const b = analyzeSession(findSession(sessions, 'sess-two'), { workspaceRoot: dir });
    const comparison = compareSessions(a, b);
    const parentTools = comparison.rows.find((row) => row.metric === 'Parent tool calls');
    const subTools = comparison.rows.find((row) => row.metric === 'Subagent tool calls');
    const started = comparison.rows.find((row) => row.metric === 'Subagents started');
    assert.equal(parentTools.a_raw, 1);
    assert.equal(parentTools.b_raw, 2);
    assert.equal(subTools.a_raw, 1);
    assert.equal(subTools.b_raw, 3);
    assert.equal(started.a_raw, 1);
    assert.equal(started.b_raw, 2);

    const text = formatCompare(comparison);
    assert.match(text, /1 subagent/);
    assert.match(text, /2 subagents/);
    assert.match(text, /Parent tool calls/);
    assert.match(text, /Subagent tool calls/);

    const cli = runCli(['compare', 'child-one', 'sess-two'], { cwd: dir });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /sess-one/);
    assert.match(cli.stdout, /sess-two/);
    assert.match(cli.stdout, /subagent tools/);
  });

  it('attributes re-reads and waste to the subagent that caused them', () => {
    const events = [
      {
        session_id: 'parent-waste',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'src/parent.ts',
        ts: '2026-03-01T10:00:00.000Z',
      },
      {
        session_id: 'parent-waste',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-hot',
        subagent_type: 'explore',
        task: 'Re-read the widget',
        ts: '2026-03-01T10:00:01.000Z',
      },
      {
        session_id: 'parent-waste',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-quiet',
        subagent_type: 'shell',
        task: 'Run one search',
        ts: '2026-03-01T10:00:01.500Z',
      },
    ];
    for (let i = 0; i < 4; i += 1) {
      events.push({
        session_id: 'parent-waste',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'src/widget.ts',
        source_conversation_id: 'child-hot',
        ts: `2026-03-01T10:00:0${2 + i}.000Z`,
      });
    }
    events.push(
      {
        session_id: 'parent-waste',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Grep',
        pattern: 'quiet',
        source_conversation_id: 'child-quiet',
        ts: '2026-03-01T10:00:07.000Z',
      },
      {
        session_id: 'parent-waste',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'sub-hot',
        child_conversation_id: 'child-hot',
        subagent_type: 'explore',
        task: 'Re-read the widget',
        status: 'completed',
        ts: '2026-03-01T10:00:08.000Z',
      },
      {
        session_id: 'parent-waste',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'sub-quiet',
        child_conversation_id: 'child-quiet',
        subagent_type: 'shell',
        task: 'Run one search',
        status: 'completed',
        ts: '2026-03-01T10:00:09.000Z',
      }
    );
    writeSessions(dir, events);

    const session = findSession(loadSessions(dir), 'parent-waste');
    const analysis = analyzeSession(session, { workspaceRoot: dir });
    const hot = analysis.subagents.children.find((child) => child.id === 'sub-hot');
    const quiet = analysis.subagents.children.find((child) => child.id === 'sub-quiet');

    assert.equal(analysis.hottest_files.some((file) => file.path === 'src/widget.ts' && file.read_count === 4), true);
    assert.equal(analysis.subagents.parent.tool_calls, 1);
    assert.equal(analysis.subagents.parent.repeated_read_files, 0);
    assert.equal(hot.tool_calls, 4);
    assert.equal(hot.repeated_read_files, 1);
    assert.equal(hot.hottest_files[0].path, 'src/widget.ts');
    assert.equal(hot.hottest_files[0].read_count, 4);
    assert.equal(hot.waste_signals.some((signal) => signal.type === 'repeated_reads'), true);
    assert.equal(quiet.tool_calls, 1);
    assert.equal(quiet.grep_count, 1);
    assert.equal(quiet.repeated_read_files, 0);
    assert.equal(quiet.waste_signals.length, 0);

    const inspect = runCli(['inspect', 'parent-waste'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.match(inspect.stdout, /src\/widget\.ts/);
    assert.match(inspect.stdout, /sub-hot/);
    assert.match(inspect.stdout, /repeated_reads|re-read multiple times|Re-read src\/widget\.ts/);
    assert.match(inspect.stdout, /Parent work/);

    const compare = runCli(['compare', 'parent-waste', 'parent-waste'], { cwd: dir });
    assert.equal(compare.status, 0, compare.stderr);
    assert.match(compare.stdout, /waste by actor/);
    assert.match(compare.stdout, /sub-hot/);
  });
});
