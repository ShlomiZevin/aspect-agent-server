/**
 * What a turn's runtime stream carries, per surface (#1011).
 *
 * The runtime emits the same rich events everywhere: every add-on's full
 * prompt (`addon.prompt`), its raw and parsed output (`addon.output`), the
 * resolved Targeted KB text, the Live Brain / Profiler panels. The Builder
 * chat and the full outside chat (`/<agent>/live`, Debug mode, the embedded
 * widget) render all of it. The login-gated customer chat (`/<agent>/go`)
 * renders only the reply — so those bytes (0.35–1.24 MB a turn) must never
 * leave the server for it.
 *
 * This file is the ONE place that decides it. The runtime POST hands its
 * `emit` through `emitterFor(requestedSurface, emit, { outsider })`:
 *   - someone of ours (a Builder session, our own calls — or everyone, where
 *     the access lock is off): no surface / an unknown one → the very same
 *     `emit`; a listed surface → only its whitelist;
 *   - an OUTSIDER (#1028 — no Builder session, decided by the SERVER,
 *     access/index.js): always a whitelist. What the browser asks for can
 *     only choose the smaller one ('go'); anything else is 'outside' —
 *     /live, the embed, a partner's own chat.
 *   An event type not listed is not sent at all, so a new runtime event
 *   reaches a customer only when someone adds it here on purpose.
 *
 * A field is `true` (sent as is) or a list of the sub-fields to keep.
 */

const policy = require('../../access/policy');

const SURFACES = {
  // `/<agent>/go` — what LiveChatPage (restricted) + useLiveChat use:
  // the reply tokens, the thinking state, web search pills, the crew
  // pointer and transitions (the data protection check reads them), the
  // protection notice, a fatal error, the end of the turn.
  go: {
    'conversation':       { conversationId: true, messageId: true, currentCrewId: true },
    'protection.blocked': { conversationId: true, blockId: true, detectors: true, message: true },
    'addon.start':        { instanceId: true, pluginId: true, label: true },
    'addon.token':        { instanceId: true, token: true },
    'addon.websearch':    { instanceId: true, id: true, status: true, query: true, kind: true },
    'addon.output':       { instanceId: true, label: true, transition: ['to', 'reason'] },
    'addon.error':        { instanceId: true, error: ['code', 'message'] },
    'assistant.message':  { messageId: true, text: true },
    'turn.stopped':       {},
    'done':               { totalMs: true, outcome: true },
  },
};

// Everyone outside who is not /go: the same, plus what a page may show
// besides the reply — the sources of a web search (documented for partners'
// chats) and the agent's panels, per the access policy.
const PANEL = { panelId: true, index: true, panel: true };
const OUTSIDE = {
  ...SURFACES.go,
  'addon.websearch': { ...SURFACES.go['addon.websearch'], sources: true },
  ...(policy.OUTSIDER_PANELS.brain === 'read' ? { 'brain.panel': PANEL } : {}),
  ...(policy.OUTSIDER_PANELS.profiler === 'read' ? { 'profiler.panel': PANEL } : {}),
};

/** The surface name if it has a whitelist, else null (= full stream). */
function surfaceOf(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SURFACES, value) ? value : null;
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

/** One event trimmed by a whitelist — null when it isn't on it. */
function trim(list, type, payload) {
  const allowed = list && Object.prototype.hasOwnProperty.call(list, type) && list[type];
  if (!allowed) return null;
  const out = {};
  for (const [field, rule] of Object.entries(allowed)) {
    if (!payload || payload[field] === undefined) continue;
    out[field] = rule === true ? payload[field] : pick(payload[field], rule);
  }
  return out;
}

/** One event trimmed for a named surface. */
function filterEvent(surface, type, payload) {
  return trim(SURFACES[surface], type, payload);
}

/** The emitter a runtime stream should use (see top). */
function emitterFor(surface, emit, { outsider = false } = {}) {
  const s = surfaceOf(surface);
  if (!s && !outsider) return emit;
  const list = s ? SURFACES[s] : OUTSIDE;
  return (type, payload) => {
    const trimmed = trim(list, type, payload);
    if (trimmed) return emit(type, trimmed);
    return undefined;
  };
}

module.exports = { emitterFor, filterEvent, surfaceOf, SURFACES, OUTSIDE };
