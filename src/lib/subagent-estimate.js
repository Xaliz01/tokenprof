'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { charsToTokens, groupToolCallsIntoTurns } = require('./waste-impact');
const { estimateCost, formatCost, roundMoney } = require('./pricing');
const { collapsePairedShellEvents } = require('./shell-events');

const ESTIMATE_NOTE =
  'Estimate only: Cursor does not report subagent token counts. Tokens are inferred from the child transcript and recorded tool output (about 4 characters per token), with each turn replaying the growing context. The first turn is priced as uncached input; later turns price the previous prompt as cache read and only the new tokens as uncached. System prompt and tool schemas are unknown. This is not billed cost. Compare A and B with this same estimator.';

function cursorProjectRoots() {
  if (process.env.TOKENPROF_CURSOR_PROJECTS != null) {
    return String(process.env.TOKENPROF_CURSOR_PROJECTS)
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  const root = path.join(os.homedir(), '.cursor', 'projects');
  if (!fs.existsSync(root)) return [];
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

function existingFile(filePath) {
  if (!filePath) return null;
  try {
    return fs.statSync(filePath).isFile() ? filePath : null;
  } catch {
    return null;
  }
}

function existingDir(dirPath) {
  if (!dirPath) return null;
  try {
    return fs.statSync(dirPath).isDirectory() ? dirPath : null;
  } catch {
    return null;
  }
}

function subagentDirsFromTranscriptPath(transcriptPath) {
  if (!transcriptPath) return [];
  const normalized = String(transcriptPath).replace(/\\/g, '/');
  const dirs = [];
  const child = normalized.match(/^(.*\/agent-transcripts\/[^/]+)\/subagents\//);
  if (child) dirs.push(child[1] + '/subagents');
  const parent = normalized.match(/^(.*\/agent-transcripts\/[^/]+)\/[^/]+$/);
  if (parent) dirs.push(parent[1] + '/subagents');
  return dirs;
}

function listJsonl(dirPath) {
  const dir = existingDir(dirPath);
  if (!dir) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function childFileId(filePath) {
  return path.basename(String(filePath)).replace(/\.jsonl$/i, '');
}

function collectTranscriptDirs(session) {
  const dirs = new Set();
  for (const event of session.events || []) {
    for (const dir of subagentDirsFromTranscriptPath(event.transcript_path)) {
      dirs.add(dir);
    }
  }
  const sessionId = session.session_id;
  if (sessionId) {
    for (const project of cursorProjectRoots()) {
      dirs.add(path.join(project, 'agent-transcripts', sessionId, 'subagents'));
    }
  }
  return [...dirs];
}

function messageParts(message) {
  if (!message) return [];
  if (typeof message === 'string') return [{ type: 'text', text: message }];
  const content = message.content != null ? message.content : message;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  return [content];
}

function partChars(part) {
  if (part == null) return 0;
  if (typeof part === 'string') return part.length;
  if (part.type === 'text') return String(part.text || '').length;
  if (part.type === 'tool_use') {
    return JSON.stringify({ name: part.name || '', input: part.input || {} }).length;
  }
  if (part.type === 'tool_result') {
    if (typeof part.content === 'string') return part.content.length;
    return JSON.stringify(part.content || '').length;
  }
  try {
    return JSON.stringify(part).length;
  } catch {
    return 0;
  }
}

function countToolUses(message) {
  return messageParts(message).filter((part) => part && part.type === 'tool_use').length;
}

function messageChars(message) {
  return messageParts(message).reduce((sum, part) => sum + partChars(part), 0);
}

function readTranscriptMessages(filePath) {
  const file = existingFile(filePath);
  if (!file) return [];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // skip corrupt transcript lines
    }
  }
  return rows;
}

function toolName(event) {
  return String((event && (event.tool || event.tool_name)) || '').toLowerCase();
}

function isWriteLikeTool(event) {
  const tool = toolName(event);
  return (
    tool === 'write' ||
    tool === 'edit' ||
    tool === 'delete' ||
    tool.includes('strreplace') ||
    tool.includes('str_replace') ||
    tool.includes('applypatch') ||
    tool.includes('apply_patch') ||
    tool.includes('editnotebook')
  );
}

function isShellLikeTool(event) {
  if (!event) return false;
  if (event.type === 'shell' || event.event === 'afterShellExecution') return true;
  const tool = toolName(event);
  return tool.includes('shell') || tool.includes('bash') || tool === 'terminal' || tool === 'run_terminal_cmd';
}

function toolPayloadChars(event) {
  if (!event) return 0;
  const stdout = Number(event.stdout_chars) || Number(event.stdout_size) || 0;
  const stderr = Number(event.stderr_chars) || Number(event.stderr_size) || 0;
  // Collapsed shell events can keep both content_chars and stdout_chars for the
  // same output. Prefer the shell sizes when they are present.
  if (isShellLikeTool(event)) {
    if (stdout || stderr) return stdout + stderr;
    return Number(event.content_chars) || 0;
  }
  // Write/Edit content_chars is the assistant input already counted in the
  // transcript tool_use. Adding it again would replay the written file twice.
  if (isWriteLikeTool(event)) return stdout + stderr;
  return (Number(event.content_chars) || 0) + stdout + stderr;
}

function isChildToolEvent(event) {
  if (!event) return false;
  if (!(event.source_conversation_id || event.subagent_id)) return false;
  return event.type === 'tool' || event.type === 'shell' || event.event === 'postToolUse' || event.event === 'afterShellExecution';
}

function childToolEvents(session, child) {
  const ids = new Set(
    [child && child.id, child && child.conversation_id].filter(Boolean).map(String)
  );
  const events = [];
  for (const event of collapsePairedShellEvents(session.events || [])) {
    if (!isChildToolEvent(event)) continue;
    const keys = [event.subagent_id, event.source_conversation_id].filter(Boolean).map(String);
    if (keys.some((key) => ids.has(key))) events.push(event);
  }
  return events;
}

function takeToolChars(toolEvents, cursor, count) {
  let chars = 0;
  let next = cursor;
  const n = Math.max(0, Number(count) || 0);
  for (let i = 0; i < n && next < toolEvents.length; i += 1) {
    chars += toolPayloadChars(toolEvents[next]);
    next += 1;
  }
  return { chars, cursor: next };
}

function addTurnInput(state, contextChars) {
  const turnInput = charsToTokens(contextChars);
  const cacheRead = Math.min(turnInput, state.prevTurnInput);
  state.inputTokens += turnInput;
  state.cacheReadTokens += cacheRead;
  state.prevTurnInput = turnInput;
  state.turns += 1;
}

function emptyTokenEstimate(method) {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    turns: 0,
    method,
  };
}

function finishTokenEstimate(state, method) {
  return {
    input_tokens: state.inputTokens,
    output_tokens: state.outputTokens,
    cache_read_input_tokens: state.cacheReadTokens,
    turns: state.turns,
    method,
  };
}

/**
 * Replay a child transcript: each assistant message is one turn whose input is
 * the context so far. Recorded tool payload sizes fill the tool results that
 * Cursor transcripts omit. After the first turn, the previous prompt is treated
 * as cache read so replayed context is not billed at the uncached input rate.
 */
function estimateFromTranscript(messages, toolEvents) {
  const state = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    prevTurnInput: 0,
    turns: 0,
  };
  let contextChars = 0;
  let toolCursor = 0;
  let pendingToolChars = 0;

  for (const row of messages) {
    const role = row.role || (row.message && row.message.role);
    const message = row.message || row;
    if (role === 'user') {
      contextChars += messageChars(message);
      continue;
    }
    if (role !== 'assistant') continue;
    pendingToolChars = 0;
    addTurnInput(state, contextChars);
    const assistantChars = messageChars(message);
    state.outputTokens += charsToTokens(assistantChars);
    contextChars += assistantChars;
    const taken = takeToolChars(toolEvents, toolCursor, countToolUses(message));
    contextChars += taken.chars;
    pendingToolChars = taken.chars;
    toolCursor = taken.cursor;
  }

  while (toolCursor < toolEvents.length) {
    const extra = toolPayloadChars(toolEvents[toolCursor]);
    contextChars += extra;
    pendingToolChars += extra;
    toolCursor += 1;
  }

  // Tool results are sent back on the next model call. If the transcript ends
  // before that assistant message, still count the replay so a large MCP
  // result does not disappear from the estimate.
  if (pendingToolChars > 0) addTurnInput(state, contextChars);

  return finishTokenEstimate(state, toolEvents.length ? 'transcript-and-tools' : 'transcript');
}

