'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { lookupPricing, roundMoney, formatCost } = require('./pricing');

/** Rough chars→tokens heuristic used for local size-based estimates. */
const CHARS_PER_TOKEN = 4;

/**
 * Consecutive tool calls within this gap (ms) are treated as one LLM turn.
 * Cursor commonly batches 4–6 parallel Read/Grep calls in a single turn.
 */
const TURN_GAP_MS = 2000;

/**
 * When timestamps are missing, assume this many tool calls per LLM turn
 * (conservative middle of Cursor's typical 4–6 parallel batch size).
 */
const FALLBACK_BATCH_FACTOR = 5;

function charsToTokens(chars) {
  const n = Number(chars) || 0;
  if (n <= 0) return 0;
  return Math.round(n / CHARS_PER_TOKEN);
}

/**
 * Resolve a local byte/char size for a read path when the event did not
 * record payload size. Returns null when size cannot be determined — never
 * fabricate a number.
 */
function resolveLocalFileChars(filePath, workspaceRoot, options = {}) {
  if (!filePath || typeof filePath !== 'string') return null;

  const candidates = [];
  if (path.isAbsolute(filePath)) {
    candidates.push(filePath);
  } else if (workspaceRoot) {
    candidates.push(path.resolve(workspaceRoot, filePath));
  } else {
    candidates.push(path.resolve(filePath));
  }

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      if (options.offset != null || options.limit != null) {
        // Sliced read: only estimate when we can cheaply derive a slice length.
        const sliceChars = estimateSliceChars(candidate, options.offset, options.limit, stat.size);
        if (sliceChars != null) return sliceChars;
        return null;
      }
      return stat.size;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Estimate slice char count from a local file without loading huge files whole.
 * Uses line-oriented offset/limit when present; returns null if unreliable.
 */
function estimateSliceChars(absPath, offset, limit, fileSize) {
  const off = offset == null ? null : Number(offset);
  const lim = limit == null ? null : Number(limit);
  if (off == null && lim == null) return fileSize;
  if (lim == null || lim <= 0) return null;
  // Cap read for estimation to avoid loading multi-MB files for a heuristic.
  if (fileSize > 2_000_000) return null;
  try {
    const text = fs.readFileSync(absPath, 'utf8');
    const lines = text.split(/\r?\n/);
    // Cursor/Read offsets are typically 1-based line numbers when present.
    const start = off == null || off <= 0 ? 0 : Math.max(0, off - 1);
    const slice = lines.slice(start, start + lim).join('\n');
    return slice.length;
  } catch {
    return null;
  }
}

/**
 * Pick a recorded size from a tool/read event when the adapter captured it.
 */
function recordedReadChars(event) {
  if (!event || typeof event !== 'object') return null;
  const candidates = [
    event.content_chars,
    event.output_chars,
    event.result_chars,
    event.bytes,
    event.byte_size,
    event.file_size,
    event.size,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function parseTimestampMs(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const parsed = Date.parse(String(ts));
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Group ordered tool-call timestamps into estimated LLM turns.
 *
 * Consecutive calls within `gapMs` of the previous call share a turn.
 * When all timestamps are missing, fall back to ceil(n / batchFactor) turns.
 *
 * @param {Array<string|number|null|undefined>} timestamps
 * @param {{ gapMs?: number, batchFactor?: number }} [options]
 * @returns {{ turnIndexByCall: number[], totalTurns: number, usedTimestamps: boolean, batchFactor?: number }}
 */
function groupToolCallsIntoTurns(timestamps, options = {}) {
  const gapMs = options.gapMs ?? TURN_GAP_MS;
  const batchFactor = options.batchFactor ?? FALLBACK_BATCH_FACTOR;
  const n = Array.isArray(timestamps) ? timestamps.length : 0;
  if (n === 0) {
    return { turnIndexByCall: [], totalTurns: 0, usedTimestamps: false };
  }

  const parsed = timestamps.map(parseTimestampMs);
  const anyKnown = parsed.some((t) => t != null);

  if (!anyKnown) {
    const turnIndexByCall = timestamps.map((_, i) => Math.floor(i / batchFactor));
    return {
      turnIndexByCall,
      totalTurns: Math.ceil(n / batchFactor),
      usedTimestamps: false,
      batchFactor,
    };
  }

  const turnIndexByCall = [];
  let turn = 0;
  let prevTs = parsed[0];
  for (let i = 0; i < n; i += 1) {
    const t = parsed[i];
    if (i > 0 && t != null && prevTs != null && t - prevTs > gapMs) {
      turn += 1;
    }
    turnIndexByCall.push(turn);
    if (t != null) prevTs = t;
  }

  return {
    turnIndexByCall,
    totalTurns: turn + 1,
    usedTimestamps: true,
  };
}

function remainingTurnsAfter(turnIndex, totalTurns) {
  const t = Math.max(0, Math.round(Number(turnIndex) || 0));
  const total = Math.max(0, Math.round(Number(totalTurns) || 0));
  return Math.max(0, total - t - 1);
}

/**
 * Estimate cost of injecting `injectedTokens` once at uncached input rate,
 * then replaying them as cache-reads for each remaining LLM turn.
 */
function estimateContextReplayImpact({ injectedTokens, remainingTurns, remainingSteps, model }) {
  const tokens = Math.max(0, Math.round(Number(injectedTokens) || 0));
  // Prefer remainingTurns; accept legacy remainingSteps as the same multiplier.
  const turns = Math.max(
    0,
    Math.round(Number(remainingTurns != null ? remainingTurns : remainingSteps) || 0)
  );
  if (tokens <= 0) return null;

  const pricing = lookupPricing(model);
  const replayTokens = tokens * turns;
  const totalTokens = tokens + replayTokens;
  const cost =
    (tokens * pricing.input) / 1e6 + (replayTokens * pricing.cacheRead) / 1e6;

  return {
    injected_tokens: tokens,
    remaining_turns: turns,
    remaining_steps: turns, // legacy alias (turns, not raw tool calls)
    est_replay_tokens: replayTokens,
    est_total_tokens: totalTokens,
    est_cost: roundMoney(cost),
    est_cost_fmt: formatCost(roundMoney(cost)),
    pricing_match: pricing.match,
    note: 'est. — initial injection at uncached input rate; replay at cache-read rate (per remaining LLM turn)',
  };
}

/**
 * Extra tokens from redundant file reads: (reads - 1) × file_tokens,
 * plus cumulative cache-read replay across remaining LLM turns after the first
 * redundant read when turn info is available.
 */
function estimateRereadImpact({
  readCount,
  fileTokens,
  remainingTurnsAfterFirstExtra,
  remainingStepsAfterFirstExtra,
  model,
}) {
  const reads = Math.max(0, Math.round(Number(readCount) || 0));
  const tokensPerRead = Math.max(0, Math.round(Number(fileTokens) || 0));
  if (reads < 2 || tokensPerRead <= 0) return null;

  const extraReads = reads - 1;
  const extraTokens = extraReads * tokensPerRead;
  const turns = Math.max(
    0,
    Math.round(
      Number(
        remainingTurnsAfterFirstExtra != null
          ? remainingTurnsAfterFirstExtra
          : remainingStepsAfterFirstExtra
      ) || 0
    )
  );

  const pricing = lookupPricing(model);
  // First extra read: charged once as uncached; each subsequent LLM turn may
  // replay the accumulated extra context as cache-read.
  const replayTokens = extraTokens * turns;
  const cost =
    (extraTokens * pricing.input) / 1e6 + (replayTokens * pricing.cacheRead) / 1e6;

  return {
    read_count: reads,
    extra_reads: extraReads,
    file_tokens: tokensPerRead,
    injected_tokens: extraTokens,
    remaining_turns: turns,
    remaining_steps: turns, // legacy alias
    est_replay_tokens: replayTokens,
    est_total_tokens: extraTokens + replayTokens,
    est_cost: roundMoney(cost),
    est_cost_fmt: formatCost(roundMoney(cost)),
    pricing_match: pricing.match,
    note: 'est. — redundant reads at uncached input rate; replay at cache-read rate (per remaining LLM turn)',
  };
}

/**
 * Cost of carrying prompt volume above `floorTokens` on every LLM turn.
 * The first turn is charged at the uncached input rate; later turns replay
 * at the cache-read rate.
 */
function estimatePromptVolumeImpact({ tokensPerTurn, turns, floorTokens, model }) {
  const perTurn = Math.max(0, Math.round(Number(tokensPerTurn) || 0));
  const turnCount = Math.max(0, Math.round(Number(turns) || 0));
  const floor = Math.max(0, Math.round(Number(floorTokens) || 0));
  const excess = Math.max(0, perTurn - floor);
  if (excess <= 0 || turnCount <= 0) return null;

  const pricing = lookupPricing(model);
  const replayTurns = Math.max(0, turnCount - 1);
  const replayTokens = excess * replayTurns;
  const cost =
    (excess * pricing.input) / 1e6 + (replayTokens * pricing.cacheRead) / 1e6;

  return {
    injected_tokens: excess,
    remaining_turns: replayTurns,
    remaining_steps: replayTurns,
    est_replay_tokens: replayTokens,
    est_total_tokens: excess * turnCount,
    est_cost: roundMoney(cost),
    est_cost_fmt: formatCost(roundMoney(cost)),
    pricing_match: pricing.match,
    note: 'est. — prompt tokens above the always-on floor, replayed on later LLM turns',
  };
}

/**
 * Build session-level caps from known token metrics.
 * Returns null-ish zeros when totals are unknown (no capping applied).
 */
function buildSessionCaps(metrics = {}) {
  const totalTokens = Number(metrics.input_tokens) || 0;
  const totalCost = Number(metrics.estimated_cost) || 0;
  const cacheReadTokens = Number(metrics.cache_read_input_tokens) || 0;
  return {
    totalTokens,
    totalCost,
    cacheReadTokens,
  };
}

function sessionCapsKnown(caps) {
  return Boolean(caps && (caps.totalTokens > 0 || caps.totalCost > 0 || caps.cacheReadTokens > 0));
}

/**
 * Cap a single impact so tokens/cost never exceed session totals when known.
 * Replay tokens are additionally capped by session cache_read.
 */
function capImpactToSession(impact, caps) {
  if (!impact || !sessionCapsKnown(caps)) return impact;

  let injected = Number(impact.injected_tokens) || 0;
  let replay = Number(impact.est_replay_tokens) || 0;
  let total = Number(impact.est_total_tokens) || injected + replay;
  let cost = Number(impact.est_cost) || 0;

  if (caps.cacheReadTokens > 0 && replay > caps.cacheReadTokens) {
    replay = caps.cacheReadTokens;
  }
  total = injected + replay;
  if (caps.totalTokens > 0 && total > caps.totalTokens) {
    // Prefer preserving injected; shrink replay first, then injected if needed.
    const maxTotal = caps.totalTokens;
    if (injected >= maxTotal) {
      injected = maxTotal;
      replay = 0;
    } else {
      replay = Math.max(0, maxTotal - injected);
    }
    total = injected + replay;
  }
  if (caps.totalCost > 0 && cost > caps.totalCost) {
    cost = caps.totalCost;
  }

  // If we shrank tokens, recompute cost from pricing when possible; else keep capped cost.
  let nextCost = cost;
  if (impact.pricing_match || injected !== impact.injected_tokens || replay !== impact.est_replay_tokens) {
    const pricing = lookupPricing(impact.pricing_match || null);
    // Prefer matching the model via pricing_match substring already on the impact.
    const modelHint = impact.pricing_match && impact.pricing_match !== 'default' ? impact.pricing_match : null;
    const p = modelHint ? lookupPricing(modelHint) : pricing;
    nextCost = roundMoney((injected * p.input) / 1e6 + (replay * p.cacheRead) / 1e6);
    if (caps.totalCost > 0 && nextCost > caps.totalCost) {
      nextCost = caps.totalCost;
    }
  }

  return {
    ...impact,
    injected_tokens: injected,
    est_replay_tokens: replay,
    est_total_tokens: total,
    est_cost: nextCost,
    est_cost_fmt: formatCost(nextCost),
    capped: true,
  };
}

/**
 * Scale an impact by a factor in (0, 1], preserving relative field ratios.
 */
function scaleImpact(impact, scale) {
  if (!impact || !(scale < 1)) return impact;
  const s = Math.max(0, Number(scale) || 0);
  if (s <= 0) {
    return {
      ...impact,
      injected_tokens: 0,
      est_replay_tokens: 0,
      est_total_tokens: 0,
      est_cost: 0,
      est_cost_fmt: formatCost(0),
      scaled: true,
    };
  }
  const injected = Math.round((Number(impact.injected_tokens) || 0) * s);
  const replay = Math.round((Number(impact.est_replay_tokens) || 0) * s);
  const cost = roundMoney((Number(impact.est_cost) || 0) * s);
  return {
    ...impact,
    injected_tokens: injected,
    est_replay_tokens: replay,
    est_total_tokens: injected + replay,
    est_cost: cost,
    est_cost_fmt: formatCost(cost),
    scaled: true,
  };
}

/**
 * Cap each impact to session totals, then proportionally scale the set so the
 * aggregate tokens/cost (and replay) never exceed session caps. Relative ranking
 * is preserved.
 *
 * @param {object[]} items - objects with an `impact` field (mutated in place)
 * @param {ReturnType<typeof buildSessionCaps>} caps
 * @param {string} [impactKey='impact']
 */
function boundImpactsToSession(items, caps, impactKey = 'impact') {
  if (!Array.isArray(items) || !items.length || !sessionCapsKnown(caps)) return items;

  for (const item of items) {
    if (item && item[impactKey]) {
      item[impactKey] = capImpactToSession(item[impactKey], caps);
    }
  }

  const withImpact = items.filter((item) => item && item[impactKey]);
  if (!withImpact.length) return items;

  let sumTokens = 0;
  let sumCost = 0;
  let sumReplay = 0;
  for (const item of withImpact) {
    const imp = item[impactKey];
    sumTokens += Number(imp.est_total_tokens) || 0;
    sumCost += Number(imp.est_cost) || 0;
    sumReplay += Number(imp.est_replay_tokens) || 0;
  }

  let scale = 1;
  if (caps.totalTokens > 0 && sumTokens > caps.totalTokens) {
    scale = Math.min(scale, caps.totalTokens / sumTokens);
  }
  if (caps.totalCost > 0 && sumCost > caps.totalCost) {
    scale = Math.min(scale, caps.totalCost / sumCost);
  }
  if (caps.cacheReadTokens > 0 && sumReplay > caps.cacheReadTokens) {
    scale = Math.min(scale, caps.cacheReadTokens / sumReplay);
  }

  if (scale < 1) {
    for (const item of withImpact) {
      item[impactKey] = scaleImpact(item[impactKey], scale);
    }
  }

  return items;
}

/**
 * Human-readable impact suffix for CLI / markdown (always prefixed with est.).
 */
function formatImpactSuffix(impact) {
  if (!impact) return '';
  const tokens = impact.est_total_tokens ?? impact.injected_tokens;
  const cost = impact.est_cost_fmt || formatCost(impact.est_cost);
  if (tokens == null || impact.est_cost == null) return '';
  return ` (est. ~${formatTokenCount(tokens)} tokens, est. ~${cost})`;
}

function formatTokenCount(n) {
  const v = Math.round(Number(n) || 0);
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (abs >= 100_000) return `${Math.round(v / 1000)}k`;
  if (abs >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function impactSortKey(impact) {
  if (!impact || impact.est_cost == null) return -1;
  return Number(impact.est_cost) || 0;
}

module.exports = {
  CHARS_PER_TOKEN,
  TURN_GAP_MS,
  FALLBACK_BATCH_FACTOR,
  charsToTokens,
  resolveLocalFileChars,
  recordedReadChars,
  groupToolCallsIntoTurns,
  remainingTurnsAfter,
  estimateContextReplayImpact,
  estimateRereadImpact,
  estimatePromptVolumeImpact,
  buildSessionCaps,
  capImpactToSession,
  scaleImpact,
  boundImpactsToSession,
  formatImpactSuffix,
  formatTokenCount,
  impactSortKey,
};
