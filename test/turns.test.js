'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, writeSessions, runCli } = require('./helpers');
const { analyzeSession, compareSessions } = require('../src/lib/analyze');
const { formatCompare, formatInspect } = require('../src/lib/format');
const { groupSessions } = require('../src/lib/storage');
const {
  groupToolCallsByStart,
  countTranscriptTurns,
  resolveSessionTurns,
} = require('../src/lib/turns');
const { collapsePairedShellEvents } = require('../src/lib/shell-events');

const FIXTURES = path.join(__dirname, 'fixtures', 'turns');

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

function parentToolCalls(events) {
  return collapsePairedShellEvents(events)
    .filter((event) => event.type === 'tool' || event.type === 'shell' || event.event === 'postToolUse')
    .map((event) => ({
      ts: event.ts,
      duration_ms: event.duration_ms,
      generation_id: event.generation_id,
    }));
}

describe('LLM turn counting', () => {
  let dir;
  let previousProjects;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-turns-');
    previousProjects = process.env.TOKENPROF_CURSOR_PROJECTS;
    process.env.TOKENPROF_CURSOR_PROJECTS = path.join(dir, 'no-cursor-projects');
  });

  afterEach(() => {
    if (previousProjects == null) delete process.env.TOKENPROF_CURSOR_PROJECTS;
    else process.env.TOKENPROF_CURSOR_PROJECTS = previousProjects;
    rmTemp(dir);
  });

  it('keeps parallel slow shells from one assistant message in a single turn', () => {
    const fixture = loadFixture('parallel-slow-shell.json');
    const calls = parentToolCalls(fixture.events);
    const grouped = groupToolCallsByStart(calls);
    assert.equal(grouped.totalTurns, fixture.expected_turns);
    assert.ok(calls.length >= 7);

    writeSessions(dir, fixture.events);
    const analysis = analyzeSession(groupSessions(fixture.events)[0], { workspaceRoot: dir });
    assert.equal(analysis.total_llm_turns, 1);
    assert.equal(analysis.turn_source, 'timestamp');
    assert.equal(analysis.turn_source_label, 'estimated from timing');
    assert.equal(analysis.turn_confidence, 'medium');
    assert.match(analysis.turn_hint, /start times/);
  });

  it('splits fast consecutive batches that finish less than 2s apart', () => {
    const fixture = loadFixture('fast-consecutive-batches.json');
    const calls = parentToolCalls(fixture.events);
    const grouped = groupToolCallsByStart(calls);
    assert.equal(calls.length, 17);
    assert.equal(grouped.totalTurns, fixture.expected_turns);
    assert.deepEqual(grouped.turnIndexByCall.slice(0, 8), Array(8).fill(0));
    assert.deepEqual(grouped.turnIndexByCall.slice(8), Array(9).fill(1));

    writeSessions(dir, fixture.events);
    const analysis = analyzeSession(groupSessions(fixture.events)[0], { workspaceRoot: dir });
    assert.equal(analysis.total_llm_turns, 2);
    assert.equal(analysis.turn_source, 'timestamp');
  });

  it('counts one generation_id with 100+ tools from the transcript', () => {
    const fixture = loadFixture('single-generation-100-tools.json');
    const transcriptSrc = path.join(FIXTURES, 'single-generation-100-tools.transcript.jsonl');
    const transcriptPath = path.join(dir, 'agent-transcripts', 'sess-one-generation', 'sess-one-generation.jsonl');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.copyFileSync(transcriptSrc, transcriptPath);

    const events = fixture.events.map((event) => ({ ...event, transcript_path: transcriptPath }));
    const ids = new Set(events.map((event) => event.generation_id));
    assert.equal(ids.size, 1);
    assert.ok(events.length >= 100);

    const counted = countTranscriptTurns(
      fs.readFileSync(transcriptPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    );
    assert.equal(counted.toolTurns, 19);
    assert.equal(counted.textOnlyTurns, 1);

    writeSessions(dir, events);
    const analysis = analyzeSession(groupSessions(events)[0], { workspaceRoot: dir });
    assert.equal(analysis.total_tool_calls, 106);
    assert.equal(analysis.total_llm_turns, fixture.expected_turns);
    assert.equal(analysis.turn_source, 'transcript');
    assert.equal(analysis.turn_source_label, 'measured (transcript)');
    assert.equal(analysis.turn_confidence, 'high');
    assert.equal(analysis.text_only_turns, 1);

    const inspect = formatInspect(analysis);
    assert.match(inspect, /LLM turns: 19 \(measured \(transcript\)\)/);
    assert.match(inspect, /Text-only assistant messages: 1/);
  });

  it('does not treat a single Cursor generation_id as one LLM turn when no transcript is present', () => {
    const fixture = loadFixture('single-generation-100-tools.json');
    const events = fixture.events.map((event) => {
      const copy = { ...event };
      delete copy.transcript_path;
      return copy;
    });
    const analysis = analyzeSession(
      { session_id: 'sess-one-generation', adapter: 'cursor', events, models: ['example-model'] },
      { workspaceRoot: dir }
    );
    assert.equal(analysis.total_tool_calls, 106);
    assert.ok(analysis.total_llm_turns > 1);
    assert.equal(analysis.turn_source, 'timestamp');
    assert.equal(analysis.turn_source_label, 'estimated from timing');
  });

  it('warns on compare when either side has estimated turn counts', () => {
    const fixture = loadFixture('fast-consecutive-batches.json');
    const a = analyzeSession(
      { session_id: 'sess-a', adapter: 'cursor', events: fixture.events, models: ['example-model'] },
      { workspaceRoot: dir }
    );
    const bEvents = fixture.events.map((event) => ({ ...event, session_id: 'sess-b' }));
    const b = analyzeSession(
      { session_id: 'sess-b', adapter: 'cursor', events: bEvents, models: ['example-model'] },
      { workspaceRoot: dir }
    );
    const comparison = compareSessions(a, b);
    assert.match(comparison.turn_warning, /estimated/);
    assert.match(comparison.turn_warning, /Cost and tokens are the reliable comparison metric/);
    const text = formatCompare(comparison);
    assert.match(text, /Cost and tokens are the reliable comparison metric/);
  });

  it('keeps Claude generation ids as per-message turns', () => {
    const events = [
      { adapter: 'claude-code', type: 'tool', tool: 'Read', path: 'src/a.ts', generation_id: 'msg-1', ts: '2026-04-01T10:00:01.000Z' },
      { adapter: 'claude-code', type: 'tool', tool: 'Read', path: 'src/b.ts', generation_id: 'msg-1', ts: '2026-04-01T10:00:01.100Z' },
      { adapter: 'claude-code', type: 'tool', tool: 'Read', path: 'src/c.ts', generation_id: 'msg-2', ts: '2026-04-01T10:00:04.000Z' },
    ];
    const resolved = resolveSessionTurns(
      { session_id: 'claude-sess', adapter: 'claude-code', events },
      events.map((event) => ({ ...event, child: false }))
    );
    assert.equal(resolved.source, 'generation_id');
    assert.equal(resolved.totalTurns, 2);
  });

  it('inspect CLI labels timing estimates honestly', () => {
    const fixture = loadFixture('parallel-slow-shell.json');
    writeSessions(dir, fixture.events);
    const result = runCli(['inspect', 'sess-parallel-shell'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /LLM turns: 1 \(estimated from timing\)/);
    assert.match(result.stdout, /Turn count note:/);
  });
});
