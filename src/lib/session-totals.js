'use strict';

const { estimateCost, cacheReadSharePercent, resolveBillableTokens, lookupPricing } = require('./pricing');
const { collapsePairedShellEvents } = require('./shell-events');

const TOKEN_KEYS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
];

function eventMetrics(event) {
  return (event && (event.metrics || event.token_metrics)) || null;
}

function hasTokenUsage(metrics) {
  if (!metrics) return false;
  return TOKEN_KEYS.some((key) => Number(metrics[key]) > 0);
}

function sameTokenMetrics(a, b) {
  if (!a || !b) return false;
  return TOKEN_KEYS.every((key) => Number(a[key] || 0) === Number(b[key] || 0));
}

function isLinkedSubagentEvent(event) {
  if (!event) return false;
  if (event.subagent_id || event.source_conversation_id) return true;
  const parent = event.parent_conversation_id || event.parent_agent_id;
  const sessionId = event.session_id || event.conversation_id;
  // Before fold, a child tool event keeps the child conversation as session_id
  // and names the parent only in parent_conversation_id.
  return Boolean(parent && sessionId && String(parent) !== String(sessionId));
}

function isParentTokenEvent(event) {
  return (
    event.type === 'stop' ||
    event.event === 'stop' ||
    event.event === 'afterAgentResponse' ||
    event.event === 'sessionEnd' ||
    event.type === 'session_end'
  );
}

function isSubagentTokenEvent(event) {
  return event.type === 'subagent_stop' || event.event === 'subagentStop';
}

function isParentAfterAgentResponse(event) {
  return event.event === 'afterAgentResponse' && !isLinkedSubagentEvent(event);
}

function metricDedupeKey(event) {
  const generationId = event.generation_id || null;
  if (isSubagentTokenEvent(event) || isLinkedSubagentEvent(event)) {
    const child = event.subagent_id || event.source_conversation_id || 'subagent';
    return `subagent:${child}:${generationId || event.ts || ''}`;
  }
  return generationId;
}

function preferMetricEvent(current, next) {
  if (!current) return next;
  const currentUsage = hasTokenUsage(eventMetrics(current));
  const nextUsage = hasTokenUsage(eventMetrics(next));
  if (currentUsage && !nextUsage) return current;
  if (nextUsage && !currentUsage) return next;
  return preferSpecificModel(current, next);
}

function modelSpecificity(event) {
  const model = pricingModel(event);
  if (!model) return 0;
  const matched = lookupPricing(model);
  if (!matched || matched.match === 'default') return 1;
  return String(matched.match).length + 1;
}

function preferSpecificModel(current, next) {
  if (modelSpecificity(next) > modelSpecificity(current)) {
    return { ...next, model: pricingModel(next) || next.model, model_id: next.model_id || current.model_id };
  }
  if (modelSpecificity(current) > modelSpecificity(next)) {
    return { ...current, model: pricingModel(current) || current.model };
  }
  return next;
}

function pricingModel(event) {
  if (!event) return null;
  return event.model_id || event.model || null;
}

function isCursorSession(session) {
  if (session && session.adapter === 'cursor') return true;
  return (session.events || []).some((event) => event && event.adapter === 'cursor');
}

/**
 * stop, afterAgentResponse, and sessionEnd can repeat one cumulative snapshot.
 * Keep one copy even when Cursor assigns those hooks different generation ids.
 */
function collapseRepeatedSnapshots(events) {
  const kept = [];
  for (const event of events) {
    const metrics = eventMetrics(event);
    const duplicateIndex = kept.findIndex((prior) => {
      if (isSubagentTokenEvent(prior) || isLinkedSubagentEvent(prior)) return false;
      if (isSubagentTokenEvent(event) || isLinkedSubagentEvent(event)) return false;
      if (!sameTokenMetrics(eventMetrics(prior), metrics)) return false;
      const priorGen = prior.generation_id || null;
      const nextGen = event.generation_id || null;
      if (priorGen && nextGen && priorGen === nextGen) return true;
      const complementary =
        prior.event !== event.event ||
        prior.type === 'session_end' ||
        event.type === 'session_end' ||
        prior.event === 'sessionEnd' ||
        event.event === 'sessionEnd';
      return complementary || !priorGen || !nextGen;
    });
    if (duplicateIndex >= 0) {
      kept[duplicateIndex] = preferMetricEvent(kept[duplicateIndex], event);
      continue;
    }
    kept.push(event);
  }
  return kept;
}

