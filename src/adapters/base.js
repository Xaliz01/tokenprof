'use strict';

/**
 * Adapter contract for coding-agent hook payloads.
 *
 * Each adapter:
 * - `id` — stable adapter name (e.g. "cursor")
 * - `supportedEvents` — hook event names it understands
 * - `normalize(eventName, payload, context)` → normalized event object(s)
 *   or null if the payload should be ignored
 *
 * Normalized events are appended to `.tokenprof/sessions.jsonl`.
 * Core profiler/CLI code must not branch on agent-specific payload shapes.
 */
class Adapter {
  constructor(id) {
    this.id = id;
    this.supportedEvents = [];
  }

  /**
   * @param {string} eventName
   * @param {object} payload
   * @param {{ workspaceRoot: string, now: string }} context
   * @returns {object|object[]|null}
   */
  normalize(_eventName, _payload, _context) {
    throw new Error(`Adapter ${this.id} must implement normalize()`);
  }
}

module.exports = { Adapter };
