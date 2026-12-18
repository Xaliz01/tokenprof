'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');

/**
 * Infer md/json flags from an explicit --out path when neither --md nor --json
 * was passed. Explicit format flags always win.
 */
function inferFormatFromOutPath(outPath, args = {}) {
  const explicit = Boolean(args.md || args.json);
  if (explicit) {
    return { md: Boolean(args.md), json: Boolean(args.json) };
  }
  if (typeof outPath !== 'string' || !outPath) {
    // Bare --out with no format flag → Markdown by default.
    return { md: true, json: false };
  }
  const lower = outPath.toLowerCase();
  if (lower.endsWith('.json')) return { md: false, json: true };
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return { md: true, json: false };
  // Unknown extension with no format flag: keep plain terminal text (neither).
  return { md: false, json: false };
}

/**
 * Format a UTC timestamp for default report filenames: YYYYMMDD-HHMMSS.
 */
function formatOutTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

function defaultReportsDir(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'reports');
}

/**
 * Build the default out path: `.tokenprof/reports/<command>-<timestamp>.<ext>`
 */
function defaultOutPath(workspaceRoot, command, ext, date = new Date()) {
  const safeCmd = String(command || 'report').replace(/[^\w-]+/g, '');
  const safeExt = String(ext || 'md').replace(/^\./, '');
  return path.join(defaultReportsDir(workspaceRoot), `${safeCmd}-${formatOutTimestamp(date)}.${safeExt}`);
}

/**
 * Resolve whether to write to a file and which format flags to use.
 *
 * `args.out`:
 * - `undefined` / falsy → stdout only
 * - `true` → bare `--out` / `-o` → default path under `.tokenprof/reports/`
 * - string → explicit path
 */
function resolveOutputTarget(args, { command, workspaceRoot, now } = {}) {
  const hasOut = args.out === true || (typeof args.out === 'string' && args.out.length > 0);
  if (!hasOut) {
    return {
      outPath: null,
      md: Boolean(args.md),
      json: Boolean(args.json),
    };
  }

  const explicitPath = typeof args.out === 'string' ? args.out : null;
  const format = inferFormatFromOutPath(explicitPath, args);

  let outPath = explicitPath;
  if (!outPath) {
    const ext = format.json ? 'json' : 'md';
    outPath = defaultOutPath(workspaceRoot, command, ext, now);
  } else if (!path.isAbsolute(outPath)) {
    outPath = path.resolve(workspaceRoot || process.cwd(), outPath);
  }

  return {
    outPath,
    md: format.md,
    json: format.json,
  };
}

/**
 * Write UTF-8 output to `outPath`, creating parent directories as needed.
 * Prints a brief confirmation to stdout.
 */
function writeCommandOutput(outPath, content, command) {
  const dir = path.dirname(outPath);
  fs.mkdirSync(dir, { recursive: true });
  const body = content.endsWith('\n') ? content : `${content}\n`;
  fs.writeFileSync(outPath, body, 'utf8');
  process.stdout.write(`Wrote ${command} output to ${outPath}\n`);
  return outPath;
}

/**
 * Emit command output either to `--out` or stdout.
 */
function emitCommandOutput(content, args, { command, workspaceRoot, now } = {}) {
  const target = resolveOutputTarget(args, { command, workspaceRoot, now });
  const formatted = content; // already formatted by caller with target.md/json
  if (target.outPath) {
    writeCommandOutput(target.outPath, formatted, command);
  } else {
    process.stdout.write(formatted + (formatted.endsWith('\n') ? '' : '\n'));
  }
  return target;
}

module.exports = {
  inferFormatFromOutPath,
  formatOutTimestamp,
  defaultReportsDir,
  defaultOutPath,
  resolveOutputTarget,
  writeCommandOutput,
  emitCommandOutput,
};
