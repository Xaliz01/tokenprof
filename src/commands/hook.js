'use strict';

const { resolveAdapter } = require('../adapters');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { attributeHookRoot } = require('../lib/session-roots');
const { appendEvent, ensureTokenprofDir } = require('../lib/storage');
const { estimateCost } = require('../lib/pricing');
const { rememberSubagent, resolveLinkedSessionId } = require('../lib/subagents');
const { applyWorkspaceConfig } = require('../lib/config');
const { appendHookError, writeHookStatus } = require('../lib/hook-log');

/**
 * Hook entrypoint: `tokenprof hook <eventName> [--root <dir>] [--adapter <id>]`
 * Reads JSON payload from stdin, normalizes via adapter, appends to sessions.jsonl.
 * Always exits 0. Observational hooks write nothing to stdout.
 * subagentStart is a permission hook, so it answers {"permission":"allow"}.
 */
async function hookCommand(argv) {
  const parsed = parseHookArgv(argv);
  let { eventName, root, adapter: adapterHintFlag, rest } = parsed;

  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) {
      payload = JSON.parse(raw);
    }
  } catch (err) {
    return silentOk(eventName);
  }

  if (!eventName) {
    eventName = payload.hook_event_name || payload.hookEventName || null;
  }
  if (!eventName) {
    // Passive: do not fail the agent.
    return silentOk();
  }

  let workspaceRoot = null;
  try {
    const adapterHint =
      adapterHintFlag ||
      (rest.includes('--adapter') ? rest[rest.indexOf('--adapter') + 1] : null) ||
      payload.adapter ||
      null;

    const adapter = resolveAdapter(eventName, adapterHint);
    if (!adapter) return silentOk(eventName);

    const attributed = attributeHookRoot(payload, { eventName, rootFlag: root });
    if (attributed.buffered) return silentOk(eventName);

    workspaceRoot = attributed.root || resolveWorkspaceRoot({
      payload,
      cwd: process.cwd(),
      root: root || undefined,
    });
    applyWorkspaceConfig(workspaceRoot);
    ensureTokenprofDir(workspaceRoot);

    for (const pending of attributed.flush || []) {
      const pendingAdapter = resolveAdapter(pending.eventName, adapterHint) || adapter;
      recordHookPayload(workspaceRoot, pendingAdapter, pending.eventName, pending.payload, attributed.confidence);
    }
    recordHookPayload(workspaceRoot, adapter, eventName, payload, attributed.confidence);
    writeHookStatus(workspaceRoot, { event: eventName, ok: true });
  } catch (err) {
    // Never disrupt the coding agent.
    if (workspaceRoot) {
      appendHookError(workspaceRoot, err && err.message ? err.message : 'hook failed');
      writeHookStatus(workspaceRoot, { event: eventName, ok: false });
    }
  }

  return silentOk(eventName);
}

/**
 * Parse hook argv supporting both:
 *   tokenprof hook postToolUse --root /path
 *   tokenprof hook --root /path postToolUse
 * and legacy shapes without --root.
 */
function recordHookPayload(workspaceRoot, adapter, eventName, payload, confidence) {
  rememberSubagent(workspaceRoot, payload);
  const now = new Date().toISOString();
  const normalized = adapter.normalize(eventName, payload, { workspaceRoot, now });
  if (!normalized) return;
  const events = Array.isArray(normalized) ? normalized : [normalized];
  for (const event of events) {
    const originalSessionId = event.session_id;
    const childConversation =
      payload.conversation_id ||
      payload.conversationId ||
      payload.session_id ||
      payload.sessionId ||
      originalSessionId;
    const linked = resolveLinkedSessionId(workspaceRoot, payload, event.session_id);
    if (linked) event.session_id = linked;
    if (childConversation && linked && String(childConversation) !== String(linked)) {
      event.source_conversation_id = String(childConversation);
    } else if (originalSessionId && linked && originalSessionId !== linked) {
      event.source_conversation_id = originalSessionId;
    }
    if ((event.type === 'stop' || event.type === 'subagent_stop') && event.metrics) {
      event.estimated_cost = estimateCost(event.metrics, event.model_id || event.model);
    }
    if (confidence === 'low') event.root_confidence = 'low';
    appendEvent(workspaceRoot, event);
  }
}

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

function silentOk(eventName) {
  // Observational hooks expect empty stdout. subagentStart is a permission
  // hook: empty or invalid JSON on exit 0 blocks the subagent.
  if (eventName === 'subagentStart') {
    process.stdout.write('{"permission":"allow"}\n');
  }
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
