'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, runCli } = require('./helpers');
const { CursorAdapter } = require('../src/adapters/cursor');
const { readEvents, groupSessions } = require('../src/lib/storage');
const { analyzeSession, collectTokenMetrics } = require('../src/lib/analyze');
const { readSubagentMap } = require('../src/lib/subagents');

function hook(dir, event, payload) {
  return runCli(['hook', event, '--root', dir], {
    cwd: dir,
    input: JSON.stringify(payload),
  });
}

describe('missing stop and subagent metrics', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-subagent-');
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('records afterAgentResponse tokens when stop never arrives', () => {
    const tool = hook(dir, 'postToolUse', {
      conversation_id: 'parent-1',
      generation_id: 'gen-1',
      tool_name: 'Read',
      tool_input: { path: 'README.md' },
      workspace_root: dir,
    });
    assert.equal(tool.status, 0, tool.stderr);

    const response = hook(dir, 'afterAgentResponse', {
      conversation_id: 'parent-1',
      generation_id: 'gen-1',
      model: 'claude-sonnet-4',
      text: 'done',
      input_tokens: 1200,
      output_tokens: 80,
      cache_read_tokens: 400,
      cache_write_tokens: 50,
      workspace_root: dir,
    });
    assert.equal(response.status, 0, response.stderr);

    const events = readEvents(dir);
    const usage = events.find((event) => event.event === 'afterAgentResponse');
    assert.equal(usage.type, 'stop');
    assert.equal(usage.metrics.input_tokens, 1200);
    assert.equal(usage.metrics.cache_read_input_tokens, 400);
    assert.equal(usage.metrics.cache_creation_input_tokens, 50);
    assert.ok(usage.estimated_cost > 0);

    const inspect = runCli(['inspect', 'parent-1', '--json'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    const data = JSON.parse(inspect.stdout);
    assert.equal(data.measured, true);
    assert.equal(data.metrics.input_tokens, 1200);
    assert.ok(data.estimated_cost > 0);
  });

  it('counts stop and afterAgentResponse once for the same generation', () => {
    const metrics = collectTokenMetrics({
      models: ['claude-sonnet-4'],
      events: [
        {
          type: 'stop',
          event: 'afterAgentResponse',
          generation_id: 'gen-1',
          metrics: {
            input_tokens: 100,
            output_tokens: 10,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 0,
          },
        },
        {
          type: 'stop',
          event: 'stop',
          generation_id: 'gen-1',
          metrics: {
            input_tokens: 100,
            output_tokens: 10,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 0,
          },
        },
      ],
    });
    assert.equal(metrics.input_tokens, 100);
    assert.equal(metrics.output_tokens, 10);
    assert.equal(metrics.measured, true);
  });

  it('does not double-count stop and afterAgentResponse when generation_id is missing', () => {
    const usage = {
      input_tokens: 100,
      output_tokens: 10,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 0,
    };
    const metrics = collectTokenMetrics({
      models: ['claude-sonnet-4'],
      events: [
        { type: 'stop', event: 'afterAgentResponse', metrics: usage },
        { type: 'stop', event: 'stop', metrics: usage },
      ],
    });
    assert.equal(metrics.input_tokens, 100);
    assert.equal(metrics.output_tokens, 10);
  });

  it('prefers afterAgentResponse usage when stop omits token fields', () => {
    const stop = hook(dir, 'stop', {
      conversation_id: 'parent-2',
      generation_id: 'gen-2',
      status: 'completed',
      workspace_root: dir,
    });
    assert.equal(stop.status, 0, stop.stderr);

    const response = hook(dir, 'afterAgentResponse', {
      conversation_id: 'parent-2',
      generation_id: 'gen-2',
      input_tokens: 300,
      output_tokens: 20,
      cache_read_tokens: 100,
      cache_write_tokens: 0,
      workspace_root: dir,
    });
    assert.equal(response.status, 0, response.stderr);

    const stopEvent = readEvents(dir).find((event) => event.event === 'stop');
    assert.equal(stopEvent.metrics, null);

    const analysis = analyzeSession(groupSessions(readEvents(dir))[0]);
    assert.equal(analysis.metrics.input_tokens, 300);
    assert.equal(analysis.measured, true);
  });

  it('maps a subagent conversation onto the parent session', () => {
    const start = hook(dir, 'subagentStart', {
      conversation_id: 'child-9',
      generation_id: 'gen-parent',
      subagent_id: 'sub-9',
      subagent_type: 'explore',
      parent_conversation_id: 'parent-9',
      task: 'Explore auth',
      workspace_root: dir,
    });
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, /"permission"\s*:\s*"allow"/);

    const map = readSubagentMap(dir);
    assert.equal(map['child-9'], 'parent-9');
    assert.equal(map['sub-9'], 'parent-9');

    const tool = hook(dir, 'postToolUse', {
      conversation_id: 'child-9',
      generation_id: 'gen-child',
      subagent_id: 'sub-9',
      tool_name: 'Grep',
      tool_input: { pattern: 'login' },
      workspace_root: dir,
    });
    assert.equal(tool.status, 0, tool.stderr);

    const events = readEvents(dir);
    assert.ok(events.every((event) => event.session_id === 'parent-9'));
    const grep = events.find((event) => event.tool === 'Grep');
    assert.equal(grep.source_conversation_id, 'child-9');

    const sessions = groupSessions(events);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].session_id, 'parent-9');
  });

  it('does not invent cost when subagentStop has no token fields', () => {
    hook(dir, 'subagentStart', {
      conversation_id: 'parent-3',
      subagent_id: 'sub-3',
      subagent_type: 'generalPurpose',
      parent_conversation_id: 'parent-3',
      workspace_root: dir,
    });
    hook(dir, 'postToolUse', {
      conversation_id: 'parent-3',
      generation_id: 'gen-3',
      tool_name: 'Read',
      tool_input: { path: 'src/a.ts' },
      workspace_root: dir,
    });
    const stop = hook(dir, 'subagentStop', {
      conversation_id: 'parent-3',
      subagent_id: 'sub-3',
      subagent_type: 'generalPurpose',
      status: 'completed',
      duration_ms: 1200,
      message_count: 4,
      tool_call_count: 2,
      workspace_root: dir,
    });
    assert.equal(stop.status, 0, stop.stderr);

    const subStop = readEvents(dir).find((event) => event.event === 'subagentStop');
    assert.equal(subStop.type, 'subagent_stop');
    assert.equal(subStop.metrics, undefined);
    assert.equal(subStop.estimated_cost, undefined);

    const inspect = runCli(['inspect', 'parent-3'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.match(inspect.stdout, /unmeasured/);
    assert.match(inspect.stdout, /Subagents: 1 started, 1 stopped/);
    assert.match(inspect.stdout, /without token counts from Cursor/);
  });

  it('adds subagentStop tokens without replacing the parent stop', () => {
    const metrics = collectTokenMetrics({
      models: ['claude-sonnet-4'],
      events: [
        {
          type: 'stop',
          event: 'stop',
          generation_id: 'gen-parent',
          metrics: {
            input_tokens: 100,
            output_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
        {
          type: 'subagent_stop',
          event: 'subagentStop',
          subagent_id: 'sub-4',
          generation_id: 'gen-parent',
          metrics: {
            input_tokens: 40,
            output_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      ],
    });
    assert.equal(metrics.input_tokens, 140);
    assert.equal(metrics.output_tokens, 15);
  });

  it('normalizes a stop payload with no token fields as unmeasured', () => {
    const adapter = new CursorAdapter();
    const event = adapter.normalize(
      'stop',
      { conversation_id: 'parent-4', status: 'aborted' },
      { workspaceRoot: dir, now: '2026-01-01T00:00:00.000Z' }
    );
    assert.equal(event.metrics, null);
  });
});
