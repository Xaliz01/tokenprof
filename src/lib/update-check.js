'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const {
  compareVersions,
  packageVersion,
  runtimeDir,
  runtimeBinPath,
} = require('./runtime');

const NPM_LATEST_URL = 'https://registry.npmjs.org/tokenprof/latest';
const NPM_TIMEOUT_MS = 1500;
const UPDATE_COMMAND = 'npx tokenprof@latest update';

let cachedLatestVersion;

function shouldSkipNpmCheck() {
  if (process.env.TOKENPROF_SKIP_UPDATE_CHECK === '1') return true;
  if (process.env.TOKENPROF_FORCE_UPDATE_CHECK === '1') return false;
  // Keep `npm test` offline and fast. Dedicated tests opt in with
  // TOKENPROF_FORCE_UPDATE_CHECK=1 and TOKENPROF_LATEST_VERSION.
  if (process.env.NODE_TEST_CONTEXT) return true;
  return false;
}

function fetchLatestVersion() {
  if (cachedLatestVersion !== undefined) {
    return Promise.resolve(cachedLatestVersion);
  }
  if (process.env.TOKENPROF_LATEST_VERSION) {
    cachedLatestVersion = String(process.env.TOKENPROF_LATEST_VERSION).trim() || null;
    return Promise.resolve(cachedLatestVersion);
  }
  if (shouldSkipNpmCheck()) {
    cachedLatestVersion = null;
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const req = https.get(
      NPM_LATEST_URL,
      {
        timeout: NPM_TIMEOUT_MS,
        headers: { accept: 'application/json' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          cachedLatestVersion = null;
          resolve(null);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 1_000_000) req.destroy();
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const version =
              parsed && typeof parsed.version === 'string' ? parsed.version.trim() : '';
            cachedLatestVersion = version || null;
            resolve(cachedLatestVersion);
          } catch {
            cachedLatestVersion = null;
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
    });
    req.on('error', () => {
      cachedLatestVersion = null;
      resolve(null);
    });
  });
}

function readRuntimeVersion(workspaceRoot) {
  if (!workspaceRoot || !fs.existsSync(runtimeBinPath(workspaceRoot))) return null;
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(runtimeDir(workspaceRoot), 'package.json'), 'utf8')
    );
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function runtimeStaleWarning(workspaceRoot, runningVersion = packageVersion()) {
  const copiedVersion = readRuntimeVersion(workspaceRoot);
  if (!copiedVersion || !runningVersion) return null;
  if (compareVersions(copiedVersion, runningVersion) >= 0) return null;
  return (
    `tokenprof: .tokenprof/runtime/ is ${copiedVersion}, older than this CLI (${runningVersion}). ` +
    `Run ${UPDATE_COMMAND}.`
  );
}

function publishedStaleWarning(runningVersion, latestVersion) {
  if (!runningVersion || !latestVersion) return null;
  if (compareVersions(runningVersion, latestVersion) >= 0) return null;
  return (
    `tokenprof: ${runningVersion} is older than the published ${latestVersion}. ` +
    `Run ${UPDATE_COMMAND}.`
  );
}

/**
 * Warn on user-facing commands when this CLI is behind npm, or when the
 * copied hook runtime is older than the CLI being run. Never throws and
 * never changes the command exit status. Hooks skip this entirely.
 */
async function warnIfOutdated(options = {}) {
  if (options.command === 'hook') return [];

  const warnings = [];
  const runningVersion = options.runningVersion || packageVersion();
  const runtimeWarning = runtimeStaleWarning(options.workspaceRoot, runningVersion);
  if (runtimeWarning) warnings.push(runtimeWarning);

  if (options.checkNpm !== false) {
    const latestVersion = await fetchLatestVersion();
    const publishedWarning = publishedStaleWarning(runningVersion, latestVersion);
    if (publishedWarning) warnings.push(publishedWarning);
  }

  for (const warning of warnings) {
    process.stderr.write(`${warning}\n`);
  }
  return warnings;
}

function resetUpdateCheckCache() {
  cachedLatestVersion = undefined;
}

module.exports = {
  UPDATE_COMMAND,
  NPM_TIMEOUT_MS,
  shouldSkipNpmCheck,
  fetchLatestVersion,
  readRuntimeVersion,
  runtimeStaleWarning,
  publishedStaleWarning,
  warnIfOutdated,
  resetUpdateCheckCache,
};
