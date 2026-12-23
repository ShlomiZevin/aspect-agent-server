/**
 * Data retention — how long an environment keeps each kind of data, and the
 * automatic deletion when that time has passed.
 *
 * ── What is kept, per kind ───────────────────────────────────────────
 * One period per kind (RETENTION_KINDS): conversations (messages and
 * replies), fields (collected values), context (what the steps thought and
 * wrote: thinking, summaries, KB retrieval, Live Brain, Profiler) and run
 * records (add-on runs with their full prompts, trigger events, error
 * events, thinking steps). A period is null ("keep", the default — as
 * before) or one of CHOICES days. An environment that never sets it
 * deletes nothing and runs nothing.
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
 * ── How it runs ──────────────────────────────────────────────────────
 * No Cloud Scheduler (staging's clock is off on purpose). Each Cloud Run
 * copy checks every CHECK_MS while it is up (and soon after it starts):
 * nothing set → nothing. Otherwise it claims a LEASE row (one atomic
 * conditional UPSERT in provider_config, as the trigger clock does — never
 * a session lock held on a pooled connection) and, under it, runs only when
 * the last sweep is SWEEP_EVERY_MS old. Several copies, a restart, "run
 * now" while it runs: one sweep at a time, the others return at once.
 * A local server never sweeps by itself (it may point at a shared
 * database); "run now" works anywhere.
 *
 * A sweep walks the idle conversations in batches of BATCH. Each batch is
 * its own short transaction: lock the conversations (FOR UPDATE SKIP
 * LOCKED — a conversation busy right now waits for the next sweep), check
 * again in a NEW statement that each is still idle (a customer who wrote
 * meanwhile is seen, and holds the lock out), run the steps, count again,
 * and write the counts into the sweep's record in the SAME transaction.
 * Chat is never blocked by more than one batch.
 *
 * ── The record ───────────────────────────────────────────────────────
 * Every sweep is a row in customer_deletions (migration 079): what =
 * 'retention', actor 'automatic' or who pressed "run now", the
 * conversations deleted whole, and counts = { state, trigger, periods,
 * kinds: { kind: { table: rows } }, finishedAt, durationMs, error? }.
 * Without migration 079 the periods can be set, but no sweep runs.
 */

const db = require('../../services/db.pg');
const { safeError, safeMessage } = require('../../services/safeError');
const { RETENTION_KINDS } = require('./customerDataMap');
const { walk } = require('./customerDeletion');

const KINDS = RETENTION_KINDS;
const CHOICES = [7, 30, 90, 365];
const SETTINGS_KEY = 'data_retention';
const LEASE_KEY = 'data_retention_lease';
const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
const CHECK_MS = 15 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;
const LEASE_MS = 10 * 60 * 1000;
const BATCH = 100;
const IS_CLOUD = !!process.env.K_SERVICE;

class RetentionError extends Error {
  constructor(message, status, code) { super(message); this.name = 'RetentionError'; this.status = status; this.code = code; }
}

const log = msg => console.log(`[retention] ${msg}`);

// ─── The periods ───────────────────────────────────────────────────

const keepAll = () => Object.fromEntries(KINDS.map(k => [k, null]));

function parseSettings(raw) {
  let saved = null;
  try { saved = raw ? JSON.parse(raw) : null; } catch { saved = null; }
  const periods = keepAll();
  for (const k of KINDS) {
    const v = saved && saved.periods ? saved.periods[k] : null;
    periods[k] = CHOICES.includes(v) ? v : null;
  }
  return { periods, changedAt: (saved && saved.changedAt) || null, changedBy: (saved && saved.changedBy) || null };
}