function estimateFromToolEvents(toolEvents) {
  if (!toolEvents.length) {
    return emptyTokenEstimate('none');
  }
  const grouped = groupToolCallsIntoTurns(toolEvents);
  const turns = Math.max(1, grouped.totalTurns || 1);
  const payloadByTurn = Array.from({ length: turns }, () => 0);
  toolEvents.forEach((event, index) => {
    const turn = grouped.turnIndexByCall[index] || 0;
    payloadByTurn[turn] += toolPayloadChars(event);
  });

  const state = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    prevTurnInput: 0,
    turns: 0,
  };
  let contextChars = 0;
  for (let turn = 0; turn < turns; turn += 1) {
    addTurnInput(state, contextChars);
    contextChars += payloadByTurn[turn];
  }
  // Tool results land in context for a following model turn, even when the
  // transcript that would show that turn is missing.
  if (contextChars > 0) {
    addTurnInput(state, contextChars);
  }

  return finishTokenEstimate(state, 'tool-events');
}

function measuredChildCost(session, child) {
  for (const event of session.events || []) {
    if (!(event.type === 'subagent_stop' || event.event === 'subagentStop')) continue;
    const ids = [event.subagent_id, event.child_conversation_id, event.source_conversation_id]
      .filter(Boolean)
      .map(String);
    if (!ids.includes(String(child.id)) && !(child.conversation_id && ids.includes(String(child.conversation_id)))) {
      continue;
    }
    const metrics = event.metrics || event.token_metrics;
    if (!metrics) continue;
    const cost = event.estimated_cost != null ? Number(event.estimated_cost) : estimateCost(metrics, event.model);
    return {
      measured: true,
      estimated_cost: cost,
      input_tokens: Number(metrics.input_tokens) || 0,
      output_tokens: Number(metrics.output_tokens) || 0,
    };
  }
  return null;
}

