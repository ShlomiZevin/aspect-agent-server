/**
 * Provider refusal — the model provider declined a call for policy / safety
 * reasons. One place that says what such a refusal looks like, for every
 * provider we cover:
 *
 *   OpenAI     the SDK throws an APIError whose body code is a policy code.
 *              Seen on Lybi Staging (2026-12-08, GPT-5.5, Responses stream):
 *              `{ status: undefined, code: 'cyber_policy', type:
 *              'invalid_request', message: 'This content was flagged for
 *              possible cybersecurity risk. …' }` — thrown mid-stream by
 *              `openai/core/streaming.js` (the SSE data carried `error`).
 *              A prompt flagged up front is a 400 with code `invalid_prompt`
 *              ("… flagged as potentially violating our usage policy").
 *   Anthropic  usually not an error: the stream ends with `stop_reason:
 *              'refusal'`. llm.claude.js turns that into a refusal error, but
 *              only for a caller that handles refusals (`handlesRefusal:
 *              true`) — every other caller gets exactly what it got before.
 *              The error form is a 400 "Output blocked by content filtering
 *              policy".
 *
 * `detect(err)` returns `{ provider, code, message }` or null. The provider
 * services put it on the error they throw (`err.refusal`), so it survives
 * their "Failed to stream …" wrapping; `detect` reads that first.
 *
 * Who uses it: services/llm.openai.js and llm.claude.js (tag), services/llm.js
 * (a caller that handles refusals records it itself), the error center
 * (`classify` → model_refusal) and the Builder Talker (the fallback reply,
 * builder/runtime/refusalTurn.js).
 */

/** OpenAI error codes that mean "declined for policy / safety". */
const OPENAI_CODES = new Set([
  'cyber_policy',
  'invalid_prompt',
  'content_policy_violation',
  'content_filter',
]);

/**
 * The provider's own words for a policy refusal, for an error that reached us
 * without its code. Specific on purpose: "safety" alone also appears in
 * parameter errors (`safety_identifier`).
 */
const MESSAGE_PATTERN = /flagged (?:as|for) (?:potentially|possible)|violat\w* (?:our )?usage polic|content (?:management )?polic(?:y|ies)|blocked by content filtering polic|cybersecurity risk/i;

/**
 * A provider SDK error (or an OpenAI stream `error` event) → the refusal, or
 * null. `provider` is who the caller was talking to.
 */
function fromError(e, provider = 'unknown') {
  if (!e || typeof e !== 'object') return null;
  const body = e.error && typeof e.error === 'object' ? e.error : null;
  const code = String(e.code || (body && body.code) || '');
  const message = String((body && body.message) || e.message || '');
  // A server error or a rate limit is never a refusal, whatever it says.
  const status = Number(e.status) || 0;
  if (status === 429 || status >= 500) return null;
  if (OPENAI_CODES.has(code) || MESSAGE_PATTERN.test(message)) {
    return { provider, code: code || 'policy', message: message.slice(0, 500) };
  }
  return null;
}

/** A refusal error of our own (Anthropic's `stop_reason: 'refusal'`). */
function refusalError(refusal, extra = {}) {
  const err = new Error(`The model provider refused the request (${refusal.provider} ${refusal.code})${refusal.message ? `: ${refusal.message}` : ''}`);
  err.refusal = refusal;
  Object.assign(err, extra);
  return err;
}

/**
 * Is this error a provider refusal? `{ provider, code, message }` or null.
 * Reads the tag a provider service put on the error first; then the raw
 * error's code / message.
 */
function detect(err) {
  if (!err || typeof err !== 'object') return null;
  if (err.refusal && typeof err.refusal === 'object' && err.refusal.provider) return err.refusal;
  return fromError(err);
}

module.exports = { detect, fromError, refusalError, OPENAI_CODES, MESSAGE_PATTERN };
