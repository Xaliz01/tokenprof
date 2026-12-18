'use strict';

const { buildOptimizeData, formatOptimize } = require('../lib/optimize');
const { copyToClipboard } = require('../lib/clipboard');
const { resolveOutputTarget, writeCommandOutput } = require('../lib/output');
const { resolveWorkspaceRoot } = require('../lib/workspace');

async function optimizeCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd, root: args.root });
  const sessionId = args.session || args.sessionId || args._[0] || null;

  const result = buildOptimizeData({
    cwd: args.cwd,
    root: args.root,
    file: args.file || null,
    last: args.last ?? 10,
    session: sessionId,
    redact: Boolean(args.redact),
  });

  const target = resolveOutputTarget(args, { command: 'optimize', workspaceRoot });
  // optimize is Markdown-first; --json still supported for machine use.
  const out = formatOptimize(result, {
    md: target.md || !target.json,
    json: target.json,
  });

  if (args.copy) {
    const copied = copyToClipboard(result.prompt || out);
    process.stderr.write(`Copied optimization prompt to clipboard via ${copied.tool}\n`);
  }

  if (target.outPath) {
    writeCommandOutput(target.outPath, out, 'optimize');
  } else if (!args.copy || args.json || args.md) {
    // Always print unless the user only asked to --copy (still print by default for piping).
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  } else {
    // --copy without --out: still print so the prompt is visible / pipeable.
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  }
}

module.exports = { optimizeCommand };
