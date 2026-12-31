/**
 * WhatsApp inbound events (#1037): Meta's webhook body → one row per event
 * in whatsapp_events (db/migrations/082_whatsapp_events.sql), and reading
 * them back.
 *
 * Meta's body: { object: 'whatsapp_business_account', entry: [{ id: <WABA>,
 *   changes: [{ field: 'messages', value: { metadata, contacts, messages,
 *   statuses, errors } }] }] }. One delivery can carry several entries,
 * changes, messages and statuses.
 */
const crypto = require('crypto');
const db = require('../services/db.pg');

const KINDS = ['message', 'sent', 'status', 'error', 'other'];

const newId = () => `wae_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
const str = (v, max) => (v === undefined || v === null || v === '' ? null : String(v).slice(0, max));
const seconds = v => (/^\d{1,12}$/.test(String(v || '')) ? Number(v) : null);

/** The words of a message, whatever its type (null when it has none). */
function textOf(m) {
  switch (m.type) {
    case 'text': return m.text && m.text.body;
    case 'image': case 'video': case 'document': case 'sticker':
      return (m[m.type] && (m[m.type].caption || m[m.type].filename)) || null;
    case 'button': return m.button && (m.button.text || m.button.payload);
    case 'interactive': {
      const i = m.interactive || {};
      const r = i.button_reply || i.list_reply;
      return r ? r.title : null;
    }
    case 'reaction': return m.reaction && m.reaction.emoji;
    case 'location': {
      const l = m.location || {};
      return [l.name, l.address].filter(Boolean).join(', ') || (l.latitude !== undefined ? `${l.latitude},${l.longitude}` : null);
    }
    default: return null;
  }
}

/** Meta's body → the rows to store (nothing for a body that is not WhatsApp's). */
function eventsOf(body) {
  if (!body || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return [];
  const rows = [];
  for (const entry of body.entry) {
    for (const change of (entry && entry.changes) || []) {
      const value = (change && change.value) || {};
      const meta = value.metadata || {};
      const base = {
        waba_id: str(entry.id, 64),
        phone_number_id: str(meta.phone_number_id, 64),
        display_phone: str(meta.display_phone_number, 32),
      };
      if (change.field !== 'messages') {
        rows.push({ ...base, kind: 'other', msg_type: str(change.field, 30), payload: value });
        continue;
      }
      const names = new Map((value.contacts || []).map(c => [c.wa_id, c.profile && c.profile.name]));
      for (const m of value.messages || []) {
        rows.push({
          ...base, kind: 'message', wamid: str(m.id, 255), from_phone: str(m.from, 32),
          contact_name: str(names.get(m.from), 255), msg_type: str(m.type, 30),
          text: textOf(m) || null, occurred: seconds(m.timestamp),
          payload: names.has(m.from) ? { ...m, _contact: (value.contacts || []).find(c => c.wa_id === m.from) } : m,
        });
      }
      for (const s of value.statuses || []) {
        rows.push({
          ...base, kind: 'status', wamid: str(s.id, 255), status: str(s.status, 30),
          to_phone: str(s.recipient_id, 32), occurred: seconds(s.timestamp), payload: s,
          text: s.errors && s.errors[0] ? str(s.errors[0].title || s.errors[0].message, 2000) : null,
        });
      }
      for (const e of value.errors || []) {
        rows.push({ ...base, kind: 'error', text: str(e.title || e.message, 2000), payload: e });
      }
    }
  }
  return rows;
}

/** Store the rows; Meta's re-sends (same message / status) are skipped. → the rows that were new (with their id). */
async function store(rows) {
  const added = [];
  for (const r of rows) {
    const id = newId();
    const res = await db.query(
      `INSERT INTO whatsapp_events (id, kind, wamid, status, phone_number_id, display_phone, waba_id,
         from_phone, to_phone, contact_name, msg_type, text, occurred_at, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
         CASE WHEN $13::bigint IS NULL THEN NULL ELSE to_timestamp($13::bigint) AT TIME ZONE 'UTC' END, $14)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [id, r.kind, r.wamid || null, r.status || null, r.phone_number_id || null, r.display_phone || null,
        r.waba_id || null, r.from_phone || null, r.to_phone || null, r.contact_name || null, r.msg_type || null,
        r.text || null, r.occurred === undefined ? null : r.occurred, JSON.stringify(r.payload || {})],
    );
    if (res.rowCount) added.push({ ...r, id });
  }
  return added;
}

/**
 * SQL: was this conversation / message deleted meanwhile (#1118)? The rows
 * written here hold the person's words and phone, so nothing of a deleted one
 * may be written after it. Waits for a delete in progress (FOR KEY SHARE).
 */
const gone = (table, p) => `(${p}::int IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${table} WHERE id = ${p}::int FOR KEY SHARE))`;
const eitherGone = (conv, msg) => `(${gone('conversations', conv)} OR ${gone('messages', msg)})`;

/**
 * One message we sent (kind 'sent'), linked to the event it answers and, when
 * it carries a conversation message, to that message (`messageId`, #1100) —
 * its sent → delivered → read statuses join it by wamid. Not written when that
 * conversation or message was deleted meanwhile.
 */
async function recordSent({
  phoneNumberId, displayPhone, to, text, wamid, replyTo, handledBy, agentId = null, conversationId = null, messageId = null,
  msgType = 'text', payload,
}, client = db) {
  const id = newId();
  await client.query(
    `INSERT INTO whatsapp_events (id, kind, wamid, phone_number_id, display_phone, to_phone, msg_type, text,
       occurred_at, payload, reply_to, handled_by, agent_id, conversation_id, message_id)
     SELECT $1,'sent',$2,$3,$4,$5,$6,$7, now(), $8::jsonb,$9,$10,$11,$12::int,$13::int
      WHERE NOT ${eitherGone('$12', '$13')}
     ON CONFLICT DO NOTHING`,
    [id, wamid, phoneNumberId, displayPhone || null, to, msgType, text, JSON.stringify(payload || {}), replyTo, handledBy, agentId,
      conversationId, messageId || null]);
  return id;
}

