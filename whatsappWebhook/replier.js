/**
 * Answering incoming WhatsApp messages (#1037). Runs AFTER the webhook has
 * stored the delivery and answered Meta 200 — never before.
 *
 * Who answers: the agent connected to the number (numbers.agentFor). Until a
 * number has one, every new incoming customer message — text, image, voice,
 * document, location… — gets DEFAULT_REPLY.
 * Never answered: statuses, our own messages, Meta's re-sends (only rows that
 * were new are passed in), reactions and system / unsupported events
 * (NOT_ANSWERED), and anything older than Meta's 24-hour window. What we sent is stored as a 'sent' event linked to the
 * message (reply_to), so its sent → delivered → read statuses join to it by wamid.
 */
const events = require('./events');
const numbers = require('./numbers');
const meta = require('./meta');
const errorCenter = require('../builder/services/errorCenter');

const DEFAULT_REPLY = 'Hi, this is Lybi 👋 We got your message and will get back to you soon.';
const WINDOW_MS = 24 * 60 * 60 * 1000;
// Message types that are not a customer writing to us.
const NOT_ANSWERED = new Set(['reaction', 'system', 'unsupported', 'request_welcome', 'ephemeral', 'unknown']);

/** Should this new row be answered at all? → null, or why not. */
function skipReason(row, now = Date.now()) {
  if (row.kind !== 'message') return 'not a message';
  if (!row.msg_type || NOT_ANSWERED.has(row.msg_type)) return `not a customer message (${row.msg_type || 'no type'})`;
  if (!row.from_phone || !row.phone_number_id) return 'no sender or number';
  if (row.display_phone && row.from_phone === String(row.display_phone).replace(/\D/g, '')) return 'our own number';
  if (row.occurred && now - row.occurred * 1000 > WINDOW_MS) return 'outside the 24-hour window';
  return null;
}

async function answer(row) {
  const agentId = await numbers.agentFor(row.phone_number_id);
  if (agentId) {
    // An agent answers (step 2) — until then nothing is sent for a connected number.
    await events.markHandled(row.id, { handledBy: 'agent', agentId, error: 'Agent answering is not built yet.' });
    return { handledBy: 'agent', sent: false };
  }
  const sent = await meta.sendText(row.phone_number_id, row.from_phone, DEFAULT_REPLY);
  await events.recordSent({
    phoneNumberId: row.phone_number_id, displayPhone: row.display_phone, to: row.from_phone, text: DEFAULT_REPLY,
    wamid: sent.wamid, replyTo: row.id, handledBy: 'default-reply', payload: { request: sent.request, response: sent.response },
  });
  await events.markHandled(row.id, { handledBy: 'default-reply' });
  return { handledBy: 'default-reply', sent: true, wamid: sent.wamid };
}

/** Answer each new row that should be answered. Never throws. */
async function handleNew(rows) {
  const results = [];
  for (const row of rows) {
    if (skipReason(row)) continue;
    try {
      results.push(await answer(row));
    } catch (err) {
      console.error(`[whatsapp] could not answer ${row.wamid}:`, err.message);
      errorCenter.record(err, { area: 'whatsapp', code: 'whatsapp_reply_failed', detail: { eventId: row.id, wamid: row.wamid } });
      await events.markHandled(row.id, { handledBy: 'default-reply', error: err.message }).catch(() => {});
      results.push({ failed: true, error: err.message });
    }
  }
  return results;
}

module.exports = { DEFAULT_REPLY, NOT_ANSWERED, skipReason, handleNew };
