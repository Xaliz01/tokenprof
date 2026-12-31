'use strict';

const readline = require('node:readline');

let shared = null;
const pending = [];
const buffered = [];

function stdinIsTty() {
  if (process.env.TOKENPROF_FORCE_TTY === '1') return true;
  return Boolean(process.stdin.isTTY);
}

function ensureReader() {
  if (shared) return shared;
  shared = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  shared.on('line', (line) => {
    const waiter = pending.shift();
    if (waiter) waiter(String(line || '').trim());
    else buffered.push(String(line || '').trim());
  });
  shared.on('close', () => {
    while (pending.length) pending.shift()('');
    shared = null;
  });
  return shared;
}

function readLine() {
  ensureReader();
  if (buffered.length) return Promise.resolve(buffered.shift());
  return new Promise((resolve) => pending.push(resolve));
}

async function ask(question) {
  process.stdout.write(question);
  return readLine();
}

async function promptInitMode() {
  process.stdout.write(
    [
      'Install mode:',
      '  1) Personal (default) — hooks for this user only',
      '  2) Team — add tokenprof as a project devDependency',
      '',
    ].join('\n')
  );
  const answer = (await ask('Choice [1]: ')).toLowerCase();
  if (answer === '2' || answer === 'team' || answer === 't') return 'team';
  return 'personal';
}

async function promptYesNo(question) {
  const answer = (await ask(`${question} [y/N]: `)).toLowerCase();
  return answer === 'y' || answer === 'yes';
}

module.exports = {
  stdinIsTty,
  ask,
  promptInitMode,
  promptYesNo,
};
