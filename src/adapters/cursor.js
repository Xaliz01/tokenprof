'use strict';

const { Adapter } = require('./base');

/**
 * Cursor IDE hooks adapter (hooks.json version 1).
 *
 * Passive events:
 * - postToolUse
 * - afterShellExecution
 * - afterAgentResponse (same parent-turn tokens as stop)
 * - stop
 * - preCompact
 * - subagentStart / subagentStop
 *
 * Never returns a blocking decision — tokenprof only records telemetry.
 * subagentStart is answered with permission allow by the hook command.
 */
class CursorAdapter extends Adapter {
  constructor() {
    super('cursor');
    this.supportedEvents = [
      'postToolUse',
      'afterShellExecution',
      'afterAgentResponse',
      'stop',
      'preCompact',
      'subagentStart',
      'subagentStop',
    ];
  }

  normalize(eventName, payload, context) {
    if (!payload || typeof payload !== 'object') return null;

    const sessionId = pickSessionId(payload);
    const ts = pickTimestamp(payload, context.now);
    const model = pickModel(payload);

    const generationId = pickGenerationId(payload);
    const meta = { sessionId, generationId, ts, model, adapter: this.id };

    switch (eventName) {
      case 'postToolUse':
        return normalizeToolUse(payload, meta);
      case 'afterShellExecution':
        return normalizeShell(payload, meta);
      case 'afterAgentResponse':
        return normalizeStop(payload, meta, 'afterAgentResponse');
      case 'stop':
        return normalizeStop(payload, meta, 'stop');
      case 'preCompact':
        return normalizeCompact(payload, meta);
      case 'subagentStart':
        return normalizeSubagent(payload, meta, 'subagentStart');
      case 'subagentStop':
        return normalizeSubagent(payload, meta, 'subagentStop');
      default:
        return null;
    }
  }
}

function pickGenerationId(payload) {
  return (
    payload.generation_id ||
    payload.generationId ||
    null
  );
}

function withGeneration(event, meta) {
  if (meta.generationId) event.generation_id = String(meta.generationId);
  return event;
}

function pickSessionId(payload) {
  const conversation =
    payload.conversation_id ||
    payload.conversationId ||
    payload.session_id ||
    payload.sessionId ||
    null;
  const parent =
    payload.parent_conversation_id ||
    payload.parentConversationId ||
    payload.parent_agent_id ||
    payload.parentAgentId ||
    null;
  // Prefer the parent only when this hook is running inside a child conversation.
  if (parent && conversation && String(parent) !== String(conversation)) {
    return parent;
  }
  return (
    conversation ||
    parent ||
    payload.composerId ||
    payload.composer_id ||
    payload.generation_id ||
    payload.generationId ||
    'unknown'
  );
}

function pickSubagentId(payload) {
  return payload.subagent_id || payload.subagentId || null;
}

function withSubagent(event, payload) {
  const subagentId = pickSubagentId(payload);
  if (subagentId) event.subagent_id = String(subagentId);
  if (payload.subagent_type || payload.subagentType) {
    event.subagent_type = String(payload.subagent_type || payload.subagentType);
  }
  const parent =
    payload.parent_conversation_id ||
    payload.parentConversationId ||
    payload.parent_agent_id ||
    payload.parentAgentId ||
    null;
  if (parent) event.parent_conversation_id = String(parent);
  if (payload.parent_agent_id || payload.parentAgentId) {
    event.parent_agent_id = String(payload.parent_agent_id || payload.parentAgentId);
  }
  if (payload.parent_tool_call_id || payload.parentToolCallId) {
    event.parent_tool_call_id = String(payload.parent_tool_call_id || payload.parentToolCallId);
  }
  const child =
    payload.child_conversation_id ||
    payload.childConversationId ||
    null;
  if (child) event.child_conversation_id = String(child);
  const transcript =
    payload.agent_transcript_path ||
    payload.agentTranscriptPath ||
    payload.transcript_path ||
    payload.transcriptPath ||
    null;
  if (transcript) event.transcript_path = String(transcript);
  return event;
}

