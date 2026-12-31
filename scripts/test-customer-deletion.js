#!/usr/bin/env node
/**
 * Battery for customer deletion (board #1029). No .env, no network, no model,
 * no real database: a throwaway Postgres lives inside this process (PGlite),
 * or, for the concurrency section too, a LOCAL Postgres you name.
 *
 *   node scripts/test-customer-deletion.js
 *   node scripts/test-customer-deletion.js --guard        only the two guards (no database needed)
 *   TEST_PG_URL=postgres://user@127.0.0.1:5432/x node scripts/test-customer-deletion.js
 *
 * PGlite is found through PGLITE_PATH, the server's node_modules, or
 * C:/workspace/lybi/node_modules. TEST_PG_URL must be a loopback address, or name the database lybi_test.
 *
 *   A. the guard: every table with a person / conversation / message column is
 *      declared in customerDataMap.js — and the guard FAILS on one that is not
 *   B. the second guard: nothing in builder/ deletes these tables by itself
 *   C. deleting a user, a conversation, messages: zero rows left, anywhere,
 *      and nobody else's row touched; rollback; refusals; evidence
 *   C6. a WhatsApp customer (#1118): the log of what Meta sent and what we sent
 *   D. a database with none of 077 and without the Lybi-only tables (Aspect's)
 *   E. the real routes: wrong agent, an Alfred chat, a V1 conversation, 409
 *   F. a REAL turn (BuilderRunner.runOnce) whose conversation is deleted at
 *      every point of it, as if by another server copy: nothing comes back
 *   G. two connections at once (real Postgres only)
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
process.env.DB_HOST = '127.0.0.255';
delete process.env.DATABASE_URL;

const path = require('path');
const fs = require('fs');
const SERVER = path.join(__dirname, '..');
const { getTableConfig } = require('drizzle-orm/pg-core');
const { drizzle } = require('drizzle-orm/node-postgres');
const map = require('../builder/services/customerDataMap');

let passes = 0;
let fails = 0;
let skips = 0;
function check(name, ok, extra) {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
const skip = (name, why) => { skips++; console.log(`SKIP  ${name} — ${why}`); };
const section = t => console.log(`\n── ${t} ──`);

// ─── A. The guard ──────────────────────────────────────────────────

const IDENTIFYING = /(^|_)(user|conversation|conv|message|msg|chat|customer|client|visitor|contact|person|member|session)(_external)?_(id|ref|key)$|^(external_ref|phone|email|msisdn)$/;
const PERSON_TABLES = new Set(['users', 'conversations', 'messages']);

function filesUnder(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'docs', 'verification', 'public', 'data'].includes(e.name)) continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory()) filesUnder(f, out);
    else if (/\.(js|sql)$/.test(e.name)) out.push(f);
  }
  return out;
}

/** [{ table, column, where }] of every identifying column in DDL text. */
function ddlColumns(text, where) {
  const found = [];
  const create = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:[a-z_]\w*\.)?[a-z_]\w*)\s*\(/gi;
  for (let m; (m = create.exec(text));) {
    let depth = 1;
    let i = create.lastIndex;
    for (; i < text.length && depth; i++) { if (text[i] === '(') depth++; else if (text[i] === ')') depth--; }
    const body = text.slice(create.lastIndex, i - 1).replace(/--[^\n]*/g, '').replace(/\/\/[^\n]*/g, '');
    for (const line of body.split(/,(?![^()]*\))/)) {
      const col = /^\s*"?([a-z_]\w*)"?\s+[a-z]/i.exec(line);
      if (!col || /^(primary|unique|constraint|check|foreign)$/i.test(col[1])) continue;
      const ref = /REFERENCES\s+(?:public\.)?(\w+)/i.exec(line);
      if (IDENTIFYING.test(col[1].toLowerCase()) || (ref && PERSON_TABLES.has(ref[1].toLowerCase()))) found.push({ table: m[1].replace(/^public\./, '').toLowerCase(), column: col[1].toLowerCase(), where });
    }
  }
  const alter = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:[a-z_]\w*\.)?[a-z_]\w*)([\s\S]*?);/gi;
  for (let m; (m = alter.exec(text));) {
    const add = /ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_]\w*)"?([^,;]*)/gi;
    for (let c; (c = add.exec(m[2]));) {
      const ref = /REFERENCES\s+(?:public\.)?(\w+)/i.exec(c[2]);
      if (IDENTIFYING.test(c[1].toLowerCase()) || (ref && PERSON_TABLES.has(ref[1].toLowerCase()))) found.push({ table: m[1].replace(/^public\./, '').toLowerCase(), column: c[1].toLowerCase(), where });
    }
  }
  return found;
}

/** The same from drizzle table objects, foreign keys included. */
function drizzleColumns(tables, where) {
  const found = [];
  for (const t of tables) {
    const c = getTableConfig(t);
    for (const col of c.columns) if (IDENTIFYING.test(col.name)) found.push({ table: c.name, column: col.name, where });
    for (const fk of c.foreignKeys) {
      const r = fk.reference();
      if (PERSON_TABLES.has(getTableConfig(r.foreignTable).name)) for (const col of r.columns) found.push({ table: c.name, column: col.name, where });
    }
  }
  return found;
}

const isTable = v => { try { return !!getTableConfig(v).name; } catch { return false; } };
const schemaTables = () => Object.values(require('../db/schema')).filter(isTable);

function undeclared(found) {
  const declared = new Map();
  for (const p of map.PLACES) declared.set(p.table, new Set([...(declared.get(p.table) || []), ...p.columns]));
  return found.filter(f => !(f.table in map.NOT_CUSTOMER) && !(declared.get(f.table) && declared.get(f.table).has(f.column)));
}

function guardSources() {
  const found = drizzleColumns(schemaTables(), 'db/schema');
  found.push(...drizzleColumns(Object.values(require('../db/schema/builder')).filter(isTable), 'db/schema/builder.js'));
  // The Aspect task board has its own database and a file of its own.
  for (const f of filesUnder(SERVER)) {
    const rel = path.relative(SERVER, f).replace(/\\/g, '/');
    if (rel === 'scripts/test-customer-deletion.js' || map.NOT_CUSTOMER_SOURCES.some(re => re.test(rel))) continue;
    const text = fs.readFileSync(f, 'utf8');
    if (/CREATE\s+TABLE|ADD\s+COLUMN/i.test(text)) found.push(...ddlColumns(text, rel));
  }
  return found;
}

function guardTests() {
  section('A. The guard: no table about a person is forgotten');
  const found = guardSources();
  const missing = undeclared(found);
  check(`every identifying column is declared (${found.length} found, ${new Set(found.map(f => f.table)).size} tables)`,
    missing.length === 0, missing.map(m => `${m.table}.${m.column} (${m.where})`).join('; '));
  for (const must of ['addon_runs', 'context_data', 'trigger_events', 'error_events', 'protection_events', 'llm_usage', 'messages', 'message_feedback', 'chat_attachments']) {
    check(`the guard sees ${must}`, found.some(f => f.table === must));
  }
  // The guard must fail when it should.
  const bad = (what, f) => check(`FAILS on an undeclared table: ${what}`, undeclared(f).length > 0);
  bad('a migration', ddlColumns('CREATE TABLE IF NOT EXISTS zz_notes (id serial, conversation_id integer NOT NULL, body text);', 'x.sql'));
  bad('a column added later', ddlColumns('ALTER TABLE task_links_x ADD COLUMN IF NOT EXISTS user_id integer;', 'x.sql'));
  bad('a foreign key under another name', ddlColumns('CREATE TABLE zz_ratings (id serial, about integer REFERENCES messages(id));', 'x.sql'));
  bad('inline DDL in code', ddlColumns('await q(`CREATE TABLE IF NOT EXISTS zz_inline (id bigserial, customer_id text)`)', 'x.js'));
  const { pgTable, serial, integer, text } = require('drizzle-orm/pg-core');
  bad('a drizzle table', drizzleColumns([pgTable('zz_drizzle', { id: serial('id'), messageId: integer('message_id'), note: text('note') })], 'x'));
  bad('a new column on a declared table', [{ table: 'addon_runs', column: 'user_id', where: 'x' }]);
  check('passes on a table about nobody', undeclared(ddlColumns('CREATE TABLE zz_colors (id serial, name text);', 'x.sql')).length === 0);

  section('B. Nothing in builder/ deletes these tables by itself');
  const raw = [];
  const ALLOWED = {
    // A turn that produced no reply drops its own empty placeholder row.
    'builder/routes/runtimeRoute.js': ['await d.delete(messages).where(eq(messages.id, asstMsgPlaceholder.id));'],
  };
  for (const f of filesUnder(path.join(SERVER, 'builder'))) {
    const rel = path.relative(SERVER, f).replace(/\\/g, '/');
    if (rel.endsWith('customerDeletion.js')) continue;
    fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach((line, i) => {
      if (!/\.delete\((messages|conversations|users|addonRuns|contextData|triggerEvents|thinkingSteps|messageFeedback)\)|DELETE FROM (messages|conversations|users|addon_runs|context_data)\b|adminService?\(?\)?\.deleteUser|admin\(\)\.deleteUser/.test(line)) return;
      if (!(ALLOWED[rel] || []).includes(line.trim())) raw.push(`${rel}:${i + 1}`);
    });
  }
  check('no other code path deletes them', raw.length === 0, raw.join(', '));
}

