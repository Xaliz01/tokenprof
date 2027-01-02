'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { makeTempWorkspace, rmTemp, writeSessions, runCli } = require('./helpers');
const { analyzeSession } = require('../src/lib/analyze');
const { sessionTotals } = require('../src/lib/session-totals');
const { buildUiData } = require('../src/lib/ui-data');
const { estimateCost, lookupPricing, cacheReadSharePercent } = require('../src/lib/pricing');
const { groupSessions } = require('../src/lib/storage');

const SESSION_A = {
  input_tokens: 1_720_000,
  output_tokens: 18_900,
  cache_read_input_tokens: 1_636_100,
  cache_creation_input_tokens: 0,
};

const SESSION_B = {
  input_tokens: 2_446_659,
  output_tokens: 22_576,
  cache_read_input_tokens: 2_338_816,
  cache_creation_input_tokens: 0,
};

function cursorEvent(fields) {
  return { adapter: 'cursor', ...fields };
}

function sessionAEvents() {
  const sessionId = 'c9d51df5';
  return [
    cursorEvent({
      type: 'tool',
      event: 'postToolUse',
      session_id: sessionId,
      generation_id: 'gen-parent',
      model: 'grok-4.7',
      tool: 'Read',
      path: 'src/app.js',
      tool_use_id: 'tool-read-1',
      ts: '2026-06-01T10:00:01.000Z',
    }),
    cursorEvent({
      type: 'tool',
      event: 'postToolUse',
      session_id: sessionId,
      generation_id: 'gen-parent',
      model: 'grok-4.7',
      tool: 'Read',
      path: 'src/app.js',
      tool_use_id: 'tool-read-1',
      ts: '2026-06-01T10:00:01.000Z',
    }),
    cursorEvent({
      type: 'subagent_start',
      event: 'subagentStart',
      session_id: sessionId,
      subagent_id: 'sub-explore',
      subagent_type: 'explorer',
      model: 'composer-2.5',
      message_count: 0,
      ts: '2026-06-01T10:00:02.000Z',
    }),
    cursorEvent({
      type: 'tool',
      event: 'postToolUse',
      session_id: sessionId,
      generation_id: 'gen-child',
      model: 'composer-2.5',
      tool: 'MCP:docs:search',
      subagent_id: 'sub-explore',
      source_conversation_id: 'child-explore',
      tool_use_id: 'tool-mcp-1',
      ts: '2026-06-01T10:00:03.000Z',
    }),
    cursorEvent({
      type: 'subagent_stop',
      event: 'subagentStop',
      session_id: sessionId,
      subagent_id: 'sub-explore',
      subagent_type: 'explorer',
      model: 'composer-2.5',
      message_count: 0,
      tool_call_count: 1,
      ts: '2026-06-01T10:00:04.000Z',
    }),
    cursorEvent({
      type: 'stop',
      event: 'afterAgentResponse',
      session_id: sessionId,
      generation_id: 'gen-response',
      model: 'grok-4.7',
      metrics: SESSION_A,
      ts: '2026-06-01T10:00:05.000Z',
    }),
    cursorEvent({
      type: 'stop',
      event: 'stop',
      session_id: sessionId,
      generation_id: 'gen-stop',
      model: 'grok-4',
      model_id: 'grok-4.7-high',
      metrics: SESSION_A,
      estimated_cost: 1.09925,
      ts: '2026-06-01T10:00:06.000Z',
    }),
  ];
}

