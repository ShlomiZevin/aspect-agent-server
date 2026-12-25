#!/usr/bin/env node
/**
 * Battery for the conversations reader (task #1066): Admin's conversations
 * tab, the management center's conversations page, and the Builder MCP's
 * conversation list. No .env, no network, no model, no real database: a
 * throwaway Postgres inside this process (PGlite), or a LOCAL Postgres / the
 * empty lybi_test database you name.
 *
 *   node scripts/test-conversation-reader.js
 *   TEST_PG_URL=postgres://user@127.0.0.1:5432/x node scripts/test-conversation-reader.js
 *
 * PGlite is found through PGLITE_PATH, the server's node_modules, or
 * C:/workspace/lybi/node_modules.
 *
 *   A. the list is ordered by LAST ACTIVITY (conversations.last_message_at),
 *      not updated_at — a WhatsApp conversation (one per phone, born long
 *      ago, active now) is at the top and inside "today"
 *   B. every conversation has its channel (whatsapp / web / voice / builder /
 *      simulation), counted and filterable; search, ids, paging, every agent
 *   C. the reader: messages with their reply time, turns, runs, profile;
 *      another agent's conversation is not served
 *   D. the management center: period + status, the problems page's tiles,
 *      the channel filter, the reader with its problems
 *   E. Admin's route over HTTP
 *   F. the Builder MCP list: newest activity first, channel named, ?channel
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
process.env.DB_HOST = '127.0.0.255';
delete process.env.DATABASE_URL;
delete process.env.K_SERVICE;

const path = require('path');
const SERVER = path.join(__dirname, '..');
const { getTableConfig } = require('drizzle-orm/pg-core');
const { drizzle } = require('drizzle-orm/node-postgres');

let passes = 0;
let fails = 0;
function check(name, ok, extra) {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
const same = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });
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
    const schema = `conv_test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const ssl = /sslmode=require/.test(url) ? { rejectUnauthorized: false } : undefined;
    const admin = new Pool({ connectionString: url.replace(/[?&]sslmode=require/, ''), ssl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: url.replace(/[?&]sslmode=require/, ''), ssl, max: 4, options: `-c search_path=${schema} -c timezone=UTC` });
    return { query: (t, v) => pool.query(t, v), connect: () => pool.connect(),
      close: async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); } };
  }
  const PGlite = loadPglite();
  if (!PGlite) return null;
  const lite = new PGlite();
  await lite.exec("SET TIME ZONE 'UTC'");
  const send = async (t, v) => {
    const cfg = typeof t === 'string' ? { text: t } : t;
    const params = (v || cfg.values || []).map(x => (x instanceof Date ? x.toISOString() : x));
    const r = params.length || /^\s*(select|insert|update|delete|with)/i.test(cfg.text)
      ? await lite.query(cfg.text, params, cfg.rowMode === 'array' ? { rowMode: 'array' } : {})
      : (await lite.exec(cfg.text)).pop() || { rows: [] };
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  return { query: send, connect: async () => ({ query: send, release: () => {} }), close: () => lite.close() };
}

let E = null;
const dbStub = {
  get pool() { return E; },
  query: (t, v) => E.query(t, v),
  getClient: async () => E.connect(),
  getDrizzle: () => drizzle({ query: (t, v) => E.query(t, v), connect: () => E.connect() }),
  initialize: async () => {},
};
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(SERVER, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
stub('services/db.pg.js', dbStub);

/** The schema's own columns, nullable (the seed fills only what the reader reads). */
function ddlOf(table) {
  const c = getTableConfig(table);
  const cols = c.columns.map(x => {
    const type = x.getSQLType();
    const def = x.hasDefault && !/serial/.test(type) && /timestamp/.test(type) ? ' DEFAULT now()' : '';
    return `"${x.name}" ${type}${x.primary ? ' PRIMARY KEY' : ''}${def}`;
  });
  return `CREATE TABLE ${c.name} (${cols.join(', ')})`;
}

