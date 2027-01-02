'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { initCommand } = require('./commands/init');
const { uninstallCommand } = require('./commands/uninstall');
const { hookCommand } = require('./commands/hook');
const { reportCommand } = require('./commands/report');
const { inspectCommand } = require('./commands/inspect');
const { compareCommand } = require('./commands/compare');
const { adviseCommand } = require('./commands/advise');
const { uiCommand } = require('./commands/ui');
const { markCommand, checkCommand } = require('./commands/mark');
const { benchCommand } = require('./commands/bench');
const { ingestCommand } = require('./commands/ingest');
const { auditCommand } = require('./commands/audit');
const { updateCommand } = require('./commands/update');
const { doctorCommand } = require('./commands/doctor');
const { moveSessionCommand } = require('./commands/move-session');
const { usageCommand } = require('./commands/usage');
const { closePrompt } = require('./lib/prompt');
const { resolveWorkspaceRoot } = require('./lib/workspace');
const { applyWorkspaceConfig } = require('./lib/config');
const { maybeRefreshRuntime, refreshRuntimeMessage } = require('./lib/runtime');
const { warnIfOutdated } = require('./lib/update-check');

const RUNTIME_REFRESH_COMMANDS = new Set([
  'report',
  'inspect',
  'compare',
  'mark',
  'check',
  'bench',
  'ingest',
  'advise',
  'audit',
  'ui',
]);

const USAGE = `tokenprof — local-first token profiler for AI coding agents

Usage:
  tokenprof init [--mode personal|team] [--yes] [--local] [--global] [--command <cmd>] [--adapter cursor|claude-code]
  tokenprof update [--local] [--global] [--command <cmd>] [--adapter cursor|claude-code]
  tokenprof uninstall [--yes] [--adapter cursor|claude-code]
  tokenprof doctor [--root <path>] [--fix] [--yes]
  tokenprof move-session <session_id> --to <dir> [--root <path>]
  tokenprof ingest [--adapter claude-code|codex]
  tokenprof report [--last N] [--exclude-model <pattern>] [--redact] [--md] [--json] [-o|--out [path]]
  tokenprof inspect [session-id] [--exclude-model <pattern>] [--redact] [--md] [--json] [-o|--out [path]]
  tokenprof usage import <file.csv> [--exclude-model <pattern>]
  tokenprof compare <sessionA> <sessionB> [--exclude-model <pattern>] [--require-success] [--task <id>] [--redact] [--md] [--json] [-o|--out [path]]
  tokenprof mark <session-id> --task <id> --pass|--fail
  tokenprof check <session-id> --task <id> --check "<command>"
  tokenprof bench <init|record|report> [session-id] [--task <id>] [--json]
  tokenprof advise [--last N] [--redact] [--md] [--json] [-o|--out [path]]
  tokenprof audit [dir] [--sessions <path>] [--copy] [--redact] [--json] [-o|--out [path]]
  tokenprof ui [--port <port>] [--no-open] [--redact] [--file <path>] [--root <path>] [--exclude-model <pattern>]
  tokenprof hook <event> [--root <dir>] [--adapter <id>]   (invoked by agent hooks; reads JSON on stdin)

Options:
  --mode <name>    init: personal (default) or team
  --yes            init/uninstall: skip prompts; may run the package manager
  --local          Alias for the default pinned install (kept for compatibility)
  --global         Install hooks as "tokenprof hook" (requires tokenprof on PATH)
  --command <cmd>  Custom hook invocation command (overrides --local/--global)
  --adapter <id>   cursor (default), claude-code, or codex
  --root <dir>     Explicit workspace root for hook ingestion (embedded by init)
  --task <id>      Task id for mark, check, compare, and bench record
  --pass           mark: task succeeded
  --fail           mark: task failed
  --check <cmd>    check: command that exits 0 only when the task succeeded
  --require-success  compare: both sessions must be marked successful
  --last N         Number of recent sessions (default: 10)
  --copy           audit: copy the audit prompt to the system clipboard
  --sessions <path> audit: path to sessions.jsonl for cross-referencing (auto-reads .tokenprof/sessions.jsonl)
  --redact         Anonymize paths, greps, and shell commands for safe sharing
  --md             Markdown output
  --json           JSON output
  -o, --out [path] Write output to a file (creates parent dirs).
                   If path is omitted, writes Markdown to
                   .tokenprof/reports/<command>-<timestamp>.md
                   (or .json when --json is passed).
                   If path ends in .md/.markdown or .json and neither
                   --md nor --json is set, format is inferred.
  --port <port>    UI server port (default: 4173; 0 = ephemeral)
  --no-open        Do not auto-open a browser for tokenprof ui
  --file <path>    UI: read sessions from this JSONL file instead of
                   .tokenprof/sessions.jsonl
  --exclude-model <pattern>
                   Drop usage-export rows whose model matches a substring or * pattern
  -h, --help       Show help
  -v, --version    Show version
`;

