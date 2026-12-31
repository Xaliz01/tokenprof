'use strict';

/** postToolUse and afterShellExecution for the same command land close together. */
const SHELL_PAIR_WINDOW_MS = 120000;

function parseTs(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const parsed = Date.parse(String(ts));
  return Number.isNaN(parsed) ? null : parsed;
}

function eventCommand(event) {
  return String(event?.command || event?.cmd || '').trim();
}

function isAfterShellEvent(event) {
  return Boolean(event && (event.type === 'shell' || event.event === 'afterShellExecution'));
}

function isPostToolUseShell(event) {
  if (!event || isAfterShellEvent(event)) return false;
  const isTool = event.type === 'tool' || event.event === 'postToolUse';
  if (!isTool) return false;
  const tool = String(event.tool || event.tool_name || '').toLowerCase();
  if (tool.includes('shell') || tool.includes('bash') || tool === 'run_terminal_cmd') return true;
  return Boolean(eventCommand(event));
}

function commandsMatch(a, b) {
  const left = eventCommand(a);
  const right = eventCommand(b);
  if (!left || !right) return true;
  return left === right;
}

function generationsMatch(a, b) {
  const left = a?.generation_id || null;
  const right = b?.generation_id || null;
  if (!left || !right) return true;
  return String(left) === String(right);
}

function withinWindow(a, b) {
  const ta = parseTs(a?.ts || a?.timestamp);
  const tb = parseTs(b?.ts || b?.timestamp);
  if (ta == null || tb == null) return true;
  return Math.abs(ta - tb) <= SHELL_PAIR_WINDOW_MS;
}

function canPair(a, b) {
  return commandsMatch(a, b) && generationsMatch(a, b) && withinWindow(a, b);
}

function mergeShellEvents(toolEvent, shellEvent) {
  const stdout = Number(shellEvent.stdout_chars ?? shellEvent.stdout_size ?? 0) || 0;
  const stderr = Number(shellEvent.stderr_chars ?? shellEvent.stderr_size ?? 0) || 0;
  const fallback = Number(toolEvent.content_chars ?? toolEvent.output_chars ?? 0) || 0;
  const merged = {
    ...toolEvent,
    ...shellEvent,
    type: 'shell',
    event: shellEvent.event || 'afterShellExecution',
    tool: 'Shell',
    command: eventCommand(shellEvent) || eventCommand(toolEvent),
    stdout_chars: stdout || (stderr ? 0 : fallback),
    stderr_chars: stderr,
    ts: shellEvent.ts || toolEvent.ts,
  };
  const generationId = shellEvent.generation_id || toolEvent.generation_id;
  if (generationId) merged.generation_id = generationId;
  const duration = toolEvent.duration_ms ?? shellEvent.duration_ms ?? null;
  if (duration != null) merged.duration_ms = duration;
  const toolUseId = toolEvent.tool_use_id || shellEvent.tool_use_id || null;
  if (toolUseId) merged.tool_use_id = toolUseId;
  return merged;
}

/**
 * Cursor records one shell run twice: postToolUse (Shell) and afterShellExecution.
 * Collapse that pair so run counts, tool totals, and observed commands stay honest.
 * Unpaired events stay as-is so older sessions and other adapters still analyze.
 */
function collapsePairedShellEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const used = new Set();
  const out = [];

  for (let i = 0; i < list.length; i += 1) {
    if (used.has(i)) continue;
    const event = list[i];
    const wantsPair = isPostToolUseShell(event) || isAfterShellEvent(event);
    if (!wantsPair) {
      out.push(event);
      continue;
    }

    let pairIndex = -1;
    for (let j = i + 1; j < list.length; j += 1) {
      if (used.has(j)) continue;
      const other = list[j];
      const complementary =
        (isPostToolUseShell(event) && isAfterShellEvent(other)) ||
        (isAfterShellEvent(event) && isPostToolUseShell(other));
      if (!complementary || !canPair(event, other)) continue;
      pairIndex = j;
      break;
    }

    if (pairIndex < 0) {
      out.push(event);
      continue;
    }

    used.add(pairIndex);
    const other = list[pairIndex];
    const toolEvent = isPostToolUseShell(event) ? event : other;
    const shellEvent = isAfterShellEvent(event) ? event : other;
    out.push(mergeShellEvents(toolEvent, shellEvent));
  }

  return out;
}

module.exports = {
  SHELL_PAIR_WINDOW_MS,
  collapsePairedShellEvents,
  isAfterShellEvent,
  isPostToolUseShell,
};
