#!/usr/bin/env node
/**
 * The agents page (#1118) — offline battery. The real SQL of
 * builder/services/agentsOverview.js and agentPublishes.js, and migration
 * 091, on a throwaway Postgres inside this process (PGlite); then the two
 * doors (GET /api/manage/agents-overview, GET /builder/mcp/agents-overview)
 * and the Publish route, mounted alone. No live database, no Meta call.
 *
 *   node scripts/test-agents-overview.js
 */
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
process.env.VOICE_LLM_SECRET = 'x'.repeat(32);
process.env.VOICE_PAGES = JSON.stringify({ bank: { slug: 'Bank', provider: 'elevenlabs', elevenAgentId: 'agent_x' }, text: { slug: 'quiet' } });

let lite = null;
const stub = (rel, exports) => { const f = require.resolve(path.join(ROOT, rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
const query = async (t, v) => { const r = await lite.query(t, v || []); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
stub('services/db.pg.js', { query, getDrizzle() { throw new Error('no drizzle here'); } });
stub('whatsappWebhook/meta.js', { listNumbers: async () => [{ phoneNumberId: 'n1', displayPhone: '+972 55-111-2222', name: 'Lybi' }, { phoneNumberId: 'n2', displayPhone: '+972 55-333-4444', name: null }] });

let me = { email: 'boss@example.com', all: true };
let demoFails = false;
stub('builder/services/manageUsers.js', { listUsers: async () => {
  if (demoFails) throw new Error('down');
  return { users: [{ agentSlug: 'Bank', kind: 'demo' }, { agentSlug: 'Bank', kind: 'demo' }, { agentSlug: 'Bank', kind: 'real' }, { agentSlug: 'quiet', kind: 'internal' }] };
} });
stub('builder/services/manageSession.js', { verify: async () => ({ email: me.email, name: 'X' }), fromRequest: () => 'x' });
stub('services/admin.service.js', {});
const moves = [];
stub('builder/services/builderProjects.js', { setAgentPublished: async m => { moves.push(m); } });

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

let passed = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log(`  ✓ ${name}`); });

(async () => {
  const PGlite = loadPglite();
  assert.ok(PGlite, 'PGlite not found (set PGLITE_PATH)');
  lite = new PGlite();
  await lite.exec(`
    CREATE TABLE builder_workspaces (id varchar(64) PRIMARY KEY, parent_id varchar(64), kind varchar(20), name text);
    CREATE TABLE builder_agents (id varchar(64) PRIMARY KEY, slug varchar(100) NOT NULL, workspace_id varchar(64), archived_at timestamp,
      active_version_id varchar(64), viewing_version_id varchar(64), published_version_id varchar(64));
    CREATE TABLE builder_agent_versions (id varchar(64) PRIMARY KEY, agent_id varchar(64), number int, body jsonb, created_at timestamp DEFAULT now());
    CREATE TABLE builder_crews (id varchar(64) PRIMARY KEY, agent_id varchar(64), active_version_id varchar(64), published_version_id varchar(64));
    CREATE TABLE builder_crew_versions (id varchar(64) PRIMARY KEY, crew_id varchar(64), number int);
    CREATE TABLE builder_write_log (id bigserial PRIMARY KEY, at timestamptz DEFAULT now(), method varchar(8), path text, status int);
    CREATE TABLE manage_access (id serial PRIMARY KEY, email text, agent_id varchar(64));
    CREATE TABLE agents (id int PRIMARY KEY, url_slug varchar(100));
    CREATE TABLE users (id int PRIMARY KEY, external_id text, name text);
    CREATE TABLE conversations (id int PRIMARY KEY, agent_id int, kind varchar(20), status varchar(20) DEFAULT 'active', channel varchar(20) DEFAULT 'web', metadata jsonb, last_user_message_at timestamptz);
    CREATE TABLE whatsapp_numbers (phone_number_id text PRIMARY KEY, display_phone text, agent_id varchar(64), connected_by text, connected_at timestamptz);
    CREATE TABLE whatsapp_number_changes (id text, phone_number_id text, display_phone text, from_agent_id text, to_agent_id text, changed_by text, via text, changed_at timestamptz);
    CREATE TABLE whatsapp_phone_agents (phone_number_id text, phone text, agent_id varchar(64), updated_by text, updated_at timestamptz DEFAULT now());`);
  await lite.exec(fs.readFileSync(path.join(ROOT, 'db/migrations/084_test_domains.sql'), 'utf8'));
  await lite.exec(`
    INSERT INTO builder_workspaces VALUES ('d', NULL, 'domain', 'Tests', true);
    INSERT INTO builder_agents VALUES
      ('agent_bank', 'Bank', NULL, NULL, 'b3', 'b3', 'b2'), ('agent_quiet', 'quiet', NULL, NULL, 'q1', 'q1', 'q1'), ('agent_new', 'new', NULL, NULL, 'n1', 'n1', NULL),
      ('agent_crew', 'crew', NULL, NULL, 'c1', 'c1', 'c1'), ('agent_test', 'test', 'd', NULL, NULL, NULL, NULL), ('agent_old', 'old', NULL, now(), NULL, NULL, NULL);
    INSERT INTO builder_agent_versions VALUES ('b2', 'agent_bank', 2, '{"name":"Bank agent"}', now() - interval '9 days'), ('b3', 'agent_bank', 3, '{"name":"Bank agent"}', now()),
      ('q1', 'agent_quiet', 1, '{}', now() - interval '9 days'), ('n1', 'agent_new', 1, '{}', now()), ('c1', 'agent_crew', 1, '{}', now() - interval '1 day');
    INSERT INTO builder_crew_versions VALUES ('x1', 'x', 1), ('x2', 'x', 2), ('y1', 'y', 1), ('y2', 'y', 2);
    INSERT INTO builder_crews VALUES ('x', 'agent_crew', 'x2', 'x1'), ('y', 'agent_quiet', 'y2', NULL);
    INSERT INTO builder_write_log (at, method, path, status) VALUES
      (now() - interval '8 days', 'PUT', '/api/builder/agents/agent_bank/published', 200), (now() - interval '2 days', 'PUT', '/api/builder/agents/agent_bank/published', 200),
      (now() - interval '1 day', 'PUT', '/api/builder/agents/agent_bank/published', 500), (now() - interval '5 days', 'PUT', '/api/builder/agents/agent_crew/published', 200);
    INSERT INTO agents VALUES (1, 'bank'), (2, 'quiet');
    INSERT INTO conversations VALUES (1, 1, 'user', 'active', 'web', '{"kind":"live"}', now() - interval '3 hours'), (2, 1, 'user', 'active', 'whatsapp', '{"kind":"live"}', now() - interval '1 hour'),
      (3, 1, 'user', 'active', 'web', '{"kind":"builder-preview"}', now()), (4, 2, 'user', 'active', 'web', '{"kind":"simulation"}', now()), (5, 2, 'user', 'deleted', 'web', '{"kind":"live"}', now());
    INSERT INTO whatsapp_numbers VALUES ('n1', '+972 55-111-2222', 'agent_bank', 'x', now()), ('n2', '+972 55-333-4444', NULL, NULL, NULL);
    INSERT INTO whatsapp_phone_agents (phone_number_id, phone, agent_id) VALUES ('n1', '972501234567', 'agent_quiet'), ('n2', '972501234567', 'agent_bank');
    INSERT INTO manage_access (email, agent_id) VALUES ('boss@example.com', NULL), ('one@example.com', 'agent_quiet');`);

  const { overview } = require('../builder/services/agentsOverview');
  const read = async () => new Map((await overview()).agents.map(a => [a.slug, a]));

  await check('before migration 091: everything reads, the publish date is unknown', async () => {
    const bank = (await read()).get('Bank');
    assert.deepStrictEqual(bank.published, { version: 2, at: null });
  });
  const mig = require('../db/migrations/run-091-builder-publishes');
  await check('migration 091 twice: what is published now is dated from the last good Publish, never before its version', async () => {
    await mig.apply(t => lite.exec(t), { log() {} });
    await mig.apply(t => lite.exec(t), { log() {} });
    const { rows } = await query("SELECT agent_id, version_id, round(extract(epoch FROM now() - published_at) / 86400)::int AS days FROM builder_agent_publishes");
    assert.deepStrictEqual(rows, [{ agent_id: 'agent_bank', version_id: 'b2', days: 2 }]);
  });
  await check('one row per agent; archived and test agents are left out', async () => assert.deepStrictEqual([...(await read()).keys()].sort(), ['Bank', 'crew', 'new', 'quiet']));
  await check('published: which version, when; newer active version of the agent or of a published crew = unpublished changes', async () => {
    const a = await read();
    assert.strictEqual(a.get('Bank').published.version, 2);
    assert.ok(a.get('Bank').published.at);
    assert.deepStrictEqual(['Bank', 'crew', 'quiet', 'new'].map(s => a.get(s).unpublishedChanges), [true, true, false, false]);
    assert.strictEqual(a.get('new').published, null);
  });
  await check('WhatsApp: the number\'s default agent, and routed for certain people', async () => {
    const a = await read();
    assert.deepStrictEqual(a.get('Bank').whatsapp.map(n => [n.phone, n.isDefault, n.routedPhones]), [['+972 55-111-2222', true, []], ['+972 55-333-4444', false, ['972501234567']]]);
    assert.deepStrictEqual(a.get('quiet').whatsapp.map(n => [n.phoneNumberId, n.isDefault, n.routedPhones.length]), [['n1', false, 1]]);
    assert.deepStrictEqual(a.get('new').whatsapp, []);
  });
  await check('demo users counted; channels connected in practice; the last customer conversation and its channel', async () => {
    const a = await read();
    assert.deepStrictEqual(['Bank', 'quiet'].map(s => a.get(s).demoUsers), [2, 0]);
    assert.deepStrictEqual(['Bank', 'quiet'].map(s => a.get(s).channels), [['web', 'voice'], []]);
    assert.strictEqual(a.get('Bank').lastConversation.channel, 'whatsapp');
    assert.strictEqual(a.get('quiet').lastConversation, null);
  });
  await check('a part that fails is null, the rest shows', async () => {
    demoFails = true;
    const bank = (await read()).get('Bank');
    demoFails = false;
    assert.deepStrictEqual([bank.demoUsers, bank.whatsapp.length], [null, 2]);
  });

  const express = require('express');
  const log = console.log; console.log = () => {};
  const app = express(); app.use(express.json());
  app.use('/api/manage', require('../builder/routes/manageRoute'));
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  app.use('/api/builder', require('../builder/routes/projectsRoute'));
  console.log = log;
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;

  await check('Publish dates the version; unpublish dates nothing', async () => {
    const put = versionId => fetch(`${url}/api/builder/agents/agent_quiet/published`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ versionId }) });
    assert.strictEqual((await put('q1')).status, 200);
    assert.strictEqual((await put(null)).status, 200);
    assert.deepStrictEqual(moves.map(m => m.versionId), ['q1', null]);
    assert.ok((await read()).get('quiet').published.at);
    assert.strictEqual((await query("SELECT count(*)::int AS n FROM builder_agent_publishes WHERE agent_id = 'agent_quiet'")).rows[0].n, 1);
  });
  await check('the page\'s API: every-agent managers only', async () => {
    const ok = await fetch(`${url}/api/manage/agents-overview`);
    assert.deepStrictEqual([ok.status, (await ok.json()).agents.length], [200, 4]);
    me = { email: 'one@example.com' };
    const no = await fetch(`${url}/api/manage/agents-overview`);
    assert.deepStrictEqual([no.status, (await no.json()).code], [403, 'not_all']);
  });
  await check('MCP: the same in words; the entry page lists it', async () => {
    const text = await (await fetch(`${url}/builder/mcp/agents-overview`)).text();
    assert.ok(/## Bank agent — `Bank`/.test(text) && /v2, .*changes not published yet/.test(text) && /default agent of the number/.test(text)
      && /routed for 1 phone\(s\): 972501234567/.test(text) && /Demo users: 2/.test(text) && /site chat, voice/.test(text) && /\(whatsapp\)/.test(text), text);
    assert.ok((await (await fetch(`${url}/builder/mcp`)).text()).includes('/agents-overview'));
  });
  server.close();
  await lite.close();
  console.log(`\n${passed} passed, 0 failed`);
  process.exit(0);
})().catch(err => { console.error('\nFAILED', err); process.exit(1); });
