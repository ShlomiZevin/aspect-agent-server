/**
 * Deleting a customer, a conversation or messages (board #1029) — the one
 * service every Lybi door calls: the management center, Builder Admin, the
 * Builder chat and the customer chat. WHERE customer data lives is declared
 * in customerDataMap.js; this file only knows how to walk it.
 *
 *   deleteUser({ userId, agentSlug, door, actor, onlyAgent })
 *   deleteConversation({ conversationId, agentSlug, door, actor })
 *   deleteMessages({ conversationId, messageId, alsoMessageIds, fromHereDown, agentSlug, door, actor })
 *
 * One transaction per call: everything goes or nothing does. It locks the
 * person / conversation rows first (users → conversations by id → the rest),
 * deletes place by place, counts again, and refuses to commit unless every
 * place is empty. Evidence is written in the same transaction.
 *
 * ── A turn still running ────────────────────────────────────────────
 * A turn in flight — possibly on another server copy, where the stop flag
 * does not reach — keeps writing after we commit. Every Lybi writer of
 * customer data therefore asserts, inside its own statement, that the
 * conversation (and message) still exists, with FOR KEY SHARE: addonRunsStore
 * (add-ons, offline lane, Live Brain, Profiler), builderMemory.saveMemory,
 * errorCenter, protectionEvents, whatsappWebhook/events. A writer that gets there during our
 * transaction waits for the lock, then finds nothing and writes nothing.
 * Messages, trigger events and offline counters are held by their foreign
 * keys. Updates of deleted rows touch nothing.
 *
 * ── Databases without migration 077 (Aspect's) ──────────────────────
 * Missing optional tables / columns are skipped, the evidence is null, and
 * the guards above do not need the 077 foreign key.
 *
 * What this cannot reach: DB backups, Cloud logs, model providers' own
 * retention, sent emails, downloaded exports, text pasted elsewhere.
 */

const db = require('../../services/db.pg');
const { safeError } = require('../../services/safeError');
const stopRegistry = require('../runtime/stopRegistry');
const { PLACES } = require('./customerDataMap');

const REMOVED_PROMPT = '[removed: a message in this conversation was deleted]';
const V2_KINDS = ['live', 'builder-preview', 'simulation'];
const AUTO_NAME_LENGTH = 60; // runtimeRoute's auto-name of a conversation

class DeletionError extends Error {
  constructor(message, status, code) { super(message); this.name = 'DeletionError'; this.status = status; this.code = code; }
}
const notFound = what => new DeletionError(`No such ${what} on this agent`, 404, `no_${what}`);

/** A positive integer that fits the id columns, or null. */
function idOf(v) {
  const s = String(v ?? '');
  const n = Number(s);
  return /^\d{1,10}$/.test(s) && n > 0 && n <= 2147483647 ? n : null;
}

/** Who asked — the sign-in middleware's identity when there is one (#1027). */
function actorOf(req) {
  const who = (req && (req.manageUser || req.builderUser)) || null;
  return String((who && (who.email || who.name)) || 'unknown').slice(0, 255);
}

const collapse = s => String(s ?? '').replace(/\s+/g, ' ').trim();

// ─── SQL plumbing ──────────────────────────────────────────────────

const TYPES = { conv: 'int[]', convKey: 'text[]', convExt: 'text[]', user: 'int', userKey: 'text[]', userExt: 'text[]', userPhone: 'text[]', msg: 'int[]' };

/** `:name` → $n with its type, only for the names the SQL uses. */
function bind(sql, params) {
  const values = [];
  const at = new Map();
  const text = sql.replace(/(^|[^:]):(conv|convKey|convExt|user|userKey|userExt|userPhone|msg)\b/g, (_, before, name) => {
    if (!(name in params)) throw new Error(`customerDeletion: ":${name}" is not bound here`);
    if (!at.has(name)) { values.push(params[name]); at.set(name, values.length); }
    return `${before}$${at.get(name)}::${TYPES[name]}`;
  });
  return { text, values };
}

// client.query, never db.query: that one prints the values of a failed
// statement to the log.
const run = (client, sql, params) => { const b = bind(sql, params); return client.query(b.text, b.values); };

