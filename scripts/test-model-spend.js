#!/usr/bin/env node
/**
 * Model usage + real spend in the management center (task #1068 / #964) —
 * offline battery. No network (fetch is faked with the providers' real
 * answer shapes), no real database (the SQL runs on PGlite inside this
 * process), no model calls, no keys.
 *
 *   node scripts/test-model-spend.js
 *
 *   A. providerSpend: the Admin key comes from provider-config (a
 *      provider_config row beats the env file), never from the model key;
 *      no key → not_configured; 401 → refused (never cached)
 *   B. OpenAI: paging, USD per day / model / key / project, tokens per key,
 *      this environment's key recognised by its redacted hint
 *   C. Anthropic: cost amounts are CENTS → USD, input = uncached + cache
 *      writes + cache reads, no per-key USD, the default workspace
 *   D. modelSpend on PGlite: our estimate from llm_usage per provider × day ×
 *      model, Vertex calls kept apart, dated model ids joined, web search
 *      lines joined, the gap; the period checks
 *   E. llmUsageReport: the management center's 'from~to' period and the
 *      every-agent overview (names → agents, the rest in "other")
 *   F. the doors, mounted alone: /api/manage/billing and /model-usage are
 *      for an every-agent grant only
 */

const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

let E = null;
const dbPath = require.resolve(path.join(ROOT, 'services/db.pg'));
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: async (t, v) => { if (!E) throw new Error('no database in this battery'); return E.query(t, v); },
    getClient: async () => { throw new Error('no client connections in this battery'); },
    initialize: async () => {},
    getDrizzle: () => { throw new Error('no drizzle in this battery'); },
  },
};

