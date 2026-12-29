'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot, toRepoRelativePath } = require('./workspace');
const { readEvents, groupLinkedSessions, recentSessions, findSession } = require('./storage');
const { analyzeSession, adviseFromSessions, mergeImpacts, NO_WASTE_TITLE } = require('./analyze');
const { classifyAuditPath, IGNORE_KINDS } = require('./audit');
const { createRedactor } = require('./redact');
const { formatCost } = require('./pricing');
const {
  formatCompactTokens,
  formatTokenSummary,
  shortId,
  formatImpactCell,
} = require('./format');
const { formatImpactSuffix, impactSortKey, estimatePromptVolumeImpact } = require('./waste-impact');
const { readEventsFromFile, resolveSessionsFile } = require('./ui-data');
const {
  discoverProjectConventions,
  formatProjectConventions,
  redactProjectConventions,
  summarizeAlwaysOnRules,
} = require('./project-conventions');
const { readBenchConfig } = require('./bench');
const { collectExistingRuleChecks } = require('./rule-check');

const AGENT_INSTRUCTIONS = [
  'Analyze the real tokenprof session metrics below from this repository.',
  'Follow the **Required action** section. It overrides the generic rule-writing advice.',
  'If the Top waste drivers section says no actionable waste was detected and no existing Cursor rule fails the quality bar, conclude that **no new rule is needed**. Do not add permanent context to a healthy session.',
  'If the Required action is to shorten or scope existing `.cursor/rules` files, do that first. Do not add another always-on rule.',
  'If the Required action says prompt volume comes from session length, split tasks and quiet early shell dumps. Do not shrink already-small rules as if they caused the full prompt cost.',
  'Otherwise propose a **short, targeted** coding-agent rule or a small workflow note that addresses the **top waste driver** without bloating context.',
  'Prefer a concise `.cursor/rules/<name>.mdc` file, or a small addition to `AGENTS.md` / workflow notes — not a long style guide.',
  '',
  'Your proposal must:',
  '1. Name the waste pattern(s) it prevents (re-reads, noisy shell dumps, exploration thrash, search spam, large baseline context, etc.).',
  '2. Stay minimal — one focused rule (or at most two). Keep the rule itself short enough to stay in context on every later turn.',
  '3. Write every proposed rule, filename, heading, and instruction in **English only**, even if this brief or the surrounding conversation is in another language.',
  '4. Make the rule **reusable** across future sessions of this project. Treat the sessions below as evidence of recurring waste patterns, not as a script for those specific tasks.',
  '5. Do not encode one-off task details (a single feature, ticket, file, or command) unless they represent a durable project convention that will apply to later work.',
  '6. Prefer **project-specific conventions** over generic agent advice. Use the Project conventions section: write the test, lint, and typecheck commands this repository actually defines, plus architecture entry points such as the spec, port, or direct caller. Do not invent commands from another stack. Do not treat a shared script prefix (for example a codegen step listed in `package.json`) as waste unless the sessions actually re-ran it.',
  '7. Do **not** restate defaults that modern coding agents already follow, such as using Read instead of `cat`, grepping before opening a huge file, or avoiding an unfiltered dump of a source file.',
  '8. Scope a Cursor `.mdc` rule correctly. In a single-repository workspace, `alwaysApply: true` is fine for a repo-wide rule. In a multi-root workspace, or when the rule only covers a subtree, set `globs` (for example `<repo>/**`) and `alwaysApply: false`. Do not combine `alwaysApply: true` with a "this repo only" disclaimer.',
  '9. Constrain the **command that runs**. Shell output enters context automatically, so a rule that only says "do not paste the full log" is too late. Prefer native quiet flags and short pipes (`--silent`, `--testPathPattern`, `| tail -n 60`) over redirecting a command to a temp file and reading it back.',
  '10. Keep exploration guidance safe: start from the files named by the task, their spec, and direct callers, then expand when types, contracts, or coupled code require it. Do not tell the agent to stop as soon as one edit location is named. A handful of targeted reads before the first edit is healthy; only treat exploration as waste when the absolute Read/Grep count before the first Write is high.',
  '11. Do not micro-manage reads with mandatory `offset`/`limit` slices around every symbol. Slice only when a file is large enough that a full Read would waste context, and re-read only after the file changed or a different region is needed.',
  '12. Explain how to verify the gain: check a new rule with `tokenprof optimize --check-rule <path>`, or a shortened existing rule with `tokenprof optimize --check-rule <path> --existing`. Re-run a comparable task, mark both sessions successful with `tokenprof mark` or `tokenprof check`, then run `tokenprof optimize --verdict <baseline-session> <after-session>`. A real gain is a drop in the top waste driver (largest shell output, re-reads ≥2, high pre-write Read/Grep count, or input tokens per turn) while both tasks still succeed. A cheaper failed or unmarked run is not a win. A high cache-hit rate is a health signal, not waste.',
].join('\n');