// ─── The throwaway database ────────────────────────────────────────

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

/** { query(config|text, values), connect(), close() } — what db.pg gives the code. */
async function engine() {
  const url = process.env.TEST_PG_URL;
  if (url) {
    const host = new URL(url).hostname;
    // Local, or the empty database kept for tests on the staging instance:
    // never one that holds data, whatever the address says.
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host) && new URL(url).pathname !== '/lybi_test') {
      throw new Error('TEST_PG_URL must be a local Postgres, or the database named lybi_test');
    }
    const { Pool } = require('pg');
    const schema = `del_test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: url, max: 8, options: `-c search_path=${schema}` });
    return { real: true, pool, query: (t, v) => pool.query(t, v), connect: () => pool.connect(),
      close: async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); } };
  }
  const PGlite = loadPglite();
  if (!PGlite) return null;
  const lite = new PGlite();
  const RAW = { 1114: v => v, 1184: v => v, 1082: v => v, 1186: v => v };
  // One connection: a transaction owns it until it ends, like a pool of one.
  let held = null;
  const queue = [];
  const free = () => { held = null; if (queue.length) queue.shift()(); };
  const take = who => (held === null ? (held = who, Promise.resolve()) : new Promise(r => queue.push(() => { held = who; r(); })));
  const send = async (t, v) => {
    const cfg = typeof t === 'string' ? { text: t } : t;
    const params = (v || cfg.values || []).map(x => (x instanceof Date ? x.toISOString() : x));
    const r = params.length || /^\s*(select|insert|update|delete|with)/i.test(cfg.text)
      ? await lite.query(cfg.text, params, { ...(cfg.rowMode === 'array' ? { rowMode: 'array' } : {}), ...(cfg.types ? { parsers: RAW } : {}) })
      : (await lite.exec(cfg.text)).pop() || { rows: [] };
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  const query = async (t, v) => { const me = {}; await take(me); try { return await send(t, v); } finally { free(); } };
  return { real: false, query, connect: async () => { const me = {}; await take(me); return { query: send, release: free }; }, close: () => lite.close() };
}

let E = null; // the engine in use; every module under test goes through it
let failOn = null; // a regex: the next matching statement throws (rollback test)
const wrapClient = c => ({ query: (t, v) => { const s = typeof t === 'string' ? t : t.text; if (failOn && failOn.test(s)) { failOn = null; return Promise.reject(new Error('injected failure')); } return c.query(t, v); }, release: () => c.release() });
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

function ddlOf(table, { cascade }) {
  const c = getTableConfig(table);
  const cols = c.columns.map(x => {
    const type = x.getSQLType();
    const def = x.hasDefault && !/serial/.test(type)
      ? (/timestamp/.test(type) ? ' DEFAULT now()' : ['string', 'number', 'boolean'].includes(typeof x.default) ? ` DEFAULT '${x.default}'` : type === 'jsonb' ? ` DEFAULT '{}'` : '')
      : '';
    return `"${x.name}" ${type}${x.primary ? ' PRIMARY KEY' : ''}${x.notNull && !x.primary ? ' NOT NULL' : ''}${x.isUnique ? ' UNIQUE' : ''}${def}`;
  });
  const fks = c.foreignKeys.map(f => { const r = f.reference(); return [r.columns[0].name, getTableConfig(r.foreignTable).name]; });
  if (c.name === 'trigger_events') fks.push(['conversation_id', 'conversations']); // migration 045 has it, drizzle does not say
  return { name: c.name, sql: `CREATE TABLE ${c.name} (${cols.join(', ')})`, fks: fks.map(([col, to]) => [to, `ALTER TABLE ${c.name} ADD FOREIGN KEY ("${col}") REFERENCES ${to}(id)${cascade ? ' ON DELETE CASCADE' : ''}`]) };
}

const { apply: apply077 } = require('../db/migrations/run-077-customer-deletion');

/** A new database: the drizzle schema, 059, and (unless `lybi: false`) the real migration 077. */
async function fresh({ lybi = true, cascade = false, without = [] } = {}) {
  if (E) await E.close();
  E = await engine();
  const WANT = ['agents', 'users', 'conversations', 'messages', 'thinking_steps', 'message_feedback', 'context_data', 'user_symptoms', 'crew_prompts', 'crew_members', 'llm_usage', 'test_runs', 'tasks',
    'addon_runs', 'trigger_events', 'error_events', 'protection_events', 'builder_agents', 'provider_config'];
  const all = new Map(schemaTables().map(t => [getTableConfig(t).name, t]));
  const { alfredApplyJobs } = require('../db/schema/builder');
  all.set('alfred_apply_jobs', alfredApplyJobs);
  const ddls = [...WANT, 'alfred_apply_jobs'].filter(n => !without.includes(n)).map(n => ddlOf(all.get(n), { cascade }));
  for (const d of ddls) await E.query(d.sql);
  const have = new Set(ddls.map(d => d.name));
  for (const d of ddls) for (const [to, sql] of d.fks) if (have.has(to)) await E.query(sql);
  if (!without.includes('chat_attachments')) await E.query(fs.readFileSync(path.join(SERVER, 'db/migrations/059_chat_attachments.sql'), 'utf8'));
  if (!lybi) return;
  await apply077((t, v) => E.query(t, v), { concurrently: false, log: () => {} });
  for (const f of ['076_builder_access', '082_whatsapp_events', '083_whatsapp_numbers', '085_whatsapp_phone_agents']) {
    await E.query(fs.readFileSync(path.join(SERVER, `db/migrations/${f}.sql`), 'utf8'));
  }
}

const one = async (sql, v) => (await E.query(sql, v)).rows[0];
async function tables() {
  return (await E.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1`)).rows.map(r => r.t);
}
/** { table: rows that contain `word` in any column } — the whole database, JSON included. */
async function traces(word) {
  const out = {};
  for (const t of await tables()) {
    const { n } = await one(`SELECT count(*)::int AS n FROM ${t} x WHERE x::text LIKE $1`, [`%${word}%`]);
    if (n) out[t] = n;
  }
  return out;
}
/** { table: hashes of the rows that contain any of `words` } — to prove someone's rows are identical. */
async function rowsWith(words) {
  const out = {};
  for (const t of await tables()) {
    const { rows } = await E.query(`SELECT md5(x::text) AS h FROM ${t} x WHERE x::text LIKE ANY($1::text[]) ORDER BY 1`, [words.map(w => `%${w}%`)]);
    if (rows.length) out[t] = rows.map(r => r.h).join();
  }
  return out;
}
async function snapshot() {
  const out = {};
  for (const t of await tables()) out[t] = (await E.query(`SELECT md5(x::text) AS h FROM ${t} x ORDER BY 1`)).rows.map(r => r.h).join();
  return out;
}

// ─── Seeding ───────────────────────────────────────────────────────

