'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Adapter } = require('./base');

/**
 * Claude Code adapter.
 *
 * Live hooks use PascalCase event names. Transcript ingest reads
 * ~/.claude/projects/<slug>/<session>.jsonl, where assistant usage is
 * per API message and must be deduped by message.id.
 */
class ClaudeCodeAdapter extends Adapter {
  constructor() {
    super('claude-code');
    this.supportedEvents = ['PostToolUse', 'Stop', 'PreCompact'];
  }

  normalize(eventName, payload, context) {
    if (!payload || typeof payload !== 'object') return null;
    const sessionId = payload.session_id || payload.sessionId || 'unknown';
    const ts = payload.timestamp || context.now || new Date().toISOString();
    const model = payload.model || null;
    const generationId = payload.prompt_id || payload.generation_id || null;
    const meta = { sessionId, generationId, ts, model, adapter: this.id };

    if (eventName === 'PostToolUse') return normalizeClaudeTool(payload, meta);
    if (eventName === 'Stop') return normalizeClaudeStop(payload, meta);
    if (eventName === 'PreCompact') {
      return {
        adapter: meta.adapter,
        event: 'PreCompact',
        type: 'compact',
        session_id: meta.sessionId,
        generation_id: meta.generationId,
        ts: meta.ts,
        model: meta.model,
        trigger: payload.trigger || null,
      };
    }
    return null;
  }
}

function normalizeClaudeTool(payload, meta) {
  const tool = payload.tool_name || payload.tool || 'Unknown';
  const input = payload.tool_input || payload.input || {};
  const event = {
    adapter: meta.adapter,
    event: 'PostToolUse',
    type: 'tool',
    session_id: meta.sessionId,
    ts: meta.ts,
    model: meta.model,
    tool,
  };
  if (meta.generationId) event.generation_id = String(meta.generationId);

  const filePath = input.file_path || input.path || input.filePath || null;
  if (filePath) event.path = String(filePath);
  if (input.offset != null) event.offset = Number(input.offset);
  if (input.limit != null) event.limit = Number(input.limit);
  if (input.pattern || input.query) event.pattern = input.pattern || input.query;
  if (input.command) {
    event.command = String(input.command);
    event.type = 'shell';
    event.tool = 'Shell';
  }

  if (payload.tool_use_id) event.tool_use_id = String(payload.tool_use_id);

  const response = payload.tool_response;
  const chars = responseChars(response);
  if (chars != null) {
    if (event.type === 'shell') {
      event.stdout_chars = chars;
      event.stderr_chars = 0;
      event.exit_code = null;
    } else {
      event.content_chars = chars;
    }
  }
  return event;
}

function usageFrom(source) {
  if (!source || typeof source !== 'object') return null;
  const usage = source.usage || source.token_usage || source;
  if (!usage || typeof usage !== 'object') return null;
  const metrics = {
    input_tokens: Number(usage.input_tokens) || 0,
    output_tokens: Number(usage.output_tokens) || 0,
    cache_read_input_tokens: Number(usage.cache_read_input_tokens) || 0,
    cache_creation_input_tokens: Number(usage.cache_creation_input_tokens) || 0,
  };
  const present = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .some((key) => usage[key] != null && Number.isFinite(Number(usage[key])));
  return present ? metrics : null;
}

function resolveTranscriptPath(raw) {
  if (!raw || typeof raw !== 'string') return null;
  if (raw.startsWith('~/')) {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    return path.join(home, raw.slice(2));
  }
  return raw;
}

function stopEvent(meta, metrics, extra = {}) {
  return {
    adapter: meta.adapter,
    event: 'Stop',
    type: 'stop',
    session_id: meta.sessionId,
    generation_id: extra.generation_id || meta.generationId,
    prompt_id: extra.prompt_id || meta.generationId || null,
    ts: extra.ts || meta.ts,
    model: extra.model || meta.model,
    models: extra.model || meta.model ? [extra.model || meta.model] : [],
    metrics,
    status: extra.status || null,
  };
}

/**
 * Live Claude Stop hooks do not include token usage. The transcript does,
 * grouped here by prompt id so it matches the prompt_id on live tool hooks.
 */
function liveStopsFromTranscript(filePath, meta) {
  const resolved = resolveTranscriptPath(filePath);
  if (!resolved || !fs.existsSync(resolved)) return [];
  const events = eventsFromClaudeTranscript(resolved, meta.sessionId);
  const stops = events.filter((event) => event.type === 'stop' && event.metrics);
  const anyPromptId = stops.some((event) => event.prompt_id);
  const byPrompt = new Map();
  for (const event of stops) {
    // Live tool hooks key turns by prompt_id. A single transcript message with
    // no prompt id still belongs to the Stop hook's prompt_id.
    const key = event.prompt_id
      || (!anyPromptId && stops.length === 1 && meta.generationId)
      || event.generation_id;
    if (!key) continue;
    const current = byPrompt.get(key) || {
      metrics: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      model: event.model || meta.model,
      ts: event.ts || meta.ts,
    };
    current.metrics.input_tokens += Number(event.metrics.input_tokens) || 0;
    current.metrics.output_tokens += Number(event.metrics.output_tokens) || 0;
    current.metrics.cache_read_input_tokens += Number(event.metrics.cache_read_input_tokens) || 0;
    current.metrics.cache_creation_input_tokens += Number(event.metrics.cache_creation_input_tokens) || 0;
    if (event.model) current.model = event.model;
    if (event.ts) current.ts = event.ts;
    byPrompt.set(key, current);
  }
  return [...byPrompt.entries()].map(([promptId, row]) =>
    stopEvent(meta, row.metrics, {
      generation_id: promptId,
      prompt_id: promptId,
      model: row.model,
      ts: row.ts,
      status: 'completed',
    })
  );
}

