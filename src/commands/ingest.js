'use strict';

const { resolveWorkspaceRoot } = require('../lib/workspace');
const { readEvents, writeEvents, ensureTokenprofDir } = require('../lib/storage');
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

  const incomingSessions = new Set(
    incoming.map((event) => `${event.adapter}|${event.session_id}`)
  );
  const kept = readEvents(workspaceRoot).filter(
    (event) => !incomingSessions.has(`${event.adapter}|${event.session_id}`)
  );

  const writtenEvents = [];
  for (const event of incoming) {
    if (event.type === 'stop' && event.metrics) {
      event.estimated_cost = estimateCost(event.metrics, event.model);
    }
    writtenEvents.push(event);
  }

  writeEvents(workspaceRoot, [...kept, ...writtenEvents]);
  process.stdout.write(`Ingested ${writtenEvents.length} event(s) into .tokenprof/sessions.jsonl\n`);
}

module.exports = { ingestCommand };