/** Insert into a table only when this database has it. */
async function put(table, row) {
  if (!(await one('SELECT to_regclass($1) AS t', [table])).t) return null;
  const keys = Object.keys(row);
  const vals = keys.map(k => (row[k] && typeof row[k] === 'object' && !(row[k] instanceof Date) && !Buffer.isBuffer(row[k]) ? JSON.stringify(row[k]) : row[k]));
  const { rows } = await E.query(`INSERT INTO ${table} (${keys.map(k => `"${k}"`).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, vals);
  return rows[0];
}
let runNo = 0;
const runRow = (conv, msg, word, over = {}) => ({
  id: `run_${++runNo}`, conversation_id: conv, message_id: msg, instance_id: 'i', plugin_id: 'talker', status: 'success',
  started_at: new Date('2026-11-01T10:00:00Z').toISOString(), run_data: { prompt: `You talk to ${word}`, rawOutput: word }, ...over,
});

/** A turn: the customer's message, the reply, the reply's runs, a trace of each kind of row. */
async function seedTurn(conv, word, text) {
  const u = await put('messages', { conversation_id: conv.id, role: 'user', content: text });
  const a = await put('messages', { conversation_id: conv.id, role: 'assistant', content: `reply to ${text}` });
  await put('addon_runs', runRow(conv.id, a.id, word, { run_data: { prompt: `History: ${text}`, rawOutput: word } }));
  await put('addon_runs', runRow(conv.id, a.id, word, { plugin_id: 'live-brain-panel' }));
  await put('thinking_steps', { message_id: a.id, conversation_id: conv.id, step_type: 's', step_description: word, step_order: 1 });
  await put('message_feedback', { assistant_message_id: a.id, user_message_id: u.id, feedback_text: word, source: 'message' });
  await put('error_events', { agent_slug: 'acme', conversation_id: conv.id, message_id: a.id, area: 'turn', kind: 'code', message: `boom ${word}`, detail: { stack: word }, fingerprint: 'f' });
  await put('trigger_events', { id: `tev_${++runNo}`, agent_id: 'ag', trigger_id: 't', trigger_type: 'silence', conversation_id: conv.id, message_id: a.id, brief_used: word, filter_result: [{ value: word }] });
  return { u, a };
}

/** One customer of `slug` with everything the platform can know about them, every text holding `word`. */
async function seedCustomer(agents, word, { slug = 'acme', tenant = slug, turns = 2 } = {}) {
  const user = await put('users', { external_id: `manual_acme_${word}_1`, name: word, phone: `05${word}`, email: `${word}@x.y`, tenant, metadata: { note: word }, role: 'user', source: 'web', subscription: 'demo' });
  const conv = await put('conversations', { user_id: user.id, agent_id: agents[slug], kind: 'user', channel: 'web', status: 'active', metadata: { kind: 'live', agentSlug: slug, name: `${word} says hello` } });
  const v1 = await put('conversations', { user_id: user.id, agent_id: agents[slug], external_id: `conv_${word}`, kind: 'user', channel: 'web', status: 'deleted', metadata: { title: word } });
  const alfred = await put('conversations', { user_id: user.id, agent_id: agents[slug], kind: 'alfred', channel: 'web', status: 'active', metadata: { agentSlug: slug, name: word } });
  await put('messages', { conversation_id: alfred.id, role: 'user', content: word });
  await put('alfred_apply_jobs', { id: `job_${word}`, chat_id: alfred.id, agent_slug: slug, owner_user_id: String(user.external_id).slice(0, 60), status: 'done', description: word, targets: [] });
  const seeded = [];
  for (let i = 0; i < turns; i++) seeded.push(await seedTurn(conv, word, `${word} says ${i === 0 ? 'hello' : `thing ${i}`}`));
  await put('messages', { conversation_id: v1.id, role: 'user', content: word });
  await put('addon_runs', runRow(conv.id, null, word, { plugin_id: 'talker' })); // a silent proactive turn
  await put('context_data', { user_id: user.id, conversation_id: conv.id, namespace: 'builder_memory', data: { memory: { _general: { name: word } }, panels: { p: word }, profilerPanels: { p: word } } });
  await put('context_data', { user_id: user.id, conversation_id: conv.id, namespace: 'builder_offline', data: { counters: { a: 1 }, w: word } });
  await put('context_data', { user_id: user.id, conversation_id: null, namespace: 'journey', data: { w: word } });
  await put('user_symptoms', { user_id: user.id, conversation_id: conv.id, user_provided_name: word });
  await put('trigger_events', { id: `tev_${++runNo}`, agent_id: 'ag', trigger_id: 't', trigger_type: 'silence', conversation_id: conv.id, brief_used: word });
  await put('error_events', { agent_slug: slug, conversation_id: conv.id, area: 'model', kind: 'code', message: word, fingerprint: 'f' });
  await put('protection_events', { agent_slug: slug, conversation_id: conv.id, side: 'server', surface: 'live', detectors: '{il-id}' });
  await put('llm_usage', { agent_name: slug, process: 'talker', model: 'm', provider: 'p', conversation_id: String(conv.id), user_id: user.external_id });
  await put('llm_usage', { agent_name: slug, process: 'talker', model: 'm', provider: 'p', conversation_id: String(conv.id), user_id: String(user.id) });
  await put('llm_usage', { agent_name: slug, process: 'v1', model: 'm', provider: 'p', conversation_id: v1.external_id, user_id: user.external_id });
  await put('message_feedback', { source: 'general', feedback_text: word, contact: word, created_by: user.id });
  await put('chat_attachments', { id: `att_${word}`, conversation_external_id: v1.external_id, user_external_id: user.external_id, filename: word, size_bytes: 1, kind: 'text', digest: word, content: Buffer.from('x') });
  await E.query('UPDATE users SET whatsapp_conversation_id = $1 WHERE id = $2', [conv.id, user.id]);
  return { user, conv, v1, alfred, turns: seeded, word };
}

async function seedAgents() {
  const out = {};
  for (const slug of ['acme', 'other']) out[slug] = (await put('agents', { name: `Builder · ${slug}`, url_slug: slug, domain: 'builder-v2', is_active: false })).id;
  return out;
}

async function world(opts) {
  await fresh(opts);
  const agents = await seedAgents();
  const ana = await seedCustomer(agents, 'ANAWORD');
  const ben = await seedCustomer(agents, 'BENWORD');
  // HQ's usage rows carry a number from ANOTHER table: never ours.
  await put('llm_usage', { agent_name: 'hq', process: 'hq_worker', model: 'm', provider: 'p', conversation_id: String(ana.conv.id), user_id: String(ana.user.id) });
  await put('test_runs', { type: 'simulation', agent_name: 'acme', status: 'completed', input: { lines: ['scripted line'], conversationId: ana.conv.id }, output: { turns: 2 } });
  await put('test_runs', { type: 'simulation', agent_name: 'acme', status: 'completed', input: { lines: ['other'], conversationId: ben.conv.id }, output: {} });
  await put('tasks', { title: 'bug', description: `<a href="https://x/acme/live/c/${ana.conv.id}">x</a> quote`, created_by: 'x' });
  await put('tasks', { title: 'not this one', description: `https://x/acme/live/c/${ana.conv.id}77`, created_by: 'x' });
  return { agents, ana, ben };
}

// ─── WhatsApp customers ────────────────────────────────────────────

const PNID = '1000';
let waNo = 0;
/** A person's WhatsApp message as the webhook stores it. → its row */
async function waIn(phone, word, text) {
  const events = require('../whatsappWebhook/events');
  const [row] = await events.store(events.eventsOf({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: PNID, display_phone_number: '97230000' }, contacts: [{ wa_id: phone, profile: { name: word } }],
    messages: [{ id: `wamid.in.${++waNo}`, from: phone, type: 'text', timestamp: '1700000000', text: { body: text } }] } }] }] }));
  return row;
}
/** Meta's delivery status of a message we sent. */
async function waStatus(phone, wamid, status = 'read') {
  const events = require('../whatsappWebhook/events');
  await events.store([{ kind: 'status', wamid, status, phone_number_id: PNID, to_phone: phone, payload: { id: wamid, status, recipient_id: phone } }]);
}
/**
 * One WhatsApp turn through the real events.js. `old`: as the rows were
 * written before the link to the message; 'failed': …and the turn failed, so
 * not even the conversation is on it.
 */
async function waTurn(c, text, { old = false } = {}) {
  const events = require('../whatsappWebhook/events');
  const row = await waIn(c.phone, c.word, text);
  const u = await put('messages', { conversation_id: c.conv.id, role: 'user', content: text.trim() });
  const a = await put('messages', { conversation_id: c.conv.id, role: 'assistant', content: `${c.word} reply` });
  const wamid = `wamid.out.${++waNo}`;
  await events.recordSent({ phoneNumberId: PNID, to: c.phone, text: `${c.word} reply`, wamid, replyTo: row.id, handledBy: 'agent', agentId: 'ag', conversationId: c.conv.id, messageId: a.id, payload: { request: { to: c.phone, body: c.word } } });
  await waStatus(c.phone, wamid, 'delivered');
  await waStatus(c.phone, wamid, 'read');
  await events.markHandled(row.id, { handledBy: 'agent', agentId: 'ag', conversationId: old === 'failed' ? null : c.conv.id, messageId: old ? null : u.id });
  return { row, u, a, wamid };
}
async function waCustomer(agents, word, phone, slug = 'acme') {
  const user = await put('users', { external_id: `wa_${phone}`, name: word, phone, role: 'user', source: 'whatsapp', subscription: 'demo' });
  const conv = await waConversation(agents, user, phone, slug);
  await put('whatsapp_phone_agents', { phone_number_id: PNID, phone, agent_id: 'ag' });
  return { user, conv, phone, word };
}
const waConversation = (agents, user, phone, slug = 'acme') => put('conversations', { user_id: user.id, agent_id: agents[slug], kind: 'user', channel: 'whatsapp', status: 'active', metadata: { kind: 'live', agentSlug: slug, whatsapp: { phone, phoneNumberId: PNID } } });
/** Ana and Ben on WhatsApp, saying the SAME words, with every kind of row. */
async function waWorld() {
  await fresh();
  const agents = await seedAgents();
  await put('builder_agents', { id: 'ag', project_id: 'p', slug: 'acme' });
  const ana = await waCustomer(agents, 'ANAWORD', '972500000001');
  const ben = await waCustomer(agents, 'BENWORD', '972500000002');
  const turns = {};
  for (const c of [ana, ben]) {
    turns[c.word] = { linked: await waTurn(c, 'my id is SECRETID'), old: await waTurn(c, '  old words OLDWORDS\n', { old: true }), failed: await waTurn(c, 'words FAILWORDS', { old: 'failed' }) };
    await waIn(c.phone, c.word, 'never reached a conversation LOOSEWORDS'); // default reply: no conversation
  }
  return { agents, ana, ben, turns };
}

