/**
 * Data retention — how long each AGENT keeps each kind of data, and the
 * automatic deletion when that time has passed (#1118; per environment before).
 *
 * ── What is kept, per kind ───────────────────────────────────────────
 * One period per agent and kind (RETENTION_KINDS): conversations (messages and
 * replies), fields (collected values), context (what the steps thought and
 * wrote: thinking, summaries, KB retrieval, Live Brain, Profiler) and run
 * records (add-on runs with their full prompts, trigger events, error
 * events, thinking steps). A period is null ("keep", the default) or one of
 * CHOICES days. An agent that was never set loses nothing.
 *
 * ── Where the periods live ───────────────────────────────────────────
 * agent_retention (migration 092), append-only: the newest row of an agent is
 * its setting, the others are who changed what and when. By the agent's id and
 * outside its versions, so a save, a publish or a restore never changes it. A
 * deleted agent's periods keep working on its conversations.
 *
 * ── Whose conversation it is ─────────────────────────────────────────
 * Only by the agent's id on the conversation (conversationAgent.js), never by
 * its address: an address can move to another agent. No id = unknown = never
 * deleted.
 *
 * ── What "older than N days" means ───────────────────────────────────
 * Everything here belongs to a conversation, so ONE clock for every kind:
 * the conversation's LAST ACTIVITY — its newest message, or its creation
 * when it has none. A conversation quiet for N days loses that kind of data
 * whole; a conversation still in use loses nothing, so an active
 * conversation never ends up with half a history, fields that vanish in
 * the middle, or a trigger that forgets it already fired. The conversations
 * period deletes the conversation and everything about it, exactly as a
 * person deleting it would (customerDeletion.removeConversations) — so a
 * conversations period shorter than another kind's wins over it.
 *
 * Only Lybi conversations are swept: conversations.kind 'user' with a
 * Builder V2 surface (live, builder-preview, simulation). Aspect / V1 chats,
 * Alfred chats and the people themselves (users rows, user-level context)
 * are never touched.
 *
 * WHERE each kind lives is customerDataMap.js — the same list deletion
 * walks (`retention` on each place), so the two cannot disagree.
 *
 * ── Before a shorter period ──────────────────────────────────────────
 * `preview` counts exactly what the next sweep would delete. `setSettings`
 * takes the counts the person saw, counts again in its own transaction, and
 * refuses (409 confirm_needed, with the new counts) when there is more now.
 *
 * ── How it runs ──────────────────────────────────────────────────────
 * No Cloud Scheduler (staging's clock is off on purpose). Each Cloud Run
 * copy checks every CHECK_MS while it is up (and soon after it starts):
 * nothing set → nothing. Otherwise it claims a LEASE row (one atomic
 * conditional UPSERT in provider_config, as the trigger clock does — never
 * a session lock held on a pooled connection) and, under it, sweeps every
 * agent whose last sweep is SWEEP_EVERY_MS old, one after the other. Several
 * copies, a restart, "run now" while it runs: one sweep at a time, the others
 * return at once. One agent's failure never stops the next agent.
 * A local server never sweeps by itself (it may point at a shared
 * database); "run now" works anywhere.
 *
 * An agent's idle conversations go in batches of BATCH. Each batch is
 * its own short transaction: read the agent's period again (a period changed
 * meanwhile ends that kind), lock the conversations (FOR UPDATE SKIP
 * LOCKED — a conversation busy right now waits for the next sweep), check
 * again in a NEW statement that each is still idle (a customer who wrote
 * meanwhile is seen, and holds the lock out), run the steps, count again,
 * and write the counts into the sweep's record in the SAME transaction.
 * A batch that fails is tried again one conversation at a time: the one that
 * can't be deleted stays whole and is named on the record.
 *
 * ── The record ───────────────────────────────────────────────────────
 * Every sweep of an agent is a row in customer_deletions (migration 079):
 * what = 'retention', agent_slug, actor 'automatic' or who pressed "run now",
 * the conversations deleted whole, and counts = { agentId, state, trigger,
 * periods, kinds: { kind: { table: rows } }, finishedAt, durationMs, error?,
 * notDeleted? }. Without migrations 079 and 092 no sweep runs.
 *
 * ── The environment-wide setting of before ───────────────────────────
 * provider_config 'data_retention' is gone. If one is found with a period in
 * it, nothing is swept and every surface says so — never ignored silently.
 */

