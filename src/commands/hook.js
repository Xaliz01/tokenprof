'use strict';

const { resolveAdapter } = require('../adapters');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { appendEvent, ensureTokenprofDir } = require('../lib/storage');
const { estimateCost } = require('../lib/pricing');

/**
 * Hook entrypoint: `tokenprof hook <eventName> [--root <dir>] [--adapter <id>]`
 * Reads JSON payload from stdin, normalizes via adapter, appends to sessions.jsonl.
 * Always exits 0 without writing agent-facing blocking/warning payloads.
 */
async function hookCommand(argv) {
  const { eventName, root, adapter: adapterHintFlag, rest } = parseHookArgv(argv);
  if (!eventName) {
    // Passive: do not fail the agent.
    return silentOk();
  }

  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) {
      payload = JSON.parse(raw);
    }
  } catch {
    return silentOk();
  }

  try {
    const adapterHint =
      adapterHintFlag ||
      (rest.includes('--adapter') ? rest[rest.indexOf('--adapter') + 1] : null) ||
      payload.adapter ||
      'cursor';

    const adapter = resolveAdapter(eventName, adapterHint) || resolveAdapter(eventName, 'cursor');
    if (!adapter) return silentOk();

    const workspaceRoot = resolveWorkspaceRoot({
      payload,
      cwd: process.cwd(),
      root: root || undefined,
    });
    ensureTokenprofDir(workspaceRoot);

    const now = new Date().toISOString();
    const normalized = adapter.normalize(eventName, payload, { workspaceRoot, now });
    if (!normalized) return silentOk();

    const events = Array.isArray(normalized) ? normalized : [normalized];
    for (const event of events) {
      if (event.type === 'stop' && event.metrics) {
        event.estimated_cost = estimateCost(event.metrics, event.model);
      }
      appendEvent(workspaceRoot, event);
    }
  } catch {
    // Never disrupt the coding agent.
  }

  return silentOk();
}

/**
 * Parse hook argv supporting both:
 *   tokenprof hook postToolUse --root /path
 *   tokenprof hook --root /path postToolUse
 * and legacy shapes without --root.
 */
function parseHookArgv(argv) {
  const rest = [];
  let root = null;
  let adapter = null;
  let eventName = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      root = argv[i + 1] || null;
      i += 1;
      continue;
    }
    if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length) || null;
      continue;
    }
    if (arg === '--adapter') {
      adapter = argv[i + 1] || null;
      i += 1;
      continue;
    }
    if (arg.startsWith('--adapter=')) {
      adapter = arg.slice('--adapter='.length) || null;
      continue;
    }
    if (!eventName && !arg.startsWith('-')) {
      eventName = arg;
      continue;
    }
    rest.push(arg);
  }

  return { eventName, root, adapter, rest };
}

function silentOk() {
  // Cursor hooks may expect empty stdout for pass-through / no decision.
  return undefined;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }

    const chunks = [];
    let settled = false;

    const done = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on('end', done);
    process.stdin.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    // Safety: if stdin never ends (unlikely for hooks), don't hang forever.
    setTimeout(done, 5000).unref?.();
  });
}

module.exports = { hookCommand, readStdin, parseHookArgv };
