'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');
const { lookupPricing, estimateCost, formatCost, roundMoney } = require('./pricing');

const MATCH_MARGIN_MS = 2 * 60 * 1000;

function usagePath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'usage.jsonl');
}

function normalizeHeader(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_/]+/g, ' ')
    .replace(/[^a-z0-9 ()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const source = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ',') {
      row.push(cell);
      cell = '';
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((value) => String(value).trim())) rows.push(row);
      row = [];
      continue;
    }
    cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((value) => String(value).trim())) rows.push(row);
  }
  return rows;
}

function headerIndex(headers, aliases) {
  const normalized = headers.map(normalizeHeader);
  for (const alias of aliases) {
    const index = normalized.indexOf(alias);
    if (index >= 0) return index;
  }
  for (let i = 0; i < normalized.length; i += 1) {
    if (aliases.some((alias) => normalized[i].includes(alias))) return i;
  }
  return -1;
}

function cellNumber(row, index) {
  if (index < 0 || row[index] == null || row[index] === '') return null;
  const raw = String(row[index]).replace(/,/g, '').trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function parseTimestamp(value) {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) {
    const numeric = Number(raw);
    const ms = numeric < 1e12 ? numeric * 1000 : numeric;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function modelExcluded(model, patterns) {
  const id = String(model || '').toLowerCase();
  return (patterns || []).some((pattern) => {
    const needle = String(pattern || '').trim().toLowerCase();
    if (!needle) return false;
    if (!needle.includes('*')) return id.includes(needle);
    const escaped = needle.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(id);
  });
}

function mapUsageRows(text, options = {}) {
  const table = parseCsv(text);
  if (table.length < 2) return [];
  const headers = table[0];
  const dateIdx = headerIndex(headers, ['date', 'timestamp', 'datetime', 'time', 'created at']);
  const modelIdx = headerIndex(headers, ['model', 'model name']);
  const totalIdx = headerIndex(headers, ['total tokens', 'tokens total', 'tokens', 'total']);
  const inputIdx = headerIndex(headers, ['input tokens', 'input']);
  const outputIdx = headerIndex(headers, ['output tokens', 'output']);
  const cacheReadIdx = headerIndex(headers, ['cache read', 'cache read tokens']);
  const cacheWriteIdx = headerIndex(headers, ['cache write', 'cache write tokens', 'input w cache write']);
  const kindIdx = headerIndex(headers, ['kind', 'included', 'type']);
  const rows = [];
  for (const raw of table.slice(1)) {
    const model = modelIdx >= 0 ? String(raw[modelIdx] || '').trim() : '';
    if (modelExcluded(model, options.excludeModels)) continue;
    const ts = dateIdx >= 0 ? parseTimestamp(raw[dateIdx]) : null;
    const input = cellNumber(raw, inputIdx);
    const output = cellNumber(raw, outputIdx);
    const cacheRead = cellNumber(raw, cacheReadIdx);
    const cacheWrite = cellNumber(raw, cacheWriteIdx);
    let total = cellNumber(raw, totalIdx);
    if (total == null) {
      const parts = [input, output, cacheRead, cacheWrite].filter((value) => value != null);
      total = parts.length ? parts.reduce((sum, value) => sum + value, 0) : null;
    }
    if (!ts || !model || total == null) continue;
    rows.push({
      ts,
      model,
      total_tokens: total,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      kind: kindIdx >= 0 ? String(raw[kindIdx] || '').trim() : '',
    });
  }
  return rows;
}

function rowKey(row) {
  return [row.ts, row.model, row.total_tokens, row.kind || ''].join('|');
}

function readUsageRows(workspaceRoot) {
  const file = usagePath(workspaceRoot);
  if (!workspaceRoot || !fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Skip a corrupt usage row.
    }
  }
  return rows;
}

function importUsageCsv(workspaceRoot, filePath, options = {}) {
  const text = fs.readFileSync(filePath, 'utf8');
  const incoming = mapUsageRows(text, options);
  const existing = readUsageRows(workspaceRoot);
  const seen = new Set(existing.map(rowKey));
  const added = [];
  for (const row of incoming) {
    const key = rowKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(row);
  }
  fs.mkdirSync(tokenprofDir(workspaceRoot), { recursive: true });
  if (added.length) {
    fs.appendFileSync(usagePath(workspaceRoot), added.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  }
  return { imported: added.length, stored: existing.length + added.length, skipped: incoming.length - added.length };
}

function pricedCost(row) {
  const pricing = lookupPricing(row.model);
  if (!pricing || pricing.match === 'default') return null;
  if (row.input_tokens == null && row.output_tokens == null && row.cache_read_tokens == null) return null;
  return estimateCost(
    {
      input_tokens: row.input_tokens || 0,
      output_tokens: row.output_tokens || 0,
      cache_read_input_tokens: row.cache_read_tokens || 0,
      cache_creation_input_tokens: row.cache_write_tokens || 0,
    },
    row.model
  );
}

function matchSessionUsage(workspaceRoot, session, options = {}) {
  const empty = { available: false, label: 'Real usage (Cursor export)', models: [], total_tokens: 0, estimated_cost: null };
  if (!workspaceRoot || !session) return empty;
  const start = Date.parse(session.started_at || '');
  const end = Date.parse(session.ended_at || session.started_at || '');
  if (Number.isNaN(start) || Number.isNaN(end)) return empty;
  const from = start - MATCH_MARGIN_MS;
  const to = end + MATCH_MARGIN_MS;
  const matched = readUsageRows(workspaceRoot).filter((row) => {
    if (modelExcluded(row.model, options.excludeModels)) return false;
    const ts = Date.parse(row.ts || '');
    return !Number.isNaN(ts) && ts >= from && ts <= to;
  });
  if (!matched.length) return empty;

  const byModel = new Map();
  for (const row of matched) {
    const current = byModel.get(row.model) || {
      model: row.model,
      rows: 0,
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      estimated_cost: 0,
      priced: true,
    };
    current.rows += 1;
    current.total_tokens += Number(row.total_tokens) || 0;
    current.input_tokens += Number(row.input_tokens) || 0;
    current.output_tokens += Number(row.output_tokens) || 0;
    current.cache_read_tokens += Number(row.cache_read_tokens) || 0;
    current.cache_write_tokens += Number(row.cache_write_tokens) || 0;
    const cost = pricedCost(row);
    if (cost == null) current.priced = false;
    else current.estimated_cost += cost;
    byModel.set(row.model, current);
  }

  const models = [...byModel.values()].map((entry) => ({
    ...entry,
    estimated_cost: entry.priced ? roundMoney(entry.estimated_cost) : null,
    estimated_cost_fmt: entry.priced ? formatCost(roundMoney(entry.estimated_cost)) : null,
  }));
  const allPriced = models.every((entry) => entry.priced);
  const cost = allPriced ? roundMoney(models.reduce((sum, entry) => sum + entry.estimated_cost, 0)) : null;
  return {
    available: true,
    label: 'Real usage (Cursor export)',
    rows: matched.length,
    total_tokens: models.reduce((sum, entry) => sum + entry.total_tokens, 0),
    estimated_cost: cost,
    estimated_cost_fmt: cost == null ? null : formatCost(cost),
    models,
  };
}

module.exports = {
  MATCH_MARGIN_MS,
  usagePath,
  parseCsv,
  mapUsageRows,
  importUsageCsv,
  readUsageRows,
  matchSessionUsage,
  modelExcluded,
};