function driverKind(title) {
  const text = String(title || '');
  if (/prompt volume/i.test(text)) return 'prompt';
  if (/noisy shell/i.test(text)) return 'shell';
  if (/re-read/i.test(text)) return 'reread';
  if (/exploration/i.test(text)) return 'exploration';
  if (/search-heavy/i.test(text)) return 'search';
  return 'other';
}

const MATERIAL_RULE_SHARE = 0.1;

function alwaysOnSummary(conventions) {
  return conventions?.always_on_rules || summarizeAlwaysOnRules(conventions?.existing_agent_files);
}

function promptAttribution(analyses, metrics, conventions) {
  const alwaysOn = alwaysOnSummary(conventions);
  const avg = Number(metrics?.avg_input_tokens_per_turn) || 0;
  const turns = Number(metrics?.prompt_turns) || Number(metrics?.total_llm_turns) || 0;
  const ruleTokens = Number(alwaysOn.tokens) || 0;
  const share = avg > 0 ? ruleTokens / avg : 0;
  const model =
    (analyses || []).map((analysis) => analysis.models && analysis.models[0]).find(Boolean) ||
    (analyses || [])[0]?.metrics?.model ||
    null;
  const ruleImpact =
    ruleTokens > 0 && turns > 0
      ? estimatePromptVolumeImpact({
          tokensPerTurn: ruleTokens,
          turns,
          floorTokens: 0,
          model,
        })
      : null;
  return {
    always_on: alwaysOn,
    rule_tokens: ruleTokens,
    share,
    turns,
    rule_impact: ruleImpact,
    material: share >= MATERIAL_RULE_SHARE,
  };
}

function refinePromptDriver(advice, attribution, metrics) {
  const bottlenecks = (advice?.bottlenecks || []).map((driver) => ({ ...driver }));
  const driver = bottlenecks.find((item) => driverKind(item.title) === 'prompt');
  if (!driver) return { ...advice, bottlenecks };
  if (/conversation history and tool output accumulated/.test(driver.evidence || '')) {
    return { ...advice, bottlenecks };
  }

  const sharePct = Math.round((attribution.share || 0) * 1000) / 10;
  const parts = [driver.evidence];
  if (attribution.always_on.files) {
    const impactBit = attribution.rule_impact
      ? `, ${formatImpactCell(attribution.rule_impact)} across ${attribution.turns} turn(s)`
      : '';
    parts.push(
      `Local Cursor rules total ${attribution.always_on.chars} chars (~${formatCompactTokens(attribution.rule_tokens)} tokens/turn, ${sharePct}% of the average prompt${impactBit}).`
    );
  }
  parts.push(
    'Most of the remaining tokens/turn come from conversation history and tool output accumulated over the session, plus the host system prompt.'
  );
  driver.evidence = parts.join(' ');
  driver.rule_share_pct = sharePct;
  if (attribution.rule_impact) driver.rule_impact = attribution.rule_impact;
  driver.experiment = attribution.material
    ? 'Do not add another always-on rule. Scope or shorten existing `.cursor/rules` files, then compare input tokens per turn with `tokenprof compare`.'
    : 'Do not add another always-on rule. Split long tasks or start a new chat between subtasks, and quiet early shell dumps so they are not replayed on later turns. Shorten `.cursor/rules` only if those files are a material share of tokens per turn. Compare with `tokenprof compare`.';
  return { ...advice, bottlenecks };
}

function requiredActionLines(drivers, failedRuleChecks, attribution = {}) {
  const lines = ['## Required action'];
  const promptDriver = (drivers || []).some((driver) => driverKind(driver.title) === 'prompt');
  const failed = failedRuleChecks || [];
  if (!(drivers || []).length && !failed.length) {
    lines.push('No new rule is needed. Do not add permanent context to a healthy session.');
    return lines;
  }
  if (failed.length) {
    lines.push(
      'Shorten or scope the existing `.cursor/rules` files that fail the quality bar. Do **not** add another always-on rule.'
    );
    lines.push(
      'Fix every file listed under the quality bar. Check a shortened existing rule with `tokenprof optimize --check-rule <path> --existing`.'
    );
    return lines;
  }
  if (promptDriver && attribution.material) {
    lines.push(
      'Shorten or scope the existing `.cursor/rules` files first. Do **not** add another always-on rule.'
    );
    const shellDriver = (drivers || []).find((driver) => driverKind(driver.title) === 'shell');
    if (shellDriver) {
      lines.push(
        'After the always-on context is smaller, a short workflow note may quiet the top shell commands. Keep that note out of a new always-on rule while prompt volume remains a driver.'
      );
    }
    return lines;
  }
  if (promptDriver) {
    const alwaysOn = attribution.always_on || { files: 0, chars: 0 };
    lines.push(
      'Prompt volume is driven mainly by session length and accumulated tool output. Do **not** add another always-on rule.'
    );
    if (alwaysOn.files) {
      lines.push(
        `Existing Cursor rules total ${alwaysOn.chars} chars (~${attribution.rule_tokens || 0} tokens/turn). That is not the main cause of the prompt-volume cost.`
      );
    }
    lines.push(
      'Split long tasks or start a new chat between subtasks. Quiet the top shell commands with a short workflow note, kept out of a new always-on rule.'
    );
    return lines;
  }
  const top = drivers[0];
  lines.push(
    `Address the top waste driver only: **${top.title}**. Propose one short reusable rule or workflow note for that driver.`
  );
  return lines;
}

