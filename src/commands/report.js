'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath } = require('../lib/workspace');
const { readEvents, groupSessions, recentSessions } = require('../lib/storage');
const { analyzeSession, summarizeForReport } = require('../lib/analyze');
const { formatReport } = require('../lib/format');
const { createRedactor } = require('../lib/redact');

async function reportCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd });
  const events = readEvents(workspaceRoot);
  const sessions = recentSessions(groupSessions(events), args.last ?? 10);
  let summaries = sessions.map((s) =>
    summarizeForReport(analyzeSession(s, { workspaceRoot }))
  );

  if (args.redact) {
    const repoName = path.basename(workspaceRoot);
    const redactor = createRedactor({ repoName });
    // Seed path/grep/shell maps from analyses so redaction is consistent
    for (const s of sessions) {
      const a = analyzeSession(s, { workspaceRoot });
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

  const out = formatReport(summaries, { md: args.md, json: args.json });
  process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
}

module.exports = { reportCommand };
