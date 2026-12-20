'use strict';

const { resolveWorkspaceRoot } = require('../lib/workspace');
const { readEvents, appendEvent, ensureTokenprofDir } = require('../lib/storage');
const { ingestClaudeTranscripts } = require('../adapters/claude-code');
const { ingestCodexSessions } = require('../adapters/codex');
const { estimateCost } = require('../lib/pricing');

async function ingestCommand(args) {
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd, root: args.root });
  const adapter = args.adapter || 'all';
  ensureTokenprofDir(workspaceRoot);

  const incoming = [];
  if (adapter === 'all' || adapter === 'claude-code') {
    incoming.push(...ingestClaudeTranscripts(workspaceRoot));
  }
  if (adapter === 'all' || adapter === 'codex') {
    incoming.push(...ingestCodexSessions(workspaceRoot));
  }
  if (adapter !== 'all' && adapter !== 'claude-code' && adapter !== 'codex') {
    throw new Error('ingest --adapter must be claude-code, codex, or omitted for both');
  }

  const existing = new Set(
    readEvents(workspaceRoot).map((event) => `${event.adapter}|${event.session_id}|${event.generation_id || ''}|${event.event}|${event.ts || ''}|${event.tool || ''}`)
  );

  let written = 0;
  for (const event of incoming) {
    const key = `${event.adapter}|${event.session_id}|${event.generation_id || ''}|${event.event}|${event.ts || ''}|${event.tool || ''}`;
    if (existing.has(key)) continue;
    if (event.type === 'stop' && event.metrics) {
      event.estimated_cost = estimateCost(event.metrics, event.model);
    }
    appendEvent(workspaceRoot, event);
    existing.add(key);
    written += 1;
  }

  process.stdout.write(`Ingested ${written} event(s) into .tokenprof/sessions.jsonl\n`);
}

module.exports = { ingestCommand };