async function run(argv) {
  try {
    return await runInner(argv);
  } finally {
    closePrompt();
  }
}

async function runInner(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  if (argv[0] === '-v' || argv[0] === '--version' || argv[0] === 'version') {
    const pkg = require('../package.json');
    process.stdout.write(`${pkg.version}\n`);
    await warnIfOutdated({ command: 'version', checkNpm: true });
    return;
  }

  const [command, ...rest] = argv;

  switch (command) {
    case 'init':
      return runUserCommand('init', parseArgs(rest), initCommand);
    case 'update':
      return updateCommand(parseArgs(rest));
    case 'uninstall':
      return runUserCommand('uninstall', parseArgs(rest), uninstallCommand);
    case 'doctor':
      return runUserCommand('doctor', parseArgs(rest), doctorCommand);
    case 'move-session':
      return runUserCommand('move-session', parseArgs(rest, { positional: ['sessionId'] }), moveSessionCommand);
    case 'hook':
      return hookCommand(rest);
    case 'report':
      return runUserCommand('report', parseArgs(rest), reportCommand);
    case 'usage':
      return runUserCommand('usage', parseArgs(rest), usageCommand);
    case 'inspect':
      return runUserCommand('inspect', parseArgs(rest, { positional: ['sessionId'] }), inspectCommand);
    case 'compare':
      return runUserCommand(
        'compare',
        parseArgs(rest, { positional: ['sessionA', 'sessionB'] }),
        compareCommand
      );
    case 'mark':
      return runUserCommand('mark', parseArgs(rest, { positional: ['sessionId'] }), markCommand);
    case 'check':
      return runUserCommand('check', parseArgs(rest, { positional: ['sessionId'] }), checkCommand);
    case 'bench':
      return runUserCommand(
        'bench',
        parseArgs(rest, { positional: ['action', 'sessionId'] }),
        benchCommand
      );
    case 'ingest':
      return runUserCommand('ingest', parseArgs(rest), ingestCommand);
    case 'advise':
      return runUserCommand('advise', parseArgs(rest), adviseCommand);
    case 'audit':
      return runUserCommand('audit', parseArgs(rest), auditCommand);
    case 'ui':
      return runUserCommand('ui', parseArgs(rest), uiCommand);
    default:
      throw new Error(`Unknown command "${command}". Run tokenprof --help.`);
  }
}

async function runUserCommand(command, args, handler) {
  await warnForCommand(command, args);
  refreshCopiedRuntime(command, args);
  try {
    applyWorkspaceConfig(workspaceRootForRefresh(command, args), args);
  } catch {
    // Missing or invalid config must not fail the command.
  }
  return handler(args);
}

async function warnForCommand(command, args) {
  let workspaceRoot = null;
  try {
    workspaceRoot = workspaceRootForRefresh(command, args);
  } catch {
    workspaceRoot = null;
  }
  await warnIfOutdated({ command, workspaceRoot });
}

function workspaceRootForRefresh(command, args) {
  if (command === 'audit') {
    return path.resolve(args._[0] || args.cwd || process.cwd());
  }
  return resolveWorkspaceRoot({
    cwd: args.cwd,
    root: args.root,
  });
}

function refreshCopiedRuntime(command, args) {
  if (!RUNTIME_REFRESH_COMMANDS.has(command)) return;
  const workspaceRoot = workspaceRootForRefresh(command, args);
  const result = maybeRefreshRuntime(workspaceRoot);
  const message = refreshRuntimeMessage(result);
  if (message) process.stderr.write(`${message}\n`);
  refreshUserRuntime();
}

function refreshUserRuntime() {
  const { userRuntimeDir, userRuntimeBinPath } = require('./lib/user-hook');
  const { installRuntimeAt, packageRoot, packageVersion, compareVersions } = require('./lib/runtime');
  const bin = userRuntimeBinPath();
  if (!fs.existsSync(bin)) return;
  let copied = null;
  try {
    copied = JSON.parse(fs.readFileSync(path.join(userRuntimeDir(), 'package.json'), 'utf8')).version;
  } catch {
    copied = null;
  }
  const running = packageVersion();
  if (copied && compareVersions(running, copied) <= 0) return;
  installRuntimeAt(userRuntimeDir(), packageRoot());
}

