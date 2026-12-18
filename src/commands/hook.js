'use strict';

const { resolveAdapter } = require('../adapters');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { appendEvent, ensureTokenprofDir } = require('../lib/storage');
const { estimateCost } = require('../lib/pricing');

/**
 * Hook entrypoint: `tokenprof hook <eventName>`
 * Reads JSON payload from stdin, normalizes via adapter, appends to sessions.jsonl.
 * Always exits 0 without writing agent-facing blocking/warning payloads.
 */
async function hookCommand(argv) {
  const eventName = argv[0];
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
    const adapterHint = argv.includes('--adapter')
      ? argv[argv.indexOf('--adapter') + 1]
      : payload.adapter || 'cursor';

    const adapter = resolveAdapter(eventName, adapterHint) || resolveAdapter(eventName, 'cursor');
    if (!adapter) return silentOk();

    const workspaceRoot = resolveWorkspaceRoot({ payload, cwd: process.cwd() });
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

module.exports = { hookCommand, readStdin };