function matchTranscripts(session, children) {
  const files = [];
  const seen = new Set();
  for (const dir of collectTranscriptDirs(session)) {
    for (const file of listJsonl(dir)) {
      if (seen.has(file)) continue;
      seen.add(file);
      files.push(file);
    }
  }
  for (const event of session.events || []) {
    const file = existingFile(event.transcript_path);
    if (!file || seen.has(file)) continue;
    if (!/[/\\]subagents[/\\]/.test(file)) continue;
    seen.add(file);
    files.push(file);
  }

  const assigned = new Map();
  const used = new Set();
  for (const child of children) {
    const keys = [child.conversation_id, child.id].filter(Boolean).map(String);
    const match = files.find((file) => !used.has(file) && keys.includes(childFileId(file)));
    if (!match) continue;
    assigned.set(String(child.id), match);
    used.add(match);
  }

  const unmatchedChildren = children.filter((child) => !assigned.has(String(child.id)));
  const unmatchedFiles = files.filter((file) => !used.has(file));
  if (unmatchedChildren.length === 1 && unmatchedFiles.length === 1) {
    assigned.set(String(unmatchedChildren[0].id), unmatchedFiles[0]);
  }
  return assigned;
}

function priceEstimate(tokens, model) {
  const metrics = {
    input_tokens: tokens.input_tokens || 0,
    output_tokens: tokens.output_tokens || 0,
    cache_read_input_tokens: tokens.cache_read_input_tokens || 0,
    cache_creation_input_tokens: 0,
  };
  return estimateCost(metrics, model);
}

