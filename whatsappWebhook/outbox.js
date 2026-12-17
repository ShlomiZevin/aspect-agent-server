/**
 * Trigger messages on WhatsApp (#1087).
 *
 * A trigger (Silence, Schedule…) that speaks on a WhatsApp conversation saves
 * its message in the conversation like on any other — the engine knows
 * nothing about channels. This wrapper reads what the engine already records
 * and carries the message to the person's phone:
 *
 *   trigger_events  outcome 'spoke' + message_id  →  messages.content
 *   on a conversation with channel 'whatsapp' (metadata.whatsapp = { phone, phoneNumberId })
 *
 * deliver() runs after every trigger clock tick (server.js, /api/admin/triggers/tick),
 * so a message goes out within the minute it was written; a person pressing
 * "Run now" on a trigger card is carried by the next tick.
 *
 * Meta's rule: a free-form message only within 24 hours of the person's last
 * message to that number. Inside the window it is sent as normal text;
 * outside it is NOT sent (no templates yet, #1094) — the event's row here
 * keeps why, and the error center gets one whatsapp_trigger_not_sent with
 * the agent and conversation. Also not sent: the number is no longer
 * connected to the agent that spoke.
 *
 * Exactly once per trigger event: the event is claimed by a 'sent' row
 * (handled_by 'trigger', payload.triggerEventId) inside a transaction holding
 * an advisory lock on the event, before Meta is called. A crash between claim
 * and send loses that one message rather than sending it twice. Only events
 * from the last FRESH_MINUTES are looked at, so nothing old is ever sent.
 */
const db = require('../services/db.pg');
const meta = require('./meta');
const numbers = require('./numbers');
const events = require('./events');
const { splitMessage } = require('../whatsapp/message-utils');
const errorCenter = require('../builder/services/errorCenter');

const FRESH_MINUTES = 30;
const BATCH = 20;

/** Trigger messages on WhatsApp conversations that were not handled yet. */
async function due({ freshMinutes = FRESH_MINUTES, limit = BATCH } = {}) {
  const { rows } = await db.query(
    `SELECT te.id AS trigger_event_id, te.agent_id, te.trigger_id, te.trigger_type, te.message_id, te.conversation_id,
            c.metadata->>'agentSlug' AS agent_slug,
            c.metadata->'whatsapp'->>'phone' AS phone,
            c.metadata->'whatsapp'->>'phoneNumberId' AS phone_number_id,
            m.content AS text
       FROM trigger_events te
       JOIN conversations c ON c.id = te.conversation_id AND c.channel = 'whatsapp'
       JOIN messages m ON m.id = te.message_id
      WHERE te.outcome = 'spoke' AND te.message_id IS NOT NULL
        AND te.matched_at > now() - make_interval(mins => $1)
        AND NOT EXISTS (SELECT 1 FROM whatsapp_events w
                         WHERE w.kind = 'sent' AND w.handled_by = 'trigger' AND w.payload->>'triggerEventId' = te.id)
      ORDER BY te.matched_at
      LIMIT $2`,
    [freshMinutes, limit]);
  return rows;
}

/** Is this phone inside Meta's 24-hour window on this number? */
async function windowOpen(phone, phoneNumberId) {
  const { rows } = await db.query(
    `SELECT max(occurred_at) > (now() AT TIME ZONE 'UTC') - interval '24 hours' AS open
       FROM whatsapp_events WHERE kind = 'message' AND from_phone = $1 AND phone_number_id = $2`,
    [phone, phoneNumberId]);
  return !!(rows[0] && rows[0].open);
}

/**
 * Claim one trigger event: its 'sent' row, written once. → the row id, or
 * null when another tick already has it.
 */
