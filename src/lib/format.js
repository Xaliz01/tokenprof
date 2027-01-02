'use strict';

/**
 * Compact human-readable token/count formatting for terminal + markdown.
 * Exact integers stay in --json / API payloads.
 *   5096822 → "5.10M", 128246 → "128k", 37888 → "37.9k", 20000 → "20.0k"
 */
function formatCompactTokens(n) {
  const v = Math.round(Number(n) || 0);
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (abs >= 100_000) return `${Math.round(v / 1000)}k`;
  if (abs >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

/**
 * Crisp inspect-style token summary line (without leading "Tokens: " label optional).
 * Example: "5.10M in (128k uncached · 4.97M cache read) · 37.9k out (97.5% cache hit)"
 */
function formatTokenSummary(metrics, options = {}) {
  if (metrics && metrics.measured === false) {
    return options.withLabel === false ? 'unmeasured' : 'Tokens: unmeasured';
  }
  const m = metrics || {};
  const input = m.input_tokens ?? 0;
  const uncached = m.uncached_input_tokens ?? input;
  const cacheRead = m.cache_read_input_tokens ?? 0;
  const cacheWrite = m.cache_creation_input_tokens ?? 0;
  const output = m.output_tokens ?? 0;
  const hit = m.cache_read_share_pct;

  let paren = `${formatCompactTokens(uncached)} uncached · ${formatCompactTokens(cacheRead)} cache read`;
  if ((Number(cacheWrite) || 0) > 0) {
    paren += ` · ${formatCompactTokens(cacheWrite)} cache write`;
  }

  let body = `${formatCompactTokens(input)} in (${paren}) · ${formatCompactTokens(output)} out`;
  if (hit != null && hit !== '') {
    body += ` (${hit}% cache hit)`;
  }
  if (options.withLabel === false) return body;
  return `Tokens: ${body}`;
}

function isTokenMetricLabel(label) {
  const s = String(label || '').toLowerCase();
  // Token *counts* only — not "Cache-read share %" or cost rows.
  if (s.includes('share') || s.includes('cost') || s.includes('%')) return false;
  return s.includes('token');
}

/** Metrics whose values are already percentages (pp deltas) — no relative % suffix. */
function isPercentageMetricLabel(label) {
  return String(label || '').includes('%');
}

/**
 * Relative change (B−A)/A as one decimal percent, or null when baseline A is 0.
 */
function relativePctChange(aRaw, bRaw) {
  const a = Number(aRaw) || 0;
  const b = Number(bRaw) || 0;
  if (a === 0) return null;
  return Math.round(((b - a) / a) * 1000) / 10;
}

/** Parenthetical suffix like " (-26.4%)" / " (+26.4%)"; empty when A === 0. */
function formatRelativePctSuffix(aRaw, bRaw) {
  const pct = relativePctChange(aRaw, bRaw);
  if (pct == null) return '';
  const sign = pct > 0 ? '+' : '';
  return ` (${sign}${pct}%)`;
}

function pad(str, width, align = 'left') {
  const s = String(str);
  if (s.length >= width) return s;
  const space = ' '.repeat(width - s.length);
  return align === 'right' ? space + s : s + space;
}

function terminalTable(headers, rows, aligns = []) {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length))
  );

  const line = (cells) =>
    cells.map((c, i) => pad(c, widths[i], aligns[i] || 'left')).join('  ');

  const out = [];
  out.push(line(headers));
  out.push(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    out.push(line(row.map((c) => String(c ?? ''))));
  }
  return out.join('\n');
}

function mdTable(headers, rows) {
  const escape = (v) => String(v ?? '').replace(/\|/g, '\\|');
  const out = [];
  out.push('| ' + headers.map(escape).join(' | ') + ' |');
  out.push('| ' + headers.map(() => '---').join(' | ') + ' |');
  for (const row of rows) {
    out.push('| ' + row.map(escape).join(' | ') + ' |');
  }
  return out.join('\n');
}

