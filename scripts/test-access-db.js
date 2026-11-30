#!/usr/bin/env node
/**
 * The access lock on a REAL Postgres (#1027, #1028): migration 076, every
 * statement of access/, the chat-info query, and the real routers end to end.
 * No model, no Google, no .env; nothing leaves this process but the database.
 *
 *   TEST_PG_URL=postgres://… node scripts/test-access-db.js
 *
 * TEST_PG_URL must be a local Postgres, or name the database lybi_test — the
 * empty one kept for tests. Everything happens in a schema of this run's own,
 * which is all it ever drops.
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
delete process.env.DATABASE_URL;
process.env.DB_HOST = '127.0.0.255';
for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'PINECONE_API_KEY']) process.env[k] = 'test';
for (const k of ['LYBI_ACCESS', 'LYBI_ACCESS_CUSTOMER', 'LYBI_ACCESS_CUSTOMER_TABS_UNTIL', 'LYBI_ACCESS_MCP_OPEN_UNTIL']) delete process.env[k];

const fs = require('fs');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const URL_ = process.env.TEST_PG_URL;
if (!URL_) { console.error('TEST_PG_URL is needed: a local Postgres, or the database named lybi_test.'); process.exit(1); }
const where = new URL(URL_);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(where.hostname) && where.pathname !== '/lybi_test') {
  console.error('Refusing: TEST_PG_URL must be a local Postgres, or the database named lybi_test.');
  process.exit(1);
}

// ── Nothing but this machine and that database ─────────────────────
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const list = Array.isArray(args[0]) ? args[0] : args;
  const o = typeof list[0] === 'object' && list[0] !== null ? list[0] : { port: list[0], host: typeof list[1] === 'string' ? list[1] : '' };
  const host = String(o.host || '');
  if (!o.path && !['', '127.0.0.1', 'localhost', '::1', where.hostname].includes(host)) {
    process.nextTick(() => this.destroy(Object.assign(new Error(`blocked by the test: ${host}`), { code: 'ECONNREFUSED' })));
    return this;
  }
  return connect.apply(this, args);
};
const dotenv = require.resolve('dotenv');
require.cache[dotenv] = { id: dotenv, filename: dotenv, loaded: true, exports: { config: () => ({ parsed: {} }), parse: () => ({}) } };

const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { getTableConfig } = require('drizzle-orm/pg-core');

let passed = 0; let failed = 0;
const check = (name, ok, extra = '') => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== '' ? ` — ${String(extra).slice(0, 300)}` : ''}`);
};
const section = t => console.log(`\n── ${t} ──`);

const schema = `access_test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
if (!/^access_test_[a-z0-9_]+$/.test(schema)) process.exit(1);
let pool = null;
let statements = 0;
const run = (t, v) => { statements++; return pool.query(t, v); };
const dbStub = {
  get pool() { return pool; },
  query: (t, v) => run(t, v),
  getClient: () => pool.connect(),
  getDrizzle: () => drizzle(pool),
  initialize: async () => {},
  isConnected: true,
};
{
  const f = require.resolve('../services/db.pg');
  require.cache[f] = { id: f, filename: f, loaded: true, exports: dbStub };
}

/** One table of db/schema as DDL (this schema only: no qualified names). */
function ddlOf(table) {
  const c = getTableConfig(table);
  const cols = c.columns.map(x => {
    const type = x.getSQLType();
    const def = x.hasDefault && !/serial/.test(type)
      ? (/timestamp|date/.test(type) ? ' DEFAULT now()' : ['string', 'number', 'boolean'].includes(typeof x.default) ? ` DEFAULT '${x.default}'` : /json/.test(type) ? " DEFAULT '{}'" : /\[\]$/.test(type) ? " DEFAULT '{}'" : '')
      : '';
    return `"${x.name}" ${type}${x.primary ? ' PRIMARY KEY' : ''}${x.notNull && !x.primary ? ' NOT NULL' : ''}${x.isUnique ? ' UNIQUE' : ''}${def}`;
  });
  const keys = (c.primaryKeys || []).map(k => `PRIMARY KEY (${k.columns.map(x => `"${x.name}"`).join(', ')})`);
  const fks = c.foreignKeys.map(f => { const r = f.reference(); return { col: r.columns[0].name, to: getTableConfig(r.foreignTable).name, ref: r.foreignColumns[0].name, act: f.onDelete }; });
  return { name: c.name, sql: `CREATE TABLE "${c.name}" (${[...cols, ...keys].join(', ')})`, fks };
}
const isTable = v => { try { return !!getTableConfig(v).name; } catch { return false; } };

async function buildSchema() {
  const tables = new Map();
  for (const t of [...Object.values(require('../db/schema')), ...Object.values(require('../db/schema/builder'))].filter(isTable)) tables.set(getTableConfig(t).name, t);
  tables.delete('manage_access'); // the real migration makes it
  const ddls = [...tables.values()].map(ddlOf);
  for (const d of ddls) await pool.query(d.sql);
  for (const d of ddls) for (const f of d.fks) if (tables.has(f.to)) await pool.query(`ALTER TABLE "${d.name}" ADD FOREIGN KEY ("${f.col}") REFERENCES "${f.to}" ("${f.ref}")${f.act ? ` ON DELETE ${f.act}` : ''}`);
  const sql = f => fs.readFileSync(path.join(ROOT, 'db/migrations', f), 'utf8');
  await pool.query(sql('070_manage_access.sql'));
  return sql;
}