/**
 * Collect deduplicated concrete offenders across analyses, sorted by est. impact.
 */
function collectOffenders(analyses) {
  const files = new Map();
  const shells = new Map();
  const other = [];

  for (const a of analyses || []) {
    for (const f of a.hottest_files || []) {
      if (f.outside_repo) continue;
      if (!(f.repeated || f.read_count >= 2)) continue;
      const key = String(f.path || '');
      if (!key) continue;
      const cur = files.get(key) || {
        kind: 'file',
        key,
        path: key,
        reads: 0,
        sessions: 0,
        impact: null,
      };
      cur.reads += Number(f.read_count) || 0;
      cur.sessions += 1;
      if (f.impact) cur.impact = mergeImpacts(cur.impact, f.impact);
      files.set(key, cur);
    }

    for (const sh of a.verbose_shell || []) {
      if ((Number(sh.max_output_chars) || 0) < 5000) continue;
      const key = String(sh.command || '');
      if (!key) continue;
      const cur = shells.get(key) || {
        kind: 'shell',
        key,
        command: key,
        runs: 0,
        max_output_chars: 0,
        max_output_kb: 0,
        impact: null,
      };
      cur.runs += Number(sh.run_count) || 1;
      const chars = Number(sh.max_output_chars) || 0;
      if (chars > cur.max_output_chars) {
        cur.max_output_chars = chars;
        cur.max_output_kb = sh.max_output_kb != null ? sh.max_output_kb : Math.round(chars / 1024);
      }
      if (sh.impact) cur.impact = mergeImpacts(cur.impact, sh.impact);
      shells.set(key, cur);
    }

    for (const w of a.waste_signals || []) {
      if (!w || w.type === 'repeated_reads' || w.type === 'large_shell_output') continue;
      other.push({
        kind: 'signal',
        key: `${w.type}:${w.message || ''}`,
        type: w.type,
        severity: w.severity,
        message: w.message,
        impact: w.impact || null,
      });
    }
  }

  // Deduplicate other signals by message text.
  const otherByMsg = new Map();
  for (const o of other) {
    const msg = String(o.message || o.type || '');
    if (!msg) continue;
    if (!otherByMsg.has(msg)) otherByMsg.set(msg, o);
  }

  const all = [...files.values(), ...shells.values(), ...otherByMsg.values()];
  all.sort((a, b) => {
    const impactDelta = impactSortKey(b.impact) - impactSortKey(a.impact);
    if (impactDelta !== 0) return impactDelta;
    if (a.kind === 'file' && b.kind === 'file') return (b.reads || 0) - (a.reads || 0);
    if (a.kind === 'shell' && b.kind === 'shell') {
      return (b.max_output_chars || 0) - (a.max_output_chars || 0);
    }
    return String(a.key).localeCompare(String(b.key));
  });

  return all.slice(0, 10);
}

function formatOffenderLine(o) {
  if (o.kind === 'file') {
    const fileKind = classifyAuditPath(o.path);
    let action = 're-read after change';
    if (IGNORE_KINDS.has(fileKind)) action = 'ignore; never split';
    else if (fileKind === 'contract') action = 'Grep/jq/offset; confirm before ignore';
    else if (fileKind === 'docs') action = 'prefer offset reads';
    else if (fileKind === 'source') action = 'split only after confirmation';
    else if (fileKind === 'test' || fileKind === 'mock' || fileKind === 'integration') {
      action = 'test/mock/integration; split only if needed after confirmation';
    } else if (fileKind === 'orm-unknown') {
      action = 'confirm before ignore';
    }
    return `- **Re-read file** \`${o.path}\` — ${o.reads} reads across ${o.sessions} session(s)${formatImpactSuffix(o.impact)} [${fileKind}; ${action}]`;
  }
  if (o.kind === 'shell') {
    const kb =
      o.max_output_kb != null
        ? `${o.max_output_kb}KB`
        : `${Math.round((o.max_output_chars || 0) / 1024)}KB`;
    const command = String(o.command || '')
      .replace(/\s+/g, ' ')
      .trim();
    return `- **Verbose shell** \`${truncate(command, 72)}\` — max output ${o.max_output_chars} chars (${kb}), ${o.runs} run(s)${formatImpactSuffix(o.impact)}`;
  }
  return `- **${o.type || 'signal'}** — ${o.message || ''}${formatImpactSuffix(o.impact)}`;
}

