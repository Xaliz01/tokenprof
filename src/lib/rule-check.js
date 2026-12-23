'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_RULE_CHARS = 2500;

function commandNeedles(conventions) {
  const needles = [];
  for (const cmd of conventions?.commands || []) {
    if (cmd.invoke) needles.push(String(cmd.invoke));
    if (cmd.runs) needles.push(String(cmd.runs));
    if (cmd.runner) needles.push(String(cmd.runner).replace(/-/g, ' '));
  }
  for (const item of conventions?.observed_commands || []) {
    if (item.command) needles.push(String(item.command).split(/\s+/)[0]);
    if (item.kind === 'git') needles.push('git ');
    if (item.kind === 'github') needles.push('gh ');
  }
  return [...new Set(needles.map((n) => n.toLowerCase()).filter((n) => n.length >= 2))];
}

/**
 * Local quality gate for a generated coding-agent rule.
 * Catches the failure modes seen on real optimize output.
 */
function checkProposedRule(text, conventions = null) {
  const rule = String(text || '');
  const issues = [];
  const lower = rule.toLowerCase();

  if (!rule.trim()) {
    issues.push('Rule is empty.');
  }
  if (rule.length > MAX_RULE_CHARS) {
    issues.push(`Rule is too long (${rule.length} chars). Keep it under ${MAX_RULE_CHARS} chars.`);
  }
  if (
    /alwaysapply:\s*true/i.test(rule) &&
    /(this repo only|this repository only|repository only|ignore this rule)/i.test(rule)
  ) {
    issues.push('Do not combine alwaysApply: true with a "this repo only" disclaimer. Use globs instead.');
  }
  if (
    /redirect .+(to|into) (a |the )?(temp )?file|write outputs? to (a |the )?(temp )?file|(temp|log) file.{0,40}(summarize|inspect|read)/i.test(
      rule
    )
  ) {
    issues.push('Constrain the command that runs. Do not redirect a noisy command to a file and read it back.');
  }
  if (/stop the walk once|stop once the edit is named/i.test(rule)) {
    issues.push('Do not tell the agent to stop as soon as one edit location is named.');
  }
  if (/do not paste the full (\w+ )?log/i.test(rule) && !/(--silent|--onlyfailures|--testpathpattern|tail -n|pytest -q)/i.test(rule)) {
    issues.push('A "do not paste the log" line is too late unless the command itself is filtered.');
  }

  const needles = commandNeedles(conventions);
  if (needles.length && !needles.some((needle) => lower.includes(needle))) {
    issues.push('Rule does not use any discovered project command (test, lint, git, or GitHub CLI).');
  }

  return {
    ok: issues.length === 0,
    issues,
    chars: rule.length,
    kind: 'proposed',
  };
}

/**
 * Quality gate for rules that already live in the repo.
 * Existing architecture notes are not required to mention a test command.
 * Length and scoping still matter because these files stay in always-on context.
 */
function checkExistingRule(text) {
  const rule = String(text || '');
  const issues = [];

  if (!rule.trim()) {
    issues.push('Rule is empty.');
  }
  if (rule.length > MAX_RULE_CHARS) {
    issues.push(`Rule is too long (${rule.length} chars). Keep it under ${MAX_RULE_CHARS} chars.`);
  }
  if (
    /alwaysapply:\s*true/i.test(rule) &&
    /(this repo only|this repository only|repository only|ignore this rule)/i.test(rule)
  ) {
    issues.push('Do not combine alwaysApply: true with a "this repo only" disclaimer. Use globs instead.');
  }

  return {
    ok: issues.length === 0,
    issues,
    chars: rule.length,
    kind: 'existing',
  };
}

function listCursorRuleFiles(workspaceRoot) {
  const found = [];
  if (!workspaceRoot) return found;
  const rulesDir = path.join(workspaceRoot, '.cursor', 'rules');
  try {
    if (!fs.existsSync(rulesDir) || !fs.statSync(rulesDir).isDirectory()) return found;
    for (const name of fs.readdirSync(rulesDir).sort()) {
      if (name.endsWith('.mdc') || name.endsWith('.md')) {
        found.push(`.cursor/rules/${name}`);
      }
    }
  } catch {
    return found;
  }
  return found;
}

function collectExistingRuleChecks(workspaceRoot) {
  const checks = [];
  for (const rel of listCursorRuleFiles(workspaceRoot)) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(workspaceRoot, rel), 'utf8');
    } catch {
      continue;
    }
    const result = checkExistingRule(text);
    checks.push({
      path: rel,
      ok: result.ok,
      chars: result.chars,
      issues: result.issues,
    });
  }
  return checks;
}

function formatRuleCheck(result) {
  const lines = ['tokenprof optimize --check-rule', ''];
  lines.push(result.ok ? 'PASS' : 'FAIL');
  lines.push(`Length: ${result.chars} chars`);
  if (result.issues.length) {
    lines.push('Issues:');
    for (const issue of result.issues) lines.push(`- ${issue}`);
  } else {
    lines.push('The rule matches the optimize quality bar.');
  }
  return lines.join('\n');
}

module.exports = {
  MAX_RULE_CHARS,
  checkProposedRule,
  checkExistingRule,
  listCursorRuleFiles,
  collectExistingRuleChecks,
  formatRuleCheck,
};