const refusal = async p => { try { await p; return null; } catch (e) { return e.code || e.message; } };

// ─── Tests ─────────────────────────────────────────────────────────

stub('services/db.pg.js', dbStub);
const usageRows = [];
stub('services/usageLogger.js', { logUsage: r => usageRows.push(r), logWebSearches: () => {}, getProviderFromModel: () => 'openai' });
let onModel = async () => {};
const modelUsers = [];
const fakeLlm = {
  sendMessageStreamWithPrompt(_m, _c, cfg) {
    modelUsers.push(cfg.userId);
    return (async function* () { yield 'Hello '; await onModel('talker'); yield 'ANAWORD'; yield { type: 'usage', inputTokens: 1, outputTokens: 1, durationMs: 1 }; }());
  },
  async sendOneShot(_s, _m, o) {
    modelUsers.push(o.userId);
    await onModel(String(o.context || ''));
    const text = /summarizer/.test(o.context) ? '{"text":"ANAWORD summary"}' : /field/.test(o.context) ? '{"name":"ANAWORD"}' : 'ANAWORD panel';
    return { text, stopReason: 'end_turn', usage: {} };
  },
};
stub('services/llm.js', fakeLlm);
stub('services/kb.vectorStore.service.js', { query: async () => ({ results: [] }) });