function truncate(s, n) {
  const str = String(s || '');
  if (str.length <= n) return str;
  return `${str.slice(0, n - 1)}…`;
}

function baselineProgress(analyses) {
  const list = Array.isArray(analyses) ? analyses : [];
  let largestShell = 0;
  let hottestReads = 0;
  let hottestPath = null;
  let explorationSum = 0;
  let promptPerTurnSum = 0;
  let promptPerTurnCount = 0;
  let outsideRereads = 0;
  let measuredSessions = 0;
  let highestImpactReads = 0;
  let highestImpactPath = null;
  let highestImpactCost = -1;
  const rereadTotals = new Map();

  for (const a of list) {
    if (a.measured) measuredSessions += 1;
    largestShell = Math.max(largestShell, Number(a.largest_shell_output) || 0);
    explorationSum += Number(a.exploration?.before_first_write) || 0;
    const perTurn = Number(a.input_tokens_per_turn) || 0;
    if (perTurn > 0) {
      promptPerTurnSum += perTurn;
      promptPerTurnCount += 1;
    }
    for (const f of a.hottest_files || []) {
      const reads = Number(f.read_count) || 0;
      if (reads < 2) continue;
      if (f.outside_repo) {
        outsideRereads += 1;
        continue;
      }
      const key = String(f.path || '');
      if (!key) continue;
      const cur = rereadTotals.get(key) || { path: key, reads: 0, sessions: 0, max_reads: 0 };
      cur.reads += reads;
      cur.sessions += 1;
      cur.max_reads = Math.max(cur.max_reads, reads);
      rereadTotals.set(key, cur);
      const impactCost = impactSortKey(f.impact);
      if (impactCost > highestImpactCost) {
        highestImpactCost = impactCost;
        highestImpactReads = reads;
        highestImpactPath = key;
      }
    }
  }

  const hottest = [...rereadTotals.values()].sort((a, b) => b.reads - a.reads || b.max_reads - a.max_reads)[0];
  if (hottest) {
    hottestReads = hottest.reads;
    hottestPath = hottest.path;
  }

  return {
    session_ids: list.map((a) => a.session_id).filter(Boolean),
    largest_shell_output: largestShell,
    hottest_reads: hottestReads,
    hottest_path: hottestPath,
    avg_exploration_before_write: list.length
      ? Math.round((explorationSum / list.length) * 10) / 10
      : 0,
    avg_input_tokens_per_turn: promptPerTurnCount
      ? Math.round(promptPerTurnSum / promptPerTurnCount)
      : 0,
    measured_sessions: measuredSessions,
    hottest_reads_max: hottest ? hottest.max_reads : 0,
    hottest_sessions: hottest ? hottest.sessions : 0,
    highest_impact_path: highestImpactPath,
    highest_impact_reads: highestImpactReads,
    outside_repo_rereads: outsideRereads,
  };
}

function summarizeMetrics(analyses) {
  let totalCost = 0;
  let totalTools = 0;
  let totalUncached = 0;
  let totalCacheRead = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let wasteCount = 0;
  let promptPerTurnSum = 0;
  let promptPerTurnCount = 0;
  let totalTurns = 0;
  let promptTurns = 0;
  let measuredSessions = 0;

  for (const a of analyses || []) {
    totalCost += a.estimated_cost || 0;
    totalTools += a.total_tool_calls || 0;
    totalInput += a.metrics?.input_tokens || 0;
    totalUncached += a.metrics?.uncached_input_tokens || 0;
    totalCacheRead += a.metrics?.cache_read_input_tokens || 0;
    totalOutput += a.metrics?.output_tokens || 0;
    wasteCount += Array.isArray(a.waste_signals) ? a.waste_signals.length : 0;
    totalTurns += Number(a.total_llm_turns) || 0;
    promptTurns += Number(a.prompt_turns) || Number(a.total_llm_turns) || 0;
    if (a.measured) measuredSessions += 1;
    const perTurn = Number(a.input_tokens_per_turn) || 0;
    if (perTurn > 0) {
      promptPerTurnSum += perTurn;
      promptPerTurnCount += 1;
    }
  }

  const cacheHit =
    totalUncached + totalCacheRead > 0
      ? Math.round((totalCacheRead / (totalUncached + totalCacheRead)) * 1000) / 10
      : 0;

  return {
    sessions: (analyses || []).length,
    total_estimated_cost: totalCost,
    total_estimated_cost_fmt: formatCost(totalCost),
    total_tool_calls: totalTools,
    input_tokens: totalInput,
    uncached_input_tokens: totalUncached,
    cache_read_input_tokens: totalCacheRead,
    output_tokens: totalOutput,
    cache_read_share_pct: cacheHit,
    waste_signal_count: wasteCount,
    total_llm_turns: totalTurns,
    prompt_turns: promptTurns,
    avg_input_tokens_per_turn: promptPerTurnCount
      ? Math.round(promptPerTurnSum / promptPerTurnCount)
      : 0,
    measured_sessions: measuredSessions,
  };
}

