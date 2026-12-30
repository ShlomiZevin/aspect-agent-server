#!/usr/bin/env node
/**
 * Battery for the personal OpenAI keys of the Builder MCP
 * (`POST /builder/mcp/openai-key { name }`, builder/services/personalOpenAIKey.js).
 *
 *   node scripts/test-personal-openai-key.js           offline: no .env, no database, a fake OpenAI
 *   node scripts/test-personal-openai-key.js --live    + once against the REAL OpenAI with the keys of
 *                                                      .env.production.staging: make both keys, call
 *                                                      /v1/models with the project key and the costs
 *                                                      report with the admin key, issue again (the first
 *                                                      ones stop), revoke. Every key it made is revoked
 *                                                      in `finally`. No key is ever printed.
 *
 * The door is mounted alone; the database is a stand-in that knows only
 * `manage_access` (who is on the Lybi team) and an empty provider_config.
 *
 *   A. who gets keys: no personal link / not the Lybi team → 403, OpenAI never called; no name → 400
 *   B. the Lybi team: a project key (service account in the project of this
 *      environment's own key) + an admin key, both "<name> [personal <email>]";
 *      once, no-store; never logged
 *   C. again: the new keys are made FIRST, then the old ones revoked; other
 *      people's keys and the server's own Admin key untouched
 *   D. failures: admin key refused (the new project key is undone, the old
 *      keys stay), no Admin key on the server
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
process.env.DB_HOST = '127.0.0.255';
delete process.env.DATABASE_URL;
delete process.env.LYBI_ACCESS;
delete process.env.K_SERVICE;

const path = require('path');
const fs = require('fs');
const express = require('express');
const SERVER = path.join(__dirname, '..');
const LIVE = process.argv.includes('--live');

let fails = 0; let passes = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra ? ` — ${extra}` : ''}`);
  if (cond) passes++; else fails++;
}
const section = t => console.log(`\n── ${t} ──`);

// ─── The stand-in database ────────────────────────────────────────
const TEAM = new Map([['boss@lybi.ai', [null]], ['zz-battery@lybi.ai', [null]], ['bank@bank.example', ['agent_x']]]);
const dbStub = {
  query: async (sql, params) => {
    if (/FROM manage_access WHERE email/.test(sql)) return { rows: (TEAM.get(params[0]) || []).map(a => ({ agent_id: a })) };
    throw new Error(`unexpected query in this battery: ${String(sql).slice(0, 80)}`);
  },
  getDrizzle: () => ({ select: () => ({ from: async () => [] }) }),
  getClient: async () => { throw new Error('no client in this battery'); },
  initialize: async () => {},
};
const dbFile = require.resolve(path.join(SERVER, 'services/db.pg.js'));
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: dbStub };

// ─── Everything printed, to prove no key is ───────────────────────
const printed = [];
for (const m of ['log', 'warn', 'error', 'info']) {
  const real = console[m].bind(console);
  console[m] = (...a) => { printed.push(a.map(String).join(' ')); real(...a); };
}

// ─── A fake OpenAI organization ───────────────────────────────────
const realFetch = globalThis.fetch;
const MODEL_KEY = 'sk-proj-THISENVIRONMENTSKEY0123456789abcdWXYZ';
const SERVER_ADMIN = 'sk-admin-fakeSERVERadminKEY99';
const fake = {
  on: true,
  refuseAdmin: false,
  calls: [],
  projects: [{ id: 'proj_other', name: 'Other', status: 'active' }, { id: 'proj_lybi', name: 'Lybi', status: 'active' }, { id: 'proj_old', name: 'Old', status: 'archived' }],
  apiKeys: { proj_other: [{ redacted_value: 'sk-proj-****zzzz' }], proj_lybi: [{ redacted_value: 'sk-proj-*****WXYZ' }], proj_old: [] },
  sa: {
    proj_other: [{ id: 'sa_other_boss', name: 'Boss [personal boss@lybi.ai]' }],
    proj_lybi: [{ id: 'sa_hila', name: 'Hila [personal hila@lybi.ai]' }, { id: 'sa_lookalike', name: 'Boss (boss@lybi.ai)' }],
    proj_old: [],
  },
  // The server's own admin key carries the person's mark on purpose: it must still never go.
  admins: [{ id: 'ak_server', name: 'server [personal boss@lybi.ai]', redacted_value: 'sk-admin-fak...Y99' }, { id: 'ak_hila', name: 'Hila [personal hila@lybi.ai]', redacted_value: 'sk-admin-hhh...hhh' },
    // The real list also holds the organization's PROJECT keys (sk-proj-…): never deleted through it.
    { id: 'key_projlike', name: 'Boss [personal boss@lybi.ai]', redacted_value: 'sk-proj-****pppp' }],
  stale: [], // ids still listed after their delete (the real API does that for a while) — DELETE answers 404
  n: 0,
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (!u.startsWith('https://api.openai.com/') || !fake.on) return realFetch(url, opts);
  const method = opts.method || 'GET';
  const p = new URL(u).pathname;
  fake.calls.push(`${method} ${p}`);
  if ((opts.headers?.Authorization || '') !== `Bearer ${SERVER_ADMIN}`) return json(401, { error: { message: 'bad admin key' } });
  let m;
  if (method === 'GET' && p === '/v1/organization/projects') return json(200, { data: fake.projects, has_more: false });
  if (method === 'GET' && (m = p.match(/^\/v1\/organization\/projects\/([^/]+)\/api_keys$/))) return json(200, { data: fake.apiKeys[m[1]] || [], has_more: false });
  if ((m = p.match(/^\/v1\/organization\/projects\/([^/]+)\/service_accounts$/))) {
    if (method === 'GET') return json(200, { data: [...(fake.sa[m[1]] || []), ...fake.stale.filter(id => m[1] === 'proj_lybi').map(id => ({ id, name: 'Boss [personal boss@lybi.ai]' }))], has_more: false });
    if (method === 'POST') {
      const id = `sa_new_${++fake.n}`;
      fake.sa[m[1]].push({ id, name: JSON.parse(opts.body).name });
      return json(200, { id, name: JSON.parse(opts.body).name, role: 'member', api_key: { value: `sk-svcacct-FAKEKEY${fake.n}xxxxxxxxxxxxxxxx`, id: `key_${fake.n}` } });
    }
  }
  if (method === 'DELETE' && (m = p.match(/^\/v1\/organization\/projects\/([^/]+)\/service_accounts\/([^/]+)$/))) {
    if (fake.stale.includes(m[2])) return json(404, { error: { message: 'No such service account' } });
    fake.sa[m[1]] = fake.sa[m[1]].filter(s => s.id !== m[2]);
    return json(200, { deleted: true });
  }
  if (p === '/v1/organization/admin_api_keys') {
    if (method === 'GET') return json(200, { data: fake.admins, has_more: false });
    if (method === 'POST') {
      if (fake.refuseAdmin) return json(400, { error: { message: 'admin keys are off for this organization' } });
      const id = `ak_new_${++fake.n}`;
      fake.admins.push({ id, name: JSON.parse(opts.body).name, redacted_value: 'sk-admin-new...new' });
      return json(200, { id, name: JSON.parse(opts.body).name, value: `sk-admin-FAKEADMIN${fake.n}yyyyyyyyyyyyyy` });
    }
  }
  if (method === 'DELETE' && (m = p.match(/^\/v1\/organization\/admin_api_keys\/([^/]+)$/))) {
    fake.admins = fake.admins.filter(k => k.id !== m[1]);
    return json(200, { deleted: true });
  }
  return json(404, { error: { message: `fake: no ${method} ${p}` } });
};

// ─── The door, alone ──────────────────────────────────────────────
const as = { owner: null };
const app = express();
app.use(express.json());
app.use((req, _res, next) => { if (as.owner) req.access = { principal: { kind: 'mcp', email: as.owner, name: as.owner, keyId: 'k1' } }; next(); });
app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
const providerConfig = require('../services/provider-config.service');
const svc = require('../builder/services/personalOpenAIKey');

const theirs = (list, email) => list.filter(s => s.name.endsWith(`[personal ${email}]`)).map(s => s.id);

async function main() {
  const srv = app.listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/builder/mcp`;
  const post = async body => {
    const r = await realFetch(`${base}/openai-key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, cache: r.headers.get('cache-control') || '', type: r.headers.get('content-type') || '', text: await r.text() };
  };
  const keysOf = t => ({
    key: (t.match(/^OPENAI_API_KEY[^\n]*\n(sk-\S+)$/m) || [])[1] || null,
    admin: (t.match(/^OPENAI_ADMIN_KEY[^\n]*\n(sk-\S+)$/m) || [])[1] || null,
  });
  const setKeys = (admin, model) => {
    process.env.OPENAI_ADMIN_API_KEY = admin; process.env.OPENAI_API_KEY = model;
    providerConfig.invalidateCache();
  };
  const seen = [];

  try {
    section('the entry page');
    const doc = await (await realFetch(`${base}`)).text();
    check('teaches the call with a name, asking for it, both keys, read-only use, costs and limits',
      doc.includes(`POST ${base}/openai-key { "name": "<what to call the key>" }`) && /ask the person first/.test(doc)
      && /OPENAI_API_KEY/.test(doc) && /OPENAI_ADMIN_KEY/.test(doc) && /use it only to\s+read/.test(doc)
      && /never print them again/.test(doc) && /organization\/costs/.test(doc) && /keep to it/.test(doc));

    setKeys(SERVER_ADMIN, MODEL_KEY);

    section('A. who gets keys');
    as.owner = null;
    let r = await post({ name: 'Boss' });
    check('no personal link → 403 with a sentence, OpenAI never called', r.status === 403 && /Lybi team/.test(r.text) && !fake.calls.length, r.text);
    as.owner = 'bank@bank.example';
    r = await post({ name: 'Bank' });
    check('a personal link of someone not on the Lybi team → 403, OpenAI never called', r.status === 403 && /bank@bank\.example is not one/.test(r.text) && !fake.calls.length, r.text);
    as.owner = 'nobody@lybi.ai';
    r = await post({ name: 'Nobody' });
    check('a personal link with no grant at all → 403', r.status === 403 && !fake.calls.length);
    as.owner = 'boss@lybi.ai';
    r = await post({});
    check('the Lybi team without a name → 400 "ask the person first", OpenAI never called', r.status === 400 && /ask the person first/.test(r.text) && !fake.calls.length, r.text);
    r = await post({ name: 'x'.repeat(51) });
    check('a name over 50 characters → 400', r.status === 400 && !fake.calls.length);
    r = await post({ name: 'Boss [personal hila@lybi.ai]' });
    check('a name that fakes someone else\'s mark → 400', r.status === 400 && !fake.calls.length);

    section('B. the Lybi team');
    r = await post({ name: '  Boss   laptop ' });
    const k1 = keysOf(r.text);
    seen.push(k1.key, k1.admin);
    check('200, text/plain, Cache-Control: no-store', r.status === 200 && /text\/plain/.test(r.type) && /no-store/.test(r.cache), `${r.status} ${r.cache} ${r.text.slice(0, 200)}`);
    check('both keys in the answer, each once', !!k1.key && !!k1.admin && /^sk-svcacct/.test(k1.key) && /^sk-admin/.test(k1.admin) && r.text.split(k1.key).length === 2 && r.text.split(k1.admin).length === 2);
    check('the project key: a service account "Boss laptop [personal boss@lybi.ai]" in the project of THIS environment\'s key',
      fake.sa.proj_lybi.some(s => s.name === 'Boss laptop [personal boss@lybi.ai]') && fake.sa.proj_other.length === 1 && !fake.calls.some(c => c.includes('proj_old')));
    check('the admin key: an organization admin key with the same name', fake.admins.some(k => k.name === 'Boss laptop [personal boss@lybi.ai]'));
    check('the answer says what to do: env variables, never git, never print, read-only admin use, costs and limits',
      /OPENAI_API_KEY and OPENAI_ADMIN_KEY/.test(r.text) && /never print them again/.test(r.text) && /ONLY to read/.test(r.text) && /v1\/models/.test(r.text) && /stop and ask before going over/.test(r.text) && /project "Lybi"/.test(r.text));
    check('first keys: no "previous keys" line', !/previous keys/.test(r.text));

    section('C. again');
    fake.calls = [];
    r = await post({ name: 'Boss' });
    const k2 = keysOf(r.text);
    seen.push(k2.key, k2.admin);
    const writes = fake.calls.filter(c => !c.startsWith('GET'));
    check('new keys, different from the first', r.status === 200 && !!k2.key && k2.key !== k1.key && k2.admin !== k1.admin);
    check('made FIRST, then the old ones revoked', writes.length === 4 && writes[0].startsWith('POST') && writes[1].startsWith('POST')
      && writes.slice(2).join() === 'DELETE /v1/organization/projects/proj_lybi/service_accounts/sa_new_1,DELETE /v1/organization/admin_api_keys/ak_new_2', writes.join(', '));
    check('only the new ones of theirs are left', JSON.stringify(theirs(fake.sa.proj_lybi, 'boss@lybi.ai')) === '["sa_new_3"]'
      && JSON.stringify(theirs(fake.admins, 'boss@lybi.ai')) === '["ak_server","key_projlike","ak_new_4"]');
    check('says the previous keys are revoked', /previous keys are revoked/.test(r.text));
    check('untouched: Hila\'s keys, a look-alike name, the same person in another project, the server\'s own Admin key',
      fake.sa.proj_lybi.some(s => s.id === 'sa_hila') && fake.sa.proj_lybi.some(s => s.id === 'sa_lookalike') && fake.sa.proj_other.some(s => s.id === 'sa_other_boss')
      && fake.admins.some(k => k.id === 'ak_hila') && fake.admins.some(k => k.id === 'ak_server') && fake.admins.some(k => k.id === 'key_projlike'));
    check('the project is looked up once per process', !fake.calls.includes('GET /v1/organization/projects'));

    section('D. failures');
    fake.refuseAdmin = true;
    const saBefore = fake.sa.proj_lybi.length;
    r = await post({ name: 'Boss' });
    check('OpenAI refuses the admin key → 502 with its reason, no key in the answer', r.status === 502 && /admin keys are off/.test(r.text) && !/sk-/.test(r.text), r.text);
    check('…the new project key is undone and the current keys stay', fake.sa.proj_lybi.length === saBefore && fake.sa.proj_lybi.some(s => s.id === 'sa_new_3') && fake.admins.some(k => k.id === 'ak_new_4'));
    fake.refuseAdmin = false;
    setKeys('', MODEL_KEY);
    r = await post({ name: 'Boss' });
    check('no Admin key on the server → 503 naming OPENAI_ADMIN_API_KEY', r.status === 503 && /OPENAI_ADMIN_API_KEY/.test(r.text), r.text);
    setKeys(SERVER_ADMIN, MODEL_KEY);
    fake.stale.push('sa_deleted_moments_ago');
    const gone = await svc.revokeAll('boss@lybi.ai');
    check('revokeAll: both of theirs go, never the server\'s own; a key still listed after its delete (404) is neither revoked nor a failure', gone.revoked === 2 && gone.notRevoked === 0 && fake.admins.some(k => k.id === 'ak_server') && !theirs(fake.sa.proj_lybi, 'boss@lybi.ai').length, JSON.stringify(gone));

    check('no key was ever printed', !seen.some(k => printed.some(l => l.includes(k))) && !printed.some(l => /sk-svcacct|sk-admin-/.test(l)));

    if (LIVE) await live();
  } finally {
    srv.close();
  }
  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
}

// ─── Once against the real OpenAI ─────────────────────────────────
async function live() {
  section('live: the real OpenAI (.env.production.staging)');
  const env = require('dotenv').parse(fs.readFileSync(path.join(SERVER, '.env.production.staging')));
  if (!env.OPENAI_ADMIN_API_KEY || !env.OPENAI_API_KEY) { check('staging has an OpenAI Admin key and a model key', false); return; }
  fake.on = false;
  process.env.OPENAI_ADMIN_API_KEY = env.OPENAI_ADMIN_API_KEY; process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
  providerConfig.invalidateCache();
  svc._internal.resetProject();
  const status = async (url, key) => (await realFetch(url, { headers: { Authorization: `Bearer ${key}` } })).status;
  const models = key => status('https://api.openai.com/v1/models', key);
  const costs = key => status(`https://api.openai.com/v1/organization/costs?start_time=${Math.floor(Date.now() / 1000) - 86400}&limit=1`, key);
  const stops = async (fn, key) => { for (let i = 0; i < 10; i++) { if ((await fn(key)) === 401) return true; await new Promise(r => setTimeout(r, 3000)); } return false; };
  const who = 'zz-battery@lybi.ai';
  const secret = [];
  try {
    const a = await svc.issue(who, 'Lybi battery');
    secret.push(a.key, a.adminKey);
    console.log(`(project: "${a.project.name}")`);
    check('real keys are made', /^sk-/.test(a.key) && /^sk-admin-/.test(a.adminKey) && a.name === `Lybi battery [personal ${who}]`);
    check('…the project key works: GET /v1/models = 200', (await models(a.key)) === 200);
    check('…the admin key reads the costs report: 200', (await costs(a.adminKey)) === 200);
    const b = await svc.issue(who, 'Lybi battery');
    secret.push(b.key, b.adminKey);
    check('issued again: new keys that work, the two old ones revoked', b.key !== a.key && (await models(b.key)) === 200 && (await costs(b.adminKey)) === 200 && b.revoked === 2 && b.notRevoked === 0, `revoked ${b.revoked}, not ${b.notRevoked}`);
    check('…the first project key stopped (401)', await stops(models, a.key));
    check('…the first admin key stopped (401)', await stops(costs, a.adminKey));
    const n = await svc.revokeAll(who);
    check('revoked: the two that were left', n.revoked === 2 && n.notRevoked === 0, JSON.stringify(n));
    check('…the second project key stopped (401)', await stops(models, b.key));
    check('…the second admin key stopped (401)', await stops(costs, b.adminKey));
    check('the server\'s own Admin key still works', (await costs(env.OPENAI_ADMIN_API_KEY)) === 200);
    check('no real key was printed', !secret.some(k => printed.some(l => l.includes(k))));
  } finally {
    const left = await svc.revokeAll(who).catch(e => { console.log(`cleanup failed: ${e.message}`); return { revoked: -1 }; });
    check('cleanup: no test key left', left.revoked === 0 && !left.notRevoked, JSON.stringify(left));
  }
}

main().catch(err => { console.error(err); process.exit(1); });