function pickTimestamp(payload, fallback) {
  return (
    payload.timestamp ||
    payload.ts ||
    payload.time ||
    payload.created_at ||
    fallback ||
    new Date().toISOString()
  );
}

function pickModel(payload) {
  return (
    payload.model_id ||
    payload.modelId ||
    payload.model ||
    payload.model_name ||
    payload.modelName ||
    payload.generation_model ||
    payload.composerMode ||
    null
  );
}

function withModelId(event, payload) {
  const modelId = payload && (payload.model_id || payload.modelId);
  if (modelId) event.model_id = String(modelId);
  return event;
}

function toolNameFrom(payload) {
  return (
    payload.tool_name ||
    payload.toolName ||
    payload.tool ||
    payload.name ||
    payload.tool?.name ||
    'Unknown'
  );
}

function toolInputFrom(payload) {
  return (
    payload.tool_input ||
    payload.toolInput ||
    payload.input ||
    payload.arguments ||
    payload.args ||
    payload.tool?.input ||
    {}
  );
}

function normalizeToolUse(payload, meta) {
  const tool = toolNameFrom(payload);
  const input = toolInputFrom(payload) || {};
  const lower = String(tool).toLowerCase();

  const event = {
    adapter: meta.adapter,
    event: 'postToolUse',
    type: 'tool',
    session_id: meta.sessionId,
    ts: meta.ts,
    model: meta.model,
    tool,
  };

  // File path (Read / Write / Edit / etc.)
  const filePath =
    input.path ||
    input.file_path ||
    input.filePath ||
    input.target_file ||
    input.targetFile ||
    input.file ||
    null;
  if (filePath) event.path = String(filePath);

  // Read slice
  if (input.offset != null) event.offset = Number(input.offset);
  if (input.limit != null) event.limit = Number(input.limit);
  if (input.start_line != null) event.offset = Number(input.start_line);
  if (input.end_line != null && event.offset != null) {
    event.limit = Number(input.end_line) - Number(event.offset) + 1;
  }

  // Grep / search
  if (
    lower.includes('grep') ||
    lower.includes('search') ||
    input.pattern != null ||
    input.query != null
  ) {
    event.pattern = input.pattern || input.query || input.regex || null;
    if (input.glob) event.glob = input.glob;
    if (input.path && !event.path) event.path = String(input.path);
  }

  // Shell-as-tool (some agents fire postToolUse for Shell)
  if (lower.includes('shell') || lower.includes('bash') || input.command) {
    if (input.command) event.command = String(input.command);
  }

  // Write/edit content size (chars) without storing content
  if (input.contents != null) event.content_chars = String(input.contents).length;
  if (input.content != null) event.content_chars = String(input.content).length;
  if (input.new_string != null) event.content_chars = String(input.new_string).length;
  if (input.newString != null) event.content_chars = String(input.newString).length;

  // Optional read/tool result size (chars) when the hook payload includes it.
  const resultChars = pickResultChars(payload);
  if (resultChars != null) event.content_chars = resultChars;

  const duration = payload.duration_ms ?? payload.durationMs ?? payload.duration ?? null;
  if (duration != null && Number.isFinite(Number(duration))) {
    event.duration_ms = Number(duration);
  }
  const toolUseId = payload.tool_use_id || payload.toolUseId || payload.tool_call_id || payload.toolCallId || null;
  if (toolUseId) event.tool_use_id = String(toolUseId);

  const childFromTask = childIdFromTaskPayload(payload, tool);
  if (childFromTask) event.child_conversation_id = childFromTask;

  return withModelId(withSubagent(withGeneration(event, meta), payload), payload);
}

function childIdFromTaskPayload(payload, tool) {
  if (String(tool || '').toLowerCase() !== 'task') return null;
  const raw = payload.tool_output || payload.toolOutput || payload.result;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const id =
    parsed.agentId ||
    parsed.agent_id ||
    parsed.conversation_id ||
    parsed.conversationId ||
    parsed.child_conversation_id ||
    parsed.childConversationId ||
    null;
  return id ? String(id) : null;
}

