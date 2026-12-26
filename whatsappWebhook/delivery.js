/**
 * Where each message of a WhatsApp conversation got to (#1100): sent from
 * Lybi, delivered to the phone, read, or failed (with Meta's reason).
 *
 * Nothing new is recorded for it — it is read from whatsapp_events:
 *   a 'sent' row   what we sent, with the conversation message it carries
 *                  (`message_id`: an agent reply's parts, a trigger message, a
 *                  template sent from the management center — migration 085)
 *   'status' rows  Meta's sent / delivered / read / failed for that wamid
 *
 * A message sent in several parts (WhatsApp's length limit) is as far as its
 * least advanced part: delivered only when every part is, failed when any
 * part failed. A sent row without a wamid never reached Meta (a trigger
 * message that could not go out): failed, with our own reason.
 */
const db = require('../services/db.pg');

const RANK = { sent: 1, delivered: 2, read: 3 };
const STATES = ['sent', 'delivered', 'read', 'failed'];
const iso = d => (d ? new Date(d).toISOString() : null);

/** Meta's reason for a failed status, as readable as it comes. */
function reasonOf(status) {
  const e = status.errors && status.errors[0];
  if (!e) return status.text || null;
  const details = e.error_data && e.error_data.details;
  const words = [e.title || e.message, details && details !== e.title ? details : null].filter(Boolean).join(' — ');
  return `${words || 'Failed'}${e.code ? ` (${e.code})` : ''}`;
}

/** One sent row + its statuses → { state, at, reason }. */
function stateOfPart(part) {
  // notSent: it never reached Meta — the reason is ours, not Meta's.
  if (!part.wamid) return { state: 'failed', at: iso(part.occurred_at), reason: part.handle_error || null, notSent: true };
  const statuses = Array.isArray(part.statuses) ? part.statuses : [];
  const failed = statuses.find(s => s.status === 'failed');
  if (failed) return { state: 'failed', at: iso(failed.at), reason: reasonOf(failed) };
  let best = null;
  for (const s of statuses) {
    if (!RANK[s.status]) continue;
    if (!best || RANK[s.status] > RANK[best.status]) best = s;
  }
  // Meta took it (a wamid) but no status came yet: it left Lybi.
  return best ? { state: best.status, at: iso(best.at), reason: null } : { state: 'sent', at: iso(part.occurred_at), reason: null };
}

/** Several parts of one message → one state (see the header). */
function combine(parts) {
  const states = parts.map(stateOfPart);
  const failed = states.find(s => s.state === 'failed');
  if (failed) return failed;
  return states.reduce((a, b) => (RANK[b.state] < RANK[a.state] ? b : a));
}

/**
 * The delivery state of every message of this conversation that went out on
 * WhatsApp → Map(messageId → { state, at, reason, parts, template }).
 * `template`: the message went as this template ({ name, language }) — a
 * trigger outside the 24 hours, or one sent from the management center.
 * Before migration 085 → an empty Map.
 */
async function forConversation(conversationId) {
  const id = Number(conversationId);
  if (!Number.isInteger(id) || id <= 0) return new Map();
  let rows;
  try {
    rows = (await db.query(
      `SELECT s.message_id, s.wamid, s.occurred_at, s.handle_error, s.payload->'template' AS template,
              (SELECT json_agg(json_build_object('status', st.status, 'at', st.occurred_at, 'text', st.text, 'errors', st.payload->'errors'))
                 FROM whatsapp_events st WHERE st.kind = 'status' AND st.wamid = s.wamid) AS statuses
         FROM whatsapp_events s
        WHERE s.kind = 'sent' AND s.conversation_id = $1 AND s.message_id IS NOT NULL
        ORDER BY s.received_at, s.id`, [id])).rows;
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return new Map(); // no WhatsApp tables / 085 not run
    throw err;
  }
  const byMessage = new Map();
  for (const r of rows) {
    if (!byMessage.has(r.message_id)) byMessage.set(r.message_id, []);
    byMessage.get(r.message_id).push(r);
  }
  const out = new Map();
  for (const [messageId, parts] of byMessage) {
    const t = parts.find(p => p.template && p.template.name);
    out.set(messageId, { ...combine(parts), parts: parts.length, template: t ? { name: t.template.name, language: t.template.language || null } : null });
  }
  return out;
}

module.exports = { STATES, forConversation, _internals: { stateOfPart, combine, reasonOf } };
