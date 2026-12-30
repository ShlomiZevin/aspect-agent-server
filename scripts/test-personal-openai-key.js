#!/usr/bin/env node
/**
 * Battery for the personal OpenAI keys of the Builder MCP
 * (`POST /builder/mcp/openai-key { name }`, builder/services/personalOpenAIKey.js).
 *
 *   node scripts/test-personal-openai-key.js           offline: no .env, no database, a fake OpenAI
 *   node scripts/test-personal-openai-key.js --live    + once against the REAL OpenAI with the keys of
 *                                                      .env.production.staging: make a project key, call
 *                                                      /v1/models with it and the costs report with the
 *                                                      admin key handed back (the server's own), check no
 *                                                      admin key was made, issue again (the first project
 *                                                      key stops), revoke. Every key it made is revoked
 *                                                      in `finally`. No key is ever printed.
 *
 * The door is mounted alone; the database is a stand-in that knows only
 * `manage_access` (who is on the Lybi team) and an empty provider_config.
 *
 *   A. who gets keys: no personal link / not the Lybi team → 403, OpenAI never called; no name → 400
 *   B. the Lybi team: their own project key (service account in the project of
 *      this environment's own key, "<name> [personal <email>]") + Lybi's one
 *      admin key — the server's own, no admin key made; once, no-store; never logged
 *   C. again: the new project key is made FIRST, then only the old project key
 *      revoked; no admin key made or revoked; other people's keys untouched
 *   D. failures: project key refused / sent back without a value (nothing left
 *      behind, the old key stays), no Admin key on the server; revokeAll cleans
 *      an old personal admin key from before 2026-12-30, never the server's own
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
  refuseSa: false,   // OpenAI refuses to make the service account
  noKeyBack: false,  // OpenAI makes it but sends no key value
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
    { id: 'key_projlike', name: 'Boss [personal boss@lybi.ai]', redacted_value: 'sk-proj-****pppp' },
    // …and the service accounts' keys (sk-svcacct…, with the person's mark): never deleted through it either.
    { id: 'key_svcacctlike', name: 'Boss [personal boss@lybi.ai]', redacted_value: 'sk-svcacct-****ssss' },
    // A personal admin key from before 2026-12-30: only revokeAll cleans it up.
    { id: 'ak_old_boss', name: 'Boss old [personal boss@lybi.ai]', redacted_value: 'sk-admin-old...old' }],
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
      if (fake.refuseSa) return json(400, { error: { message: 'service accounts are off for this project' } });
      const id = `sa_new_${++fake.n}`;
      fake.sa[m[1]].push({ id, name: JSON.parse(opts.body).name });
      if (fake.noKeyBack) return json(200, { id, name: JSON.parse(opts.body).name, role: 'member' });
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
  const seen = [SERVER_ADMIN];
  const adminCalls = () => fake.calls.filter(c => c.includes('/admin_api_keys'));

  try {
    section('the entry page');
    const doc = await (await realFetch(`${base}`)).text();
    check('teaches the call with a name, asking for it, both keys, the shared read-only admin key, costs and limits',
      doc.includes(`POST ${base}/openai-key { "name": "<what to call the key>" }`) && /ask the person first/.test(doc)
      && /OPENAI_API_KEY/.test(doc) && /OPENAI_ADMIN_KEY/.test(doc) && /use it only to\s+read/.test(doc)
      && /Lybi's shared admin key/.test(doc) && /same for everyone and is not revoked/.test(doc)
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
    check('both keys in the answer, each once', !!k1.key && !!k1.admin && /^sk-svcacct/.test(k1.key) && r.text.split(k1.key).length === 2 && r.text.split(k1.admin).length === 2);
    check('the admin key is the server\'s own (Lybi\'s one admin key)', k1.admin === SERVER_ADMIN);
    check('the project key: a service account "Boss laptop [personal boss@lybi.ai]" in the project of THIS environment\'s key',
      fake.sa.proj_lybi.some(s => s.name === 'Boss laptop [personal boss@lybi.ai]') && fake.sa.proj_other.length === 1 && !fake.calls.some(c => c.includes('proj_old')));
    check('no admin key is made — the admin-key API is never called', !adminCalls().length && !fake.admins.some(k => k.name === 'Boss laptop [personal boss@lybi.ai]'), adminCalls().join(', '));
    check('the answer says what to do: env variables, never git, never print, read-only admin use, costs and limits',
      /OPENAI_API_KEY and OPENAI_ADMIN_KEY/.test(r.text) && /never print them again/.test(r.text) && /ONLY to read/.test(r.text) && /v1\/models/.test(r.text) && /stop and ask before going over/.test(r.text) && /project "Lybi"/.test(r.text));
    check('the answer says the admin key is Lybi\'s shared one: the same for everyone, not revoked on asking again',
      /Lybi's shared admin key/.test(r.text) && /same for everyone/.test(r.text) && /not revoked when they ask again/.test(r.text));
    check('first keys: no "previous project key" line', !/previous project key/.test(r.text));

    section('C. again');
    fake.calls = [];
    r = await post({ name: 'Boss' });
    const k2 = keysOf(r.text);
    seen.push(k2.key, k2.admin);
    const writes = fake.calls.filter(c => !c.startsWith('GET'));
    check('a new project key, different from the first; the same admin key (the server\'s)', r.status === 200 && !!k2.key && k2.key !== k1.key && k2.admin === SERVER_ADMIN);
    check('made FIRST, then only the old project key revoked', writes.join() === 'POST /v1/organization/projects/proj_lybi/service_accounts,DELETE /v1/organization/projects/proj_lybi/service_accounts/sa_new_1', writes.join(', '));
    check('no admin key made, listed or revoked on re-issue', !adminCalls().length, adminCalls().join(', '));
    check('only the new project key of theirs is left; every admin key stays', JSON.stringify(theirs(fake.sa.proj_lybi, 'boss@lybi.ai')) === '["sa_new_2"]'
      && JSON.stringify(theirs(fake.admins, 'boss@lybi.ai')) === '["ak_server","key_projlike","key_svcacctlike","ak_old_boss"]');
    check('says the previous project key is revoked', /previous project key is revoked/.test(r.text));
    check('untouched: Hila\'s keys, a look-alike name, the same person in another project, the server\'s own Admin key',
      fake.sa.proj_lybi.some(s => s.id === 'sa_hila') && fake.sa.proj_lybi.some(s => s.id === 'sa_lookalike') && fake.sa.proj_other.some(s => s.id === 'sa_other_boss')
      && fake.admins.some(k => k.id === 'ak_hila') && fake.admins.some(k => k.id === 'ak_server') && fake.admins.some(k => k.id === 'key_projlike'));
    check('the project is looked up once per process', !fake.calls.includes('GET /v1/organization/projects'));

    section('C2. a script asks for JSON');
    {
      const jr = await realFetch(`${base}/openai-key`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ name: 'Boss' }) });
      const jt = await jr.text();
      let j = null; try { j = JSON.parse(jt); } catch {}
      if (j) seen.push(j.OPENAI_API_KEY);
      check('Accept: application/json → 200 JSON with both keys by name, no-store', jr.status === 200 && /application\/json/.test(jr.headers.get('content-type') || '') && /no-store/.test(jr.headers.get('cache-control') || '')
        && !!j && /^sk-svcacct/.test(j.OPENAI_API_KEY || '') && j.OPENAI_ADMIN_KEY === SERVER_ADMIN && j.project === 'Lybi' && j.previousProjectKeyRevoked === true && /only to read/.test(j.doNow || ''), jt.slice(0, 200));
      check('the entry page says the answer is plain text and how to get JSON', /Accept: application\/json/.test(doc));
    }

    section('D. failures');
    const curSa = theirs(fake.sa.proj_lybi, 'boss@lybi.ai')[0];
    fake.refuseSa = true;
    const saBefore = fake.sa.proj_lybi.length;
    r = await post({ name: 'Boss' });
    check('OpenAI refuses the project key → 502 with its reason, no key in the answer (not even the admin key)', r.status === 502 && /service accounts are off/.test(r.text) && !/sk-/.test(r.text), r.text);
    check('…the current project key stays', fake.sa.proj_lybi.length === saBefore && fake.sa.proj_lybi.some(s => s.id === curSa));
    fake.refuseSa = false;
    fake.noKeyBack = true;
    r = await post({ name: 'Boss' });
    check('OpenAI makes the account but sends no key → 502, no key in the answer', r.status === 502 && /sent no key back/.test(r.text) && !/sk-/.test(r.text), r.text);
    check('…that empty account is deleted again, the current project key stays', fake.sa.proj_lybi.length === saBefore && fake.sa.proj_lybi.some(s => s.id === curSa));
    fake.noKeyBack = false;
    setKeys('', MODEL_KEY);
    r = await post({ name: 'Boss' });
    check('no Admin key on the server → 503 naming OPENAI_ADMIN_API_KEY', r.status === 503 && /OPENAI_ADMIN_API_KEY/.test(r.text), r.text);
    setKeys(SERVER_ADMIN, MODEL_KEY);
    fake.stale.push('sa_deleted_moments_ago');
    const gone = await svc.revokeAll('boss@lybi.ai');
    check('revokeAll: their project key + their old personal admin key (before 2026-12-30) go; never the server\'s own, never a project or service-account key in the admin-key list; a key still listed after its delete (404) is neither revoked nor a failure',
      gone.revoked === 2 && gone.notRevoked === 0 && !theirs(fake.sa.proj_lybi, 'boss@lybi.ai').length
      && !fake.admins.some(k => k.id === 'ak_old_boss') && fake.admins.some(k => k.id === 'ak_server') && fake.admins.some(k => k.id === 'key_projlike') && fake.admins.some(k => k.id === 'key_svcacctlike') && fake.admins.some(k => k.id === 'ak_hila'), JSON.stringify(gone));
    check('the admin-key API was never asked to make a key', !fake.calls.includes('POST /v1/organization/admin_api_keys'));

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
  const serverAdmin = env.OPENAI_ADMIN_API_KEY;
  const secret = [serverAdmin, env.OPENAI_API_KEY];
  // Admin keys (sk-admin…) with this battery's mark made since it started —
  // none may be. OpenAI's admin-key list also returns the service-account keys
  // (sk-svcacct…, with the person's mark), so those are left out; created_at,
  // because the list keeps showing a key deleted moments ago.
  const startedAt = Math.floor(Date.now() / 1000) - 60;
  const markedAdminKeys = async () => {
    const out = []; let after = null;
    for (let i = 0; i < 30; i++) {
      const r = await realFetch(`https://api.openai.com/v1/organization/admin_api_keys?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, { headers: { Authorization: `Bearer ${serverAdmin}` } });
      const b = await r.json();
      out.push(...(b.data || []).filter(k => String(k.name || '').endsWith(`[personal ${who}]`)
        && String(k.redacted_value || '').startsWith('sk-admin') && k.created_at >= startedAt));
      if (!b.has_more || !b.last_id) break;
      after = b.last_id;
    }
    return out.length;
  };
  try {
    const a = await svc.issue(who, 'Lybi battery');
    secret.push(a.key);
    console.log(`(project: "${a.project.name}")`);
    check('a real project key is made, named for the person', /^sk-/.test(a.key) && !/^sk-admin/.test(a.key) && a.name === `Lybi battery [personal ${who}]`);
    check('…the admin key handed back is the server\'s own (Lybi\'s one admin key)', a.adminKey === serverAdmin);
    check('…no admin key was made', (await markedAdminKeys()) === 0);
    check('…the project key works: GET /v1/models = 200', (await models(a.key)) === 200);
    check('…the admin key reads the costs report: 200', (await costs(a.adminKey)) === 200);
    const b = await svc.issue(who, 'Lybi battery');
    secret.push(b.key);
    check('issued again: a new project key that works, the same admin key, only the old project key revoked', b.key !== a.key && b.adminKey === serverAdmin && (await models(b.key)) === 200 && b.revoked === 1 && b.notRevoked === 0, `revoked ${b.revoked}, not ${b.notRevoked}`);
    check('…the first project key stopped (401)', await stops(models, a.key));
    check('…still no admin key made', (await markedAdminKeys()) === 0);
    // OpenAI's lists lag: a key deleted moments ago can still be listed and
    // deleted "again", so the count may be over 1 — the 401 is the proof.
    const n = await svc.revokeAll(who);
    check('revokeAll: the project key that was left is revoked, nothing failed', n.revoked >= 1 && n.notRevoked === 0, JSON.stringify(n));
    check('…the second project key stopped (401)', await stops(models, b.key));
    check('the server\'s own Admin key still works', (await costs(serverAdmin)) === 200);
    check('no real key was printed', !secret.some(k => printed.some(l => l.includes(k))));
  } finally {
    const left = await svc.revokeAll(who).catch(e => { console.log(`cleanup failed: ${e.message}`); return { notRevoked: -1 }; });
    const made = secret.slice(2);
    let dead = !left.notRevoked;
    for (const k of made) dead = dead && await stops(models, k);
    check('cleanup: every project key this run made answers 401, and no admin key was made', made.length > 0 && dead && (await markedAdminKeys()) === 0, JSON.stringify(left));
  }
}

main().catch(err => { console.error(err); process.exit(1); });
