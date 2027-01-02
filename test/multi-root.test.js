'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, runCli, writeSessions } = require('./helpers');
const { resolveWorkspaceRoot } = require('../src/lib/workspace');
const { readEvents } = require('../src/lib/storage');
const { readHooksJson, isTokenprofHook, shellQuote } = require('../src/lib/hooks');
const { parseHookArgv } = require('../src/commands/hook');

describe('multi-root workspace resolution', () => {
  let parent;
  let repoA;
  let repoB;

  beforeEach(() => {
    parent = makeTempWorkspace('tokenprof-multiroot-');
    repoA = path.join(parent, 'repo-a');
    repoB = path.join(parent, 'repo-b');
    fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoB, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoA, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repoB, 'src', 'b.ts'), 'export const b = 2;\n');
  });

  afterEach(() => {
    rmTemp(parent);
  });

  describe('--root explicit flag', () => {
    it('parseHookArgv accepts --root before or after the event name', () => {
      assert.deepEqual(parseHookArgv(['postToolUse', '--root', repoB]), {
        eventName: 'postToolUse',
        root: repoB,
        adapter: null,
        rest: [],
      });
      assert.deepEqual(parseHookArgv(['--root', repoB, 'stop']), {
        eventName: 'stop',
        root: repoB,
        adapter: null,
        rest: [],
      });
      assert.deepEqual(parseHookArgv([`--root=${repoB}`, 'afterShellExecution', '--adapter', 'cursor']), {
        eventName: 'afterShellExecution',
        root: repoB,
        adapter: 'cursor',
        rest: [],
      });
    });

    it('init in repoB writes user hooks and never the workspace hooks file', () => {
      const result = runCli(['init'], { cwd: repoB });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.existsSync(path.join(repoB, '.cursor', 'hooks.json')), false);
      const { homeFor } = require('./helpers');
      const { userHooksPath } = require('../src/lib/user-hook');
      const data = JSON.parse(fs.readFileSync(userHooksPath(homeFor(repoB)), 'utf8'));
      for (const event of ['postToolUse', 'afterShellExecution', 'afterAgentResponse', 'stop', 'preCompact', 'subagentStart', 'subagentStop']) {
        assert.match(data.hooks[event][0].command, /tokenprof-hook\.cjs/);
      }
    });

    it('hook postToolUse with --root repoB writes into repoB despite workspace_roots[0]=repoA', () => {
      const payload = {
        conversation_id: 'sess-root-ptu',
        model: 'claude-sonnet-4',
        tool_name: 'Read',
        tool_input: { path: path.join(repoB, 'src', 'b.ts') },
        workspace_roots: [repoA, repoB],
        timestamp: '2026-05-01T12:00:00.000Z',
      };

      const result = runCli(['hook', 'postToolUse', '--root', repoB], {
        cwd: repoA,
        input: JSON.stringify(payload),
      });
      assert.equal(result.status, 0, result.stderr);

      assert.equal(readEvents(repoA).length, 0);
      const events = readEvents(repoB);
      assert.equal(events.length, 1);
      assert.equal(events[0].session_id, 'sess-root-ptu');
      assert.equal(events[0].type, 'tool');
      assert.equal(events[0].tool, 'Read');
    });

    it('hook afterShellExecution with --root repoB writes into repoB', () => {
      const payload = {
        conversation_id: 'sess-root-shell',
        command: 'npm test',
        cwd: repoB,
        exit_code: 0,
        stdout: 'ok',
        stderr: '',
        workspace_roots: [repoA, repoB],
      };

      const result = runCli(['hook', 'afterShellExecution', '--root', repoB], {
        cwd: parent,
        input: JSON.stringify(payload),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readEvents(repoA).length, 0);
      const events = readEvents(repoB);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'shell');
      assert.equal(events[0].command, 'npm test');
    });

    it('hook stop with --root repoB writes into repoB after the session was attributed there', () => {
      runCli(['hook', 'postToolUse'], {
        cwd: parent,
        input: JSON.stringify({
          conversation_id: 'sess-root-stop',
          tool_name: 'Read',
          tool_input: { path: path.join(repoB, 'src', 'b.ts') },
          workspace_roots: [repoA, repoB],
        }),
      });
      const payload = {
        conversation_id: 'sess-root-stop',
        model: 'gpt-4o',
        workspace_roots: [repoA, repoB],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      };

      const result = runCli(['hook', 'stop', '--root', repoB], {
        cwd: repoA,
        input: JSON.stringify(payload),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readEvents(repoA).length, 0);
      const events = readEvents(repoB);
      const stop = events.find((event) => event.type === 'stop');
      assert.ok(stop);
      assert.equal(stop.session_id, 'sess-root-stop');
      assert.ok(stop.estimated_cost >= 0);
    });
  });

  describe('automatic fallback without --root', () => {
    it('picks longest path-prefix match from tool file_path among workspace_roots', () => {
      const fileInB = path.join(repoB, 'src', 'b.ts');
      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, repoB],
          tool_input: { path: fileInB },
          tool_name: 'Read',
        },
        cwd: parent,
      });
      assert.equal(root, path.resolve(repoB));
    });

    it('matches working_directory / cwd fields inside a workspace root', () => {
      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, repoB],
          working_directory: path.join(repoB, 'src'),
        },
        cwd: parent,
      });
      assert.equal(root, path.resolve(repoB));
    });

    it('prefers nested root over parent when both are prefixes', () => {
      const nested = path.join(repoA, 'packages', 'app');
      fs.mkdirSync(nested, { recursive: true });
      const file = path.join(nested, 'index.ts');
      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, nested],
          file_path: file,
        },
        cwd: parent,
      });
      assert.equal(root, path.resolve(nested));
    });

    it('for stop events, prefers root whose sessions.jsonl already has the session id', () => {
      writeSessions(repoB, [
        {
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: 'sess-shared-42',
          ts: '2026-05-01T10:00:00.000Z',
          tool: 'Read',
          path: 'src/b.ts',
        },
      ]);
      // repoA also instrumented, but without this session
      writeSessions(repoA, [
        {
          adapter: 'cursor',
          event: 'postToolUse',
          type: 'tool',
          session_id: 'other-sess',
          ts: '2026-05-01T09:00:00.000Z',
          tool: 'Read',
          path: 'src/a.ts',
        },
      ]);

      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, repoB],
          conversation_id: 'sess-shared-42',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        cwd: parent,
      });
      assert.equal(root, path.resolve(repoB));
    });

    it('hook stop without --root routes to the session-matching root', () => {
      writeSessions(repoB, [
        {
          adapter: 'cursor',
          type: 'tool',
          session_id: 'sess-stop-fallback',
          ts: '2026-05-01T10:00:00.000Z',
          tool: 'Read',
        },
      ]);

      const payload = {
        conversation_id: 'sess-stop-fallback',
        model: 'claude-sonnet-4',
        workspace_roots: [repoA, repoB],
        token_usage: {
          input_tokens: 50,
          output_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      };

      const result = runCli(['hook', 'stop'], {
        cwd: parent,
        input: JSON.stringify(payload),
      });
      assert.equal(result.status, 0, result.stderr);

      assert.equal(readEvents(repoA).length, 0);
      const events = readEvents(repoB);
      assert.ok(events.some((e) => e.type === 'stop' && e.session_id === 'sess-stop-fallback'));
    });

    it('prefers a root that already has .tokenprof when no path/session match', () => {
      fs.mkdirSync(path.join(repoB, '.tokenprof'), { recursive: true });
      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, repoB],
          // stop-like payload: no file paths
          conversation_id: 'brand-new-session',
        },
        cwd: parent,
      });
      assert.equal(root, path.resolve(repoB));
    });

    it('prefers a root whose .cursor/hooks.json references tokenprof', () => {
      fs.mkdirSync(path.join(repoB, '.cursor'), { recursive: true });
      fs.writeFileSync(
        path.join(repoB, '.cursor', 'hooks.json'),
        JSON.stringify(
          {
            version: 1,
            hooks: {
              stop: [{ command: `tokenprof hook stop --root ${repoB}` }],
            },
          },
          null,
          2
        )
      );

      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, repoB],
          conversation_id: 'no-prior-events',
        },
        cwd: parent,
      });
      assert.equal(root, path.resolve(repoB));
    });

    it('falls back to cwd when it sits inside a workspace root', () => {
      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, repoB],
          conversation_id: 'cwd-fallback',
        },
        cwd: path.join(repoB, 'src'),
      });
      assert.equal(root, path.resolve(repoB));
    });

    it('finally falls back to workspace_roots[0] when nothing else matches', () => {
      const root = resolveWorkspaceRoot({
        payload: {
          workspace_roots: [repoA, repoB],
          conversation_id: 'nothing-matches',
        },
        cwd: parent,
      });
      assert.equal(root, path.resolve(repoA));
    });

    it('hook postToolUse without --root uses path match into repoB', () => {
      const fileInB = path.join(repoB, 'src', 'b.ts');
      const payload = {
        conversation_id: 'sess-path-match',
        tool_name: 'Write',
        tool_input: { path: fileInB, contents: 'x' },
        workspace_roots: [repoA, repoB],
      };

      const result = runCli(['hook', 'postToolUse'], {
        cwd: parent,
        input: JSON.stringify(payload),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readEvents(repoA).length, 0);
      assert.equal(readEvents(repoB).length, 1);
      assert.equal(readEvents(repoB)[0].path, fileInB);
    });
  });

  describe('init + uninstall with multi-root --root commands', () => {
    it('round-trips init --local in repoB and uninstall removes --root hooks', () => {
      const init = runCli(['init', '--local'], { cwd: repoB });
      assert.equal(init.status, 0, init.stderr);

      const { homeFor } = require('./helpers');
      const { userHooksPath } = require('../src/lib/user-hook');
      const installed = JSON.parse(fs.readFileSync(userHooksPath(homeFor(repoB)), 'utf8'));
      const stopCmd = installed.hooks.stop.find(isTokenprofHook).command;
      assert.ok(stopCmd.includes(process.execPath) || stopCmd.includes(shellQuote(process.execPath)));
      assert.match(stopCmd, /tokenprof-hook\.cjs/);

      const uninstall = runCli(['uninstall'], { cwd: repoB });
      assert.equal(uninstall.status, 0, uninstall.stderr);
      const after = JSON.parse(fs.readFileSync(userHooksPath(homeFor(repoB)), 'utf8'));
      assert.ok(!(after.hooks.stop || []).some(isTokenprofHook));
      assert.ok(!(after.hooks.postToolUse || []).some(isTokenprofHook));
      assert.ok(!(after.hooks.afterShellExecution || []).some(isTokenprofHook));
    });
  });
});
