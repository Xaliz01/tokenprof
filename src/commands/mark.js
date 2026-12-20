'use strict';

const { resolveWorkspaceRoot } = require('../lib/workspace');
const { readEvents, groupSessions, findSession } = require('../lib/storage');
const { setAnnotation } = require('../lib/annotations');
const { runCheck } = require('../lib/bench');

async function markCommand(args) {
  const sessionArg = args.sessionId || args._[0];
  if (!sessionArg) {
    throw new Error('Usage: tokenprof mark <session-id> --task <id> --pass|--fail');
  }
  if (!args.task) throw new Error('mark requires --task <id>');
  if (Boolean(args.pass) === Boolean(args.fail)) {
    throw new Error('mark requires exactly one of --pass or --fail');
  }

  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const session = findSession(groupSessions(readEvents(workspaceRoot)), sessionArg);
  if (!session) throw new Error(`Session not found: ${sessionArg}`);

  const note = setAnnotation(workspaceRoot, session.session_id, {
    task_id: String(args.task),
    success: Boolean(args.pass),
    check: null,
    source: 'mark',
  });
  process.stdout.write(
    `Marked ${session.session_id} task=${note.task_id} success=${note.success}\n`
  );
}

async function checkCommand(args) {
  const sessionArg = args.sessionId || args._[0];
  const command = args.check || args._.slice(1).join(' ');
  if (!sessionArg || !command) {
    throw new Error('Usage: tokenprof check <session-id> --task <id> --check "<command>"');
  }
  if (!args.task) throw new Error('check requires --task <id>');

  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const session = findSession(groupSessions(readEvents(workspaceRoot)), sessionArg);
  if (!session) throw new Error(`Session not found: ${sessionArg}`);

  const result = runCheck(command, workspaceRoot);
  const note = setAnnotation(workspaceRoot, session.session_id, {
    task_id: String(args.task),
    success: result.success,
    check: command,
    exit_code: result.exit_code,
    source: 'check',
  });
  process.stdout.write(
    `Checked ${session.session_id} task=${note.task_id} success=${note.success} exit=${result.exit_code}\n`
  );
  if (!result.success) process.exitCode = 1;
}

module.exports = { markCommand, checkCommand };
