'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Parallel tools from one assistant message usually start within this window
 * of the batch's first start, even when they finish much later.
 */
const START_WINDOW_MS = 2000;

/**
 * After a batch's tools have finished, the model needs their results before
 * the next assistant message. A tool that starts this long after the previous
 * batch ended opens a new turn.
 */
const BATCH_DONE_GAP_MS = 250;

/**
 * When timestamps are missing, assume this many tool calls per LLM turn.
 */
const FALLBACK_BATCH_FACTOR = 5;

const TURN_SOURCE_LABELS = {
  transcript: 'measured (transcript)',
  generation_id: 'grouped by turn',
  timestamp: 'estimated from timing',
  batch: 'estimated from batches',
};

function parseTimestampMs(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const parsed = Date.parse(String(ts));
  return Number.isNaN(parsed) ? null : parsed;
}

function durationMsOf(call) {
  if (call == null || typeof call !== 'object') return null;
  const raw = call.duration_ms ?? call.durationMs ?? call.duration ?? null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function endMsOf(call) {
  if (call == null) return null;
  if (typeof call !== 'object') return parseTimestampMs(call);
  return parseTimestampMs(call.ts || call.timestamp || call.end || null);
}

/**
 * Hook timestamps are completion times. When duration is recorded, start is
 * end minus duration. Otherwise the completion time is used as a stand-in.
 */
function toolInterval(call) {
  const end = endMsOf(call);
  const duration = durationMsOf(call);
  if (end == null) {
    return { start: null, end: null, duration, known: false, hasDuration: duration != null };
  }
  const start = duration != null ? end - duration : end;
  return { start, end, duration, known: true, hasDuration: duration != null };
}

function asCall(item) {
  if (item && typeof item === 'object') return item;
  return { ts: item };
}

/**
 * Cluster tool calls into estimated LLM turns.
 *
 * 1. Compute each tool's start (end − duration when duration is known).
 * 2. Walk calls in start-time order.
 * 3. A tool stays in the current batch when its start is within
 *    START_WINDOW_MS of the batch's first start.
 * 4. When duration is known for the batch, a tool that starts after the
 *    batch's latest end plus BATCH_DONE_GAP_MS opens a new turn, even if
 *    that start still falls inside the start window. That is the model
 *    waiting for results before the next assistant message.
 * 5. Without duration, only the start window applies: completion times
 *    stand in for starts, so a slow parallel tool can still look late.
 *
 * Turn indexes follow the original call order.
 */
function groupToolCallsByStart(calls, options = {}) {
  const startWindowMs = options.startWindowMs ?? START_WINDOW_MS;
  const batchDoneGapMs = options.batchDoneGapMs ?? BATCH_DONE_GAP_MS;
  const batchFactor = options.batchFactor ?? FALLBACK_BATCH_FACTOR;
  const list = Array.isArray(calls) ? calls.map(asCall) : [];
  const n = list.length;
  if (n === 0) {
    return {
      turnIndexByCall: [],
      totalTurns: 0,
      usedTimestamps: false,
      durationCoverage: 0,
    };
  }

  const intervals = list.map((call, index) => ({ index, ...toolInterval(call) }));
  const anyKnown = intervals.some((item) => item.known);
  if (!anyKnown) {
    const turnIndexByCall = list.map((_, i) => Math.floor(i / batchFactor));
    return {
      turnIndexByCall,
      totalTurns: Math.ceil(n / batchFactor),
      usedTimestamps: false,
      durationCoverage: 0,
      batchFactor,
    };
  }

  const ordered = intervals.slice().sort((a, b) => {
    const as = a.start == null ? Number.POSITIVE_INFINITY : a.start;
    const bs = b.start == null ? Number.POSITIVE_INFINITY : b.start;
    if (as !== bs) return as - bs;
    return a.index - b.index;
  });

  const clusterByIndex = new Array(n);
  let cluster = 0;
  let batchFirstStart = null;
  let batchMaxEnd = null;
  let batchHasDuration = false;

  for (const item of ordered) {
    if (item.start == null) {
      clusterByIndex[item.index] = cluster;
      continue;
    }
    if (batchFirstStart == null) {
      batchFirstStart = item.start;
      batchMaxEnd = item.end;
      batchHasDuration = item.hasDuration;
      clusterByIndex[item.index] = cluster;
      continue;
    }

    const withinStartWindow = item.start <= batchFirstStart + startWindowMs;
    const startedAfterBatchDone =
      batchHasDuration &&
      batchMaxEnd != null &&
      item.start >= batchMaxEnd + batchDoneGapMs;
    if (withinStartWindow && !startedAfterBatchDone) {
      clusterByIndex[item.index] = cluster;
      if (item.end != null && (batchMaxEnd == null || item.end > batchMaxEnd)) {
        batchMaxEnd = item.end;
      }
      if (item.hasDuration) batchHasDuration = true;
      continue;
    }

    cluster += 1;
    batchFirstStart = item.start;
    batchMaxEnd = item.end;
    batchHasDuration = item.hasDuration;
    clusterByIndex[item.index] = cluster;
  }

  // Compact cluster ids in original call order so turn 0 is the first recorded call.
  const remap = new Map();
  const turnIndexByCall = clusterByIndex.map((id) => {
    if (!remap.has(id)) remap.set(id, remap.size);
    return remap.get(id);
  });
  const withDuration = intervals.filter((item) => item.hasDuration).length;

  return {
    turnIndexByCall,
    totalTurns: remap.size,
    usedTimestamps: true,
    durationCoverage: n ? withDuration / n : 0,
  };
}

function groupToolCallsIntoTurns(timestampsOrCalls, options = {}) {
  return groupToolCallsByStart(timestampsOrCalls, options);
}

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

function isSubagentTranscriptPath(filePath) {
  return /[/\\]subagents[/\\]/.test(String(filePath || ''));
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

function messageRole(row) {
  if (!row || typeof row !== 'object') return null;
  return row.role || (row.message && row.message.role) || row.type || null;
}

function messageParts(row) {
  if (!row) return [];
  const message = row.message || row;
  if (typeof message === 'string') return [{ type: 'text', text: message }];
  const content = message.content != null ? message.content : message;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  return content && typeof content === 'object' ? [content] : [];
}

function countToolUses(row) {
  return messageParts(row).filter((part) => part && (part.type === 'tool_use' || part.type === 'tool_call')).length;
}

function hasAssistantText(row) {
  return messageParts(row).some((part) => {
    if (part == null) return false;
    if (typeof part === 'string') return part.trim().length > 0;
    if (part.type === 'text') return String(part.text || '').trim().length > 0;
    return false;
  });
}

/**
 * Count assistant messages that issue at least one tool call.
 * Text-only assistant messages are counted separately.
 */
function countTranscriptTurns(messages) {
  const toolCounts = [];
  let textOnly = 0;
  for (const row of messages || []) {
    const role = String(messageRole(row) || '').toLowerCase();
    if (role !== 'assistant') continue;
    const tools = countToolUses(row);
    if (tools >= 1) toolCounts.push(tools);
    else if (hasAssistantText(row)) textOnly += 1;
  }
  return {
    toolTurns: toolCounts.length,
    toolCounts,
    textOnlyTurns: textOnly,
    transcriptToolCalls: toolCounts.reduce((sum, n) => sum + n, 0),
  };
}

function parentTranscriptCandidates(session) {
  const candidates = [];
  const seen = new Set();
  const add = (filePath) => {
    if (!filePath || seen.has(filePath) || isSubagentTranscriptPath(filePath)) return;
    seen.add(filePath);
    candidates.push(filePath);
  };

  for (const event of session.events || []) {
    add(event.transcript_path);
  }

  const sessionId = session.session_id;
  if (sessionId) {
    for (const project of cursorProjectRoots()) {
      add(path.join(project, 'agent-transcripts', sessionId, `${sessionId}.jsonl`));
      add(path.join(project, 'agent-transcripts', `${sessionId}.jsonl`));
    }
  }
  return candidates;
}

function findParentTranscript(session) {
  for (const candidate of parentTranscriptCandidates(session || {})) {
    const file = existingFile(candidate);
    if (file) return file;
  }
  return null;
}

function isChildCall(call) {
  return Boolean(call && (call.child || call.source_conversation_id || call.subagent_id));
}

function assignTranscriptTurns(calls, counted) {
  const turnIndexByCall = new Array(calls.length).fill(0);
  const parentIndexes = [];
  for (let i = 0; i < calls.length; i += 1) {
    if (!isChildCall(calls[i])) parentIndexes.push(i);
  }

  let parentCursor = 0;
  let lastTurn = 0;
  for (let turn = 0; turn < counted.toolCounts.length; turn += 1) {
    const take = counted.toolCounts[turn];
    for (let n = 0; n < take && parentCursor < parentIndexes.length; n += 1) {
      turnIndexByCall[parentIndexes[parentCursor]] = turn;
      lastTurn = turn;
      parentCursor += 1;
    }
  }
  while (parentCursor < parentIndexes.length) {
    turnIndexByCall[parentIndexes[parentCursor]] = lastTurn;
    parentCursor += 1;
  }

  let inherited = 0;
  for (let i = 0; i < calls.length; i += 1) {
    if (!isChildCall(calls[i])) {
      inherited = turnIndexByCall[i];
      continue;
    }
    turnIndexByCall[i] = inherited;
  }

  return turnIndexByCall;
}

function generationIdTurns(callGenerationIds, maxToolsPerTurn) {
  const ids = Array.isArray(callGenerationIds) ? callGenerationIds : [];
  const known = ids.filter(Boolean);
  if (!known.length || known.length !== ids.length) return null;
  const order = [];
  const indexById = new Map();
  const turnIndexByCall = ids.map((id) => {
    if (!indexById.has(id)) {
      indexById.set(id, order.length);
      order.push(id);
    }
    return indexById.get(id);
  });
  const toolsPerTurn = ids.length / Math.max(1, order.length);
  if (toolsPerTurn > maxToolsPerTurn) return null;
  return {
    turnIndexByCall,
    totalTurns: order.length,
    usedTimestamps: false,
    source: 'generation_id',
    generationIds: order,
    confidence: 'high',
    hint: null,
  };
}

function timingHint(grouped) {
  if (!grouped.usedTimestamps) {
    return 'No tool timestamps were recorded, so turns are estimated from batch size.';
  }
  if (grouped.durationCoverage >= 0.8) {
    return 'Turns are estimated from tool start times. Parallel tools that start together stay in one turn even if they finish far apart; a new turn starts after the previous batch finishes.';
  }
  if (grouped.durationCoverage > 0) {
    return 'Some tools have no duration, so their completion time was used as the start. Parallel slow tools may still split, and fast consecutive rounds may still merge.';
  }
  return 'Tool duration was not recorded, so completion time was used as the start. Parallel slow tools may still split, and fast consecutive rounds may still merge.';
}

function timingConfidence(grouped) {
  if (!grouped.usedTimestamps) return 'low';
  if (grouped.durationCoverage >= 0.8) return 'medium';
  return 'low';
}

function mapParentTurnsOntoCalls(calls, parentGrouped) {
  const turnIndexByCall = new Array(calls.length).fill(0);
  let parentCursor = 0;
  let inherited = 0;
  for (let i = 0; i < calls.length; i += 1) {
    if (isChildCall(calls[i])) {
      turnIndexByCall[i] = inherited;
      continue;
    }
    const turn = parentGrouped.turnIndexByCall[parentCursor] ?? inherited;
    turnIndexByCall[i] = turn;
    inherited = turn;
    parentCursor += 1;
  }
  return turnIndexByCall;
}

/**
 * Resolve LLM turns for one session.
 *
 * Prefer a local parent transcript: each assistant message with >= 1 tool call
 * is one turn. Claude/Codex generation ids stay a measured grouping when they
 * actually change per assistant message. Cursor generation_id is per user
 * message, so it is not used as the LLM-turn key. Otherwise cluster by start time.
 */
function resolveSessionTurns(session, calls, options = {}) {
  const maxToolsPerTurn = options.maxToolsPerTurn ?? 12;
  const list = Array.isArray(calls) ? calls : [];
  const adapter = (session && session.adapter) || (list[0] && list[0].adapter) || null;

  const transcriptPath = findParentTranscript(session || {});
  if (transcriptPath) {
    const counted = countTranscriptTurns(readTranscriptMessages(transcriptPath));
    if (counted.toolTurns > 0) {
      const parentCalls = list.filter((call) => !isChildCall(call)).length;
      const mismatch =
        counted.transcriptToolCalls > 0 &&
        parentCalls > 0 &&
        counted.transcriptToolCalls !== parentCalls;
      return {
        turnIndexByCall: assignTranscriptTurns(list, counted),
        totalTurns: counted.toolTurns,
        usedTimestamps: false,
        source: 'transcript',
        confidence: mismatch ? 'medium' : 'high',
        hint: mismatch
          ? `Transcript lists ${counted.transcriptToolCalls} tool calls and hooks recorded ${parentCalls}. Turn count follows assistant messages that issued tools.`
          : null,
        text_only_turns: counted.textOnlyTurns,
        transcript_path: transcriptPath,
      };
    }
  }

  if (adapter === 'claude-code' || adapter === 'codex') {
    const grouped = generationIdTurns(
      list.map((call) => call.generation_id || null),
      maxToolsPerTurn
    );
    if (grouped) return grouped;
  }

  const parentCalls = list.filter((call) => !isChildCall(call));
  const toGroup = parentCalls.length ? parentCalls : list;
  const grouped = groupToolCallsByStart(toGroup);
  const turnIndexByCall =
    parentCalls.length && parentCalls.length !== list.length
      ? mapParentTurnsOntoCalls(list, grouped)
      : grouped.turnIndexByCall;

  return {
    turnIndexByCall,
    totalTurns: grouped.totalTurns,
    usedTimestamps: grouped.usedTimestamps,
    source: grouped.usedTimestamps ? 'timestamp' : 'batch',
    confidence: timingConfidence(grouped),
    hint: timingHint(grouped),
    durationCoverage: grouped.durationCoverage,
    text_only_turns: 0,
  };
}

function turnSourceLabel(source) {
  return TURN_SOURCE_LABELS[source] || source || 'estimated';
}

function turnsAreEstimated(source) {
  return source !== 'transcript' && source !== 'generation_id';
}

module.exports = {
  START_WINDOW_MS,
  BATCH_DONE_GAP_MS,
  FALLBACK_BATCH_FACTOR,
  TURN_SOURCE_LABELS,
  parseTimestampMs,
  toolInterval,
  groupToolCallsByStart,
  groupToolCallsIntoTurns,
  countTranscriptTurns,
  findParentTranscript,
  readTranscriptMessages,
  resolveSessionTurns,
  turnSourceLabel,
  turnsAreEstimated,
};