function actionableBottlenecks(advice) {
  return (advice?.bottlenecks || []).filter((b) => b && b.title !== NO_WASTE_TITLE);
}

/**
 * Build a compact Markdown optimization prompt from analyzed sessions.
 *
 * @param {object[]} analyses
 * @param {object} [options]
 * @param {object} [options.advice] Precomputed adviseFromSessions result
 * @param {string|null} [options.sessionId] When scoped to one session
 * @param {string|null} [options.repo] Repository name shown in the brief
 * @param {object|null} [options.conventions] Discovered project conventions
 */
function buildOptimizePrompt(analyses, options = {}) {
  const list = Array.isArray(analyses) ? analyses : [];
  const metrics = summarizeMetrics(list);
  const conventions = options.conventions || null;
  const attribution = promptAttribution(list, metrics, conventions);
  const advice = refinePromptDriver(options.advice || adviseFromSessions(list), attribution, metrics);
  const offenders = collectOffenders(list);
  const sessionId = options.sessionId || null;
  const repo = options.repo ? String(options.repo) : null;
  const ruleChecks = options.ruleChecks || conventions?.existing_rule_checks || [];
  const baseline = baselineProgress(list);
  const drivers = actionableBottlenecks(advice);
  const failedRuleChecks = (ruleChecks || []).filter((check) => check && check.ok === false);

  const lines = [];
  lines.push('# tokenprof optimization brief');
  lines.push('');
  lines.push('## Your task');
  lines.push(AGENT_INSTRUCTIONS);
  lines.push('');

  lines.push('## Scope');
  if (repo) {
    lines.push(`- Repository: \`${repo}\``);
  }
  if (sessionId) {
    lines.push(`- Target session: \`${sessionId}\``);
    lines.push(
      '- This brief is scoped to one session as **evidence**. Still write a reusable English rule that should help later, different tasks in this repository.'
    );
  } else {
    lines.push(`- Recent sessions analyzed: **${metrics.sessions}**`);
    if (metrics.measured_sessions != null) {
      lines.push(`- Measured sessions: **${metrics.measured_sessions}**`);
    }
    lines.push(
      '- Treat these sessions as evidence of recurring waste. Propose rules that should still help on later, different tasks in this repository.'
    );
  }
  if (!list.length) {
    lines.push('- No session data found. Install hooks with `tokenprof init`, run an agent session, then re-run `tokenprof optimize`.');
    lines.push('');
    lines.push('## How to close the loop');
    lines.push('1. Capture a baseline session with tokenprof hooks installed.');
    lines.push('2. Apply a small workflow / rules change, then check it with `tokenprof optimize --check-rule <path>`.');
    lines.push('3. Re-run a comparable task, mark both sessions successful, and verify with `tokenprof optimize --verdict <before> <after>`.');
    return lines.join('\n');
  }

  lines.push(`- Total estimated cost: **${metrics.total_estimated_cost_fmt}**`);
  lines.push(
    `- Cache-hit rate: **${metrics.cache_read_share_pct}%** (higher is better; it does not cancel a large baseline prompt)`
  );
  lines.push(
    `- Tokens: **${formatCompactTokens(metrics.input_tokens)}** in / **${formatCompactTokens(metrics.cache_read_input_tokens)}** cache-read / **${formatCompactTokens(metrics.output_tokens)}** out`
  );
  if (metrics.avg_input_tokens_per_turn) {
    const measured = metrics.measured_sessions || metrics.sessions;
    lines.push(
      `- Avg input tokens per LLM turn: **${formatCompactTokens(metrics.avg_input_tokens_per_turn)}** across **${measured}** measured session(s)`
    );
  }
  lines.push(`- Tool calls: **${metrics.total_tool_calls}**`);
  lines.push(`- Waste signals: **${metrics.waste_signal_count}**`);
  lines.push('');

  for (const line of formatProjectConventions(conventions)) {
    lines.push(line);
  }
  if (failedRuleChecks.length) {
    lines.push('- Existing Cursor rules that fail the optimize quality bar. Fix these before adding a new always-on rule:');
    for (const check of failedRuleChecks) {
      const issues = (check.issues || []).join(' ');
      lines.push(`  - \`${check.path}\`: ${issues}`);
    }
  }
  lines.push('');

  lines.push('## Session snapshot');
  if (sessionId && list.length === 1) {
    const a = list[0];
    lines.push(`- Models: ${(a.models || []).join(', ') || '—'}`);
    lines.push(`- Cost: ${a.estimated_cost_fmt || formatCost(a.estimated_cost)}`);
    lines.push(`- ${formatTokenSummary(a.metrics)}`);
    lines.push(`- Tool calls: ${a.total_tool_calls}`);
    const ex = a.exploration || {};
    lines.push(
      `- Exploration before first Write: ${ex.before_first_write ?? 0} Read/Grep calls (${ex.before_pct ?? 0}% of exploration; a high percentage alone is normal)`
    );
    if (a.input_tokens_per_turn) {
      lines.push(`- Input tokens per LLM turn: ${formatCompactTokens(a.input_tokens_per_turn)}`);
    }
  } else {
    lines.push('| Session | Cost | In | CacheR | Out | Tools | Waste |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const a of list) {
      const waste = Array.isArray(a.waste_signals) ? a.waste_signals.length : 0;
      lines.push(
        `| \`${shortId(a.session_id)}\` | ${a.estimated_cost_fmt || formatCost(a.estimated_cost)} | ${formatCompactTokens(a.metrics?.input_tokens || 0)} | ${formatCompactTokens(a.metrics?.cache_read_input_tokens || 0)} | ${formatCompactTokens(a.metrics?.output_tokens || 0)} | ${a.total_tool_calls || 0} | ${waste || '—'} |`
      );
    }
  }
  lines.push('');

  lines.push('## Top waste drivers');
  if (advice.message && !drivers.length) {
    lines.push(advice.message);
  } else if (!drivers.length) {
    lines.push(
      '_No actionable waste detected. Conclude that **no new rule is needed**. Do not add permanent context to a healthy session._'
    );
    if (failedRuleChecks.length) {
      lines.push(
        'Existing Cursor rules that fail the quality bar are listed above; fix those files instead of adding another rule.'
      );
    }
  } else {
    for (const b of drivers.slice(0, 3)) {
      lines.push(`### ${b.rank}. ${b.title}`);
      lines.push(`- Evidence: ${b.evidence}`);
      if (b.impact) {
        lines.push(`- Est. impact: ${formatImpactCell(b.impact)}`);
      }
      lines.push(`- Experiment: ${b.experiment}`);
      lines.push('');
    }
  }
  if (lines[lines.length - 1] !== '') lines.push('');

  for (const line of requiredActionLines(drivers, failedRuleChecks, attribution)) {
    lines.push(line);
  }
  lines.push('');

  lines.push('## Concrete offenders (deduplicated, highest impact first)');
  lines.push(
    'These files and commands are **examples** of waste patterns. Turn durable command patterns (test, lint, git, GitHub CLI) into reusable project conventions. Do not write a rule that only applies to these specific paths, and do not turn one-off file reads into generic Read/Grep advice.'
  );
  if (!offenders.length) {
    lines.push('_No concrete file/shell offenders above thresholds._');
  } else {
    for (const o of offenders) {
      lines.push(formatOffenderLine(o));
    }
  }
  lines.push('');

  lines.push('## How to close the loop');
  if (!drivers.length && !failedRuleChecks.length) {
    lines.push('1. Do not add a new rule unless you are fixing an existing Cursor rule that failed the quality bar.');
  } else if (failedRuleChecks.length) {
    lines.push('1. Shorten or scope the existing Cursor rules that fail the quality bar. Do not add a new always-on rule.');
  } else if (drivers.some((driver) => driverKind(driver.title) === 'prompt') && attribution.material) {
    lines.push('1. Shorten or scope the existing Cursor rules listed above. Do not add a new always-on rule.');
  } else if (drivers.some((driver) => driverKind(driver.title) === 'prompt')) {
    lines.push('1. Split long tasks or start a new chat between subtasks, and quiet the top shell commands. Do not add a new always-on rule.');
  } else {
    lines.push('1. Apply the proposed rule / workflow change for the top waste driver.');
  }
  lines.push(
    '2. Check a new rule with `tokenprof optimize --check-rule <path>`. Check a shortened existing rule with `tokenprof optimize --check-rule <path> --existing`.'
  );
  lines.push('3. Run a comparable agent task with tokenprof hooks still installed.');
  lines.push('4. Mark both sessions successful with `tokenprof mark <session> --task <id> --pass` or `tokenprof check`.');
  if (baseline.session_ids.length) {
    lines.push(
      `5. Verdict against a baseline session from this brief: ${baseline.session_ids
        .map((id) => `\`${id}\``)
        .join(', ')}. Use \`tokenprof optimize --verdict <baseline-session> <after-session>\`.`
    );
  } else {
    lines.push(
      '5. Verify with `tokenprof optimize --verdict <before-session> <after-session>`.'
    );
  }
  lines.push('6. A real gain is a drop in the top waste driver while both tasks still succeed. Watch:');
  const watchKinds = new Set(drivers.slice(0, 3).map((driver) => driverKind(driver.title)));
  if (watchKinds.has('shell') || !drivers.length) {
    lines.push(`   - Largest shell output: **${baseline.largest_shell_output}** chars`);
  }
  if (watchKinds.has('reread') || !drivers.length) {
    if (baseline.hottest_path && baseline.hottest_reads >= 2) {
      const sessionBit =
        baseline.hottest_sessions > 1
          ? ` across ${baseline.hottest_sessions} session(s)`
          : '';
      lines.push(
        `   - Hottest re-read by count: \`${baseline.hottest_path}\` × **${baseline.hottest_reads}**${sessionBit}`
      );
      if (
        baseline.highest_impact_path &&
        baseline.highest_impact_path !== baseline.hottest_path
      ) {
        lines.push(
          `   - Highest-impact re-read: \`${baseline.highest_impact_path}\` × **${baseline.highest_impact_reads}**`
        );
      }
    } else {
      lines.push('   - Hottest re-read: none (a single read is not a re-read)');
    }
  }
  if (baseline.outside_repo_rereads) {
    lines.push(
      `   - Ignored ${baseline.outside_repo_rereads} re-read path(s) outside this repository`
    );
  }
  lines.push(
    `   - Exploration before first Write: **${baseline.avg_exploration_before_write}** Read/Grep calls`
  );
  if (watchKinds.has('prompt') && baseline.avg_input_tokens_per_turn) {
    lines.push(
      `   - Avg input tokens per LLM turn: **${formatCompactTokens(baseline.avg_input_tokens_per_turn)}**`
    );
  }
  lines.push('   - Estimated cost, input tokens, cache-hit rate, and tool calls');
  lines.push('7. The verdict uses the same success gate as `tokenprof compare --require-success`, and it requires a drop in the top waste driver. Keep iterating on the top remaining waste driver only. A cheaper failed or unmarked run is not a win.');

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/**
 * Structured optimize result (JSON-friendly) plus the Markdown prompt.
 */
