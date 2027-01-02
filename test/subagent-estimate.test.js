'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, runCli, writeSessions } = require('./helpers');
const { loadSessions, findSession } = require('../src/lib/storage');
const { analyzeSession, compareSessions } = require('../src/lib/analyze');
const { formatCompare, formatInspect } = require('../src/lib/format');
const { charsToTokens } = require('../src/lib/waste-impact');
const { estimateCost } = require('../src/lib/pricing');

function writeTranscript(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function userMessage(text) {
  return { role: 'user', message: { content: [{ type: 'text', text }] } };
}

function assistantText(text) {
  return { role: 'assistant', message: { content: [{ type: 'text', text }] } };
}

function assistantRead() {
  return {
    role: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Read', input: { path: 'src/a.ts' } }] },
  };
}

describe('subagent cost estimate', () => {
  let dir;
  let previousProjects;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-subest-');
    previousProjects = process.env.TOKENPROF_CURSOR_PROJECTS;
    process.env.TOKENPROF_CURSOR_PROJECTS = path.join(dir, 'no-cursor-projects');
  });

  afterEach(() => {
    if (previousProjects == null) delete process.env.TOKENPROF_CURSOR_PROJECTS;
    else process.env.TOKENPROF_CURSOR_PROJECTS = previousProjects;
    rmTemp(dir);
  });

  function parentTranscript() {
    return path.join(dir, 'agent-transcripts', 'parent-est', 'parent-est.jsonl');
  }

  function childTranscript() {
    return path.join(dir, 'agent-transcripts', 'parent-est', 'subagents', 'child-est.jsonl');
  }

  function sessionEvents(extra = []) {
    return [
      {
        session_id: 'parent-est',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'README.md',
        transcript_path: parentTranscript(),
        ts: '2026-03-01T10:00:00.000Z',
        model: 'claude-sonnet-4',
      },
      {
        session_id: 'parent-est',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-est',
        subagent_type: 'explore',
        task: 'Read a file',
        ts: '2026-03-01T10:00:01.000Z',
      },
      {
        session_id: 'parent-est',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'src/a.ts',
        content_chars: 800,
        source_conversation_id: 'child-est',
        ts: '2026-03-01T10:00:02.000Z',
      },
      {
        session_id: 'parent-est',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'sub-est',
        child_conversation_id: 'child-est',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:03.000Z',
      },
      {
        session_id: 'parent-est',
        type: 'stop',
        event: 'stop',
        model: 'claude-sonnet-4',
        metrics: {
          input_tokens: 1000,
          output_tokens: 50,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        ts: '2026-03-01T10:00:04.000Z',
      },
      ...extra,
    ];
  }

  it('estimates unmeasured subagent cost from the transcript and tool output', () => {
    const prompt = 'P'.repeat(400);
    const answer = 'A'.repeat(80);
    writeTranscript(parentTranscript(), [userMessage('parent')]);
    writeTranscript(childTranscript(), [userMessage(prompt), assistantRead(), assistantText(answer)]);
    writeSessions(dir, sessionEvents());

    const analysis = analyzeSession(findSession(loadSessions(dir), 'parent-est'), { workspaceRoot: dir });
    const estimate = analysis.subagents.cost_estimate;
    const child = analysis.subagents.children[0];

    const turn1In = charsToTokens(prompt.length);
    const turn1Out = charsToTokens(JSON.stringify({ name: 'Read', input: { path: 'src/a.ts' } }).length);
    const turn2Context = prompt.length + JSON.stringify({ name: 'Read', input: { path: 'src/a.ts' } }).length + 800;
    const turn2In = charsToTokens(turn2Context);
    const turn2Out = charsToTokens(answer.length);
    const input = turn1In + turn2In;
    const output = turn1Out + turn2Out;
    const expected = estimateCost(
      {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: turn1In,
        cache_creation_input_tokens: 0,
      },
      'claude-sonnet-4'
    );
    const uncached = estimateCost(
      { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      'claude-sonnet-4'
    );

    assert.equal(analysis.measured, true);
    assert.equal(analysis.estimated_cost, estimateCost(analysis.metrics, 'claude-sonnet-4'));
    assert.equal(estimate.estimated, true);
    assert.equal(estimate.available, true);
    assert.equal(estimate.input_tokens, input);
    assert.equal(estimate.output_tokens, output);
    assert.equal(estimate.cache_read_input_tokens, turn1In);
    assert.equal(estimate.estimated_cost, expected);
    assert.ok(estimate.estimated_cost < uncached, 'replayed context must not be priced as uncached input');
    assert.match(estimate.estimated_cost_fmt, /lower bound est\. /);
    assert.match(estimate.note, /Lower bound only/);
    assert.match(estimate.note, /cache read/);
    assert.match(estimate.note, /not billed cost/);
    assert.equal(child.cost_estimate.transcript_found, true);
    assert.equal(analysis.cost_with_subagent_estimate, analysis.estimated_cost + expected);

    const inspect = formatInspect(analysis);
    assert.match(inspect, /Estimated cost: \$/);
    assert.match(inspect, /Subagent cost estimate \(lower bound\): lower bound est\. /);
    assert.match(inspect, /Cost with subagent estimate: lower bound est\. /);
    assert.match(inspect, /Lower bound only/);
    assert.match(inspect, /without token counts from Cursor/);

    const cli = runCli(['inspect', 'parent-est'], { cwd: dir, env: { TOKENPROF_CURSOR_PROJECTS: process.env.TOKENPROF_CURSOR_PROJECTS } });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /Subagent cost estimate \(lower bound\): lower bound est\. /);
    assert.match(cli.stdout, /not billed cost/);
  });

  it('keeps measured parent cost and labels the estimate on compare', () => {
    writeTranscript(parentTranscript(), [userMessage('parent')]);
    writeTranscript(childTranscript(), [userMessage('P'.repeat(400)), assistantText('A'.repeat(40))]);
    writeSessions(dir, [
      ...sessionEvents(),
      {
        session_id: 'parent-quiet',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'README.md',
        ts: '2026-03-01T11:00:00.000Z',
        model: 'claude-sonnet-4',
      },
      {
        session_id: 'parent-quiet',
        type: 'stop',
        event: 'stop',
        model: 'claude-sonnet-4',
        metrics: {
          input_tokens: 800,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        ts: '2026-03-01T11:00:01.000Z',
      },
    ]);

    const sessions = loadSessions(dir);
    const a = analyzeSession(findSession(sessions, 'parent-est'), { workspaceRoot: dir });
    const b = analyzeSession(findSession(sessions, 'parent-quiet'), { workspaceRoot: dir });
    const comparison = compareSessions(a, b);
    const measured = comparison.rows.find((row) => row.metric === 'Estimated cost (USD)');
    const estimate = comparison.rows.find((row) => row.metric === 'Subagent cost estimate (USD)');
    const combined = comparison.rows.find((row) => row.metric === 'Cost with subagent estimate (USD)');

    assert.equal(measured.a_raw, a.estimated_cost);
    assert.equal(measured.b_raw, b.estimated_cost);
    assert.ok(estimate);
    assert.equal(estimate.estimate, true);
    assert.ok(estimate.a_raw > 0);
    assert.equal(estimate.b_raw, 0);
    assert.match(String(estimate.a), /lower bound est\. /);
    assert.equal(estimate.b, '—');
    assert.match(String(combined.a), /lower bound est\. /);
    assert.equal(combined.a_raw, a.estimated_cost + a.subagents.cost_estimate.estimated_cost);
    assert.match(comparison.estimate_note, /Lower bound only/);

    const text = formatCompare(comparison);
    assert.match(text, /Estimated cost \(USD\)/);
    assert.match(text, /Subagent cost estimate \(USD\)/);
    assert.match(text, /Cost with subagent estimate \(USD\)/);
    assert.match(text, /est\. /);
    assert.match(text, /Estimate: Lower bound only/);
    assert.match(text, /not billed cost/);

    const cli = runCli(['compare', 'parent-est', 'parent-quiet'], {
      cwd: dir,
      env: { TOKENPROF_CURSOR_PROJECTS: process.env.TOKENPROF_CURSOR_PROJECTS },
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /Subagent cost estimate/);
    assert.match(cli.stdout, /est\. /);
    assert.match(cli.stdout, /not billed cost/);
  });

  it('does not estimate a child that already has Cursor token counts', () => {
    writeTranscript(parentTranscript(), [userMessage('parent')]);
    writeTranscript(childTranscript(), [userMessage('P'.repeat(400)), assistantText('A'.repeat(80))]);
    const events = sessionEvents();
    const stop = events.find((event) => event.event === 'subagentStop');
    stop.metrics = {
      input_tokens: 40,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    stop.estimated_cost = estimateCost(stop.metrics, 'claude-sonnet-4');
    writeSessions(dir, events);

    const analysis = analyzeSession(findSession(loadSessions(dir), 'parent-est'), { workspaceRoot: dir });
    assert.equal(analysis.metrics.input_tokens, 1040);
    assert.equal(analysis.subagents.children[0].cost_estimate.measured, true);
    assert.equal(analysis.subagents.cost_estimate.available, false);
    assert.equal(analysis.subagents.cost_estimate.children_measured, 1);
    assert.equal(
      analysis.cost_with_subagent_estimate,
      analysis.estimated_cost + analysis.subagents.children[0].cost_estimate.estimated_cost
    );
  });

  it('counts tool output when the child transcript ends before the next assistant message', () => {
    const prompt = 'call mcp';
    writeTranscript(parentTranscript(), [userMessage('parent')]);
    writeTranscript(childTranscript(), [
      userMessage(prompt),
      {
        role: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'MCP:docs:search', input: { q: 'auth' } }] },
      },
    ]);
    const events = sessionEvents();
    const childRead = events.find((event) => event.source_conversation_id === 'child-est');
    childRead.tool = 'MCP:docs:search';
    childRead.content_chars = 8000;
    writeSessions(dir, events);

    const analysis = analyzeSession(findSession(loadSessions(dir), 'parent-est'), { workspaceRoot: dir });
    const toolChars = JSON.stringify({ name: 'MCP:docs:search', input: { q: 'auth' } }).length;
    const expectedInput = charsToTokens(prompt.length) + charsToTokens(prompt.length + toolChars + 8000);
    assert.equal(analysis.subagents.cost_estimate.input_tokens, expectedInput);
    assert.equal(analysis.metrics.input_tokens, 1000);
  });

  it('falls back to recorded tool output when the transcript is missing', () => {
    writeTranscript(parentTranscript(), [userMessage('parent')]);
    writeSessions(dir, sessionEvents());

    const analysis = analyzeSession(findSession(loadSessions(dir), 'parent-est'), { workspaceRoot: dir });
    assert.equal(analysis.subagents.cost_estimate.available, true);
    assert.equal(analysis.subagents.cost_estimate.method, 'tool-events');
    assert.equal(analysis.subagents.children[0].cost_estimate.transcript_found, false);
    assert.match(analysis.subagents.cost_estimate.estimated_cost_fmt, /lower bound est\. /);
  });

  it('does not replay Write input as tool output', () => {
    const written = 'X'.repeat(4000);
    writeTranscript(parentTranscript(), [userMessage('parent')]);
    writeTranscript(childTranscript(), [
      userMessage('write it'),
      {
        role: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Write', input: { path: 'src/a.ts', contents: written } }] },
      },
      assistantText('done'),
    ]);
    const events = sessionEvents();
    const childRead = events.find((event) => event.source_conversation_id === 'child-est');
    childRead.tool = 'Write';
    childRead.path = 'src/a.ts';
    childRead.content_chars = written.length;
    writeSessions(dir, events);

    const analysis = analyzeSession(findSession(loadSessions(dir), 'parent-est'), { workspaceRoot: dir });
    const writeChars = JSON.stringify({ name: 'Write', input: { path: 'src/a.ts', contents: written } }).length;
    const expectedInput =
      charsToTokens('write it'.length) + charsToTokens('write it'.length + writeChars);
    assert.equal(analysis.subagents.cost_estimate.input_tokens, expectedInput);
  });

  it('counts collapsed shell output once', () => {
    writeTranscript(parentTranscript(), [userMessage('parent')]);
    writeSessions(dir, [
      {
        session_id: 'parent-est',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'README.md',
        transcript_path: parentTranscript(),
        ts: '2026-03-01T10:00:00.000Z',
        model: 'claude-sonnet-4',
      },
      {
        session_id: 'parent-est',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-est',
        subagent_type: 'explore',
        ts: '2026-03-01T10:00:01.000Z',
      },
      {
        session_id: 'parent-est',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Shell',
        command: 'npm test',
        content_chars: 500,
        source_conversation_id: 'child-est',
        ts: '2026-03-01T10:00:02.000Z',
      },
      {
        session_id: 'parent-est',
        type: 'shell',
        event: 'afterShellExecution',
        tool: 'Shell',
        command: 'npm test',
        stdout_chars: 500,
        source_conversation_id: 'child-est',
        ts: '2026-03-01T10:00:02.100Z',
      },
      {
        session_id: 'parent-est',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'sub-est',
        child_conversation_id: 'child-est',
        ts: '2026-03-01T10:00:03.000Z',
      },
      {
        session_id: 'parent-est',
        type: 'stop',
        event: 'stop',
        model: 'claude-sonnet-4',
        metrics: {
          input_tokens: 1000,
          output_tokens: 50,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        ts: '2026-03-01T10:00:04.000Z',
      },
    ]);

    const analysis = analyzeSession(findSession(loadSessions(dir), 'parent-est'), { workspaceRoot: dir });
    assert.equal(analysis.subagents.cost_estimate.method, 'tool-events');
    assert.equal(analysis.subagents.cost_estimate.input_tokens, charsToTokens(500));
  });
});
