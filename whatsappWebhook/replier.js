/**
 * Answering incoming WhatsApp messages (#1037). Runs AFTER the webhook has
 * stored the delivery and answered Meta 200 — never before.
 *
 * Who answers: the agent connected to the number (numbers.agentFor) runs a
 * real turn (agentTurn.js) and its reply goes back through Meta, split when
 * longer than WhatsApp's limit. A number with no agent: every new incoming
 * customer message — text, image, voice, document, location… — gets
 * DEFAULT_REPLY. The agent reads words only: a message without words (a
 * voice note, a photo with no caption) gets DEFAULT_REPLY too, and so does a
 * message whose agent turn failed (the failure goes to the error center).
 * Never answered: statuses, our own messages, Meta's re-sends (only rows that
 * were new are passed in), reactions and system / unsupported events
 * (NOT_ANSWERED), and anything older than Meta's 24-hour window. What we sent is stored as a 'sent' event linked to the
 * message (reply_to), so its sent → delivered → read statuses join to it by wamid.
 */
const events = require('./events');
const numbers = require('./numbers');
const meta = require('./meta');
const agentTurn = require('./agentTurn');
const { splitMessage } = require('../whatsapp/message-utils');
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

// "typing…" lasts ~25 s at Meta: refreshed every refreshMs until the first reply goes out.
const TYPING = { refreshMs: 20000 };

/** Blue ticks (+ "typing…"). Best-effort: never awaited, a failure is only logged. */
function seen(row, { typing = false } = {}) {
  if (!row.wamid) return;
  meta.markRead(row.phone_number_id, row.wamid, { typing })
    .catch(err => console.warn(`[whatsapp] could not mark ${row.wamid} read${typing ? ' / show typing' : ''}: ${err.message}`));
}

async function send(row, text, { handledBy, agentId = null, conversationId = null }) {
  const out = await meta.sendText(row.phone_number_id, row.from_phone, text);
  await events.recordSent({
    phoneNumberId: row.phone_number_id, displayPhone: row.display_phone, to: row.from_phone, text,
    wamid: out.wamid, replyTo: row.id, handledBy, agentId, conversationId,
    payload: { request: out.request, response: out.response },
  });
  return out.wamid;
}

async function defaultReply(row, { agentId = null, error = null } = {}) {
  const wamid = await send(row, DEFAULT_REPLY, { handledBy: 'default-reply', agentId });
  await events.markHandled(row.id, { handledBy: 'default-reply', agentId, error });
  return { handledBy: 'default-reply', sent: true, wamid };
}

async function agentReply(row, agentId) {
  const text = String(row.text || '').trim();
  if (!text) {
    seen(row);
    return defaultReply(row, { agentId, error: `No words for the agent to read (a ${row.msg_type} message).` });
  }
  const wamids = [];
  seen(row, { typing: true });
  const typing = setInterval(() => seen(row, { typing: true }), TYPING.refreshMs);
  if (typing.unref) typing.unref();
  const onReply = async (reply, conversationId) => {
    clearInterval(typing);   // a reply is out: "typing…" would only mislead during the tail
    for (const part of splitMessage(reply)) {
      wamids.push(await send(row, part, { handledBy: 'agent', agentId, conversationId }));
    }
  };
  let turn;
  try {
    turn = await agentTurn.answer({
      agentId, phone: row.from_phone, phoneNumberId: row.phone_number_id, contactName: row.contact_name, text, onReply,
    });
  } catch (err) {
    errorCenter.record(err, { area: 'whatsapp', code: 'whatsapp_agent_failed', detail: { eventId: row.id, wamid: row.wamid, agentId } });
    if (wamids.length) {
      // Part of the answer already went out: don't add the default reply on top.
      await events.markHandled(row.id, { handledBy: 'agent', agentId, conversationId: err.conversationId || null, error: err.message });
      return { handledBy: 'agent', sent: true, wamids, failed: true };
    }
    return defaultReply(row, { agentId, error: `The agent's turn failed — the default reply went out: ${err.message}` });
  } finally {
    clearInterval(typing);
  }
  if (!wamids.length) {
    await events.markHandled(row.id, { handledBy: 'agent', agentId, conversationId: turn.conversationId, error: 'The agent wrote nothing back.' });
    return { handledBy: 'agent', sent: false, conversationId: turn.conversationId };
  }
  await events.markHandled(row.id, { handledBy: 'agent', agentId, conversationId: turn.conversationId });
  return { handledBy: 'agent', sent: true, parts: wamids.length, wamids, conversationId: turn.conversationId, blocked: turn.blocked };
}

async function answer(row) {
  const agentId = await numbers.agentFor(row.phone_number_id);
  if (agentId) return agentReply(row, agentId);
  seen(row);
  return defaultReply(row);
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

module.exports = { DEFAULT_REPLY, NOT_ANSWERED, skipReason, handleNew, _typing: TYPING };