async function fresh() {
  E = await engine();
  if (!E) return false;
  const schema = require('../db/schema');
  for (const k of ['agents', 'users', 'conversations', 'messages', 'addonRuns']) await E.query(ddlOf(schema[k]));
  // The Builder tables the reader joins for names, and the error center's tables (customerProblems).
  await E.query(`CREATE TABLE builder_agents (id text, slug text primary key, workspace_id text, active_version_id int, archived_at timestamptz)`);
  // #1064: the Builder home's folders — a domain marked for tests holds test agents (migration 084).
  await E.query(`CREATE TABLE builder_workspaces (id text primary key, parent_id text, kind text, name text, for_tests boolean NOT NULL DEFAULT false)`);
  await E.query(`CREATE TABLE builder_agent_versions (id serial primary key, body jsonb)`);
  await E.query(`CREATE TABLE builder_crews (id text primary key, active_version_id int)`);
  await E.query(`CREATE TABLE builder_crew_versions (id serial primary key, body jsonb)`);
  await E.query(`CREATE TABLE error_events (id serial, agent_slug text, conversation_id int, message_id int, area text, kind text, message text, created_at timestamptz default now(), detail jsonb, source text, fingerprint text)`);
  await E.query(`CREATE TABLE error_groups (agent_slug text, fingerprint text, status text, note text, status_by text, status_at timestamptz, last_alert_at timestamptz)`);
  return true;
}

const H = h => `now() - interval '${h} hours'`;
async function seed() {
  const stmts = [
    `INSERT INTO agents (id, name, url_slug) VALUES (1, 'Builder — bank', 'bank'), (2, 'Builder — other', 'other'), (3, 'Old aspect', 'aspect-old')`,
    `INSERT INTO builder_agent_versions (id, body) VALUES (1, '{"name":"Bank agent"}'), (2, '{"name":"Other agent"}')`,
    `INSERT INTO builder_workspaces (id, parent_id, kind, name, for_tests) VALUES ('ws_real', NULL, 'domain', 'Banking', false), ('ws_tests', NULL, 'domain', 'Shlomi', true)`,
    `INSERT INTO builder_agents (id, slug, workspace_id, active_version_id) VALUES ('ag_bank', 'bank', 'ws_real', 1), ('ag_other', 'other', 'ws_tests', 2)`,
    `INSERT INTO users (id, external_id, name, phone, role, source, subscription) VALUES
      (1, 'wa_972501234567', 'Maria', '972501234567', 'user', 'whatsapp', 'demo'),
      (2, 'g_noa', 'Noa', null, 'user', 'web', 'demo'),
      (3, 'sim_1', null, null, 'user', 'mcp', 'demo')`,
    // #10: WhatsApp, born 10 days ago, last message an hour ago; its updated_at never moved (the V2 runtime does not touch it).
    `INSERT INTO conversations (id, user_id, agent_id, channel, status, kind, metadata, created_at, updated_at, last_message_at, last_user_message_at) VALUES
      (10, 1, 1, 'whatsapp', 'active', 'user', '{"kind":"live","agentSlug":"bank","audience":"real","whatsapp":{"phone":"972501234567"}}', (${H(240)})::timestamp, (${H(240)})::timestamp, ${H(1)}, ${H(1)}),
      (11, 2, 1, 'web', 'active', 'user', '{"kind":"builder-preview","agentSlug":"bank","audience":"test","name":"Noa test"}', (${H(48)})::timestamp, (${H(48)})::timestamp, ${H(48)}, ${H(48)}),
      (12, 2, 1, 'web', 'active', 'user', '{"kind":"live","agentSlug":"bank","audience":"test"}', (${H(0.5)})::timestamp, (${H(0.5)})::timestamp, now() - interval '10 minutes', now() - interval '10 minutes'),
      (13, 3, 1, 'web', 'active', 'user', '{"kind":"simulation","agentSlug":"bank","audience":"test","simulation":{"by":"Hila"}}', (${H(3)})::timestamp, (${H(3)})::timestamp, ${H(3)}, ${H(3)}),
      (14, 2, 2, 'web', 'active', 'user', '{"kind":"live","agentSlug":"other","audience":"test"}', (${H(2)})::timestamp, (${H(2)})::timestamp, ${H(2)}, ${H(2)}),
      (15, 2, 3, 'web', 'active', 'user', null, (${H(2)})::timestamp, (${H(2)})::timestamp, ${H(2)}, ${H(2)}),
      (16, 1, 1, 'voice', 'active', 'user', '{"kind":"live","agentSlug":"bank","audience":"test"}', (${H(5)})::timestamp, (${H(5)})::timestamp, ${H(5)}, ${H(5)})`,
    `INSERT INTO messages (id, conversation_id, role, content, metadata, created_at) VALUES
      (100, 10, 'user', 'I want to open an account', null, (${H(240)})::timestamp),
      (101, 10, 'assistant', 'Gladly! What is your name?', '{"replyTiming":{"replyMs":4200,"firstTextMs":1900}}', (${H(240)})::timestamp + interval '4 seconds'),
      (102, 10, 'user', 'Maria', null, (${H(1)})::timestamp),
      (103, 10, 'assistant', '', null, (${H(1)})::timestamp + interval '1 second'),
      (104, 10, 'assistant', 'Nice to meet you Maria', jsonb_build_object('replyTiming', jsonb_build_object('replyMs', 72000, 'firstTextMs', null, 'receivedAt', to_char((${H(1)}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), (${H(1)})::timestamp + interval '72 seconds'),
      (110, 12, 'user', 'hi', null, now() - interval '10 minutes'),
      (111, 12, 'assistant', 'hello', null, now() - interval '9 minutes')`,
    `INSERT INTO addon_runs (id, conversation_id, message_id, instance_id, plugin_id, status, started_at, duration_ms, run_data) VALUES
      ('r1', 10, 101, 'i-ext', 'field-extractor', 'success', (${H(240)})::timestamp, 800, '{"label":"Extract","parsedOutput":{"intent":"open account"}}'),
      ('r2', 10, 101, 'i-talker', 'talker', 'success', (${H(240)})::timestamp + interval '1 second', 3000, '{"label":"Talker"}'),
      ('r3', 10, 104, 'i-ext', 'field-extractor', 'success', (${H(1)})::timestamp, 900, '{"label":"Extract","memoryWrites":[{"domain":"personal","field":"full_name","value":"Maria"}]}')`,
  ];
  for (const s of stmts) await E.query(s);
}

