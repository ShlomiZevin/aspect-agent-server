#!/usr/bin/env node
/**
 * Battery for data retention (builder/services/dataRetention.js). No .env, no
 * network, no model, no real database: a throwaway Postgres inside this process
 * (PGlite), or a LOCAL Postgres / the empty lybi_test database you name.
 *
 *   node scripts/test-retention.js
 *   TEST_PG_URL=postgres://user@127.0.0.1:5432/x node scripts/test-retention.js
 *
 * PGlite is found through PGLITE_PATH, the server's node_modules, or
 * C:/workspace/lybi/node_modules. TEST_PG_URL must be a loopback address, or
 * name the database lybi_test (a schema of its own, dropped at the end).
 *
 *   A. the map: every place of a conversation says what each kind does to it
 *   B. the periods: defaults, validation, what is stored
 *   C. nothing set = nothing happens (no sweep, no record, no row touched)
 *   D. each kind deletes only its own data, only of conversations quiet that long
 *   E. the clock is the conversation's last activity; a customer who writes
 *      while the sweep runs keeps everything
 *   F. one sweep at a time (the lease), the automatic schedule
 *   G. the record of every sweep; a failure rolls its batch back and says so
 *   H. a database without migration 079 (or 077): nothing runs, it says so
 *   I. who may change it: the management center and the Builder MCP
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
process.env.DB_HOST = '127.0.0.255';
delete process.env.DATABASE_URL;
delete process.env.K_SERVICE;
delete process.env.LYBI_ACCESS;

const path = require('path');
const fs = require('fs');
const SERVER = path.join(__dirname, '..');
const { getTableConfig } = require('drizzle-orm/pg-core');
const { drizzle } = require('drizzle-orm/node-postgres');
const map = require('../builder/services/customerDataMap');

let passes = 0;
let fails = 0;
function check(name, ok, extra) {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
const section = t => console.log(`\n── ${t} ──`);

// ─── A. The map ────────────────────────────────────────────────────

/** Problems of a place list: a conversation place without a retention decision, a wrong kind, a parameter other than :conv. */
function mapProblems(places) {
  const out = [];
  const kinds = map.RETENTION_KINDS.filter(k => k !== 'conversations');
  for (const p of places) {
    if (!p.conversation) continue;
    if (typeof p.retention === 'string') { if (!p.retention.trim()) out.push(`${p.table}: empty reason`); continue; }
    if (!p.retention || typeof p.retention !== 'object') { out.push(`${p.table}: no retention`); continue; }
    for (const [k, step] of Object.entries(p.retention)) {
      if (!kinds.includes(k)) out.push(`${p.table}: unknown kind ${k}`);
      const sql = `${step.match} ${step.set || ''}`.replace(/'[^']*'/g, '');
      const params = (sql.match(/(^|[^:]):([a-zA-Z]\w*)/g) || []).map(x => x.replace(/^[^:]*:/, ''));
      if (params.some(n => n !== 'conv')) out.push(`${p.table}.${k}: uses ${params.join(', ')}`);
      if (!/:conv\b/.test(step.match)) out.push(`${p.table}.${k}: not limited to the conversations`);
    }
  }
  return out;
}

function mapTests() {
  section('A. The map: every place of a conversation says what each kind does to it');
  const problems = mapProblems(map.PLACES);
  check('every place with a conversation step declares retention, with known kinds and only :conv', problems.length === 0, problems);
  check('the kinds are conversations, fields, context, runs', JSON.stringify(map.RETENTION_KINDS) === '["conversations","fields","context","runs"]');
  const has = (t, k) => !!map.PLACES.find(p => p.table === t && p.retention && p.retention[k]);
  check('fields and context live in context_data', has('context_data', 'fields') && has('context_data', 'context'));
  check('run records: add-on runs, trigger events, error events, thinking steps', ['addon_runs', 'trigger_events', 'error_events', 'thinking_steps'].every(t => has(t, 'runs')));
  check('trigger events stay as the nudge counter (words blanked, not deleted)', !!map.PLACES.find(p => p.table === 'trigger_events').retention.runs.set);
  check('FAILS on a new conversation place without a decision', mapProblems([{ table: 'zz', conversation: { match: 'conversation_id = ANY(:conv)' } }]).length === 1);
  check('FAILS on a retention step that uses another parameter', mapProblems([{ table: 'zz', conversation: { match: 'x' }, retention: { runs: { match: 'conversation_id = ANY(:conv) OR user_id = :user' } } }]).length === 1);
  check('FAILS on an unknown kind', mapProblems([{ table: 'zz', conversation: { match: 'x' }, retention: { logs: { match: 'conversation_id = ANY(:conv)' } } }]).length === 1);
}

// ─── The throwaway database (as test-customer-deletion.js) ─────────

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

