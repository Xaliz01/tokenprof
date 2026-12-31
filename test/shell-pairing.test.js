'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeTempWorkspace, rmTemp, writeSessions } = require('./helpers');
const { analyzeSession } = require('../src/lib/analyze');
const { groupSessions, readEvents } = require('../src/lib/storage');
const { collapsePairedShellEvents } = require('../src/lib/shell-events');

function pairedShell(sessionId, generationId, ts, command, stdoutChars) {
  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: sessionId,
      generation_id: generationId,
      ts,
      model: 'grok-4',
      tool: 'Shell',
      command,
      content_chars: stdoutChars,
    },
    {
      adapter: 'cursor',
      event: 'afterShellExecution',
      type: 'shell',
      session_id: sessionId,
      generation_id: generationId,
      ts: ts.replace(/000Z$/, '120Z'),
      model: 'grok-4',
      tool: 'Shell',
      command,
      exit_code: 0,
      stdout_chars: stdoutChars,
      stderr_chars: 0,
    },
  ];
}

describe('paired Cursor shell hooks', () => {
  it('counts a postToolUse/afterShellExecution pair as one shell run', () => {
    const dir = makeTempWorkspace('tokenprof-shell-pair-');
    try {
      const sessionId = 'sess-shell-pair-66666666';
      writeSessions(dir, [
        ...pairedShell(sessionId, 'gen-1', '2026-03-07T10:00:01.000Z', 'npm test', 9049),
        {
          adapter: 'cursor',
          event: 'stop',
          type: 'stop',
          session_id: sessionId,
          generation_id: 'gen-1',
          ts: '2026-03-07T10:01:00.000Z',
          model: 'grok-4',
          models: ['grok-4'],
          metrics: {
            input_tokens: 12000,
            output_tokens: 400,
            cache_read_input_tokens: 8000,
            cache_creation_input_tokens: 0,
          },
        },
      ]);
      const session = groupSessions(readEvents(dir))[0];
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      const collapsed = collapsePairedShellEvents(session.events);
      assert.equal(analysis.total_tool_calls, 1);
      assert.equal(analysis.tools.Shell, 1);
      assert.equal(analysis.verbose_shell[0].run_count, 1);
      assert.equal(analysis.verbose_shell[0].max_output_chars, 9049);
      assert.equal(
        collapsed.filter((event) => event.type === 'shell' || event.event === 'afterShellExecution').length,
        1
      );
    } finally {
      rmTemp(dir);
    }
  });

  it('keeps a real second run when the same command is executed twice', () => {
    const dir = makeTempWorkspace('tokenprof-two-shell-runs-');
    try {
      const sessionId = 'sess-two-real-runs-99999999';
      writeSessions(dir, [
        ...pairedShell(sessionId, 'gen-a', '2026-03-09T12:00:01.000Z', 'npm test', 8000),
        ...pairedShell(sessionId, 'gen-b', '2026-03-09T12:01:01.000Z', 'npm test', 8100),
        {
          adapter: 'cursor',
          event: 'stop',
          type: 'stop',
          session_id: sessionId,
          generation_id: 'gen-b',
          ts: '2026-03-09T12:01:10.000Z',
          model: 'grok-4',
          models: ['grok-4'],
          metrics: {
            input_tokens: 9000,
            output_tokens: 300,
            cache_read_input_tokens: 4000,
            cache_creation_input_tokens: 0,
          },
        },
      ]);
      const session = groupSessions(readEvents(dir)).find((item) => item.session_id === sessionId);
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      assert.equal(analysis.tools.Shell, 2);
      assert.equal(analysis.verbose_shell[0].run_count, 2);
    } finally {
      rmTemp(dir);
    }
  });

  it('still analyzes an unpaired afterShellExecution from older sessions', () => {
    const dir = makeTempWorkspace('tokenprof-legacy-shell-');
    try {
      const sessionId = 'sess-legacy-shell-aaaaaaaa';
      writeSessions(dir, [
        {
          adapter: 'cursor',
          event: 'afterShellExecution',
          type: 'shell',
          session_id: sessionId,
          ts: '2026-03-09T13:00:01.000Z',
          model: 'grok-4',
          tool: 'Shell',
          command: 'npm test',
          exit_code: 0,
          stdout_chars: 12000,
          stderr_chars: 0,
        },
        {
          adapter: 'cursor',
          event: 'stop',
          type: 'stop',
          session_id: sessionId,
          ts: '2026-03-09T13:00:10.000Z',
          model: 'grok-4',
          models: ['grok-4'],
          metrics: {
            input_tokens: 8000,
            output_tokens: 200,
            cache_read_input_tokens: 3000,
            cache_creation_input_tokens: 0,
          },
        },
      ]);
      const session = groupSessions(readEvents(dir)).find((item) => item.session_id === sessionId);
      const analysis = analyzeSession(session, { workspaceRoot: dir });
      assert.equal(analysis.tools.Shell, 1);
      assert.equal(analysis.verbose_shell[0].run_count, 1);
      assert.equal(analysis.largest_shell_output, 12000);
    } finally {
      rmTemp(dir);
    }
  });
});