/**
 * A trigger message's 'sent' row, written BEFORE Meta is called (outbox.js
 * claims the trigger event with it). No wamid yet; handled_at stays empty
 * until finishTriggerSend says how it went. → the row id, or null when the
 * conversation or message was deleted meanwhile (nothing to send).
 */
async function claimTriggerSend({ phoneNumberId, to, text, agentId, conversationId, messageId = null, payload }, client = db) {
  const id = newId();
  const { rowCount } = await client.query(
    `INSERT INTO whatsapp_events (id, kind, phone_number_id, to_phone, msg_type, text, occurred_at, payload,
       handled_by, agent_id, conversation_id, message_id)
     SELECT $1,'sent',$2,$3,'text',$4, now(), $5::jsonb,'trigger',$6,$7::int,$8::int
      WHERE NOT ${eitherGone('$7', '$8')}`,
    [id, phoneNumberId || null, to || null, text || null, JSON.stringify(payload || {}), agentId || null, conversationId || null, messageId || null]);
  return rowCount ? id : null;
}

/** How a claimed trigger message went: its wamid (sent), or why it was not sent. */
async function finishTriggerSend(id, { wamid = null, text = null, payload = null, error = null }) {
  await db.query(
    `UPDATE whatsapp_events SET wamid = COALESCE($2, wamid), text = COALESCE($3, text),
            payload = payload || $4::jsonb, handled_at = now(), handle_error = $5
      WHERE id = $1`,
    [id, wamid, text, JSON.stringify(payload || {}), error ? String(error).slice(0, 2000) : null]);
}

/**
 * Say who answered an incoming message (or why nobody could), and link it to
 * the conversation and to its message there (`messageId`), so deleting either
 * finds it. Deleted meanwhile → the row stays as a bare "handled", without the
 * words, the phone, the name and Meta's id (which spells the phone).
 */
async function markHandled(eventId, { handledBy, agentId = null, conversationId = null, messageId = null, error = null }) {
  const unlessGone = (value, empty = 'NULL') => `CASE WHEN g.gone THEN ${empty} ELSE ${value} END`;
  await db.query(
    `UPDATE whatsapp_events SET handled_at = now(), handled_by = $2, agent_id = $3,
            conversation_id = ${unlessGone('$4::int')}, message_id = ${unlessGone('$6::int')}, handle_error = ${unlessGone('$5')},
            wamid = ${unlessGone('wamid')}, from_phone = ${unlessGone('from_phone')}, contact_name = ${unlessGone('contact_name')},
            text = ${unlessGone('text')}, payload = ${unlessGone('payload', "'{}'::jsonb")}
       FROM (SELECT ${eitherGone('$4', '$6')} AS gone OFFSET 0) g
      WHERE id = $1`,
    [eventId, handledBy, agentId, conversationId, error ? String(error).slice(0, 2000) : null, messageId]);
}

/** A voice note's words: the transcription becomes the message's text, marked in payload._voice. */
async function setTranscript(eventId, text, voice) {
  await db.query(
    `UPDATE whatsapp_events SET text = $2, payload = payload || jsonb_build_object('_voice', $3::jsonb) WHERE id = $1`,
    [eventId, String(text).slice(0, 20000), JSON.stringify(voice || { transcribed: true })]);
}

/** The newest words this phone wrote to this number (for the language of a short reply). */
async function lastWordsFrom(phone, phoneNumberId) {
  const { rows } = await db.query(
    `SELECT text FROM whatsapp_events
      WHERE kind = 'message' AND from_phone = $1 AND phone_number_id = $2 AND text IS NOT NULL AND text <> ''
      ORDER BY received_at DESC LIMIT 1`,
    [phone, phoneNumberId]);
  return rows[0] ? rows[0].text : null;
}

function out(r) {
  const iso = v => (v ? new Date(v).toISOString() : null);
  return {
    id: r.id, kind: r.kind, wamid: r.wamid, status: r.status,
    phoneNumberId: r.phone_number_id, displayPhone: r.display_phone, wabaId: r.waba_id,
    from: r.from_phone, to: r.to_phone, contactName: r.contact_name, type: r.msg_type, text: r.text,
    occurredAt: iso(r.occurred_at), receivedAt: iso(r.received_at),
    replyTo: r.reply_to || null, handledBy: r.handled_by || null,
    agentId: r.agent_id, conversationId: r.conversation_id, messageId: r.message_id ?? null, handledAt: iso(r.handled_at), handleError: r.handle_error,
    voice: (r.payload && r.payload._voice) || null,
  };
}

/** Newest first. { kind?, from?, limit? (1–200, default 50), before? (ISO) } */
async function list({ kind = null, from = null, limit = 50, before = null } = {}) {
  const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const where = [];
  const params = [];
  if (kind) { params.push(kind); where.push(`kind = $${params.length}`); }
  if (from) { params.push(String(from).replace(/\D/g, '')); where.push(`from_phone = $${params.length}`); }
  if (before) { params.push(before); where.push(`received_at < $${params.length}`); }
  params.push(n);
  const { rows } = await db.query(
    `SELECT * FROM whatsapp_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY received_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(out);
}

module.exports = { KINDS, eventsOf, textOf, store, recordSent, claimTriggerSend, finishTriggerSend, markHandled, setTranscript, lastWordsFrom, list, out };