async function getSettings() {
  const { rows } = await db.query('SELECT value FROM provider_config WHERE key = $1 LIMIT 1', [SETTINGS_KEY]);
  return parseSettings(rows[0] && rows[0].value);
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

/** Change some periods; the rest stay. Returns the new settings. */
async function setSettings(input, actor) {
  const patch = validatePatch(input);
  const current = await getSettings();
  const periods = { ...current.periods, ...patch };
  const value = JSON.stringify({ periods, changedAt: new Date().toISOString(), changedBy: String(actor || 'unknown').slice(0, 255) });
  await db.query(
    `INSERT INTO provider_config (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
    [SETTINGS_KEY, value],
  );
  log(`periods changed by ${String(actor || 'unknown')}: ${KINDS.map(k => `${k}=${periods[k] || 'keep'}`).join(' ')}`);
  return parseSettings(value);
}

/** True when some period is set — `periods` an object of the kinds. */
const anySet = periods => KINDS.some(k => periods[k]);

// ─── Which conversations ───────────────────────────────────────────

const LAST_ACTIVITY = `GREATEST(c.created_at, COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at))`;
// $1 = the V2 surfaces, $2 = days. Timestamps are stored as UTC wall time.
const LYBI_IDLE = `c.kind = 'user' AND c.metadata->>'kind' = ANY($1::text[])
  AND ${LAST_ACTIVITY} < timezone('UTC', now()) - make_interval(days => $2::int)`;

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

/** The next idle conversations after `afterId` that hold something of this kind. */
async function nextBatch(here, kind, days, afterId) {
  const steps = stepsOf(here, kind);
  if (kind !== 'conversations' && !steps.length) return [];
  const filter = kind === 'conversations' ? '' : `AND (${hasSomething(steps)})`;
  const { rows } = await db.query(
    `SELECT c.id FROM conversations c WHERE c.id > $3 AND ${LYBI_IDLE} ${filter} ORDER BY c.id LIMIT ${BATCH}`,
    [walk.V2_KINDS, days, afterId]);
  return rows.map(r => Number(r.id));
}

/**
 * How many conversations each kind would reach if it ran now with these
 * periods — what a person sees before they shorten one.
 */
async function preview(periods) {
  const out = {};
  const client = await db.getClient();
  let here;
  try { here = await walk.tablesHere(client); } finally { client.release(); }
  for (const k of KINDS) {
    if (!periods[k]) { out[k] = 0; continue; }
    const steps = stepsOf(here, k);
    if (k !== 'conversations' && !steps.length) { out[k] = 0; continue; }
    const filter = k === 'conversations' ? '' : `AND (${hasSomething(steps)})`;
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM conversations c WHERE ${LYBI_IDLE} ${filter}`, [walk.V2_KINDS, periods[k]]);
    out[k] = rows[0].n;
  }
  return out;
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

/** Migration 079 ran: customer_deletions exists and accepts what = 'retention'. */
async function ready() {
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
  };
}

async function recentSweeps(limit = 10) {
  if (!(await db.query(`SELECT to_regclass('customer_deletions') IS NOT NULL AS t`)).rows[0].t) return [];
  const [{ rows }, held] = await Promise.all([
    db.query(`SELECT id, at, actor, counts FROM customer_deletions WHERE what = 'retention' ORDER BY at DESC, id DESC LIMIT $1`, [limit]),
    leaseHeld(),
  ]);
  return rows.map(r => sweepOf(r, held));
}

async function openRecord(trigger, actor, periods) {
  const counts = { state: 'running', trigger, periods, kinds: {} };
  const { rows } = await db.query(
    `INSERT INTO customer_deletions (what, door, actor, counts) VALUES ('retention', 'retention', $1, $2::jsonb) RETURNING id, at`,
    [String(actor || 'unknown').slice(0, 255), JSON.stringify(counts)]);
  return { id: Number(rows[0].id), at: rows[0].at, counts };
}

// ─── The sweep ─────────────────────────────────────────────────────

let running = null; // this process's sweep, so "run now" here can wait on it

/**
 * One sweep. `trigger` 'auto' runs only when due; 'manual' whenever nothing
 * else is running. Returns { ran: true, sweep } or { skipped: code } —
 * running | nothing_set | not_ready | not_due.
 */