const db = require('../../services/db.pg');
const { safeError, safeMessage } = require('../../services/safeError');
const { RETENTION_KINDS } = require('./customerDataMap');
const { walk } = require('./customerDeletion');
const { REAL_SQL } = require('../runtime/conversationAudience');
const { AGENT_KEY } = require('./conversationAgent');

const KINDS = RETENTION_KINDS;
const CHOICES = [7, 30, 90, 365];
const OLD_SETTINGS_KEY = 'data_retention'; // per environment, before #1118
const MAX_NOT_DELETED = 20;
const LEASE_KEY = 'data_retention_lease';
const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
const CHECK_MS = 15 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;
const LEASE_MS = 10 * 60 * 1000;
const BATCH = 100;
const IS_CLOUD = !!process.env.K_SERVICE;

class RetentionError extends Error {
  constructor(message, status, code, extra = {}) { super(message); this.name = 'RetentionError'; this.status = status; this.code = code; Object.assign(this, extra); }
}

const log = msg => console.log(`[retention] ${msg}`);

// ─── The periods ───────────────────────────────────────────────────

const keepAll = () => Object.fromEntries(KINDS.map(k => [k, null]));

const COLUMNS = { conversations: 'conversations_days', fields: 'fields_days', context: 'context_days', runs: 'runs_days' };
const iso = v => (v instanceof Date ? v.toISOString() : v ? new Date(v).toISOString() : null);

/** An agent_retention row (or none) → its periods. Anything that is not a choice reads as keep. */
function settingsOf(row) {
  const periods = keepAll();
  if (row) for (const k of KINDS) periods[k] = CHOICES.includes(row[COLUMNS[k]]) ? row[COLUMNS[k]] : null;
  return { periods, changedAt: row ? iso(row.changed_at) : null, changedBy: row ? row.changed_by : null };
}

const tableHere = async (q = db) => !!(await q.query(`SELECT to_regclass('agent_retention') IS NOT NULL AS t`)).rows[0].t;

/** One agent's periods. `q` = db, or a client inside a transaction. */
async function getSettings(agentId, q = db) {
  if (!(await tableHere(q))) return settingsOf(null);
  const { rows } = await q.query('SELECT * FROM agent_retention WHERE agent_id = $1 ORDER BY id DESC LIMIT 1', [String(agentId)]);
  return settingsOf(rows[0]);
}

/** Every agent that was ever set: [{ agentId, slug, name, periods, changedAt, changedBy }] (slug and name as of the change). */
async function allSettings() {
  if (!(await tableHere())) return [];
  const { rows } = await db.query('SELECT DISTINCT ON (agent_id) * FROM agent_retention ORDER BY agent_id, id DESC');
  return rows.map(r => ({ agentId: r.agent_id, slug: r.agent_slug, name: r.agent_name, ...settingsOf(r) }));
}

/** Who changed what, newest first. */
async function historyOf(agentId, limit = 20) {
  if (!(await tableHere())) return [];
  const { rows } = await db.query('SELECT * FROM agent_retention WHERE agent_id = $1 ORDER BY id DESC LIMIT $2', [String(agentId), limit]);
  return rows.map(r => ({ id: Number(r.id), via: r.via, ...settingsOf(r) }));
}

/**
 * The agent a door names: { slug } or { id } → { id, slug, name, deleted }.
 * A deleted agent is known by its id, as long as it was set once.
 */
async function resolveAgent({ slug, id }) {
  const { rows } = await db.query(
    `SELECT a.id, a.slug, COALESCE(NULLIF(v.body->>'name', ''), a.slug) AS name
       FROM builder_agents a LEFT JOIN builder_agent_versions v ON v.id = a.active_version_id
      WHERE ${id ? 'a.id = $1' : 'a.slug = $1'} LIMIT 2`, [String(id || slug || '')]);
  if (rows.length > 1) throw new RetentionError(`More than one agent has the address "${slug}": say which by its id.`, 409, 'agent_ambiguous');
  if (rows.length) return { ...rows[0], deleted: false };
  const gone = id ? (await allSettings()).find(s => s.agentId === String(id)) : null;
  if (gone) return { id: gone.agentId, slug: gone.slug, name: gone.name || gone.slug || gone.agentId, deleted: true };
  throw new RetentionError(`No such agent: ${String(slug || id).slice(0, 100)}`, 404, 'no_agent');
}