function metricSourceEvents(session) {
  const events = session.events || [];
  const parentStops = events.filter(isParentTokenEvent);
  const subagentStops = events.filter((event) => isSubagentTokenEvent(event) && eventMetrics(event));
  const pool = parentStops.length ? [...parentStops, ...subagentStops] : events;
  const byGeneration = new Map();
  const anonymous = [];
  const anonymousResponses = [];

  for (const event of pool) {
    const metrics = eventMetrics(event);
    if (!metrics) continue;
    const key = metricDedupeKey(event);
    if (!key) {
      if (isParentAfterAgentResponse(event)) anonymousResponses.push(event);
      else anonymous.push(event);
      continue;
    }
    byGeneration.set(key, preferMetricEvent(byGeneration.get(key), event));
  }

  const unmatchedStops = anonymous.filter((event) => event.event !== 'afterAgentResponse');
  for (const response of anonymousResponses) {
    const metrics = eventMetrics(response);
    const matchIndex = unmatchedStops.findIndex((event) => sameTokenMetrics(eventMetrics(event), metrics));
    if (matchIndex >= 0) {
      unmatchedStops.splice(matchIndex, 1);
      continue;
    }
    anonymous.push(response);
  }

  const selected = [...byGeneration.values(), ...anonymous];
  if (!isCursorSession(session) && !(session.events || []).some((event) => event.event === 'afterAgentResponse')) {
    return selected;
  }
  return collapseRepeatedSnapshots(selected);
}

function snapshotValue(metrics) {
  return TOKEN_KEYS.reduce((sum, key) => sum + (Number(metrics[key]) || 0), 0);
}

function isNonDecreasing(events) {
  let previous = -1;
  for (const event of events) {
    const value = snapshotValue(eventMetrics(event) || {});
    if (value < previous) return false;
    previous = value;
  }
  return true;
}

/**
 * Cursor stop metrics are cumulative snapshots. A non-decreasing run is one
 * running total, so the session keeps the last snapshot. A drop means the
 * next event is a fresh delta and the earlier run is closed at its maximum.
 */
function reduceCursorSnapshots(events) {
  if (!events.length) return [];
  if (isNonDecreasing(events)) return [events[events.length - 1]];

  const kept = [];
  let run = [events[0]];
  for (let i = 1; i < events.length; i += 1) {
    const previous = snapshotValue(eventMetrics(events[i - 1]) || {});
    const current = snapshotValue(eventMetrics(events[i]) || {});
    if (current < previous) {
      kept.push(run[run.length - 1]);
      run = [events[i]];
    } else {
      run.push(events[i]);
    }
  }
  kept.push(run[run.length - 1]);
  return kept;
}

function addMetrics(totals, metrics) {
  for (const key of TOKEN_KEYS) {
    totals[key] += Number(metrics[key]) || 0;
  }
}

function parentMetricEvents(session) {
  const sources = metricSourceEvents(session);
  const parent = sources.filter((event) => !isSubagentTokenEvent(event) && !isLinkedSubagentEvent(event));
  if (!isCursorSession(session)) return parent;
  return reduceCursorSnapshots(parent);
}

function subagentMetricEvents(session, parentTotals) {
  const kept = [];
  for (const event of metricSourceEvents(session)) {
    if (!isSubagentTokenEvent(event) && !isLinkedSubagentEvent(event)) continue;
    const metrics = eventMetrics(event);
    if (!metrics || !hasTokenUsage(metrics)) continue;
    // A child stop that repeats the parent cumulative is not extra usage.
    if (parentTotals && sameTokenMetrics(metrics, parentTotals)) continue;
    kept.push(event);
  }
  return kept;
}

/**
 * Single source of truth for session token totals and cost.
 * Inspect, the dashboard, compare, and reports all read this result.
 */