function formatReport(summaries, options = {}) {
  if (options.json) {
    return JSON.stringify({ sessions: summaries }, null, 2);
  }

  if (!summaries.length) {
    return options.md
      ? '_No sessions found._'
      : 'No sessions found. Install hooks with `tokenprof init` and run an agent session.';
  }

  const headers = [
    'Session',
    'Started',
    'Duration',
    'Model(s)',
    'Cost',
    'In',
    'CacheR',
    'Out',
    'Tools',
    'Subs',
    'Waste',
  ];

  const rows = summaries.map((s) => {
    const toolStr = Object.entries(s.tools || {})
      .map(([k, v]) => `${k}:${v}`)
      .join(' ');
    const waste = (s.waste_signals || []).length;
    const subs = Number(s.subagents && s.subagents.started) || 0;
    return [
      shortId(s.session_id),
      formatTs(s.started_at),
      s.duration || '',
      (s.models || []).join(',') || '-',
      s.measured === false ? 'unmeasured' : s.estimated_cost_fmt || String(s.estimated_cost ?? 0),
      s.measured === false ? 'unmeasured' : formatCompactTokens(s.input_tokens ?? 0),
      s.measured === false ? '-' : formatCompactTokens(s.cache_read_input_tokens ?? 0),
      s.measured === false ? '-' : formatCompactTokens(s.output_tokens ?? 0),
      s.tool_call_label || toolStr || '-',
      subs ? String(subs) : '-',
      waste ? String(waste) : '-',
    ];
  });

  if (options.md) {
    return [
      '## tokenprof report',
      '',
      mdTable(headers, rows),
      '',
      ...summaries.flatMap((s) => {
        const lines = [];
        const usage = s.real_usage;
        const estimate = s.subagent_cost_estimate;
        if (usage && usage.available) {
          lines.push(`### ${shortId(s.session_id)} ${usage.label}`);
          lines.push(`- ${usage.total_tokens} tokens`);
          for (const model of usage.models || []) {
            lines.push(
              `- ${model.model}: ${model.total_tokens} tokens` +
                (model.estimated_cost_fmt ? ` · ${model.estimated_cost_fmt}` : ' · tokens only')
            );
          }
          lines.push('');
        } else if (estimate && estimate.available) {
          lines.push(
            `### ${shortId(s.session_id)} subagent cost estimate (lower bound)`,
            `- ${estimate.estimated_cost_fmt}`,
            ''
          );
        }
        if ((s.waste_signals || []).length) {
          lines.push(
            `### ${shortId(s.session_id)} waste signals`,
            ...s.waste_signals.map((w) => `- ${w}`),
            ''
          );
        }
        return lines;
      }),
    ].join('\n');
  }

  let out = terminalTable(headers, rows, [
    'left',
    'left',
    'right',
    'left',
    'right',
    'right',
    'right',
    'right',
    'left',
    'right',
    'right',
  ]);

  for (const s of summaries) {
    const usage = s.real_usage;
    const estimate = s.subagent_cost_estimate;
    if (usage && usage.available) {
      out += `\n\n${shortId(s.session_id)} ${usage.label}: ${usage.total_tokens} tokens`;
      for (const model of usage.models || []) {
        out += `\n  ${model.model}: ${model.total_tokens} tokens` +
          (model.estimated_cost_fmt ? ` · ${model.estimated_cost_fmt}` : ' · tokens only');
      }
    } else if (estimate && estimate.available) {
      out += `\n\n${shortId(s.session_id)} subagent cost estimate (lower bound): ${estimate.estimated_cost_fmt}`;
    }
    if ((s.waste_signals || []).length) {
      out += `\n\n${shortId(s.session_id)} waste:\n`;
      out += s.waste_signals.map((w) => `  - ${w}`).join('\n');
    }
  }

  return out;
}