/** The environment-wide setting of before #1118, when it still holds a period (or can't be read). */
async function oldSetting() {
  const { rows } = await db.query('SELECT value FROM provider_config WHERE key = $1 LIMIT 1', [OLD_SETTINGS_KEY]);
  if (!rows.length || !rows[0].value) return false;
  try {
    const saved = JSON.parse(rows[0].value);
    return Object.values((saved && saved.periods) || {}).some(v => v !== null);
  } catch { return true; }
}

/**
 * { kind: 'keep' | null | days } → the same, checked. Throws 400 'bad_retention'
 * with one sentence for anything else. Numbers may arrive as strings ("30").
 */
function validatePatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RetentionError(`Send an object of kinds: ${KINDS.join(', ')}.`, 400, 'bad_retention');
  }
  const keys = Object.keys(input);
  const unknown = keys.filter(k => !KINDS.includes(k));
  if (unknown.length) throw new RetentionError(`Unknown kind(s): ${unknown.join(', ')}. The kinds are ${KINDS.join(', ')}.`, 400, 'bad_retention');
  if (!keys.length) throw new RetentionError(`Nothing to change. Send one or more of ${KINDS.join(', ')}.`, 400, 'bad_retention');
  const out = {};
  for (const k of keys) {
    const v = input[k];
    if (v === null || v === 'keep') { out[k] = null; continue; }
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    if (!CHOICES.includes(n)) {
      throw new RetentionError(`${k}: "${String(v).slice(0, 20)}" is not a choice. Use "keep" or one of ${CHOICES.join(', ')} (days).`, 400, 'bad_retention');
    }
    out[k] = n;
  }
  return out;
}

const lockSetting = (client, agentId, shared) =>
  client.query(`SELECT pg_advisory_xact_lock${shared ? '_shared' : ''}(hashtext($1))`, [`agent_retention:${agentId}`]);

/** The kinds that would be kept for less time than now. */
const shorterIn = (now, next) => KINDS.filter(k => next[k] && (!now[k] || next[k] < now[k]));

/**
 * Change some of one agent's periods; the rest stay. Returns the new settings.
 * `expected` = { kind: conversations } the person saw and agreed to delete.
 * More than that now → 409 confirm_needed with the counts, nothing saved.
 */
async function setSettings(agent, input, { actor, via = 'manage', expected = null } = {}) {
  const patch = validatePatch(input);
  if (!(await tableHere())) throw new RetentionError('This environment needs database migration 092 first: nothing was saved.', 409, 'not_ready');
  const who = String(actor || 'unknown').slice(0, 255);
  const saved = await walk.inTransaction(async client => {
    await lockSetting(client, agent.id, false);
    const current = await getSettings(agent.id, client);
    const periods = { ...current.periods, ...patch };
    const shorter = shorterIn(current.periods, periods);
    let counts = null;
    if (shorter.length) {
      const all = await previewWith(client, agent.id, periods);
      counts = Object.fromEntries(shorter.map(k => [k, all[k]]));
      const agreed = k => (expected && Number.isInteger(Number(expected[k])) ? Number(expected[k]) : 0);
      if (shorter.some(k => counts[k].conversations > agreed(k))) {
        throw new RetentionError('This deletes data for good: it is saved only with the counts it would delete now.', 409, 'confirm_needed', { counts });
      }
    }
    if (KINDS.every(k => periods[k] === current.periods[k])) return current;
    const { rows } = await client.query(
      `INSERT INTO agent_retention (agent_id, agent_slug, agent_name, conversations_days, fields_days, context_days, runs_days, changed_by, via, expected)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) RETURNING *`,
      [agent.id, agent.slug || null, agent.name || null, periods.conversations, periods.fields, periods.context, periods.runs, who, via, counts ? JSON.stringify(counts) : null]);
    return settingsOf(rows[0]);
  });
  log(`${agent.slug || agent.id}: periods set by ${who}: ${KINDS.map(k => `${k}=${saved.periods[k] || 'keep'}`).join(' ')}`);
  return saved;
}