function normalizeClaudeStop(payload, meta) {
  const direct = usageFrom(payload);
  if (direct) {
    return stopEvent(meta, direct, {
      status: payload.stop_hook_active ? 'continued' : 'completed',
    });
  }

  const fromTranscript = liveStopsFromTranscript(payload.transcript_path || payload.transcriptPath, meta);
  if (fromTranscript.length) return fromTranscript;

  // Keep the stop marker, but do not invent a measured zero-token turn.
  return {
    adapter: meta.adapter,
    event: 'Stop',
    type: 'stop',
    session_id: meta.sessionId,
    generation_id: meta.generationId,
    ts: meta.ts,
    model: meta.model,
    models: meta.model ? [meta.model] : [],
    status: payload.stop_hook_active ? 'continued' : 'completed',
  };
}

function attachToolSize(event, chars) {
  if (event.type === 'shell') {
    event.stdout_chars = chars;
    event.stderr_chars = 0;
  } else {
    event.content_chars = chars;
  }
}

function responseChars(response) {
  if (response == null) return null;
  if (typeof response === 'string') return response.length;
  if (typeof response === 'object') {
    if (typeof response.content === 'string') return response.content.length;
    if (typeof response.stdout === 'string') {
      return response.stdout.length + (typeof response.stderr === 'string' ? response.stderr.length : 0);
    }
    try {
      return JSON.stringify(response).length;
    } catch {
      return null;
    }
  }
  return null;
}

function claudeProjectsDir() {
  if (process.env.TOKENPROF_CLAUDE_DIR) return process.env.TOKENPROF_CLAUDE_DIR;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const config = process.env.CLAUDE_CONFIG_DIR;
  if (config) return path.join(config.split(',')[0], 'projects');
  return path.join(home, '.claude', 'projects');
}

function projectSlug(workspaceRoot) {
  return path.resolve(workspaceRoot).replace(/[\\/]/g, '-');
}

/**
 * Convert Claude Code transcripts for this workspace into normalized events.
 */
function ingestClaudeTranscripts(workspaceRoot) {
  const dir = path.join(claudeProjectsDir(), projectSlug(workspaceRoot));
  if (!fs.existsSync(dir)) return [];
  const events = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const sessionId = name.replace(/\.jsonl$/, '');
    events.push(...eventsFromClaudeTranscript(path.join(dir, name), sessionId));
  }
  return events;
}

function eventsFromClaudeTranscript(filePath, sessionId) {
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const events = [];
  const seenUsage = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const ts = row.timestamp || null;
    const message = row.message || {};
    // Usage is recorded per assistant message. Tool calls from that message
    // must share message.id so inspect can attach the turn metrics.
    const generationId = message.id || row.promptId || row.uuid || null;

    if (row.type === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || block.type !== 'tool_use') continue;
        const input = block.input || {};
        const tool = block.name || 'Unknown';
        const event = {
          adapter: 'claude-code',
          event: 'PostToolUse',
          type: /bash|shell/i.test(tool) ? 'shell' : 'tool',
          session_id: sessionId,
          generation_id: generationId,
          prompt_id: row.promptId || null,
          ts,
          model: message.model || null,
          tool: /bash|shell/i.test(tool) ? 'Shell' : tool,
        };
        if (input.file_path || input.path) event.path = String(input.file_path || input.path);
        if (input.offset != null) event.offset = Number(input.offset);
        if (input.limit != null) event.limit = Number(input.limit);
        if (input.pattern) event.pattern = String(input.pattern);
        if (input.command) event.command = String(input.command);
        if (block.id) event.tool_use_id = String(block.id);
        events.push(event);
      }

      const usage = message.usage;
      const messageId = message.id || row.uuid;
      if (usage && messageId && !seenUsage.has(messageId)) {
        seenUsage.add(messageId);
        events.push({
          adapter: 'claude-code',
          event: 'Stop',
          type: 'stop',
          session_id: sessionId,
          generation_id: messageId,
          prompt_id: row.promptId || null,
          ts,
          model: message.model || null,
          models: message.model ? [message.model] : [],
          metrics: {
            input_tokens: Number(usage.input_tokens) || 0,
            output_tokens: Number(usage.output_tokens) || 0,
            cache_read_input_tokens: Number(usage.cache_read_input_tokens) || 0,
            cache_creation_input_tokens: Number(usage.cache_creation_input_tokens) || 0,
          },
        });
      }
    }

    if (row.type === 'user' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || block.type !== 'tool_result') continue;
        const chars = responseChars(block.content);
        if (chars == null) continue;
        const targetId = block.tool_use_id || block.toolUseId || null;
        let attached = false;
        if (targetId) {
          for (let i = events.length - 1; i >= 0; i -= 1) {
            const prev = events[i];
            if (prev.tool_use_id !== String(targetId)) continue;
            attachToolSize(prev, chars);
            attached = true;
            break;
          }
        }
        if (attached) continue;
        // Older transcripts omit tool_use_id. Fall back to the latest unsized tool.
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const prev = events[i];
          if (prev.session_id !== sessionId) continue;
          if (prev.type !== 'tool' && prev.type !== 'shell') continue;
          if (prev.content_chars != null || prev.stdout_chars != null) continue;
          attachToolSize(prev, chars);
          break;
        }
      }
    }
  }

  return events;
}

module.exports = {
  ClaudeCodeAdapter,
  ingestClaudeTranscripts,
  eventsFromClaudeTranscript,
  claudeProjectsDir,
  projectSlug,
};