async function coreTests() {
  const del = require('../builder/services/customerDeletion');

  for (const cascade of [false, true]) {
    section(`C1. Deleting a user (foreign keys ${cascade ? 'with' : 'without'} cascade)`);
    const { ana, ben } = await world({ cascade });
    const benBefore = await traces('BENWORD');
    const r = await del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'manage', actor: 'noa@x.y', onlyAgent: true });
    check('no trace of her words anywhere in the database', Object.keys(await traces('ANAWORD')).length === 0, await traces('ANAWORD'));
    check('every row of the other customer is untouched', JSON.stringify(benBefore) === JSON.stringify(await traces('BENWORD')), [benBefore, await traces('BENWORD')]);
    check('returns what was deleted', r.deleted && r.conversations === 3 && r.counts.addon_runs === 5, r);
    const usage = await one(`SELECT count(*)::int n, count(conversation_id)::int c, count(user_id)::int u FROM llm_usage WHERE agent_name = 'acme'`);
    check('usage rows stay for the cost, without the ids', usage.n === 6 && usage.c === 3 && usage.u === 3, usage);
    const hq = await one(`SELECT conversation_id c, user_id u FROM llm_usage WHERE agent_name = 'hq'`);
    check("HQ's usage row with the same number is not touched", hq.c === String(ana.conv.id) && hq.u === String(ana.user.id), hq);
    const prot = await one('SELECT count(*)::int n, count(conversation_id)::int c FROM protection_events');
    check('protection statistics stay, unlinked', prot.n === 2 && prot.c === 1, prot);
    const sims = (await E.query('SELECT input FROM test_runs ORDER BY id')).rows.map(x => x.input);
    check('her simulation keeps its script and loses the pointer; the other keeps both', sims[0].lines[0] === 'scripted line' && !('conversationId' in sims[0]) && sims[1].conversationId === ben.conv.id, sims);
    check('board tasks are not edited', (await one('SELECT count(*)::int n FROM tasks')).n === 2);
    const ev = await one('SELECT * FROM customer_deletions');
    check('evidence: who, what, how much, which tasks', ev.what === 'user' && ev.door === 'manage' && ev.actor === 'noa@x.y' && ev.user_id === ana.user.id && ev.conversation_ids.length === 3 && ev.counts.messages === 6 && ev.task_ids.length === 1, ev);
    check('evidence holds nothing personal', !/ANAWORD|manual_/.test(JSON.stringify(ev)));
    check('a second delete says there is no such user', (await refusal(del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'manage' }))) === 'no_user');
  }

  section('C6. A WhatsApp customer: the log goes too (#1118)');
  {
    const ofBen = ['BENWORD', '972500000002'];
    const logOf = phone => E.query('SELECT * FROM whatsapp_events WHERE from_phone = $1 OR to_phone = $1 ORDER BY id', [phone]).then(r => r.rows);
    let w = await waWorld();
    let before = await rowsWith(ofBen);
    check('the fixture: 13 rows in the log per person, and a phone match', (await logOf(w.ana.phone)).length === 13 && before.whatsapp_phone_agents, (await logOf(w.ana.phone)).length);
    let r = await del.deleteUser({ userId: w.ana.user.id, agentSlug: 'acme', door: 'manage', actor: 'noa@x.y', onlyAgent: true });
    check('the person: no name, words or phone left anywhere — also what never reached a conversation', !Object.keys(await rowsWith(['ANAWORD', w.ana.phone])).length, await rowsWith(['ANAWORD', w.ana.phone]));
    check('…every row of the other person, who said the same words, is identical', JSON.stringify(before) === JSON.stringify(await rowsWith(ofBen)));
    check('…and it is counted', r.counts.whatsapp_events === 13 && r.counts.whatsapp_phone_agents === 1, r.counts);

    w = await waWorld();
    before = await rowsWith(ofBen);
    const second = { ...w.ana, conv: await waConversation(w.agents, w.ana.user, w.ana.phone, 'other') };
    const other = await waTurn(second, 'on another agent');
    r = await del.deleteConversation({ conversationId: w.ana.conv.id, agentSlug: 'acme', door: 'chat' });
    let left = await logOf(w.ana.phone);
    check('a conversation: its log goes — linked, old, failed turns and their statuses', !left.some(x => /SECRETID|OLDWORDS|FAILWORDS/.test(x.text)) && r.counts.whatsapp_events === 12, [r.counts, left.map(x => [x.kind, x.text])]);
    check("…her conversation with another agent keeps its log, and so do words that belong to no conversation", left.length === 5 && left.filter(x => x.conversation_id === second.conv.id).length === 2 && left.filter(x => x.kind === 'status' && x.wamid === other.wamid).length === 2 && left.some(x => /LOOSEWORDS/.test(x.text)), left.map(x => [x.kind, x.text]));
    check('…the other person is identical', JSON.stringify(before) === JSON.stringify(await rowsWith(ofBen)));

    for (const [kind, words] of [['linked', 'SECRETID'], ['old', 'OLDWORDS'], ['failed', 'FAILWORDS']]) {
      w = await waWorld();
      before = await rowsWith(ofBen);
      const t = w.turns.ANAWORD[kind];
      const was = (await logOf(w.ana.phone)).filter(x => x.id !== t.row.id && x.wamid !== t.wamid).map(x => JSON.stringify(x));
      const id = { conversationId: w.ana.conv.id, agentSlug: 'acme', door: 'chat' };
      r = await del.deleteMessages({ ...id, messageId: t.u.id, alsoMessageIds: [t.a.id] });
      left = await logOf(w.ana.phone);
      check(`one message and its reply (${kind}): both log rows and the statuses go`, !left.some(x => x.text && x.text.includes(words)) && r.counts.whatsapp_events === 4 && !r.counts.whatsapp_not_found, r.counts);
      check('…her other rows and the other person are identical', JSON.stringify(was) === JSON.stringify(left.map(x => JSON.stringify(x))) && JSON.stringify(before) === JSON.stringify(await rowsWith(ofBen)));
    }

    w = await waWorld();
    const id = { conversationId: w.ana.conv.id, agentSlug: 'acme', door: 'chat' };
    const yes1 = await waTurn(w.ana, 'yes', { old: true });
    const yes2 = await waTurn(w.ana, 'yes', { old: true });
    r = await del.deleteMessages({ ...id, messageId: yes1.u.id });
    check('two old rows with the same words: they cannot be told apart, so both log rows go', !(await logOf(w.ana.phone)).some(x => x.text === 'yes') && r.counts.whatsapp_events === 2, r.counts);
    check('…the other message itself stays in the conversation', !!(await one('SELECT 1 FROM messages WHERE id = $1', [yes2.u.id])));
    const now1 = await waTurn(w.ana, 'yes');
    const now2 = await waTurn(w.ana, 'yes');
    await del.deleteMessages({ ...id, messageId: now1.u.id });
    check('two linked rows with the same words: only the right one goes', JSON.stringify((await logOf(w.ana.phone)).filter(x => x.text === 'yes').map(x => x.id)) === JSON.stringify([now2.row.id]));
    const changed = await waTurn(w.ana, 'text CHANGEDLATER', { old: true });
    await E.query(`UPDATE messages SET content = '[hidden]' WHERE id = $1`, [changed.u.id]);
    r = await del.deleteMessages({ ...id, messageId: changed.u.id });
    check('an old row whose message was changed since cannot be found: said in the result and the evidence', r.counts.whatsapp_not_found === 1 && (await one('SELECT counts c FROM customer_deletions ORDER BY id DESC LIMIT 1')).c.whatsapp_not_found === 1, r.counts);

    // Deleted while the turn runs: what is written after it holds nothing of theirs.
    const events = require('../whatsappWebhook/events');
    for (const what of ['conversation', 'message']) {
      w = await waWorld();
      before = await rowsWith(ofBen);
      const row = await waIn(w.ana.phone, w.ana.word, 'mid turn MIDWORDS');
      const late = { conversationId: w.ana.conv.id, messageId: null };
      if (what === 'message') {
        const m = await put('messages', { conversation_id: w.ana.conv.id, role: 'user', content: 'something else' });
        late.messageId = m.id;
        await del.deleteMessages({ conversationId: w.ana.conv.id, agentSlug: 'acme', door: 'chat', messageId: m.id });
      } else await del.deleteConversation({ conversationId: w.ana.conv.id, agentSlug: 'acme', door: 'chat' });
      const n = (await one('SELECT count(*)::int n FROM whatsapp_events')).n;
      await events.markHandled(row.id, { handledBy: 'agent', agentId: 'ag', error: 'ANAWORD failed', ...late });
      await events.recordSent({ phoneNumberId: PNID, to: w.ana.phone, text: 'LATEREPLY', wamid: 'wamid.late', replyTo: row.id, handledBy: 'agent', ...late });
      const claimed = await events.claimTriggerSend({ phoneNumberId: PNID, to: w.ana.phone, text: 'LATEREPLY', agentId: 'ag', ...late });
      const e = await one('SELECT * FROM whatsapp_events WHERE id = $1', [row.id]);
      check(`deleted mid-turn (${what}): the incoming row stays bare, nothing new is written`, e.handled_at && !e.text && !e.from_phone && !e.contact_name && !e.wamid && !e.handle_error && !e.conversation_id && !e.message_id && JSON.stringify(e.payload) === '{}'
        && claimed === null && (await one('SELECT count(*)::int n FROM whatsapp_events')).n === n && !(await traces('LATEREPLY')).whatsapp_events, e);
      check('…the other person is identical', JSON.stringify(before) === JSON.stringify(await rowsWith(ofBen)));
    }

    w = await waWorld();
    const orphans = require('./clean-deletion-orphans');
    const quietLog = { apply: true, log: () => {} };
    before = await snapshot();
    await orphans.scan((t, v) => E.query(t, v), quietLog);
    check('the clean-up of old leftovers touches nothing of living customers', JSON.stringify(before) === JSON.stringify(await snapshot()));
    before = await rowsWith(ofBen);
    // As deletions left it until now: the person and the conversation gone, the log kept.
    await E.query('DELETE FROM messages WHERE conversation_id = $1', [w.ana.conv.id]);
    await E.query('DELETE FROM conversations WHERE id = $1', [w.ana.conv.id]);
    await E.query('DELETE FROM users WHERE id = $1', [w.ana.user.id]);
    await orphans.scan((t, v) => E.query(t, v), quietLog);
    check('…and clears what earlier deletions left in the log', (await logOf(w.ana.phone)).length === 0 && JSON.stringify(before) === JSON.stringify(await rowsWith(ofBen)), (await logOf(w.ana.phone)).length);
  }

  section('C2. Deleting a conversation');
  {
    const { ana, ben } = await world();
    const benBefore = await traces('BENWORD');
    const r = await del.deleteConversation({ conversationId: ana.conv.id, agentSlug: 'ACME', door: 'chat' });
    const left = await traces('ANAWORD');
    // What is about the PERSON stays: their row, user-level context, their other chats, general feedback.
    check('only rows of the person and of their other chats remain', JSON.stringify(Object.keys(left).sort()) === JSON.stringify(['alfred_apply_jobs', 'chat_attachments', 'context_data', 'conversations', 'llm_usage', 'message_feedback', 'messages', 'users']), left);
    check('…exactly: 1 user-level context, 2 other conversations, 1 general feedback, 1 V1 usage row', left.context_data === 1 && left.conversations === 2 && left.message_feedback === 1 && left.llm_usage === 1 && left.messages === 2, left);
    check('the other customer is untouched', JSON.stringify(benBefore) === JSON.stringify(await traces('BENWORD')));
    check('no one points at it any more', (await one('SELECT whatsapp_conversation_id w FROM users WHERE id = $1', [ana.user.id])).w === null);
    const ev = await one('SELECT * FROM customer_deletions');
    check('evidence: actor unknown when the door has no sign-in', ev.what === 'conversation' && ev.actor === 'unknown' && ev.conversation_ids[0] === ana.conv.id && r.evidence === Number(ev.id), ev);
    check('actorOf: email, else name, else unknown', del.actorOf({ builderUser: { email: 'a@b', name: 'A' } }) === 'a@b' && del.actorOf({ builderUser: { email: null, name: 'Key: Noa' } }) === 'Key: Noa' && del.actorOf({ manageUser: { email: 'm@b' }, builderUser: { email: 'x' } }) === 'm@b' && del.actorOf({}) === 'unknown');
    for (const [what, id, slug] of [['another agent', ben.conv.id, 'other'], ['an Alfred chat', ben.alfred.id, 'acme'], ['a V1 conversation', ben.v1.id, 'acme'], ['no such id', 999999, 'acme'], ['not a number', '12; drop', 'acme'], ['too big a number', '99999999999', 'acme']]) {
      check(`refused: ${what}`, (await refusal(del.deleteConversation({ conversationId: id, agentSlug: slug, door: 'chat' }))) === 'no_conversation');
    }
    check('…and nothing happened', JSON.stringify(benBefore) === JSON.stringify(await traces('BENWORD')));
  }

  section('C3. All or nothing');
  for (const at of [/DELETE FROM messages/, /DELETE FROM users/, /INSERT INTO customer_deletions/, /^COMMIT/]) {
    const { ana } = await world();
    const before = await snapshot();
    const realWarn = console.warn; console.warn = () => {};
    // The task count runs in its own transaction first: let its COMMIT pass.
    let commits = 0;
    failOn = at.source === '^COMMIT' ? { test: s => /^COMMIT/.test(s) && ++commits === 2 } : at;
    const err = await refusal(del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'admin' }));
    failOn = null; console.warn = realWarn;
    check(`a failure at ${at} leaves every row as it was`, err === 'injected failure' && JSON.stringify(before) === JSON.stringify(await snapshot()), err);
  }
  {
    const { ana } = await world();
    const before = await snapshot();
    await E.query(`CREATE TABLE zz_new (id serial, conversation_id integer REFERENCES conversations(id))`);
    await E.query('INSERT INTO zz_new (conversation_id) VALUES ($1)', [ana.conv.id]);
    const err = await refusal(del.deleteConversation({ conversationId: ana.conv.id, agentSlug: 'acme', door: 'chat' }));
    const after = await snapshot(); delete after.zz_new;
    await E.query('DROP TABLE zz_new');
    const was = await snapshot();
    await E.query('CREATE RULE zz_keep AS ON DELETE TO error_events DO INSTEAD NOTHING');
    for (const [what, p] of [['conversation', () => del.deleteConversation({ conversationId: ana.conv.id, agentSlug: 'acme', door: 'chat' })],
      ['user', () => del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'admin' })],
      ['message', () => del.deleteMessages({ conversationId: ana.conv.id, agentSlug: 'acme', messageId: ana.turns[0].a.id, door: 'chat' })]]) {
      const e = await refusal(p());
      check(`rows that would not go refuse the whole delete (${what})`, /rows were left in error_events/.test(e || '') && JSON.stringify(was) === JSON.stringify(await snapshot()), e);
    }
    check('a forgotten table with a foreign key refuses the whole delete', err === '23503' && JSON.stringify(before) === JSON.stringify(after), err);
  }

  section('C4. A person on two agents');
  {
    const { agents, ana } = await world();
    const c = await put('conversations', { user_id: ana.user.id, agent_id: agents.other, kind: 'user', metadata: { kind: 'live', agentSlug: 'other' } });
    check('the management center refuses (409 user_shared)', (await refusal(del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'manage', onlyAgent: true }))) === 'user_shared');
    check('…and nothing was deleted', (await one('SELECT count(*)::int n FROM conversations WHERE user_id = $1', [ana.user.id])).n === 4);
    check('an agent that does not know them: no such user', (await refusal(del.deleteUser({ userId: (await seedCustomer(agents, 'CARWORD')).user.id, agentSlug: 'other', door: 'admin' }))) === 'no_user');
    await del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'admin' });
    check('Admin deletes the whole person, on both agents', Object.keys(await traces('ANAWORD')).length === 0 && !(await one('SELECT 1 FROM conversations WHERE id = $1', [c.id])));
  }

  section('C5. Deleting messages');
  {
    const w = async () => { const x = await world(); const turns = x.ana.turns; return { ...x, c: x.ana.conv, t: turns, id: { conversationId: x.ana.conv.id, agentSlug: 'acme', door: 'chat' } }; };
    const runsOf = async m => (await one('SELECT count(*)::int n FROM addon_runs WHERE message_id = $1', [m])).n;

    let x = await w();
    await del.deleteMessages({ ...x.id, messageId: x.t[0].u.id, alsoMessageIds: [x.t[0].a.id] });
    check('a turn in one call: both halves, its runs, steps, feedback, errors', await runsOf(x.t[0].a.id) === 0
      && (await one('SELECT count(*)::int n FROM messages WHERE conversation_id = $1', [x.c.id])).n === 2
      && (await one('SELECT count(*)::int n FROM thinking_steps WHERE conversation_id = $1', [x.c.id])).n === 1
      && (await one('SELECT count(*)::int n FROM error_events WHERE message_id = $1', [x.t[0].a.id])).n === 0);
    check('its trigger event still counts, with its words gone', (await one('SELECT count(*)::int n FROM trigger_events WHERE conversation_id = $1', [x.c.id])).n === 3
      && (await one('SELECT count(*)::int n FROM trigger_events WHERE conversation_id = $1 AND brief_used IS NOT NULL', [x.c.id])).n === 2);
    check('the automatic title made of it is cleared', !('name' in (await one('SELECT metadata m FROM conversations WHERE id = $1', [x.c.id])).m));
    check('the next turn keeps its runs', await runsOf(x.t[1].a.id) === 2);
    check('fields and panels stay', (await one(`SELECT data d FROM context_data WHERE conversation_id = $1 AND namespace = 'builder_memory'`, [x.c.id])).d.memory._general.name === 'ANAWORD');

    x = await w();
    await del.deleteMessages({ ...x.id, messageId: x.t[0].u.id });
    check("the customer's half alone: the reply stays, its runs (their words) go", await runsOf(x.t[0].a.id) === 0 && !!(await one('SELECT 1 FROM messages WHERE id = $1', [x.t[0].a.id])));

    x = await w();
    await del.deleteMessages({ ...x.id, messageId: x.t[0].a.id });
    check("the reply alone: its runs go, the customer's message and title stay", await runsOf(x.t[0].a.id) === 0 && !!(await one('SELECT 1 FROM messages WHERE id = $1', [x.t[0].u.id]))
      && (await one('SELECT metadata m FROM conversations WHERE id = $1', [x.c.id])).m.name === 'ANAWORD says hello');

    x = await w();
    const text = 'my "quoted"\n  id is 123';
    const odd = await seedTurn(x.c, 'zz', text);
    const before = await put('addon_runs', runRow(x.c.id, x.t[0].a.id, 'zz', { run_data: { prompt: `earlier mention: ${text}` } }));
    const later = await seedTurn(x.c, 'zz', 'next');
    const plain = await put('addon_runs', runRow(x.c.id, later.a.id, 'zz', { run_data: { prompt: `History:\nuser: my "quoted" id is 123\nassistant: ok`, rawOutput: 'kept' } }));
    const json = await put('addon_runs', runRow(x.c.id, later.a.id, 'zz', { run_data: { prompt: `[${JSON.stringify(text)}]` } }));
    const clean = await put('addon_runs', runRow(x.c.id, later.a.id, 'zz', { run_data: { prompt: 'nothing here' } }));
    const proactive = await put('messages', { conversation_id: x.c.id, role: 'assistant', content: 'nudge', metadata: { proactive: true } });
    await put('addon_runs', runRow(x.c.id, proactive.id, 'zz'));
    await del.deleteMessages({ ...x.id, messageId: odd.u.id, alsoMessageIds: [odd.a.id] });
    const promptOf = async r => (await one('SELECT run_data d FROM addon_runs WHERE id = $1', [r.id])).d;
    check('later prompts with the text are blanked (as written, and inside JSON)', (await promptOf(plain)).prompt === del.REMOVED_PROMPT && (await promptOf(json)).prompt === del.REMOVED_PROMPT);
    check('…the rest of that run stays', (await promptOf(plain)).rawOutput === 'kept');
    check('a later prompt without it stays', (await promptOf(clean)).prompt === 'nothing here');
    check('an earlier run stays', /earlier/.test((await promptOf(before)).prompt));
    await del.deleteMessages({ ...x.id, messageId: later.u.id });
    check('a proactive message after the turn keeps its runs', await runsOf(proactive.id) === 1);

    x = await w();
    const ghost = await put('messages', { conversation_id: x.c.id, role: 'user', content: 'no answer' });
    await put('addon_runs', runRow(x.c.id, ghost.id + 5000, 'zz')); // runs of a reply row that was dropped
    await put('addon_runs', runRow(x.c.id, null, 'zz', { started_at: new Date(Date.now() + 3600e3).toISOString() })); // silent proactive, later
    await del.deleteMessages({ ...x.id, messageId: x.t[1].u.id, fromHereDown: true });
    const left = (await E.query('SELECT message_id m, started_at s FROM addon_runs WHERE conversation_id = $1', [x.c.id])).rows;
    check('from here down: later messages, runs of dropped replies and later silent runs go; earlier ones stay', left.length === 3 && left.every(r => r.m === x.t[0].a.id || r.m === null), left);
    check('…by id', JSON.stringify((await E.query('SELECT id FROM messages WHERE conversation_id = $1 ORDER BY id', [x.c.id])).rows.map(r => r.id)) === JSON.stringify([x.t[0].u.id, x.t[0].a.id]));

    check('refused: a message of another conversation', (await refusal(del.deleteMessages({ ...x.id, messageId: x.ben.turns[0].u.id }))) === 'no_message');
    check('…another conversation\'s id among the extra ids is ignored', (await del.deleteMessages({ ...x.id, messageId: x.t[0].u.id, alsoMessageIds: [x.ben.turns[0].u.id] })).messages === 1 && !!(await one('SELECT 1 FROM messages WHERE id = $1', [x.ben.turns[0].u.id])));
    check('refused: wrong agent', (await refusal(del.deleteMessages({ ...x.id, agentSlug: 'other', messageId: x.t[0].a.id }))) === 'no_conversation');
  }

  section('D. A database with none of 077 and no Lybi-only tables (Aspect\'s)');
  const without = ['trigger_events', 'error_events', 'protection_events', 'user_symptoms', 'alfred_apply_jobs', 'chat_attachments', 'builder_agents'];
  for (const [label, opts] of [['077 not applied', { lybi: false }], ['077 not applied, Lybi tables missing', { lybi: false, without }], ['…and no add-on runs table', { lybi: false, without: [...without, 'addon_runs', 'tasks', 'test_runs'] }]]) {
    let { ana } = await world(opts);
    let r = await del.deleteMessages({ conversationId: ana.conv.id, agentSlug: 'acme', messageId: ana.turns[0].u.id, door: 'chat' });
    check(`${label}: a message`, r.deleted && r.evidence === null);
    r = await del.deleteConversation({ conversationId: ana.conv.id, agentSlug: 'acme', door: 'chat' });
    check(`${label}: a conversation`, r.deleted && r.evidence === null);
    r = await del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'admin' });
    check(`${label}: a user, nothing left`, r.deleted && Object.keys(await traces('ANAWORD')).length === 0, await traces('ANAWORD'));
  }
  {
    await fresh({ lybi: false });
    await apply077((t, v) => E.query(t, v), { concurrently: false, log: () => {} });
    const fk = await one(`SELECT convalidated v FROM pg_constraint WHERE conname = 'addon_runs_conversation_fk'`);
    await apply077((t, v) => E.query(t, v), { concurrently: false, log: () => {} });
    check('077 runs twice; the foreign key is NOT VALID', fk && fk.v === false);
  }
  {
    const { scan } = require('./clean-deletion-orphans');
    const { ben } = await world({ lybi: false });
    await put('addon_runs', runRow(987654, null, 'ORPHAN'));
    await put('error_events', { agent_slug: 'a', conversation_id: 987654, area: 'turn', kind: 'code', message: 'ORPHAN', fingerprint: 'f' });
    const before = await snapshot();
    const n = await scan((t, v) => E.query(t, v), { log: () => {} });
    check('orphan script, dry run: counts them and changes nothing', n['addon_runs: conversation gone'] === 1 && n['error_events: conversation gone'] === 1 && JSON.stringify(before) === JSON.stringify(await snapshot()), n);
    const bens = await traces('BENWORD');
    await scan((t, v) => E.query(t, v), { apply: true, log: () => {} });
    check('…--apply: only the orphans go', Object.keys(await traces('ORPHAN')).length === 0 && JSON.stringify(bens) === JSON.stringify(await traces('BENWORD')) && !!ben);
  }
}