function buildOptimizeResult(analyses, options = {}) {
  const list = Array.isArray(analyses) ? analyses : [];
  const metrics = summarizeMetrics(list);
  const conventions = options.conventions || null;
  const attribution = promptAttribution(list, metrics, conventions);
  const advice = refinePromptDriver(options.advice || adviseFromSessions(list), attribution, metrics);
  const offenders = collectOffenders(list);
  const sessionId = options.sessionId || null;
  const ruleChecks = options.ruleChecks || conventions?.existing_rule_checks || [];
  const prompt = buildOptimizePrompt(list, {
    ...options,
    advice,
    sessionId,
    conventions,
    ruleChecks,
  });

  return {
    session_id: sessionId,
    sessions_analyzed: metrics.sessions,
    metrics,
    project_conventions: conventions,
    existing_rule_checks: ruleChecks,
    baseline: baselineProgress(list),
    advice: {
      sessions_analyzed: advice.sessions_analyzed ?? metrics.sessions,
      total_estimated_cost: advice.total_estimated_cost,
      cache_read_share_pct: advice.cache_read_share_pct,
      bottlenecks: (advice.bottlenecks || []).slice(0, 3),
      ...(advice.message ? { message: advice.message } : {}),
    },
    offenders,
    prompt,
  };
}