// The Builder project and the brain, stubbed (no Builder version bodies needed).
function stubBuilder() {
  const bp = require('../builder/services/builderProjects');
  bp.hydrateProject = async ({ agentSlug }) => ({ agents: [{ id: 'a1', name: agentSlug === 'bank' ? 'Bank agent' : agentSlug, defaultCrewId: 'crew1',
    fields: [{ name: 'full_name', domain: 'personal' }, { name: 'country', domain: 'personal' }, { name: 'income' }],
    crews: [{ id: 'crew1', name: 'Intro', addons: [{ instanceId: 'i-talker' }, { instanceId: 'i-ext' }] }], profiler: { enabled: false } }] });
  const bm = require('../builder/runtime/builderMemory');
  bm.loadMemory = async () => ({ memory: { personal: { full_name: 'Maria' } }, thinking: {} });
}

const ids = rows => rows.map(r => r.id);

async function main() {
  if (!(await fresh())) {
    console.log('SKIP  no PGlite found (set PGLITE_PATH) and no TEST_PG_URL');
    process.exit(0);
  }
  await seed();
  stubBuilder();
  const reader = require('../builder/services/conversationReader');

  section('A. Ordered by last activity, not updated_at');
  const all = await reader.listPage({ slug: 'bank' });
  same('newest activity first: the WhatsApp conversation is second', ids(all.conversations), [12, 10, 13, 16, 11]);
  const old = await E.query(`SELECT id FROM conversations WHERE agent_id = 1 ORDER BY updated_at DESC`);
  same('(the old order, by updated_at, put it last)', old.rows.map(r => r.id), [12, 13, 16, 11, 10]);
  const sixHours = new Date(Date.now() - 6 * 3600 * 1000);
  const oldToday = await E.query(`SELECT id FROM conversations WHERE agent_id = 1 AND updated_at >= $1`, [sixHours.toISOString()]);
  check('(and left it out of "the last 6 hours")', !oldToday.rows.some(r => r.id === 10));
  check('the last 6 hours now include it', ids((await reader.listPage({ slug: 'bank', fromTs: sixHours })).conversations).includes(10));
  check('lastActivityAt is the last message', Math.abs(new Date(all.conversations.find(c => c.id === 10).lastActivityAt) - (Date.now() - 3600 * 1000)) < 60000);

  section('B. Channels, counts, filters');
  const ch = id => all.conversations.find(c => c.id === id).channel;
  same('channels: whatsapp, web, voice, builder, simulation', [ch(10), ch(12), ch(16), ch(11), ch(13)], ['whatsapp', 'web', 'voice', 'builder', 'simulation']);
  same('the empty reserved reply is not counted as a message', all.conversations.find(c => c.id === 10).messageCount, 4);
  same('counts by source', all.counts.bySource, { all: 5, live: 3, builder: 1, simulation: 1 });
  same('counts by channel', all.counts.byChannel, { all: 5, whatsapp: 1, web: 1, voice: 1, builder: 1, simulation: 1 });
  same('channel filter', ids((await reader.listPage({ slug: 'bank', channel: 'whatsapp' })).conversations), [10]);
  same('source filter', ids((await reader.listPage({ slug: 'bank', source: 'live' })).conversations), [12, 10, 16]);
  same('search by phone', ids((await reader.listPage({ slug: 'bank', q: '0123' })).conversations).sort(), [10, 16]);
  same('search by #id', ids((await reader.listPage({ slug: 'bank', q: '#13' })).conversations), [13]);
  same('search by conversation name', ids((await reader.listPage({ slug: 'bank', q: 'Noa test' })).conversations), [11]);
  same('ids filter', ids((await reader.listPage({ slug: 'bank', ids: [10, 11] })).conversations), [10, 11]);
  same('an empty ids filter = nothing', ids((await reader.listPage({ slug: 'bank', ids: [] })).conversations), []);
  const every = await reader.listPage({ slug: null, builderOnly: true });
  check('every agent: a non-Builder agent stays out', !ids(every.conversations).includes(15));
  same('every agent: the agent is named', every.conversations.find(c => c.id === 14).agentName, 'Other agent');
  same('an unknown agent has nothing', (await reader.listPage({ slug: 'nope' })).total, 0);
  const p2 = await reader.listPage({ slug: 'bank', limit: 2, offset: 2 });
  same('paging', [ids(p2.conversations), p2.total], [[13, 16], 5]);

  section('C. The reader');
  const ov = await reader.overview({ slug: 'bank', conversationId: 10, withMessages: true });
  same('the conversation\'s channel', ov.conversation.channel, 'whatsapp');
  same('messages (the empty reserved reply left out)', ov.messages.map(m => m.id), [100, 101, 102, 104]);
  same('each reply carries its reply time', [ov.messages.find(m => m.id === 101).replyMs, ov.messages.find(m => m.id === 101).firstTextMs, ov.messages.find(m => m.id === 104).replyMs], [4200, 1900, 72000]);
  same('each message has its turn', ov.messages.map(m => m.turn), [1, 1, 2, 2]);
  same('runs are placed on their turn', ov.runs.find(r => r.id === 'r3').turn, 2);
  same('the profile', ov.profile.fields.find(f => f.name === 'full_name').value, 'Maria');
  same('another agent\'s conversation is not served', await reader.overview({ slug: 'other', conversationId: 10 }), null);
  check('a run of this agent', !!(await reader.runOf({ slug: 'bank', runId: 'r1' })));
  same('a run of another agent is not served', await reader.runOf({ slug: 'other', runId: 'r1' }), null);
  same('Admin\'s overview keeps its shape (no messages)', (await reader.overview({ slug: 'bank', conversationId: 10 })).messages, undefined);

  section('D. The management center');
  const mc = require('../builder/services/manageConversations');
  // The last 3 Israel days, inclusive (not "this week": since #1064 the week starts on Sunday, so on a Sunday it is a few hours long).
  const ilDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const RECENT = { from: ilDay(new Date(Date.now() - 3 * 86400000)), to: ilDay(new Date()) };
  const week = await mc.listPage({ slug: 'bank', period: RECENT });
  check('the period includes the WhatsApp conversation, marked WhatsApp', week.conversations.some(c => c.id === 10 && c.channel === 'whatsapp'));
  same('a customer conversation (live, the customer wrote in the period) has its status; others have none', week.conversations.map(c => `${c.id}:${c.channel}:${c.status}`), ['12:web:ok', '10:whatsapp:info', '13:simulation:null', '16:voice:null', '11:builder:null']);
  const slow = await mc.listPage({ slug: 'bank', period: RECENT, filter: 'slow' });
  same('the "slow" tile of the problems page', slow.conversations.map(c => `${c.id}:${c.status}`), ['10:info']);
  same('channel filter', (await mc.listPage({ slug: 'bank', period: RECENT, channel: 'whatsapp' })).conversations.map(c => c.id), [10]);
  const allScope = await mc.listPage({ slug: null, period: RECENT });
  check('every agent: Builder agents only, and no test agent (#1064 — "other" is in a test domain)', allScope.conversations.length > 0 && allScope.conversations.every(c => c.agentSlug === 'bank'), allScope.conversations.map(c => c.agentSlug));
  check('…the test agent\'s own page still lists its conversation', (await mc.listPage({ slug: 'other', period: RECENT })).conversations.some(c => c.id === 14));
  const rd = await mc.readerOf({ slug: 'bank', conversationId: 10 });
  same('the reader shows the problem under its message', rd.problems.map(p => `${p.type}@${p.anchorMessageId}`), ['slow_reply@104']);
  same('the reader of another agent\'s conversation', await mc.readerOf({ slug: 'other', conversationId: 10 }), null);

  section('E. Admin\'s route over HTTP');
  const express = require('express');
  const app = express();
  app.use('/api/agents', require('../builder/routes/adminConversationsRoute'));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/agents/bank/admin`;
  try {
    const j = await (await fetch(`${base}/conversation-list?channel=whatsapp`)).json();
    same('?channel=whatsapp', j.conversations.map(c => c.id), [10]);
    same('counts and channel counts', [j.counts.all, j.channelCounts.whatsapp], [5, 1]);
    const day = new Date().toISOString().slice(0, 10);
    const jt = await (await fetch(`${base}/conversation-list?from=${day}&to=${day}`)).json();
    check('a "today" range includes the WhatsApp conversation', jt.conversations.some(c => c.id === 10), jt.conversations.map(c => c.id));
    same('an unknown conversation = 404', (await fetch(`${base}/conversations/999/overview`)).status, 404);
    same('a run', (await (await fetch(`${base}/runs/r1`)).json()).run.id, 'r1');
  } finally { srv.close(); }

  section('F. The Builder MCP list');
  const alfredChats = require('../alfred/services/alfredChats');
  alfredChats.resolveLegacyAgentId = async () => 1;
  const tools = require('../alfred/services/alfredTools');
  const txt = await tools.listConversations({ agentSlug: 'bank' });
  check('newest activity first', txt.indexOf('conversation 10') > -1 && txt.indexOf('conversation 10') < txt.indexOf('conversation 11'));
  check('the channel is named', /conversation 10 .*channel: WhatsApp/.test(txt));
  const txtWa = await tools.listConversations({ agentSlug: 'bank', channel: 'whatsapp' });
  check('?channel=whatsapp', txtWa.includes('conversation 10') && !txtWa.includes('conversation 12'));
  check('the transcript names its channel', (await tools.readConversation({ conversationId: 10 })).split('\n')[0].includes('Channel: WhatsApp'));

  await E.close();
  console.log(`\n${fails ? 'FAILED' : 'ALL PASS'}  ${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
