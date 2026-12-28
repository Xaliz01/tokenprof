'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeTempWorkspace, rmTemp, writeSessions } = require('./helpers');
const { startUiServer } = require('../src/commands/ui');
const { buildUiData } = require('../src/lib/ui-data');

function writeTranscript(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function fakeElement(id) {
  const classes = new Set();
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    classList: {
      add(name) {
        classes.add(name);
      },
      remove(name) {
        classes.delete(name);
      },
      toggle(name, force) {
        if (force === true) classes.add(name);
        else if (force === false) classes.delete(name);
        else if (classes.has(name)) classes.delete(name);
        else classes.add(name);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    addEventListener(type, handler) {
      this._listeners = this._listeners || {};
      this._listeners[type] = handler;
    },
    setAttribute() {},
    getAttribute() {
      return null;
    },
    closest() {
      return null;
    },
  };
}

async function renderDashboard(uiData) {
  const html = fs.readFileSync(path.join(__dirname, '../src/ui/dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const elements = new Map();
  const document = {
    body: fakeElement('body'),
    documentElement: {
      getAttribute() {
        return 'dark';
      },
      setAttribute() {},
    },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, fakeElement(id));
      return elements.get(id);
    },
    querySelectorAll() {
      return [];
    },
    createElement() {
      return fakeElement('created');
    },
  };
  const context = {
    document,
    localStorage: {
      getItem() {
        return null;
      },
      setItem() {},
    },
    navigator: {},
    fetch(url) {
      const href = String(url);
      if (href.startsWith('/api/data')) {
        return Promise.resolve({
          ok: true,
          json: async () => uiData,
        });
      }
      if (href.startsWith('/api/verdict')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: 'invalid', reasons: [], drivers: [] }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({}),
      });
    },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(script, context);
  await new Promise((resolve) => setTimeout(resolve, 20));
  return {
    error: document.getElementById('errorBanner').textContent,
    detail: document.getElementById('sessionDetail').innerHTML,
    compare: document.getElementById('compareGrid').innerHTML,
    comparePair(a, b) {
      const compareA = document.getElementById('compareA');
      const compareB = document.getElementById('compareB');
      compareA.value = a;
      compareB.value = b;
      compareA._listeners.change();
      return document.getElementById('compareGrid').innerHTML;
    },
    openSession(sessionId) {
      const sessionList = document.getElementById('sessionList');
      sessionList._listeners.click({
        target: {
          closest() {
            return {
              getAttribute() {
                return sessionId;
              },
            };
          },
        },
      });
      return document.getElementById('sessionDetail').innerHTML;
    },
    document,
  };
}

describe('dashboard subagent cost estimate', () => {
  let dir;
  let previousProjects;
  let started;

  beforeEach(() => {
    dir = makeTempWorkspace('tokenprof-ui-est-');
    previousProjects = process.env.TOKENPROF_CURSOR_PROJECTS;
    process.env.TOKENPROF_CURSOR_PROJECTS = path.join(dir, 'no-cursor-projects');
  });

  afterEach(async () => {
    if (started) {
      await started.close();
      started = null;
    }
    if (previousProjects == null) delete process.env.TOKENPROF_CURSOR_PROJECTS;
    else process.env.TOKENPROF_CURSOR_PROJECTS = previousProjects;
    rmTemp(dir);
  });

  it('renders compare estimate rows for sessions with subagents', async () => {
    const parentTranscript = path.join(dir, 'agent-transcripts', 'parent-est', 'parent-est.jsonl');
    const childTranscript = path.join(dir, 'agent-transcripts', 'parent-est', 'subagents', 'child-est.jsonl');
    writeTranscript(parentTranscript, [{ role: 'user', message: { content: [{ type: 'text', text: 'parent' }] } }]);
    writeTranscript(childTranscript, [
      { role: 'user', message: { content: [{ type: 'text', text: 'P'.repeat(400) }] } },
      { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { path: 'src/a.ts' } }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'A'.repeat(80) }] } },
    ]);
    writeSessions(dir, [
      {
        session_id: 'parent-est',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'README.md',
        transcript_path: parentTranscript,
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
      {
        session_id: 'parent-meas',
        type: 'tool',
        event: 'postToolUse',
        tool: 'Read',
        path: 'README.md',
        ts: '2026-03-01T12:00:00.000Z',
        model: 'claude-sonnet-4',
      },
      {
        session_id: 'parent-meas',
        type: 'subagent_start',
        event: 'subagentStart',
        subagent_id: 'sub-meas',
        subagent_type: 'explore',
        ts: '2026-03-01T12:00:01.000Z',
      },
      {
        session_id: 'parent-meas',
        type: 'subagent_stop',
        event: 'subagentStop',
        subagent_id: 'sub-meas',
        child_conversation_id: 'child-meas',
        metrics: {
          input_tokens: 40,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        ts: '2026-03-01T12:00:03.000Z',
      },
      {
        session_id: 'parent-meas',
        type: 'stop',
        event: 'stop',
        model: 'claude-sonnet-4',
        metrics: {
          input_tokens: 1000,
          output_tokens: 50,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        ts: '2026-03-01T12:00:04.000Z',
      },
    ]);

    started = await startUiServer({
      port: 0,
      portExplicit: true,
      root: dir,
      cwd: dir,
    });
    const uiData = buildUiData({ cwd: dir, root: dir });
    const rendered = await renderDashboard(uiData);

    assert.equal(rendered.error, '');
    const compare = rendered.comparePair('parent-est', 'parent-quiet');
    assert.match(compare, /Subagent cost estimate/);
    assert.match(compare, /Cost with subagent estimate/);
    assert.match(compare, /est\. /);
    assert.match(compare, /\$0\.003750/);
    assert.match(compare, />—</);
    assert.doesNotMatch(compare, /metric is not defined/);

    const estDetail = rendered.openSession('parent-est');
    assert.match(estDetail, /Session cost/);
    assert.match(estDetail, /Session tokens/);
    assert.match(estDetail, /Parent agent/);
    assert.match(estDetail, /Parent input tokens/);
    assert.match(estDetail, /Subagent cost estimate/);
    assert.match(estDetail, /est\. /);
    assert.match(estDetail, /cost with estimate/);

    const measDetail = rendered.openSession('parent-meas');
    assert.match(measDetail, /\$0\.003945/);
    assert.doesNotMatch(measDetail, /Subagent cost estimate/);
    assert.doesNotMatch(measDetail, /unavailable/);

    const measCompare = rendered.comparePair('parent-meas', 'parent-quiet');
    assert.match(measCompare, /\$0\.003945/);
    assert.doesNotMatch(measCompare, /Estimate only/);
    assert.doesNotMatch(measCompare, /separate estimate/);

    const meas = uiData.details['parent-meas'];
    assert.equal(meas.estimated_cost_fmt, '$0.003945');
    assert.equal(meas.subagents.cost_estimate.available, false);
    assert.equal(meas.subagents.cost_estimate.children_measured, 1);

    const est = uiData.details['parent-est'];
    assert.equal(est.estimated_cost_fmt, '$0.003750');
    assert.match(est.subagents.cost_estimate.estimated_cost_fmt, /^est\. /);
    assert.equal(started.port > 0, true);
  });
});
