/**
 * Answering incoming WhatsApp messages (#1037). Runs AFTER the webhook has
 * stored the delivery and answered Meta 200 — never before.
 *
 * Who answers: the agent matched to the sender's phone on this number, else
 * the agent connected to the number (numbers.agentFor, #1092) — it runs a
 * real turn (agentTurn.js) and its reply goes back through Meta, split when
 * longer than WhatsApp's limit. A number with no agent: every new incoming
 * customer message — text, image, voice, document, location… — gets
 * DEFAULT_REPLY. The agent reads words: a voice note is transcribed first
 * (voice.js) — too long or unheard gets a short voice reply instead; any other
 * message without words (a photo with no caption, a sticker) gets
 * DEFAULT_REPLY, and so does a message whose agent turn failed (the failure
 * goes to the error center).
 * Never answered: statuses, our own messages, Meta's re-sends (only rows that
 * were new are passed in), reactions and system / unsupported events
 * (NOT_ANSWERED), and anything older than Meta's 24-hour window. What we sent is stored as a 'sent' event linked to the
 * message (reply_to), so its sent → delivered → read statuses join to it by wamid.
 */
const events = require('./events');
const numbers = require('./numbers');
const meta = require('./meta');
const agentTurn = require('./agentTurn');
const voice = require('./voice');
const team = require('./team');
const { splitMessage } = require('../whatsapp/message-utils');
const errorCenter = require('../builder/services/errorCenter');

const DEFAULT_REPLY = 'Hi, this is Lybi 👋 We got your message and will get back to you soon.';
// To our team only, after #reset (never written by the agent).
const RESET_REPLY = '🔄 Fresh start — your next message opens a new conversation.';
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

async function send(row, text, { handledBy, agentId = null, conversationId = null, messageId = null }) {
  const out = await meta.sendText(row.phone_number_id, row.from_phone, text);
  await events.recordSent({
    phoneNumberId: row.phone_number_id, displayPhone: row.display_phone, to: row.from_phone, text,
    wamid: out.wamid, replyTo: row.id, handledBy, agentId, conversationId, messageId,
    payload: { request: out.request, response: out.response },
  });
  return out.wamid;
}

async function defaultReply(row, { agentId = null, conversationId = null, messageId = null, error = null } = {}) {
  const wamid = await send(row, DEFAULT_REPLY, { handledBy: 'default-reply', agentId, conversationId });
  await events.markHandled(row.id, { handledBy: 'default-reply', agentId, conversationId, messageId, error });
  return { handledBy: 'default-reply', sent: true, wamid };
}

/** A voice note that wasn't transcribed (too long, or it failed): a short reply in the person's language. */
async function voiceReply(row, agentId, heard) {
  const failed = heard.status === 'failed';
  if (failed) {
    errorCenter.record(heard.error, { area: 'whatsapp', code: 'whatsapp_voice_failed', detail: { eventId: row.id, wamid: row.wamid, agentId, step: heard.error.step || null } });
  }
  const lang = voice.languageOf(await events.lastWordsFrom(row.from_phone, row.phone_number_id).catch(() => null));
  const wamid = await send(row, voice.replyFor(failed ? 'failed' : 'too-long', lang), { handledBy: 'voice-reply', agentId });
  const length = heard.seconds ? `${Math.round(heard.seconds)} s` : heard.bytes ? `${Math.round(heard.bytes / 1024)} KB` : 'unknown length';
  const error = failed ? heard.error.message : `Voice note too long (${length}) — not transcribed.`;
  await events.markHandled(row.id, { handledBy: 'voice-reply', agentId, error });
  return { handledBy: 'voice-reply', sent: true, wamid, voice: failed ? 'failed' : 'too-long' };
}