function formatInspect(analysis, options = {}) {
  if (options.json) {
    return JSON.stringify(analysis, null, 2);
  }

  const lines = [];
  const h = (t) => (options.md ? `## ${t}` : `\n=== ${t} ===`);
  const h3 = (t) => (options.md ? `### ${t}` : `\n--- ${t} ---`);
  const bullet = (t) => (options.md ? `- ${t}` : `  ${t}`);

  if (options.md) {
    lines.push(`# Session inspect: \`${analysis.session_id}\``);
  } else {
    lines.push(`Session: ${analysis.session_id}`);
  }

  lines.push(bullet(`Time: ${formatTs(analysis.started_at)} → ${formatTs(analysis.ended_at)} (${analysis.duration})`));
  lines.push(bullet(`Models: ${(analysis.models || []).join(', ') || '-'}`));
  lines.push(bullet(`Estimated cost: ${analysis.estimated_cost_fmt}`));
  lines.push(...formatSubagentCostEstimate(analysis, bullet));
  lines.push(bullet(formatTokenSummary(analysis.metrics)));
  lines.push(bullet(`Tool calls: ${analysis.tool_call_label || analysis.total_tool_calls}`));
  lines.push(
    bullet(
      `LLM turns: ${analysis.total_llm_turns || 0} (${analysis.turn_source_label || analysis.turn_source || 'estimated'})`
    )
  );
  if (analysis.text_only_turns) {
    lines.push(bullet(`Text-only assistant messages: ${analysis.text_only_turns}`));
  }
  if (analysis.turn_hint) {
    lines.push(bullet(`Turn count note: ${analysis.turn_hint}`));
  }
  if (analysis.compactions) {
    lines.push(bullet(`Compactions: ${analysis.compactions}`));
  }
  const sub = analysis.subagents || {};
  if (sub.started || sub.stopped || (sub.children || []).length) {
    const types = (sub.types || []).length ? ` (${sub.types.join(', ')})` : '';
    lines.push(
      bullet(
        `Subagents: ${sub.started || 0} started, ${sub.stopped || 0} stopped${types}` +
          (sub.unmeasured ? `; ${sub.unmeasured} without token counts from Cursor` : '')
      )
    );
    lines.push(
      bullet(
        `Tool calls: ${analysis.tool_call_label || `${sub.parent_tool_calls || 0} parent · ${sub.subagent_tool_calls || 0} subagent`}`
      )
    );
    const children = sub.children || [];
    if (children.length || sub.parent) {
      lines.push(h3('Subagents'));
      const actorRows = [];
      if (sub.parent) {
        actorRows.push(formatActorWasteRow('parent', sub.parent, 'Parent work'));
      }
      for (const child of children) {
        actorRows.push(
          formatActorWasteRow(shortId(child.id), child, truncate(child.task || child.type || '-', 36))
        );
      }
      const actorHeaders = ['Actor', 'Tools', 'Re-reads', 'Grep', 'Waste', 'Est. impact', 'Detail'];
      lines.push(options.md ? mdTable(actorHeaders, actorRows) : terminalTable(actorHeaders, actorRows));
      if (sub.parent) lines.push(...formatActorWasteDetail('Parent', sub.parent, options, h3, bullet));
      for (const child of children) {
        const label = `${child.type || 'subagent'} ${shortId(child.id)}`;
        lines.push(...formatActorWasteDetail(label, child, options, h3, bullet));
      }
    }
  }

  const toolNames = [...new Set([
    ...Object.keys(analysis.tools || {}),
    ...Object.keys(analysis.tools_parent || {}),
    ...Object.keys(analysis.tools_subagent || {}),
  ])];
  const toolRows = toolNames.map((name) => [
    name,
    String((analysis.tools && analysis.tools[name]) || 0),
    String((analysis.tools_parent && analysis.tools_parent[name]) || 0),
    String((analysis.tools_subagent && analysis.tools_subagent[name]) || 0),
  ]);
  if (toolRows.length) {
    lines.push(h3('Tool breakdown'));
    lines.push(bullet('Counts recorded hook calls after pairing shell events and dropping a matching preToolUse.'));
    if (options.md) lines.push(mdTable(['Tool', 'Total', 'Parent', 'Subagent'], toolRows));
    else lines.push(terminalTable(['Tool', 'Total', 'Parent', 'Subagent'], toolRows));
  }

  lines.push(h3('Exploration vs Execution'));
  const ex = analysis.exploration || {};
  lines.push(
    bullet(
      `Read/Grep before first Write (session tree): ${ex.before_first_write} (${ex.before_pct}%)`
    )
  );
  lines.push(bullet(`Read/Grep after first Write (session tree): ${ex.after_first_write}`));
  const parentEx = analysis.exploration_parent;
  if (parentEx) {
    lines.push(
      bullet(
        `Read/Grep before first Write (parent only): ${parentEx.before_first_write} (${parentEx.before_pct}%)`
      )
    );
  }

  if ((analysis.hottest_files || []).length) {
    lines.push(h3('Top re-read / hottest files'));
    const rows = analysis.hottest_files.map((f) => [
      f.path,
      String(f.read_count),
      String(f.full_reads),
      String(f.sliced_reads),
      f.repeated ? 'yes' : 'no',
      formatImpactCell(f.impact),
    ]);
    const headers = ['Path', 'Reads', 'Full', 'Sliced', 'Repeated', 'Est. impact'];
    lines.push(options.md ? mdTable(headers, rows) : terminalTable(headers, rows));
  }

  if ((analysis.verbose_shell || []).length) {
    lines.push(h3('Top verbose Shell commands'));
    const rows = analysis.verbose_shell.map((s) => [
      truncate(s.command, 60),
      String(s.run_count),
      `${s.max_output_chars} (${s.max_output_kb}KB)`,
      (s.exit_codes || []).join(',') || '-',
      formatImpactCell(s.impact),
    ]);
    const headers = ['Command', 'Runs', 'Max output', 'Exit', 'Est. impact'];
    lines.push(options.md ? mdTable(headers, rows) : terminalTable(headers, rows));
  }

  if ((analysis.turns || []).length) {
    lines.push(h3('Turns'));
    const rows = analysis.turns.map((turn) => [
      String(turn.index + 1),
      turn.generation_id,
      String(turn.tool_calls),
      turn.measured ? formatCompactTokens(turn.metrics?.input_tokens || 0) : 'unmeasured',
      turn.measured ? formatCompactTokens(turn.metrics?.cache_read_input_tokens || 0) : '-',
      turn.estimated_cost == null ? '-' : String(turn.estimated_cost),
    ]);
    const headers = ['Turn', 'Generation', 'Tools', 'In', 'CacheR', 'Cost'];
    lines.push(options.md ? mdTable(headers, rows) : terminalTable(headers, rows));
  }

  if ((analysis.waste_signals || []).length) {
    lines.push(h3('Loop / waste signals'));
    for (const w of analysis.waste_signals) {
      lines.push(bullet(`[${w.severity}] ${w.message}`));
    }
  } else {
    lines.push(h3('Loop / waste signals'));
    lines.push(bullet('None detected'));
  }

  return lines.filter((l) => l != null).join('\n');
}

