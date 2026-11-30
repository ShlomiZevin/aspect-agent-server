/**
 * Field setup (board #1022), the customer's message — hiding the value in it,
 * or removing it, when the turn is over.
 *
 *   note(ctx, changes)   during the turn: a field became new or changed and
 *                        its message has to be acted on
 *   settle(ctx)          the end of the turn (after the reply, the offline
 *                        lane and the panels; also of a stopped or failed
 *                        turn): act, and write down what really happened
 *
 * Only a message the CUSTOMER wrote in this conversation is ever removed, and
 * only for a value a model collected — never for a value set by a person, a
 * Rule, a pinned field or one the conversation started with.
 *
 * ── Which message ───────────────────────────────────────────────────
 * The words are looked for as they were collected: first in this turn's
 * message, then in the customer's earlier ones, newest first.
 *   found      hide   → the words are replaced in that message
 *              remove → that message's whole text is replaced
 *   not found  hide   → nothing is touched, and the run says so
 *              remove → this turn's message is removed, and the run says so.
 *                       Only when we KNOW the field became new or changed this
 *                       turn: with nothing kept to compare to, an old value
 *                       collected again from a reply would cost the customer
 *                       an unrelated message.
 *
 * A field of which nothing comparable is kept is collected again and again
 * (from the agent's own reply, usually). When its words are in no message of
 * the customer the result is 'recollected', not 'not_found': nothing is known
 * to have been missed.
 *
 * ── The reply ───────────────────────────────────────────────────────
 * The agent usually says the value back ("Hello, Dana"), in the same turn, and
 * every later turn would read it there. So for hide and for remove, the same
 * words in the reply of that turn (and of the turn whose message was touched)
 * are hidden too. A reply is never removed, and other turns' replies stay.
 *
 * The row stays (its id, its time, its place in the conversation); its text
 * goes. The turn's run records are blanked, later prompts with the text and
 * the automatic title too — the same code that deletes a message (#1029).
 *
 * ── A crash ─────────────────────────────────────────────────────────
 * What has to be done is first written on the message (field names only,
 * never the value) and replaced by what was done. A turn that died leaves it
 * there; a later turn of the conversation finishes it as far as it can.
 */

const db = require('../../services/db.pg');
const { safeError } = require('../../services/safeError');
const fieldHandling = require('./fieldHandling');
const builderMemory = require('./builderMemory');
const errorCenter = require('../services/errorCenter');
const customerDeletion = require('../services/customerDeletion');

const REMOVED_MESSAGE = '[message removed]';
const hiddenMark = name => `[${name} hidden]`;
/** What the customer sees of it in their own chat: no field names. */
const CUSTOMER_HIDDEN = '[הוסתר]';
const CUSTOMER_REMOVED = '[ההודעה הוסרה]';

/** A turn this old that has not settled will not settle by itself. */
const STALE_MINUTES = 10;

// ─── Finding the words ─────────────────────────────────────────────

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The words of a value that can be looked for in a message. */
function wordsOf(value) {
  const list = Array.isArray(value) ? value : [value];
  return list
    .filter(v => typeof v === 'string' || typeof v === 'number')
    .map(v => String(v).trim())
    .filter(v => [...v].length >= 2);
}

/**
 * Whole words only, any spacing and case, with the one-letter Hebrew prefixes
 * (בחיפה, ולדנה). A number is not looked for inside another number (12 in
 * 12,000 or 12.5).
 */
