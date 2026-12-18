'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { lookupPricing, roundMoney, formatCost } = require('./pricing');

/** Rough chars→tokens heuristic used for local size-based estimates. */
const CHARS_PER_TOKEN = 4;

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

/**
 * Estimate cost of injecting `injectedTokens` once at uncached input rate,
 * then replaying them as cache-reads for each remaining step in the session.
 */
function estimateContextReplayImpact({ injectedTokens, remainingSteps, model }) {
  const tokens = Math.max(0, Math.round(Number(injectedTokens) || 0));
  const steps = Math.max(0, Math.round(Number(remainingSteps) || 0));
  if (tokens <= 0) return null;

  const pricing = lookupPricing(model);
  const replayTokens = tokens * steps;
  const totalTokens = tokens + replayTokens;
  const cost =
    (tokens * pricing.input) / 1e6 + (replayTokens * pricing.cacheRead) / 1e6;

  return {
    injected_tokens: tokens,
    remaining_steps: steps,
    est_replay_tokens: replayTokens,
    est_total_tokens: totalTokens,
    est_cost: roundMoney(cost),
    est_cost_fmt: formatCost(roundMoney(cost)),
    pricing_match: pricing.match,
    note: 'est. — initial injection at uncached input rate; replay at cache-read rate',
  };
}

/**
 * Extra tokens from redundant file reads: (reads - 1) × file_tokens,
 * plus cumulative cache-read replay across remaining steps after the first
 * redundant read when step info is available.
 */
function estimateRereadImpact({
  readCount,
  fileTokens,
  remainingStepsAfterFirstExtra = 0,
  model,
}) {
  const reads = Math.max(0, Math.round(Number(readCount) || 0));
  const tokensPerRead = Math.max(0, Math.round(Number(fileTokens) || 0));
  if (reads < 2 || tokensPerRead <= 0) return null;

  const extraReads = reads - 1;
  const extraTokens = extraReads * tokensPerRead;
  const steps = Math.max(0, Math.round(Number(remainingStepsAfterFirstExtra) || 0));

  const pricing = lookupPricing(model);
  // First extra read: charged once as uncached; each subsequent session step may
  // replay the accumulated extra context as cache-read.
  const replayTokens = extraTokens * steps;
  const cost =
    (extraTokens * pricing.input) / 1e6 + (replayTokens * pricing.cacheRead) / 1e6;

  return {
    read_count: reads,
    extra_reads: extraReads,
    file_tokens: tokensPerRead,
    injected_tokens: extraTokens,
    remaining_steps: steps,
    est_replay_tokens: replayTokens,
    est_total_tokens: extraTokens + replayTokens,
    est_cost: roundMoney(cost),
    est_cost_fmt: formatCost(roundMoney(cost)),
    pricing_match: pricing.match,
    note: 'est. — redundant reads at uncached input rate; replay at cache-read rate',
  };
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
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function impactSortKey(impact) {
  if (!impact || impact.est_cost == null) return -1;
  return Number(impact.est_cost) || 0;
}

module.exports = {
  CHARS_PER_TOKEN,
  charsToTokens,
  resolveLocalFileChars,
  recordedReadChars,
  estimateContextReplayImpact,
  estimateRereadImpact,
  formatImpactSuffix,
  formatTokenCount,
  impactSortKey,
};
