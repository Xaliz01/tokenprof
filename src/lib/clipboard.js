'use strict';

const { spawnSync } = require('node:child_process');

/**
 * Copy text to the system clipboard using platform-native tools (zero npm deps).
 * - macOS: pbcopy
 * - Windows: clip
 * - Linux: wl-copy, then xclip, then xsel
 *
 * @param {string} text
 * @returns {{ ok: true, tool: string }}
 */
function copyToClipboard(text) {
  const input = String(text ?? '');
  const platform = process.platform;
  /** @type {{ cmd: string, args: string[] }[]} */
  const attempts = [];

  if (platform === 'darwin') {
    attempts.push({ cmd: 'pbcopy', args: [] });
  } else if (platform === 'win32') {
    attempts.push({ cmd: 'clip', args: [] });
  } else {
    attempts.push({ cmd: 'wl-copy', args: [] });
    attempts.push({ cmd: 'xclip', args: ['-selection', 'clipboard'] });
    attempts.push({ cmd: 'xsel', args: ['--clipboard', '--input'] });
  }

  const errors = [];
  for (const attempt of attempts) {
    const result = spawnSync(attempt.cmd, attempt.args, {
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    if (!result.error && result.status === 0) {
      return { ok: true, tool: attempt.cmd };
    }
    if (result.error) {
      errors.push(`${attempt.cmd}: ${result.error.message}`);
    } else {
      const stderr = (result.stderr || '').trim();
      errors.push(
        `${attempt.cmd}: exit ${result.status}${stderr ? ` (${stderr})` : ''}`
      );
    }
  }

  const hint =
    platform === 'darwin'
      ? 'pbcopy should be available on macOS.'
      : platform === 'win32'
        ? 'Ensure clip.exe is on PATH.'
        : 'Install wl-clipboard (wl-copy), xclip, or xsel.';

  const err = new Error(
    `Could not copy to clipboard (${errors.join('; ') || 'no clipboard tool found'}). ${hint}`
  );
  err.code = 'CLIPBOARD_UNAVAILABLE';
  throw err;
}

module.exports = { copyToClipboard };