async function routeTests() {
  section('E. The real routes');
  const express = require('express');
  stub('builder/services/manageAccess.js', { agentsFor: async () => [{ slug: 'acme', name: 'Acme' }, { slug: 'other', name: 'Other' }], canOpen: async () => ({ exists: true, allowed: true }), grantsFor: async () => ({ all: true }) });
  stub('builder/services/manageSession.js', { verify: async () => ({ email: 'noa@lybi.ai' }), fromRequest: () => 'x' });
  stub('services/admin.service.js', {}); // the management center's delete must not need it
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (req.get('x-builder')) req.builderUser = { email: null, name: 'Codex key' }; next(); });
  app.use('/api/agents', require('../builder/routes/runtimeRoute'));
  app.use('/api/manage', require('../builder/routes/manageRoute'));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, body, headers = {}) => {
    const r = await fetch(base + p, { method: 'DELETE', headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json()) };
  };
  const quiet = console.error; console.error = () => {};
  for (const opts of [{}, { lybi: false, without: ['protection_events', 'error_events'] }]) {
    const label = opts.lybi === false ? ' (no 077)' : '';
    const { ana, ben } = await world(opts);
    let r = await call(`/api/agents/other/conversations/${ana.conv.id}`);
    check(`conversation of another agent → 404${label}`, r.status === 404 && r.code === 'no_conversation', r);
    r = await call(`/api/agents/acme/conversations/${ana.alfred.id}`);
    check(`an Alfred chat through this door → 404${label}`, r.status === 404);
    r = await call(`/api/agents/acme/conversations/${ana.conv.id}/messages/${ana.turns[1].u.id}`, { alsoMessageIds: [ana.turns[1].a.id] });
    check(`a message → ok${label}`, r.status === 200 && r.ok === true, r);
    r = await call(`/api/agents/acme/conversations/${ana.conv.id}`, null, { 'x-builder': '1' });
    check(`a conversation → ok${label}`, r.status === 200 && r.ok === true, r);
    if (!label) check('evidence names the signed-in person', (await one('SELECT actor FROM customer_deletions ORDER BY id DESC LIMIT 1')).actor === 'Codex key');
    r = await call(`/api/agents/acme/conversations/${ana.conv.id}`);
    check(`again → 404${label}`, r.status === 404);
    r = await call(`/api/agents/other/admin/users/${ben.user.id}`);
    check(`Admin, not a user of this agent → 404${label}`, r.status === 404 && r.code === 'no_user');
    failOn = /DELETE FROM users/;
    r = await call(`/api/agents/acme/admin/users/${ben.user.id}`);
    check(`a database failure → 500 without database words${label}`, r.status === 500 && r.error === 'Could not delete — nothing was deleted', r);
    r = await call(`/api/agents/acme/admin/users/${ben.user.id}`);
    check(`Admin user → the answer the page expects${label}`, r.status === 200 && r.userId === ben.user.id && r.deletedConversations === 3, r);
    check(`…and nothing is left${label}`, Object.keys(await traces('BENWORD')).length === 0, await traces('BENWORD'));
  }
  {
    const { agents, ana, ben } = await world();
    await put('conversations', { user_id: ben.user.id, agent_id: agents.other, kind: 'user', metadata: { kind: 'live' } });
    let r = await call(`/api/manage/agents/acme/users/${ben.user.id}`);
    check('management center, shared user → 409 user_shared', r.status === 409 && r.code === 'user_shared', r);
    r = await call(`/api/manage/agents/acme/users/${ana.user.id}`);
    check('management center → ok, as before', r.status === 200 && r.deleted === true && r.conversations === 3, r);
    check('…evidence names who signed in', (await one('SELECT actor, door FROM customer_deletions')).actor === 'noa@lybi.ai');
  }
  console.error = quiet;
  server.close();
}