function decodedOutputChars(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') return parsed.length;
    if (!parsed || typeof parsed !== 'object') return null;
    const parts = [parsed.stdout, parsed.stderr, parsed.content, parsed.output, parsed.text]
      .filter((part) => typeof part === 'string');
    if (!parts.length) return null;
    return parts.reduce((sum, part) => sum + part.length, 0);
  } catch {
    return null;
  }
}

function pickResultChars(payload) {
  const direct = [
    payload.result_chars,
    payload.resultChars,
    payload.output_chars,
    payload.outputChars,
    payload.content_chars,
    payload.contentChars,
    payload.bytes,
    payload.byte_size,
    payload.file_size,
  ];
  for (const value of direct) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }

  const textCandidates = [
    payload.tool_output,
    payload.toolOutput,
    payload.result,
    payload.output,
    payload.content,
  ];
  // tool_output is often a JSON string; measure the decoded text the model saw
  // when that string parses, otherwise use the raw length.
  for (const value of textCandidates) {
    if (typeof value === 'string' && value.length > 0) {
      const decoded = decodedOutputChars(value);
      return decoded != null ? decoded : value.length;
    }
    if (value && typeof value === 'object') {
      if (typeof value.content === 'string') return value.content.length;
      if (typeof value.output === 'string') return value.output.length;
      if (typeof value.text === 'string') return value.text.length;
    }
  }
  return null;
}

function normalizeShell(payload, meta) {
  const input = toolInputFrom(payload) || {};
  const command =
    payload.command ||
    payload.cmd ||
    input.command ||
    input.cmd ||
    '';

  const stdout =
    payload.stdout ||
    payload.output ||
    payload.stdout_text ||
    payload.result?.stdout ||
    '';
  const stderr =
    payload.stderr ||
    payload.stderr_text ||
    payload.result?.stderr ||
    '';

  const stdoutChars =
    payload.stdout_chars ??
    payload.stdoutChars ??
    payload.stdout_size ??
    (typeof stdout === 'string' ? stdout.length : 0);

  const stderrChars =
    payload.stderr_chars ??
    payload.stderrChars ??
    payload.stderr_size ??
    (typeof stderr === 'string' ? stderr.length : 0);

  const exitCode =
    payload.exit_code ??
    payload.exitCode ??
    payload.status ??
    payload.result?.exit_code ??
    payload.result?.exitCode ??
    null;

  return withModelId(withSubagent(
    withGeneration(
      {
        adapter: meta.adapter,
        event: 'afterShellExecution',
        type: 'shell',
        session_id: meta.sessionId,
        ts: meta.ts,
        model: meta.model,
        tool: 'Shell',
        command: String(command),
        exit_code: exitCode == null ? null : Number(exitCode),
        stdout_chars: Number(stdoutChars) || 0,
        stderr_chars: Number(stderrChars) || 0,
        duration_ms:
          payload.duration_ms ?? payload.durationMs ?? payload.duration ?? null,
      },
      meta
    ),
    payload
  ), payload);
}

function normalizeCompact(payload, meta) {
  const contextTokens = pickNum(payload, ['context_tokens', 'contextTokens']);
  const windowSize = pickNum(payload, ['context_window_size', 'contextWindowSize']);
  return withModelId(withGeneration(
    {
      adapter: meta.adapter,
      event: 'preCompact',
      type: 'compact',
      session_id: meta.sessionId,
      ts: meta.ts,
      model: meta.model,
      trigger: payload.trigger || null,
      context_tokens: contextTokens || null,
      context_window_size: windowSize || null,
      is_first_compaction: payload.is_first_compaction ?? payload.isFirstCompaction ?? null,
    },
    meta
  ), payload);
}

function normalizeStop(payload, meta, eventName = 'stop') {
  const metrics = extractTokenMetrics(payload);
  const models = collectModels(payload, meta.model);

  return withModelId(withSubagent(
    withGeneration(
      {
        adapter: meta.adapter,
        event: eventName,
        type: 'stop',
        session_id: meta.sessionId,
        ts: meta.ts,
        model: models[0] || meta.model,
        models,
        metrics,
        status: payload.status || payload.reason || payload.stop_reason || null,
      },
      meta
    ),
    payload
  ), payload);
}

