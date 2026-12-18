'use strict';

const { estimateCost, formatCost } = require('./pricing');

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

/**
 * Aggregate token metrics from stop events (and any event carrying metrics).
 */
function collectTokenMetrics(session) {
  const totals = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  let model = session.models && session.models[0] ? session.models[0] : null;

  for (const event of session.events) {
    if (event.model) model = event.model;
    const m = event.metrics || event.token_metrics || null;
    if (!m) continue;
    totals.input_tokens += Number(m.input_tokens) || 0;
    totals.output_tokens += Number(m.output_tokens) || 0;
    totals.cache_read_input_tokens += Number(m.cache_read_input_tokens) || 0;
    totals.cache_creation_input_tokens += Number(m.cache_creation_input_tokens) || 0;
  }

  const cost = estimateCost(totals, model);
  return { ...totals, estimated_cost: cost, model };
}

function analyzeSession(session) {
  const tools = {};
  const reads = new Map(); // key: path|offset|limit
  const writes = new Map();
  const greps = [];
  const shells = [];

  let firstWriteIndex = -1;
  let explorationBefore = 0;
  let explorationAfter = 0;
  let totalToolCalls = 0;

  const toolEvents = session.events.filter(
    (e) => e.type === 'tool' || e.type === 'shell' || e.tool || e.event === 'postToolUse' || e.event === 'afterShellExecution'
  );

  let idx = 0;
  for (const event of session.events) {
    const isTool =
      event.type === 'tool' ||
      event.event === 'postToolUse' ||
      (event.tool && event.event !== 'stop');
    const isShell =
      event.type === 'shell' ||
      event.event === 'afterShellExecution';

    if (!isTool && !isShell) continue;

    totalToolCalls += 1;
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

    if (category === 'Read') {
      const filePath = event.path || event.file_path || event.file || '';
      const offset = event.offset ?? event.slice?.offset ?? null;
      const limit = event.limit ?? event.slice?.limit ?? null;
      const key = `${filePath}|${offset}|${limit}`;
      const entry = reads.get(key) || {
        path: filePath,
        offset,
        limit,
        count: 0,
        full: offset == null && limit == null,
      };
      entry.count += 1;
      reads.set(key, entry);
    }

    if (isExecutionTool(category)) {
      const filePath = event.path || event.file_path || event.file || '';
      if (filePath) {
        writes.set(filePath, (writes.get(filePath) || 0) + 1);
      }
    }

    if (category === 'Grep') {
      greps.push({
        pattern: event.pattern || event.query || '',
        path: event.path || event.glob || null,
      });
    }

    if (category === 'Shell' || isShell) {
      const stdout = event.stdout_chars ?? event.stdout_size ?? 0;
      const stderr = event.stderr_chars ?? event.stderr_size ?? 0;
      shells.push({
        command: event.command || event.cmd || '',
        exit_code: event.exit_code ?? event.exitCode ?? null,
        stdout_chars: Number(stdout) || 0,
        stderr_chars: Number(stderr) || 0,
        output_chars: (Number(stdout) || 0) + (Number(stderr) || 0),
      });
    }

    idx += 1;
  }

  // Aggregate reads by path
  const fileReads = new Map();
  for (const entry of reads.values()) {
    const fr = fileReads.get(entry.path) || {
      path: entry.path,
      read_count: 0,
      full_reads: 0,
      sliced_reads: 0,
      repeated: false,
      slices: [],
    };
    fr.read_count += entry.count;
    if (entry.full) fr.full_reads += entry.count;
    else fr.sliced_reads += entry.count;
    if (entry.count > 1) fr.repeated = true;
    fr.slices.push(entry);
    fileReads.set(entry.path, fr);
  }

  for (const fr of fileReads.values()) {
    if (fr.read_count > 1) fr.repeated = true;
  }

  const hottestFiles = [...fileReads.values()]
    .sort((a, b) => b.read_count - a.read_count)
    .slice(0, 10)
    .map((f) => ({
      path: f.path,
      read_count: f.read_count,
      full_reads: f.full_reads,
      sliced_reads: f.sliced_reads,
      repeated: f.repeated,
    }));

  // Aggregate shell by command
  const shellAgg = new Map();
  for (const s of shells) {
    const key = s.command;
    const cur = shellAgg.get(key) || {
      command: key,
      run_count: 0,
      total_output_chars: 0,
      max_output_chars: 0,
      exit_codes: [],
    };
    cur.run_count += 1;
    cur.total_output_chars += s.output_chars;
    cur.max_output_chars = Math.max(cur.max_output_chars, s.output_chars);
    if (s.exit_code != null) cur.exit_codes.push(s.exit_code);
    shellAgg.set(key, cur);
  }

  const verboseShell = [...shellAgg.values()]
    .sort((a, b) => b.max_output_chars - a.max_output_chars)
    .slice(0, 10)
    .map((s) => ({
      command: s.command,
      run_count: s.run_count,
      max_output_chars: s.max_output_chars,
      max_output_kb: Math.round((s.max_output_chars / 1024) * 10) / 10,
      total_output_chars: s.total_output_chars,
      exit_codes: [...new Set(s.exit_codes)],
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
    totalToolCalls,
    tools,
  });

  const metrics = collectTokenMetrics(session);
  const dur = durationMs(session);

  return {
    session_id: session.session_id,
    started_at: session.started_at,
    ended_at: session.ended_at,
    duration_ms: dur,
    duration: formatDuration(dur),
    models: session.models || [],
    adapter: session.adapter || null,
    metrics,
    estimated_cost: metrics.estimated_cost,
    estimated_cost_fmt: formatCost(metrics.estimated_cost),
    total_tool_calls: totalToolCalls,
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
  };
}

function detectWasteSignals(ctx) {
  const signals = [];

  const repeatedReads = ctx.hottestFiles.filter((f) => f.repeated || f.read_count >= 3);
  if (repeatedReads.length) {
    signals.push({
      type: 'repeated_reads',
      severity: repeatedReads[0].read_count >= 5 ? 'high' : 'medium',
      message: `${repeatedReads.length} file(s) re-read multiple times (top: ${repeatedReads[0].path} ×${repeatedReads[0].read_count})`,
      files: repeatedReads.slice(0, 5).map((f) => f.path),
    });
  }

  const largeShell = ctx.verboseShell.filter((s) => s.max_output_chars >= 5000);
  if (largeShell.length) {
    signals.push({
      type: 'large_shell_output',
      severity: largeShell[0].max_output_chars >= 50000 ? 'high' : 'medium',
      message: `${largeShell.length} shell command(s) inject ≥5KB into context (max ${largeShell[0].max_output_kb}KB)`,
      commands: largeShell.slice(0, 5).map((s) => s.command),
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

  if (ctx.explorationBeforePct >= 70 && ctx.explorationBefore >= 8) {
    signals.push({
      type: 'heavy_exploration',
      severity: ctx.explorationBeforePct >= 85 ? 'high' : 'medium',
      message: `${ctx.explorationBeforePct}% of Read/Grep calls happened before the first Write (${ctx.explorationBefore} calls)`,
      before_pct: ctx.explorationBeforePct,
    });
  }

  return signals;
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
    input_tokens: analysis.metrics.input_tokens,
    cache_read_input_tokens: analysis.metrics.cache_read_input_tokens,
    output_tokens: analysis.metrics.output_tokens,
    total_tool_calls: analysis.total_tool_calls,
    tools: analysis.tools,
    waste_signals: analysis.waste_signals.map((s) => s.message),
  };
}

function compareSessions(a, b) {
  const fields = [
    { key: 'estimated_cost', label: 'Estimated cost (USD)', fmt: (v) => formatCost(v) },
    { key: 'input_tokens', label: 'Input tokens', path: 'metrics.input_tokens' },
    { key: 'cache_read', label: 'Cache-read tokens', path: 'metrics.cache_read_input_tokens' },
    { key: 'output_tokens', label: 'Output tokens', path: 'metrics.output_tokens' },
    { key: 'total_tool_calls', label: 'Total tool calls' },
    { key: 'reads', label: 'Read calls', path: 'tools.Read' },
    { key: 'greps', label: 'Grep calls', path: 'tools.Grep' },
    { key: 'writes', label: 'Write calls', path: 'tools.Write' },
    { key: 'shells', label: 'Shell calls', path: 'tools.Shell' },
    { key: 'exploration_before', label: 'Exploration before first Write', path: 'exploration.before_first_write' },
    { key: 'largest_shell', label: 'Largest shell output (chars)', path: 'largest_shell_output' },
    { key: 'duration_ms', label: 'Duration (ms)' },
  ];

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
    return {
      metric: field.label,
      a: field.fmt ? field.fmt(av) : av,
      b: field.fmt ? field.fmt(bv) : bv,
      a_raw: av,
      b_raw: bv,
      delta: field.fmt && field.key === 'estimated_cost' ? formatCost(delta) : delta,
      delta_raw: delta,
      pct_change: pct,
    };
  });

  return {
    session_a: a.session_id,
    session_b: b.session_id,
    models_a: a.models,
    models_b: b.models,
    rows,
  };
}

function adviseFromSessions(analyses) {
  if (!analyses.length) {
    return { bottlenecks: [], message: 'No sessions found. Run an agent session with tokenprof hooks installed.' };
  }

  const n = analyses.length;
  const totals = {
    explorationBeforePct: 0,
    explorationBefore: 0,
    largeShellSessions: 0,
    maxShell: 0,
    repeatedReadFiles: new Map(),
    cacheReadShare: 0,
    totalCost: 0,
    totalInput: 0,
    totalCacheRead: 0,
    totalCalls: 0,
    grepTotal: 0,
    highGrepSessions: 0,
  };

  for (const a of analyses) {
    totals.explorationBeforePct += a.exploration.before_pct || 0;
    totals.explorationBefore += a.exploration.before_first_write || 0;
    totals.totalCost += a.estimated_cost || 0;
    totals.totalInput += a.metrics.input_tokens || 0;
    totals.totalCacheRead += a.metrics.cache_read_input_tokens || 0;
    totals.totalCalls += a.total_tool_calls || 0;
    totals.grepTotal += a.grep_count || 0;
    if (a.grep_count >= 15) totals.highGrepSessions += 1;
    if (a.largest_shell_output >= 5000) {
      totals.largeShellSessions += 1;
      totals.maxShell = Math.max(totals.maxShell, a.largest_shell_output);
    }
    for (const f of a.hottest_files) {
      if (f.read_count >= 2) {
        const cur = totals.repeatedReadFiles.get(f.path) || { path: f.path, sessions: 0, reads: 0 };
        cur.sessions += 1;
        cur.reads += f.read_count;
        totals.repeatedReadFiles.set(f.path, cur);
      }
    }
  }

  const avgExplorationPct = Math.round((totals.explorationBeforePct / n) * 10) / 10;
  const cacheShare =
    totals.totalInput + totals.totalCacheRead > 0
      ? Math.round((totals.totalCacheRead / (totals.totalInput + totals.totalCacheRead)) * 1000) / 10
      : 0;

  const candidates = [];

  if (avgExplorationPct >= 55) {
    candidates.push({
      score: avgExplorationPct,
      title: 'Heavy pre-write exploration',
      evidence: `Across ${n} session(s), ${avgExplorationPct}% of Read/Grep calls happened before the first Write (avg ${Math.round(totals.explorationBefore / n)} exploration calls).`,
      experiment:
        'Try a tighter brief: name the target files up front, or start with a single targeted Grep/Read before coding. Re-run and compare with `tokenprof compare`.',
    });
  }

  if (totals.largeShellSessions >= Math.max(1, Math.ceil(n * 0.3))) {
    candidates.push({
      score: 50 + totals.maxShell / 1000,
      title: 'Noisy shell output flooding context',
      evidence: `${totals.largeShellSessions}/${n} session(s) had shell outputs ≥5KB (largest ${Math.round(totals.maxShell / 1024)}KB).`,
      experiment:
        'Pipe shell commands through filters (`| tail`, `| rg`, `--quiet`) or write outputs to files and Read slices instead of dumping full logs into the agent context.',
    });
  }

  const hotFiles = [...totals.repeatedReadFiles.values()]
    .filter((f) => f.sessions >= 2 || f.reads >= 5)
    .sort((a, b) => b.reads - a.reads);

  if (hotFiles.length) {
    const top = hotFiles[0];
    candidates.push({
      score: 40 + top.reads,
      title: 'Hot files repeatedly re-read',
      evidence: `"${top.path}" was read ${top.reads} times across ${top.sessions} session(s). ${hotFiles.length} hot file(s) detected.`,
      experiment:
        'Keep a short working notes file the agent can append to, or ask it to Read with offset/limit once and reuse that context instead of full-file re-reads.',
    });
  }

  if (cacheShare >= 40) {
    candidates.push({
      score: cacheShare,
      title: 'High cache-read share of token spend',
      evidence: `Cache-read tokens are ${cacheShare}% of (input + cache-read) across ${n} session(s); estimated spend ${formatCost(totals.totalCost)}.`,
      experiment:
        'Shorter sessions with clearer goals reduce turn count and cache churn. Compare a single focused session vs a long exploratory one with `tokenprof compare`.',
    });
  }

  if (totals.highGrepSessions >= Math.max(1, Math.ceil(n * 0.3))) {
    candidates.push({
      score: 30 + totals.grepTotal / n,
      title: 'Search-heavy sessions',
      evidence: `${totals.highGrepSessions}/${n} session(s) ran ≥15 Greps (avg ${Math.round(totals.grepTotal / n)} Greps/session).`,
      experiment:
        'Prefer one precise Grep with a tight path/glob, or point the agent at known entry files from your mental model of the repo.',
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const bottlenecks = candidates.slice(0, 4).map(({ title, evidence, experiment }, i) => ({
    rank: i + 1,
    title,
    evidence,
    experiment,
  }));

  if (!bottlenecks.length) {
    bottlenecks.push({
      rank: 1,
      title: 'No major waste signals yet',
      evidence: `${n} session(s) look relatively efficient (avg exploration-before-write ${avgExplorationPct}%, total estimated cost ${formatCost(totals.totalCost)}).`,
      experiment:
        'Pick one workflow change (different model, tighter prompt, or fewer shell dumps) and A/B it with `tokenprof compare`.',
    });
  }

  return {
    sessions_analyzed: n,
    total_estimated_cost: totals.totalCost,
    bottlenecks,
  };
}

module.exports = {
  analyzeSession,
  summarizeForReport,
  compareSessions,
  adviseFromSessions,
  collectTokenMetrics,
  toolCategory,
  durationMs,
  formatDuration,
  detectWasteSignals,
  WRITE_TOOLS,
  READ_TOOLS,
  GREP_TOOLS,
  SHELL_TOOLS,
};