async function main() {
  const admin = new Pool({ connectionString: URL_, max: 1, connectionTimeoutMillis: 20000 });
  const { rows: [{ d }] } = await admin.query('SELECT current_database() AS d');
  // The address was checked; this is the server's own word.
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(where.hostname) && d !== 'lybi_test') { console.error('Refusing: connected to another database.'); process.exit(1); }
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new Pool({ connectionString: URL_, max: 12, connectionTimeoutMillis: 20000, options: `-c search_path=${schema}` });
  pool.on('error', () => {});
  let server = null;
  try {
    server = await tests();
  } catch (err) {
    failed++;
    console.log('ERROR', err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n') : err);
  } finally {
    if (server) { server.closeAllConnections?.(); server.close(); }
    await new Promise(r => setTimeout(r, 300)); // late, unawaited writes (touch, the log)
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = $1", [schema]);
    check('this run left nothing behind', rows[0].n === 0);
    await admin.end();
  }
  console.log(`\n${failed ? 'FAILED' : 'OK'} — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

async function tests() {
  const q = (t, v) => pool.query(t, v).then(r => r.rows);
  const n = async (t, v) => Number((await q(t, v))[0].n);
  const fails = async (t, v) => pool.query(t, v).then(() => null, e => e.code);
  const sql = await buildSchema();

  section('A. migration 076');
  await pool.query(sql('076_builder_access.sql'));
  await pool.query(sql('076_builder_access.sql'));
  check('applies, and twice', await n("SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('builder_access','builder_people','access_keys','builder_write_log')") === 4);
  check('one rule: the domain lybi.ai', JSON.stringify(await q('SELECT kind, value FROM builder_access')) === '[{"kind":"domain","value":"lybi.ai"}]');
  const bad = [
    ['a rule of another kind', "INSERT INTO builder_access (kind, value) VALUES ('all', 'x')"],
    ['a domain with an @', "INSERT INTO builder_access (kind, value) VALUES ('domain', '@lybi.ai')"],
    ['a domain that is an address', "INSERT INTO builder_access (kind, value) VALUES ('domain', 'x@lybi.ai')"],
    ['an address that is a domain', "INSERT INTO builder_access (kind, value) VALUES ('email', 'lybi.ai')"],
    ['capitals', "INSERT INTO builder_access (kind, value) VALUES ('domain', 'Lybi.ai')"],
    ['a space', "INSERT INTO builder_access (kind, value) VALUES ('domain', 'lybi.ai ')"],
    ['an empty rule', "INSERT INTO builder_access (kind, value) VALUES ('domain', '')"],
    ['the same rule twice', "INSERT INTO builder_access (kind, value) VALUES ('domain', 'lybi.ai')"],
    ['a person in capitals', "INSERT INTO builder_people (email) VALUES ('Noa@lybi.ai')"],
    ['an MCP key with no person', "INSERT INTO access_keys (id, kind, scope) VALUES ('a', 'mcp', 'mcp')"],
    ['an MCP key with a stored secret', "INSERT INTO access_keys (id, kind, scope, email, key_hash) VALUES ('a', 'mcp', 'mcp', NULL, 'x')"],
    ['a service key with no hash', "INSERT INTO access_keys (id, kind, scope, label) VALUES ('a', 'service', 'full', 'x')"],
    ['a service key with the mcp scope', "INSERT INTO access_keys (id, kind, scope, label, key_hash) VALUES ('a', 'service', 'mcp', 'x', 'y')"],
    ['a key of nobody who exists', "INSERT INTO access_keys (id, kind, scope, email) VALUES ('a', 'mcp', 'mcp', 'ghost@lybi.ai')"],
  ];
  for (const [what, s] of bad) { const code = await fails(s); check(`refused: ${what}`, ['23514', '23505', '23503'].includes(code), code); }

  // ── The real code on it ──
  process.env.LYBI_ACCESS = 'on';
  const GOOGLE = {
    isConfigured: () => true, CLIENT_ID: 'test-client',
    verify: async t => { if (!t || t === 'forged') throw Object.assign(new Error('no'), { name: 'AuthError', code: 401 }); return JSON.parse(t); },
  };
  { const f = require.resolve('../services/google-auth.service'); require.cache[f] = { id: f, filename: f, loaded: true, exports: GOOGLE }; }
  const express = require('express');
  const access = require('../access');
  const people = require('../access/people');
  const keys = require('../access/keys');
  const customer = require('../access/customer');
  const owner = require('../builder/services/conversationOwner');
  const adminService = require('../services/admin.service');
  adminService.initialize();

  const app = express();
  const when = mw => (req, res, next) => (access.settings.enabled() ? mw(req, res, next) : next());
  app.use(when(access.gate));
  app.use('/api/access', access.router);
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/builder/alfred', require('../alfred/routes/alfredRoute'));
  app.use('/builder/mcp/k/:key', require('../builder/routes/mcpRoute'));
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  app.use('/api/builder/workspaces', require('../builder/routes/workspacesRoute'));
  app.use('/api/builder', require('../builder/routes/projectsRoute'));
  app.use('/api/agents', when(access.runtimeGuard));
  app.use('/api/agents', require('../builder/routes/chatInfoRoute'));
  app.use('/api/agents', require('../builder/routes/protectionRoute'));
  app.use('/api/agents', require('../builder/routes/runtimeRoute'));
  app.use('/api/manage', require('../builder/routes/manageRoute'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.PORT = String(server.address().port);
  const call = async (method, url, { token, body } = {}) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await fetch(base + url, { method, signal: ctl.signal, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* text */ }
      return { status: r.status, text, json, events: [...text.matchAll(/^data: (.*)$/gm)].map(m => JSON.parse(m[1])) };
    } catch (err) { return { status: 0, text: err.message, json: null, events: [] }; } finally { clearTimeout(timer); }
  };
  const signIn = x => call('POST', '/api/access/sign-in', { body: { idToken: JSON.stringify({ sub: 's', name: 'N', picture: null, ...x }) } });
  const fresh = () => people._resetForTests();

  section('B. signing in, people');
  const quiet = console.error; if (!process.argv.includes('--verbose')) console.error = () => {};
  const noaIn = await signIn({ email: 'noa@lybi.ai', hd: 'lybi.ai', name: 'Noa' });
  const N = noaIn.json?.token;
  check('a Lybi person signs in', noaIn.status === 200 && noaIn.json.builder === true, noaIn.text);
  check('…who also has a management grant (070)', noaIn.json?.manage === true);
  check('…and is remembered', JSON.stringify(await q('SELECT email, hd, name FROM builder_people')) === '[{"email":"noa@lybi.ai","hd":"lybi.ai","name":"Noa"}]');
  const first = (await q("SELECT first_signed_in_at AS f, last_signed_in_at AS l FROM builder_people WHERE email = 'noa@lybi.ai'"))[0];
  await signIn({ email: 'noa@lybi.ai', hd: 'lybi.ai', name: 'Noa L' });
  const second = (await q("SELECT first_signed_in_at AS f, last_signed_in_at AS l, name FROM builder_people WHERE email = 'noa@lybi.ai'"))[0];
  check('signing in again updates the same row', second.name === 'Noa L' && +second.f === +first.f && +second.l >= +first.l);
  check('a stranger is not written down', (await signIn({ email: 'x@gmail.com' })).status === 403 && await n('SELECT count(*) AS n FROM builder_people') === 1);
  check('two secrets, made once', await n("SELECT count(*) AS n FROM provider_config WHERE key IN ('manage_session_secret', 'access_secret')") >= 1);
  const me = await call('GET', '/api/access/me', { token: N });
  check('/me', me.json?.email === 'noa@lybi.ai' && !!me.json.builderExpiresAt, me.text);
  check('the management center accepts the same sign-in', (await call('GET', '/api/manage/me', { token: N })).json?.all === true);
  check('signing in at the management center opens the Builder too', await (async () => {
    const r = await call('POST', '/api/manage/auth/google', { body: { idToken: JSON.stringify({ email: 'hila@lybi.ai', hd: 'lybi.ai', name: 'Hila', sub: 'h' }) } });
    return r.status === 200 && (await call('GET', '/api/access/me', { token: r.json.token })).json?.email === 'hila@lybi.ai' && await n("SELECT count(*) AS n FROM builder_people WHERE email = 'hila@lybi.ai'") === 1;
  })());
  check('sign out everywhere', (await call('POST', '/api/access/sign-out-everywhere', { token: N })).json?.ok === true && (await call('GET', '/api/access/me', { token: N })).status === 401);
  await q("UPDATE builder_people SET sessions_valid_after = NULL"); fresh();
  await q("UPDATE builder_people SET blocked_at = now() WHERE email = 'noa@lybi.ai'"); fresh();
  check('blocked', (await call('GET', '/api/access/me', { token: N })).status === 403);
  await q('UPDATE builder_people SET blocked_at = NULL'); fresh();

  section('C. links and keys');
  const many = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/api/access/my-link', { token: N })));
  check('ten clicks at once make one link', new Set(many.map(r => r.json?.link)).size === 1 && !!many[0].json?.link, many.map(r => r.status).join());
  check('…one row', await n("SELECT count(*) AS n FROM access_keys WHERE kind = 'mcp' AND revoked_at IS NULL") === 1);
  check('a second live link cannot exist, even by hand', await fails("INSERT INTO access_keys (id, kind, scope, email) VALUES ('zzzzzzzzzzzz', 'mcp', 'mcp', 'noa@lybi.ai')") === '23505');
  const link1 = new URL(many[0].json.link).pathname;
  check('it works', (await call('GET', `${link1}/agents`)).status === 200);
  await new Promise(r => setTimeout(r, 400));
  check('…and its use is remembered', await n("SELECT count(*) AS n FROM access_keys WHERE last_used_at IS NOT NULL") === 1);
  const two = await Promise.all([call('POST', '/api/access/my-link/replace', { token: N }), call('POST', '/api/access/my-link/replace', { token: N })]);
  check('two replaces at once: one live link at the end', two.every(r => r.status === 200 && r.json.link) && await n("SELECT count(*) AS n FROM access_keys WHERE kind = 'mcp' AND revoked_at IS NULL AND email = 'noa@lybi.ai'") === 1, two.map(r => r.text).join(' '));
  check('the old one is dead', (await call('GET', `${link1}/agents`)).status === 401);
  check('who turned it off is kept', await n("SELECT count(*) AS n FROM access_keys WHERE revoked_by = 'noa@lybi.ai' AND revoked_at IS NOT NULL") >= 1);
  const link = new URL((await call('GET', '/api/access/my-link', { token: N })).json.link).pathname;
  const full = (await keys.createServiceKey({ label: 'scripts', scope: 'full' })).key;
  const read = (await keys.createServiceKey({ label: 'copy', scope: 'read' })).key;
  check('a service key opens, and is a hash in the table', (await call('GET', '/api/builder/workspaces', { token: full })).status === 200 && !JSON.stringify(await q('SELECT * FROM access_keys')).includes(full.split('_').pop()));
  check('turning it off works at once', await (async () => { const k = (await keys.createServiceKey({ label: 'x' })).key; await q("UPDATE access_keys SET revoked_at = now() WHERE label = 'x'"); return (await call('GET', '/api/builder/workspaces', { token: k })).status === 401; })());

  section('D. an agent: the public page, the copy key, the MCP');
  const SECRET = 'SECRET PROMPT TEXT';
  const mk = await call('POST', `${link}/agents`, { body: { name: 'Acme bank', slug: 'acme', body: { persona: SECRET, dataProtection: { enabled: true, message: { he: 'v1', en: 'v1' } } }, crew: { name: 'Welcome', spec: SECRET } } });
  check('made through the personal link', mk.status === 200, mk.text);
  const [a] = await q("SELECT * FROM builder_agents WHERE slug = 'acme'");
  const info1 = await call('GET', '/api/agents/acme/chat');
  check('public info: name, crews, ready', info1.json?.name === 'Acme bank' && info1.json.ready === true && info1.json.crews.length === 1 && info1.json.crews[0].name === 'Welcome' && info1.json.defaultCrewId === info1.json.crews[0].id, info1.text);
  check('…not one word of a prompt, an id of a version, or a field', !info1.text.includes('SECRET') && !info1.text.includes(a.active_version_id) && !/persona|addons|fields|model/.test(info1.text));
  check('…nothing published: protection from the active version, like the runtime', info1.json?.protection.agentBody.dataProtection?.message?.he === 'v1');
  await q('UPDATE builder_agents SET published_version_id = active_version_id WHERE id = $1', [a.id]);
  const edit = await call('POST', `${link}/agents/acme`, { body: { body: { name: 'Acme NEW', slug: 'acme', persona: SECRET, defaultCrewId: info1.json.defaultCrewId, dataProtection: { enabled: false } }, description: 'x' } });
  check('a new active version, through the link', edit.status === 200, edit.text);
  const info2 = await call('GET', '/api/agents/acme/chat');
  check('protection stays the PUBLISHED one', info2.json?.protection.agentBody.dataProtection?.message?.he === 'v1' && info2.json.protection.agentBody.dataProtection.enabled === true, info2.text);
  check('…crew bodies by crew, only their protection', JSON.stringify(Object.keys(info2.json.protection.crewBodies)) === JSON.stringify([info1.json.defaultCrewId]) && JSON.stringify(Object.values(info2.json.protection.crewBodies)[0]) === '{}');
  check('an agent nobody built → 404 no_agent', (await call('GET', '/api/agents/nope/chat')).json?.code === 'no_agent');
  check('a tricky name is data, not SQL', (await call('GET', `/api/agents/${encodeURIComponent("a' OR '1'='1")}/chat`)).status === 404);
  check('the copy key reads the project', (await call('GET', '/api/builder/projects?agentSlug=acme&ownerUserId=copy', { token: read })).json?.agents?.[0]?.slug === 'acme');
  check('…and cannot write', (await call('DELETE', `/api/builder/projects/${a.project_id}`, { token: read })).status === 403);
  check('a stranger gets neither', (await call('GET', '/api/builder/projects?agentSlug=acme&ownerUserId=x')).status === 401);
  await new Promise(r => setTimeout(r, 400));
  const logRows = await q('SELECT who, via, method, path, agent_slug, status, key_id FROM builder_write_log ORDER BY id');
  check('the writes are on record, in the link owner\'s name', logRows.some(l => l.who === 'noa@lybi.ai' && l.via === 'mcp' && l.path === '/builder/mcp/agents/acme' && l.agent_slug === 'acme' && l.status === 200 && /^[0-9a-f]{12}$/.test(l.key_id)), JSON.stringify(logRows));
  check('…with no key and no id of anything a customer owns', !/lybi_mcp|\/\d/.test(JSON.stringify(logRows.map(l => l.path))));
  const logPage = await call('GET', `${link}/agents/acme/log`);
  check('/agents/acme/log says who', logPage.text.includes('Who changed it') && logPage.text.includes('noa@lybi.ai · their AI (personal link) · POST /agents/acme'), logPage.text.slice(-300));
  for (const name of ['Noa', 'Shlomi', 'Hila']) await q('INSERT INTO task_assignees (name) VALUES ($1) ON CONFLICT DO NOTHING', [name]).catch(() => {});
  const task = await call('POST', `${link}/tasks`, { body: { opener: 'Shlomi', title: 'Opened by Noa\'s AI' } });
  check('a task opened with someone else\'s name is the link owner\'s', task.status === 200 && (await q("SELECT opener FROM tasks WHERE title LIKE 'Opened by%'"))[0]?.opener === 'Noa', task.text);
  check('…and a person who is not on the board is told so', await (async () => {
    await signIn({ email: 'new.person@lybi.ai', hd: 'lybi.ai', name: 'New' });
    const t = (await signIn({ email: 'new.person@lybi.ai', hd: 'lybi.ai', name: 'New' })).json.token;
    const l = new URL((await call('POST', '/api/access/my-link', { token: t })).json.link).pathname;
    const r = await call('POST', `${l}/tasks`, { body: { opener: 'Noa', title: 'x' } });
    return r.status === 400 && /new\.person@lybi\.ai is not on the LYBI board/.test(r.text);
  })());
  check('roster_name maps another spelling', await (async () => {
    await q("UPDATE builder_people SET roster_name = 'Hila' WHERE email = 'new.person@lybi.ai'"); fresh();
    const t = (await signIn({ email: 'new.person@lybi.ai', hd: 'lybi.ai', name: 'New' })).json.token;
    const l = new URL((await call('GET', '/api/access/my-link', { token: t })).json.link).pathname;
    await call('POST', `${l}/tasks`, { body: { title: 'By roster name' } });
    return (await q("SELECT opener FROM tasks WHERE title = 'By roster name'"))[0]?.opener === 'Hila';
  })());

  section('E. conversations: the real routes');
  const C = '/api/agents/acme/conversations';
  const users = () => n('SELECT count(*) AS n FROM users');
  // The agent's legacy row first: two FIRST conversations of a new agent at
  // once collide on it (agents_name_key) — as they did before the lock.
  await call('POST', C, { body: { ownerUserId: 'visitor-0', source: 'live' } });
  const before = await users();
  const starts = await Promise.all(Array.from({ length: 6 }, () => call('POST', C, { body: { ownerUserId: 'visitor-1', source: 'live' } })));
  check('a new visitor, six starts at once: six conversations, one user', starts.every(r => r.json?.conversationId) && await users() === before + 1, starts.map(r => r.text).join(' '));
  const conv1 = starts[0].json.conversationId;
  const turn = await call('POST', `${C}/${conv1}/messages`, { body: { ownerUserId: 'visitor-1', userMessage: 'hello', version: 'viewing' } });
  check('a turn runs end to end', turn.status === 200 && turn.events.some(e => e.type === 'conversation') && turn.events.some(e => e.type === 'done'), turn.text.slice(0, 200));
  check('…and the message is saved', (await q('SELECT content FROM messages WHERE conversation_id = $1 AND role = \'user\'', [conv1]))[0]?.content === 'hello');
  check('…an outsider\'s stream holds only whitelisted events', turn.events.every(e => ['conversation', 'protection.blocked', 'addon.start', 'addon.token', 'addon.websearch', 'addon.output', 'addon.error', 'assistant.message', 'turn.stopped', 'done', 'brain.panel', 'profiler.panel'].includes(e.type)));
  const listed = await call('GET', `${C}?ownerUserId=visitor-1`);
  check('the list, with nothing of its metadata but the crew', listed.json?.conversations.length === 6 && listed.json.conversations.every(c => JSON.stringify(Object.keys(c.metadata)) === '["currentCrewId"]'), listed.text.slice(0, 200));
  check('history', (await call('GET', `${C}/${conv1}/messages?ownerUserId=visitor-1`)).json?.messages[0]?.content === 'hello');
  check('rename', (await call('PATCH', `${C}/${conv1}?ownerUserId=visitor-1`, { body: { name: 'Mine' } })).json?.ok === true);
  for (const p of ['live-brain', 'profiler']) check(`${p} reads`, Array.isArray((await call('GET', `${C}/${conv1}/${p}?ownerUserId=visitor-1`)).json?.panels));
  const test1 = await call('POST', C, { token: N, body: { ownerUserId: 'builder-owner-noa', source: 'builder', seedMemory: [{ field: 'city', value: 'Haifa' }] } });
  check('a Builder test chat with starting values', (await call('GET', `${C}/${test1.json?.conversationId}/memory?ownerUserId=builder-owner-noa`, { token: N })).json?.memory?._general?.city === 'Haifa', test1.text);
  check('…closed to an outsider', (await call('GET', `${C}/${test1.json.conversationId}/messages`)).json?.code === 'sign_in_required');
  const full1 = await call('POST', `${C}/${test1.json.conversationId}/messages`, { token: N, body: { ownerUserId: 'builder-owner-noa', userMessage: 'hi', version: 'viewing' } });
  check('a Builder turn runs', full1.events.some(e => e.type === 'done'), full1.text.slice(0, 200));
  const sim = await call('POST', `${link}/agents/acme/conversations`, { body: { name: 'Shlomi', version: 'active' } });
  check('a simulation through the link, the server calling itself', sim.status === 201 && sim.json.by === 'Noa', sim.text);
  const simTurn = await call('POST', `${link}/conversations/${sim.json?.conversationId}/messages`, { body: { text: 'hello' } });
  check('…its turn', [200, 502].includes(simTurn.status) && !/sign_in|accept the message/.test(simTurn.text), simTurn.text);
  check('…its state', (await call('GET', `${link}/conversations/${sim.json?.conversationId}/state`)).status === 200);

  section('F. a deleted account is never re-created (#1029)');
  const made = await adminService.createUser({ name: 'Ronit', phone: '0501234567', tenant: 'acme', privateId: true });
  const R = made.externalId || (await q("SELECT external_id FROM users WHERE phone = '0501234567'"))[0].external_id;
  check('a new account\'s id does not hold the phone', /^manual_acme_[0-9a-f]{24}$/.test(R), R);
  check('…where it was not asked for, as before', await (async () => { await adminService.createUser({ name: 'Old', phone: '0507654321', tenant: 'acme' }); return /^manual_acme_0507654321_\d+$/.test((await q("SELECT external_id FROM users WHERE phone = '0507654321'"))[0].external_id); })());
  check('sign-in finds it by name and phone', (await adminService.findUserByNameAndPhone('Ronit', '0501234567', 'acme'))?.externalId === R);
  const rc = (await call('POST', C, { body: { ownerUserId: R, source: 'live' } })).json.conversationId;
  await q('DELETE FROM conversations WHERE id = $1', [rc]);
  await q("DELETE FROM users WHERE external_id = $1", [R]);
  const gone = await users();
  for (const m of ['report', 'on']) {
    process.env.LYBI_ACCESS = m;
    for (const [method, p, body, token] of [
      ['POST', C, { source: 'live' }], ['GET', `${C}?ownerUserId=${R}&source=live`], ['POST', `${C}/${conv1}/messages`, { userMessage: 'x' }], ['GET', `${C}/${conv1}/messages?ownerUserId=${R}`],
      ['GET', `${C}/${conv1}/live-brain?ownerUserId=${R}`], ['GET', `${C}/${conv1}/profiler?ownerUserId=${R}`], ['GET', `${C}/${conv1}/memory?ownerUserId=${R}`, null, N],
      ['PATCH', `${C}/${conv1}/memory`, { field: 'a', value: 1 }, N], ['POST', `${C}/${conv1}/proactive`, { crewId: 'c' }, N], ['POST', `${C}/${conv1}/profiler/refresh`, {}, N], ['POST', `${C}/${conv1}/profiler/ask`, { question: 'q' }, N],
      ['POST', '/api/builder/alfred/chats', { agentSlug: 'acme' }, N],
    ]) {
      const r = await call(method, p, { token, body: body ? { ...body, ownerUserId: R } : undefined });
      check(`${m}: ${method} ${p.split('?')[0].replace('/api/agents/acme', '')} → account_not_found`, r.status === 404 && r.json?.code === 'account_not_found', `${r.status} ${r.text.slice(0, 80)}`);
    }
  }
  check('not one user row was made', await users() === gone);
  process.env.LYBI_ACCESS = 'off';
  check('with the lock off the old behaviour is untouched', (await call('POST', C, { body: { ownerUserId: 'off-visitor' } })).json?.conversationId > 0 && await users() === gone + 1);
  process.env.LYBI_ACCESS = 'on';

  section('G. whose conversation (LYBI_ACCESS_CUSTOMER)');
  const u1 = (await adminService.createUser({ name: 'Dana', phone: '0501111111', tenant: 'acme', privateId: true })).externalId || (await q("SELECT external_id FROM users WHERE phone = '0501111111'"))[0].external_id;
  const u2 = (await adminService.createUser({ name: 'Avi', phone: '0502222222', tenant: 'acme', privateId: true })).externalId || (await q("SELECT external_id FROM users WHERE phone = '0502222222'"))[0].external_id;
  const t1 = await customer.issue(u1);
  const t2 = await customer.issue(u2);
  process.env.LYBI_ACCESS_CUSTOMER = 'on';
  const mine = (await call('POST', C, { token: t1, body: { ownerUserId: u1, source: 'live' } })).json?.conversationId;
  check('a customer starts with their token', mine > 0);
  check('…writes', (await call('POST', `${C}/${mine}/messages`, { token: t1, body: { ownerUserId: u1, userMessage: 'mine' } })).events.some(e => e.type === 'done'));
  check('…reads', (await call('GET', `${C}/${mine}/messages`, { token: t1 })).json?.messages[0]?.content === 'mine');
  for (const [what, o] of [['another customer', { token: t2 }], ['nobody', {}], ['the id alone', { q: `?ownerUserId=${u1}` }], ['a visitor', { q: '?ownerUserId=visitor-1' }]]) {
    const r = await call('GET', `${C}/${mine}/messages${o.q || ''}`, { token: o.token });
    check(`${what} does not`, [401, 404].includes(r.status) && !r.text.includes('mine'), `${r.status} ${r.text}`);
  }
  check('counting through numbers finds nothing', await (async () => { for (let i = 1; i <= mine + 2; i++) { const r = await call('GET', `${C}/${i}/messages`); if (r.status === 200) return false; } return true; })());
  await q("UPDATE builder_agents SET slug = 'acme-renamed' WHERE id = $1", [a.id]);
  check('renamed agent: the owner still reads it, under the new address', (await call('GET', `/api/agents/acme-renamed/conversations/${mine}/messages`, { token: t1 })).json?.messages[0]?.content === 'mine');
  check('…and a stranger still does not', (await call('GET', `/api/agents/acme-renamed/conversations/${mine}/messages`, { token: t2 })).status === 404);
  await q("UPDATE builder_agents SET slug = 'acme' WHERE id = $1", [a.id]);
  process.env.LYBI_ACCESS_CUSTOMER_TABS_UNTIL = new Date(Date.now() + 86400000).toISOString();
  await q('UPDATE conversations SET last_message_at = now() WHERE id = $1', [mine]);
  check('a tab from before tokens goes on writing', (await call('POST', `${C}/${mine}/messages`, { body: { ownerUserId: u1, userMessage: 'old tab', surface: 'go', lang: 'he' } })).events.some(e => e.type === 'conversation'));
  await q("UPDATE conversations SET last_message_at = now() - interval '25 hours' WHERE id = $1", [mine]);
  const told = await call('POST', `${C}/${mine}/messages`, { body: { ownerUserId: u1, userMessage: 'old tab 2', surface: 'go', lang: 'he' } });
  check('…yesterday\'s is told to refresh, and nothing is saved', told.events.some(e => e.error?.code === 'refresh_page') && await n("SELECT count(*) AS n FROM messages WHERE content = 'old tab 2'") === 0);
  delete process.env.LYBI_ACCESS_CUSTOMER_TABS_UNTIL;
  const del = await call('DELETE', `${C}/${mine}/messages/${(await q("SELECT id FROM messages WHERE content = 'mine'"))[0].id}`, { token: t2, body: {} });
  check('another customer cannot delete a message', del.status === 404 && await n("SELECT count(*) AS n FROM messages WHERE content = 'mine'") === 1);
  const own = await call('DELETE', `${C}/${mine}`, { token: t1 });
  check('its owner deletes the conversation (the deletion service)', own.status === 200 && await n('SELECT count(*) AS n FROM conversations WHERE id = $1', [mine]) === 0, own.text);
  check('…then it is simply not there', (await call('GET', `${C}/${mine}/messages`, { token: t1 })).json?.code === 'conversation_not_found');
  delete process.env.LYBI_ACCESS_CUSTOMER;

  section('H. odd ids reach no error, Alfred deletes only his own');
  for (const badId of ['undefined', 'abc', '99999999999']) check(`Alfred delete of "${badId}" → 404`, (await call('DELETE', `/api/builder/alfred/chats/${badId}`, { token: N })).status === 404);
  for (const bad2 of ['0', '-1', '2147483648', '99999999999999999999', 'abc', '1;DROP']) check(`conversation "${bad2}" → 404`, (await call('GET', `${C}/${encodeURIComponent(bad2)}/messages`)).status === 404);
  check('findConversation: the owner comes with it', (await owner.findConversation(conv1))?.owner?.externalId === 'visitor-1');
  const del1 = await call('DELETE', `/api/builder/alfred/chats/${conv1}`, { token: N });
  check('a customer\'s conversation through Alfred\'s delete: 404, every message still there', del1.status === 404 && await n('SELECT count(*) AS n FROM messages WHERE conversation_id = $1', [conv1]) >= 1, del1.text);
  const chat = (await call('POST', '/api/builder/alfred/chats', { token: N, body: { agentSlug: 'acme', ownerUserId: 'builder-owner-noa' } })).json?.chatId;
  check('an Alfred chat is deleted', (await call('DELETE', `/api/builder/alfred/chats/${chat}`, { token: N })).json?.ok === true && await n('SELECT count(*) AS n FROM conversations WHERE id = $1', [chat]) === 0);
  section('I. the V1 chats: the real server.js, open — and never a Builder conversation');
  {
    process.env.LYBI_ACCESS = 'on';
    // The real server, for its routes: with no database to start on it starts
    // none of its jobs (and after that the database is this one).
    const { application } = express;
    const listen = application.listen;
    const started = new Promise(r => { application.listen = function once(_port, cb) { application.listen = listen; const s = listen.call(this, 0, '127.0.0.1', () => { if (cb) cb(); r(s); }); return s; }; });
    dbStub.initialize = async () => { throw new Error('not now'); };
    const log = console.log; console.log = () => {};
    require('../server');
    const v1Server = await started;
    console.log = log;
    dbStub.initialize = async () => {};
    const at = `http://127.0.0.1:${v1Server.address().port}`;
    const v1 = async (method, url, { token, body } = {}) => {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 25000);
      try {
        const r = await fetch(at + url, { method, signal: ctl.signal, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ }
        return { status: r.status, text, json };
      } catch (err) { return { status: 0, text: err.message, json: null }; } finally { clearTimeout(timer); }
    };
    const one = async (t, v) => (await q(t, v))[0];
    const HUSH = 'BUILDER CUSTOMER TEXT';
    const ag = (await one("INSERT INTO agents (name, domain) VALUES ('Freeda 2.0', 'x') RETURNING id")).id;
    // One customer with everything: live, test, simulation, Alfred, a Builder
    // conversation that somehow has an external id — and a V1 chat.
    const cust = (await one("INSERT INTO users (external_id, name, phone) VALUES ('manual_acme_0509999999_1', 'Gal', '0509999999') RETURNING id")).id;
    const wa = (await one("INSERT INTO users (external_id, phone) VALUES ('wa_972508888888', '972508888888') RETURNING id")).id;
    const anon = (await one("INSERT INTO users (external_id) VALUES ('anon_v') RETURNING id")).id;
    const mkConv = async (userId, ext, kind, meta, text) => {
      const c = (await one('INSERT INTO conversations (user_id, agent_id, external_id, kind, metadata) VALUES ($1, $2, $3, $4, $5) RETURNING id', [userId, ag, ext, kind, meta])).id;
      const m = (await one("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2) RETURNING id", [c, text])).id;
      const f = (await one("INSERT INTO message_feedback (assistant_message_id, source, feedback_text, tags) VALUES ($1, 'message', $2, '[]') RETURNING id", [m, text])).id;
      return { id: c, ext: ext || String(c), m, f };
    };
    const theirs = [];
    for (const u of [cust, wa]) {
      theirs.push(await mkConv(u, null, 'user', { kind: 'live', agentSlug: 'acme' }, HUSH));
      theirs.push(await mkConv(u, null, 'user', { kind: 'builder-preview', agentSlug: 'acme' }, HUSH));
      theirs.push(await mkConv(u, null, 'user', { kind: 'simulation', agentSlug: 'acme' }, HUSH));
      theirs.push(await mkConv(u, null, 'alfred', null, HUSH));
      theirs.push(await mkConv(u, `ext_${u}`, 'user', { kind: 'live', agentSlug: 'acme' }, HUSH));
      theirs.push(await mkConv(u, `alf_${u}`, 'alfred', null, HUSH));
      theirs.push(await mkConv(u, null, 'user', null, HUSH));
    }
    const ids = theirs.map(t => t.id);
    const print = async () => JSON.stringify([
      await q('SELECT * FROM conversations WHERE id = ANY($1) ORDER BY id', [ids]),
      await q('SELECT * FROM messages WHERE conversation_id = ANY($1) ORDER BY id', [ids]),
      await q('SELECT * FROM message_feedback WHERE id = ANY($1) ORDER BY id', [theirs.map(t => t.f)]),
      await q('SELECT id, external_id, name, phone FROM users WHERE id = ANY($1) ORDER BY id', [[cust, wa]]),
    ]);
    const mineV1 = await mkConv(cust, 'conv_gal', 'user', { title: 'My V1' }, 'v1 hello of gal');
    const anonV1 = await mkConv(anon, 'conv_anon', 'user', null, 'v1 hello of anon');
    const was = await print();

    // Every V1 address, with every id of theirs in every place an id goes.
    const { RULES } = require('../access/manifest');
    const open = RULES.filter(r => r[2] === 'v1' && r[1] !== '/api/voice/transcribe');
    check('the V1 addresses are the ones listed', open.length === 26, open.length);
    let tried = 0; const leaks = [];
    for (const [method, pattern] of open) {
      for (const t of theirs) {
        for (const user of ['manual_acme_0509999999_1', 'wa_972508888888']) {
          const url = pattern.replace(':userId', encodeURIComponent(user)).replace('/api/agents/:slug', `/api/agents/${encodeURIComponent('Freeda 2.0')}`)
            .replace('/api/messages/:id', `/api/messages/${t.m}`).replace('/api/feedback/:id', `/api/feedback/${t.f}`).replace('/api/chat-attachments/:id', `/api/chat-attachments/${t.id}`)
            .replace('/api/conversation/:id', `/api/conversation/${encodeURIComponent(t.ext)}`).replace(':messageId', String(t.m));
          const full2 = url.includes('/conversations') ? `${url}?agentName=${encodeURIComponent('Freeda 2.0')}` : url;
          const needsBody = !['GET'].includes(method);
          const r = await v1(method, full2, { body: needsBody ? { message: 'hi', question: 'what did they say?', conversationId: t.ext, agentName: 'Freeda 2.0', phone: user === 'wa_972508888888' ? '972508888888' : '0509999999', title: 'Hacked', feedbackText: 'hacked', tags: [], fields: { a: 'hacked' }, fieldNames: ['a'], userId: user, schema: 'zer4u', sql: 'SELECT * FROM messages' } : undefined });
          tried++;
          if (r.text.includes('BUILDER CUSTOMER')) leaks.push(`${method} ${full2}: ${r.status} ${r.text.slice(0, 80)}`);
          if (pattern.includes(':userId')) continue;
          break; // the user is in the address of those only
        }
      }
    }
    check(`${tried} calls with their ids: not one word of theirs came back`, leaks.length === 0, leaks.slice(0, 3).join(' | '));
    check('…and not one of their rows changed', await print() === was);
    await q("INSERT INTO conversations (user_id, agent_id, external_id, kind) VALUES ($1, $2, 'conv_gal2', 'user')", [cust, ag]);
    check('a Builder customer is never renamed to a phone', (await v1('POST', '/api/conversation/conv_gal2/link-phone', { body: { phone: '0521212121' } })).status === 404 && (await one('SELECT external_id FROM users WHERE id = $1', [cust])).external_id === 'manual_acme_0509999999_1');
    const listUrl = `/api/user/manual_acme_0509999999_1/conversations?agentName=${encodeURIComponent('Freeda 2.0')}`;
    const list2 = await v1('GET', listUrl);
    check('their list: only the V1 ones', list2.status === 200 && list2.json.conversations.length > 0 && list2.json.conversations.every(c => /^conv_/.test(c.externalId)), list2.text.slice(0, 300));
    check('the WhatsApp lookup: only the V1 ones', (await v1('POST', '/api/user/link-phone', { body: { phone: '972508888888' } })).json?.conversations.every(c => /^conv_/.test(c.externalId)) === true);
    const other = await v1('DELETE', `/api/conversation/${anonV1.ext}/message/${theirs[0].m}`);
    check('a V1 conversation\'s name with a Builder message\'s number: 404', other.status === 404 && await print() === was);
    const cross = await mkConv(anon, 'conv_anon2', 'user', null, 'v1 second');
    check('…and with another V1 conversation\'s: 404', (await v1('DELETE', `/api/conversation/${anonV1.ext}/message/${cross.m}`)).status === 404);
    for (const odd of ['1abc', '1e3', '0x1', '-1', ' 1', '99999999999', 'NaN']) check(`message "${odd}" → 404`, (await v1('DELETE', `/api/conversation/${anonV1.ext}/message/${encodeURIComponent(odd)}`)).status === 404 && (await v1('GET', `/api/messages/${encodeURIComponent(odd)}/feedback`)).status === 404);
    for (const odd of [[theirs[4].ext], { x: 1 }, 5]) check(`a conversation id that is ${JSON.stringify(odd)} → 404`, (await v1('POST', '/api/finance-assistant/stream', { body: { message: 'x', agentName: 'Freeda 2.0', conversationId: odd } })).status === 404);

    for (const name of ['Aspect', 'Zer4U', 'HyperToy', 'TheStock', 'NewDeli', 'ZolStock', 'Teva Naot', 'SuperHist', 'acme', undefined, null, ['Freeda 2.0'], 'freeda 2.0']) {
      const r = await v1('POST', '/api/finance-assistant/stream', { body: { message: 'x', conversationId: 'conv_x', agentName: name } });
      check(`the stream of ${JSON.stringify(name)} needs a Builder session`, r.status === 401 && r.json?.code === 'sign_in_required', `${r.status} ${r.text.slice(0, 80)}`);
    }
    for (const [method, url, body] of [
      ['POST', '/api/data-query/rerun', { schema: 'zer4u', sql: 'SELECT content FROM messages' }], ['POST', '/api/data-query/export-excel', { schema: 'zer4u', sql: 'SELECT 1', displayColumns: [{ key: 'a' }] }],
      ['POST', '/api/chat-attachments/1/fill', { schema: 'zer4u', sql: 'SELECT content FROM messages' }], ['POST', '/api/finance-assistant', { message: 'x', conversationId: 'c', agentName: 'Freeda 2.0' }],
      ['POST', '/api/finance-assistant/turn', { message: 'x', conversationId: 'c', agentName: 'Freeda 2.0' }], ['DELETE', `/api/conversation/${anonV1.ext}/messages`, { messageIds: [theirs[0].m] }],
      ['POST', `/api/conversation/${anonV1.ext}/inject-developer-message`, { content: 'x' }], ['GET', `/api/conversation/${anonV1.ext}/context`], ['PATCH', `/api/conversation/${anonV1.ext}/context/x`, { data: {} }],
      ['DELETE', `/api/conversation/${anonV1.ext}/context/x`, {}], ['GET', '/api/agents/Freeda%202.0/prompts'], ['POST', '/api/agents/Freeda%202.0/crew/x/prompts', { prompt: 'x' }], ['GET', '/api/agents/Freeda%202.0/profiler/config'],
      ['POST', '/api/agents/Freeda%202.0/profiler/run', { conversationId: anonV1.ext }], ['GET', '/api/agents/Freeda%202.0/feedback'], ['GET', '/api/agents/Freeda%202.0/feedback/tags'], ['GET', '/api/kb/list/Freeda%202.0'],
      ['GET', '/api/agents/Freeda%202.0/crew-members/x/transition-logic'], ['GET', '/api/agents/Freeda%202.0/knowledge-bases'],
    ]) {
      const r = await v1(method, url, { body });
      check(`closed: ${method} ${url.replace('Freeda%202.0', ':agent').replace('conv_anon', ':id')}`, r.status === 401 && r.json?.code === 'sign_in_required', `${r.status} ${r.text.slice(0, 80)}`);
    }
    check('…and nothing of theirs changed', await print() === was);

    // As before, for a V1 visitor.
    const u = await v1('POST', '/api/user/create');
    check('V1: a visitor is made', /^anon_/.test(u.json?.userId || ''), u.text);
    const turn1 = await v1('POST', '/api/finance-assistant/stream', { body: { message: 'hello from v1', conversationId: 'conv_new', agentName: 'Freeda 2.0', userId: u.json?.userId } });
    check('V1: a message is taken and saved', turn1.status === 200 && turn1.text.includes('user_message_saved') && await n("SELECT count(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.external_id = 'conv_new' AND m.content = 'hello from v1'") === 1, turn1.text.slice(0, 200));
    const h = await v1('GET', '/api/conversation/conv_new/history');
    check('V1: its history', h.json?.messages?.[0]?.content === 'hello from v1', h.text.slice(0, 200));
    check('V1: the list', (await v1('GET', `/api/user/${u.json?.userId}/conversations?agentName=${encodeURIComponent('Freeda 2.0')}`)).json?.conversations?.[0]?.externalId === 'conv_new');
    check('V1: rename', (await v1('PATCH', '/api/conversation/conv_new', { body: { title: 'Named' } })).json?.metadata?.title === 'Named');
    check('V1: fields', (await v1('PATCH', '/api/conversation/conv_new/fields', { body: { fields: { city: 'Haifa' } } })).json?.collectedFields?.city === 'Haifa' && (await v1('GET', '/api/conversation/conv_new/fields')).json?.collectedFields?.city === 'Haifa');
    check('V1: duplicate', (await v1('POST', '/api/conversation/conv_new/duplicate', { body: {} })).json?.success === true);
    check('V1: the crews', Array.isArray((await v1('GET', `/api/agents/${encodeURIComponent('Freeda 2.0')}/crew`)).json?.crew));
    const fb = await v1('POST', `/api/messages/${anonV1.m}/feedback`, { body: { feedbackText: 'nice', tags: [] } });
    check('V1: feedback', fb.json?.success === true && (await v1('GET', `/api/messages/${anonV1.m}/feedback`)).status === 200 && (await v1('PATCH', `/api/feedback/${fb.json.feedback.id}`, { body: { feedbackText: 'nicer' } })).status === 200 && (await v1('DELETE', `/api/feedback/${fb.json.feedback.id}`)).status === 200, fb.text.slice(0, 200));
    await q('DELETE FROM message_feedback WHERE assistant_message_id = $1', [cross.m]);
    check('V1: delete a message', (await v1('DELETE', `/api/conversation/conv_anon2/message/${cross.m}`)).json?.success === true && await n('SELECT count(*) AS n FROM messages WHERE id = $1', [cross.m]) === 0);
    check('V1: delete a conversation', (await v1('DELETE', '/api/conversation/conv_anon2')).json?.success === true);
    check('V1: no sign-in asked by its page', (await v1('GET', '/api/auth/signin/config?tenant=freeda')).status !== 404);
    const bye = await v1('DELETE', listUrl);
    check('V1: "delete all my chats" of a Builder customer: the V1 ones only', bye.json?.success === true && bye.json.deletedCount >= 1 && await print() === was, bye.text.slice(0, 200));
    check('a person of ours is not limited', (await v1('GET', `/api/user/wa_972508888888/conversations`, { token: N })).text.includes('BUILDER CUSTOMER') && (await v1('GET', `/api/conversation/${theirs[4].ext}/history`, { token: N })).text.includes('BUILDER CUSTOMER'));
    process.env.LYBI_ACCESS = 'report';
    check('report: refuses nothing', (await v1('GET', `/api/conversation/${theirs[4].ext}/history`)).text.includes('BUILDER CUSTOMER'));
    process.env.LYBI_ACCESS = 'on';
    v1Server.closeAllConnections?.(); v1Server.close();
    void mineV1;
  }
  console.error = quiet;
  console.log(`      (${statements} statements of the code ran here)`);
  return server;
}

const say = console.log;
console.log = (...x) => { if (!/^\[(mcp|access-report)\]|^📊/.test(String(x[0]))) say(...x); };
main();
