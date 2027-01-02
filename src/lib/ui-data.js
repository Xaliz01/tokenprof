'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath, sessionsPath } = require('./workspace');
const { readEvents, groupLinkedSessions, recentSessions } = require('./storage');
const { analyzeSession, summarizeForReport, adviseFromSessions } = require('./analyze');
const { createRedactor } = require('./redact');
const { sessionOutcome } = require('./annotations');
const { packageVersion } = require('./runtime');

/**
 * Resolve which JSONL file to read.
 * --file overrides the default <root>/.tokenprof/sessions.jsonl.
 */
function resolveSessionsFile(workspaceRoot, fileArg) {
  if (fileArg) return path.resolve(fileArg);
  return sessionsPath(workspaceRoot);
}

/**
 * Read events from an explicit file path (same tolerant JSONL parsing as storage).
 */
function readEventsFromFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, 'utf8');
  const events = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // skip corrupt lines
    }
  }
  return events;
}

function seedRedactor(redactor, sessions, analyses, workspaceRoot) {
  for (const s of sessions) {
    for (const e of s.events) {
      if (e.path) redactor.redactPath(toRepoRelativePath(e.path, workspaceRoot));
      if (e.pattern) redactor.redactGrep(e.pattern);
      if (e.command) redactor.redactShell(e.command);
    }
  }
  for (const a of analyses) {
    for (const f of a.hottest_files || []) {
      if (f.path) redactor.redactPath(f.path);
    }
    for (const sh of a.verbose_shell || []) {
      if (sh.command) redactor.redactShell(sh.command);
    }
    const actors = [];
    if (a.subagents && a.subagents.parent) actors.push(a.subagents.parent);
    for (const child of (a.subagents && a.subagents.children) || []) actors.push(child);
    for (const actor of actors) {
      for (const f of actor.hottest_files || []) {
        if (f.path) redactor.redactPath(f.path);
      }
      for (const sh of actor.verbose_shell || []) {
        if (sh.command) redactor.redactShell(sh.command);
      }
    }
  }
}

/**
 * Build the structured JSON payload for GET /api/data.
 *
 * @param {object} options
 * @param {string} [options.cwd]
 * @param {string} [options.root]
 * @param {string} [options.file] Absolute or relative path to sessions.jsonl
 * @param {boolean} [options.redact] Force redaction (server --redact lock)
 * @param {boolean} [options.requestRedact] ?redact=1 from the query string
 * @param {number} [options.last] Max sessions (default 50 for UI)
 */
function buildUiData(options = {}) {
  const workspaceRoot = resolveWorkspaceRoot({
    cwd: options.cwd,
    root: options.root,
  });
  const sessionsFile = resolveSessionsFile(workspaceRoot, options.file);
  const events = options.file
    ? readEventsFromFile(sessionsFile)
    : readEvents(workspaceRoot);
  const allSessions = groupLinkedSessions(events, workspaceRoot);
  const sessions = recentSessions(allSessions, options.last ?? 50);

  const forceRedact = Boolean(options.redact);
  const wantRedact = forceRedact || Boolean(options.requestRedact);

  let analyses = sessions.map((s) => analyzeSession(s, { workspaceRoot, excludeModels: options.excludeModels || [] }));
  let summaries = analyses.map((a) => {
    const summary = summarizeForReport(a);
    return {
      ...summary,
      waste_count: Array.isArray(a.waste_signals) ? a.waste_signals.length : 0,
      exploration_before_pct: a.exploration?.before_pct ?? 0,
      duration_ms: a.duration_ms ?? 0,
      outcome: sessionOutcome(workspaceRoot, a.session_id),
    };
  });
  let advise = adviseFromSessions(analyses);
  let adviseBySession = {};
  for (const a of analyses) {
    adviseBySession[a.session_id] = adviseFromSessions([a]);
  }

  const repoName = path.basename(workspaceRoot);

  if (wantRedact) {
    const redactor = createRedactor({ repoName });
    seedRedactor(redactor, sessions, analyses, workspaceRoot);
    analyses = analyses.map((a) => redactor.redactObject(a));
    summaries = summaries.map((s) => {
      const redacted = redactor.redactObject(s);
      redacted.waste_signals = (redacted.waste_signals || []).map((w) =>
        redactor.redactText(String(w))
      );
      return redacted;
    });
    advise = redactor.redactObject(advise);
    const redactedBySession = {};
    for (const [id, sessionAdvise] of Object.entries(adviseBySession)) {
      redactedBySession[id] = redactor.redactObject(sessionAdvise);
    }
    adviseBySession = redactedBySession;
  }

  const details = {};
  for (const a of analyses) {
    details[a.session_id] = a;
  }

  let costIncludesEstimate = false;
  const totalCost = analyses.reduce((sum, a) => {
    if (a.subagents && a.subagents.cost_estimate && a.subagents.cost_estimate.available) {
      costIncludesEstimate = true;
    }
    const combined = a.cost_with_subagent_estimate;
    return sum + (combined != null ? Number(combined) || 0 : (a.estimated_cost || 0));
  }, 0);
  const totalTools = analyses.reduce((sum, a) => sum + (a.total_tool_calls || 0), 0);
  let cacheSum = 0;
  let cacheN = 0;
  for (const a of analyses) {
    const pct = a.metrics?.cache_read_share_pct;
    if (a.measured !== false && typeof pct === 'number' && !Number.isNaN(pct)) {
      cacheSum += pct;
      cacheN += 1;
    }
  }

  return {
    repo: wantRedact ? 'repo' : repoName,
    version: packageVersion(),
    workspace_root: wantRedact ? null : workspaceRoot,
    sessions_file: wantRedact ? null : sessionsFile,
    redact: wantRedact,
    redact_locked: forceRedact,
    empty: sessions.length === 0,
    overview: {
      total_sessions: sessions.length,
      total_estimated_cost: totalCost,
      cost_includes_estimate: costIncludesEstimate,
      avg_cache_hit_pct: cacheN ? Math.round((cacheSum / cacheN) * 10) / 10 : 0,
      total_tool_calls: totalTools,
    },
    sessions: summaries,
    details,
    advise,
    advise_by_session: adviseBySession,
  };
}

module.exports = {
  buildUiData,
  resolveSessionsFile,
  readEventsFromFile,
};