/** The team's hidden reset command (team.js): a fresh conversation, a short confirmation, no agent turn. */
async function resetReply(row, agentId) {
  seen(row);
  const { conversationId } = await agentTurn.reset({
    agentId, phone: row.from_phone, phoneNumberId: row.phone_number_id, contactName: row.contact_name,
  });
  const wamid = await send(row, RESET_REPLY, { handledBy: 'team-reset', agentId, conversationId });
  await events.markHandled(row.id, { handledBy: 'team-reset', agentId, conversationId });
  return { handledBy: 'team-reset', sent: true, wamid, conversationId };
}

async function agentReply(row, agentId) {
  const isVoice = row.msg_type === 'audio';
  const text = String(row.text || '').trim();
  // Only from a team phone; from anyone else it is an ordinary message.
  if (team.isResetCommand(text) && await team.isTeam(row.from_phone)) return resetReply(row, agentId);
  if (!text && !isVoice) {
    seen(row);
    return defaultReply(row, { agentId, error: `No words for the agent to read (a ${row.msg_type} message).` });
  }
  // A voice note: transcribed inside the phone's turn (agentTurn), so it keeps its order.
  let heard = null;
  const words = !isVoice ? text : async () => {
    try {
      heard = await voice.hear(row);
    } catch (err) {
      heard = { status: 'failed', error: err };
      return null;
    }
    if (heard.status !== 'ok') return null;
    await events.setTranscript(row.id, heard.text, {
      transcribed: true, seconds: heard.seconds ? Math.round(heard.seconds) : null, bytes: heard.bytes, mimeType: heard.mimeType, model: 'whisper-1',
    }).catch(err => console.warn(`[whatsapp] could not store the transcription of ${row.wamid}: ${err.message}`));
    return heard.text;
  };
  const wamids = [];
  seen(row, { typing: true });
  const typing = setInterval(() => seen(row, { typing: true }), TYPING.refreshMs);
  if (typing.unref) typing.unref();
  const onReply = async (reply, conversationId, messageId) => {
    clearInterval(typing);   // a reply is out: "typing…" would only mislead during the tail
    for (const part of splitMessage(reply)) {
      wamids.push(await send(row, part, { handledBy: 'agent', agentId, conversationId, messageId }));
    }
  };
  let turn;
  try {
    turn = await agentTurn.answer({
      agentId, phone: row.from_phone, phoneNumberId: row.phone_number_id, contactName: row.contact_name, text: words, onReply,
    });
  } catch (err) {
    errorCenter.record(err, { area: 'whatsapp', code: 'whatsapp_agent_failed', detail: { eventId: row.id, wamid: row.wamid, agentId } });
    // The words may already be in the conversation: the row is linked to them.
    const link = { agentId, conversationId: err.conversationId || null, messageId: err.userMessageId || null };
    if (wamids.length) {
      // Part of the answer already went out: don't add the default reply on top.
      await events.markHandled(row.id, { handledBy: 'agent', ...link, error: err.message });
      return { handledBy: 'agent', sent: true, wamids, failed: true };
    }
    return defaultReply(row, { ...link, error: `The agent's turn failed — the default reply went out: ${err.message}` });
  } finally {
    clearInterval(typing);
  }
  if (turn.skipped) return voiceReply(row, agentId, heard);
  const link = { agentId, conversationId: turn.conversationId, messageId: turn.userMessageId };
  if (!wamids.length) {
    await events.markHandled(row.id, { handledBy: 'agent', ...link, error: 'The agent wrote nothing back.' });
    return { handledBy: 'agent', sent: false, conversationId: turn.conversationId };
  }
  await events.markHandled(row.id, { handledBy: 'agent', ...link });
  return { handledBy: 'agent', sent: true, parts: wamids.length, wamids, conversationId: turn.conversationId, blocked: turn.blocked };
}

async function answer(row) {
  // The phone's own agent on this number when it is matched to one (#1092), else the number's.
  const agentId = await numbers.agentFor(row.phone_number_id, row.from_phone);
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

module.exports = { DEFAULT_REPLY, RESET_REPLY, NOT_ANSWERED, skipReason, handleNew, _typing: TYPING };