function formatCompare(comparison, options = {}) {
  if (options.json) {
    return JSON.stringify(comparison, null, 2);
  }

  const headers = ['Metric', 'A', 'B', 'Δ', '%'];
  const rows = comparison.rows.map((r) => [
    r.metric,
    formatCompareValue(r, 'a'),
    formatCompareValue(r, 'b'),
    formatCompareDelta(r),
    formatComparePct(r),
  ]);

  const composition = [
    formatCompareComposition('A', comparison.session_a, comparison.subagents_a),
    formatCompareComposition('B', comparison.session_b, comparison.subagents_b),
    ...formatCompareSubagentWaste('A', comparison.session_a, comparison.subagents_a),
    ...formatCompareSubagentWaste('B', comparison.session_b, comparison.subagents_b),
  ].filter(Boolean);

  if (options.md) {
    return [
      `## Compare \`${shortId(comparison.session_a)}\` vs \`${shortId(comparison.session_b)}\``,
      '',
      `A models: ${(comparison.models_a || []).join(', ') || '-'}`,
      `B models: ${(comparison.models_b || []).join(', ') || '-'}`,
      comparison.task_id ? `Task: ${comparison.task_id}` : null,
      comparison.require_success ? 'Success gate: both sessions passed' : null,
      ...composition,
      comparison.real_usage_a ? `A ${comparison.real_usage_a.label}: ${comparison.real_usage_a.total_tokens} tokens` : null,
      comparison.real_usage_b ? `B ${comparison.real_usage_b.label}: ${comparison.real_usage_b.total_tokens} tokens` : null,
      comparison.estimate_note && !comparison.real_usage_a && !comparison.real_usage_b ? `Estimate: ${comparison.estimate_note}` : null,
      comparison.subagent_warning ? comparison.subagent_warning : null,
      comparison.turn_warning ? comparison.turn_warning : null,
      '',
      mdTable(headers, rows),
    ].filter((line) => line != null).join('\n');
  }

  return [
    `Compare ${shortId(comparison.session_a)} vs ${shortId(comparison.session_b)}`,
    `A models: ${(comparison.models_a || []).join(', ') || '-'}`,
    `B models: ${(comparison.models_b || []).join(', ') || '-'}`,
    comparison.task_id ? `Task: ${comparison.task_id}` : null,
    comparison.require_success ? 'Success gate: both sessions passed' : null,
    ...composition,
    comparison.real_usage_a ? `A ${comparison.real_usage_a.label}: ${comparison.real_usage_a.total_tokens} tokens` : null,
    comparison.real_usage_b ? `B ${comparison.real_usage_b.label}: ${comparison.real_usage_b.total_tokens} tokens` : null,
    comparison.estimate_note && !comparison.real_usage_a && !comparison.real_usage_b ? `Estimate: ${comparison.estimate_note}` : null,
    comparison.subagent_warning ? comparison.subagent_warning : null,
    comparison.turn_warning ? comparison.turn_warning : null,
    '',
    terminalTable(headers, rows, ['left', 'right', 'right', 'right', 'right']),
  ].filter((line) => line != null).join('\n');
}

