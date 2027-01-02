'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempWorkspace, homeFor, rmTemp, runCli } = require('./helpers');
const { readEvents } = require('../src/lib/storage');
const { userHookPath, userHookCommand } = require('../src/lib/user-hook');
const { teamHookCommand } = require('../src/lib/team-hook');
const { sessionRootsPath, pendingSessionsPath } = require('../src/lib/session-roots');

describe('2.1.5 multi-root session attribution', () => {
  let parent;
  let north;
  let south;

  beforeEach(() => {
    parent = makeTempWorkspace('tokenprof-215-');
    north = path.join(parent, 'repo-north');
    south = path.join(parent, 'repo-south');
    fs.mkdirSync(path.join(north, 'src'), { recursive: true });
    fs.mkdirSync(path.join(south, 'backend', 'src'), { recursive: true });
    fs.writeFileSync(path.join(south, 'backend', 'src', 'app.ts'), 'export const n = 1;\n');
    fs.writeFileSync(path.join(north, 'package.json'), '{"name":"repo-north"}\n');
    fs.writeFileSync(path.join(south, 'package.json'), '{"name":"repo-south"}\n');
  });

  afterEach(() => rmTemp(parent));

  function personalHook(payload, extraEnv = {}) {
    const home = homeFor(parent);
    return spawnSync('sh', ['-c', userHookCommand({ home })], {
      cwd: parent,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv },
    });
  }

  it('records a multi-root personal hook against the root that contains the tool path', () => {
    assert.equal(runCli(['init', '--mode', 'personal'], { cwd: north, env: { HOME: homeFor(parent), USERPROFILE: homeFor(parent) } }).status, 0);
    const result = personalHook({
      hook_event_name: 'postToolUse',
      conversation_id: 'sess-south-read',
      tool_name: 'Read',
      tool_input: { path: path.join(south, 'backend', 'src', 'app.ts') },
      workspace_roots: [north, south],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readEvents(north).length, 0);
    assert.equal(readEvents(south).length, 1);
    assert.equal(readEvents(south)[0].session_id, 'sess-south-read');
  });

  it('keeps later pathless events on the session root', () => {
    runCli(['init', '--mode', 'personal'], { cwd: south, env: { HOME: homeFor(parent), USERPROFILE: homeFor(parent) } });
    personalHook({
      hook_event_name: 'postToolUse',
      conversation_id: 'sess-sticky',
      tool_name: 'Grep',
      tool_input: { path: 'repo-south', pattern: 'n' },
      workspace_roots: [north, south],
    });
    const stop = personalHook({
      hook_event_name: 'stop',
      conversation_id: 'sess-sticky',
      workspace_roots: [north, south],
      token_usage: { input_tokens: 4, output_tokens: 1 },
    });
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(readEvents(north).length, 0);
    assert.ok(readEvents(south).some((event) => event.type === 'stop' && event.session_id === 'sess-sticky'));
    const map = JSON.parse(fs.readFileSync(sessionRootsPath(homeFor(parent)), 'utf8'));
    assert.equal(map['sess-sticky'].root, path.resolve(south));
  });

  it('buffers events until a path appears, then flushes them to that root', () => {
    runCli(['init', '--mode', 'personal'], { cwd: north, env: { HOME: homeFor(parent), USERPROFILE: homeFor(parent) } });
    personalHook({
      hook_event_name: 'afterAgentResponse',
      conversation_id: 'sess-buffer',
      workspace_roots: [north, south],
      text: 'working',
    });
    assert.equal(readEvents(north).length, 0);
    assert.equal(readEvents(south).length, 0);
    assert.equal(fs.existsSync(pendingSessionsPath(homeFor(parent))), true);

    personalHook({
      hook_event_name: 'postToolUse',
      conversation_id: 'sess-buffer',
      tool_name: 'Read',
      tool_input: { path: 'repo-south/backend/src/app.ts' },
      workspace_roots: [north, south],
    });
    assert.equal(readEvents(north).length, 0);
    const events = readEvents(south);
    assert.ok(events.some((event) => event.session_id === 'sess-buffer'));
    assert.ok(events.length >= 2);
  });

  it('marks a session low confidence when it ends with no path evidence', () => {
    runCli(['init', '--mode', 'personal'], { cwd: north, env: { HOME: homeFor(parent), USERPROFILE: homeFor(parent) } });
    personalHook({
      hook_event_name: 'stop',
      conversation_id: 'sess-unknown',
      workspace_roots: [north, south],
      token_usage: { input_tokens: 2, output_tokens: 1 },
    });
    assert.equal(readEvents(south).length, 0);
    const events = readEvents(north);
    assert.equal(events.length, 1);
    assert.equal(events[0].root_confidence, 'low');
  });

  it('honors TOKENPROF_ROOT over path evidence', () => {
    runCli(['init', '--mode', 'personal'], { cwd: north, env: { HOME: homeFor(parent), USERPROFILE: homeFor(parent) } });
    personalHook(
      {
        hook_event_name: 'postToolUse',
        conversation_id: 'sess-override',
        tool_name: 'Read',
        tool_input: { path: path.join(south, 'backend', 'src', 'app.ts') },
        workspace_roots: [north, south],
      },
      { TOKENPROF_ROOT: north }
    );
    assert.equal(readEvents(south).length, 0);
    assert.equal(readEvents(north).length, 1);
  });

  it('records a multi-root team hook against the root that contains the tool path', () => {
    for (const root of [north, south]) {
      const bin = path.join(root, 'node_modules', 'tokenprof', 'bin', 'tokenprof.js');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.symlinkSync(path.resolve(__dirname, '..', 'bin', 'tokenprof.js'), bin);
    }
    const result = spawnSync('sh', ['-c', teamHookCommand()], {
      cwd: parent,
      input: JSON.stringify({
        hook_event_name: 'postToolUse',
        conversation_id: 'sess-team-south',
        tool_name: 'Read',
        tool_input: { path: path.join(south, 'backend', 'src', 'app.ts') },
        workspace_roots: [north, south],
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: homeFor(parent), USERPROFILE: homeFor(parent) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readEvents(north).length, 0);
    assert.equal(readEvents(south)[0].session_id, 'sess-team-south');
  });

  it('says the personal hook was upgraded on re-init', () => {
    runCli(['init', '--mode', 'personal'], { cwd: north });
    const hookFile = userHookPath(homeFor(north));
    fs.writeFileSync(hookFile, "'use strict';\n// old hook\n");
    const result = runCli(['init', '--mode', 'personal'], { cwd: north });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /upgraded personal hook script/);
    assert.match(fs.readFileSync(hookFile, 'utf8'), /TOKENPROF_ROOT/);
  });

  it('doctor finds a misplaced session and move-session relocates it', () => {
    const sessionId = 'sess-misplaced';
    fs.mkdirSync(path.join(north, '.tokenprof'), { recursive: true });
    fs.writeFileSync(
      path.join(north, '.tokenprof', 'sessions.jsonl'),
      JSON.stringify({
        session_id: sessionId,
        type: 'tool',
        tool: 'Read',
        path: path.join(south, 'backend', 'src', 'app.ts'),
      }) + '\n'
    );
    fs.writeFileSync(
      path.join(north, '.tokenprof', 'subagents.json'),
      JSON.stringify({ 'child-1': sessionId }, null, 2) + '\n'
    );

    const doctor = runCli(['doctor'], { cwd: north });
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, new RegExp(`misplaced session: ${sessionId}`));
    assert.match(doctor.stdout, /repo-south/);

    const moved = runCli(['move-session', sessionId, '--to', south], { cwd: north });
    assert.equal(moved.status, 0, moved.stderr + moved.stdout);
    assert.equal(readEvents(north).length, 0);
    assert.equal(readEvents(south)[0].session_id, sessionId);
    const links = JSON.parse(fs.readFileSync(path.join(south, '.tokenprof', 'subagents.json'), 'utf8'));
    assert.equal(links['child-1'], sessionId);
  });
});