async function engine() {
  const url = process.env.TEST_PG_URL;
  if (url) {
    const host = new URL(url).hostname;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host) && new URL(url).pathname !== '/lybi_test') {
      throw new Error('TEST_PG_URL must be a local Postgres, or the database named lybi_test');
    }
    const { Pool } = require('pg');
    const schema = `ret_test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const ssl = /sslmode=require/.test(url) ? { rejectUnauthorized: false } : undefined;
    const admin = new Pool({ connectionString: url.replace(/[?&]sslmode=require/, ''), ssl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: url.replace(/[?&]sslmode=require/, ''), ssl, max: 8, options: `-c search_path=${schema}` });
    return { real: true, query: (t, v) => pool.query(t, v), connect: () => pool.connect(),
      close: async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); } };
  }
  const PGlite = loadPglite();
  if (!PGlite) return null;
  const lite = new PGlite();
  let held = null;
  const queue = [];
  const free = () => { held = null; if (queue.length) queue.shift()(); };
  const take = who => (held === null ? (held = who, Promise.resolve()) : new Promise(r => queue.push(() => { held = who; r(); })));
  const send = async (t, v) => {
    const cfg = typeof t === 'string' ? { text: t } : t;
    const params = (v || cfg.values || []).map(x => (x instanceof Date ? x.toISOString() : x));
    const r = params.length || /^\s*(select|insert|update|delete|with)/i.test(cfg.text)
      ? await lite.query(cfg.text, params, cfg.rowMode === 'array' ? { rowMode: 'array' } : {})
      : (await lite.exec(cfg.text)).pop() || { rows: [] };
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  const query = async (t, v) => { const me = {}; await take(me); try { return await send(t, v); } finally { free(); } };
  return { real: false, query, connect: async () => { const me = {}; await take(me); return { query: send, release: free }; }, close: () => lite.close() };
}

let E = null;
let failOn = null;   // a regex: the next matching statement throws
let beforeLock = null; // run inside the batch, just before the conversations are locked
const wrapClient = c => ({
  query: async (t, v) => {
    const s = typeof t === 'string' ? t : t.text;
    if (failOn && failOn.test(s)) { failOn = null; throw new Error('injected failure'); }
    if (beforeLock && /FOR UPDATE SKIP LOCKED/.test(s)) { const f = beforeLock; beforeLock = null; await f(c); }
    return c.query(t, v);
  },
  release: () => c.release(),
});
const dbStub = {
  get pool() { return E; },
  query: (t, v) => E.query(t, v),
  getClient: async () => wrapClient(await E.connect()),
  getDrizzle: () => drizzle({ query: (t, v) => E.query(t, v), connect: () => E.connect() }),
  initialize: async () => {},
};
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(SERVER, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
stub('services/db.pg.js', dbStub);

const isTable = v => { try { return !!getTableConfig(v).name; } catch { return false; } };
const schemaTables = () => Object.values(require('../db/schema')).filter(isTable);

function ddlOf(table) {
  const c = getTableConfig(table);
  const cols = c.columns.map(x => {
    const type = x.getSQLType();
    const def = x.hasDefault && !/serial/.test(type)
      ? (/timestamp/.test(type) ? ' DEFAULT now()' : ['string', 'number', 'boolean'].includes(typeof x.default) ? ` DEFAULT '${x.default}'` : type === 'jsonb' ? ` DEFAULT '{}'` : '')
      : '';
    return `"${x.name}" ${type}${x.primary ? ' PRIMARY KEY' : ''}${x.notNull && !x.primary ? ' NOT NULL' : ''}${x.isUnique ? ' UNIQUE' : ''}${def}`;
  });
  const fks = c.foreignKeys.map(f => { const r = f.reference(); return [r.columns[0].name, getTableConfig(r.foreignTable).name]; });
  if (c.name === 'trigger_events') fks.push(['conversation_id', 'conversations']);
  return { name: c.name, sql: `CREATE TABLE ${c.name} (${cols.join(', ')})`, fks: fks.map(([col, to]) => [to, `ALTER TABLE ${c.name} ADD FOREIGN KEY ("${col}") REFERENCES ${to}(id)`]) };
}

const { apply: apply077 } = require('../db/migrations/run-077-customer-deletion');
const { apply: apply079 } = require('../db/migrations/run-079-data-retention');

async function fresh({ m077 = true, m079 = true } = {}) {
  if (E) await E.close();
  E = await engine();
  const WANT = ['agents', 'users', 'conversations', 'messages', 'thinking_steps', 'message_feedback', 'context_data', 'user_symptoms', 'crew_prompts', 'crew_members', 'llm_usage', 'test_runs', 'tasks',
    'addon_runs', 'trigger_events', 'error_events', 'protection_events', 'builder_agents', 'provider_config'];
  const all = new Map(schemaTables().map(t => [getTableConfig(t).name, t]));
  const { alfredApplyJobs } = require('../db/schema/builder');
  all.set('alfred_apply_jobs', alfredApplyJobs);
  const ddls = [...WANT, 'alfred_apply_jobs'].map(n => ddlOf(all.get(n)));
  for (const d of ddls) await E.query(d.sql);
  const have = new Set(ddls.map(d => d.name));
  for (const d of ddls) for (const [to, sql] of d.fks) if (have.has(to)) await E.query(sql);
  await E.query(fs.readFileSync(path.join(SERVER, 'db/migrations/059_chat_attachments.sql'), 'utf8'));
  if (m077) await apply077((t, v) => E.query(t, v), { concurrently: false, log: () => {} });
  if (m077 && m079) await apply079((t, v) => E.query(t, v), { log: () => {} });
}

const one = async (sql, v) => (await E.query(sql, v)).rows[0];
async function snapshot() {
  const { rows } = await E.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1`);
  const out = {};
  for (const { t } of rows) {
    if (t === 'provider_config') continue; // the lease row moves; checked on its own
    out[t] = (await E.query(`SELECT md5(x::text) AS h FROM ${t} x ORDER BY 1`)).rows.map(r => r.h).join();
  }
  return out;
}
async function put(table, row) {
  const keys = Object.keys(row);
  const vals = keys.map(k => (row[k] && typeof row[k] === 'object' && !(row[k] instanceof Date) ? JSON.stringify(row[k]) : row[k]));
  const { rows } = await E.query(`INSERT INTO ${table} (${keys.map(k => `"${k}"`).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, vals);
  return rows[0];
}
const ago = days => new Date(Date.now() - days * 86400000).toISOString();
let seq = 0;

/**
 * A conversation whose newest message is `last` days old, holding every kind
 * of data, each text carrying `word`. `surface` = metadata.kind (null = a V1 chat).
 */
async function seedConv(agentId, word, { last, created = last + 3, surface = 'live', kind = 'user', withMessages = true } = {}) {
  const user = await put('users', { external_id: `ext_${word}_${++seq}`, name: word, tenant: 'acme', role: 'user', source: 'web', subscription: 'demo' });
  const conv = await put('conversations', { user_id: user.id, agent_id: agentId, kind, channel: 'web', status: 'active', created_at: ago(created),
    metadata: { ...(surface ? { kind: surface } : {}), agentSlug: 'acme', name: `${word} says hi` } });
  let a = null;
  if (withMessages) {
    await put('messages', { conversation_id: conv.id, role: 'user', content: `${word} says hi`, created_at: ago(last + 0.01) });
    a = await put('messages', { conversation_id: conv.id, role: 'assistant', content: `reply to ${word}`, created_at: ago(last) });
  }
  await put('addon_runs', { id: `run_${++seq}`, conversation_id: conv.id, message_id: a && a.id, instance_id: 'i', plugin_id: 'talker', status: 'success', started_at: ago(last), run_data: { prompt: `You talk to ${word}`, rawOutput: word } });
  await put('addon_runs', { id: `run_${++seq}`, conversation_id: conv.id, message_id: null, instance_id: 'p', plugin_id: 'live-brain-panel', status: 'success', started_at: ago(last), run_data: { prompt: word } });
  await put('context_data', { user_id: user.id, conversation_id: conv.id, namespace: 'builder_memory', data: {
    memory: { _general: { name: word } }, handled: { name: { held: true } }, thinking: { _general: { plan: word } },
    summary: { s: { text: word, watermark: 2, ranAt: 1 } }, retrieval: { r: word }, panels: { p: { text: word } }, profilerPanels: { p: { text: word } }, runCounts: { i: 3 } } });
  await put('context_data', { user_id: user.id, conversation_id: conv.id, namespace: 'builder_offline', data: { counters: { i: 2 } } });
  await put('context_data', { user_id: user.id, conversation_id: null, namespace: 'journey', data: { about: word } });
  await put('trigger_events', { id: `tev_${++seq}`, agent_id: 'ag', trigger_id: 't', trigger_type: 'silence', conversation_id: conv.id, message_id: a && a.id, brief_used: word, filter_result: [{ value: word }], match_reason: `quiet ${word}`, outcome: 'spoke' });
  await put('error_events', { agent_slug: 'acme', conversation_id: conv.id, area: 'turn', kind: 'code', message: `boom ${word}`, detail: { w: word }, fingerprint: 'f' });
  if (a) await put('thinking_steps', { message_id: a.id, conversation_id: conv.id, step_type: 's', step_description: word, step_order: 1 });
  return { user, conv, a };
}

async function world() {
  await fresh();
  const ag = await put('agents', { name: 'Builder · acme', url_slug: 'acme', domain: 'builder-v2', is_active: false });
  const old = await seedConv(ag.id, 'OLDWORD', { last: 40 });
  const mid = await seedConv(ag.id, 'MIDWORD', { last: 10 });
  const now = await seedConv(ag.id, 'NOWWORD', { last: 0.01 });
  const v1 = await seedConv(ag.id, 'VONEWORD', { last: 400, surface: null });
  const alfred = await seedConv(ag.id, 'ALFWORD', { last: 400, kind: 'alfred', surface: null });
  return { ag, old, mid, now, v1, alfred };
}

/** Everything a conversation still holds, kind by kind. */
async function holds(convId) {
  const mem = await one(`SELECT data FROM context_data WHERE conversation_id = $1 AND namespace = 'builder_memory'`, [convId]);
  const d = (mem && mem.data) || {};
  const n = async (sql) => (await one(sql, [convId])).n;
  const te = await one('SELECT brief_used, filter_result, match_reason, message_id FROM trigger_events WHERE conversation_id = $1', [convId]);
  return {
    conversation: !!(await one('SELECT 1 AS x FROM conversations WHERE id = $1', [convId])),
    messages: await n('SELECT count(*)::int n FROM messages WHERE conversation_id = $1'),
    fields: !!(d.memory && Object.keys(d.memory).length) || !!d.handled,
    context: ['thinking', 'summary', 'retrieval', 'panels', 'profilerPanels'].some(k => d[k] && Object.keys(d[k]).length),
    runCounts: JSON.stringify(d.runCounts || null),
    offline: await n(`SELECT count(*)::int n FROM context_data WHERE conversation_id = $1 AND namespace = 'builder_offline'`),
    runs: await n('SELECT count(*)::int n FROM addon_runs WHERE conversation_id = $1'),
    errors: await n('SELECT count(*)::int n FROM error_events WHERE conversation_id = $1'),
    thinking: await n('SELECT count(*)::int n FROM thinking_steps WHERE conversation_id = $1'),
    triggerRow: !!te,
    triggerWords: !!(te && (te.brief_used || te.filter_result || te.match_reason)),
    triggerCounter: !!(te && te.message_id),
  };
}
const FULL = { conversation: true, messages: 2, fields: true, context: true, runCounts: '{"i":3}', offline: 1, runs: 2, errors: 1, thinking: 1, triggerRow: true, triggerWords: true, triggerCounter: true };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let R; // the service
const setPeriods = p => R.setSettings(p, 'tester@lybi.ai');

// ─── B. The periods ────────────────────────────────────────────────

async function settingsTests() {
  section('B. The periods: defaults, validation, what is stored');
  await fresh();
  const s = await R.getSettings();
  check('default: every kind is kept, never changed', same(s.periods, { conversations: null, fields: null, context: null, runs: null }) && s.changedAt === null);
  const bad = input => { try { R.validatePatch(input); return null; } catch (e) { return e.code; } };
  check('refused: an unknown kind', bad({ logs: 7 }) === 'bad_retention');
  check('refused: a number that is not a choice', bad({ fields: 14 }) === 'bad_retention' && bad({ fields: 0 }) === 'bad_retention' && bad({ fields: -7 }) === 'bad_retention');
  check('refused: words, booleans, objects', bad({ fields: 'week' }) === 'bad_retention' && bad({ fields: true }) === 'bad_retention' && bad({ fields: { d: 7 } }) === 'bad_retention');
  check('refused: nothing, or not an object', bad({}) === 'bad_retention' && bad(null) === 'bad_retention' && bad([7]) === 'bad_retention' && bad('7') === 'bad_retention');
  check('accepted: days as a number or a string, "keep" or null', same(R.validatePatch({ conversations: 365, fields: '30', context: 'keep', runs: null }), { conversations: 365, fields: 30, context: null, runs: null }));
  const after = await setPeriods({ fields: 30 });
  check('a change touches only the kinds sent, and says who and when', same(after.periods, { conversations: null, fields: 30, context: null, runs: null }) && after.changedBy === 'tester@lybi.ai' && !!after.changedAt);
  await setPeriods({ runs: 7 });
  check('…the next change keeps the earlier one', same((await R.getSettings()).periods, { conversations: null, fields: 30, context: null, runs: 7 }));
  await setPeriods({ fields: 'keep' });
  check('…and "keep" sets it back', (await R.getSettings()).periods.fields === null);
  check('one provider_config row, a JSON blob', (await one(`SELECT count(*)::int n FROM provider_config WHERE key = 'data_retention'`)).n === 1);
  await E.query(`UPDATE provider_config SET value = '{"periods":{"fields":14,"runs":"x"}' WHERE key = 'data_retention'`);
  check('a broken stored value reads as keep, never as a deletion', same((await R.getSettings()).periods, { conversations: null, fields: null, context: null, runs: null }));
}

// ─── C. Nothing set ────────────────────────────────────────────────

async function defaultsTests() {
  section('C. Nothing set = nothing happens');
  await world();
  const before = await snapshot();
  const r = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
  check('run now: refused, nothing set', r.skipped === 'nothing_set');
  const a = await R.sweep({ trigger: 'auto', actor: 'automatic' });
  check('the automatic one: the same', a.skipped === 'nothing_set');
  check('not one row changed anywhere, no record', same(before, await snapshot()) && (await one(`SELECT count(*)::int n FROM customer_deletions`)).n === 0);
  check('no automatic sweep off Cloud Run (a laptop may point at a shared database)', R.startAutoSweep() === false);
  const st = await R.status();
  check('the status says: everything kept, ready, never swept', Object.values(st.periods).every(v => v === null) && st.ready && st.lastSweep === null && st.auto === false && same(st.choices, [7, 30, 90, 365]));
}

// ─── D. Each kind ──────────────────────────────────────────────────

async function kindTests() {
  section('D. Each kind deletes only its own data, only of conversations quiet that long');
  const untouched = async (w, except) => {
    for (const [name, c] of Object.entries(w)) {
      if (name === 'ag' || except.includes(name)) continue;
      const h = await holds(c.conv.id);
      const expect = name === 'v1' || name === 'alfred' ? { ...FULL, messages: 2, thinking: 1 } : FULL;
      if (!same(h, expect)) return `${name}: ${JSON.stringify(h)}`;
    }
    return null;
  };
  const userLevel = async () => (await one(`SELECT count(*)::int n FROM context_data WHERE conversation_id IS NULL`)).n;

  {
    const w = await world();
    await setPeriods({ fields: 30 });
    const r = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    const h = await holds(w.old.conv.id);
    check('fields 30: the quiet conversation loses its fields (and their setup marks) only', same(h, { ...FULL, fields: false }), h);
    const blob = (await one(`SELECT data FROM context_data WHERE conversation_id = $1 AND namespace = 'builder_memory'`, [w.old.conv.id])).data;
    check('…the blob keeps its shape: memory is {}, the rest as it was', same(blob.memory, {}) && !('handled' in blob) && blob.thinking._general.plan === 'OLDWORD' && blob.runCounts.i === 3, blob);
    check('…newer conversations, V1 and Alfred chats untouched', (await untouched(w, ['old'])) === null, await untouched(w, ['old']));
    check('…the record counts it under fields', r.ran && r.sweep.totals.fields === 1 && r.sweep.totals.conversations === 0 && r.sweep.totals.runs === 0, r.sweep);
    const again = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    check('…a second sweep finds nothing more', again.ran && again.sweep.totals.fields === 0);
  }
  {
    const w = await world();
    await setPeriods({ context: 30 });
    const r = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    const h = await holds(w.old.conv.id);
    check('context 30: thinking, summaries, retrieval, Live Brain, Profiler go; fields stay', same(h, { ...FULL, context: false }), h);
    const blob = (await one(`SELECT data FROM context_data WHERE conversation_id = $1 AND namespace = 'builder_memory'`, [w.old.conv.id])).data;
    check('…each section is {}, memory and the run counts as they were', ['thinking', 'summary', 'retrieval', 'panels', 'profilerPanels'].every(k => same(blob[k], {})) && blob.memory._general.name === 'OLDWORD' && blob.handled.name.held === true, blob);
    check('…nothing else touched', (await untouched(w, ['old'])) === null && r.sweep.totals.context === 1, await untouched(w, ['old']));
  }
  {
    const w = await world();
    await setPeriods({ runs: 30 });
    const r = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    const h = await holds(w.old.conv.id);
    check('runs 30: add-on runs, error and thinking steps go; the trigger row stays without its words', same(h, { ...FULL, runs: 0, errors: 0, thinking: 0, triggerWords: false }), h);
    check('…messages, fields and context stay; nothing else touched', (await untouched(w, ['old'])) === null, await untouched(w, ['old']));
    check('…the record counts each table', r.sweep.kinds.runs.addon_runs === 2 && r.sweep.kinds.runs.error_events === 1 && r.sweep.kinds.runs.thinking_steps === 1 && r.sweep.kinds.runs.trigger_events === 1 && r.sweep.totals.runs === 5, r.sweep.kinds);
  }
  {
    const w = await world();
    await setPeriods({ conversations: 30 });
    const users = (await one('SELECT count(*)::int n FROM users')).n;
    const r = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    const left = await E.query(`SELECT 'x' FROM (SELECT x::text t FROM messages x UNION ALL SELECT x::text FROM addon_runs x UNION ALL SELECT x::text FROM context_data x WHERE conversation_id IS NOT NULL
      UNION ALL SELECT x::text FROM trigger_events x UNION ALL SELECT x::text FROM error_events x UNION ALL SELECT x::text FROM thinking_steps x UNION ALL SELECT x::text FROM conversations x) a WHERE t LIKE '%OLDWORD%'`);
    check('conversations 30: the quiet conversation is gone, with everything about it', !(await holds(w.old.conv.id)).conversation && left.rows.length === 0, left.rows.length);
    check('…the person stays, and their user-level context', (await one('SELECT count(*)::int n FROM users')).n === users && (await userLevel()) === 5);
    check('…newer conversations, V1 and Alfred chats untouched', (await untouched(w, ['old'])) === null, await untouched(w, ['old']));
    check('…the record lists it, with every table', r.sweep.totals.conversations === 1 && r.sweep.kinds.conversations.messages === 2 && r.sweep.kinds.conversations.addon_runs === 2
      && (await one(`SELECT conversation_ids FROM customer_deletions WHERE id = $1`, [r.sweep.id])).conversation_ids.map(Number).join() === String(w.old.conv.id), r.sweep);
  }
  {
    const w = await world();
    await setPeriods({ conversations: 365, fields: 7, context: 90, runs: 7 });
    const r = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    const o = await holds(w.old.conv.id);
    const m = await holds(w.mid.conv.id);
    check('a shorter period reaches more: fields 7 / runs 7 reach the 10-day one too', same(m, { ...FULL, fields: false, runs: 0, errors: 0, thinking: 0, triggerWords: false }), m);
    check('…context 90 reaches neither, conversations 365 neither', same(o, { ...FULL, fields: false, runs: 0, errors: 0, thinking: 0, triggerWords: false }), o);
    check('…today\'s conversation untouched', same(await holds(w.now.conv.id), FULL));
    check('…counts per kind', r.sweep.totals.fields === 2 && r.sweep.totals.context === 0 && r.sweep.totals.conversations === 0 && r.sweep.totals.runs === 10, r.sweep.totals);
  }
  {
    const w = await world();
    const st = await R.preview({ conversations: 30, fields: 7, context: null, runs: 365 });
    check('preview: how many conversations each period would reach, nothing changed', st.conversations === 1 && st.fields === 2 && st.context === 0 && st.runs === 0, st);
    check('…and V1 / Alfred chats are never counted', (await R.preview({ conversations: 7, fields: null, context: null, runs: null })).conversations === 2);
    void w;
  }
}

// ─── E. The clock ──────────────────────────────────────────────────

async function clockTests() {
  section('E. The clock is the conversation\'s last activity');
  {
    const w = await world();
    // A long conversation: started 60 days ago, its first messages 50 days old, the customer wrote yesterday.
    const long = await seedConv(w.ag.id, 'LONGWORD', { last: 50, created: 60 });
    await put('messages', { conversation_id: long.conv.id, role: 'user', content: 'LONGWORD again', created_at: ago(1) });
    const empty = await seedConv(w.ag.id, 'EMPTYWORD', { last: 40, created: 40, withMessages: false });
    const fresh2 = await seedConv(w.ag.id, 'NEWEMPTY', { last: 2, created: 2, withMessages: false });
    await setPeriods({ conversations: 30, fields: 30, context: 30, runs: 30 });
    await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    check('a conversation still in use keeps ALL of it, even its 50-day-old messages and runs', same(await holds(long.conv.id), { ...FULL, messages: 3 }), await holds(long.conv.id));
    check('a conversation without messages counts from its creation: 40 days → gone', !(await holds(empty.conv.id)).conversation);
    check('…2 days → stays', (await holds(fresh2.conv.id)).conversation);
  }
  for (const kind of ['conversations', 'fields', 'runs']) {
    const w = await world();
    await setPeriods({ [kind]: 30 });
    // The customer writes after the sweep picked the conversation, before it is locked.
    beforeLock = c => c.query(`INSERT INTO messages (conversation_id, role, content, created_at) VALUES ($1, 'user', 'back again', $2)`, [w.old.conv.id, ago(0)]);
    const r = await R.sweep({ trigger: 'manual', actor: 'tester@lybi.ai' });
    beforeLock = null;
    check(`a customer who writes while the sweep runs keeps everything (${kind})`, same(await holds(w.old.conv.id), { ...FULL, messages: 3 }) && r.ran, await holds(w.old.conv.id));
  }
}

// ─── F. One at a time ──────────────────────────────────────────────

async function leaseTests() {
  section('F. One sweep at a time, and the automatic schedule');
  {
    await world();
    await setPeriods({ fields: 30 });
    const [a, b] = await Promise.all([R.sweep({ trigger: 'manual', actor: 'a' }), R.sweep({ trigger: 'auto', actor: 'automatic' })]);
    check('two sweeps at once: exactly one runs, the other returns "running"', [a, b].filter(x => x.ran).length === 1 && [a, b].filter(x => x.skipped === 'running').length === 1, [a, b]);
    check('…one record', (await one(`SELECT count(*)::int n FROM customer_deletions WHERE what = 'retention'`)).n === 1);
  }
  {
    await world();
    await setPeriods({ fields: 30 });
    const until = new Date(Date.now() + 5 * 60000).toISOString();
    await put('provider_config', { key: R._internal.LEASE_KEY, value: JSON.stringify({ holder: 'another copy', until }) });
    const before = await snapshot();
    const r = await R.sweep({ trigger: 'manual', actor: 'a' });
    check('another server copy holds the lease: this one does nothing', r.skipped === 'running' && same(before, await snapshot()));
    check('…and the status says it is running', (await R.status()).running === true);
    check('…its lease was not released by us', JSON.parse((await one(`SELECT value FROM provider_config WHERE key = $1`, [R._internal.LEASE_KEY])).value).holder === 'another copy');
    await E.query(`UPDATE provider_config SET value = $2 WHERE key = $1`, [R._internal.LEASE_KEY, JSON.stringify({ holder: 'another copy', until: new Date(Date.now() - 1000).toISOString() })]);
    const r2 = await R.sweep({ trigger: 'manual', actor: 'a' });
    check('a lease that expired (a copy that died) is taken over', r2.ran === true);
    check('…and released at the end', (await R.status()).running === false);
  }
  {
    await world();
    await setPeriods({ fields: 30 });
    const first = await R.sweep({ trigger: 'auto', actor: 'automatic' });
    check('the automatic sweep runs when there was none', first.ran && first.sweep.trigger === 'auto' && first.sweep.actor === 'automatic');
    check('…not again within 6 hours', (await R.sweep({ trigger: 'auto', actor: 'automatic' })).skipped === 'not_due');
    const manual = await R.sweep({ trigger: 'manual', actor: 'a' });
    check('…"run now" always may', manual.ran === true, manual);
    await E.query(`UPDATE customer_deletions SET at = now() - interval '7 hours'`);
    check('…after 6 hours it is due again', (await R.sweep({ trigger: 'auto', actor: 'automatic' })).ran === true);
  }
}

// ─── G. The record ─────────────────────────────────────────────────

async function recordTests() {
  section('G. The record of every sweep');
  {
    await world();
    await setPeriods({ fields: 30, runs: 7 });
    const r = await R.sweep({ trigger: 'manual', actor: 'noa@lybi.ai' });
    const row = await one(`SELECT * FROM customer_deletions WHERE id = $1`, [r.sweep.id]);
    check('one row in customer_deletions: what / door retention, who pressed it', row.what === 'retention' && row.door === 'retention' && row.actor === 'noa@lybi.ai');
    check('…state done, the periods it ran with, when it ended, how long', row.counts.state === 'done' && row.counts.periods.fields === 30 && row.counts.periods.runs === 7 && row.counts.periods.conversations === null && row.counts.periods.context === null && !!row.counts.finishedAt && Number.isFinite(row.counts.durationMs), row.counts);
    check('…counts per kind and table, nothing personal', same(row.counts.kinds.fields, { context_data: 1 }) && row.counts.kinds.runs.addon_runs === 4 && !JSON.stringify(row).includes('OLDWORD'), row.counts.kinds);
    const st = await R.status();
    check('the status shows it as the last sweep, with totals', st.lastSweep.id === r.sweep.id && st.lastSweep.totals.fields === 1 && st.lastSweep.totals.runs === 10 && st.sweeps.length === 1, st.lastSweep);
  }
  {
    const w = await world();
    await setPeriods({ runs: 30 });
    const before = await holds(w.old.conv.id);
    failOn = /UPDATE customer_deletions SET counts = \$2::jsonb, conversation_ids/;
    const realErr = console.error; console.error = () => {};
    let err = null;
    try { await R.sweep({ trigger: 'manual', actor: 'a' }); } catch (e) { err = e.message; }
    console.error = realErr; failOn = null;
    check('a failure inside a batch: that batch is rolled back with its counts', err === 'injected failure' && same(await holds(w.old.conv.id), before), err);
    const st = await R.status();
    check('…the record says failed, with the reason', st.lastSweep.state === 'failed' && st.lastSweep.error === 'injected failure' && st.lastSweep.totals.runs === 0, st.lastSweep);
    check('…the lease is free: the next one runs', (await R.sweep({ trigger: 'manual', actor: 'a' })).ran === true);
  }
  {
    await world();
    await setPeriods({ fields: 30 });
    await put('customer_deletions', { what: 'retention', door: 'retention', actor: 'automatic', counts: { state: 'running', trigger: 'auto', periods: {}, kinds: {} } });
    check('a sweep whose server died shows as interrupted, not running', (await R.status()).lastSweep.state === 'interrupted');
  }
}

// ─── H. Not ready ──────────────────────────────────────────────────

async function readyTests() {
  section('H. A database without migration 079 (or 077)');
  for (const [what, opts] of [['without 079', { m079: false }], ['without 077', { m077: false }]]) {
    await fresh(opts);
    const ag = await put('agents', { name: 'Builder · acme', url_slug: 'acme', domain: 'builder-v2', is_active: false });
    await seedConv(ag.id, 'OLDWORD', { last: 40 });
    await setPeriods({ conversations: 7 });
    const before = await snapshot();
    const r = await R.sweep({ trigger: 'manual', actor: 'a' });
    const st = await R.status();
    check(`${what}: the periods are kept, no sweep runs, the status says not ready`, r.skipped === 'not_ready' && same(before, await snapshot()) && st.ready === false && st.periods.conversations === 7 && st.sweeps.length === 0, [r, st.ready]);
  }
  await fresh();
  check('migration 079 runs twice without harm', await apply079((t, v) => E.query(t, v), { log: () => {} }).then(() => true, () => false));
  let refused = null;
  try { await E.query(`INSERT INTO customer_deletions (what, door) VALUES ('anything', 'x')`); } catch (e) { refused = e.message; }
  check('…and still refuses any other "what"', !!refused);
}

// ─── I. Who may change it ──────────────────────────────────────────

async function accessTests() {
  section('I. Who may change it: the management center');
  const express = require('express');
  const me = { all: false, signedIn: true, email: 'bank@bank.example' };
  stub('builder/services/manageAccess.js', {
    agentsFor: async () => [], canOpen: async () => ({ exists: true, allowed: true }),
    grantsFor: async email => (email === 'boss@lybi.ai' ? { email, all: true, agentIds: [] } : email === 'bank@bank.example' ? { email, all: false, agentIds: ['ag'] } : null),
    listGrants: async () => [],
  });
  stub('builder/services/manageSession.js', { verify: async () => (me.signedIn ? { email: me.email, name: 'X' } : null), fromRequest: () => 'x' });
  stub('services/admin.service.js', {});
  const app = express();
  app.use(express.json());
  app.use('/api/manage', require('../builder/routes/manageRoute'));
  const srv = app.listen(0);
  const call = async (method, p, body) => {
    const x = await fetch(`http://127.0.0.1:${srv.address().port}/api/manage/retention${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: x.status, ...(await x.json()) };
  };
  try {
    await world();
    let g = await call('GET', '');
    check('a bank manager reads it — read only', g.status === 200 && g.canEdit === false && g.kinds.length === 4 && g.ready === true);
    const before = await snapshot();
    const tries = [await call('PUT', '', { conversations: 7 }), await call('POST', '/run', {}), await call('POST', '/preview', { conversations: 7 })];
    check('…the server refuses their change, run and preview (403 read_only)', tries.every(t => t.status === 403 && t.code === 'read_only') && (await R.getSettings()).periods.conversations === null && same(before, await snapshot()), tries);
    me.signedIn = false;
    check('signed out: 401', (await call('GET', '')).status === 401 && (await call('PUT', '', { fields: 7 })).status === 401);
    Object.assign(me, { signedIn: true, email: 'boss@lybi.ai' });
    g = await call('GET', '');
    check('the Lybi team (every-agent grant) may edit', g.status === 200 && g.canEdit === true);
    const pv = await call('POST', '/preview', { fields: 30 });
    check('…preview: what the next sweep would reach', pv.status === 200 && pv.counts.fields === 1 && pv.counts.conversations === 0, pv);
    check('…a wrong value: 400 bad_retention, nothing saved', (await call('PUT', '', { fields: 14 })).code === 'bad_retention' && (await R.getSettings()).periods.fields === null);
    const put1 = await call('PUT', '', { fields: 30 });
    check('…a change: saved in their name, the whole state back', put1.status === 200 && put1.periods.fields === 30 && put1.changedBy === 'boss@lybi.ai' && put1.canEdit === true, put1);
    const run = await call('POST', '/run', {});
    check('…run now: answers when done, with the record', run.status === 200 && run.lastSweep && run.lastSweep.actor === 'boss@lybi.ai' && run.lastSweep.trigger === 'manual' && run.lastSweep.totals.fields === 1, run.lastSweep);
    await call('PUT', '', { fields: 'keep' });
    const none = await call('POST', '/run', {});
    check('…nothing set: 409 nothing_set', none.status === 409 && none.code === 'nothing_set');
  } finally { srv.close(); }

  section('I. Who may change it: the Builder MCP');
  const mcp = express();
  mcp.use(express.json());
  const as = { owner: null };
  mcp.use((req, _res, next) => { if (as.owner) req.access = { principal: { kind: 'mcp', email: as.owner, name: as.owner, person: { email: as.owner } } }; next(); });
  const realLog = console.log; console.log = () => {};
  mcp.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  console.log = realLog;
  const msrv = mcp.listen(0);
  const callM = async (method, p, body) => {
    const x = await fetch(`http://127.0.0.1:${msrv.address().port}/builder/mcp${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: x.status, text: await x.text() };
  };
  try {
    await world();
    let t = await callM('GET', '');
    check('the entry page teaches it', t.text.includes('/retention') && /LAST ACTIVITY/.test(t.text) && /"confirm": true/.test(t.text));
    t = await callM('GET', '/retention');
    check('GET /retention: every kind in words, never set, no sweeps', t.status === 200 && /Fields \(the collected values\): keep/.test(t.text) && /Never set/.test(t.text) && /none yet/.test(t.text), t.text);
    const before = await snapshot();
    t = await callM('POST', '/retention', { fields: 30 });
    check('a change without a personal link: 403, nothing changed', t.status === 403 && (await R.getSettings()).periods.fields === null, t.text);
    t = await callM('POST', '/retention/run', {});
    check('run now without a personal link: 403', t.status === 403 && same(before, await snapshot()));
    as.owner = 'bank@bank.example';
    t = await callM('POST', '/retention', { fields: 30, confirm: true });
    check('a personal link of someone not on the Lybi team: 403', t.status === 403 && /not an every-agent manager/.test(t.text) && (await R.getSettings()).periods.fields === null, t.text);
    as.owner = 'boss@lybi.ai';
    t = await callM('POST', '/retention', { fields: 30 });
    check('the Lybi team: a change that would delete something asks for confirm first, nothing saved', t.status === 409 && /of 1 conversation/.test(t.text) && (await R.getSettings()).periods.fields === null, t.text);
    t = await callM('POST', '/retention', { fields: 30, confirm: true });
    check('…with confirm: saved in the link owner\'s name', t.status === 200 && /Saved by boss@lybi.ai/.test(t.text) && (await R.getSettings()).periods.fields === 30, t.text);
    t = await callM('POST', '/retention', { context: 365 });
    check('…a change that deletes nothing now needs no confirm', t.status === 200 && (await R.getSettings()).periods.context === 365, t.text);
    t = await callM('POST', '/retention', { logs: 7 });
    check('…a wrong kind: 400, nothing changed', t.status === 400 && /Unknown kind/.test(t.text));
    t = await callM('POST', '/retention/run', {});
    check('…run now: done, with what it deleted', t.status === 200 && /^Done:/.test(t.text) && /run now by boss@lybi.ai — conversations 0, fields 1, context 0/.test(t.text), t.text);
  } finally { msrv.close(); }
}

(async () => {
  mapTests();
  const probe = await engine();
  if (!probe) check('a throwaway Postgres is available (PGLITE_PATH or TEST_PG_URL)', false);
  else {
    await probe.close();
    R = require('../builder/services/dataRetention');
    const realLog = console.log;
    console.log = (...a) => { if (!String(a[0]).startsWith('[retention]')) realLog(...a); };
    await settingsTests(); await defaultsTests(); await kindTests(); await clockTests();
    await leaseTests(); await recordTests(); await readyTests(); await accessTests();
    console.log = realLog;
    await E.close();
  }
  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})().catch(err => { console.error('BATTERY CRASHED:', err); process.exit(1); });