async function sweep({ trigger = 'manual', actor = 'unknown' } = {}) {
  const holder = `${trigger}:${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
  if (!(await claimLease(holder))) return { skipped: 'running' };
  let record = null;
  const started = Date.now();
  try {
    if (!(await ready())) return { skipped: 'not_ready' };
    const { periods } = await getSettings();
    if (!anySet(periods)) return { skipped: 'nothing_set' };
    if (trigger === 'auto') {
      // Compared in the database, never on this server's clock.
      const { rows } = await db.query(
        `SELECT max(at) IS NULL OR max(at) < now() - make_interval(secs => $1::int) AS due FROM customer_deletions WHERE what = 'retention'`,
        [SWEEP_EVERY_MS / 1000]);
      if (!rows[0].due) return { skipped: 'not_due' };
    }
    record = await openRecord(trigger, actor, periods);
    running = { id: record.id };
    log(`sweep ${record.id} started (${trigger}, ${actor}): ${KINDS.map(k => `${k}=${periods[k] || 'keep'}`).join(' ')}`);

    const client0 = await db.getClient();
    let here;
    try { here = await walk.tablesHere(client0); } finally { client0.release(); }

    let committed = null;
    for (const kind of KINDS) {
      const days = periods[kind];
      if (!days) continue;
      record.counts.kinds[kind] = record.counts.kinds[kind] || {};
      let after = 0;
      for (;;) {
        const ids = await nextBatch(here, kind, days, after);
        if (!ids.length) break;
        after = ids[ids.length - 1];
        await walk.inTransaction(async client => {
          const { rows: locked } = await client.query(
            'SELECT id FROM conversations WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE SKIP LOCKED', [ids]);
          if (!locked.length) return;
          // A new statement, after the lock: a message written meanwhile is seen.
          const { rows: still } = await client.query(
            `SELECT c.id, c.external_id FROM conversations c WHERE c.id = ANY($3::int[]) AND ${LYBI_IDLE} ORDER BY c.id`,
            [walk.V2_KINDS, days, locked.map(r => r.id)]);
          if (!still.length) return;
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
          const next = { ...record.counts, kinds: { ...record.counts.kinds, [kind]: into } };
          await client.query(
            `UPDATE customer_deletions SET counts = $2::jsonb, conversation_ids = conversation_ids || $3::int[] WHERE id = $1`,
            [record.id, JSON.stringify(next), kind === 'conversations' ? still.map(r => r.id) : []]);
          committed = next;
        });
        if (committed) { record.counts = committed; committed = null; }
        if (!(await renewLease(holder))) throw new Error('lost the retention lease');
        await new Promise(r => setImmediate(r)); // let the chat in between batches
      }
    }

    record.counts.state = 'done';
    record.counts.finishedAt = new Date().toISOString();
    record.counts.durationMs = Date.now() - started;
    await db.query(`UPDATE customer_deletions SET counts = $2::jsonb WHERE id = $1`, [record.id, JSON.stringify(record.counts)]);
    const out = sweepOf({ id: record.id, at: record.at, actor, counts: record.counts }, false);
    log(`sweep ${record.id} done in ${out.durationMs} ms: ${KINDS.map(k => `${k} ${out.totals[k]}`).join(', ')}`);
    return { ran: true, sweep: out };
  } catch (err) {
    console.error('[retention] sweep failed:', safeError(err));
    if (record) {
      record.counts.state = 'failed';
      record.counts.error = safeMessage(err).slice(0, 300);
      record.counts.finishedAt = new Date().toISOString();
      record.counts.durationMs = Date.now() - started;
      await db.query(`UPDATE customer_deletions SET counts = $2::jsonb WHERE id = $1`, [record.id, JSON.stringify(record.counts)]).catch(() => {});
    }
    throw err;
  } finally {
    running = null;
    await releaseLease(holder);
  }
}

/** Everything the page and the MCP show. */
async function status() {
  const [settings, isReady, sweeps, held] = await Promise.all([getSettings(), ready(), recentSweeps(10), leaseHeld()]);
  return {
    ...settings,
    kinds: KINDS,
    choices: CHOICES,
    ready: isReady,
    auto: IS_CLOUD,
    everyHours: SWEEP_EVERY_MS / 3600000,
    running: held,
    lastSweep: sweeps[0] || null,
    sweeps,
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
      const { periods } = await getSettings();
      if (anySet(periods)) {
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
  getSettings, setSettings, validatePatch, preview, status, sweep, recentSweeps, ready,
  startAutoSweep, stopAutoSweep,
  isRunningHere: () => running,
  _internal: { claimLease, releaseLease, renewLease, leaseHeld, parseSettings, LEASE_KEY, SETTINGS_KEY, SWEEP_EVERY_MS },
};
