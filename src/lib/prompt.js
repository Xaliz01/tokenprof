'use strict';

const fs = require('node:fs');
const readline = require('node:readline');

let shared = null;
const pending = [];
const buffered = [];

function stdinIsTty() {
  if (process.env.TOKENPROF_FORCE_TTY === '1') return true;
  return Boolean(process.stdin.isTTY);
}

function stdoutIsTty() {
  if (process.env.TOKENPROF_FORCE_TTY === '1') return true;
  return Boolean(process.stdout.isTTY);
}

function canPrompt() {
  return stdinIsTty() && stdoutIsTty();
}

function writePrompt(text) {
  const chunk = String(text);
  try {
    fs.writeSync(1, chunk);
  } catch {
    process.stdout.write(chunk);
  }
}

function ensureReader() {
  if (shared) return shared;
  shared = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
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

function closePrompt() {
  const rl = shared;
  shared = null;
  if (rl) {
    try {
      rl.close();
    } catch {
      // The interface may already be closed.
    }
  }
  while (pending.length) pending.shift()('');
  buffered.length = 0;
  try {
    if (typeof process.stdin.pause === 'function') process.stdin.pause();
    if (typeof process.stdin.unref === 'function') process.stdin.unref();
  } catch {
    // stdin may already be closed.
  }
}

async function ask(question) {
  writePrompt(question);
  try {
    return await readLine();
  } finally {
    // Keep the reader for a following question in the same command.
    // The command runner closes it when the command finishes.
  }
}

async function promptInitMode() {
  writePrompt(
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
  stdoutIsTty,
  canPrompt,
  ask,
  promptInitMode,
  promptYesNo,
  closePrompt,
};
