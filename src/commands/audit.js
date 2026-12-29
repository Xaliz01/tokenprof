'use strict';

const path = require('node:path');
const { runAudit, formatAuditTerminal, redactAuditResult, buildAuditPrompt } = require('../lib/audit');
const { createRedactor } = require('../lib/redact');
const { resolveOutputTarget, writeCommandOutput } = require('../lib/output');
const { copyToClipboard } = require('../lib/clipboard');

async function auditCommand(args) {
  const targetDir = args._[0] || args.cwd || '.';
  const resolved = path.resolve(targetDir);
  const sessionsOpt = args.sessions || null;

  let result = runAudit(resolved, { sessions: sessionsOpt });

  if (args.redact) {
    const repoName = path.basename(resolved);
    const redactor = createRedactor({ repoName });
    for (const f of result.details.file_sizing.oversized || []) {
      redactor.redactPath(f.path);
    }
    for (const entry of result.suggested_cursorignore || []) {
      redactor.redactPath(entry);
    }
    for (const entry of result.suggested_contracts || []) {
      redactor.redactPath(entry);
    }
    for (const entry of result.details.instructions.alwaysApply?.paths || []) {
      redactor.redactPath(entry);
    }
    for (const entry of result.details.instructions.globRules?.paths || []) {
      redactor.redactPath(entry);
    }
    for (const c of result.details.mcp.configs || []) {
      for (const s of c.servers) redactor.redactGrep(s);
    }
    result = redactAuditResult(result, redactor);
  }

  if (args.copy) {
    const prompt = buildAuditPrompt(result);
    try {
      const { tool } = copyToClipboard(prompt);
      process.stdout.write(`Audit prompt copied to clipboard (${tool}).\n`);
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      process.stdout.write(prompt + '\n');
    }
    return;
  }

  const target = resolveOutputTarget(args, {
    command: 'audit',
    workspaceRoot: resolved,
  });
  const out = formatAuditTerminal(result, { json: target.json, md: target.md });
  if (target.outPath) {
    writeCommandOutput(target.outPath, out, 'audit');
  } else {
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  }
}

module.exports = { auditCommand };