// Keys: fakes only. The real env files are never read.
for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_ADMIN_API_KEY', 'ANTHROPIC_ADMIN_API_KEY', 'OPENAI_ORG_ID']) delete process.env[k];
const providerConfig = require(path.join(ROOT, 'services/provider-config.service'));
let DB_CONFIG = new Map();
providerConfig._ensureCache = async function () { this._cache = DB_CONFIG; this._cacheLoaded = true; };
const setConfig = (env, db = {}) => {
  for (const [k, v] of Object.entries(env)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
  DB_CONFIG = new Map(Object.entries(db));
  providerConfig.invalidateCache();
};

const providerSpend = require(path.join(ROOT, 'builder/services/providerSpend'));
const modelSpend = require(path.join(ROOT, 'builder/services/modelSpend'));
const llmUsage = require(path.join(ROOT, 'builder/services/llmUsageReport'));

// ─── The fake providers ───────────────────────────────────────────────
const OA_MODEL_KEY = 'sk-proj-AAAA1111222233334444zzQ9';
const AN_MODEL_KEY = 'sk-ant-api03-R2Dxxxxxxxxxxxxxxxxxxxx-igAA';
const calls = [];
let refuse = null;
const page = (data, next) => ({ object: 'page', data, has_more: !!next, next_page: next || null });
const unix = d => Date.parse(`${d}T00:00:00Z`) / 1000;

function openaiAnswer(u) {
  const p = u.pathname;
  const pg = u.searchParams.get('page');
  if (p.endsWith('/organization/costs')) {
    const day1 = { object: 'bucket', start_time: unix('2026-12-01'), end_time: unix('2026-12-02'), results: [
      { amount: { value: 1.5, currency: 'usd' }, api_key_id: 'key_env', line_item: 'gpt-5.5-2026-04-23, input', model: 'gpt-5.5-2026-04-23', project_id: 'proj_1', project_name: 'Lybi' },
      { amount: { value: 0.5, currency: 'usd' }, api_key_id: 'key_env', line_item: 'web search tool calls', model: null, project_id: 'proj_1', project_name: 'Lybi' },
    ] };
    const day2 = { object: 'bucket', start_time: unix('2026-12-02'), end_time: unix('2026-12-03'), results: [
      { amount: { value: 3, currency: 'usd' }, api_key_id: 'key_other', line_item: 'gpt-image-2.6-flare, output', model: 'gpt-image-2.6-flare', project_id: 'proj_1', project_name: 'Lybi' },
    ] };
    return pg ? page([day2]) : page([day1], 'p2'); // two pages
  }
  if (p.endsWith('/usage/completions')) {
    return page([{ start_time: unix('2026-12-01'), results: [
      { api_key_id: 'key_env', model: 'gpt-5.5-2026-04-23', input_tokens: 1000, output_tokens: 100, input_cached_tokens: 400, num_model_requests: 3 },
    ] }]);
  }
  if (p.endsWith('/usage/embeddings')) return page([{ start_time: unix('2026-12-01'), results: [{ api_key_id: 'key_env', model: 'text-embedding-3-small', input_tokens: 50, num_model_requests: 1 }] }]);
  if (p.endsWith('/organization/projects')) return { data: [{ id: 'proj_1', name: 'Lybi' }], has_more: false };
  if (p.endsWith('/projects/proj_1/api_keys')) {
    return { data: [
      { id: 'key_env', name: 'lybi-staging', redacted_value: 'sk-proj-****************************zzQ9' },
      { id: 'key_other', name: 'scripts', redacted_value: 'sk-proj-****************************ab12' },
    ], has_more: false };
  }
  throw new Error(`unexpected OpenAI call ${p}`);
}

function anthropicAnswer(u) {
  const p = u.pathname;
  if (p.endsWith('/cost_report')) {
    return { data: [{ starting_at: '2026-12-02T00:00:00Z', ending_at: '2026-12-03T00:00:00Z', results: [
      { currency: 'USD', amount: '767.808', workspace_id: null, description: 'Claude Sonnet 4.6 - Input Tokens', model: 'claude-sonnet-4-6', token_type: 'uncached_input_tokens' },
      { currency: 'USD', amount: '32.192', workspace_id: null, description: 'Claude Sonnet 4.6 - Output Tokens', model: 'claude-sonnet-4-6', token_type: 'output_tokens' },
    ] }], has_more: false, next_page: null };
  }
  if (p.endsWith('/usage_report/messages')) {
    return { data: [{ starting_at: '2026-12-02T00:00:00Z', results: [
      { uncached_input_tokens: 2000, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 20 }, cache_read_input_tokens: 300, output_tokens: 70, api_key_id: 'apikey_env', workspace_id: null, model: 'claude-sonnet-4-6' },
    ] }], has_more: false };
  }
  if (p.endsWith('/organizations/api_keys')) return { data: [{ id: 'apikey_env', name: 'lybi-staging', partial_key_hint: 'sk-ant-api03-R2D...igAA' }], has_more: false };
  if (p.endsWith('/organizations/workspaces')) return { data: [], has_more: false };
  throw new Error(`unexpected Anthropic call ${p}`);
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const auth = init.headers?.Authorization || init.headers?.['x-api-key'] || null;
  calls.push({ host: u.host, path: u.pathname, auth, query: u.search });
  if (refuse && u.host.includes(refuse)) return new Response(JSON.stringify({ error: { message: 'invalid admin key' } }), { status: 401 });
  const body = u.host === 'api.openai.com' ? openaiAnswer(u) : anthropicAnswer(u);
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

// ─── Runner ───────────────────────────────────────────────────────────
let passed = 0; let failed = 0;
const steps = [];
const check = (name, fn) => steps.push({ name, fn });
const section = t => steps.push({ section: t });
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} ≠ ${b}`);
const RANGE = { fromDay: '2026-12-01', toDay: '2026-12-03' };
const fresh = () => { providerSpend._internal.clearCache(); calls.length = 0; refuse = null; };

// ─── A ────────────────────────────────────────────────────────────────
section('A. which Admin key, and the states');

check('no Admin key → not_configured, and no call goes out', async () => {
  fresh();
  setConfig({ OPENAI_API_KEY: OA_MODEL_KEY, OPENAI_ADMIN_API_KEY: null });
  const r = await providerSpend.providerSpend('openai', RANGE);
  assert.strictEqual(r.status, 'not_configured');
  assert.strictEqual(r.envName, 'OPENAI_ADMIN_API_KEY');
  assert.strictEqual(calls.length, 0, 'the model key must never be used to read the organization');
});

check('a provider_config row beats the env file\'s Admin key', async () => {
  fresh();
  setConfig({ OPENAI_API_KEY: OA_MODEL_KEY, OPENAI_ADMIN_API_KEY: 'sk-admin-from-env' }, { openai_admin_api_key: 'sk-admin-from-db' });
  const r = await providerSpend.providerSpend('openai', RANGE);
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.keySource, 'db');
  assert.ok(calls.length && calls.every(c => c.auth === 'Bearer sk-admin-from-db'), 'every call sends the provider_config key');
});

check('a refused Admin key → refused, with the provider\'s words, and not cached', async () => {
  fresh();
  setConfig({ ANTHROPIC_API_KEY: AN_MODEL_KEY, ANTHROPIC_ADMIN_API_KEY: 'sk-ant-admin-x' });
  refuse = 'anthropic';
  const r = await providerSpend.providerSpend('anthropic', RANGE);
  assert.strictEqual(r.status, 'refused');
  assert.match(r.error, /invalid admin key/);
  refuse = null;
  const again = await providerSpend.providerSpend('anthropic', RANGE);
  assert.strictEqual(again.status, 'ok', 'a fixed key shows at once');
});

check('keyStatus says where each key comes from, never the value', async () => {
  setConfig({ OPENAI_ADMIN_API_KEY: 'sk-admin-from-env', ANTHROPIC_ADMIN_API_KEY: null });
  const s = await providerSpend.keyStatus();
  assert.deepStrictEqual(s.openai, { configured: true, source: 'env', envName: 'OPENAI_ADMIN_API_KEY' });
  assert.deepStrictEqual(s.anthropic, { configured: false, source: null, envName: 'ANTHROPIC_ADMIN_API_KEY' });
  assert.ok(!JSON.stringify(s).includes('sk-'));
});

check('hintMatches: start and end must both match, and mean something', () => {
  const { hintMatches } = providerSpend._internal;
  assert.ok(hintMatches('sk-proj-****zzQ9', OA_MODEL_KEY));
  assert.ok(!hintMatches('sk-proj-****zzQ8', OA_MODEL_KEY));
  assert.ok(hintMatches('sk-ant-api03-R2D...igAA', AN_MODEL_KEY));
  assert.ok(!hintMatches('sk...A', 'sk-xxA'), 'too short to tell');
  assert.ok(!hintMatches(null, OA_MODEL_KEY) && !hintMatches('sk-proj-****zzQ9', null));
});

// ─── B ────────────────────────────────────────────────────────────────
section('B. OpenAI');

check('both cost pages read; USD per day, model, key and project', async () => {
  fresh();
  setConfig({ OPENAI_API_KEY: OA_MODEL_KEY, OPENAI_ADMIN_API_KEY: 'sk-admin' });
  const r = await providerSpend.providerSpend('openai', RANGE);
  near(r.total, 5, 'total');
  assert.strictEqual(calls.filter(c => c.path.endsWith('/costs')).length, 2, 'two pages');
  assert.ok(calls.find(c => c.path.endsWith('/costs')).query.includes('end_time=' + unix('2026-12-04')), 'the last day is included');
  assert.deepStrictEqual(r.byDay, [{ day: '2026-12-01', usd: 2 }, { day: '2026-12-02', usd: 3 }]);
  near(r.byModel.find(m => m.model === 'gpt-5.5-2026-04-23').usd, 1.5, 'model');
  assert.ok(r.byModel.find(m => m.model === 'web search tool calls'), 'a line with no model keeps its line item');
  assert.deepStrictEqual(r.projects, [{ id: 'proj_1', name: 'Lybi', usd: 5 }]);
});

check('tokens per key; this environment\'s key is the one the server sends', async () => {
  const r = await providerSpend.providerSpend('openai', RANGE);
  const env = r.byKey.find(k => k.id === 'key_env');
  assert.ok(env.thisEnvironment && !r.byKey.find(k => k.id === 'key_other').thisEnvironment);
  assert.strictEqual(env.name, 'lybi-staging');
  near(env.usd, 2, 'key USD');
  assert.deepStrictEqual([env.input, env.output, env.cachedInput, env.requests], [1050, 100, 400, 4]);
  assert.strictEqual(r.keyCostKnown, true);
});

// ─── C ────────────────────────────────────────────────────────────────
section('C. Anthropic');

check('cost amounts are cents → USD; input counts cache writes and reads', async () => {
  fresh();
  setConfig({ ANTHROPIC_API_KEY: AN_MODEL_KEY, ANTHROPIC_ADMIN_API_KEY: 'sk-ant-admin' });
  const r = await providerSpend.providerSpend('anthropic', RANGE);
  near(r.total, 8, 'total (800 cents)');
  assert.ok(calls.every(c => c.auth === 'sk-ant-admin'));
  assert.ok(calls.find(c => c.path.endsWith('/cost_report')).query.includes('ending_at=2026-12-04T00:00:00Z'));
  const k = r.byKey[0];
  assert.ok(k.thisEnvironment);
  assert.deepStrictEqual([k.input, k.output, k.cachedInput, k.usd], [2330, 70, 300, null]);
  assert.strictEqual(r.keyCostKnown, false);
  assert.deepStrictEqual(r.projects, [{ id: null, name: 'Default', usd: 8 }]);
});

// ─── D ────────────────────────────────────────────────────────────────
section('D. modelSpend — our estimate next to the bill (PGlite)');

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

check('PGlite with llm_usage as the platform has it', async () => {
  const PGlite = loadPglite();
  assert.ok(PGlite, 'PGlite not found (set PGLITE_PATH)');
  const lite = new PGlite();
  E = { query: async (t, v) => { const r = await lite.query(t, v || []); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; }, lite };
  await lite.exec(`SET TIME ZONE 'UTC';
    CREATE TABLE llm_usage (id serial PRIMARY KEY, agent_name varchar(100), crew_member varchar(100), process varchar(50) NOT NULL,
      model varchar(100) NOT NULL, provider varchar(50) NOT NULL, input_tokens integer DEFAULT 0, output_tokens integer DEFAULT 0,
      duration_ms integer, conversation_id varchar(255), user_id varchar(255), created_at timestamp DEFAULT now() NOT NULL);
    INSERT INTO llm_usage (agent_name, process, model, provider, input_tokens, output_tokens, conversation_id, created_at) VALUES
      ('Bank Agent', 'talker', 'gpt-5.5', 'openai', 100000, 10000, '11', '2026-12-01 10:00'),
      ('bank-agent', 'thinker', 'claude-sonnet-4-6', 'anthropic', 200000, 5000, '11', '2026-12-02 23:59'),
      ('Bank Agent', 'thinker', 'claude-sonnet-4-6', 'anthropic@vertex', 50000, 1000, '12', '2026-12-02 12:00'),
      ('Health', 'talker', 'web-search-openai', 'openai', 0, 3, '20', '2026-12-01 09:00'),
      ('Alfred', 'alfred', 'mystery-model', 'openai', 10, 10, NULL, '2026-12-03 08:00'),
      ('Bank Agent', 'talker', 'gpt-5.5', 'openai', 999999, 999999, '13', '2026-12-04 00:00');`);
});

check('per provider: actual vs estimate, Vertex apart, the gap', async () => {
  fresh();
  setConfig({ OPENAI_API_KEY: OA_MODEL_KEY, OPENAI_ADMIN_API_KEY: 'sk-admin', ANTHROPIC_API_KEY: AN_MODEL_KEY, ANTHROPIC_ADMIN_API_KEY: 'sk-ant-admin' }, {});
  const r = await modelSpend.report(RANGE);
  const models = require(path.join(ROOT, 'services/models.service'));
  const oa = r.providers.find(p => p.provider === 'openai');
  const an = r.providers.find(p => p.provider === 'anthropic');
  const oaEst = models.costOf('gpt-5.5', 100000, 10000) + models.costOf('web-search-openai', 0, 3);
  near(oa.estimate, oaEst, 'OpenAI estimate (the 12-04 call is outside the period)');
  assert.strictEqual(oa.unpriced, 1, 'the unknown model is counted, not priced');
  near(oa.actual, 5, 'OpenAI actual');
  near(oa.gap, 5 - oaEst, 'gap');
  near(an.estimate, models.costOf('claude-sonnet-4-6', 200000, 5000), 'Anthropic estimate (23:59 UTC is still that day)');
  near(an.vertexEstimate, models.costOf('claude-sonnet-4-6', 50000, 1000), 'Vertex kept apart');
  assert.strictEqual(an.vertexCalls, 1);
  near(r.totals.actual, 13, 'total actual');
  assert.strictEqual(r.totals.providersWithActual, 2);
  assert.strictEqual(oa.byDay.length, 3, 'every day of the period, filled');
});

check('models joined: dated ids, the web-search line', async () => {
  const r = await modelSpend.report(RANGE);
  const oa = r.providers.find(p => p.provider === 'openai');
  const g = oa.byModel.find(m => m.model === 'gpt-5.5');
  assert.ok(g && g.actual === 1.5 && g.estimate > 0, 'gpt-5.5-2026-04-23 is our gpt-5.5');
  const w = oa.byModel.find(m => m.model === 'web-search-openai');
  assert.ok(w && w.actual === 0.5 && w.estimate > 0, 'web search tool calls = our web-search row');
  assert.ok(!oa.byModel.find(m => m.model === 'web search tool calls'));
});

check('this environment\'s key carries our tokens and estimate', async () => {
  const r = await modelSpend.report(RANGE);
  const k = r.providers.find(p => p.provider === 'openai').byKey[0];
  assert.ok(k.thisEnvironment, 'listed first');
  assert.strictEqual(k.ourInput, 100010);
  assert.ok(k.estimate > 0 && k.gap != null);
  const other = r.providers.find(p => p.provider === 'openai').byKey.find(x => !x.thisEnvironment);
  assert.ok(other.estimate === undefined, 'another key has no estimate of ours');
});

check('a provider with no Admin key: estimate only, left out of the gap', async () => {
  fresh();
  setConfig({ ANTHROPIC_ADMIN_API_KEY: null });
  const r = await modelSpend.report(RANGE);
  const an = r.providers.find(p => p.provider === 'anthropic');
  assert.strictEqual(an.status, 'not_configured');
  assert.strictEqual(an.actual, null);
  assert.ok(an.estimate > 0);
  assert.strictEqual(r.totals.providersWithActual, 1);
  near(r.totals.gap, 5 - r.providers[0].estimate, 'the gap only over OpenAI');
});

check('the period: default this month, checks, today clamps', () => {
  const { periodOf } = modelSpend._internal;
  const today = new Date().toISOString().slice(0, 10);
  assert.deepStrictEqual(periodOf({}), { fromDay: `${today.slice(0, 8)}01`, toDay: today });
  assert.throws(() => periodOf({ fromDay: '2026-12-05', toDay: '2026-12-01' }), /after/);
  assert.throws(() => periodOf({ fromDay: '2026-01-01', toDay: '2026-12-01' }), /at most/);
  assert.throws(() => periodOf({ fromDay: 'x', toDay: today }), /YYYY-MM-DD/);
  assert.strictEqual(periodOf({ fromDay: today, toDay: '2999-01-01' }).toDay, today);
});

// ─── E ────────────────────────────────────────────────────────────────
section('E. llmUsageReport — the from~to period and the overview');

check('a from~to period is accepted and filters by local day', async () => {
  assert.strictEqual(llmUsage._internal.normalizePeriod('2026-12-01~2026-12-02'), '2026-12-01~2026-12-02');
  assert.strictEqual(llmUsage._internal.normalizePeriod('2026-12-01~bad'), '30d');
  const o = await llmUsage.overview({ period: '2026-12-01~2026-12-02', agents: [] });
  // Israel time: 2026-12-02 23:59 UTC is already 12-03 there.
  assert.strictEqual(o.summary.calls, 2, JSON.stringify(o.summary));
});

check('overview: names and slugs → agents, the rest in "other"', async () => {
  const o = await llmUsage.overview({ period: '2026-12-01~2026-12-04', agents: [{ slug: 'bank-agent', name: 'Bank Agent' }, { slug: 'health', name: 'Health' }, { slug: 'idle', name: 'Idle' }] });
  const bank = o.agents.find(a => a.slug === 'bank-agent');
  assert.strictEqual(bank.calls, 4, 'name + slug rows together');
  assert.strictEqual(bank.conversations, 3);
  const health = o.agents.find(a => a.slug === 'health');
  assert.deepStrictEqual([health.calls, health.searches], [0, 3]);
  assert.ok(!o.agents.find(a => a.slug === 'idle'), 'an agent with no calls is left out');
  assert.deepStrictEqual(o.other.names, ['Alfred']);
  assert.strictEqual(o.other.unpriced, 1);
  assert.strictEqual(o.summary.calls, 5);
});

// ─── F ────────────────────────────────────────────────────────────────
section('F. the doors (manageRoute mounted alone)');

check('billing + every-agent usage refuse a per-agent grant; billing answers an every-agent one', async () => {
  const express = require('express');
  const manageSession = require(path.join(ROOT, 'builder/services/manageSession'));
  const manageAccess = require(path.join(ROOT, 'builder/services/manageAccess'));
  manageSession.fromRequest = req => req.headers.authorization || null;
  manageSession.verify = async t => (t ? { email: `${t}@lybi.ai` } : null);
  manageAccess.grantsFor = async email => (email.startsWith('all') ? { all: true, agentIds: [] } : { all: false, agentIds: [1] });
  manageAccess.agentsFor = async () => [{ slug: 'bank-agent', name: 'Bank Agent' }];
  const app = express();
  app.use('/api/manage', require(path.join(ROOT, 'builder/routes/manageRoute')));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/manage`;
  try {
    for (const p of ['/billing?from=2026-12-01&to=2026-12-03', '/model-usage?range=week']) {
      const r = await realFetch(base + p, { headers: { authorization: 'some' } });
      assert.strictEqual(r.status, 403, p);
      assert.strictEqual((await r.json()).code, 'not_all');
    }
    fresh();
    setConfig({ OPENAI_ADMIN_API_KEY: 'sk-admin', ANTHROPIC_ADMIN_API_KEY: 'sk-ant-admin' });
    const ok = await realFetch(`${base}/billing?from=2026-12-01&to=2026-12-03`, { headers: { authorization: 'all' } });
    assert.strictEqual(ok.status, 200);
    const body = await ok.json();
    assert.deepStrictEqual([body.fromDay, body.toDay, body.providers.length], ['2026-12-01', '2026-12-03', 2]);
    assert.ok(!JSON.stringify(body).includes('sk-admin'), 'no key in the answer');
    const bad = await realFetch(`${base}/billing?from=2026-12-05&to=2026-12-01`, { headers: { authorization: 'all' } });
    assert.strictEqual(bad.status, 400);
    const usage = await realFetch(`${base}/model-usage?from=2026-12-01&to=2026-12-04`, { headers: { authorization: 'all' } });
    assert.strictEqual(usage.status, 200);
    assert.strictEqual((await usage.json()).agents[0].slug, 'bank-agent');
  } finally {
    server.close();
  }
});

(async () => {
  for (const st of steps) {
    if (st.section) { console.log(`\n${st.section}`); continue; }
    try { await st.fn(); passed++; console.log(`  ✓ ${st.name}`); } catch (e) { failed++; console.log(`  ✗ ${st.name}\n      ${String(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