function sessionTotals(session) {
  const totals = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  const parentEvents = parentMetricEvents(session || {});
  let cost = 0;
  let model = null;
  for (const event of parentEvents) {
    const metrics = eventMetrics(event);
    if (!metrics) continue;
    addMetrics(totals, metrics);
    const eventModel = pricingModel(event) || model;
    if (eventModel) model = eventModel;
    cost += estimateCost(metrics, eventModel);
  }

  const parentSnapshot = { ...totals };
  for (const event of subagentMetricEvents(session || {}, parentEvents.length ? parentSnapshot : null)) {
    const metrics = eventMetrics(event);
    addMetrics(totals, metrics);
    cost += estimateCost(metrics, pricingModel(event) || model);
  }

  if (!model) {
    for (const event of (session && session.events) || []) {
      const eventModel = pricingModel(event);
      if (eventModel) model = eventModel;
    }
  }
  if (!model && session && session.models && session.models[0]) model = session.models[0];

  const billed = resolveBillableTokens(totals);
  const sources = metricSourceEvents(session || {});
  return {
    ...totals,
    uncached_input_tokens: billed.uncached_input_tokens,
    input_inclusive_of_cache: billed.input_inclusive_of_cache,
    cache_read_share_pct: cacheReadSharePercent(totals),
    estimated_cost: Math.round(cost * 1e6) / 1e6,
    measured: sources.length > 0,
    model,
  };
}

function toolFingerprint(event) {
  return [
    event.source_conversation_id || '',
    event.subagent_id || '',
    event.generation_id || '',
    event.tool || event.tool_name || '',
    event.path || '',
    event.command || event.cmd || '',
    event.ts || event.timestamp || '',
  ].join('|');
}

/**
 * One tool call can be recorded twice: the same tool_use_id, or an identical
 * parent/child copy. Shell pairs are collapsed first.
 */
function isPreToolUse(event) {
  return Boolean(event && (event.event === 'preToolUse' || event.type === 'pre_tool'));
}

function isPostToolUse(event) {
  return Boolean(event && (event.event === 'postToolUse' || event.type === 'tool') && !isPreToolUse(event));
}

function sameToolCall(pre, post) {
  if (pre.tool_use_id && post.tool_use_id) return String(pre.tool_use_id) === String(post.tool_use_id);
  const preTool = String(pre.tool || pre.tool_name || '');
  const postTool = String(post.tool || post.tool_name || '');
  if (preTool && postTool && preTool !== postTool) return false;
  const prePath = String(pre.path || pre.command || '');
  const postPath = String(post.path || post.command || '');
  if (prePath && postPath && prePath !== postPath) return false;
  const preConv = String(pre.source_conversation_id || pre.session_id || '');
  const postConv = String(post.source_conversation_id || post.session_id || '');
  if (preConv && postConv && preConv !== postConv) return false;
  const preTs = Date.parse(pre.ts || pre.timestamp || '');
  const postTs = Date.parse(post.ts || post.timestamp || '');
  if (!Number.isNaN(preTs) && !Number.isNaN(postTs) && Math.abs(postTs - preTs) > 120000) return false;
  return true;
}

/**
 * Cursor can record the same call as preToolUse and postToolUse.
 * Keep the post event, which carries the result size.
 */
function collapsePrePostToolEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const usedPost = new Set();
  const drop = new Set();
  for (let i = 0; i < list.length; i += 1) {
    if (!isPreToolUse(list[i])) continue;
    let match = -1;
    for (let j = 0; j < list.length; j += 1) {
      if (usedPost.has(j) || !isPostToolUse(list[j])) continue;
      if (!sameToolCall(list[i], list[j])) continue;
      match = j;
      break;
    }
    if (match >= 0) {
      usedPost.add(match);
      drop.add(i);
    }
  }
  return list.filter((_, index) => !drop.has(index));
}

function collapseSessionToolEvents(events) {
  const paired = collapsePrePostToolEvents(collapsePairedShellEvents(events || []));
  const seenIds = new Set();
  const seenPrints = new Set();
  const out = [];
  for (const event of paired) {
    const isTool =
      event.type === 'tool' ||
      event.type === 'shell' ||
      event.type === 'pre_tool' ||
      event.event === 'postToolUse' ||
      event.event === 'preToolUse' ||
      event.event === 'afterShellExecution';
    if (!isTool) {
      out.push(event);
      continue;
    }
    if (event.tool_use_id) {
      const id = String(event.tool_use_id);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    } else {
      const print = toolFingerprint(event);
      if (seenPrints.has(print)) continue;
      seenPrints.add(print);
    }
    out.push(event);
  }
  return out;
}

module.exports = {
  sessionTotals,
  metricSourceEvents,
  collapseSessionToolEvents,
  isLinkedSubagentEvent,
  pricingModel,
  eventMetrics,
  hasTokenUsage,
  sameTokenMetrics,
  isParentTokenEvent,
  isSubagentTokenEvent,
  isLinkedSubagentEvent,
};
