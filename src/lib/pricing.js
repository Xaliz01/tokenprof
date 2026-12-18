'use strict';

/**
 * Built-in model pricing (USD per 1M tokens).
 * Extensible: unknown models fall back to a conservative default.
 *
 * Keys are lowercase substrings matched against the model id/name.
 * More specific entries should appear before broader ones.
 */
const MODEL_PRICING = [
  // Claude
  { match: 'claude-opus-4', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: 'claude-4-opus', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: 'claude-opus', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: 'claude-sonnet-4', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: 'claude-4-sonnet', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: 'claude-sonnet', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: 'claude-haiku', input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  { match: 'claude-3-5-sonnet', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: 'claude-3-opus', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: 'claude-3-haiku', input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },
  { match: 'claude', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },

  // GPT / OpenAI
  { match: 'gpt-5', input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  { match: 'o3', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  { match: 'o1', input: 15, output: 60, cacheRead: 7.5, cacheWrite: 15 },
  { match: 'gpt-4o-mini', input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  { match: 'gpt-4o', input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  { match: 'gpt-4.1-mini', input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  { match: 'gpt-4.1', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  { match: 'gpt-4-turbo', input: 10, output: 30, cacheRead: 5, cacheWrite: 10 },
  { match: 'gpt-4', input: 30, output: 60, cacheRead: 15, cacheWrite: 30 },
  { match: 'gpt-3.5', input: 0.5, output: 1.5, cacheRead: 0.25, cacheWrite: 0.5 },

  // Gemini
  { match: 'gemini-2.5-pro', input: 1.25, output: 10, cacheRead: 0.315, cacheWrite: 1.25 },
  { match: 'gemini-2.5-flash', input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 },
  { match: 'gemini-2.0-flash', input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  { match: 'gemini-1.5-pro', input: 1.25, output: 5, cacheRead: 0.315, cacheWrite: 1.25 },
  { match: 'gemini-1.5-flash', input: 0.075, output: 0.3, cacheRead: 0.01875, cacheWrite: 0.075 },
  { match: 'gemini', input: 0.5, output: 2, cacheRead: 0.125, cacheWrite: 0.5 },

  // Grok / xAI
  { match: 'grok-4', input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  { match: 'grok-3', input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  { match: 'grok-2', input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2 },
  { match: 'grok', input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },

  // Composer / Cursor-branded (generic fallback tier)
  { match: 'composer', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
];

const DEFAULT_PRICING = {
  match: 'default',
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
};

function normalizeModelId(model) {
  if (!model) return '';
  return String(model).toLowerCase().trim();
}

function lookupPricing(model) {
  const id = normalizeModelId(model);
  if (!id) return { ...DEFAULT_PRICING };

  for (const entry of MODEL_PRICING) {
    if (id.includes(entry.match)) {
      return { ...entry };
    }
  }

  return { ...DEFAULT_PRICING };
}

/**
 * Split raw token counters into billable buckets.
 *
 * Cursor's stop hook reports `input_tokens` inclusive of cache-read (and often
 * cache-write) tokens. Charging the full `input_tokens` at the uncached input
 * price *and* charging `cache_read_input_tokens` again double-counts.
 *
 * Heuristic (works retroactively on recorded JSONL):
 * - When `input_tokens >= cache_read_input_tokens` and cache-read > 0, treat
 *   input as inclusive: uncached = max(0, input - cache_read - cache_write).
 * - Otherwise treat counters as additive (separate uncached + cache fields).
 */
function resolveBillableTokens(metrics = {}) {
  const input = Number(metrics.input_tokens) || 0;
  const output = Number(metrics.output_tokens) || 0;
  const cacheRead = Number(metrics.cache_read_input_tokens) || 0;
  const cacheWrite = Number(metrics.cache_creation_input_tokens) || 0;

  const inputInclusiveOfCache = cacheRead > 0 && input >= cacheRead;
  const uncachedInput = inputInclusiveOfCache
    ? Math.max(0, input - cacheRead - cacheWrite)
    : input;

  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    uncached_input_tokens: uncachedInput,
    input_inclusive_of_cache: inputInclusiveOfCache,
  };
}

/**
 * Cache-read share of prompt tokens (true cache-hit rate when input is inclusive).
 * Uses uncached + cache-read as the denominator (excludes output / pure cache-write).
 */
function cacheReadSharePercent(metrics = {}) {
  const billed = resolveBillableTokens(metrics);
  const denom = billed.uncached_input_tokens + billed.cache_read_input_tokens;
  if (denom <= 0) return 0;
  return Math.round((billed.cache_read_input_tokens / denom) * 1000) / 10;
}

/**
 * Estimate cost in USD from token metrics and optional model id.
 * Avoids double-counting when input_tokens already includes cache tokens.
 */
function estimateCost(metrics = {}, model) {
  const pricing = lookupPricing(model);
  const billed = resolveBillableTokens(metrics);

  const cost =
    (billed.uncached_input_tokens * pricing.input) / 1e6 +
    (billed.output_tokens * pricing.output) / 1e6 +
    (billed.cache_read_input_tokens * pricing.cacheRead) / 1e6 +
    (billed.cache_creation_input_tokens * pricing.cacheWrite) / 1e6;

  return roundMoney(cost);
}

function roundMoney(value) {
  return Math.round(value * 1e6) / 1e6;
}

function formatCost(usd) {
  if (usd == null || Number.isNaN(usd)) return '$0.000000';
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (abs < 0.01) return `${sign}$${abs.toFixed(6)}`;
  return `${sign}$${abs.toFixed(4)}`;
}

module.exports = {
  MODEL_PRICING,
  DEFAULT_PRICING,
  lookupPricing,
  resolveBillableTokens,
  cacheReadSharePercent,
  estimateCost,
  formatCost,
  roundMoney,
};
