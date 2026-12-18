'use strict';

const path = require('node:path');

/**
 * Deterministic, session-consistent anonymization.
 * Same input always maps to the same redacted token within a Redactor instance.
 */
class Redactor {
  constructor(options = {}) {
    this.repoName = options.repoName || null;
    this.pathMap = new Map();
    this.dirMap = new Map();
    this.fileStemMap = new Map();
    this.grepMap = new Map();
    this.shellMap = new Map();
    this.shellGenericCounter = 0;
    this.areaCounter = 0;
    this.fileCounter = 0;
    this.grepCounter = 0;
  }

  redactPath(filePath) {
    if (!filePath || typeof filePath !== 'string') return filePath;
    if (this.pathMap.has(filePath)) return this.pathMap.get(filePath);

    const normalized = filePath.replace(/\\/g, '/');
    const ext = path.posix.extname(normalized);
    const dir = path.posix.dirname(normalized);
    const base = path.posix.basename(normalized, ext);

    let areaKey = dir;
    if (!this.dirMap.has(areaKey)) {
      this.areaCounter += 1;
      this.dirMap.set(areaKey, `area-${this.areaCounter}`);
    }
    const area = this.dirMap.get(areaKey);

    const stemKey = `${areaKey}::${base}`;
    if (!this.fileStemMap.has(stemKey)) {
      this.fileCounter += 1;
      const n = this.fileCounter;
      const letter = String.fromCharCode(97 + ((n - 1) % 26));
      const suffix = n > 26 ? String(Math.floor((n - 1) / 26) + 1) : '';
      this.fileStemMap.set(stemKey, `file-${letter}${suffix}`);
    }
    const stem = this.fileStemMap.get(stemKey);
    const redacted = area === '.' ? `${stem}${ext}` : `${area}/${stem}${ext}`;
    this.pathMap.set(filePath, redacted);
    return redacted;
  }

  redactRepo(name) {
    if (!name) return name;
    return 'repo';
  }

  redactGrep(pattern) {
    if (pattern == null) return pattern;
    const key = String(pattern);
    if (this.grepMap.has(key)) return this.grepMap.get(key);
    this.grepCounter += 1;
    const redacted = `pattern-${this.grepCounter}`;
    this.grepMap.set(key, redacted);
    return redacted;
  }

  categorizeShell(command) {
    const cmd = String(command || '').toLowerCase();
    if (/\b(npm\s+test|yarn\s+test|pnpm\s+test|vitest|jest|mocha|node\s+--test|pytest|go\s+test|cargo\s+test)\b/.test(cmd)) {
      return 'shell:test';
    }
    if (/\b(tsc|typecheck|type-check|vue-tsc|pyright|mypy)\b/.test(cmd)) {
      return 'shell:typecheck';
    }
    if (/\b(eslint|lint|ruff|flake8|pylint|golint|clippy)\b/.test(cmd)) {
      return 'shell:lint';
    }
    if (/\b(npm\s+run\s+build|yarn\s+build|pnpm\s+build|webpack|vite\s+build|next\s+build|cargo\s+build|go\s+build|make\s+build)\b/.test(cmd)) {
      return 'shell:build';
    }
    if (/\b(prettier|format|black|gofmt|rustfmt)\b/.test(cmd)) {
      return 'shell:format';
    }
    if (/\bgit\b/.test(cmd)) {
      return 'shell:git';
    }
    return null;
  }

  redactShell(command) {
    if (command == null) return command;
    const key = String(command);
    if (this.shellMap.has(key)) return this.shellMap.get(key);

    const category = this.categorizeShell(key);
    let redacted;
    if (category) {
      redacted = category;
    } else {
      this.shellGenericCounter += 1;
      redacted = `shell:cmd-${this.shellGenericCounter}`;
    }
    this.shellMap.set(key, redacted);
    return redacted;
  }

  /**
   * Deep-redact a session summary / inspect / advise object for output.
   */
  redactValue(value, hint = null) {
    if (value == null) return value;
    if (typeof value === 'string') {
      if (hint === 'path' || hint === 'file') return this.redactPath(value);
      if (hint === 'grep' || hint === 'pattern') return this.redactGrep(value);
      if (hint === 'shell' || hint === 'command') return this.redactShell(value);
      if (hint === 'repo') return this.redactRepo(value);
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((v) => this.redactValue(v, hint));
    }
    if (typeof value === 'object') {
      return this.redactObject(value);
    }
    return value;
  }