function formatCompareComposition(side, sessionId, subagents) {
  const sub = subagents || {};
  const started = Number(sub.started) || 0;
  const children = sub.children || [];
  if (!started && !children.length && !(sub.subagent_tool_calls > 0)) return null;
  const types = (sub.types || []).length ? ` (${sub.types.join(', ')})` : '';
  return (
    `${side} ${shortId(sessionId)}: ${started || children.length} subagent` +
    `${(started || children.length) === 1 ? '' : 's'}${types}` +
    ` · ${sub.parent_tool_calls || 0} parent tools · ${sub.subagent_tool_calls || 0} subagent tools`
  );
}

function formatActorWasteRow(id, actor, detail) {
  const wasteCount = (actor.waste_signals || []).length;
  return [
    id,
    String(actor.tool_calls || 0),
    String(actor.repeated_read_files || 0),
    String(actor.grep_count || 0),
    String(wasteCount),
    formatImpactCell(actor.impact),
    detail || '-',
  ];
}

function formatActorWasteDetail(label, actor, options, h3, bullet) {
  const signals = actor.waste_signals || [];
  const repeated = (actor.hottest_files || []).filter((file) => file.repeated || file.read_count > 1);
  const noisy = (actor.verbose_shell || []).filter((shell) => (shell.max_output_chars || 0) >= 5000);
  if (!signals.length && !repeated.length && !noisy.length) return [];
  const lines = [h3(label)];
  const before = actor.exploration && actor.exploration.before_first_write;
  if (before) {
    lines.push(bullet(`Read/Grep before first Write: ${before}`));
  }
  for (const file of repeated.slice(0, 3)) {
    lines.push(bullet(`Re-read ${file.path} ×${file.read_count}${file.impact ? ` (${formatImpactCell(file.impact)})` : ''}`));
  }
  for (const shell of noisy.slice(0, 3)) {
    lines.push(
      bullet(
        `Shell ${truncate(shell.command, 48)} · ${shell.max_output_chars} chars` +
          (shell.impact ? ` (${formatImpactCell(shell.impact)})` : '')
      )
    );
  }
  for (const signal of signals) {
    lines.push(bullet(`[${signal.severity}] ${signal.message}`));
  }
  return lines;
}

