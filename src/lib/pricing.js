'use strict';

/**
 * Built-in model pricing (USD per 1M tokens).
 * Extensible: unknown models fall back to a conservative default.
 *
 * Keys are lowercase substrings matched against the normalized model id/name.
 * More specific entries should appear before broader ones.
 *
 * Current Cursor / Grok Build list prices (standard speed, short context).
 * Fast, 500k, and legacy ids keep their own rows so a broad family match
 * cannot reprice a current model at an older rate.
 */
const MODEL_PRICING = [
  // Grok 4.7 (Cursor / Grok Build). Fast and 500k before the base id.
  { match: 'grok-4.7-500k-fast', input: 6, output: 18, cacheRead: 1.5, cacheWrite: 6 },
  { match: 'grok-4.7-fast', input: 4, output: 12, cacheRead: 1, cacheWrite: 4 },
  { match: 'grok-4.7-500k', input: 4, output: 12, cacheRead: 1, cacheWrite: 4 },
  { match: 'grok-4.7', input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
  { match: 'grok-4.6-fast', input: 4, output: 12, cacheRead: 1, cacheWrite: 4 },
  { match: 'grok-4.6', input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
  { match: 'grok-4.5-fast', input: 4, output: 18, cacheRead: 1, cacheWrite: 4 },
  { match: 'grok-4.5', input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
  { match: 'grok-4.3', input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 1.25 },

  // Composer
  { match: 'composer-2.5-fast', input: 3, output: 15, cacheRead: 0.5, cacheWrite: 3 },
  { match: 'composer-2.5', input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0.5 },
  { match: 'composer', input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0.5 },

  // Claude current families before the broad opus/sonnet/haiku fallbacks.
  { match: 'claude-fable-5.2', input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  { match: 'claude-fable-5.1', input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  { match: 'claude-fable-5', input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  { match: 'claude-fable', input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  { match: 'claude-opus-5.6', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  { match: 'claude-opus-5.5', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  { match: 'claude-opus-5', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-sonnet-5.6', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: 'claude-sonnet-5.5', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: 'claude-sonnet-5', input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  { match: 'claude-haiku-5.5', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  { match: 'claude-opus-4.8', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-opus-4.7', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-opus-4.6', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-opus-4.5', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-4.5-opus', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-4.6-opus', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-4.7-opus', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: 'claude-haiku-4.5', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  { match: 'claude-4.5-haiku', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },

  // Claude legacy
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

  // GPT / OpenAI — specific ids before gpt-5 / gpt-4.
  { match: 'gpt-6.3-astra', input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  { match: 'gpt-6.2-astra', input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  { match: 'gpt-6.2-sol', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: 'gpt-6.1-terra', input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  { match: 'gpt-6.1-sol', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: 'gpt-6-astra', input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  { match: 'gpt-6-luna', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  { match: 'gpt-6-sol', input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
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

  // Gemini — specific ids before the family fallback.
  { match: 'gemini-4-neon', input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3 },
  { match: 'gemini-4-argon', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
  { match: 'gemini-4-carbon', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
  { match: 'gemini-4-hydrogen', input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  { match: 'gemini-helium', input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  { match: 'gemini-3.8-flash', input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
  { match: 'gemini-3.1-pro', input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  { match: 'gemini-2.5-pro', input: 1.25, output: 10, cacheRead: 0.315, cacheWrite: 1.25 },
  { match: 'gemini-2.5-flash', input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 },
  { match: 'gemini-2.0-flash', input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  { match: 'gemini-1.5-pro', input: 1.25, output: 5, cacheRead: 0.315, cacheWrite: 1.25 },
  { match: 'gemini-1.5-flash', input: 0.075, output: 0.3, cacheRead: 0.01875, cacheWrite: 0.075 },
  { match: 'gemini', input: 0.5, output: 2, cacheRead: 0.125, cacheWrite: 0.5 },

  // Grok / xAI legacy, after the 4.5+ rows.
  { match: 'grok-4', input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  { match: 'grok-3', input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  { match: 'grok-2', input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2 },
  { match: 'grok', input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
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
  return String(model)
    .toLowerCase()
    .trim()
    .replace(/[()]/g, ' ')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
}

function matchKeys(value) {
  const id = String(value || '');
  const dashed = id.replace(/\./g, '-');
  return dashed === id ? [id] : [id, dashed];
}

let pricingOverrides = {};

function setPricingOverrides(overrides) {
  pricingOverrides = overrides && typeof overrides === 'object' ? overrides : {};
}

function overrideFor(modelId) {
  if (!modelId || !pricingOverrides || typeof pricingOverrides !== 'object') return null;
  const keys = matchKeys(normalizeModelId(modelId) || modelId);
  for (const [name, value] of Object.entries(pricingOverrides)) {
    if (!value || typeof value !== 'object') continue;
    const needles = matchKeys(normalizeModelId(name) || name);
    if (needles.some((needle) => keys.some((key) => key.includes(needle)))) {
      return {
        match: name,
        input: Number(value.input) || 0,
        output: Number(value.output) || 0,
        cacheRead: Number(value.cacheRead ?? value.cache_read) || 0,
        cacheWrite: Number(value.cacheWrite ?? value.cache_write) || 0,
      };
    }
  }
  return null;
}

function lookupPricing(model) {
  const id = normalizeModelId(model);
  const override = overrideFor(id || model);
  if (override) return override;
  if (!id) return { ...DEFAULT_PRICING };
  const keys = matchKeys(id);

  let best = null;
  let bestLen = -1;
  for (const entry of MODEL_PRICING) {
    const needles = matchKeys(entry.match);
    if (!needles.some((needle) => keys.some((key) => key.includes(needle)))) continue;
    const len = Math.max(...needles.map((needle) => needle.length));
    if (len > bestLen) {
      best = entry;
      bestLen = len;
    }
  }
  if (best) return { ...best };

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
  setPricingOverrides,
  resolveBillableTokens,
  cacheReadSharePercent,
  estimateCost,
  formatCost,
  roundMoney,
};
