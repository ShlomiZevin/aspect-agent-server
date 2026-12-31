#!/usr/bin/env node
/**
 * Battery for the agent's id on a conversation (builder/services/conversationAgent.js)
 * and its backfill (scripts/backfill-conversation-agents.js), #1118. No .env, no
 * network, no model, no real database: PGlite, or a LOCAL Postgres you name in
 * TEST_PG_URL (as test-retention.js).
 *
 *   node scripts/test-conversation-agent.js
 *
 *   A. every door writes it: the real runtime route on a local port, called by
 *      the doors' own code (WhatsApp, its #reset, voice, MCP simulations) and
 *      as the browser does (customer chat, Builder)
 *   B. no agent, two agents or a failing read: the conversation is created as
 *      before, without it
 *   C. nothing that writes the metadata later drops it, and no other code
 *      creates a Builder conversation
 *   D. the backfill: writes only what a conversation proves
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

let passes = 0;
let fails = 0;
function check(name, ok, extra) {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
const section = t => console.log(`\n── ${t} ──`);

// ─── The throwaway database (as test-retention.js) ─────────────────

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
let failOn = null; // a regex: matching statements throw
const guard = (t, v) => { const s = typeof t === 'string' ? t : t.text; if (failOn && failOn.test(s)) throw new Error('injected failure'); return E.query(t, v); };
const dbStub = {
  get pool() { return E; },
  query: guard,
  // PGlite has one connection, and WhatsApp's turn order holds a client while it works: they share it.
  getClient: async () => ({ query: guard, release: () => {} }),
  getDrizzle: () => drizzle({ query: (t, v) => E.query(t, v), connect: () => E.connect() }),
  initialize: async () => {},
};
{
  const file = require.resolve(path.join(SERVER, 'services/db.pg.js'));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: dbStub };
}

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


async function fresh() {
  if (E) await E.close();
  E = await engine();
  const all = new Map([...schemaTables(), ...Object.values(require('../db/schema/builder')).filter(isTable)].map(t => [getTableConfig(t).name, t]));
  for (const n of ['agents', 'users', 'conversations', 'messages', 'context_data', 'provider_config', 'llm_usage', 'addon_runs', 'trigger_events', 'error_events',
    'builder_projects', 'builder_workspaces', 'builder_agents', 'builder_agent_versions', 'builder_crews', 'builder_crew_versions']) await E.query(ddlOf(all.get(n)).sql);
  await E.query('CREATE TABLE whatsapp_events (id text, conversation_id int, agent_id varchar(64))');
  await E.query('CREATE TABLE builder_write_log (id serial, method text, path text, status int)');
}
const one = async (sql, v) => (await E.query(sql, v)).rows[0];
const metaOf = async id => (await one('SELECT metadata FROM conversations WHERE id = $1', [id])).metadata;
async function put(table, row) {
  const keys = Object.keys(row);
  const vals = keys.map(k => (row[k] && typeof row[k] === 'object' ? JSON.stringify(row[k]) : row[k]));
  return (await E.query(`INSERT INTO ${table} (${keys.map(k => `"${k}"`).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, vals)).rows[0];
}
const T0 = '2026-06-01 00:00:00';
/** An agent with one crew (id crew_<id>) and its add-ons. */
async function agent(id, slug, { addons = [`i_${id}`], created = T0, body = {}, project = id } = {}) {
  await put('builder_projects', { id: project, owner_user_id: 'o', name: slug }).catch(() => {});
  await put('builder_agents', { id, project_id: project, slug, active_version_id: `v_${id}`, viewing_version_id: `v_${id}`, published_version_id: `v_${id}`, created_at: created });
  await put('builder_agent_versions', { id: `v_${id}`, agent_id: id, number: 1, body: { name: slug.toUpperCase(), slug, defaultCrewId: `crew_${id}`, ...body } });
  await put('builder_crews', { id: `crew_${id}`, agent_id: id, active_version_id: `cv_${id}`, viewing_version_id: `cv_${id}`, published_version_id: `cv_${id}` });
  await put('builder_crew_versions', { id: `cv_${id}`, crew_id: `crew_${id}`, number: 1, body: { name: 'Intro', addons: addons.map(instanceId => ({ instanceId, pluginId: 'talker' })) } });
}

// ─── A, B, C ───────────────────────────────────────────────────────