function formatCompareSubagentWaste(side, sessionId, subagents) {
  const sub = subagents || {};
  const children = sub.children || [];
  if (!children.length && !sub.parent) return [];
  const lines = [`${side} ${shortId(sessionId)} waste by actor`];
  if (sub.parent) {
    lines.push(
      `  parent: ${sub.parent.tool_calls || 0} tools · ${sub.parent.repeated_read_files || 0} re-read files · ` +
        `${(sub.parent.waste_signals || []).length} waste · ${formatImpactCell(sub.parent.impact)}`
    );
  }
  for (const child of children) {
    lines.push(
      `  ${shortId(child.id)} ${child.type || 'subagent'}: ${child.tool_calls || 0} tools · ` +
        `${child.repeated_read_files || 0} re-read files · ${(child.waste_signals || []).length} waste · ` +
        `${formatImpactCell(child.impact)}` +
        (child.cost_estimate && child.cost_estimate.available
          ? ` · ${child.cost_estimate.estimated_cost_fmt}`
          : child.cost_estimate && child.cost_estimate.estimated
            ? ' · estimate unavailable'
            : '') +
        (child.task ? ` · ${truncate(child.task, 40)}` : '')
    );
  }
  return lines;
}

function formatAdvise(advice, options = {}) {
  if (options.json) {
    return JSON.stringify(advice, null, 2);
  }

  const lines = [];
  if (options.md) {
    lines.push(`# tokenprof advise (${advice.sessions_analyzed} sessions)`);
  } else {
    lines.push(`tokenprof advise — ${advice.sessions_analyzed} session(s)`);
  }

  if (advice.message) {
    lines.push(advice.message);
    return lines.join('\n');
  }

  for (const b of advice.bottlenecks || []) {
    if (options.md) {
      lines.push('');
      lines.push(`## ${b.rank}. ${b.title}`);
      lines.push('');
      lines.push(`**Evidence:** ${b.evidence}`);
      lines.push('');
      lines.push(`**Try next:** ${b.experiment}`);
    } else {
      lines.push('');
      lines.push(`${b.rank}. ${b.title}`);
      lines.push(`   Evidence: ${b.evidence}`);
      lines.push(`   Try next: ${b.experiment}`);
    }
  }

  return lines.join('\n');
}

function shortId(id) {
  if (!id) return '-';
  return id.length > 12 ? id.slice(0, 12) : id;
}

function formatTs(ts) {
  if (!ts) return '-';
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts);
    return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
  } catch {
    return String(ts);
  }
}

