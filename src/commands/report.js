'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath } = require('../lib/workspace');
const { readEvents, groupLinkedSessions, recentSessions } = require('../lib/storage');
const { analyzeSession, summarizeForReport } = require('../lib/analyze');
const { formatReport } = require('../lib/format');
const { createRedactor } = require('../lib/redact');
const { resolveOutputTarget, writeCommandOutput } = require('../lib/output');

async function reportCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const events = readEvents(workspaceRoot);
  const sessions = recentSessions(groupLinkedSessions(events, workspaceRoot), args.last ?? 10);
  let summaries = sessions.map((s) =>
    summarizeForReport(analyzeSession(s, { workspaceRoot, excludeModels: args.excludeModels || [] }))
  );

  if (args.redact) {
    const repoName = path.basename(workspaceRoot);
    const redactor = createRedactor({ repoName });
    // Seed path/grep/shell maps from analyses so redaction is consistent
    for (const s of sessions) {
      const a = analyzeSession(s, { workspaceRoot, excludeModels: args.excludeModels || [] });
      for (const f of a.hottest_files) redactor.redactPath(f.path);
      for (const sh of a.verbose_shell) redactor.redactShell(sh.command);
      for (const e of s.events) {
        if (e.path) redactor.redactPath(toRepoRelativePath(e.path, workspaceRoot));
        if (e.pattern) redactor.redactGrep(e.pattern);
        if (e.command) redactor.redactShell(e.command);
      }
    }
    summaries = summaries.map((s) => {
      const redacted = redactor.redactObject(s);
      redacted.waste_signals = (redacted.waste_signals || []).map((w) =>
        redactor.redactText(String(w))
      );
      return redacted;
    });
  }

  const target = resolveOutputTarget(args, { command: 'report', workspaceRoot });
  const out = formatReport(summaries, { md: target.md, json: target.json });
  if (target.outPath) {
    writeCommandOutput(target.outPath, out, 'report');
  } else {
    process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  }
}

module.exports = { reportCommand };