  redactObject(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const out = Array.isArray(obj) ? [] : {};

    for (const [key, val] of Object.entries(obj)) {
      const lower = key.toLowerCase();
      if (
        lower === 'path' ||
        lower === 'file' ||
        lower === 'filepath' ||
        lower === 'file_path' ||
        lower.endsWith('_path') ||
        lower === 'hottest_files' ||
        lower === 'top_files'
      ) {
        if (Array.isArray(val)) {
          out[key] = val.map((item) => {
            if (typeof item === 'string') return this.redactPath(item);
            if (item && typeof item === 'object') {
              const copy = { ...item };
              if (copy.path) copy.path = this.redactPath(copy.path);
              if (copy.file) copy.file = this.redactPath(copy.file);
              return copy;
            }
            return item;
          });
        } else if (typeof val === 'string') {
          out[key] = this.redactPath(val);
        } else {
          out[key] = this.redactValue(val, 'path');
        }
      } else if (
        lower === 'pattern' ||
        lower === 'grep' ||
        lower === 'query' ||
        lower.includes('grep')
      ) {
        if (typeof val === 'string') out[key] = this.redactGrep(val);
        else if (Array.isArray(val)) {
          out[key] = val.map((item) => {
            if (typeof item === 'string') return this.redactGrep(item);
            if (item && typeof item === 'object' && item.pattern != null) {
              return { ...item, pattern: this.redactGrep(item.pattern) };
            }
            return this.redactValue(item);
          });
        } else out[key] = this.redactValue(val, 'grep');
      } else if (
        lower === 'command' ||
        lower === 'shell' ||
        lower === 'cmd' ||
        lower.includes('shell') ||
        lower === 'top_shell' ||
        lower === 'verbose_shell'
      ) {
        if (typeof val === 'string') out[key] = this.redactShell(val);
        else if (Array.isArray(val)) {
          out[key] = val.map((item) => {
            if (typeof item === 'string') return this.redactShell(item);
            if (item && typeof item === 'object') {
              const copy = { ...item };
              if (copy.command != null) copy.command = this.redactShell(copy.command);
              if (copy.cmd != null) copy.cmd = this.redactShell(copy.cmd);
              return copy;
            }
            return item;
          });
        } else out[key] = this.redactValue(val, 'shell');
      } else if (lower === 'repo' || lower === 'repository' || lower === 'repo_name') {
        out[key] = this.redactRepo(val);
      } else if (lower === 'files' || lower === 'file_list') {
        if (Array.isArray(val)) {
          out[key] = val.map((item) =>
            typeof item === 'string' ? this.redactPath(item) : this.redactObject(item)
          );
        } else {
          out[key] = this.redactValue(val, 'path');
        }
      } else if (lower === 'commands' || lower === 'command_list') {
        if (Array.isArray(val)) {
          out[key] = val.map((item) =>
            typeof item === 'string' ? this.redactShell(item) : this.redactObject(item)
          );
        } else {
          out[key] = this.redactValue(val, 'shell');
        }
      } else if (lower === 'message' || lower === 'evidence' || lower === 'experiment') {
        out[key] = typeof val === 'string' ? this.redactText(val) : val;
      } else if (val && typeof val === 'object') {
        out[key] = this.redactObject(val);
      } else if (typeof val === 'string') {
        // Scrub any free-text field that still embeds known secrets.
        out[key] = this.redactText(val);
      } else {
        out[key] = val;
      }
    }

    return out;
  }

  /**
   * Apply redaction to free-form text that may contain known secrets.
   */
  redactText(text) {
    if (!text || typeof text !== 'string') return text;
    let out = text;

    // Longest paths first to avoid partial replacements.
    const paths = [...this.pathMap.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [raw, redacted] of paths) {
      out = out.split(raw).join(redacted);
    }

    const greps = [...this.grepMap.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [raw, redacted] of greps) {
      if (raw.length >= 3) out = out.split(raw).join(redacted);
    }

    const shells = [...this.shellMap.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [raw, redacted] of shells) {
      if (raw.length >= 3) out = out.split(raw).join(redacted);
    }

    if (this.repoName) {
      out = out.split(this.repoName).join('repo');
    }

    return out;
  }
}

function createRedactor(options) {
  return new Redactor(options);
}

module.exports = {
  Redactor,
  createRedactor,
};
