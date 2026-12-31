'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');

const MAX_LOG_BYTES = 64 * 1024;

function hookErrorsPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'hook-errors.log');
}

function hookStatusPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'hook-status.json');
}

function redactHookText(text) {
  let out = String(text || '');
  const home = os.homedir();
  if (home) out = out.split(home).join('~');
  out = out.replace(/(?:token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]');
  return out.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function rotateIfNeeded(file) {
  try {
    const stat = fs.statSync(file);
    if (stat.size <= MAX_LOG_BYTES) return;
    const rotated = `${file}.1`;
    try {
      fs.rmSync(rotated, { force: true });
    } catch {
      // Previous rotation may be absent.
    }
    fs.renameSync(file, rotated);
  } catch {
    // Missing log does not need rotation.
  }
}

function appendHookError(workspaceRoot, message) {
  if (!workspaceRoot) return;
  try {
    const dir = tokenprofDir(workspaceRoot);
    fs.mkdirSync(dir, { recursive: true });
    const file = hookErrorsPath(workspaceRoot);
    rotateIfNeeded(file);
    const line = `${new Date().toISOString()} ${redactHookText(message)}\n`;
    fs.appendFileSync(file, line, 'utf8');
  } catch {
    // Diagnostics must never block the agent.
  }
}

function writeHookStatus(workspaceRoot, status) {
  if (!workspaceRoot) return;
  try {
    fs.mkdirSync(tokenprofDir(workspaceRoot), { recursive: true });
    const body = {
      event: status && status.event ? String(status.event) : null,
      ok: Boolean(status && status.ok),
      ts: new Date().toISOString(),
    };
    fs.writeFileSync(hookStatusPath(workspaceRoot), `${JSON.stringify(body)}\n`, 'utf8');
  } catch {
    // Diagnostics must never block the agent.
  }
}

function readHookStatus(workspaceRoot) {
  try {
    return JSON.parse(fs.readFileSync(hookStatusPath(workspaceRoot), 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  MAX_LOG_BYTES,
  hookErrorsPath,
  hookStatusPath,
  redactHookText,
  appendHookError,
  writeHookStatus,
  readHookStatus,
};