async function inTransaction(work) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** table → Set of columns, for the declared tables that exist in this database. */
async function tablesHere(client) {
  const names = [...new Set(PLACES.map(p => p.table)), 'customer_deletions', 'tasks'];
  const { rows } = await client.query(
    `SELECT table_name AS t, column_name AS c FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`, [names]);
  const here = new Map();
  for (const r of rows) {
    if (!here.has(r.t)) here.set(r.t, new Set());
    here.get(r.t).add(r.c);
  }
  return here;
}

/**
 * The steps this database can run. Only a missing optional table / column is skipped.
 * `by` = conversation | user | message, or `retention:<kind>` (fields | context | runs,
 * the places' `retention[kind]` — dataRetention.js).
 */
function stepsFor(here, by) {
  const kind = by.startsWith('retention:') ? by.slice('retention:'.length) : null;
  const steps = [];
  for (const p of PLACES) {
    const step = kind ? (p.retention && typeof p.retention === 'object' ? p.retention[kind] : null) : p[by];
    if (!step) continue;
    const cols = here.get(p.table);
    const usable = cols && p.columns.every(c => cols.has(c) || !new RegExp(`\\b${c}\\b`).test(`${step.match} ${step.set || ''}`));
    if (usable) steps.push({ table: p.table, ...step });
    else if (p.core) throw new Error(`customerDeletion: ${p.table} is missing in this database`);
  }
  return steps;
}

async function runSteps(client, steps, params, counts) {
  for (const s of steps) {
    const sql = s.set ? `UPDATE ${s.table} SET ${s.set} WHERE ${s.match}` : `DELETE FROM ${s.table} WHERE ${s.match}`;
    const { rowCount } = await run(client, sql, params);
    counts[s.table] = (counts[s.table] || 0) + rowCount;
  }
}

/** Nothing may still match: what was deleted is gone, what was unlinked no longer points here. */
async function assertEmpty(client, steps, params) {
  for (const s of steps) {
    const { rows } = await run(client, `SELECT EXISTS (SELECT 1 FROM ${s.table} WHERE ${s.match}) AS left`, params);
    if (rows[0].left) throw new Error(`customerDeletion: rows were left in ${s.table} — nothing was deleted`);
  }
}

// ─── Evidence ──────────────────────────────────────────────────────

/** Board tasks that link to these conversations — counted, never edited. null = could not be counted. */
async function taskIdsLinking(convIds) {
  if (!convIds.length) return [];
  try {
    return await inTransaction(async client => {
      const here = await tablesHere(client);
      if (!here.get('tasks') || !here.get('tasks').has('description')) return [];
      // Descriptions may hold megabytes of pasted screenshots.
      await client.query(`SET LOCAL statement_timeout = '5s'`);
      const { rows } = await client.query(
        `SELECT id FROM tasks WHERE description LIKE ANY($1::text[]) AND description ~ $2 ORDER BY id`,
        [convIds.flatMap(id => [`%/c/${id}%`, `%c=${id}%`]), `(/c/|[?&;]c=)(${convIds.join('|')})([^0-9]|$)`]);
      return rows.map(r => Number(r.id));
    });
  } catch (err) {
    console.warn('[customer-deletion] could not look for linked tasks:', safeError(err));
    return null;
  }
}

/** The deletion's record: internal numbers and counts, nothing personal. null where 077 has not run. */
async function writeEvidence(client, here, e) {
  if (!here.has('customer_deletions')) return null;
  const { rows } = await client.query(
    `INSERT INTO customer_deletions (what, door, actor, agent_slug, user_id, conversation_ids, counts, task_ids)
     VALUES ($1, $2, $3, $4, $5, $6::int[], $7::jsonb, $8::int[]) RETURNING id`,
    [e.what, e.door, e.actor || 'unknown', e.agentSlug || null, e.userId || null, e.convIds,
      JSON.stringify(e.counts), e.taskIds]);
  return Number(rows[0].id);
}

const dropZeros = counts => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));

// ─── A conversation ────────────────────────────────────────────────

/** Lock one V2 conversation of this agent; 404 for anything else (another agent's, an Alfred chat, a V1 one). */
async function lockConversation(client, conversationId, agentSlug) {
  const id = idOf(conversationId);
  if (!id) throw notFound('conversation');
  const { rows } = await client.query(
    `SELECT c.id, c.external_id, c.kind, c.metadata->>'kind' AS surface, c.metadata->>'name' AS name, lower(a.url_slug) AS slug
       FROM conversations c JOIN agents a ON a.id = c.agent_id WHERE c.id = $1 FOR UPDATE OF c`, [id]);
  const c = rows[0];
  if (!c || c.kind !== 'user' || !V2_KINDS.includes(c.surface) || c.slug !== String(agentSlug || '').toLowerCase()) throw notFound('conversation');
  return c;
}