/**
 * Lightweight argv parser (zero deps).
 * Supports --flag, --key value, --key=value, -o [path], and ordered positionals.
 */
function parseArgs(argv, options = {}) {
  const positionalNames = options.positional || [];
  const result = {
    _: [],
    local: false,
    global: false,
    redact: false,
    md: false,
    json: false,
    noOpen: false,
    copy: false,
    last: 10,
    command: null,
    out: null,
    port: null,
    file: null,
    task: null,
    pass: false,
    fail: false,
    check: null,
    requireSuccess: false,
    adapter: null,
    sessions: null,
    mode: null,
    yes: false,
    excludeModels: [],
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--') {
      result._.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let key;
      let value;
      if (eq !== -1) {
        key = arg.slice(2, eq);
        value = arg.slice(eq + 1);
      } else {
        key = arg.slice(2);
        const next = argv[i + 1];
        if (key === 'out') {
          // Bare --out when at end of argv or next token is another flag.
          if (next && !next.startsWith('-')) {
            value = next;
            i += 1;
          } else {
            value = true;
          }
        } else if (next && !next.startsWith('-') && needsValue(key)) {
          value = next;
          i += 1;
        } else {
          value = true;
        }
      }
      assignFlag(result, key, value);
    } else if (arg === '-o') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        result.out = next;
        i += 1;
      } else {
        result.out = true;
      }
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option ${arg}`);
    } else {
      result._.push(arg);
    }
    i += 1;
  }

  positionalNames.forEach((name, idx) => {
    if (result._[idx] != null) result[name] = result._[idx];
  });

  return result;
}

function needsValue(key) {
  return (
    key === 'last' ||
    key === 'command' ||
    key === 'cwd' ||
    key === 'adapter' ||
    key === 'root' ||
    key === 'port' ||
    key === 'file' ||
    key === 'task' ||
    key === 'check' ||
    key === 'sessions' ||
    key === 'mode' ||
    key === 'to' ||
    key === 'exclude-model'
  );
}

function assignFlag(result, key, value) {
  switch (key) {
    case 'local':
      result.local = Boolean(value);
      break;
    case 'global':
      result.global = Boolean(value);
      break;
    case 'redact':
      result.redact = Boolean(value);
      break;
    case 'md':
      result.md = Boolean(value);
      break;
    case 'json':
      result.json = Boolean(value);
      break;
    case 'copy':
      result.copy = Boolean(value);
      break;
    case 'pass':
      result.pass = Boolean(value);
      break;
    case 'fail':
      result.fail = Boolean(value);
      break;
    case 'require-success':
      result.requireSuccess = Boolean(value);
      break;
    case 'task':
      result.task = String(value);
      break;
    case 'check':
      result.check = String(value);
      break;
    case 'no-open':
      result.noOpen = Boolean(value);
      break;
    case 'last':
      result.last = Number(value);
      if (Number.isNaN(result.last) || result.last < 0) {
        throw new Error(`Invalid --last value: ${value}`);
      }
      break;
    case 'command':
      result.command = String(value);
      break;
    case 'cwd':
      result.cwd = String(value);
      break;
    case 'adapter':
      result.adapter = String(value);
      break;
    case 'root':
      result.root = String(value);
      break;
    case 'exclude-model':
      result.excludeModels.push(String(value));
      break;
    case 'port':
      result.port = Number(value);
      if (Number.isNaN(result.port) || result.port < 0) {
        throw new Error(`Invalid --port value: ${value}`);
      }
      break;
    case 'file':
      result.file = String(value);
      break;
    case 'out':
      if (value === true || value === '') {
        result.out = true;
      } else {
        result.out = String(value);
      }
      break;
    case 'sessions':
      result.sessions = String(value);
      break;
    case 'mode':
      result.mode = String(value);
      break;
    case 'yes':
      result.yes = Boolean(value);
      break;
    case 'fix':
      result.fix = Boolean(value);
      break;
    case 'to':
      result.to = String(value);
      break;
    case 'help':
      result.help = true;
      break;
    default:
      throw new Error(`Unknown option --${key}`);
  }
}

module.exports = { run, parseArgs, USAGE };