/** True when some period is set — `periods` an object of the kinds. */
const anySet = periods => KINDS.some(k => periods[k]);

// ─── Which conversations ───────────────────────────────────────────

const LAST_ACTIVITY = `GREATEST(c.created_at, COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at))`;
// $1 = the V2 surfaces, $2 = the agent's id, $3 = days. Timestamps are stored as UTC wall time.
const IDLE = `c.kind = 'user' AND c.metadata->>'kind' = ANY($1::text[]) AND c.metadata->>'${AGENT_KEY}' = $2::text
  AND ${LAST_ACTIVITY} < timezone('UTC', now()) - make_interval(days => $3::int)`;

/** The kind's steps on this database. */
function stepsOf(here, kind) {
  return kind === 'conversations' ? walk.stepsFor(here, 'conversation') : walk.stepsFor(here, `retention:${kind}`);
}

/**
 * "This conversation has something of that kind": the kind's own matches,
 * for one conversation. Only `:conv` may appear in a retention step.
 */
function hasSomething(steps) {
  return steps.map(s => {
    const sql = s.match.replace(/:conv\b/g, 'ARRAY[c.id]');
    if (/(^|[^:]):[a-z]\w*/i.test(sql.replace(/'[^']*'/g, ''))) throw new Error(`dataRetention: a ${s.table} retention step may use only :conv`);
    return `EXISTS (SELECT 1 FROM ${s.table} WHERE ${sql})`;
  }).join(' OR ');
}

/** The next idle conversations of this agent after `afterId` that hold something of this kind. */
async function nextBatch(here, agentId, kind, days, afterId) {
  const steps = stepsOf(here, kind);
  if (kind !== 'conversations' && !steps.length) return [];
  const filter = kind === 'conversations' ? '' : `AND (${hasSomething(steps)})`;
  const { rows } = await db.query(
    `SELECT c.id FROM conversations c WHERE c.id > $4 AND ${IDLE} ${filter} ORDER BY c.id LIMIT ${BATCH}`,
    [walk.V2_KINDS, String(agentId), days, afterId]);
  return rows.map(r => Number(r.id));
}

/**
 * What a sweep of this agent would delete now with these periods, per kind:
 * { conversations, real, from, to, tables: { table: rows } } — `real` = of real
 * customers, from / to = the last activity of the oldest and the newest one.
 * What goes with its whole conversation is not counted again under another kind.
 */
async function previewWith(client, agentId, periods) {
  const here = await walk.tablesHere(client);
  const out = {};
  let whole = [];
  for (const kind of KINDS) {
    out[kind] = { conversations: 0, real: 0, from: null, to: null, tables: {} };
    const steps = stepsOf(here, kind);
    if (!periods[kind] || !steps.length) continue;
    const filter = kind === 'conversations' ? '' : `AND (${hasSomething(steps)})`;
    const { rows } = await client.query(
      `SELECT c.id, c.external_id, COALESCE(${REAL_SQL}, false) AS real, (${LAST_ACTIVITY})::text AS last
         FROM conversations c WHERE ${IDLE} AND NOT (c.id = ANY($4::int[])) ${filter} ORDER BY c.id`,
      [walk.V2_KINDS, String(agentId), periods[kind], whole]);
    if (!rows.length) continue;
    const last = rows.map(r => r.last).sort();
    Object.assign(out[kind], { conversations: rows.length, real: rows.filter(r => r.real).length, from: utc(last[0]), to: utc(last[last.length - 1]) });
    const params = walk.conversationParams(rows);
    for (const s of steps) {
      const { rows: [{ n }] } = await walk.run(client, `SELECT count(*)::int AS n FROM ${s.table} WHERE ${s.match}`, params);
      if (n) out[kind].tables[s.table] = (out[kind].tables[s.table] || 0) + n;
    }
    if (kind === 'conversations') whole = params.conv;
  }
  return out;
}
/** 'YYYY-MM-DD HH:MM:SS.mmm' stored as UTC → ISO. */
const utc = s => new Date(`${s.replace(' ', 'T')}Z`).toISOString();

async function preview(agentId, patch) {
  const checked = validatePatch(patch);
  const { periods } = await getSettings(agentId);
  const client = await db.getClient();
  try { return await previewWith(client, agentId, { ...periods, ...checked }); } finally { client.release(); }
}

// ─── The lease ─────────────────────────────────────────────────────

async function claimLease(holder) {
  const now = new Date();
  const value = JSON.stringify({ holder, until: new Date(now.getTime() + LEASE_MS).toISOString(), claimedAt: now.toISOString() });
  const { rows } = await db.query(
    `INSERT INTO provider_config (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()
      WHERE COALESCE((provider_config.value::jsonb ->> 'until')::timestamptz, to_timestamp(0)) <= now()
     RETURNING key`,
    [LEASE_KEY, value],
  );
  return rows.length > 0;
}

/** Push our lease forward — only while it is still ours. */
async function renewLease(holder) {
  const until = new Date(Date.now() + LEASE_MS).toISOString();
  const { rows } = await db.query(
    `UPDATE provider_config SET value = jsonb_set(value::jsonb, '{until}', to_jsonb($3::text))::text, updated_at = now()
      WHERE key = $1 AND value::jsonb ->> 'holder' = $2 RETURNING key`,
    [LEASE_KEY, holder, until],
  );
  return rows.length > 0;
}

async function releaseLease(holder) {
  await db.query(
    `UPDATE provider_config SET value = jsonb_set(value::jsonb, '{until}', to_jsonb(now()))::text, updated_at = now()
      WHERE key = $1 AND value::jsonb ->> 'holder' = $2`,
    [LEASE_KEY, holder],
  ).catch(() => { /* it expires by itself */ });
}

async function leaseHeld() {
  const { rows } = await db.query(
    `SELECT COALESCE((value::jsonb ->> 'until')::timestamptz, to_timestamp(0)) > now() AS held FROM provider_config WHERE key = $1`, [LEASE_KEY]);
  return !!(rows[0] && rows[0].held);
}

// ─── The record ────────────────────────────────────────────────────

/** Migrations 079 and 092 ran: customer_deletions accepts what = 'retention', agent_retention exists. */
async function ready() {
  if (!(await tableHere())) return false;
  const { rows } = await db.query(
    `SELECT to_regclass('customer_deletions') IS NOT NULL AS t,
            (SELECT string_agg(pg_get_constraintdef(oid), ' ') FROM pg_constraint
              WHERE conrelid = to_regclass('customer_deletions') AND contype = 'c') AS checks`);
  const r = rows[0] || {};
  return !!r.t && (!r.checks || !/\bwhat\b/.test(r.checks) || r.checks.includes("'retention'"));
}

/** A record row → what the page and the MCP show. */
function sweepOf(row, held) {
  const c = row.counts || {};
  const kinds = c.kinds || {};
  const sum = o => Object.values(o || {}).reduce((a, n) => a + (Number(n) || 0), 0);
  let state = c.state || 'done';
  if (state === 'running' && !held) state = 'interrupted';
  return {
    id: Number(row.id),
    agentId: c.agentId || null,
    agentSlug: row.agent_slug || null,
    at: row.at instanceof Date ? row.at.toISOString() : String(row.at),
    finishedAt: c.finishedAt || null,
    durationMs: c.durationMs ?? null,
    state,
    trigger: c.trigger || 'auto',
    actor: row.actor,
    periods: c.periods || keepAll(),
    totals: {
      conversations: Number((kinds.conversations || {}).conversations) || 0,
      fields: Number((kinds.fields || {}).context_data) || 0,
      context: Number((kinds.context || {}).context_data) || 0,
      runs: sum(kinds.runs),
    },
    kinds,
    error: c.error || null,
    notDeleted: c.notDeleted || [],
  };
}

const SWEEPS = `SELECT id, at, actor, agent_slug, counts FROM customer_deletions WHERE what = 'retention'`;

async function recentSweeps(agentId, limit = 10) {
  if (!(await db.query(`SELECT to_regclass('customer_deletions') IS NOT NULL AS t`)).rows[0].t) return [];
  const [{ rows }, held] = await Promise.all([
    db.query(`${SWEEPS} AND counts->>'agentId' = $1 ORDER BY at DESC, id DESC LIMIT $2`, [String(agentId), limit]),
    leaseHeld(),
  ]);
  return rows.map(r => sweepOf(r, held));
}

async function openRecord(agent, trigger, actor, periods) {
  const counts = { agentId: agent.id, state: 'running', trigger, periods, kinds: {} };
  const { rows } = await db.query(
    `INSERT INTO customer_deletions (what, door, actor, agent_slug, counts) VALUES ('retention', 'retention', $1, $2, $3::jsonb) RETURNING id, at`,
    [String(actor || 'unknown').slice(0, 255), agent.slug || null, JSON.stringify(counts)]);
  return { id: Number(rows[0].id), at: rows[0].at, counts };
}

// ─── The sweep ─────────────────────────────────────────────────────

let running = null; // this process's sweep, so "run now" here can wait on it

class LeaseLost extends Error {}
/** Why, for the record: a database message can hold a customer's value and is hidden, its code and place are not. */
const whyOf = err => [safeMessage(err), err && err.code && `code ${err.code}`, err && err.table && `table ${err.table}`, err && err.constraint].filter(Boolean).join(' · ').slice(0, 300);

/** One batch, in one transaction. → 'changed' when the agent's period for this kind is no longer `days`. */
async function runBatch(here, agent, kind, days, ids, record) {
  const next = await walk.inTransaction(async client => {
    // A change of the periods waits for this batch, and the next batch sees it.
    await lockSetting(client, agent.id, true);
    if ((await getSettings(agent.id, client)).periods[kind] !== days) return 'changed';
    const { rows: locked } = await client.query(
      'SELECT id FROM conversations WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE SKIP LOCKED', [ids]);
    if (!locked.length) return null;
    // A new statement, after the lock: a message written meanwhile is seen.
    const { rows: still } = await client.query(
      `SELECT c.id, c.external_id FROM conversations c WHERE c.id = ANY($4::int[]) AND ${IDLE} ORDER BY c.id`,
      [walk.V2_KINDS, String(agent.id), days, locked.map(r => r.id)]);
    if (!still.length) return null;
    const counts = {};
    if (kind === 'conversations') {
      await walk.removeConversations(client, here, still, counts);
    } else {
      const steps = stepsOf(here, kind);
      const params = { conv: still.map(r => r.id) };
      await walk.runSteps(client, steps, params, counts);
      await walk.assertEmpty(client, steps, params);
    }
    // The record moves with the batch: in its transaction, and in memory only once it committed.
    const into = { ...record.counts.kinds[kind] };
    for (const [t, n] of Object.entries(counts)) if (n) into[t] = (into[t] || 0) + n;
    const after = { ...record.counts, kinds: { ...record.counts.kinds, [kind]: into } };
    await client.query(
      `UPDATE customer_deletions SET counts = $2::jsonb, conversation_ids = conversation_ids || $3::int[] WHERE id = $1`,
      [record.id, JSON.stringify(after), kind === 'conversations' ? still.map(r => r.id) : []]);
    return after;
  });
  if (next === 'changed') return next;
  if (next) record.counts = next;
  return null;
}

/** Sweep one agent, under the lease. Never throws for the agent's own failures: they are on its record. */
async function sweepAgent(agent, periods, { trigger, actor, holder }) {
  const started = Date.now();
  const record = await openRecord(agent, trigger, actor, periods);
  const name = agent.slug || agent.id;
  running = { id: record.id, agentId: agent.id };
  log(`sweep ${record.id} of ${name} started (${trigger}, ${actor}): ${KINDS.map(k => `${k}=${periods[k] || 'keep'}`).join(' ')}`);
  const notDeleted = new Map(); // conversation → why
  let lost = null;
  try {
    const client0 = await db.getClient();
    let here;
    try { here = await walk.tablesHere(client0); } finally { client0.release(); }
    const stillOurs = async () => { if (!(await renewLease(holder))) throw new LeaseLost('lost the retention lease'); };

    for (const kind of KINDS) {
      const days = periods[kind];
      if (!days) continue;
      record.counts.kinds[kind] = record.counts.kinds[kind] || {};
      let after = 0;
      let changed = false;
      while (!changed) {
        const ids = await nextBatch(here, agent.id, kind, days, after);
        if (!ids.length) break;
        after = ids[ids.length - 1];
        try {
          changed = !!(await runBatch(here, agent, kind, days, ids, record));
        } catch (err) {
          // Rolled back whole. One by one: only the conversation that can't be deleted stays.
          console.error(`[retention] a batch of ${name} (${kind}) failed, trying one by one:`, safeError(err));
          for (const id of ids) {
            await stillOurs();
            try {
              if (await runBatch(here, agent, kind, days, [id], record)) { changed = true; break; }
            } catch (one) {
              notDeleted.set(id, whyOf(one));
              if (notDeleted.size >= MAX_NOT_DELETED) throw one;
            }
          }
        }
        await stillOurs();
        await new Promise(r => setImmediate(r)); // let the chat in between batches
      }
    }
    record.counts.state = notDeleted.size ? 'failed' : 'done';
    if (notDeleted.size) record.counts.error = `${notDeleted.size} conversation(s) could not be deleted and stayed whole: ${[...notDeleted.values()][0]}`;
  } catch (err) {
    console.error(`[retention] sweep of ${name} failed:`, safeError(err));
    if (err instanceof LeaseLost) lost = err;
    record.counts.state = 'failed';
    record.counts.error = whyOf(err);
  }
  if (notDeleted.size) record.counts.notDeleted = [...notDeleted.keys()];
  record.counts.finishedAt = new Date().toISOString();
  record.counts.durationMs = Date.now() - started;
  await db.query(`UPDATE customer_deletions SET counts = $2::jsonb WHERE id = $1`, [record.id, JSON.stringify(record.counts)])
    .catch(err => console.error('[retention] could not close the record:', safeError(err)));
  running = null;
  if (lost) throw lost;
  const out = sweepOf({ id: record.id, at: record.at, actor, agent_slug: agent.slug, counts: record.counts }, false);
  log(`sweep ${record.id} of ${name} ${out.state} in ${out.durationMs} ms: ${KINDS.map(k => `${k} ${out.totals[k]}`).join(', ')}`);
  return out;
}

/**
 * Sweep one agent (`agentId`) or every agent that has a period. `trigger`
 * 'auto' takes only those that are due; 'manual' runs whenever nothing else
 * is running. Returns { ran: true, sweeps } or { skipped: code } —
 * running | nothing_set | not_ready | not_due | old_setting.
 */
async function sweep({ trigger = 'manual', actor = 'unknown', agentId = null } = {}) {
  const holder = `${trigger}:${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
  if (!(await claimLease(holder))) return { skipped: 'running' };
  try {
    if (!(await ready())) return { skipped: 'not_ready' };
    if (await oldSetting()) {
      console.error(`[retention] provider_config "${OLD_SETTINGS_KEY}" still holds periods for the whole environment: nothing is deleted until it is removed`);
      return { skipped: 'old_setting' };
    }
    let list = (await allSettings()).filter(s => anySet(s.periods) && (!agentId || s.agentId === String(agentId)));
    if (!list.length) return { skipped: 'nothing_set' };
    if (trigger === 'auto') {
      // Compared in the database, never on this server's clock.
      const { rows } = await db.query(
        `SELECT counts->>'agentId' AS id FROM customer_deletions WHERE what = 'retention' AND at >= now() - make_interval(secs => $1::int)`,
        [SWEEP_EVERY_MS / 1000]);
      const recent = new Set(rows.map(r => r.id));
      list = list.filter(s => !recent.has(s.agentId));
      if (!list.length) return { skipped: 'not_due' };
    }
    const sweeps = [];
    for (const s of list) {
      if (!(await renewLease(holder))) throw new LeaseLost('lost the retention lease');
      const { periods } = await getSettings(s.agentId); // it may have changed while another agent ran
      if (anySet(periods)) sweeps.push(await sweepAgent({ id: s.agentId, slug: s.slug }, periods, { trigger, actor, holder }));
    }
    return { ran: true, sweeps };
  } finally {
    running = null;
    await releaseLease(holder);
  }
}

// ─── What the page and the MCP show ────────────────────────────────

async function common() {
  const [isReady, old, held] = await Promise.all([ready(), oldSetting(), leaseHeld()]);
  return { kinds: KINDS, choices: CHOICES, ready: isReady, oldSetting: old, auto: IS_CLOUD, everyHours: SWEEP_EVERY_MS / 3600000, running: held };
}

/** Conversations at this agent's address that carry no agent id: unknown, so never deleted. */
async function unknownAt(slug) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM conversations c JOIN agents a ON a.id = c.agent_id
      WHERE a.url_slug = $1 AND c.kind = 'user' AND c.metadata->>'kind' = ANY($2::text[]) AND c.metadata->>'${AGENT_KEY}' IS NULL`, [slug, walk.V2_KINDS]);
  return rows[0].n;
}

/** The longest quiet time one of the agent's published triggers waits for, in days (null = none, or can't be read). */
async function longestWaitDays(slug) {
  try {
    const { body } = await require('./builderProjects').resolveAgentBody({ agentSlug: slug, mode: 'published' });
    const def = (body && body.triggers) || {};
    if (def.enabled === false) return null;
    const { afterMs } = require('../triggers/silence/trigger.silence');
    const waits = (Array.isArray(def.triggers) ? def.triggers : [])
      .filter(t => t && t.enabled !== false && t.typeId === 'silence').map(t => afterMs(t.config) / 86400000);
    return waits.length ? Math.max(...waits) : null;
  } catch (err) {
    console.warn('[retention] the triggers were not read:', safeError(err));
    return null;
  }
}

/** One agent. */
async function status(agent) {
  const [settings, shared, sweeps, history, unknown, triggerWaitDays] = await Promise.all([
    getSettings(agent.id), common(), recentSweeps(agent.id, 10), historyOf(agent.id),
    agent.deleted ? 0 : unknownAt(agent.slug), agent.deleted ? null : longestWaitDays(agent.slug),
  ]);
  return { agent, ...settings, ...shared, lastSweep: sweeps[0] || null, sweeps, history, unknown, triggerWaitDays };
}

/** Every agent with its periods: the live ones, and any other (archived, a test, deleted) that has one. */
async function overview() {
  const [shared, set, agents] = await Promise.all([common(), allSettings(), require('./manageAccess').agentsFor({ all: true, agentIds: [] })]);
  const last = new Map();
  if (shared.ready) {
    const { rows } = await db.query(`SELECT DISTINCT ON (counts->>'agentId') * FROM (${SWEEPS}) s ORDER BY counts->>'agentId', at DESC, id DESC`);
    for (const r of rows) last.set(r.counts.agentId, sweepOf(r, shared.running));
  }
  const byId = new Map(set.map(s => [s.agentId, s]));
  const line = (a, deleted) => {
    const s = byId.get(a.id) || settingsOf(null);
    return { id: a.id, slug: a.slug, name: a.name, archived: !!a.archived, test: !!a.test, deleted, periods: s.periods, changedAt: s.changedAt, changedBy: s.changedBy, lastSweep: last.get(a.id) || null };
  };
  const known = new Set(agents.map(a => a.id));
  return {
    ...shared,
    agents: [
      ...agents.map(a => line(a, false)).filter(a => (!a.archived && !a.test) || anySet(a.periods)),
      ...set.filter(s => !known.has(s.agentId) && anySet(s.periods)).map(s => line({ id: s.agentId, slug: s.slug, name: s.name || s.slug || s.agentId }, true)),
    ],
  };
}

// ─── The automatic sweep ───────────────────────────────────────────

let timer = null;

/** Check now and then while this server is up — Cloud Run only. */
function startAutoSweep({ force = false } = {}) {
  if (timer) return true;
  if (!IS_CLOUD && !force) return false;
  const check = async () => {
    try {
      if ((await oldSetting()) || (await allSettings()).some(s => anySet(s.periods))) {
        const r = await sweep({ trigger: 'auto', actor: 'automatic' });
        if (r.skipped === 'not_ready') log('periods are set but migration 079 has not run: nothing is deleted');
      }
    } catch (err) {
      console.error('[retention] automatic check failed:', safeError(err));
    }
    timer = setTimeout(check, CHECK_MS);
    if (timer.unref) timer.unref();
  };
  timer = setTimeout(check, FIRST_CHECK_MS);
  if (timer.unref) timer.unref();
  return true;
}

function stopAutoSweep() {
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = {
  KINDS, CHOICES, RetentionError,
  resolveAgent, getSettings, setSettings, validatePatch, preview, status, overview, sweep, recentSweeps, ready,
  startAutoSweep, stopAutoSweep,
  isRunningHere: () => running,
  _internal: { claimLease, releaseLease, renewLease, leaseHeld, LEASE_KEY, OLD_SETTINGS_KEY, SWEEP_EVERY_MS },
};
