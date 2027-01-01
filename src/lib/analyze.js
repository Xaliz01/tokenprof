'use strict';

const { estimateCost, formatCost, cacheReadSharePercent, resolveBillableTokens } = require('./pricing');
const path = require('node:path');
const { toRepoRelativePath, isPathInsideRoot } = require('./workspace');
const { collapsePairedShellEvents } = require('./shell-events');
const { attachSubagentCostEstimate, combinedCost } = require('./subagent-estimate');
const {
  charsToTokens,
  resolveLocalFileChars,
  recordedReadChars,
  remainingTurnsAfter,
  estimateContextReplayImpact,
  estimateRereadImpact,
  estimatePromptVolumeImpact,
  FALLBACK_BATCH_FACTOR,
  buildSessionCaps,
  boundImpactsToSession,
  formatImpactSuffix,
  impactSortKey,
} = require('./waste-impact');
const { resolveSessionTurns, turnSourceLabel, turnsAreEstimated } = require('./turns');
const { classifyAuditPath, IGNORE_KINDS } = require('./audit');

/** Read/Grep calls before the first Write become waste only above this floor. */
const EXPLORATION_WASTE_MIN_CALLS = 12;
/** Average prompt tokens per LLM turn that indicate a heavy always-on context. */
const LARGE_PROMPT_TOKENS_PER_TURN = 40000;
/**
 * Above this, a "per turn" figure is treated as a session total divided by too
 * few turns. Current coding-agent windows sit at or below this ceiling.
 */
const MAX_PLAUSIBLE_PROMPT_TOKENS = 1000000;
/** Cursor batches several tools in one turn; a higher ratio means turns were under-counted. */
const MAX_TOOLS_PER_TURN = 12;
const NO_WASTE_TITLE = 'No major waste signals yet';

const WRITE_TOOLS = new Set(['write', 'edit', 'strreplace', 'applypatch', 'editnotebook', 'delete']);
const READ_TOOLS = new Set(['read', 'readfile', 'read_file']);
const GREP_TOOLS = new Set(['grep', 'rg', 'search', 'glob', 'semanticsearch']);
const SHELL_TOOLS = new Set(['shell', 'bash', 'terminal', 'run_terminal_cmd', 'execute']);

function normalizeToolName(name) {
  if (!name) return 'Unknown';
  const raw = String(name).trim();
  // Preserve display casing for known tools; canonicalize for classification.
  return raw;
}

