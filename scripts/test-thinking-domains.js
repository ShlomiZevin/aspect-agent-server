#!/usr/bin/env node
/**
 * The Thinking page's server side (#1073) — offline battery. The real SQL of
 * addonRunsStore.thinkingWriters on a throwaway Postgres inside this process
 * (PGlite), the memory GET and the MCP's /agents/<slug>/thinking mounted
 * alone. No live database, no model call.
 *
 *   node scripts/test-thinking-domains.js
 */
const path = require('path');
const assert = require('assert');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const stub = (rel, exports) => { const f = require.resolve(path.join(ROOT, rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };

let lite = null;
let broken = false;
stub('services/db.pg.js', {
  query: async (t, v) => lite.query(t, v || []),
  getDrizzle: () => {
    return { execute: async q => { if (broken) throw new Error('down'); const { sql, params } = dialect.sqlToQuery(q); return lite.query(sql, params); } };
  },
});
const { PgDialect } = require('drizzle-orm/pg-core');
const dialect = new PgDialect();

const thinker = (instanceId, name, domain, extra = {}) => ({ instanceId, pluginId: 'thinker', enabled: true, config: { name, domain }, ...extra });
const AGENT = {
  id: 'a', slug: 'demo', name: 'Demo', cortex: [thinker('t0', 'Selected', 'selected')],
  crews: [
    { id: 'c1', name: 'Recommendation', addons: [thinker('t1', 'Card fit', 'cardfit'), thinker('t2', 'Recommend', 'recommendation '), { instanceId: 'x', pluginId: 'talker', config: {} }] },
    { id: 'c2', name: 'Anchoring', addons: [thinker('t3', 'Card fit', 'cardfit'), thinker('t4', 'Decision', '', { enabled: false }), { instanceId: 'i1', pluginId: 'field-interviewer', enabled: true, config: {} }] },
    { id: 'c3', name: 'Goodbye', addons: [] },
  ],
};
stub('builder/services/builderProjects.js', { hydrateProject: async ({ agentSlug }) => ({ agents: agentSlug === 'demo' ? [AGENT] : agentSlug === 'plain' ? [{ slug: 'plain', name: 'Plain', cortex: [], crews: [] }] : [] }) });

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✓ ${name}`); };

(async () => {
  const PGlite = loadPglite();
  assert.ok(PGlite, 'PGlite not found (set PGLITE_PATH)');
  lite = new PGlite();
  await lite.exec(`
    CREATE TABLE addon_runs (id varchar(64) PRIMARY KEY, conversation_id int NOT NULL, message_id int, instance_id varchar(64) NOT NULL, plugin_id varchar(100) NOT NULL,
      status varchar(20) NOT NULL, started_at timestamp NOT NULL, ended_at timestamp, duration_ms int, run_data jsonb NOT NULL, created_at timestamp DEFAULT now());
    CREATE INDEX addon_runs_conversation_idx ON addon_runs (conversation_id);`);
  let n = 0;
  const run = (conv, instance, minute, writes, { plugin = 'thinker', status = 'success' } = {}) => lite.query(
    'INSERT INTO addon_runs (id, conversation_id, instance_id, plugin_id, status, started_at, ended_at, run_data) VALUES ($1,$2,$3,$4,$5,$6,$6,$7)',
    [`r${n++}`, conv, instance, plugin, status, `2026-12-01 10:${String(minute).padStart(2, '0')}:00`, JSON.stringify(writes === undefined ? {} : { memoryWrites: writes })]);
  const wrote = domain => [{ kind: 'thinking', domain, replace: true }, { kind: 'thinking', domain, field: 'a', value: 1 }];
  await run(1, 't1', 1, wrote('cardfit'));
  await run(1, 't3', 5, wrote('cardfit'));
  await run(1, 't1', 7, []);                                   // ran, its answer could not be read: wrote nothing
  await run(1, 't1', 8, wrote('cardfit'), { status: 'error' });
  await run(1, 't1', 9, undefined, { status: 'skipped' });
  await run(1, 'i1', 3, [{ domain: 'profile', field: 'age', value: 30 }, ...wrote('interview')], { plugin: 'field-interviewer' });
  await run(2, 't1', 20, wrote('cardfit'));                    // another conversation

  const { thinkingWriters } = require('../builder/runtime/addonRunsStore');
  await check('the last run that really wrote a domain is its writer; other conversations do not count', async () => {
    const w = await thinkingWriters(1);
    assert.deepStrictEqual(Object.fromEntries(Object.entries(w).map(([d, x]) => [d, x.instanceId])), { cardfit: 't3', interview: 'i1' });
    assert.strictEqual(new Date(w.cardfit.at).toISOString(), '2026-12-01T10:05:00.000Z');
    assert.strictEqual((await thinkingWriters(2)).cardfit.instanceId, 't1');
    assert.deepStrictEqual(await thinkingWriters(3), {});
  });
  await check('the read goes through the conversation index', async () => {
    await lite.exec("INSERT INTO addon_runs (id, conversation_id, instance_id, plugin_id, status, started_at, run_data) SELECT 'f' || g, 1000 + g, 'z', 'thinker', 'success', now(), '{}' FROM generate_series(1, 5000) g");
    await lite.exec('ANALYZE addon_runs');
    let q = null;
    const real = lite.query.bind(lite);
    lite.query = (t, v) => { q = [t, v]; return real(t, v); };
    await thinkingWriters(1);
    lite.query = real;
    const plan = (await lite.query(`EXPLAIN ${q[0].replace(/\$1/g, '1')}`)).rows.map(r => r['QUERY PLAN']).join('\n');
    assert.ok(plan.includes('addon_runs_conversation_idx'), plan);
  });

  // The two doors, alone.
  const memory = require('../builder/runtime/builderMemory');
  memory.loadMemory = async () => ({ memory: { _general: { age: 30 } }, thinking: { cardfit: { a: 1 } }, summary: {}, retrieval: {}, panels: {} });
  const app = express();
  app.use((req, _res, next) => { req.ownerRowId = 1; next(); });
  app.use('/api/agents', require('../builder/routes/runtimeRoute'));
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const at = p => fetch(`http://127.0.0.1:${srv.address().port}${p}`);

  await check('memory GET returns the writers', async () => {
    const body = await (await at('/api/agents/demo/conversations/1/memory?ownerUserId=u')).json();
    assert.strictEqual(body.thinkingWriters.cardfit.instanceId, 't3');
    assert.deepStrictEqual(body.thinking, { cardfit: { a: 1 } });
  });
  await check('memory GET answers as before when the writers cannot be read', async () => {
    broken = true;
    const res = await at('/api/agents/demo/conversations/1/memory?ownerUserId=u');
    broken = false;
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), { memory: { _general: { age: 30 } }, thinking: { cardfit: { a: 1 } }, summary: {}, retrieval: {}, panels: {} });
  });
  await check('MCP lists the domains per crew: order, trimmed key, default key, on/off, shared', async () => {
    const res = await at('/builder/mcp/agents/demo/thinking');
    const t = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(t.indexOf('## Every crew') < t.indexOf('## Recommendation') && t.indexOf('## Recommendation') < t.indexOf('## Anchoring'), t);
    assert.ok(!t.includes('Goodbye'));
    assert.ok(t.includes('- `recommendation` — Recommend · Thinker · on\n'), t);
    assert.strictEqual(t.split('- `cardfit` — Card fit · Thinker · on · shared').length, 3);
    assert.ok(t.includes('- `strategy` — Decision · Thinker · off'), t);
    assert.ok(t.includes('- `interview` — Field Interviewer · Field Interviewer · on'), t);
  });
  await check('MCP: an agent without thinking says so; an unknown agent is 404; the entry page names the address', async () => {
    assert.ok((await (await at('/builder/mcp/agents/plain/thinking')).text()).includes('(no thinking domains)'));
    assert.strictEqual((await at('/builder/mcp/agents/nope/thinking')).status, 404);
    assert.ok((await (await at('/builder/mcp')).text()).includes('/agents/<slug>/thinking`'));
  });

  srv.close();
  console.log(`\nALL PASS (${passed})`);
  process.exit(0);
})().catch(err => { console.error('\nFAILED:', err); process.exit(1); });