function patternOf(word) {
  const body = word.split(/\s+/).map(escape).join('\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}]|\\p{N}[.,])([ובהלכמש]{0,2})(${body})(?![\\p{L}\\p{N}]|[.,]\\p{N})`, 'giu');
}

const contains = (text, value) => wordsOf(value).some(w => patternOf(w).test(text));
function hideIn(text, value, name) {
  let out = text;
  for (const w of wordsOf(value)) out = out.replace(patternOf(w), (_m, prefix) => `${prefix}${hiddenMark(name)}`);
  return out;
}

// ─── During the turn ───────────────────────────────────────────────

async function note(ctx, changes, { instanceId } = {}) {
  if (!Array.isArray(ctx.fieldChanges)) return; // a Profiler refresh: no turn, no message
  for (const c of changes) {
    const at = ctx.fieldChanges.findIndex(x => x.field === c.field);
    if (at >= 0) ctx.fieldChanges.splice(at, 1);
    ctx.fieldChanges.push({ ...c, instanceId });
  }
  if (!ctx.userMessageId) return;
  try {
    await db.query(
      `UPDATE messages SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('fieldHandling', $2::jsonb)
        WHERE id = $1 AND role = 'user'`,
      [ctx.userMessageId, JSON.stringify({
        at: new Date().toISOString(),
        pending: ctx.fieldChanges.map(({ field, message, certain }) => ({ field, message, certain })),
      })]);
  } catch (err) {
    console.error('[messageHandling] could not note:', safeError(err));
    errorCenter.swallowed(err, 'turn', 'field_handling_note_failed');
  }
}

// ─── The end of the turn ───────────────────────────────────────────

/**
 * Never throws: the reply is already the customer's. A failure is recorded
 * and what was noted on the message stays for a later turn.
 */
async function settle(ctx) {
  try {
    const changes = Array.isArray(ctx.fieldChanges) ? ctx.fieldChanges.splice(0) : [];
    const memory = ctx.memory;
    if (changes.length === 0 && !fieldHandling.isActive(memory, fieldHandling.defsOf(ctx.runnable))) return [];
    const done = changes.length ? await act(ctx, { changes, turnMessageId: ctx.userMessageId, own: ownRuns(ctx) }) : [];
    const late = await settleLeftovers(ctx);
    const results = [...done, ...late];
    if (results.length && typeof ctx.emit === 'function') {
      try { ctx.emit('message.handled', { results }); } catch { /* the stream may be gone */ }
    }
    return results;
  } catch (err) {
    console.error('[messageHandling] could not settle:', safeError(err));
    errorCenter.swallowed(err, 'turn', 'field_handling_failed');
    return [];
  }
}

/** Turns that died before they settled: finish what can still be finished. */
async function settleLeftovers(ctx) {
  const { rows } = await db.query(
    `SELECT id, metadata->'fieldHandling'->'pending' AS pending FROM messages
      WHERE conversation_id = $1 AND role = 'user' AND jsonb_typeof(metadata->'fieldHandling'->'pending') = 'array'
        AND ($2::int IS NULL OR id <> $2::int)
        AND (metadata->'fieldHandling'->>'at')::timestamptz < now() - interval '${STALE_MINUTES} minutes'
      ORDER BY id`, [Number(ctx.conversationId), ctx.userMessageId || null]);
  const out = [];
  for (const row of rows) {
    const changes = row.pending.map(p => ({
      field: p.field, message: p.message, certain: p.certain === true, hideable: p.message === 'hide',
      // The value, if it was kept. Without it the words cannot be looked for.
      value: fieldHandling.isCollected(ctx.memory, p.field) ? undefined : builderMemory.findFieldValue(ctx.memory, p.field, 'memory'),
      late: true,
    }));
    out.push(...await act(ctx, { changes, turnMessageId: row.id, own: null }));
  }
  return out;
}

/** Which run records are this turn's: [where, values] after the conversation id. */
function ownRuns(ctx) {
  if (ctx.assistantMessageId) return { where: 'conversation_id = $1 AND message_id = $2', value: Number(ctx.assistantMessageId), replyId: Number(ctx.assistantMessageId) };
  // A proactive turn that stayed silent: its runs belong to no message.
  if (ctx.turnStartedAt) return { where: 'conversation_id = $1 AND message_id IS NULL AND started_at >= $2::timestamp', value: ctx.turnStartedAt.toISOString() };
  return null;
}

const notFound = c => (c.certain ? 'not_found' : 'recollected');

async function act(ctx, { changes, turnMessageId, own }) {
  const { inTransaction, tablesHere, cleanRuns, cleanTitle, blankRuns } = customerDeletion.traces;
  return inTransaction(async client => {
    // By its number only: after an agent was renamed, its older conversations
    // still carry the old slug. Deleted meanwhile = nothing left to do.
    const { rows: [conv] } = await client.query(`SELECT id, metadata->>'name' AS name FROM conversations WHERE id = $1 FOR UPDATE`, [Number(ctx.conversationId)]);
    if (!conv) return [];
    const here = await tablesHere(client);
    const { rows } = await client.query(
      `SELECT id, role, content, created_at::text AS created_at, metadata->'fieldHandling'->>'how' AS how FROM messages
        WHERE conversation_id = $1 AND role = 'user' AND ($2::int IS NULL OR id <= $2::int) ORDER BY id DESC`,
      [conv.id, turnMessageId || null]);
    const texts = new Map(rows.map(m => [m.id, m.content]));
    const removed = new Set(rows.filter(m => m.how === 'remove').map(m => m.id));
    const touched = new Map(); // id → { how, fields }
    const touch = (id, how, field) => {
      const t = touched.get(id) || { how, fields: [] };
      if (how === 'remove') t.how = 'remove';
      t.fields.push(field);
      touched.set(id, t);
    };
    const results = [];

    // Hide first, then remove: a removed message needs no hiding in it, and
    // a hidden value must still be found when another field removes the rest.
    const original = new Map(texts);
    for (const c of [...changes].sort((a, b) => (a.message === 'remove') - (b.message === 'remove'))) {
      const found = c.value === undefined ? null
        : rows.find(m => !removed.has(m.id) && contains(original.get(m.id), c.value));
      let result;
      let messageId = null;
      if (c.message === 'hide') {
        if (found && c.hideable) {
          texts.set(found.id, hideIn(texts.get(found.id), c.value, c.field));
          touch(found.id, 'hide', c.field);
          result = 'hidden'; messageId = found.id;
        } else result = c.value === undefined ? 'not_done' : notFound(c);
      } else if (found) {
        touch(found.id, 'remove', c.field);
        result = 'removed'; messageId = found.id;
      } else if (c.certain && turnMessageId && texts.has(turnMessageId) && !removed.has(turnMessageId)) {
        touch(turnMessageId, 'remove', c.field);
        result = 'removed_turn'; messageId = turnMessageId;
      } else result = notFound(c);
      results.push({ field: c.field, message: c.message, result, messageId, ...(c.late ? { late: true } : {}) });
    }

    const at = new Date().toISOString();
    const replies = await hideInReplies(client, { convId: conv.id, changes, results, turnMessageId, turnReplyId: own && own.replyId, at });
    for (const [id, t] of touched) {
      await client.query(
        `UPDATE messages SET content = $2, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('fieldHandling', $3::jsonb) WHERE id = $1`,
        [id, t.how === 'remove' ? REMOVED_MESSAGE : texts.get(id), JSON.stringify({ how: t.how, fields: t.fields, at, results: results.filter(r => r.messageId === id) })]);
    }
    // This turn's message, when it was not touched: say what did not happen.
    if (turnMessageId && !touched.has(turnMessageId)) {
      await client.query(
        `UPDATE messages SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'fieldHandling') || CASE
            WHEN metadata->'fieldHandling'->>'how' IS NOT NULL THEN jsonb_build_object('fieldHandling', metadata->'fieldHandling')
            ELSE jsonb_build_object('fieldHandling', $2::jsonb) END WHERE id = $1`,
        [turnMessageId, JSON.stringify({ at, results })]);
    }

    if (touched.size || replies.length) {
      const victims = [...rows.filter(m => touched.has(m.id)).map(m => ({ ...m, content: original.get(m.id) })), ...replies].sort((a, b) => a.id - b.id);
      await cleanRuns(client, here, { convId: conv.id, victims, blank: true });
      await cleanTitle(client, { conv, victims });
      // The turn that collected it holds the value in its own answers, also
      // when the words were found in an earlier message.
      if (own && here.has('addon_runs')) await blankRuns(client, own.where, [conv.id, own.value]);
    }
    // On the run card of the step that collected it: what was done, or not.
    if (own && here.has('addon_runs')) {
      for (const c of changes) {
        if (!c.instanceId) continue;
        await client.query(
          `UPDATE addon_runs SET run_data = run_data || jsonb_build_object('fieldHandling', COALESCE(run_data->'fieldHandling', '[]'::jsonb) || $4::jsonb)
            WHERE ${own.where} AND instance_id = $3`,
          [conv.id, own.value, c.instanceId, JSON.stringify(results.filter(r => r.field === c.field))]);
      }
    }
    return results;
  });
}

/** The same words in the reply of the turn, hidden there. Returns the replies as they were. */
async function hideInReplies(client, { convId, changes, results, turnMessageId, turnReplyId, at }) {
  // A value collected AGAIN is not this turn's: other turns' replies stay.
  const mine = changes.filter((c, i) => c.value !== undefined && results.some(r => r.field === c.field && r.result !== 'recollected') && changes.findIndex(x => x.field === c.field) === i);
  if (!mine.length) return [];
  const turns = [...new Set([turnMessageId, ...results.map(r => r.messageId)].filter(Boolean))];
  const { rows } = await client.query(
    `SELECT a.id, a.role, a.content, a.created_at::text AS created_at FROM messages a
      WHERE a.conversation_id = $1 AND a.role = 'assistant' AND a.content <> '' AND (a.id = $3::int OR (
            a.metadata->>'proactive' IS DISTINCT FROM 'true'
        AND (SELECT max(u.id) FROM messages u WHERE u.conversation_id = $1 AND u.role = 'user' AND u.id < a.id) = ANY($2::int[])))
      ORDER BY a.id`, [convId, turns, turnReplyId || null]);
  const touched = [];
  for (const reply of rows) {
    let text = reply.content;
    const fields = [];
    for (const c of mine) {
      const next = hideIn(text, c.value, c.field);
      if (next !== text) { text = next; fields.push(c.field); }
    }
    if (!fields.length) continue;
    await client.query(
      `UPDATE messages SET content = $2, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('fieldHandling', jsonb_build_object(
          'how', 'hide', 'at', $4::text, 'fields', COALESCE(metadata->'fieldHandling'->'fields', '[]'::jsonb) || $3::jsonb)) WHERE id = $1`,
      [reply.id, text, JSON.stringify(fields), at]);
    touched.push(reply);
    for (const r of results) if (fields.includes(r.field)) r.replyHidden = true;
  }
  return touched;
}

// ─── Reading ───────────────────────────────────────────────────────

/** A message's text for the customer's own chat: what was hidden, without our field names. */
function textForCustomer(message) {
  const h = message && message.metadata && message.metadata.fieldHandling;
  if (!h || !h.how) return message.content;
  if (h.how === 'remove') return CUSTOMER_REMOVED;
  return (h.fields || []).reduce((t, f) => t.split(hiddenMark(f)).join(CUSTOMER_HIDDEN), message.content);
}

module.exports = { note, settle, textForCustomer, contains, hideIn, REMOVED_MESSAGE, CUSTOMER_HIDDEN, CUSTOMER_REMOVED, STALE_MINUTES };