function formatMs(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${n}ms`;
  const sec = Math.round(n / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function truncate(s, n) {
  const str = String(s || '');
  if (str.length <= n) return str;
  return str.slice(0, n - 1) + '…';
}

function formatImpactCell(impact) {
  if (!impact || impact.est_cost == null) return '-';
  const tokens = impact.est_total_tokens ?? impact.injected_tokens;
  if (tokens == null) return '-';
  return `est. ~${formatCompactTokens(tokens)} / est. ~${impact.est_cost_fmt || impact.est_cost}`;
}

function formatCompareValue(row, side) {
  const raw = side === 'a' ? row.a_raw : row.b_raw;
  const display = side === 'a' ? row.a : row.b;
  if (row.estimate && (display === 'unavailable' || display === '—' || display === 'unmeasured')) {
    return String(display);
  }
  if (isTokenMetricLabel(row.metric)) {
    const compact = formatCompactTokens(raw);
    return row.estimate ? `lower bound est. ${compact}` : compact;
  }
  return String(display);
}

function formatRealUsage(analysis, bullet) {
  const usage = analysis && analysis.real_usage;
  if (!usage || !usage.available) return [];
  const lines = [bullet(`${usage.label}: ${usage.total_tokens} tokens` + (usage.estimated_cost_fmt ? ` · ${usage.estimated_cost_fmt}` : ' · tokens only'))];
  for (const model of usage.models || []) {
    const cost = model.estimated_cost_fmt ? ` · ${model.estimated_cost_fmt}` : ' · tokens only';
    lines.push(bullet(`${model.model}: ${model.total_tokens} tokens${cost}`));
  }
  return lines;
}

function formatSubagentCostEstimate(analysis, bullet) {
  const usageLines = formatRealUsage(analysis, bullet);
  if (usageLines.length) return usageLines;
  const estimate = analysis.subagents && analysis.subagents.cost_estimate;
  const sub = analysis.subagents || {};
  if (!estimate || (!(sub.started || 0) && !(sub.children || []).length && !(sub.subagent_tool_calls > 0))) {
    return [];
  }
  const lines = [];
  if (estimate.available) {
    lines.push(
      bullet(
        `Subagent cost estimate (lower bound): ${estimate.estimated_cost_fmt} · ${formatCompactTokens(estimate.input_tokens)} in · ${formatCompactTokens(estimate.output_tokens)} out`
      )
    );
    if (analysis.cost_with_subagent_estimate_fmt) {
      lines.push(bullet(`Cost with subagent estimate: ${analysis.cost_with_subagent_estimate_fmt}`));
    }
  } else if ((estimate.children_unavailable || 0) > 0 || (sub.unmeasured || 0) > 0) {
    lines.push(bullet('Subagent cost estimate: unavailable'));
  }
  if (estimate.note && (estimate.available || (estimate.children_unavailable || 0) > 0)) {
    lines.push(bullet(`Estimate: ${estimate.note}`));
  }
  return lines;
}

function formatCompareDelta(row) {
  let abs;
  if (isTokenMetricLabel(row.metric)) {
    const n = Number(row.delta_raw) || 0;
    const sign = n > 0 ? '+' : '';
    abs = sign + formatCompactTokens(n);
  } else {
    abs = formatDelta(row.delta_raw, row.delta);
  }
  // Percentage metrics already express change in points — no relative % suffix.
  if (isPercentageMetricLabel(row.metric)) return abs;
  return abs + formatRelativePctSuffix(row.a_raw, row.b_raw);
}

/** % column: signed relative change; omit for percentage metrics and when A === 0. */
function formatComparePct(row) {
  if (isPercentageMetricLabel(row.metric)) return '—';
  const pct = relativePctChange(row.a_raw, row.b_raw);
  if (pct == null) return '—';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct}%`;
}

function formatDelta(raw, display) {
  const n = Number(raw) || 0;
  // formatCost places the minus before $ (e.g. -$0.4030); only add '+' for gains.
  if (typeof display === 'string' && display.includes('$')) {
    if (n > 0) return '+' + display;
    return display;
  }
  return (n > 0 ? '+' : '') + String(display);
}

module.exports = {
  terminalTable,
  mdTable,
  formatReport,
  formatInspect,
  formatCompare,
  formatAdvise,
  shortId,
  formatTs,
  formatImpactCell,
  formatCompactTokens,
  formatTokenSummary,
  isTokenMetricLabel,
  isPercentageMetricLabel,
  relativePctChange,
  formatRelativePctSuffix,
  formatCompareDelta,
  formatComparePct,
  formatDelta,
};