function sessionBEvents() {
  const sessionId = '33229247';
  return [
    cursorEvent({
      type: 'tool',
      event: 'postToolUse',
      session_id: sessionId,
      generation_id: 'gen-parent',
      model: 'grok-4.7',
      tool: 'Grep',
      pattern: 'session',
      tool_use_id: 'tool-grep-1',
      ts: '2026-06-02T10:00:01.000Z',
    }),
    cursorEvent({
      type: 'subagent_start',
      event: 'subagentStart',
      session_id: sessionId,
      subagent_id: 'sub-builtin',
      subagent_type: 'explore',
      model: 'cursor-grok-4.5-high',
      message_count: 0,
      ts: '2026-06-02T10:00:02.000Z',
    }),
    cursorEvent({
      type: 'tool',
      event: 'postToolUse',
      session_id: sessionId,
      generation_id: 'gen-child',
      model: 'cursor-grok-4.5-high',
      tool: 'MCP:docs:search',
      subagent_id: 'sub-builtin',
      source_conversation_id: 'child-builtin',
      tool_use_id: 'tool-mcp-2',
      ts: '2026-06-02T10:00:03.000Z',
    }),
    cursorEvent({
      type: 'subagent_stop',
      event: 'subagentStop',
      session_id: sessionId,
      subagent_id: 'sub-builtin',
      subagent_type: 'explore',
      model: 'cursor-grok-4.5-high',
      message_count: 0,
      metrics: SESSION_B,
      ts: '2026-06-02T10:00:04.000Z',
    }),
    cursorEvent({
      type: 'stop',
      event: 'afterAgentResponse',
      session_id: sessionId,
      generation_id: 'gen-response',
      model: 'grok-4.7-high',
      metrics: SESSION_B,
      ts: '2026-06-02T10:00:05.000Z',
    }),
    cursorEvent({
      type: 'stop',
      event: 'stop',
      session_id: sessionId,
      generation_id: 'gen-stop',
      model: 'grok-4',
      metrics: SESSION_B,
      estimated_cost: 1.52055,
      ts: '2026-06-02T10:00:06.000Z',
    }),
    cursorEvent({
      type: 'session_end',
      event: 'sessionEnd',
      session_id: sessionId,
      generation_id: 'gen-end',
      model: 'grok-4',
      metrics: SESSION_B,
      ts: '2026-06-02T10:00:07.000Z',
    }),
  ];
}

function expectedCost(metrics, model) {
  return estimateCost(metrics, model);
}

describe('shared session totals', () => {
  it('prices grok-4.7-high with the grok-4.7 table, not the legacy grok-4 row', () => {
    assert.equal(lookupPricing('grok-4.7-high').match, 'grok-4.7');
    assert.equal(lookupPricing('grok-4.7-high').input, 2);
    assert.equal(lookupPricing('grok-4.7-high').cacheRead, 0.5);
    assert.equal(lookupPricing('grok-4.7-high').output, 6);
    assert.equal(lookupPricing('grok-4').match, 'grok-4');
    assert.equal(expectedCost(SESSION_B, 'grok-4.7-high'), 1.52055);
  });

  it('keeps session A cumulative snapshots once and prices the high model id', () => {
    const session = groupSessions(sessionAEvents())[0];
    const totals = sessionTotals(session);
    assert.equal(totals.input_tokens, SESSION_A.input_tokens);
    assert.equal(totals.output_tokens, SESSION_A.output_tokens);
    assert.equal(totals.cache_read_input_tokens, SESSION_A.cache_read_input_tokens);
    assert.equal(totals.uncached_input_tokens, SESSION_A.input_tokens - SESSION_A.cache_read_input_tokens);
    assert.equal(totals.estimated_cost, expectedCost(SESSION_A, 'grok-4.7-high'));
    assert.equal(totals.model, 'grok-4.7-high');
    assert.equal(totals.cache_read_share_pct, cacheReadSharePercent(SESSION_A));

    const analysis = analyzeSession(session);
    assert.equal(analysis.metrics.input_tokens, totals.input_tokens);
    assert.equal(analysis.estimated_cost, totals.estimated_cost);
    assert.equal(analysis.total_tool_calls, 2);
    assert.equal(analysis.subagents.parent_tool_calls, 1);
    assert.equal(analysis.subagents.subagent_tool_calls, 1);
  });

  it('keeps session B at the final metrics event and ignores a copied subagent snapshot', () => {
    const session = groupSessions(sessionBEvents())[0];
    const totals = sessionTotals(session);
    assert.equal(totals.input_tokens, 2_446_659);
    assert.equal(totals.output_tokens, 22_576);
    assert.equal(totals.cache_read_input_tokens, 2_338_816);
    assert.equal(totals.uncached_input_tokens, 107_843);
    assert.equal(totals.estimated_cost, 1.52055);
    assert.notEqual(totals.input_tokens, 4_893_318);
    assert.equal(analyzeSession(session).total_tool_calls, 2);
  });

  it('sums Cursor snapshots only when a later snapshot drops', () => {
    const totals = sessionTotals({
      adapter: 'cursor',
      models: ['grok-4.7'],
      events: [
        cursorEvent({
          type: 'stop',
          event: 'stop',
          generation_id: 'gen-1',
          model: 'grok-4.7',
          metrics: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 },
        }),
        cursorEvent({
          type: 'stop',
          event: 'stop',
          generation_id: 'gen-2',
          model: 'grok-4.7',
          metrics: { input_tokens: 40, output_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
        }),
      ],
    });
    assert.equal(totals.input_tokens, 140);
    assert.equal(totals.output_tokens, 14);
  });

  it('caps re-read replay with the corrected cache-read total', () => {
    const metrics = {
      input_tokens: 1000,
      output_tokens: 10,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 0,
    };
    const events = [];
    for (let i = 0; i < 4; i += 1) {
      events.push(cursorEvent({
        type: 'tool',
        event: 'postToolUse',
        session_id: 'cap-session',
        generation_id: 'gen-cap',
        model: 'grok-4.7',
        tool: 'Read',
        path: 'src/big.js',
        content_chars: 8000,
        tool_use_id: `read-${i}`,
        ts: `2026-06-03T10:00:0${i}.000Z`,
      }));
    }
    events.push(cursorEvent({
      type: 'stop',
      event: 'afterAgentResponse',
      session_id: 'cap-session',
      generation_id: 'gen-cap-a',
      model: 'grok-4.7',
      metrics,
      ts: '2026-06-03T10:00:05.000Z',
    }));
    events.push(cursorEvent({
      type: 'stop',
      event: 'stop',
      session_id: 'cap-session',
      generation_id: 'gen-cap-b',
      model: 'grok-4.7',
      metrics,
      ts: '2026-06-03T10:00:06.000Z',
    }));
    const analysis = analyzeSession(groupSessions(events)[0]);
    assert.equal(analysis.metrics.cache_read_input_tokens, 100);
    assert.equal(analysis.metrics.cache_read_share_pct, cacheReadSharePercent(metrics));
    const hot = analysis.hottest_files.find((file) => file.path === 'src/big.js');
    assert.ok(hot && hot.impact);
    assert.ok(hot.impact.est_replay_tokens <= analysis.metrics.cache_read_input_tokens);
  });
});

