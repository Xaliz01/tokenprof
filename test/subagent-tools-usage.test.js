'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, writeSessions, runCli } = require('./helpers');
const { analyzeSession } = require('../src/lib/analyze');
const { loadSessions } = require('../src/lib/storage');
const { buildUiData } = require('../src/lib/ui-data');
const { mapUsageRows } = require('../src/lib/usage');

function sessionEvents() {
  return [
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: 'parent-session',
      tool: 'Read',
      path: 'src/app.js',
      tool_use_id: 'parent-read',
      ts: '2026-06-01T10:00:01.000Z',
    },
    {
      adapter: 'cursor',
      event: 'subagentStart',
      type: 'subagent_start',
      session_id: 'parent-session',
      subagent_id: 'sub-writer',
      subagent_type: 'writer',
      model: 'composer-2.5',
      ts: '2026-06-01T10:00:02.000Z',
    },
    {
      adapter: 'cursor',
      event: 'preToolUse',
      session_id: 'child-writer',
      parent_conversation_id: 'parent-session',
      tool: 'Write',
      path: 'src/out.js',
      tool_use_id: 'child-write',
      ts: '2026-06-01T10:00:03.000Z',
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: 'child-writer',
      parent_conversation_id: 'parent-session',
      tool: 'Write',
      path: 'src/out.js',
      tool_use_id: 'child-write',
      ts: '2026-06-01T10:00:03.200Z',
    },
    {
      adapter: 'cursor',
      event: 'postToolUse',
      type: 'tool',
      session_id: 'child-writer',
      parent_conversation_id: 'parent-session',
      tool: 'StrReplace',
      path: 'src/out.js',
      tool_use_id: 'child-edit',
      ts: '2026-06-01T10:00:04.000Z',
    },
    {
      adapter: 'cursor',
      event: 'subagentStop',
      type: 'subagent_stop',
      session_id: 'parent-session',
      subagent_id: 'sub-writer',
      subagent_type: 'writer',
      message_count: 0,
      ts: '2026-06-01T10:00:05.000Z',
    },
    {
      adapter: 'cursor',
      event: 'stop',
      type: 'stop',
      session_id: 'parent-session',
      model: 'grok-4.7-high',
      metrics: {
        input_tokens: 1000,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      ts: '2026-06-01T10:00:06.000Z',
    },
  ];
}

describe('subagent tool breakdown', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-subtools-');
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('folds child writes that only carry parent_conversation_id into the parent breakdown', () => {
    writeSessions(dir, sessionEvents());
    const session = loadSessions(dir).find((row) => row.session_id === 'parent-session');
    assert.ok(session);
    const analysis = analyzeSession(session, { workspaceRoot: dir });
    assert.equal(analysis.tools.Write, 1);
    assert.equal(analysis.tools.Edit, 1);
    assert.equal(analysis.tools_parent.Read, 1);
    assert.equal(analysis.tools_subagent.Write, 1);
    assert.equal(analysis.tools_subagent.Edit, 1);
    assert.equal(analysis.total_tool_calls, 3);
    assert.match(analysis.tool_call_label, /3 recorded hook calls \(1 parent, 2 subagent\)/);
    assert.equal(analysis.exploration.before_first_write, 1);
    assert.ok(analysis.exploration.first_write_index >= 0);
    assert.equal(analysis.exploration_parent.first_write_index, undefined);
    assert.equal(analysis.exploration_parent.before_pct, 100);

    const inspect = runCli(['inspect', 'parent-session'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.match(inspect.stdout, /3 recorded hook calls \(1 parent, 2 subagent\)/);
    assert.match(inspect.stdout, /Write/);
    assert.match(inspect.stdout, /session tree/);

    const ui = buildUiData({ cwd: dir, root: dir });
    assert.equal(ui.details['parent-session'].tools.Write, 1);
    assert.equal(ui.details['parent-session'].tool_call_label, analysis.tool_call_label);
  });
});

describe('cursor usage export', () => {
  let dir;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-usage-');
  });

  afterEach(() => {
    rmTemp(dir);
  });

  it('maps flexible headers and skips excluded models', () => {
    const csv = [
      'Timestamp,Model,Total Tokens,Input,Output,Cache Read,Cache Write,Kind',
      '2026-06-01T10:00:03.000Z,composer-2.5,1000,100,20,800,80,Included',
      '2026-06-01T10:00:04.000Z,other-client-model,50,50,0,0,0,Included',
    ].join('\n');
    const rows = mapUsageRows(csv, { excludeModels: ['other-client'] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model, 'composer-2.5');
    assert.equal(rows[0].total_tokens, 1000);
    assert.equal(rows[0].cache_read_tokens, 800);
  });

  it('imports usage rows and replaces the subagent estimate on inspect', () => {
    writeSessions(dir, sessionEvents());
    const csvPath = path.join(dir, 'usage.csv');
    fs.writeFileSync(
      csvPath,
      [
        'Date,Model,Tokens,Kind',
        '2026-06-01T10:00:04.000Z,composer-2.5,426300,Included',
        '2026-06-01T10:00:04.500Z,composer-2.5,181000,Included',
        '2026-06-01T12:00:00.000Z,composer-2.5,999,Included',
        '2026-06-01T10:00:04.000Z,mystery-model,10,Included',
      ].join('\n') + '\n'
    );

    const imported = runCli(['usage', 'import', csvPath, '--exclude-model', 'unused-*'], { cwd: dir });
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, /Imported 4 usage rows/);

    const inspect = runCli(['inspect', 'parent-session', '--json'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr);
    const data = JSON.parse(inspect.stdout);
    assert.equal(data.real_usage.available, true);
    assert.equal(data.real_usage.label, 'Real usage (Cursor export)');
    const composer = data.real_usage.models.find((row) => row.model === 'composer-2.5');
    assert.equal(composer.total_tokens, 607300);
    assert.equal(composer.estimated_cost, null);
    const mystery = data.real_usage.models.find((row) => row.model === 'mystery-model');
    assert.equal(mystery.total_tokens, 10);
    assert.equal(mystery.estimated_cost, null);
    assert.equal(data.cost_with_subagent_estimate, null);

    const text = runCli(['inspect', 'parent-session'], { cwd: dir });
    assert.match(text.stdout, /Real usage \(Cursor export\)/);
    assert.doesNotMatch(text.stdout, /Subagent cost estimate \(lower bound\)/);

    const ui = buildUiData({ cwd: dir, root: dir });
    assert.equal(ui.details['parent-session'].real_usage.total_tokens, data.real_usage.total_tokens);

    const compare = runCli(['compare', 'parent-session', 'parent-session'], { cwd: dir });
    assert.equal(compare.status, 0, compare.stderr);
    assert.match(compare.stdout, /Real usage \(Cursor export\)/);

    const report = runCli(['report'], { cwd: dir });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /Real usage \(Cursor export\)/);
  });
});
