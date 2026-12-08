/**
 * A turn the model provider refused — what the Builder runtime does about it.
 *
 * When the provider declines a Talker's call for policy / safety reasons
 * (detected in services/providerRefusal.js — OpenAI's `cyber_policy` /
 * `invalid_prompt`, Claude's `stop_reason: 'refusal'`):
 *
 *   1. The Talker does not fail: the customer gets FALLBACK in the
 *      conversation's language (addon.talker.js, `fallbackFor`).
 *   2. The turn — the customer's message and the reply — is marked on its
 *      messages (`metadata.providerRefusal`, `markTurn`) and left out of the
 *      history EVERY add-on sends a model from then on (historyService, the
 *      one place history is read, asks `isLeftOutOfHistory`). Without that,
 *      the refused message stays in the history and every later turn is
 *      refused too: the conversation is dead.
 *   3. The Talker's run says so (`refusal` on the run — run card, export, MCP)
 *      and the error center records it once, as its own kind
 *      `model_refusal_handled` (`recordHandled`), never as a failed stream.
 *
 * Builder user turns only (BuilderRunner.runTurn sets `ctx.refusalFallback`).
 * A proactive turn, Aspect / V1 crews and every turn the provider answers
 * are exactly as before.
 */

const db = require('../../services/db.pg');
const errorCenter = require('../services/errorCenter');

/** The fixed reply — short, neutral, the same for every agent. */
const FALLBACK = {
  he: 'אני לא יכולה לעזור בבקשה הזאת. אפשר לשאול אותי משהו אחר.',
  en: 'I can\'t help with that request. Feel free to ask me something else.',
};

/** The key on `messages.metadata` that marks a refused turn. */
const MARK = 'providerRefusal';

/**
 * The conversation's language for the fixed reply: the customer's own message
 * first (the Talker answers in the language the customer writes), then the
 * customer's UI language (`lang`, as the data protection message picks it),
 * then Hebrew.
 */
function languageOf(text, uiLang) {
  const s = String(text || '');
  if (/[֐-׿]/.test(s)) return 'he';
  if (/[A-Za-z]/.test(s)) return 'en';
  return uiLang === 'en' ? 'en' : 'he';
}

/** `{ lang, text }` — the fixed reply for this customer message. */
function fallbackFor(userMessage, uiLang) {
  const lang = languageOf(userMessage, uiLang);
  return { lang, text: FALLBACK[lang] };
}

/** True when this stored message must not reach a model as history. */
function isLeftOutOfHistory(row) {
  return !!(row && row.metadata && typeof row.metadata === 'object' && row.metadata[MARK]);
}

/**
 * Mark the turn's messages (the customer's and the reply) so later turns leave
 * them out. Merged into `metadata` in SQL — only this key. Awaited: the
 * offline lane right after reads history.
 */
async function markTurn(messageIds, mark) {
  const ids = (messageIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length) return;
  await db.query(
    `UPDATE messages
        SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${MARK}', $2::jsonb)
      WHERE id = ANY($1::int[])`,
    [ids, JSON.stringify(mark)],
  );
}

/**
 * The error center's record of a handled refusal — once, kind
 * `model_refusal_handled`. The turn's context (agent, conversation, reply,
 * add-on) comes from the surrounding `errorCenter.withContext`.
 */
function recordHandled(refusal, { instanceId, model }) {
  const err = new Error(`The model provider refused the request (${refusal.provider} ${refusal.code}); the customer got the fixed reply.${refusal.message ? ` Provider: ${refusal.message}` : ''}`);
  errorCenter.record(err, {
    area: 'addon',
    kind: 'model_refusal_handled',
    code: 'provider_refusal',
    group: instanceId || null,
    detail: {
      provider: refusal.provider,
      providerCode: refusal.code,
      model: model || null,
      fallbackSent: true,
      lang: refusal.lang || null,
    },
  });
}

module.exports = { FALLBACK, MARK, languageOf, fallbackFor, isLeftOutOfHistory, markTurn, recordHandled };