function normalizeSubagent(payload, meta, eventName) {
  const metrics = extractTokenMetrics(payload);
  // subagentStart/subagentStop run in the parent conversation, so payload.model
  // is the parent model. The child model is subagent_model when Cursor sends it.
  const subagentModel = payload.subagent_model || payload.subagentModel || null;
  const models = collectModels(payload, subagentModel || meta.model || payload.model);
  const event = {
    adapter: meta.adapter,
    event: eventName,
    type: eventName === 'subagentStop' ? 'subagent_stop' : 'subagent_start',
    session_id: meta.sessionId,
    ts: meta.ts,
    model: subagentModel || models[0] || meta.model || null,
    models,
    status: payload.status || null,
    duration_ms: payload.duration_ms ?? payload.durationMs ?? null,
    message_count: payload.message_count ?? payload.messageCount ?? null,
    tool_call_count: payload.tool_call_count ?? payload.toolCallCount ?? null,
    task: payload.task || payload.description || null,
  };
  if (payload.description) event.description = String(payload.description);
  if (metrics) event.metrics = metrics;
  return withModelId(withSubagent(withGeneration(event, meta), payload), payload);
}

const TOKEN_FIELD_GROUPS = {
  input_tokens: ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens'],
  output_tokens: ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens'],
  cache_read_input_tokens: [
    'cache_read_input_tokens',
    'cacheReadInputTokens',
    'cache_read_tokens',
    'cacheReadTokens',
  ],
  cache_creation_input_tokens: [
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
    'cache_write_tokens',
    'cacheWriteTokens',
  ],
};

function tokenSources(payload) {
  return [
    payload.token_usage,
    payload.tokenUsage,
    payload.usage,
    payload.metrics,
    payload.token_metrics,
    payload.tokens,
    payload.conversation_tokens,
    payload,
  ].filter(Boolean);
}

function hasTokenFields(payload) {
  if (!payload || typeof payload !== 'object') return false;
  for (const src of tokenSources(payload)) {
    if (!src || typeof src !== 'object') continue;
    for (const keys of Object.values(TOKEN_FIELD_GROUPS)) {
      for (const key of keys) {
        if (src[key] != null && Number.isFinite(Number(src[key]))) return true;
      }
    }
  }
  return false;
}

function extractTokenMetrics(payload) {
  // Cursor omits token fields on some stop/subagent payloads. Keep that
  // distinct from a measured zero so reports do not invent a $0 turn.
  if (!hasTokenFields(payload)) return null;

  const metrics = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  for (const src of tokenSources(payload)) {
    metrics.input_tokens = pickNum(src, TOKEN_FIELD_GROUPS.input_tokens) || metrics.input_tokens;
    metrics.output_tokens = pickNum(src, TOKEN_FIELD_GROUPS.output_tokens) || metrics.output_tokens;
    metrics.cache_read_input_tokens =
      pickNum(src, TOKEN_FIELD_GROUPS.cache_read_input_tokens) || metrics.cache_read_input_tokens;
    metrics.cache_creation_input_tokens =
      pickNum(src, TOKEN_FIELD_GROUPS.cache_creation_input_tokens) ||
      metrics.cache_creation_input_tokens;
  }

  return metrics;
}

function pickNum(obj, keys) {
  if (!obj || typeof obj !== 'object') return 0;
  for (const k of keys) {
    if (obj[k] != null && !Number.isNaN(Number(obj[k]))) {
      return Number(obj[k]);
    }
  }
  return 0;
}

function collectModels(payload, fallback) {
  const set = new Set();
  if (fallback) set.add(fallback);
  if (payload.model) set.add(payload.model);
  if (Array.isArray(payload.models)) {
    for (const m of payload.models) if (m) set.add(m);
  }
  return [...set];
}

module.exports = {
  CursorAdapter,
  // exported for tests
  pickSessionId,
  pickGenerationId,
  pickSubagentId,
  normalizeToolUse,
  normalizeShell,
  normalizeStop,
  normalizeCompact,
  normalizeSubagent,
  extractTokenMetrics,
  hasTokenFields,
};