async function claim(ev) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`wa:trigger:${ev.trigger_event_id}`]);
    const taken = await client.query(
      `SELECT 1 FROM whatsapp_events WHERE kind = 'sent' AND handled_by = 'trigger' AND payload->>'triggerEventId' = $1 LIMIT 1`,
      [ev.trigger_event_id]);
    if (taken.rowCount) { await client.query('ROLLBACK'); return null; }
    const id = await events.claimTriggerSend({
      phoneNumberId: ev.phone_number_id, to: ev.phone, text: ev.text, agentId: ev.agent_id, conversationId: ev.conversation_id,
      payload: { triggerEventId: ev.trigger_event_id, triggerId: ev.trigger_id, triggerType: ev.trigger_type, messageId: ev.message_id },
    }, client);
    await client.query('COMMIT');
    return id;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function notSent(ev, claimId, reason) {
  errorCenter.record(new Error(reason), {
    area: 'whatsapp', code: 'whatsapp_trigger_not_sent', agentSlug: ev.agent_slug || null, conversationId: ev.conversation_id,
    detail: { triggerEventId: ev.trigger_event_id, triggerId: ev.trigger_id, messageId: ev.message_id, eventId: claimId },
  });
  return events.finishTriggerSend(claimId, { error: reason });
}

/** Carry one claimed trigger message to the phone. → 'sent' | 'not-sent' | 'failed' */
async function deliverOne(ev, claimId) {
  if (!ev.phone || !ev.phone_number_id) {
    await notSent(ev, claimId, 'The conversation has no WhatsApp phone on it.');
    return 'not-sent';
  }
  const answering = await numbers.agentFor(ev.phone_number_id);
  if (String(answering || '') !== String(ev.agent_id)) {
    await notSent(ev, claimId, 'Not sent to WhatsApp: the number is no longer connected to this agent.');
    return 'not-sent';
  }
  if (!(await windowOpen(ev.phone, ev.phone_number_id))) {
    await notSent(ev, claimId, 'Not sent to WhatsApp: the person has not written in the last 24 hours (Meta allows only an approved template then).');
    return 'not-sent';
  }
  const parts = splitMessage(String(ev.text || '').trim());
  const wamids = [];
  try {
    for (const part of parts) {
      const out = await meta.sendText(ev.phone_number_id, ev.phone, part);
      if (!wamids.length) {
        await events.finishTriggerSend(claimId, { wamid: out.wamid, text: part, payload: { request: out.request, response: out.response } });
      } else {
        await events.recordSent({
          phoneNumberId: ev.phone_number_id, to: ev.phone, text: part, wamid: out.wamid, replyTo: null, handledBy: 'trigger',
          agentId: ev.agent_id, conversationId: ev.conversation_id,
          payload: { triggerEventId: ev.trigger_event_id, request: out.request, response: out.response },
        });
      }
      wamids.push(out.wamid);
    }
  } catch (err) {
    errorCenter.record(err, { area: 'whatsapp', code: 'whatsapp_trigger_failed', agentSlug: ev.agent_slug || null, conversationId: ev.conversation_id, detail: { triggerEventId: ev.trigger_event_id, messageId: ev.message_id, eventId: claimId } });
    // Part of it went out: the row keeps its wamid; else it says why nothing went.
    if (!wamids.length) await events.finishTriggerSend(claimId, { error: `Not sent to WhatsApp: ${err.message}` });
    return 'failed';
  }
  return 'sent';
}

/**
 * Carry every new trigger message to WhatsApp. Never throws.
 * → { sent, notSent, failed } (or { skipped } where WhatsApp isn't set up).
 */
async function deliver(opts = {}) {
  const result = { sent: 0, notSent: 0, failed: 0 };
  let list;
  try {
    list = await due(opts);
  } catch (err) {
    if (err && err.code === '42P01') return { skipped: 'WhatsApp is not set up in this environment' };
    console.error('[whatsapp] trigger outbox: could not read trigger messages:', err.message);
    return { ...result, error: err.message };
  }
  for (const ev of list) {
    try {
      const claimId = await claim(ev);
      if (!claimId) continue;
      const r = await deliverOne(ev, claimId);
      if (r === 'sent') result.sent++; else if (r === 'not-sent') result.notSent++; else result.failed++;
      console.log(`[whatsapp] trigger ${ev.trigger_id} on #${ev.conversation_id} -> ${r}`);
    } catch (err) {
      result.failed++;
      console.error(`[whatsapp] trigger outbox: event ${ev.trigger_event_id}:`, err.message);
    }
  }
  return result;
}

module.exports = { deliver, FRESH_MINUTES, _internals: { due, windowOpen, claim, deliverOne } };