describe('inspect and dashboard share session totals', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-totals-');
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('matches CLI inspect to the dashboard payload for both session shapes', () => {
    writeSessions(dir, [...sessionAEvents(), ...sessionBEvents()]);
    const ui = buildUiData({ cwd: dir, root: dir, last: 10 });

    for (const sessionId of ['c9d51df5', '33229247']) {
      const inspect = runCli(['inspect', sessionId, '--json'], { cwd: dir });
      assert.equal(inspect.status, 0, inspect.stderr);
      const data = JSON.parse(inspect.stdout);
      const detail = ui.details[sessionId];
      assert.ok(detail, sessionId);
      assert.equal(data.metrics.input_tokens, detail.metrics.input_tokens);
      assert.equal(data.metrics.output_tokens, detail.metrics.output_tokens);
      assert.equal(data.metrics.cache_read_input_tokens, detail.metrics.cache_read_input_tokens);
      assert.equal(data.metrics.uncached_input_tokens, detail.metrics.uncached_input_tokens);
      assert.equal(data.metrics.cache_read_share_pct, detail.metrics.cache_read_share_pct);
      assert.equal(data.estimated_cost, detail.estimated_cost);
      assert.equal(data.total_tool_calls, detail.total_tool_calls);
    }

    const inspectB = JSON.parse(runCli(['inspect', '33229247', '--json'], { cwd: dir }).stdout);
    assert.equal(inspectB.metrics.input_tokens, 2_446_659);
    assert.equal(inspectB.estimated_cost, 1.52055);
    assert.equal(ui.details['33229247'].estimated_cost, 1.52055);

    const compare = runCli(['compare', 'c9d51df5', '33229247', '--json'], { cwd: dir });
    assert.equal(compare.status, 0, compare.stderr);
    const compared = JSON.parse(compare.stdout);
    const inputRow = (compared.rows || []).find((row) => row.metric === 'Input tokens');
    assert.ok(inputRow);
    assert.equal(inputRow.a_raw, 1_720_000);
    assert.equal(inputRow.b_raw, 2_446_659);
  });
});