function loadBenchTaskIds(workspaceRoot) {
  try {
    const config = readBenchConfig(workspaceRoot);
    return (config?.tasks || []).map((task) => task && task.id).filter(Boolean);
  } catch {
    return [];
  }
}

function discoverOptimizeConventions(workspaceRoot, sessions) {
  return discoverProjectConventions(workspaceRoot, {
    sessions,
    benchTasks: loadBenchTaskIds(workspaceRoot),
  });
}

function seedOptimizeRedactor(redactor, sessions, analyses, workspaceRoot) {
  for (const s of sessions) {
    for (const e of s.events || []) {
      if (e.path) redactor.redactPath(toRepoRelativePath(e.path, workspaceRoot));
      if (e.pattern) redactor.redactGrep(e.pattern);
      if (e.command) redactor.redactShell(e.command);
    }
  }
  for (const a of analyses) {
    for (const f of a.hottest_files || []) {
      if (f.path) redactor.redactPath(f.path);
    }
    for (const sh of a.verbose_shell || []) {
      if (sh.command) redactor.redactShell(sh.command);
    }
    const actors = [];
    if (a.subagents && a.subagents.parent) actors.push(a.subagents.parent);
    for (const child of (a.subagents && a.subagents.children) || []) actors.push(child);
    for (const actor of actors) {
      for (const f of actor.hottest_files || []) {
        if (f.path) redactor.redactPath(f.path);
      }
      for (const sh of actor.verbose_shell || []) {
        if (sh.command) redactor.redactShell(sh.command);
      }
    }
  }
}

