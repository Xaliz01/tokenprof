'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TEAM_HOOK_RELATIVE = path.join('.cursor', 'tokenprof-hook.js');

function teamHookPath(workspaceRoot) {
  return path.join(workspaceRoot, TEAM_HOOK_RELATIVE);
}

function teamHookSource() {
  return `'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const eventName = process.argv[2] || '';
const workspaceRoot = path.resolve(__dirname, '..');
const bin = path.join(workspaceRoot, 'node_modules', 'tokenprof', 'bin', 'tokenprof.js');

function silentOk() {
  if (eventName === 'subagentStart') {
    process.stdout.write('{"permission":"allow"}\\n');
  }
  process.exit(0);
}

if (!eventName || !fs.existsSync(bin)) {
  silentOk();
}

let ran = false;
try {
  const result = spawnSync(process.execPath, [bin, 'hook', eventName, '--root', workspaceRoot], {
    cwd: workspaceRoot,
    stdio: 'inherit',
  });
  ran = Boolean(result) && result.status === 0;
} catch {
  ran = false;
}

if (!ran && eventName === 'subagentStart') {
  process.stdout.write('{"permission":"allow"}\\n');
}
process.exit(0);
`;
}

function writeTeamHook(workspaceRoot) {
  const file = teamHookPath(workspaceRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, teamHookSource(), 'utf8');
  return file;
}

function removeTeamHook(workspaceRoot) {
  const file = teamHookPath(workspaceRoot);
  if (!fs.existsSync(file)) return { file, removed: false };
  fs.unlinkSync(file);
  return { file, removed: true };
}

function teamHookCommand(eventName) {
  return `node .cursor/tokenprof-hook.js ${eventName}`;
}

function isTeamHookCommand(command) {
  return String(command || '').includes('tokenprof-hook.js');
}

module.exports = {
  TEAM_HOOK_RELATIVE,
  teamHookPath,
  teamHookSource,
  writeTeamHook,
  removeTeamHook,
  teamHookCommand,
  isTeamHookCommand,
};