const conversationParams = convs => ({
  conv: convs.map(c => c.id),
  convKey: convs.map(c => String(c.id)),
  convExt: convs.map(c => c.external_id).filter(Boolean),
});

/**
 * Delete these conversations whole, inside the caller's transaction, which
 * already holds their rows FOR UPDATE. Every place's `conversation` step,
 * then nothing may be left. Adds to `counts`. Shared with retention.
 */
async function removeConversations(client, here, convs, counts) {
  const steps = stepsFor(here, 'conversation');
  const params = conversationParams(convs);
  await runSteps(client, steps, params, counts);
  await assertEmpty(client, steps, params);
}

async function deleteConversation({ conversationId, agentSlug, door, actor }) {
  const id = idOf(conversationId);
  if (!id) throw notFound('conversation');
  const taskIds = await taskIdsLinking([id]);
  const out = await inTransaction(async client => {
    const conv = await lockConversation(client, id, agentSlug);
    stopRegistry.stop(stopRegistry.convKey(id));
    const here = await tablesHere(client);
    const counts = {};
    await removeConversations(client, here, [conv], counts);
    const evidence = await writeEvidence(client, here, {
      what: 'conversation', door, actor, agentSlug, convIds: [id], counts: dropZeros(counts), taskIds,
    });
    return { counts: dropZeros(counts), evidence };
  });
  return { deleted: true, conversationId: id, ...out, taskIds };
}

// ─── A person ──────────────────────────────────────────────────────

/**
 * Delete a person and everything about them, on every agent.
 *
 * `agentSlug` — they must belong to this agent (a conversation on it, or
 * created for it), else 404. `onlyAgent` — and to no other agent, else 409
 * `user_shared` (the management center; re-checked under the lock, so a
 * conversation started on another agent meanwhile is never swept along).
 */
async function deleteUser({ userId, agentSlug, door, actor, onlyAgent = false }) {
  const id = idOf(userId);
  if (!id) throw notFound('user');
  const { rows: before } = await db.query('SELECT id FROM conversations WHERE user_id = $1', [id]);
  const taskIds = await taskIdsLinking(before.map(r => r.id));
  const slug = String(agentSlug || '').toLowerCase();
  const out = await inTransaction(async client => {
    const { rows: [user] } = await client.query('SELECT id, external_id, lower(tenant) AS tenant FROM users WHERE id = $1 FOR UPDATE', [id]);
    if (!user) throw notFound('user');
    const { rows: convs } = await client.query(
      `SELECT c.id, c.external_id, lower(a.url_slug) AS slug
         FROM conversations c JOIN agents a ON a.id = c.agent_id
        WHERE c.user_id = $1 ORDER BY c.id FOR UPDATE OF c`, [id]);
    if (user.tenant !== slug && !convs.some(c => c.slug === slug)) throw notFound('user');
    if (onlyAgent && (convs.some(c => c.slug !== slug) || (user.tenant && user.tenant !== slug))) {
      throw new DeletionError('This user also belongs to other agents', 409, 'user_shared');
    }
    for (const c of convs) stopRegistry.stop(stopRegistry.convKey(c.id));

    const here = await tablesHere(client);
    const ofConversations = stepsFor(here, 'conversation');
    const ofUser = stepsFor(here, 'user');
    const params = { ...conversationParams(convs), user: id, userKey: [String(id), user.external_id].filter(Boolean), userExt: [user.external_id].filter(Boolean),
      userPhone: (/^wa_(\d+)$/.exec(user.external_id || '') || []).slice(1) };
    const counts = {};
    // The person's own rows first, then the conversations, then `users` last.
    await runSteps(client, ofUser.filter(s => s.table !== 'users'), params, counts);
    await runSteps(client, ofConversations, params, counts);
    await runSteps(client, ofUser.filter(s => s.table === 'users'), params, counts);
    await assertEmpty(client, [...ofConversations, ...ofUser], params);
    const convIds = convs.map(c => c.id);
    const evidence = await writeEvidence(client, here, {
      what: 'user', door, actor, agentSlug, userId: id, convIds, counts: dropZeros(counts), taskIds,
    });
    return { conversations: convIds.length, counts: dropZeros(counts), evidence };
  });
  return { deleted: true, userId: id, ...out, taskIds };
}

