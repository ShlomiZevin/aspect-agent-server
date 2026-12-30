#!/usr/bin/env node
/**
 * End users (#1118) — offline battery: who is real / demo / us, our team as
 * identities, and one identity's conversations. The real SQL of
 * builder/services/manageUsers.js, teamIdentities.js, conversationReader.js,
 * conversationOwner.js and whatsappWebhook/team.js on a throwaway Postgres
 * inside this process (PGlite), then the doors of the management center and
 * the MCP, mounted alone. No live database.
 *
 *   node scripts/test-team-identities.js
 */
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
let lite = null;
const stub = (rel, exports) => { const f = require.resolve(path.join(ROOT, rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
const query = async (t, v) => { const r = await lite.query(t, v || []); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
const orm = require('drizzle-orm/node-postgres').drizzle({
  query: async (q, params) => { const r = await lite.query(q.text, params || [], { rowMode: q.rowMode === 'array' ? 'array' : 'object' }); return { rows: r.rows, rowCount: r.rows.length }; },
});
stub('services/db.pg.js', { query, getDrizzle: () => orm });

let me = { email: 'boss@example.com' };
stub('builder/services/manageSession.js', { verify: async () => ({ email: me.email, name: 'X' }), fromRequest: () => 'x' });
stub('services/admin.service.js', {});

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

let passed = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log(`  ✓ ${name}`); });
const HEX = 'a1b2c3d4e5f6a1b2c3d4e5f6';

(async () => {
  const PGlite = loadPglite();
  assert.ok(PGlite, 'PGlite not found (set PGLITE_PATH)');
  lite = new PGlite();
  await lite.exec(`
    CREATE TABLE builder_workspaces (id varchar(64) PRIMARY KEY, parent_id varchar(64), kind varchar(20), name text, for_tests boolean DEFAULT false);
    CREATE TABLE builder_agents (id varchar(64) PRIMARY KEY, slug varchar(100) NOT NULL, workspace_id varchar(64), archived_at timestamp, active_version_id varchar(64));
    CREATE TABLE builder_agent_versions (id varchar(64) PRIMARY KEY, agent_id varchar(64), number int, body jsonb);
    CREATE TABLE manage_access (id serial PRIMARY KEY, email text, agent_id varchar(64));
    CREATE TABLE provider_config (key text PRIMARY KEY, value text, updated_at timestamptz);
    CREATE TABLE builder_people (email text PRIMARY KEY, name text, roster_name text, last_signed_in_at timestamptz, blocked_at timestamptz);
    CREATE TABLE agents (id int PRIMARY KEY, url_slug varchar(100));
    CREATE TABLE users (id int PRIMARY KEY, external_id text UNIQUE, name text, phone text, email text, tenant text, metadata jsonb, created_at timestamp DEFAULT now(), last_active_at timestamptz);
    CREATE TABLE conversations (id serial PRIMARY KEY, agent_id int, user_id int, kind varchar(20) DEFAULT 'user', status varchar(20) DEFAULT 'active', channel varchar(20) DEFAULT 'web',
      metadata jsonb, created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now(), last_message_at timestamptz, last_user_message_at timestamptz);
    CREATE TABLE messages (id serial PRIMARY KEY, conversation_id int, role text, content text);
    INSERT INTO builder_agents VALUES ('agent_bank', 'Bank', NULL, NULL, 'b1'), ('agent_two', 'two', NULL, NULL, 't1');
    INSERT INTO builder_agent_versions VALUES ('b1', 'agent_bank', 1, '{"name":"Bank agent"}'), ('t1', 'agent_two', 1, '{"name":"Second"}');
    INSERT INTO manage_access (email, agent_id) VALUES ('boss@example.com', NULL), ('one@example.com', 'agent_two');
    INSERT INTO agents VALUES (1, 'Bank'), (2, 'two');
    INSERT INTO builder_people (email, name, roster_name) VALUES ('noa@lybi.ai', 'Noa Levi', 'Noa'), ('hila@lybi.ai', 'Hila Cohen', NULL), ('dan@lybi.ai', 'Dan', NULL), ('dan@other.com', 'Dan', NULL);
    INSERT INTO provider_config VALUES ('whatsapp', '{"teamPhones":["972501111111","972502222222"],"keep":1}', now());
    INSERT INTO users (id, external_id, name, phone, email, tenant, metadata) VALUES
      (1, 'manual_1', 'Demo Dana', '0509999999', NULL, 'bank', '{"createdManually":true}'),
      (2, 'builder-owner-visitor', NULL, NULL, NULL, NULL, '{"openedBy":"visitor"}'),
      (3, 'wa_972507777777', 'Ido', '972507777777', NULL, NULL, '{}'),
      (4, 'voice_bank_v${HEX}', NULL, NULL, NULL, NULL, '{}'),
      (5, 'voice_bank_check-1', NULL, NULL, NULL, NULL, '{}'),
      (6, 'wa_972501111111', 'Noa WA', '972501111111', NULL, NULL, '{}'),
      (7, 'builder-owner-noa', NULL, NULL, NULL, NULL, '{"openedBy":"team"}'),
      (8, 'builder-owner-old', NULL, NULL, NULL, NULL, NULL),
      (9, 'sim-noa-1', 'Simulated · Noa', NULL, NULL, NULL, '{}'),
      (10, 'sim-dan-1', 'Simulated · Dan', NULL, NULL, NULL, '{}'),
      (11, 'acct-hila', 'Hila', NULL, 'Hila@lybi.ai ', NULL, '{}'),
      (12, 'synthetic-1', NULL, NULL, NULL, NULL, '{"synthetic":"true"}');
    INSERT INTO conversations (id, agent_id, user_id, channel, metadata, last_message_at) VALUES
      (101, 1, 1, 'web', '{"kind":"live"}', now()), (102, 1, 2, 'web', '{"kind":"live"}', now()), (103, 1, 3, 'whatsapp', '{"kind":"live"}', now()),
      (104, 1, 4, 'voice', '{"kind":"live"}', now()), (105, 1, 5, 'voice', '{"kind":"live"}', now()), (106, 1, 6, 'whatsapp', '{"kind":"live"}', now() - interval '3 hours'),
      (107, 1, 7, 'web', '{"kind":"builder-preview"}', now()), (108, 1, 7, 'web', '{"kind":"live"}', now() - interval '1 hour'), (109, 2, 7, 'web', '{"kind":"live"}', now() - interval '2 hours'),
      (110, 1, 8, 'web', '{"kind":"live"}', now()), (111, 1, 9, 'web', '{"kind":"simulation","simulation":{"by":"Noa"}}', now()),
      (112, 1, 10, 'web', '{"kind":"simulation","simulation":{"by":"Dan"}}', now()), (113, 1, 11, 'web', '{"kind":"live"}', now()), (114, 1, 12, 'web', '{"kind":"live"}', now());
    INSERT INTO conversations (id, agent_id, user_id, status, metadata) VALUES (115, 1, 7, 'deleted', '{"kind":"live"}');
    INSERT INTO messages (conversation_id, role, content) VALUES (108, 'user', 'hi'), (108, 'assistant', 'hello');`);

  const manageUsers = require('../builder/services/manageUsers');
  const owner = require('../builder/services/conversationOwner');
  const team = require('../whatsappWebhook/team');
  const kinds = d => Object.fromEntries(d.users.map(u => [u.id, u.kind]));
  const lines = d => d.identities.map(i => `${i.email || '-'}:${i.side}:${i.conversations}`);

  await check('nobody is real; everyone we sent a link to is demo; a person on the team is not in the table', async () => {
    const d = await manageUsers.listUsers({ slug: 'Bank' });
    assert.deepStrictEqual(kinds(d), { 1: 'demo', 2: 'demo', 3: 'demo', 4: 'demo' });
    assert.deepStrictEqual([d.counts.real, d.counts.demo, d.counts.internal], [0, 4, d.identities.length]);
  });
  await check('before anything is known: by email and simulation name; the rest is one "not attributed" line per side; a name of two people matches nobody', async () => {
    assert.deepStrictEqual(lines(await manageUsers.listUsers({ slug: 'bank' })), ['hila@lybi.ai:agent:1', 'noa@lybi.ai:builder:1', '-:builder:2', '-:agent:4']);
  });
  await check('a browser signed in to the Builder is kept once, on a browser id only', async () => {
    const at = async id => (await query('SELECT id, external_id AS "externalId", metadata FROM users WHERE id = $1', [id])).rows[0];
    owner.markTeamBrowser(await at(7), 'Noa@lybi.ai');
    owner.markTeamBrowser(await at(1), 'noa@lybi.ai');
    owner.markTeamBrowser(await at(8), null);
    await new Promise(r => setTimeout(r, 100));
    owner.markTeamBrowser({ ...(await at(7)), metadata: {} }, 'hila@lybi.ai');
    await new Promise(r => setTimeout(r, 100));
    assert.deepStrictEqual((await at(7)).metadata, { openedBy: 'team', teamEmail: 'noa@lybi.ai' });
    assert.deepStrictEqual([(await at(1)).metadata, (await at(8)).metadata], [{ createdManually: true }, null]);
  });
  await check('whose team phone: kept with the list, unknown address refused, other settings kept, dropped with its phone', async () => {
    await assert.rejects(team.setTeam(['0501111111'], { owners: { '0501111111': 'who@x.com' } }), e => e.code === 'bad_owner');
    const t = await team.setTeam(['0501111111', '0502222222'], { owners: { '050-1111111': 'NOA@lybi.ai', 972502222222: 'hila@lybi.ai' } });
    assert.deepStrictEqual(t.owners, { 972501111111: 'noa@lybi.ai', 972502222222: 'hila@lybi.ai' });
    const less = await team.setTeam(['0501111111']);
    assert.deepStrictEqual([less.owners, JSON.parse((await query("SELECT value FROM provider_config")).rows[0].value).keep], [{ 972501111111: 'noa@lybi.ai' }, 1]);
  });
  await check('at most two rows per person; the agent identity is one across agents; deleted and synthetic are out', async () => {
    const all = await manageUsers.listUsers();
    assert.deepStrictEqual(lines(all), ['hila@lybi.ai:agent:1', 'noa@lybi.ai:builder:2', 'noa@lybi.ai:agent:3', '-:builder:1', '-:agent:2']);
    assert.deepStrictEqual(lines(await manageUsers.listUsers({ slug: 'two' })), ['noa@lybi.ai:agent:1']);
  });

  const express = require('express');
  const log = console.log; console.log = () => {};
  const app = express(); app.use(express.json());
  app.use('/api/manage', require('../builder/routes/manageRoute'));
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  console.log = log;
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const get = async p => { const r = await fetch(url + p); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ } return { status: r.status, text, json }; };

  await check('an identity opens with all its conversations, newest first', async () => {
    const r = await get('/api/manage/team-identity?side=agent&email=noa@lybi.ai');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.json.identity.name, r.json.total, r.json.conversations.map(c => c.id)], ['Noa Levi', 3, [108, 109, 106]]);
    assert.deepStrictEqual([r.json.conversations[0].messageCount, r.json.conversations[1].agentName], [2, 'Second']);
    const none = await get('/api/manage/agents/Bank/team-identity?side=agent');
    assert.deepStrictEqual([none.json.identity.email, none.json.conversations.map(c => c.id).sort()], [null, [105, 110]]);
  });
  await check('unknown side or person → 404; one agent\'s identity has only that agent\'s; a manager of one agent is refused', async () => {
    assert.deepStrictEqual([(await get('/api/manage/team-identity?side=x')).status, (await get('/api/manage/team-identity?side=agent&email=no@x.com')).status], [404, 404]);
    const two = '/api/manage/agents/two/team-identity?side=agent&email=noa@lybi.ai';
    assert.deepStrictEqual((await get(two)).json.conversations.map(c => c.id), [109]);
    me = { email: 'one@example.com' };
    assert.deepStrictEqual([(await get(two)).status, (await get('/api/manage/team-identity?side=agent')).status], [403, 403]);
    const users = (await get('/api/manage/agents/two/users')).json;
    assert.deepStrictEqual([users.identities, users.counts.internal], [[], 0]);
    me = { email: 'boss@example.com' };
  });
  await check('the MCP: the lists, and one identity', async () => {
    const list = await get('/builder/mcp/agents/Bank/users');
    assert.strictEqual(list.status, 200, list.text);
    assert.ok(/Real users \(0\)/.test(list.text) && /Demo users \(4\)/.test(list.text) && /Noa Levi \(noa@lybi\.ai\) · Builder identity · 2 conversation/.test(list.text) && /NOT ATTRIBUTED/.test(list.text), list.text);
    const one = await get('/builder/mcp/agents/Bank/team-identity?side=builder&email=noa%40lybi.ai');
    assert.ok(one.status === 200 && /conversation 107/.test(one.text) && /conversation 111 .*run by Noa/.test(one.text), one.text);
    assert.strictEqual((await get('/builder/mcp/agents/Bank/team-identity?side=zz')).status, 404);
  });

  server.close();
  await lite.close();
  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch(err => { console.error('\nFAILED:', err.message); process.exit(1); });