async function doorTests() {
  const { AGENT_KEY } = require('../builder/services/conversationAgent');
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/agents', require('../builder/routes/runtimeRoute'));
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  process.env.PORT = String(srv.address().port);
  const call = async (method, p, body) => {
    const x = await fetch(`http://127.0.0.1:${process.env.PORT}/api/agents${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: x.status, ...(await x.json().catch(() => ({}))) };
  };
  const create = (slug, body) => call('POST', `/${slug}/conversations`, { ownerUserId: 'u1', ...body });
  try {
    section('A. Every door writes the agent\'s id');
    await fresh();
    await agent('ag_a', 'acme');
    await agent('ag_b', 'other');
    const has = async (name, id, want = 'ag_a') => { const m = id ? await metaOf(id) : null; check(name, !!m && m[AGENT_KEY] === want, m); return m; };
    const live = (await create('acme', { source: 'live' })).conversationId;
    const m = await has('the customer chat and the embed (useLiveChat → createConversation, source live)', live);
    check('…one key more than before, the rest as it was', JSON.stringify(Object.keys(m).sort()) === JSON.stringify(['agentSlug', 'audience', AGENT_KEY, 'kind'].sort()) && m.kind === 'live' && m.agentSlug === 'acme' && m.audience === 'test', m);
    await has('the Builder chat', (await create('acme', { source: 'builder' })).conversationId);
    await has('…also with starting values', (await create('acme', { seedMemory: [{ field: 'age', value: 19 }] })).conversationId);
    await has('another agent: its own id', (await create('other', { source: 'live' })).conversationId, 'ag_b');
    const wa = require('../whatsappWebhook/agentTurn');
    const user = await wa._internals.userFor('972500000001', 'x');
    const w1 = await wa._internals.conversationFor({ user, phone: '972500000001', phoneNumberId: '1', slug: 'acme' });
    await has('WhatsApp (after its own metadata is added)', w1.id);
    const w2 = await wa.reset({ agentId: 'ag_a', phone: '972500000001', phoneNumberId: '1' });
    check('WhatsApp #reset starts another conversation', w2.conversationId !== w1.id);
    await has('…with the id too', w2.conversationId);
    const voice = await require('../voiceChannel/conversation').open({ page: 'p', slug: 'acme', visitorId: 'visitor_0001' });
    await has('a voice page', voice.conversationId);
    const sim = await require('../builder/services/mcpConversations').startConversation({ slug: 'acme', by: 'Noa', label: 'sim', startCrew: 'Intro' });
    await has('an MCP simulation, simulation jobs and load tests (startConversation)', sim.conversationId);

    section('C. Nothing that writes the metadata later drops it');
    await call('PATCH', `/acme/conversations/${live}`, { ownerUserId: 'u1', name: 'renamed' });
    check('renaming the conversation', (await metaOf(live)).name === 'renamed' && (await metaOf(live))[AGENT_KEY] === 'ag_a');
    const aud = await call('PATCH', `/acme/conversations/${live}/audience`, { ownerUserId: 'u1', audience: 'real' });
    check('marking it real', (await metaOf(live)).audience === 'real' && (await metaOf(live))[AGENT_KEY] === 'ag_a', aud);
    await E.query("UPDATE builder_agents SET slug = 'acme-new' WHERE id = 'ag_a'");
    await agent('ag_c', 'acme');
    check('the agent is renamed and another takes its address: the old conversation keeps its agent', (await metaOf(live))[AGENT_KEY] === 'ag_a');
    await has('…a new one at that address is the new agent\'s', (await create('acme', { source: 'live' })).conversationId, 'ag_c');

    section('B. An id that can not be told: the conversation is created as before');
    const quiet = console.warn; console.warn = () => {};
    const bare = async (name, r) => { const x = r.conversationId ? await metaOf(r.conversationId) : null; check(name, r.status === 200 && !!x && !(AGENT_KEY in x) && x.agentSlug && x.audience === 'test', [r, x]); };
    await bare('an address without a Builder agent', await create('nobody', { source: 'live' }));
    await agent('ag_d', 'twice'); await agent('ag_e', 'twice', { project: 'p2' });
    await bare('an address two agents have', await create('twice', { source: 'live' }));
    failOn = /SELECT id FROM builder_agents WHERE slug/;
    await bare('reading the agent fails', await create('acme', { source: 'live' }));
    failOn = null; console.warn = quiet;
  } finally { srv.close(); }

  section('C. In the code: who creates a conversation, who writes its metadata');
  const files = [];
  const walkDir = d => { for (const f of fs.readdirSync(path.join(SERVER, d), { withFileTypes: true })) {
    if (['node_modules', 'scripts', 'docs', 'verification', '.git', 'migrations'].includes(f.name)) continue;
    const rel = d ? `${d}/${f.name}` : f.name;
    if (f.isDirectory()) walkDir(rel); else if (f.name.endsWith('.js')) files.push([rel, fs.readFileSync(path.join(SERVER, rel), 'utf8')]);
  } };
  walkDir('');
  const makers = files.filter(([, s]) => /insert\((conversations|conversationsTable|schema\.conversations)\)|INSERT INTO conversations\b/i.test(s)).map(([f]) => f).sort();
  check('only the runtime route creates Builder conversations (the others: Alfred chats, V1 chats and V1 tests)',
    JSON.stringify(makers) === JSON.stringify(['alfred/services/alfredChats.js', 'builder/routes/runtimeRoute.js', 'services/conversation.service.js', 'services/test-runner.service.js']), makers);
  const whole = [];
  for (const [f, s] of files) {
    if (f === 'alfred/services/alfredChats.js') continue; // its own kind of rows
    for (const x of s.matchAll(/update\((?:conversations|conversationsTable|schema\.conversations)\)\s*\.set\(\{([\s\S]*?)\}\)\s*\.where/g)) if (/\bmetadata\s*:/.test(x[1]) && !/metadata\s*:\s*mergeMetadata\(/.test(x[1])) whole.push(f);
    for (const x of s.matchAll(/UPDATE conversations SET([^`"]*)/g)) if (/metadata\s*=/.test(x[1]) && !/metadata\s*=\s*(COALESCE\()?metadata\b/.test(x[1])) whole.push(f);
  }
  check('every write to an existing conversation\'s metadata merges its own keys', whole.length === 0, whole);
}

// ─── D. The backfill ───────────────────────────────────────────────

async function backfillTests() {
  section('D. The backfill writes only what a conversation proves');
  const B = require('./backfill-conversation-agents');
  await fresh();
  await agent('ag_a', 'acme', { addons: ['i_a', 'i_shared'] });
  await agent('ag_b', 'other', { addons: ['i_b', 'i_shared'] });              // a duplicate of acme keeps an add-on's id
  await agent('ag_r', 'moved', { body: { slug: 'before' } });                 // had another address once
  await agent('ag_p', 'patched');                                             // the log has a call that can rename
  await put('builder_write_log', { method: 'PATCH', path: '/api/builder/agents/ag_p', status: 200 });
  await agent('ag_t1', 'twice'); await agent('ag_t2', 'twice', { project: 'p2' });
  const legacy = {};
  for (const s of ['acme', 'other', 'moved', 'patched', 'twice', 'deleted']) legacy[s] = (await put('agents', { name: s, url_slug: s, domain: 'builder-v2', is_active: false })).id;
  const u = (await put('users', { external_id: 'u', role: 'user', source: 'web', subscription: 'demo' })).id;
  const conv = async (slug, { meta = {}, kind = 'user', surface = 'live', created = '2026-07-01 00:00:00', runs = [], crew, msgCrew, trigger, wa } = {}) => {
    const c = await put('conversations', { user_id: u, agent_id: legacy[slug], kind, channel: 'web', status: 'active', created_at: created,
      metadata: { ...(surface ? { kind: surface } : {}), agentSlug: slug, name: 'SECRETWORD', ...(crew ? { currentCrewId: crew } : {}), ...meta } });
    await put('messages', { conversation_id: c.id, role: 'assistant', content: 'SECRETWORD', created_at: created, metadata: msgCrew ? { crewId: msgCrew } : {} });
    for (const i of runs) await put('addon_runs', { id: `r${c.id}${i}`, conversation_id: c.id, instance_id: i, plugin_id: 'talker', status: 'success', started_at: created, run_data: {} });
    if (trigger) await put('trigger_events', { id: `t${c.id}`, agent_id: trigger, trigger_id: 't', trigger_type: 'silence', conversation_id: c.id });
    if (wa) await put('whatsapp_events', { id: `w${c.id}`, conversation_id: c.id, agent_id: wa });
    return c.id;
  };
  const want = {}; // conversation → 'id' | 'addon' | the reason it stays without
  const add = async (why, slug, o) => { want[await conv(slug, o)] = why; };
  await add('id', 'acme', { crew: 'crew_ag_a' });
  await add('id', 'acme', { msgCrew: 'crew_ag_a' });
  await add('id', 'acme', { trigger: 'ag_a', runs: ['i_a'] });
  await add('id', 'acme', { wa: 'ag_a', meta: { audience: 'real' } });
  await add('addon', 'acme', { runs: ['i_a', 'i_shared'] });
  await add('addon', 'acme', { runs: ['i_a', 'live-brain'], surface: 'builder-preview' });
  await add('no_proof', 'acme', {});
  await add('no_proof', 'acme', { runs: ['i_shared'] });
  await add('other_addons', 'acme', { runs: ['i_b'] });
  await add('other_addons', 'acme', { runs: ['i_a', 'i_b'] });
  await add('other_addons', 'acme', { runs: ['i_of_a_deleted_agent'] });
  await add('named_other', 'acme', { trigger: 'ag_b', runs: ['i_a'] });
  await add('named_other', 'acme', { crew: 'crew_ag_b' });
  await add('named_gone', 'acme', { crew: 'crew_gone', runs: ['i_a'] });
  await add('named_gone', 'acme', { trigger: 'ag_gone' });
  await add('older', 'acme', { crew: 'crew_ag_a', created: '2026-05-01 00:00:00' });
  await add('other_slug', 'acme', { crew: 'crew_ag_a', meta: { agentSlug: 'before' } });
  await add('renamed', 'moved', { runs: ['i_ag_r'] });
  await add('id', 'moved', { runs: ['i_ag_r'], crew: 'crew_ag_r' });
  await add('renamed', 'patched', { runs: ['i_ag_p'] });
  await add('two_agents', 'twice', { crew: 'crew_ag_t1' });
  await add('no_agent', 'deleted', { runs: ['i_a'], crew: 'crew_ag_a' });
  // Never looked at: a V1 chat, an Alfred chat, one that already has an id.
  const out = [await conv('acme', { surface: null, crew: 'crew_ag_a' }), await conv('acme', { kind: 'alfred', crew: 'crew_ag_a' }), await conv('acme', { crew: 'crew_ag_a', meta: { builderAgentId: 'ag_x' } })];

  const q = (t, v) => E.query(t, v);
  const all = async () => (await q('SELECT id, md5(x::text) AS h, metadata FROM conversations x ORDER BY id')).rows;
  const before = await all();
  const groups = await B.plan(q);
  const got = {};
  for (const g of groups) {
    for (const c of g.stamp) got[c.id] = c.by;
    for (const [r, l] of Object.entries(g.skip)) for (const c of l) got[c.id] = r;
  }
  for (const id of Object.keys(want)) if (got[id] !== want[id]) check(`conversation ${id}: expected ${want[id]}`, false, got[id]);
  check(`${Object.keys(want).length} cases, each decided as it should be; every reason is covered`, JSON.stringify(got) === JSON.stringify(want)
    && Object.keys(B.REASONS).every(r => Object.values(want).includes(r)), got);
  check('V1 chats, Alfred chats and conversations that have an id are not looked at', out.every(id => !(id in got)));
  const lines = []; B.report(groups, l => lines.push(l));
  const text = lines.join('\n');
  check('the dry run: per agent the count, real customers, dates, and a reason for every group left out', /ACME — \/acme \(ag_a\)\n  would get the id: 6 \(1 of real customers\), last active 2026-07-01 to 2026-07-01 — 4 by id, 2 by add-on/.test(text)
    && Object.values(B.REASONS).every(r => text.includes(r)) && /Total: 7 would get an id, 15 stay without\./.test(text) && /--approved "acme=6,moved=1"/.test(text), text);
  check('…no content in it, and nothing changed', !text.includes('SECRETWORD') && JSON.stringify(before) === JSON.stringify(await all()));

  const tx = async fn => { const c = await E.connect(); try { await c.query('BEGIN'); const r = await fn((t, v) => c.query(t, v)); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
  check('more than was approved: refused, nothing written', (await B.apply(tx, { acme: 5 }, () => {})).acme === 'refused' && JSON.stringify(before) === JSON.stringify(await all()));
  const done = await B.apply(tx, { acme: 6 }, () => {});
  const after = await all();
  const changed = after.filter((r, i) => r.h !== before[i].h).map(r => r.id);
  check('approved: exactly those of that agent, marked as a backfill, every other row untouched', done.acme === 6
    && JSON.stringify(changed) === JSON.stringify(groups.find(g => g.slug === 'acme').stamp.map(c => c.id))
    && after.filter(r => changed.includes(r.id)).every(r => r.metadata.builderAgentId === 'ag_a' && r.metadata.builderAgentIdBy === 'backfill' && r.metadata.name === 'SECRETWORD' && r.metadata.kind), [done, changed]);
  check('…again: nothing more to write', (await B.apply(tx, { acme: 6 }, () => {})).acme === 0);
  await q("UPDATE conversations SET metadata = metadata - 'builderAgentId' - 'builderAgentIdBy' WHERE metadata->>'builderAgentIdBy' = 'backfill'");
  check('the undo in the script\'s header puts every row back as it was', JSON.stringify(before) === JSON.stringify(await all()));
  check('--approved is read strictly', JSON.stringify(B.parseApproved('acme=6, other=8')) === '{"acme":6,"other":8}' && B.parseApproved('acme') === null && B.parseApproved('') === null && B.parseApproved('acme=x') === null);
  await q('DROP TABLE whatsapp_events'); await q('DROP TABLE builder_write_log');
  check('a database without the WhatsApp or write-log tables still answers', (await B.plan(q)).length > 0);
}

(async () => {
  const probe = await engine();
  if (!probe) check('a throwaway Postgres is available (PGLITE_PATH or TEST_PG_URL)', false);
  else { await probe.close(); await doorTests(); await backfillTests(); await E.close(); }
  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})().catch(err => { console.error('BATTERY CRASHED:', err); process.exit(1); });