// ─── F. A real turn, deleted under its feet ────────────────────────

const MODEL = { providerId: 'openai', modelId: 'gpt-5.6-terra' };
const addon = (instanceId, pluginId, lane, config, extra = {}) => ({
  instanceId, pluginId, lane, enabled: true, promptTemplate: '{{prompt}}', context: { history: { mode: 'none' }, ...(lane === 'offline' ? { trigger: { kind: 'every_n_messages', n: 1 } } : {}) }, config: { prompt: `P ${instanceId}`, model: MODEL, ...config }, ...extra,
});
const aiPanel = id => ({ id, title: id, render: 'text', source: { kind: 'prompt', prompt: `P ${id}`, model: MODEL, trigger: { kind: 'every_n_messages', n: 1 } } });
const textPanel = id => ({ id, title: id, render: 'text', source: { kind: 'text', text: 'panel about ANAWORD' } });
const runnableOf = () => ({
  agent: { id: 'ag', body: { name: 'Acme', cortex: [], liveBrain: { enabled: true, panels: [textPanel('lb_text'), aiPanel('lb_ai')] }, profiler: { enabled: true, panels: [textPanel('pf_text'), aiPanel('pf_ai')] } } },
  crew: { id: 'cr', body: { name: 'Main', fields: [{ id: 'f1', name: 'name', description: 'x' }], addons: [
    addon('talk', 'talker', 'main', {}, { outputType: 'text-to-user' }),
    addon('summ', 'summarizer', 'offline', { name: 'S' }, { outputType: 'json-to-memory' }),
    addon('late', 'talker', 'offline', {}, { outputType: 'text-to-user', enabled: false }),
  ] } },
});

async function turn({ user, conv }) {
  const u = await put('messages', { conversation_id: conv.id, role: 'user', content: 'ANAWORD asks' });
  const a = await put('messages', { conversation_id: conv.id, role: 'assistant', content: '' });
  const { runOnce } = require('../builder/runtime/BuilderRunner');
  const events = [];
  // No stopKey registered: exactly what a delete on ANOTHER server copy sees.
  await runOnce({
    agentSlug: 'acme', ownerUserId: user.external_id, userId: user.id, conversationId: conv.id,
    userMessageId: u.id, assistantMessageId: a.id, userMessage: 'ANAWORD asks', version: 'active', emit: (t, p) => events.push({ t, p }),
    convRow: conv, runnable: runnableOf(),
  });
  await new Promise(r => setTimeout(r, 30)); // errors and reply timing are written after
  return { u, a, events };
}