/**
 * Load sessions, analyze, optionally redact, and build an optimize result.
 * Shared by CLI and `/api/optimize`.
 */
function buildOptimizeData(options = {}) {
  const workspaceRoot = resolveWorkspaceRoot({
    cwd: options.cwd,
    root: options.root,
  });
  const sessionsFile = resolveSessionsFile(workspaceRoot, options.file);
  const events = options.file
    ? readEventsFromFile(sessionsFile)
    : readEvents(workspaceRoot);
  const allSessions = groupLinkedSessions(events, workspaceRoot);

  const sessionArg = options.session || options.sessionId || null;
  let sessions;
  let sessionId = null;

  if (sessionArg) {
    const found = findSession(allSessions, sessionArg);
    if (!found) {
      const err = new Error(`Session not found: ${sessionArg}`);
      err.code = 'SESSION_NOT_FOUND';
      throw err;
    }
    sessions = [found];
    sessionId = found.session_id;
  } else {
    sessions = recentSessions(allSessions, options.last ?? 10);
  }

  let analyses = sessions.map((s) => analyzeSession(s, { workspaceRoot }));
  const forceRedact = Boolean(options.redact);
  const wantRedact = forceRedact || Boolean(options.requestRedact);

  if (wantRedact) {
    const repoName = path.basename(workspaceRoot);
    const redactor = createRedactor({ repoName });
    seedOptimizeRedactor(redactor, sessions, analyses, workspaceRoot);
    const discovered = discoverOptimizeConventions(workspaceRoot, sessions);
    for (const cmd of discovered.commands || []) {
      if (cmd.invoke) redactor.redactShell(cmd.invoke);
      if (cmd.runs) redactor.redactShell(cmd.runs);
    }
    for (const item of discovered.observed_commands || []) {
      if (item.command) redactor.redactShell(item.command);
    }
    analyses = analyses.map((a) => redactor.redactObject(a));
    const advice = redactor.redactObject(adviseFromSessions(analyses));
    const conventions = redactProjectConventions(discovered, redactor);
    const ruleChecks = collectExistingRuleChecks(workspaceRoot).map((check, i) => ({
      path: `agent-file-${i + 1}`,
      ok: check.ok,
      chars: check.chars,
      issues: check.issues,
    }));
    const result = buildOptimizeResult(analyses, {
      advice,
      sessionId,
      repo: 'repo',
      conventions,
      ruleChecks,
    });
    return {
      ...result,
      redact: true,
      redact_locked: forceRedact,
      repo: 'repo',
      workspace_root: null,
    };
  }

  const repo = path.basename(workspaceRoot);
  const conventions = discoverOptimizeConventions(workspaceRoot, sessions);
  const ruleChecks = collectExistingRuleChecks(workspaceRoot);
  const result = buildOptimizeResult(analyses, { sessionId, repo, conventions, ruleChecks });
  return {
    ...result,
    redact: false,
    redact_locked: forceRedact,
    repo,
    workspace_root: workspaceRoot,
  };
}

/**
 * Format optimize output for CLI (--json vs Markdown prompt).
 */
function formatOptimize(result, options = {}) {
  if (options.json) {
    return JSON.stringify(result, null, 2);
  }
  return result.prompt || buildOptimizePrompt([], {});
}

module.exports = {
  AGENT_INSTRUCTIONS,
  collectOffenders,
  summarizeMetrics,
  baselineProgress,
  actionableBottlenecks,
  buildOptimizePrompt,
  buildOptimizeResult,
  buildOptimizeData,
  formatOptimize,
};