// ─── The traces of a message ───────────────────────────────────────

// What a blanked run keeps: that the step ran, when, how long, what it cost.
const RUN_KEEPS = ['instanceId', 'label', 'modelLabel', 'lane', 'tokens', 'durationMs', 'firstTokenMs', 'historyMode', 'historyCount', 'broke', 'fieldHandling'];
const REMOVED_RUN = '[removed: field setup]';
const blankRunsSql = (where, keep, text) => `UPDATE addon_runs SET run_data =
   COALESCE((SELECT jsonb_object_agg(k.key, k.value) FROM jsonb_each(run_data) k WHERE k.key = ANY(${keep}::text[])), '{}'::jsonb)
   || jsonb_build_object('prompt', ${text}::text,'rawOutput', '', 'parsedOutput', NULL, 'memoryWrites', '[]'::jsonb, 'blanked', true)
 WHERE ${where}`;

/** Runs matching `where`, deleted — or with `blank`, kept without any of their words (field setup, #1022). */
async function dropRuns(client, where, values, blank) {
  if (!blank) return (await client.query(`DELETE FROM addon_runs WHERE ${where}`, values)).rowCount;
  const n = values.length;
  return (await client.query(blankRunsSql(where, `$${n + 1}`, `$${n + 2}`), [...values, RUN_KEEPS, REMOVED_RUN])).rowCount;
}
const blankRuns = (client, where, values) => dropRuns(client, where, values, true);

/**
 * The run records that hold the words of these messages: the turn's own, and
 * later prompts. Shared by deleting messages (#1029) and by field setup's
 * hide / remove (#1022, `blank`: the runs stay, their words go).
 */
async function cleanRuns(client, here, { convId, victims, fromHereDown = false, blank = false }) {
  const ids = victims.map(m => m.id);
  const pivot = victims[0];
  const counts = {};
  const drop = (where, values) => dropRuns(client, where, values, blank);

  // Runs of the deleted replies, and of the turn each deleted customer
  // message started — up to the next customer message, a proactive message
  // in between not being part of it. The range also catches the runs of a
  // reply row that no longer exists (a turn that ended without text).
  let runs = 0;
  if (here.has('addon_runs')) {
    runs += await drop('conversation_id = $1 AND message_id = ANY($2::int[])', [convId, ids]);
    if (fromHereDown) {
      runs += await drop(
        `conversation_id = $1
            AND (message_id >= $2 OR (message_id IS NULL AND started_at >= $3::timestamp))`,
        [convId, pivot.id, pivot.created_at]);
    } else {
      for (const m of victims.filter(v => v.role === 'user')) {
        runs += await drop(
          `conversation_id = $1 AND message_id >= $2
              AND message_id < COALESCE((SELECT min(n.id) FROM messages n
                   WHERE n.conversation_id = $1 AND n.role = 'user' AND n.id > $2), 2147483647)
              AND NOT EXISTS (SELECT 1 FROM messages p WHERE p.id = addon_runs.message_id AND p.metadata->>'proactive' = 'true')`,
          [convId, m.id]);
      }
    }
    counts.addon_runs = runs;

    // Later prompts that carried the text (as written, or inside JSON).
    const texts = [...new Set(victims.filter(m => collapse(m.content))
      .flatMap(m => [collapse(m.content), collapse(JSON.stringify(String(m.content).trim()).slice(1, -1))]))];
    if (texts.length) {
      counts.prompts_blanked = (await client.query(
        `UPDATE addon_runs SET run_data = jsonb_set(run_data, '{prompt}', to_jsonb($3::text))
          WHERE conversation_id = $1 AND (message_id > $4 OR message_id IS NULL) AND jsonb_typeof(run_data->'prompt') = 'string'
            AND EXISTS (SELECT 1 FROM unnest($2::text[]) t
                         WHERE position(t IN regexp_replace(run_data->>'prompt', '\\s+', ' ', 'g')) > 0)`,
        [convId, texts, REMOVED_PROMPT, ids[0]])).rowCount;
    }
  }
  return counts;
}