async function turnTests() {
  section('F. A running turn, deleted at every point of it');
  const del = require('../builder/services/customerDeletion');
  const log = console.log; const err = console.error; const warn = console.warn;
  const quiet = on => { console.log = on ? () => {} : log; console.error = on ? () => {} : err; console.warn = on ? () => {} : warn; };

  // First: the turn really writes everywhere (or the next checks prove nothing).
  let { ana } = await world();
  const seen = [];
  onModel = async where => { seen.push(where); };
  quiet(true); let t = await turn(ana); quiet(false);
  const plugins = (await E.query('SELECT plugin_id p, instance_id i FROM addon_runs WHERE message_id = $1', [t.a.id])).rows.map(r => `${r.p}/${r.i}`).sort();
  const brain = (await one(`SELECT data d FROM context_data WHERE conversation_id = $1 AND namespace = 'builder_memory'`, [ana.conv.id])).d;
  check('an undisturbed turn writes talker, offline, Live Brain (text + AI) and Profiler (text + AI) runs', plugins.length === 6, plugins);
  check('…and memory: summary, both panel slots', !!brain.summary.S && !!brain.panels.lb_text && !!brain.panels.lb_ai && !!brain.profilerPanels.pf_text && !!brain.profilerPanels.pf_ai, Object.keys(brain));
  check('…and the reply', (await one('SELECT content c FROM messages WHERE id = $1', [t.a.id])).c === 'Hello ANAWORD');
  check('usage names the internal user number, never the external id', modelUsers.length >= 4 && modelUsers.every(x => x === ana.user.id) && usageRows.length > 0 && usageRows.every(r => r.userId === ana.user.id), modelUsers);
  const points = [...new Set(seen)];
  check('the points a turn can be deleted at: the reply, the offline lane, a Live Brain panel, a Profiler panel', points.length === 4, points);

  for (const opts of [{}, { lybi: false, cascade: true }]) {
    const label = opts.lybi === false ? ', none of 077' : '';
    for (const point of points) {
      for (const kind of ['user', 'conversation']) {
        ({ ana } = await world(opts));
        const conv = ana.conv;
        let done = 0;
        onModel = async where => {
          if (where !== point || done++) return;
          if (kind === 'user') await del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'admin' });
          else await del.deleteConversation({ conversationId: conv.id, agentSlug: 'acme', door: 'chat' });
        };
        quiet(true); await turn(ana); quiet(false);
        const left = await traces('ANAWORD');
        const about = {};
        for (const tb of ['addon_runs', 'context_data', 'messages', 'trigger_events', 'error_events', 'protection_events']) {
          const { n } = await one(`SELECT count(*)::int n FROM ${tb} WHERE conversation_id = $1`, [conv.id]);
          if (n) about[tb] = n;
        }
        const ok = done > 0 && Object.keys(about).length === 0 && (kind === 'user' ? Object.keys(left).length === 0 : !left.addon_runs && !left.error_events && !left.trigger_events);
        check(`${kind} deleted during "${point}"${label}: nothing is written back`, ok, { done, about, left });
      }
    }
    // Deleting the turn's own messages while it runs.
    for (const point of points) {
      ({ ana } = await world(opts));
      let done = 0;
      let ids = null;
      onModel = async where => {
        if (where !== point || done++) return;
        const last = await one(`SELECT max(id) FILTER (WHERE role = 'user') u, max(id) a FROM messages WHERE conversation_id = $1`, [ana.conv.id]);
        ids = last;
        await del.deleteMessages({ conversationId: ana.conv.id, agentSlug: 'acme', messageId: last.u, fromHereDown: true, door: 'chat' });
      };
      quiet(true); await turn(ana); quiet(false);
      const { n } = await one('SELECT count(*)::int n FROM addon_runs WHERE message_id = $1', [ids.a]);
      const back = await one('SELECT count(*)::int n FROM messages WHERE id >= $1 AND conversation_id = $2', [ids.u, ana.conv.id]);
      check(`its messages deleted during "${point}"${label}: no run and no message comes back`, done > 0 && n === 0 && back.n === 0, { done, n, back });
    }
  }
  onModel = async () => {};

  section('F2. Late writers one by one, after the delete');
  ({ ana } = await world());
  const ids = { user: ana.user.id, conv: ana.conv.id, msg: ana.turns[0].a.id };
  await del.deleteUser({ userId: ids.user, agentSlug: 'acme', door: 'admin' });
  quiet(true);
  const store = require('../builder/runtime/addonRunsStore');
  const inst = { instanceId: 'i', pluginId: 'talker' };
  const run = messageId => store.insertRun({ conversationId: ids.conv, messageId, instance: inst, status: 'success', startedAt: new Date(), endedAt: new Date(), durationMs: 1, runData: { prompt: 'ANAWORD' } });
  await run(ids.msg); await run(null);
  await store.attachRunsToMessage({ conversationId: ids.conv, messageId: ids.msg, since: new Date(0) });
  const memory = require('../builder/runtime/builderMemory');
  await memory.saveMemory(ids.user, ids.conv, { memory: { _general: { name: 'ANAWORD' } } });
  await require('../builder/runtime/offlineTriggerState').save(ids.user, ids.conv, { counters: { ANAWORD: 1 } });
  const triggers = require('../builder/runtime/triggerEventsStore');
  const open = await refusal(triggers.open({ agentId: 'a', triggerId: 't', triggerType: 's', conversationId: ids.conv, matchReason: 'ANAWORD' }));
  await triggers.close('tev_gone', { outcome: 'spoke', briefUsed: 'ANAWORD', messageId: ids.msg });
  await require('../builder/services/errorCenter').recordNow(new Error('ANAWORD failed'), { area: 'turn', agentSlug: 'acme', conversationId: ids.conv, messageId: ids.msg, detail: { text: 'ANAWORD' } });
  const ev = await require('../builder/services/protectionEvents').record({ agentSlug: 'acme', conversationId: ids.conv, side: 'server', surface: 'live', detectors: ['il-id'] });
  const msgIns = await refusal(put('messages', { conversation_id: ids.conv, role: 'assistant', content: 'ANAWORD' }));
  quiet(false);
  check('runs, memory, counters, triggers, errors, messages: no trace', Object.keys(await traces('ANAWORD')).length === 0, await traces('ANAWORD'));
  check('a trigger event and a message are refused by their foreign keys', open === '23503' && msgIns === '23503', [open, msgIns]);
  const er = await one('SELECT * FROM error_events WHERE conversation_id IS NULL ORDER BY id DESC LIMIT 1');
  check('the error is still counted, without link or words', er && er.message === '(text removed: the conversation was deleted)' && er.message_id === null && JSON.stringify(er.detail) === '{}', er);
  check('a protection block is still counted, unlinked', (await one('SELECT conversation_id c FROM protection_events WHERE id = $1', [ev])).c === null);
  const { ben } = await world();
  quiet(true);
  await store.insertRun({ conversationId: ben.conv.id, messageId: ben.turns[0].a.id, instance: inst, status: 'success', startedAt: new Date('2026-11-30T08:09:10.123Z'), endedAt: null, durationMs: undefined, runData: { x: 'א"\n' } });
  await memory.saveMemory(ben.user.id, ben.turns ? ben.v1.id : 0, { memory: { _general: { a: 1 } } });
  quiet(false);
  const kept = await one(`SELECT *, started_at::text AS at FROM addon_runs WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`, [ben.conv.id]);
  check('a living conversation: the run is written exactly as given', kept.at === '2026-11-30 08:09:10.123' && kept.ended_at === null && kept.duration_ms === null && kept.run_data.x === 'א"\n' && kept.message_id === ben.turns[0].a.id, kept);
  check('…and its memory', (await one('SELECT data d FROM context_data WHERE conversation_id = $1', [ben.v1.id])).d.memory._general.a === 1);
}

async function raceTests() {
  section('G. Two connections at once');
  if (!E.real) return skip('a writer waits for a delete in progress', 'needs a real Postgres (TEST_PG_URL); PGlite has one connection');
  const del = require('../builder/services/customerDeletion');
  const store = require('../builder/runtime/addonRunsStore');
  const memory = require('../builder/runtime/builderMemory');
  for (const lybi of [true, false]) {
    const { ana } = await world({ lybi });
    // Hold a delete open just before its COMMIT.
    let letGo; const gate = new Promise(r => { letGo = r; });
    const realClient = dbStub.getClient; let n = 0;
    dbStub.getClient = async () => { const c = wrapClient(await E.connect()); return { release: () => c.release(), query: async (t, v) => { if (t === 'COMMIT' && ++n === 2) await gate; return c.query(t, v); } }; };
    const deleting = del.deleteUser({ userId: ana.user.id, agentSlug: 'acme', door: 'admin' });
    await new Promise(r => setTimeout(r, 400));
    let wrote = 0;
    const writers = [
      store.insertRun({ conversationId: ana.conv.id, messageId: ana.turns[0].a.id, instance: { instanceId: 'i', pluginId: 'p' }, status: 'success', startedAt: new Date(), runData: { prompt: 'ANAWORD' } }),
      store.insertRun({ conversationId: ana.conv.id, messageId: null, instance: { instanceId: 'i', pluginId: 'p' }, status: 'success', startedAt: new Date(), runData: { prompt: 'ANAWORD' } }),
      memory.saveMemory(ana.user.id, ana.conv.id, { memory: { _general: { n: 'ANAWORD' } } }),
      require('../builder/services/errorCenter').recordNow(new Error('ANAWORD'), { area: 'turn', conversationId: ana.conv.id }, 20000),
    ].map(p => p.then(() => { wrote++; }, () => { wrote++; }));
    await new Promise(r => setTimeout(r, 300));
    check(`writers wait for the delete${lybi ? '' : ' (no 077)'}`, wrote === 0, wrote);
    letGo(); dbStub.getClient = realClient;
    await deleting; await Promise.all(writers);
    check(`…and then write nothing${lybi ? '' : ' (no 077)'}`, Object.keys(await traces('ANAWORD')).length === 0, await traces('ANAWORD'));
  }
}

(async () => {
  guardTests();
  if (!process.argv.includes('--guard')) {
    const probe = await engine();
    if (!probe) check('a throwaway Postgres is available (PGLITE_PATH or TEST_PG_URL)', false);
    else {
      await probe.close();
      const log = console.log; const wrap = fn => fn;
      await wrap(coreTests)(); await wrap(routeTests)(); await wrap(turnTests)(); await wrap(raceTests)();
      console.log = log;
      await E.close();
    }
  }
  console.log(`\n${passes} passed, ${fails} failed, ${skips} skipped`);
  process.exit(fails ? 1 : 0);
})().catch(err => { console.error('BATTERY CRASHED:', err); process.exit(1); });
