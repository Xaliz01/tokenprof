'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Adapter } = require('./base');

/**
 * Codex adapter. Live Codex hooks are not installed by default; ingest reads
 * local rollout JSONL under ~/.codex/sessions.
 */
class CodexAdapter extends Adapter {
  constructor() {
    super('codex');
    this.supportedEvents = [];
  }

  normalize() {
    return null;
  }
}

function codexSessionsDir() {
  if (process.env.TOKENPROF_CODEX_DIR) return process.env.TOKENPROF_CODEX_DIR;
  const home = process.env.CODEX_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex');
  return path.join(home, 'sessions');
}

function ingestCodexSessions(workspaceRoot) {
  const root = codexSessionsDir();
  if (!fs.existsSync(root)) return [];
  const files = [];
  walkJsonl(root, files);
  const events = [];
  const wanted = path.resolve(workspaceRoot);
  for (const file of files) {
    const parsed = eventsFromCodexRollout(file);
    // A rollout without cwd cannot be attributed to this workspace.
    if (!parsed.cwd || path.resolve(parsed.cwd) !== wanted) continue;
    events.push(...parsed.events);
  }
  return events;
}

function walkJsonl(dir, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
}

function eventsFromCodexRollout(filePath) {
  const sessionId = path.basename(filePath).replace(/\.jsonl$/, '');
  const events = [];
  let cwd = null;
  let model = null;
  let generation = 0;
  let lastUsage = null;

  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const payload = row.payload || row;
    const ts = row.timestamp || payload.timestamp || null;
    if (payload.cwd) cwd = payload.cwd;
    if (row.cwd) cwd = row.cwd;
    if (payload.model) model = payload.model;

    const type = payload.type || row.type;
    if (type === 'function_call' || type === 'custom_tool_call' || payload.name) {
      const name = payload.name || payload.tool || '';
      if (!name && type !== 'function_call') continue;
      if (type === 'function_call' || type === 'custom_tool_call') {
        generation += 1;
        const args = parseArgs(payload.arguments || payload.input);
        const event = {
          adapter: 'codex',
          event: 'tool',
          type: /shell|exec|bash/i.test(name) ? 'shell' : 'tool',
          session_id: payload.session_id || sessionId,
          generation_id: `${sessionId}:${generation}`,
          ts,
          model,
          tool: /shell|exec|bash/i.test(name) ? 'Shell' : name || 'Unknown',
        };
        if (args.command) event.command = String(args.command);
        if (args.path || args.file_path) event.path = String(args.path || args.file_path);
        if (args.pattern) event.pattern = String(args.pattern);
        events.push(event);
      }
    }

    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const chars = outputChars(payload.output || payload.content);
      const prev = [...events].reverse().find((event) => event.type === 'tool' || event.type === 'shell');
      if (prev && chars != null) {
        if (prev.type === 'shell') {
          prev.stdout_chars = chars;
          prev.stderr_chars = 0;
        } else {
          prev.content_chars = chars;
        }
      }
    }

    const usage = payload.info?.total_token_usage || payload.token_usage || payload.usage || null;
    if (usage && (type === 'token_count' || payload.token_usage || row.type === 'token_count')) {
      // Rollouts repeat cumulative totals. Keep the latest snapshot only.
      lastUsage = { usage, ts, session: payload.session_id || sessionId };
    }
  }

  if (lastUsage) {
    const usage = lastUsage.usage;
    const input = Number(usage.input_tokens || usage.prompt_tokens) || 0;
    const cached = Number(usage.cached_input_tokens || usage.cache_read_input_tokens) || 0;
    const lastCall = [...events].reverse().find((event) => event.type === 'tool' || event.type === 'shell');
    events.push({
      adapter: 'codex',
      event: 'stop',
      type: 'stop',
      session_id: lastUsage.session,
      // Codex rollouts only expose a cumulative snapshot. Attach it to the last
      // tool turn so inspect can show a measured row instead of "unmeasured".
      generation_id: lastCall?.generation_id || `${sessionId}:final`,
      ts: lastUsage.ts,
      model,
      models: model ? [model] : [],
      metrics: {
        // Codex cached tokens sit inside input.
        input_tokens: input,
        output_tokens: Number(usage.output_tokens || usage.completion_tokens) || 0,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: Number(usage.cache_write_input_tokens) || 0,
      },
    });
  }

  return { cwd, events };
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return { command: String(raw) };
  }
}

function outputChars(output) {
  if (output == null) return null;
  if (typeof output === 'string') return output.length;
  try {
    return JSON.stringify(output).length;
  } catch {
    return null;
  }
}

module.exports = {
  CodexAdapter,
  ingestCodexSessions,
  eventsFromCodexRollout,
  codexSessionsDir,
};