/** The conversation's automatic title is the first words of a message. */
async function cleanTitle(client, { conv, victims }) {
  const title = t => collapse(t).slice(0, AUTO_NAME_LENGTH);
  if (conv.name && victims.some(m => m.role === 'user' && title(m.content) === conv.name)) {
    await client.query(`UPDATE conversations SET metadata = metadata - 'name' WHERE id = $1`, [conv.id]);
  }
}

/**
 * Customer messages on a WhatsApp conversation with no row in the WhatsApp
 * log that can be tied to them: old rows of a text that was changed since (a
 * hidden field, #1022), or words written outside WhatsApp. Counted into the
 * result and the evidence, never passed over in silence.
 */
async function notInWhatsAppLog(client, here, ids) {
  const step = here.get('whatsapp_events') && stepsFor(here, 'message').find(s => s.table === 'whatsapp_events');
  if (!step) return 0;
  let n = 0;
  const { rows } = await client.query(
    `SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = ANY($1::int[]) AND m.role = 'user' AND m.content <> '' AND c.metadata ? 'whatsapp'`, [ids]);
  for (const { id } of rows) {
    if (!(await run(client, `SELECT EXISTS (SELECT 1 FROM whatsapp_events WHERE ${step.match}) AS found`, { msg: [id] })).rows[0].found) n++;
  }
  return n;
}

// ─── Messages ──────────────────────────────────────────────────────

/**
 * Delete one message (with `alsoMessageIds`, e.g. its reply), or everything
 * from it down (by id).
 *
 * Runs hang on the REPLY, so deleting the customer's message alone must also
 * drop the runs of the turn it started — that is where their words are. The
 * prompts of later runs that contain a deleted text are blanked. Fields,
 * summaries and panels stay: they cannot be traced to one message, and the
 * screens say so.
 */
async function deleteMessages({ conversationId, messageId, alsoMessageIds = [], fromHereDown = false, agentSlug, door, actor }) {
  const convId = idOf(conversationId);
  const pivotId = idOf(messageId);
  if (!convId) throw notFound('conversation');
  if (!pivotId) throw notFound('message');
  const also = (Array.isArray(alsoMessageIds) ? alsoMessageIds : []).map(idOf).filter(Boolean);
  const out = await inTransaction(async client => {
    const conv = await lockConversation(client, convId, agentSlug);
    const { rows: victims } = await client.query(
      `SELECT id, role, content, created_at::text AS created_at, metadata->>'proactive' AS proactive FROM messages
        WHERE conversation_id = $1 AND ${fromHereDown ? 'id >= $2' : 'id = ANY($2::int[])'} ORDER BY id`,
      [convId, fromHereDown ? pivotId : [pivotId, ...also]]);
    const pivot = victims.find(m => m.id === pivotId);
    if (!pivot) throw notFound('message');

    const here = await tablesHere(client);
    const ids = victims.map(m => m.id);
    if (fromHereDown) stopRegistry.stop(stopRegistry.convKey(convId));
    const params = { msg: ids };
    const counts = {};

    Object.assign(counts, await cleanRuns(client, here, { convId, victims, fromHereDown }));

    const steps = stepsFor(here, 'message');
    counts.whatsapp_not_found = await notInWhatsAppLog(client, here, ids);
    await runSteps(client, steps, params, counts);

    await cleanTitle(client, { conv, victims });

    await assertEmpty(client, steps, params);
    const evidence = await writeEvidence(client, here, {
      what: fromHereDown ? 'messages_from' : 'message', door, actor, agentSlug, convIds: [convId], counts: dropZeros(counts), taskIds: null,
    });
    return { messages: ids.length, counts: dropZeros(counts), evidence };
  });
  return { deleted: true, conversationId: convId, ...out };
}

module.exports = {
  deleteUser, deleteConversation, deleteMessages, actorOf, DeletionError, REMOVED_PROMPT,
  // For field setup's hide / remove (runtime/messageHandling.js, #1022).
  traces: { inTransaction, tablesHere, cleanRuns, cleanTitle, blankRuns },
  // For retention (dataRetention.js): the same walk over the same map.
  walk: { inTransaction, tablesHere, stepsFor, run, runSteps, assertEmpty, removeConversations, conversationParams, dropZeros, V2_KINDS },
  _internal: { bind, stepsFor, tablesHere, idOf, taskIdsLinking },
};