function estimateChild(session, child, transcriptPath, model) {
  const measured = measuredChildCost(session, child);
  if (measured) {
    return {
      estimated: false,
      measured: true,
      available: true,
      method: 'cursor-metrics',
      input_tokens: measured.input_tokens,
      output_tokens: measured.output_tokens,
      cache_read_input_tokens: 0,
      estimated_cost: measured.estimated_cost,
      estimated_cost_fmt: formatCost(measured.estimated_cost),
      transcript_found: Boolean(transcriptPath),
    };
  }

  const toolEvents = childToolEvents(session, child);
  const messages = transcriptPath ? readTranscriptMessages(transcriptPath) : [];
  const tokens = messages.length
    ? estimateFromTranscript(messages, toolEvents)
    : estimateFromToolEvents(toolEvents);
  const available = tokens.input_tokens > 0 || tokens.output_tokens > 0;
  const cost = available ? priceEstimate(tokens, model) : 0;
  return {
    estimated: true,
    measured: false,
    available,
    method: available ? tokens.method : 'none',
    input_tokens: tokens.input_tokens,
    output_tokens: tokens.output_tokens,
    cache_read_input_tokens: tokens.cache_read_input_tokens || 0,
    turns: tokens.turns,
    estimated_cost: cost,
    estimated_cost_fmt: available ? `est. ${formatCost(cost)}` : 'unavailable',
    transcript_found: Boolean(transcriptPath),
  };
}

function emptyEstimate() {
  return {
    estimated: true,
    available: false,
    method: 'none',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    estimated_cost: 0,
    estimated_cost_fmt: '—',
    children_estimated: 0,
    children_measured: 0,
    children_unavailable: 0,
    note: ESTIMATE_NOTE,
  };
}

/**
 * Attach a labeled subagent cost estimate. Measured parent totals stay
 * unchanged; children with Cursor token counts stay measured.
 */
function attachSubagentCostEstimate(session, subagents, options = {}) {
  if (!subagents) return emptyEstimate();
  const children = subagents.children || [];
  if (!children.length && !(subagents.started > 0) && !(subagents.subagent_tool_calls > 0)) {
    subagents.cost_estimate = emptyEstimate();
    return subagents.cost_estimate;
  }

  const model = options.model || (session.models && session.models[0]) || null;
  const transcripts = matchTranscripts(session, children);
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cost = 0;
  let estimatedCount = 0;
  let measuredCount = 0;
  let unavailable = 0;
  const methods = new Set();

  for (const child of children) {
    const estimate = estimateChild(
      session,
      child,
      transcripts.get(String(child.id)) || null,
      child.model || model
    );
    child.cost_estimate = estimate;
    if (estimate.measured) {
      measuredCount += 1;
      continue;
    }
    if (!estimate.available) {
      unavailable += 1;
      continue;
    }
    estimatedCount += 1;
    methods.add(estimate.method);
    input += estimate.input_tokens;
    output += estimate.output_tokens;
    cacheRead += estimate.cache_read_input_tokens || 0;
    cost += estimate.estimated_cost;
  }

  const available = estimatedCount > 0;
  subagents.cost_estimate = {
    estimated: true,
    available,
    method: methods.size === 1 ? [...methods][0] : methods.size ? 'mixed' : 'none',
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    estimated_cost: roundMoney(cost),
    estimated_cost_fmt: available ? `est. ${formatCost(cost)}` : unavailable ? 'unavailable' : '—',
    children_estimated: estimatedCount,
    children_measured: measuredCount,
    children_unavailable: unavailable,
    note: ESTIMATE_NOTE,
  };
  return subagents.cost_estimate;
}

function combinedCost(analysis) {
  const parent = analysis && analysis.measured ? Number(analysis.estimated_cost) || 0 : null;
  const estimate = analysis && analysis.subagents && analysis.subagents.cost_estimate;
  if (parent == null) return null;
  let extra = 0;
  if (estimate && estimate.available) extra += Number(estimate.estimated_cost) || 0;
  for (const child of (analysis.subagents && analysis.subagents.children) || []) {
    const childEstimate = child && child.cost_estimate;
    if (childEstimate && childEstimate.measured) extra += Number(childEstimate.estimated_cost) || 0;
  }
  if (!extra) return parent;
  return roundMoney(parent + extra);
}

module.exports = {
  ESTIMATE_NOTE,
  attachSubagentCostEstimate,
  combinedCost,
  estimateFromTranscript,
  estimateFromToolEvents,
  readTranscriptMessages,
  charsToTokens,
};