function toolCategory(name) {
  const lower = String(name || '').toLowerCase();
  if (READ_TOOLS.has(lower) || lower === 'read') return 'Read';
  if (GREP_TOOLS.has(lower) || lower === 'grep') return 'Grep';
  if (WRITE_TOOLS.has(lower) || lower === 'write' || lower === 'edit') {
    if (lower.includes('edit') || lower === 'strreplace') return 'Edit';
    return 'Write';
  }
  if (SHELL_TOOLS.has(lower) || lower === 'shell') return 'Shell';
  // Title-case common tools
  if (!name) return 'Unknown';
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function isExplorationTool(category) {
  return category === 'Read' || category === 'Grep';
}

function isExecutionTool(category) {
  return category === 'Write' || category === 'Edit';
}

function durationMs(session) {
  if (!session.started_at || !session.ended_at) return 0;
  const a = Date.parse(session.started_at);
  const b = Date.parse(session.ended_at);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.max(0, b - a);
}

function formatDuration(ms) {
  if (!ms || ms < 1000) return `${ms || 0}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function displayPath(filePath, workspaceRoot) {
  if (!filePath) return filePath;
  return toRepoRelativePath(filePath, workspaceRoot);
}

function pathIsOutsideRepo(filePath, workspaceRoot) {
  if (!filePath || !workspaceRoot) return false;
  const trimmed = String(filePath).trim();
  if (!trimmed) return false;
  if (trimmed === '..' || trimmed.startsWith('../') || trimmed.startsWith('..\\')) return true;
  if (!path.isAbsolute(trimmed)) return false;
  try {
    const root = path.resolve(workspaceRoot);
    const resolved = path.resolve(trimmed);
    return resolved !== root && !isPathInsideRoot(resolved, root);
  } catch {
    return true;
  }
}

function measuredTurnInputs(analysis) {
  return (analysis?.turns || [])
    .filter((turn) => turn && turn.measured && Number(turn.metrics?.input_tokens) > 0)
    .map((turn) => Number(turn.metrics.input_tokens) || 0);
}

/**
 * Resolve a credible LLM-turn count for prompt-size math.
 * Undercounted turns inflate tokens/turn into the millions.
 */
function resolvePromptTurnCount(analysis) {
  const tools = Number(analysis?.total_tool_calls) || 0;
  const recorded = Number(analysis?.total_llm_turns) || 0;
  const metricTurns = Number(analysis?.measured_turn_count) || 0;
  const perGeneration = measuredTurnInputs(analysis).length;
  let turns = Math.max(recorded, metricTurns, perGeneration);
  // Transcript and per-message generation ids already count real assistant
  // rounds. Inflating those counts would understate tokens per turn.
  if (analysis?.turn_source === 'transcript' || analysis?.turn_source === 'generation_id') {
    return Math.max(recorded, 1);
  }
  if (tools > 0 && (turns <= 0 || tools / turns > MAX_TOOLS_PER_TURN)) {
    turns = Math.max(turns, Math.ceil(tools / FALLBACK_BATCH_FACTOR));
  }
  return turns;
}

function promptTokenStats(analysis) {
  const perGeneration = measuredTurnInputs(analysis);
  if (perGeneration.length >= 2) {
    const avg = Math.round(perGeneration.reduce((sum, n) => sum + n, 0) / perGeneration.length);
    return {
      tokens_per_turn: avg,
      turns: perGeneration.length,
      reliable: avg > 0 && avg <= MAX_PLAUSIBLE_PROMPT_TOKENS,
    };
  }

  const input = Number(analysis?.metrics?.input_tokens) || 0;
  const turns = resolvePromptTurnCount(analysis);
  if (turns <= 0 || input <= 0) {
    return { tokens_per_turn: 0, turns, reliable: false };
  }
  const tokensPerTurn = Math.round(input / turns);
  return {
    tokens_per_turn: tokensPerTurn,
    turns,
    reliable: tokensPerTurn > 0 && tokensPerTurn <= MAX_PLAUSIBLE_PROMPT_TOKENS,
  };
}

function inputTokensPerTurn(analysis) {
  const stats = promptTokenStats(analysis);
  return stats.reliable ? stats.tokens_per_turn : 0;
}

function sessionHadWrite(analysis) {
  return (analysis?.exploration?.first_write_index ?? -1) >= 0;
}

function eventMetrics(event) {
  return (event && (event.metrics || event.token_metrics)) || null;
}

function isParentTokenEvent(event) {
  return (
    event.type === 'stop' ||
    event.event === 'stop' ||
    event.event === 'afterAgentResponse'
  );
}

function isSubagentTokenEvent(event) {
  return event.type === 'subagent_stop' || event.event === 'subagentStop';
}

function isLinkedSubagentEvent(event) {
  return Boolean(
    event.subagent_id ||
      event.source_conversation_id ||
      (event.parent_conversation_id &&
        event.source_conversation_id &&
        event.parent_conversation_id !== event.source_conversation_id)
  );
}

function metricDedupeKey(event) {
  const generationId = event.generation_id || null;
  if (isSubagentTokenEvent(event) || isLinkedSubagentEvent(event)) {
    const child = event.subagent_id || event.source_conversation_id || 'subagent';
    return `subagent:${child}:${generationId || event.ts || ''}`;
  }
  return generationId;
}

function preferMetricEvent(current, next) {
  if (!current) return next;
  const currentUsage = hasTokenUsage(eventMetrics(current));
  const nextUsage = hasTokenUsage(eventMetrics(next));
  if (currentUsage && !nextUsage) return current;
  if (nextUsage && !currentUsage) return next;
  return next;
}

function sameTokenMetrics(a, b) {
  if (!a || !b) return false;
  return ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .every((key) => Number(a[key] || 0) === Number(b[key] || 0));
}

function isParentAfterAgentResponse(event) {
  return event.event === 'afterAgentResponse' && !isLinkedSubagentEvent(event);
}

/**
 * Aggregate token metrics from stop / afterAgentResponse events.
 * Subagent token payloads, when Cursor eventually sends them, are added
 * under a distinct key so they do not replace the parent turn.
 */
function metricSourceEvents(session) {
  const events = session.events || [];
  const parentStops = events.filter(isParentTokenEvent);
  const subagentStops = events.filter((event) => isSubagentTokenEvent(event) && eventMetrics(event));
  const pool = parentStops.length ? [...parentStops, ...subagentStops] : events;
  const byGeneration = new Map();
  const anonymous = [];
  const anonymousResponses = [];

  for (const event of pool) {
    const metrics = eventMetrics(event);
    if (!metrics) continue;
    const key = metricDedupeKey(event);
    if (!key) {
      // stop and afterAgentResponse can both arrive without generation_id.
      // Hold the response aside so an identical stop is not counted twice.
      if (isParentAfterAgentResponse(event)) anonymousResponses.push(event);
      else anonymous.push(event);
      continue;
    }
    // stop and afterAgentResponse report the same parent-turn totals. Keep one,
    // preferring the payload that actually includes usage.
    byGeneration.set(key, preferMetricEvent(byGeneration.get(key), event));
  }

  const unmatchedStops = anonymous.filter((event) => event.event !== 'afterAgentResponse');
  for (const response of anonymousResponses) {
    const metrics = eventMetrics(response);
    const matchIndex = unmatchedStops.findIndex((event) => sameTokenMetrics(eventMetrics(event), metrics));
    if (matchIndex >= 0) {
      unmatchedStops.splice(matchIndex, 1);
      continue;
    }
    anonymous.push(response);
  }

  return [...byGeneration.values(), ...anonymous];
}

function collectTokenMetrics(session) {
  const totals = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  let model = session.models && session.models[0] ? session.models[0] : null;

  for (const event of session.events || []) {
    if (event.model) model = event.model;
  }

  for (const event of metricSourceEvents(session)) {
    if (event.model) model = event.model;
    const m = event.metrics || event.token_metrics || null;
    if (!m) continue;
    totals.input_tokens += Number(m.input_tokens) || 0;
    totals.output_tokens += Number(m.output_tokens) || 0;
    totals.cache_read_input_tokens += Number(m.cache_read_input_tokens) || 0;
    totals.cache_creation_input_tokens += Number(m.cache_creation_input_tokens) || 0;
  }

  const billed = resolveBillableTokens(totals);
  const cost = estimateCost(totals, model);
  const sources = metricSourceEvents(session);
  return {
    ...totals,
    uncached_input_tokens: billed.uncached_input_tokens,
    input_inclusive_of_cache: billed.input_inclusive_of_cache,
    cache_read_share_pct: cacheReadSharePercent(totals),
    estimated_cost: cost,
    measured: sources.length > 0,
    model,
  };
}

function analyzeSession(session, options = {}) {
  const workspaceRoot = options.workspaceRoot || session.workspace_root || null;
  const activity = analyzeToolActivity(session, { ...options, workspaceRoot });
  const metrics = collectTokenMetrics(session);
  const dur = durationMs(session);
  const turnRows = summarizeTurns(session, activity.turns, activity.callGenerationIds);
  const measuredTurnCount = metricSourceEvents(session).filter((event) => eventMetrics(event)).length;
  const promptStats = promptTokenStats({
    metrics,
    total_tool_calls: activity.total_tool_calls,
    total_llm_turns: activity.total_llm_turns,
    measured_turn_count: measuredTurnCount,
    turns: turnRows,
  });
  const subagents = summarizeSubagents(session);
  attachActorWaste(session, subagents, { workspaceRoot });
  attachSubagentCostEstimate(session, subagents, { workspaceRoot, model: metrics.model });
  const withEstimate = combinedCost({
    measured: Boolean(metrics.measured),
    estimated_cost: metrics.estimated_cost,
    subagents,
  });

  return {
    session_id: session.session_id,
    started_at: session.started_at,
    ended_at: session.ended_at,
    duration_ms: dur,
    duration: formatDuration(dur),
    models: session.models || [],
    adapter: session.adapter || null,
    metrics,
    measured: Boolean(metrics.measured),
    estimated_cost: metrics.estimated_cost,
    estimated_cost_fmt: metrics.measured ? formatCost(metrics.estimated_cost) : 'unmeasured',
    cost_with_subagent_estimate: withEstimate,
    cost_with_subagent_estimate_fmt:
      withEstimate == null
        ? 'unmeasured'
        : subagents.cost_estimate && subagents.cost_estimate.available
          ? `est. ${formatCost(withEstimate)}`
          : formatCost(withEstimate),
    subagents,
    total_tool_calls: activity.total_tool_calls,
    total_llm_turns: activity.total_llm_turns,
    measured_turn_count: measuredTurnCount,
    prompt_turns: promptStats.turns,
    input_tokens_per_turn: promptStats.reliable ? promptStats.tokens_per_turn : 0,
    input_tokens_per_turn_raw: promptStats.tokens_per_turn,
    input_tokens_per_turn_reliable: promptStats.reliable,
    turn_source: activity.turn_source,
    turn_source_label: activity.turn_source_label,
    turn_confidence: activity.turn_confidence,
    turn_hint: activity.turn_hint,
    text_only_turns: activity.text_only_turns,
    turns: turnRows,
    compactions: (session.events || []).filter((event) => event.type === 'compact' || event.event === 'preCompact').length,
    tools: activity.tools,
    exploration: activity.exploration,
    hottest_files: activity.hottest_files,
    verbose_shell: activity.verbose_shell,
    write_repeats: activity.write_repeats,
    grep_count: activity.grep_count,
    waste_signals: activity.waste_signals,
    largest_shell_output: activity.largest_shell_output,
  };
}

/**
 * Tool, re-read, shell, and waste analysis for one actor's events.
 * Session-level calls keep impact estimates bounded to measured totals.
 * Parent-only and per-subagent calls leave those estimates unbounded, because
 * Cursor does not report subagent token usage to cap against.
 */
function analyzeToolActivity(session, options = {}) {
  const workspaceRoot = options.workspaceRoot || session.workspace_root || null;
  const tools = {};
  const reads = new Map(); // key: path|offset|limit
  const writes = new Map();
  const greps = [];
  const shells = [];

  let firstWriteIndex = -1;
  let explorationBefore = 0;
  let explorationAfter = 0;
  let totalToolCalls = 0;
  const toolCalls = [];

  let idx = 0;
  const callGenerationIds = [];
  const compactAfterCall = [];
  const events = collapsePairedShellEvents(session.events || []);
  for (const event of events) {
    if (event.type === 'compact' || event.event === 'preCompact') {
      compactAfterCall.push(idx);
      continue;
    }
    const isTool =
      event.type === 'tool' ||
      event.event === 'postToolUse' ||
      (event.tool && event.event !== 'stop');
    const isShell =
      event.type === 'shell' ||
      event.event === 'afterShellExecution';

    if (!isTool && !isShell) continue;

    totalToolCalls += 1;
    toolCalls.push({
      ts: event.ts || event.timestamp || null,
      duration_ms: event.duration_ms ?? event.duration ?? null,
      generation_id: event.generation_id || null,
      adapter: event.adapter || session.adapter || null,
      child: isLinkedSubagentEvent(event),
      source_conversation_id: event.source_conversation_id || null,
      subagent_id: event.subagent_id || null,
    });
    callGenerationIds.push(event.generation_id || null);
    const name = event.tool || event.tool_name || (isShell ? 'Shell' : 'Unknown');
    const category = isShell ? 'Shell' : toolCategory(name);
    tools[category] = (tools[category] || 0) + 1;

    if (isExecutionTool(category) && firstWriteIndex < 0) {
      firstWriteIndex = idx;
    }

    if (isExplorationTool(category)) {
      if (firstWriteIndex < 0) explorationBefore += 1;
      else explorationAfter += 1;
    }

    const callIndex = idx;

    if (category === 'Read') {
      const rawPath = event.path || event.file_path || event.file || '';
      const filePath = displayPath(rawPath, workspaceRoot) || rawPath;
      const offset = event.offset ?? event.slice?.offset ?? null;
      const limit = event.limit ?? event.slice?.limit ?? null;
      const key = `${filePath}|${offset}|${limit}`;
      const recordedChars = recordedReadChars(event);
      const entry = reads.get(key) || {
        path: filePath,
        raw_path: rawPath,
        offset,
        limit,
        count: 0,
        full: offset == null && limit == null,
        call_indexes: [],
        chars: null,
      };
      entry.count += 1;
      entry.call_indexes.push(callIndex);
      if (recordedChars != null) {
        entry.chars = Math.max(entry.chars || 0, recordedChars);
      }
      reads.set(key, entry);
    }

    if (isExecutionTool(category)) {
      const rawPath = event.path || event.file_path || event.file || '';
      const filePath = displayPath(rawPath, workspaceRoot) || rawPath;
      if (filePath) {
        writes.set(filePath, (writes.get(filePath) || 0) + 1);
      }
    }

    if (category === 'Grep') {
      greps.push({
        pattern: event.pattern || event.query || '',
        path: displayPath(event.path || event.glob || null, workspaceRoot),
      });
    }

    if (category === 'Shell' || isShell) {
      const stdout = event.stdout_chars ?? event.stdout_size ?? 0;
      const stderr = event.stderr_chars ?? event.stderr_size ?? 0;
      const outputChars = (Number(stdout) || 0) + (Number(stderr) || 0);
      shells.push({
        command: event.command || event.cmd || '',
        exit_code: event.exit_code ?? event.exitCode ?? null,
        stdout_chars: Number(stdout) || 0,
        stderr_chars: Number(stderr) || 0,
        output_chars: outputChars,
        call_index: callIndex,
      });
    }

    idx += 1;
  }

  const turns = resolveSessionTurns(session, toolCalls, { maxToolsPerTurn: MAX_TOOLS_PER_TURN });
  turns.source_label = turnSourceLabel(turns.source);
  for (const s of shells) {
    const turnIdx = turns.turnIndexByCall[s.call_index] ?? s.call_index;
    s.remaining_turns = remainingCarryTurns(turnIdx, turns.totalTurns, compactTurnIndexes(compactAfterCall, turns));
    s.remaining_steps = s.remaining_turns; // legacy alias
  }
  for (const entry of reads.values()) {
    if (entry.call_indexes.length >= 2) {
      const firstExtraCall = entry.call_indexes[1];
      const turnIdx = turns.turnIndexByCall[firstExtraCall] ?? firstExtraCall;
      entry.remaining_turns_after_first_extra = remainingCarryTurns(
        turnIdx,
        turns.totalTurns,
        compactTurnIndexes(compactAfterCall, turns)
      );
    } else {
      entry.remaining_turns_after_first_extra = 0;
    }
    entry.remaining_steps_after_first_extra = entry.remaining_turns_after_first_extra;
  }

  const metrics = collectTokenMetrics(session);
  const model = metrics.model || (session.models && session.models[0]) || null;
  const sessionCaps = buildSessionCaps(metrics);

  // Aggregate reads by path + attach size/impact estimates when available.
  const fileReads = new Map();
  for (const entry of reads.values()) {
    let chars = entry.chars;
    if (chars == null) {
      chars = resolveLocalFileChars(entry.raw_path || entry.path, workspaceRoot, {
        offset: entry.full ? null : entry.offset,
        limit: entry.full ? null : entry.limit,
      });
    }
    const fr = fileReads.get(entry.path) || {
      path: entry.path,
      raw_path: entry.raw_path || entry.path,
      read_count: 0,
      full_reads: 0,
      sliced_reads: 0,
      repeated: false,
      slices: [],
      chars: null,
      file_tokens: null,
      remaining_turns_after_first_extra: 0,
      remaining_steps_after_first_extra: 0,
      impact: null,
      outside_repo: pathIsOutsideRepo(entry.raw_path || entry.path, workspaceRoot),
    };
    fr.read_count += entry.count;
    if (entry.full) fr.full_reads += entry.count;
    else fr.sliced_reads += entry.count;
    if (entry.count > 1) fr.repeated = true;
    fr.slices.push(entry);
    if (chars != null) {
      fr.chars = Math.max(fr.chars || 0, chars);
    }
    fr.remaining_turns_after_first_extra = Math.max(
      fr.remaining_turns_after_first_extra,
      entry.remaining_turns_after_first_extra || 0
    );
    fr.remaining_steps_after_first_extra = fr.remaining_turns_after_first_extra;
    fileReads.set(entry.path, fr);
  }

  for (const fr of fileReads.values()) {
    if (fr.read_count > 1) fr.repeated = true;
    if (fr.chars != null && fr.chars > 0) {
      fr.file_tokens = charsToTokens(fr.chars);
      fr.impact = estimateRereadImpact({
        readCount: fr.read_count,
        fileTokens: fr.file_tokens,
        remainingTurnsAfterFirstExtra: fr.remaining_turns_after_first_extra,
        model,
      });
    }
  }

  // Cap/scale re-read impacts against real session totals before ranking.
  const allFileReadItems = [...fileReads.values()];
  if (options.boundImpacts !== false) {
    boundImpactsToSession(allFileReadItems, sessionCaps);
  }

  const hottestFiles = allFileReadItems
    .sort((a, b) => {
      const impactDelta = impactSortKey(b.impact) - impactSortKey(a.impact);
      if (impactDelta !== 0) return impactDelta;
      return b.read_count - a.read_count;
    })
    .slice(0, 10)
    .map((f) => ({
      path: f.path,
      read_count: f.read_count,
      full_reads: f.full_reads,
      sliced_reads: f.sliced_reads,
      repeated: f.repeated,
      file_chars: f.chars,
      file_tokens: f.file_tokens,
      impact: f.impact,
      outside_repo: Boolean(f.outside_repo),
    }));

  // Per-call shell impacts, then aggregate by command.
  const shellImpactsByCommand = new Map();
  for (const s of shells) {
    let impact = null;
    if (s.output_chars > 0) {
      impact = estimateContextReplayImpact({
        injectedTokens: charsToTokens(s.output_chars),
        remainingTurns: s.remaining_turns,
        model,
      });
    }
    const key = s.command;
    const cur = shellImpactsByCommand.get(key) || {
      command: key,
      run_count: 0,
      total_output_chars: 0,
      max_output_chars: 0,
      exit_codes: [],
      impact: null,
      call_impacts: [],
    };
    cur.run_count += 1;
    cur.total_output_chars += s.output_chars;
    cur.max_output_chars = Math.max(cur.max_output_chars, s.output_chars);
    if (s.exit_code != null) cur.exit_codes.push(s.exit_code);
    if (impact) {
      cur.call_impacts.push(impact);
      cur.impact = mergeImpacts(cur.impact, impact);
    }
    shellImpactsByCommand.set(key, cur);
  }

  const allShellItems = [...shellImpactsByCommand.values()];
  if (options.boundImpacts !== false) {
    boundImpactsToSession(allShellItems, sessionCaps);
  }

  const verboseShell = allShellItems
    .sort((a, b) => {
      const impactDelta = impactSortKey(b.impact) - impactSortKey(a.impact);
      if (impactDelta !== 0) return impactDelta;
      return b.max_output_chars - a.max_output_chars;
    })
    .slice(0, 10)
    .map((s) => ({
      command: s.command,
      run_count: s.run_count,
      max_output_chars: s.max_output_chars,
      max_output_kb: Math.round((s.max_output_chars / 1024) * 10) / 10,
      total_output_chars: s.total_output_chars,
      exit_codes: [...new Set(s.exit_codes)],
      impact: s.impact,
    }));

  const explorationTotal = explorationBefore + explorationAfter;
  const explorationBeforePct =
    explorationTotal > 0 ? Math.round((explorationBefore / explorationTotal) * 1000) / 10 : 0;

  const waste = detectWasteSignals({
    hottestFiles,
    verboseShell,
    writes,
    greps,
    explorationBefore,
    explorationBeforePct,
    firstWriteIndex,
    totalToolCalls,
    tools,
  });

  return {
    total_tool_calls: totalToolCalls,
    total_llm_turns: turns.totalTurns,
    turn_source: turns.source,
    turn_source_label: turns.source_label,
    turn_confidence: turns.confidence || null,
    turn_hint: turns.hint || null,
    text_only_turns: turns.text_only_turns || 0,
    turns,
    callGenerationIds,
    tools,
    exploration: {
      before_first_write: explorationBefore,
      after_first_write: explorationAfter,
      before_pct: explorationBeforePct,
      first_write_index: firstWriteIndex,
    },
    hottest_files: hottestFiles,
    verbose_shell: verboseShell,
    write_repeats: [...writes.entries()]
      .filter(([, c]) => c > 1)
      .map(([p, c]) => ({ path: p, write_count: c }))
      .sort((a, b) => b.write_count - a.write_count),
    grep_count: greps.length,
    waste_signals: waste,
    largest_shell_output: verboseShell.length ? verboseShell[0].max_output_chars : 0,
    repeated_read_files: allFileReadItems.filter((file) => file.repeated || file.read_count > 1).length,
  };
}

function compactTurnIndexes(compactAfterCall, turns) {
  const indexes = [];
  for (const callCount of compactAfterCall || []) {
    // Compaction recorded after `callCount` tool calls ends carry at that turn.
    const callIndex = Math.max(0, callCount - 1);
    const turnIdx = turns.turnIndexByCall[callIndex] ?? callIndex;
    indexes.push(turnIdx);
  }
  return indexes;
}

function remainingCarryTurns(turnIndex, totalTurns, compactTurns) {
  const t = Math.max(0, Math.round(Number(turnIndex) || 0));
  let end = Math.max(0, Math.round(Number(totalTurns) || 0));
  for (const compactAt of compactTurns || []) {
    if (compactAt >= t && compactAt < end) end = compactAt + 1;
  }
  return Math.max(0, end - t - 1);
}

function summarizeTurns(session, turns, callGenerationIds) {
  if (!turns) return [];
  if (turns.source !== 'generation_id') {
    const counts = [];
    for (const turnIndex of turns.turnIndexByCall || []) {
      counts[turnIndex] = (counts[turnIndex] || 0) + 1;
    }
    return counts.map((toolCalls, index) => ({
      index,
      generation_id: null,
      tool_calls: toolCalls || 0,
      metrics: null,
      estimated_cost: null,
      measured: false,
    }));
  }
  const metricsByGeneration = new Map();
  const turnIds = new Set(turns.generationIds || []);
  const unmatched = [];
  for (const event of metricSourceEvents(session)) {
    if (isSubagentTokenEvent(event) || isLinkedSubagentEvent(event)) continue;
    if (event.generation_id) metricsByGeneration.set(event.generation_id, event);
    if (!event.generation_id || !turnIds.has(event.generation_id)) unmatched.push(event);
  }

  // Older Codex ingests stored the cumulative snapshot as "<session>:final",
  // which does not match any tool turn. Attach that single leftover snapshot
  // to the last turn so the table is measured.
  if (unmatched.length === 1 && (turns.generationIds || []).length) {
    const lastId = turns.generationIds[turns.generationIds.length - 1];
    if (!metricsByGeneration.has(lastId)) metricsByGeneration.set(lastId, unmatched[0]);
  }

  return (turns.generationIds || []).map((generationId, index) => {
    const event = metricsByGeneration.get(generationId);
    const metrics = event ? event.metrics || event.token_metrics || null : null;
    const billed = metrics ? collectTokenMetrics({ events: [event], models: session.models }) : null;
    const toolCalls = (callGenerationIds || []).filter((id) => id === generationId).length;
    return {
      index,
      generation_id: generationId,
      tool_calls: toolCalls,
      metrics: billed,
      estimated_cost: billed ? billed.estimated_cost : null,
      measured: Boolean(metrics) && hasTokenUsage(metrics),
    };
  });
}

function hasTokenUsage(metrics) {
  if (!metrics) return false;
  return ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .some((key) => Number(metrics[key]) > 0);
}

function isToolOrShellEvent(event) {
  const isTool =
    event.type === 'tool' ||
    event.event === 'postToolUse' ||
    (event.tool && event.event !== 'stop' && event.type !== 'subagent_start' && event.type !== 'subagent_stop');
  const isShell = event.type === 'shell' || event.event === 'afterShellExecution';
  return Boolean(isTool || isShell);
}

function mergeOrphanChildToolRows(children) {
  const rows = [...children.values()];
  const lifecycle = rows.filter((child) => child.started || child.stopped);
  const orphans = rows.filter((child) => !child.started && !child.stopped && child.tool_calls);
  for (const orphan of orphans) {
    const start = orphan.first_tool_at ? Date.parse(orphan.first_tool_at) : NaN;
    const end = orphan.last_tool_at ? Date.parse(orphan.last_tool_at) : start;
    const matches = lifecycle.filter((child) => {
      if (child.tool_calls) return false;
      const windowStart = child.started_at ? Date.parse(child.started_at) - 2000 : -Infinity;
      const windowEnd = child.stopped_at ? Date.parse(child.stopped_at) + 5000 : Infinity;
      if (Number.isNaN(start)) return lifecycle.length === 1;
      return start >= windowStart && (Number.isNaN(end) ? start : end) <= windowEnd;
    });
    if (matches.length !== 1) continue;
    const target = matches[0];
    target.tool_calls += orphan.tool_calls;
    if (!target.conversation_id) target.conversation_id = orphan.conversation_id || orphan.id;
    children.delete(orphan.id);
  }
}

function subagentChildKey(event) {
  return (
    event.subagent_id ||
    event.source_conversation_id ||
    event.child_conversation_id ||
    null
  );
}

function summarizeSubagents(session) {
  const starts = [];
  const stops = [];
  const children = new Map();

  function ensureChild(id) {
    const key = String(id);
    if (!children.has(key)) {
      children.set(key, {
        id: key,
        type: null,
        task: null,
        status: null,
        duration_ms: null,
        tool_calls: 0,
        started: false,
        stopped: false,
      });
    }
    return children.get(key);
  }

  let parentToolCalls = 0;
  let subagentToolCalls = 0;
  const conversationToChild = new Map();

  for (const event of session.events || []) {
    if (event.child_conversation_id && event.subagent_id) {
      conversationToChild.set(String(event.child_conversation_id), String(event.subagent_id));
    }
  }

  for (const event of collapsePairedShellEvents(session.events || [])) {
    if (event.type === 'subagent_start' || event.event === 'subagentStart') {
      starts.push(event);
      const key = subagentChildKey(event);
      if (key) {
        const child = ensureChild(key);
        child.started = true;
        if (event.subagent_type) child.type = event.subagent_type;
        if (event.task) child.task = event.task;
        if (event.model) child.model = event.model;
        if (event.ts) child.started_at = event.ts;
      }
    }
    if (event.type === 'subagent_stop' || event.event === 'subagentStop') {
      stops.push(event);
      const key = subagentChildKey(event);
      if (key) {
        const child = ensureChild(key);
        child.stopped = true;
        if (event.subagent_type) child.type = event.subagent_type;
        if (event.task) child.task = event.task;
        if (event.model) child.model = event.model;
        if (event.status) child.status = event.status;
        if (event.duration_ms != null) child.duration_ms = Number(event.duration_ms) || 0;
        if (event.child_conversation_id) child.conversation_id = event.child_conversation_id;
        if (event.ts) child.stopped_at = event.ts;
      }
    }
    if (!isToolOrShellEvent(event)) continue;
    if (event.source_conversation_id || event.subagent_id) {
      subagentToolCalls += 1;
      const conversationId = String(event.source_conversation_id || event.subagent_id);
      const key =
        event.subagent_id ||
        conversationToChild.get(conversationId) ||
        conversationId;
      const child = ensureChild(key);
      child.tool_calls += 1;
      if (event.subagent_type && !child.type) child.type = event.subagent_type;
      child.conversation_id = conversationId;
      if (event.ts) {
        if (!child.first_tool_at) child.first_tool_at = event.ts;
        child.last_tool_at = event.ts;
      }
    } else {
      parentToolCalls += 1;
    }
  }

  mergeOrphanChildToolRows(children);

  return {
    started: starts.length,
    stopped: stops.length,
    unmeasured: stops.filter((event) => !eventMetrics(event)).length,
    types: [...new Set([...starts, ...stops].map((event) => event.subagent_type).filter(Boolean))],
    parent_tool_calls: parentToolCalls,
    subagent_tool_calls: subagentToolCalls,
    children: [...children.values()],
  };
}

function conversationChildMap(session) {
  const map = new Map();
  for (const event of session.events || []) {
    if (event.child_conversation_id && event.subagent_id) {
      map.set(String(event.child_conversation_id), String(event.subagent_id));
    }
  }
  return map;
}

function eventChildKey(event, conversationToChild) {
  if (!event || (!event.source_conversation_id && !event.subagent_id)) return null;
  if (event.subagent_id) return String(event.subagent_id);
  const conversationId = String(event.source_conversation_id);
  return conversationToChild.get(conversationId) || conversationId;
}

function childMatchesKey(child, key, event) {
  if (!child || !key) return false;
  if (String(child.id) === String(key)) return true;
  if (child.conversation_id && String(child.conversation_id) === String(key)) return true;
  if (event && event.source_conversation_id && child.conversation_id) {
    return String(child.conversation_id) === String(event.source_conversation_id);
  }
  return false;
}

function actorImpact(activity) {
  return sumImpacts(
    [...(activity.hottest_files || []), ...(activity.verbose_shell || [])]
      .map((item) => item.impact)
      .filter(Boolean)
  );
}

function actorWasteSummary(session, events, options) {
  const activity = analyzeToolActivity(
    {
      ...session,
      events: events || [],
    },
    { workspaceRoot: options.workspaceRoot, boundImpacts: false }
  );
  const impact = actorImpact(activity);
  return {
    tool_calls: activity.total_tool_calls,
    tools: activity.tools,
    exploration: activity.exploration,
    grep_count: activity.grep_count,
    repeated_read_files: activity.repeated_read_files,
    hottest_files: activity.hottest_files.slice(0, 5),
    verbose_shell: activity.verbose_shell.slice(0, 5),
    write_repeats: activity.write_repeats,
    waste_signals: activity.waste_signals,
    largest_shell_output: activity.largest_shell_output,
    est_impact_tokens: impact ? impact.est_total_tokens || 0 : 0,
    est_impact_cost: impact ? impact.est_cost || 0 : 0,
    est_impact_cost_fmt: impact ? impact.est_cost_fmt || formatCost(impact.est_cost || 0) : null,
    impact: impact || null,
  };
}

/**
 * Keep the session-wide waste totals, and also split the same signals across
 * the parent and each subagent so a folded session still shows who re-read
 * files, ran noisy commands, or explored before writing.
 */
function attachActorWaste(session, subagents, options = {}) {
  if (!subagents || (!(subagents.children || []).length && !(subagents.subagent_tool_calls > 0))) {
    return subagents;
  }
  const conversationToChild = conversationChildMap(session);
  const parentEvents = [];
  const eventsByChild = new Map();

  for (const event of collapsePairedShellEvents(session.events || [])) {
    if (!isToolOrShellEvent(event)) continue;
    const key = eventChildKey(event, conversationToChild);
    if (!key) {
      parentEvents.push(event);
      continue;
    }
    const child = (subagents.children || []).find((row) => childMatchesKey(row, key, event));
    const bucket = child ? String(child.id) : String(key);
    if (!eventsByChild.has(bucket)) eventsByChild.set(bucket, []);
    eventsByChild.get(bucket).push(event);
  }

  subagents.parent = actorWasteSummary(session, parentEvents, options);
  for (const child of subagents.children || []) {
    const counted = child.tool_calls || 0;
    const events = eventsByChild.get(String(child.id)) || [];
    Object.assign(child, actorWasteSummary(session, events, options));
    if (!child.tool_calls && counted) child.tool_calls = counted;
  }
  return subagents;
}

function mergeImpacts(a, b) {
  if (!a) return b;
  if (!b) return a;
  const injected = (a.injected_tokens || 0) + (b.injected_tokens || 0);
  const replay = (a.est_replay_tokens || 0) + (b.est_replay_tokens || 0);
  const cost = roundMoneySum((a.est_cost || 0) + (b.est_cost || 0));
  const remainingTurns = Math.max(
    a.remaining_turns || a.remaining_steps || 0,
    b.remaining_turns || b.remaining_steps || 0
  );
  return {
    injected_tokens: injected,
    remaining_turns: remainingTurns,
    remaining_steps: remainingTurns,
    est_replay_tokens: replay,
    est_total_tokens: injected + replay,
    est_cost: cost,
    est_cost_fmt: formatCost(cost),
    note: a.note || b.note,
  };
}

function roundMoneySum(value) {
  return Math.round(value * 1e6) / 1e6;
}

function detectWasteSignals(ctx) {
  const signals = [];

  const repeatedReads = ctx.hottestFiles.filter(
    (f) => !f.outside_repo && (f.repeated || f.read_count >= 3)
  );
  if (repeatedReads.length) {
    const top = repeatedReads[0];
    const impact = sumImpacts(repeatedReads.map((f) => f.impact).filter(Boolean));
    signals.push({
      type: 'repeated_reads',
      severity: top.read_count >= 5 ? 'high' : 'medium',
      message: `${repeatedReads.length} file(s) re-read multiple times (top: ${top.path} ×${top.read_count})${formatImpactSuffix(impact)}`,
      files: repeatedReads.slice(0, 5).map((f) => f.path),
      impact: impact || undefined,
    });
  }

  const largeShell = ctx.verboseShell.filter((s) => s.max_output_chars >= 5000);
  if (largeShell.length) {
    const impact = sumImpacts(largeShell.map((s) => s.impact).filter(Boolean));
    signals.push({
      type: 'large_shell_output',
      severity: largeShell[0].max_output_chars >= 50000 ? 'high' : 'medium',
      message: `${largeShell.length} shell command(s) inject ≥5KB into context (max ${largeShell[0].max_output_kb}KB)${formatImpactSuffix(impact)}`,
      commands: largeShell.slice(0, 5).map((s) => s.command),
      impact: impact || undefined,
    });
  }

  const grepCount = ctx.greps.length;
  if (grepCount >= 15) {
    signals.push({
      type: 'high_grep',
      severity: grepCount >= 30 ? 'high' : 'medium',
      message: `High Grep volume: ${grepCount} searches in one session`,
      count: grepCount,
    });
  }

  const writeRepeats = [...ctx.writes.entries()].filter(([, c]) => c >= 3);
  if (writeRepeats.length) {
    signals.push({
      type: 'repeated_writes',
      severity: 'medium',
      message: `${writeRepeats.length} file(s) written/edited ≥3 times`,
      files: writeRepeats.map(([p]) => p),
    });
  }

  const hadWrite = (ctx.firstWriteIndex ?? -1) >= 0;
  if (hadWrite && ctx.explorationBefore >= EXPLORATION_WASTE_MIN_CALLS) {
    signals.push({
      type: 'heavy_exploration',
      severity: ctx.explorationBefore >= 20 ? 'high' : 'medium',
      message: `${ctx.explorationBefore} Read/Grep calls happened before the first Write`,
      before_count: ctx.explorationBefore,
      before_pct: ctx.explorationBeforePct,
    });
  }

  signals.sort((a, b) => impactSortKey(b.impact) - impactSortKey(a.impact));
  return signals;
}

function sumImpacts(impacts) {
  if (!impacts.length) return null;
  return impacts.reduce((acc, cur) => mergeImpacts(acc, cur), null);
}

function summarizeForReport(analysis) {
  return {
    session_id: analysis.session_id,
    started_at: analysis.started_at,
    ended_at: analysis.ended_at,
    duration: analysis.duration,
    models: analysis.models,
    estimated_cost: analysis.estimated_cost,
    estimated_cost_fmt: analysis.estimated_cost_fmt,
    measured: Boolean(analysis.measured),
    input_tokens: analysis.metrics.input_tokens,
    uncached_input_tokens: analysis.metrics.uncached_input_tokens,
    cache_read_input_tokens: analysis.metrics.cache_read_input_tokens,
    cache_read_share_pct: analysis.metrics.cache_read_share_pct,
    output_tokens: analysis.metrics.output_tokens,
    total_tool_calls: analysis.total_tool_calls,
    tools: analysis.tools,
    waste_signals: analysis.waste_signals.map((s) => s.message),
    subagents: analysis.subagents || {
      started: 0,
      stopped: 0,
      parent_tool_calls: analysis.total_tool_calls || 0,
      subagent_tool_calls: 0,
      children: [],
    },
    subagent_cost_estimate: (analysis.subagents && analysis.subagents.cost_estimate) || null,
    cost_with_subagent_estimate: analysis.cost_with_subagent_estimate,
    cost_with_subagent_estimate_fmt: analysis.cost_with_subagent_estimate_fmt,
  };
}

function compareSessions(a, b) {
  const fields = [
    { key: 'estimated_cost', label: 'Estimated cost (USD)', fmt: (v) => formatCost(v) },
    { key: 'input_tokens', label: 'Input tokens', path: 'metrics.input_tokens' },
    { key: 'uncached_input', label: 'Uncached input tokens', path: 'metrics.uncached_input_tokens' },
    { key: 'cache_read', label: 'Cache-read tokens', path: 'metrics.cache_read_input_tokens' },
    { key: 'cache_share', label: 'Cache-read share %', path: 'metrics.cache_read_share_pct' },
    { key: 'output_tokens', label: 'Output tokens', path: 'metrics.output_tokens' },
    { key: 'total_tool_calls', label: 'Total tool calls' },
    { key: 'reads', label: 'Read calls', path: 'tools.Read' },
    { key: 'greps', label: 'Grep calls', path: 'tools.Grep' },
    { key: 'writes', label: 'Write calls', path: 'tools.Write' },
    { key: 'shells', label: 'Shell calls', path: 'tools.Shell' },
    { key: 'exploration_before', label: 'Exploration before first Write', path: 'exploration.before_first_write' },
    { key: 'largest_shell', label: 'Largest shell output (chars)', path: 'largest_shell_output' },
    { key: 'duration_ms', label: 'Duration (ms)' },
    { key: 'subagents_started', label: 'Subagents started', path: 'subagents.started' },
    { key: 'parent_tool_calls', label: 'Parent tool calls', path: 'subagents.parent_tool_calls' },
    { key: 'subagent_tool_calls', label: 'Subagent tool calls', path: 'subagents.subagent_tool_calls' },
  ];

  const usedSubagents = [a, b].some((analysis) => {
    const sub = analysis.subagents || {};
    return (sub.started || 0) > 0 || (sub.children || []).length > 0 || (sub.subagent_tool_calls || 0) > 0;
  });
  const labeledEstimate = [a, b].some((analysis) => {
    const estimate = analysis.subagents && analysis.subagents.cost_estimate;
    return Boolean(estimate && (estimate.available || (estimate.children_unavailable || 0) > 0));
  });
  if (usedSubagents) {
    fields.push(
      {
        key: 'subagent_cost_estimate',
        label: 'Subagent cost estimate (USD)',
        path: 'subagents.cost_estimate.estimated_cost',
        fmt: (v) => formatCost(v),
        estimate: true,
      },
      {
        key: 'subagent_input_estimate',
        label: 'Subagent input tokens (estimate)',
        path: 'subagents.cost_estimate.input_tokens',
        estimate: true,
      },
      {
        key: 'cost_with_subagent_estimate',
        label: 'Cost with subagent estimate (USD)',
        path: 'cost_with_subagent_estimate',
        fmt: (v) => formatCost(v),
        estimate: true,
      }
    );
  }

  function get(obj, field) {
    if (field.path) {
      return field.path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj) ?? 0;
    }
    return obj[field.key] ?? 0;
  }

  const rows = fields.map((field) => {
    const av = Number(get(a, field)) || 0;
    const bv = Number(get(b, field)) || 0;
    const delta = bv - av;
    const pct = av === 0 ? (bv === 0 ? 0 : 100) : Math.round((delta / av) * 1000) / 10;
    const costLike = field.fmt && (field.key === 'estimated_cost' || field.estimate);
    return {
      metric: field.label,
      a: formatCompareField(field, a, av),
      b: formatCompareField(field, b, bv),
      a_raw: av,
      b_raw: bv,
      delta: costLike ? formatCost(delta) : delta,
      delta_raw: delta,
      pct_change: pct,
      estimate: Boolean(field.estimate),
    };
  });

  return {
    session_a: a.session_id,
    session_b: b.session_id,
    models_a: a.models,
    models_b: b.models,
    subagents_a: a.subagents || null,
    subagents_b: b.subagents || null,
    subagent_cost_estimate_a: (a.subagents && a.subagents.cost_estimate) || null,
    subagent_cost_estimate_b: (b.subagents && b.subagents.cost_estimate) || null,
    estimate_note: labeledEstimate
      ? (a.subagents && a.subagents.cost_estimate && a.subagents.cost_estimate.note) ||
        (b.subagents && b.subagents.cost_estimate && b.subagents.cost_estimate.note) ||
        null
      : null,
    rows,
    turn_source_a: a.turn_source || null,
    turn_source_b: b.turn_source || null,
    turn_warning: compareTurnWarning(a, b),
    subagent_warning: compareSubagentWarning(a, b),
  };
}

function compareTurnWarning(a, b) {
  const sides = [];
  if (turnsAreEstimated(a && a.turn_source)) sides.push('A');
  if (turnsAreEstimated(b && b.turn_source)) sides.push('B');
  if (!sides.length) return null;
  const measured = [a, b].some((analysis) => sessionUsedSubagents(analysis))
    ? 'Parent token totals stay measured, but they exclude subagent usage.'
    : 'Cost and tokens are the reliable comparison metric.';
  return (
    `Turn counts on ${sides.join(' and ')} are estimated` +
    ` (${sides.map((side) => `${side}: ${turnSourceLabel((side === 'A' ? a : b).turn_source)}`).join('; ')}). ` +
    measured
  );
}

function sessionUsedSubagents(analysis) {
  const sub = (analysis && analysis.subagents) || {};
  return (sub.started || 0) > 0 || (sub.children || []).length > 0 || (sub.subagent_tool_calls || 0) > 0;
}

function compareSubagentWarning(a, b) {
  if (!sessionUsedSubagents(a) && !sessionUsedSubagents(b)) return null;
  return (
    'Measured cost and tokens are parent-only. Cursor does not add subagent usage to those totals, ' +
    'so a session that explores in a subagent can look cheaper than it was. ' +
    'Compare the "Cost with subagent estimate" row. That row adds a transcript estimate, not billed subagent tokens.'
  );
}

function formatCompareField(field, analysis, value) {
  if (field.estimate) {
    if (field.key === 'cost_with_subagent_estimate') {
      if (!analysis.measured) return 'unmeasured';
      const estimate = analysis.subagents && analysis.subagents.cost_estimate;
      if (estimate && estimate.available) return `est. ${formatCost(value)}`;
      return formatCost(value);
    }
    const estimate = analysis.subagents && analysis.subagents.cost_estimate;
    if (!estimate || !estimate.available) {
      return estimate && (estimate.children_unavailable || 0) > 0 ? 'unavailable' : '—';
    }
    if (field.fmt) return `est. ${field.fmt(value)}`;
    return value;
  }
  return field.fmt ? field.fmt(value) : value;
}

function formatHotFile(file) {
  const kind = file.kind || classifyAuditPath(file.path);
  const tokens = file.file_tokens ? `, ~${file.file_tokens} tokens` : '';
  return `"${file.path}" [${kind}${tokens}]`;
}

function experimentForHotFiles(hotFiles) {
  const kinds = new Set((hotFiles || []).map((file) => file.kind || classifyAuditPath(file.path)));
  const parts = ['Classify each re-read first. Count Read only.'];
  if ([...kinds].some((kind) => IGNORE_KINDS.has(kind))) {
    parts.push('Ignore lockfiles, generated files, and migration metadata; never split them.');
  }
  if (kinds.has('contract')) {
    parts.push('For contracts, use Grep/jq or offset reads; confirm before ignoring.');
  }
  if (kinds.has('docs')) {
    parts.push('For long docs, prefer offset reads.');
  }
  if (kinds.has('source')) {
    parts.push('Re-read source only after it changed. Split only named source files after confirmation.');
  }
  if ([...kinds].some((kind) => kind === 'test' || kind === 'mock' || kind === 'integration')) {
    parts.push('Treat tests, mocks, and integration files separately from production source.');
  }
  if (!kinds.has('source') && ![...kinds].some((kind) => kind === 'test' || kind === 'mock' || kind === 'integration')) {
    parts.push('Re-read a file only after it changed or when a different region is needed.');
  }
  parts.push('Do not chase an audit score.');
  parts.push('After any change, re-run a comparable task and verify the measured delta with `tokenprof compare`.');
  return parts.join(' ');
}

function adviseFromSessions(analyses) {
  if (!analyses.length) {
    return { bottlenecks: [], message: 'No sessions found. Run an agent session with tokenprof hooks installed.' };
  }

  const n = analyses.length;
  const totals = {
    explorationBefore: 0,
    heavyExplorationSessions: 0,
    largeShellSessions: 0,
    maxShell: 0,
    shellImpact: null,
    repeatedReadFiles: new Map(),
    explorationSessionIds: [],
    largeShellSessionIds: [],
    largePromptSessionIds: [],
    highGrepSessionIds: [],
    allSessionIds: [],
    cacheReadShare: 0,
    totalCost: 0,
    totalInput: 0,
    totalUncached: 0,
    totalCacheRead: 0,
    totalCalls: 0,
    grepTotal: 0,
    highGrepSessions: 0,
    promptPerTurnSum: 0,
    promptPerTurnCount: 0,
    promptTurnSum: 0,
    measuredSessions: 0,
    promptImpact: null,
    promptModel: null,
  };

  for (const a of analyses) {
    const sessionId = a.session_id || null;
    if (sessionId) totals.allSessionIds.push(sessionId);
    totals.explorationBefore += a.exploration.before_first_write || 0;
    totals.totalCost += a.estimated_cost || 0;
    totals.totalInput += a.metrics.input_tokens || 0;
    totals.totalUncached += a.metrics.uncached_input_tokens || 0;
    totals.totalCacheRead += a.metrics.cache_read_input_tokens || 0;
    totals.totalCalls += a.total_tool_calls || 0;
    totals.grepTotal += a.grep_count || 0;
    if (
      sessionHadWrite(a) &&
      (a.exploration.before_first_write || 0) >= EXPLORATION_WASTE_MIN_CALLS
    ) {
      totals.heavyExplorationSessions += 1;
      if (sessionId) totals.explorationSessionIds.push(sessionId);
    }
    if (a.measured) totals.measuredSessions += 1;
    const promptStats = promptTokenStats(a);
    const perTurn = a.input_tokens_per_turn || (promptStats.reliable ? promptStats.tokens_per_turn : 0);
    if (perTurn > 0) {
      totals.promptPerTurnSum += perTurn;
      totals.promptPerTurnCount += 1;
      totals.promptTurnSum += promptStats.turns || a.prompt_turns || a.total_llm_turns || 0;
      if (!totals.promptModel) {
        totals.promptModel = (a.models && a.models[0]) || a.metrics?.model || null;
      }
      if (perTurn >= LARGE_PROMPT_TOKENS_PER_TURN && sessionId) {
        totals.largePromptSessionIds.push(sessionId);
      }
    }
    if (a.grep_count >= 15) {
      totals.highGrepSessions += 1;
      if (sessionId) totals.highGrepSessionIds.push(sessionId);
    }
    if (a.largest_shell_output >= 5000) {
      totals.largeShellSessions += 1;
      totals.maxShell = Math.max(totals.maxShell, a.largest_shell_output);
      if (sessionId) totals.largeShellSessionIds.push(sessionId);
      for (const sh of a.verbose_shell || []) {
        if (sh.max_output_chars >= 5000 && sh.impact) {
          totals.shellImpact = mergeImpacts(totals.shellImpact, sh.impact);
        }
      }
    }
    for (const f of a.hottest_files) {
      if (f.outside_repo) continue;
      if (f.read_count >= 2) {
        const cur = totals.repeatedReadFiles.get(f.path) || {
          path: f.path,
          sessions: 0,
          reads: 0,
          impact: null,
          session_ids: [],
          file_tokens: f.file_tokens || null,
          kind: classifyAuditPath(f.path),
        };
        cur.sessions += 1;
        cur.reads += f.read_count;
        if (f.file_tokens) cur.file_tokens = Math.max(cur.file_tokens || 0, f.file_tokens);
        if (sessionId && !cur.session_ids.includes(sessionId)) {
          cur.session_ids.push(sessionId);
        }
        if (f.impact) cur.impact = mergeImpacts(cur.impact, f.impact);
        totals.repeatedReadFiles.set(f.path, cur);
      }
    }
  }

  function sessionIdsOrAll(ids) {
    return ids.length ? ids : totals.allSessionIds.slice();
  }

  const avgExplorationBefore = Math.round((totals.explorationBefore / n) * 10) / 10;
  const avgPromptPerTurn = totals.promptPerTurnCount
    ? Math.round(totals.promptPerTurnSum / totals.promptPerTurnCount)
    : 0;
  // True cache-hit rate from per-session billable splits (handles inclusive Cursor input).
  const cacheShare =
    totals.totalUncached + totals.totalCacheRead > 0
      ? Math.round((totals.totalCacheRead / (totals.totalUncached + totals.totalCacheRead)) * 1000) / 10
      : 0;

  const candidates = [];

  if (totals.heavyExplorationSessions >= Math.max(1, Math.ceil(n * 0.3))) {
    candidates.push({
      score: 35 + avgExplorationBefore,
      impact: null,
      title: 'Heavy pre-write exploration',
      evidence: `Across ${n} session(s), ${totals.heavyExplorationSessions} session(s) ran ≥${EXPLORATION_WASTE_MIN_CALLS} Read/Grep calls before the first Write (avg ${avgExplorationBefore} exploration calls). A high pre-write percentage alone is normal.`,
      experiment:
        'Start from the files named by the task, their spec, and direct callers, then expand when types or contracts require it. Re-run and compare with `tokenprof compare`.',
      session_ids: sessionIdsOrAll(totals.explorationSessionIds),
    });
  }

  if (totals.largeShellSessions >= Math.max(1, Math.ceil(n * 0.3))) {
    candidates.push({
      score: 50 + totals.maxShell / 1000,
      impact: totals.shellImpact,
      title: 'Noisy shell output flooding context',
      evidence: `${totals.largeShellSessions}/${n} session(s) had shell outputs ≥5KB (largest ${Math.round(totals.maxShell / 1024)}KB)${formatImpactSuffix(totals.shellImpact)}.`,
      experiment:
        'The measured sessions already recorded large shell outputs. Quiet the command that produced them, then re-run a comparable task and check the delta with `tokenprof compare`.',
      session_ids: sessionIdsOrAll(totals.largeShellSessionIds),
    });
  }

  const hotFiles = [...totals.repeatedReadFiles.values()]
    .filter((f) => f.sessions >= 2 || f.reads >= 5)
    .sort((a, b) => {
      const impactDelta = impactSortKey(b.impact) - impactSortKey(a.impact);
      if (impactDelta !== 0) return impactDelta;
      return b.reads - a.reads;
    });

  if (hotFiles.length) {
    const top = hotFiles[0];
    const combinedImpact = sumImpacts(hotFiles.map((file) => file.impact).filter(Boolean));
    const byCount = [...hotFiles].sort((a, b) => b.reads - a.reads || b.sessions - a.sessions)[0];
    const countNote =
      byCount && byCount.path !== top.path
        ? ` Hottest by read count: "${byCount.path}" [${byCount.kind || classifyAuditPath(byCount.path)}] ×${byCount.reads}.`
        : '';
    candidates.push({
      score: 40 + top.reads,
      impact: combinedImpact || top.impact,
      title: 'Hot files repeatedly re-read',
      evidence: `${formatHotFile(top)} was read ${top.reads} times across ${top.sessions} session(s) and has the highest estimated re-read impact. ${hotFiles.length} hot file(s) detected${formatImpactSuffix(combinedImpact || top.impact)}.${countNote}`,
      experiment: experimentForHotFiles(hotFiles),
      session_ids: sessionIdsOrAll(top.session_ids || []),
    });
  }

  if (avgPromptPerTurn >= LARGE_PROMPT_TOKENS_PER_TURN) {
    const measuredLabel = totals.promptPerTurnCount || totals.measuredSessions || n;
    const promptTurns = totals.promptTurnSum || totals.promptPerTurnCount;
    const promptImpact = estimatePromptVolumeImpact({
      tokensPerTurn: avgPromptPerTurn,
      turns: promptTurns,
      floorTokens: LARGE_PROMPT_TOKENS_PER_TURN,
      model: totals.promptModel,
    });
    candidates.push({
      score: 80 + avgPromptPerTurn / 1000,
      impact: promptImpact,
      title: 'Large prompt volume per turn',
      evidence: `Average input is ${avgPromptPerTurn} tokens per LLM turn across ${measuredLabel} measured session(s). Cache-hit rate is ${cacheShare}% — higher is better, and it does not cancel a large baseline prompt. Estimated spend ${formatCost(totals.totalCost)}.`,
      experiment:
        'Measured input tokens per turn are high. Inspect the session with `tokenprof inspect` to see whether history, tool output, or always-on files dominate. Change one lever, re-run a comparable task, and verify the delta with `tokenprof compare`.',
      session_ids: sessionIdsOrAll(totals.largePromptSessionIds),
    });
  }

  if (totals.highGrepSessions >= Math.max(1, Math.ceil(n * 0.3))) {
    candidates.push({
      score: 30 + totals.grepTotal / n,
      impact: null,
      title: 'Search-heavy sessions',
      evidence: `${totals.highGrepSessions}/${n} session(s) ran ≥15 Greps (avg ${Math.round(totals.grepTotal / n)} Greps/session).`,
      experiment:
        'The measured sessions ran many Grep calls. After a comparable re-run, check whether Grep count and cost moved with `tokenprof compare`.',
      session_ids: sessionIdsOrAll(totals.highGrepSessionIds),
    });
  }

  candidates.sort((a, b) => {
    const impactDelta = impactSortKey(b.impact) - impactSortKey(a.impact);
    if (impactDelta !== 0) return impactDelta;
    return b.score - a.score;
  });
  const bottlenecks = candidates.slice(0, 4).map(({ title, evidence, experiment, impact, session_ids }, i) => ({
    rank: i + 1,
    title,
    evidence,
    experiment,
    session_ids: session_ids || [],
    ...(impact ? { impact } : {}),
  }));

  if (!bottlenecks.length) {
    bottlenecks.push({
      rank: 1,
      title: NO_WASTE_TITLE,
      evidence: `${n} session(s) look relatively efficient (avg ${avgExplorationBefore} Read/Grep calls before first Write, cache-hit ${cacheShare}%, total estimated cost ${formatCost(totals.totalCost)}).`,
      experiment:
        'Measured sessions look relatively efficient. Capture more sessions, and use `tokenprof compare` before treating any workflow change as an improvement.',
      session_ids: totals.allSessionIds.slice(),
    });
  }

  return {
    sessions_analyzed: n,
    total_estimated_cost: totals.totalCost,
    cache_read_share_pct: cacheShare,
    avg_input_tokens_per_turn: avgPromptPerTurn,
    measured_sessions: totals.measuredSessions,
    bottlenecks,
  };
}

module.exports = {
  analyzeSession,
  summarizeForReport,
  compareSessions,
  adviseFromSessions,
  collectTokenMetrics,
  metricSourceEvents,
  toolCategory,
  durationMs,
  formatDuration,
  detectWasteSignals,
  mergeImpacts,
  pathIsOutsideRepo,
  inputTokensPerTurn,
  sessionHadWrite,
  EXPLORATION_WASTE_MIN_CALLS,
  LARGE_PROMPT_TOKENS_PER_TURN,
  MAX_PLAUSIBLE_PROMPT_TOKENS,
  MAX_TOOLS_PER_TURN,
  NO_WASTE_TITLE,
  promptTokenStats,
  resolvePromptTurnCount,
  WRITE_TOOLS,
  READ_TOOLS,
  GREP_TOOLS,
  SHELL_TOOLS,
};
