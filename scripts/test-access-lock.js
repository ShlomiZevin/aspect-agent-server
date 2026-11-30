#!/usr/bin/env node
/**
 * The access lock (#1027, #1028) — offline battery. No database, no Google,
 * no model, no network, no env file.
 *
 *   node scripts/test-access-lock.js
 *
 *   A. The REAL server.js, booted three times with a dead database:
 *      off     the gate does not exist (Aspect): nothing answers as locked;
 *      on      every route the server mounts is classified, every closed one
 *              refuses a stranger, every public one lets them through;
 *      report  nobody is refused;
 *      and a mistyped setting stops the server from starting.
 *   B. The lock's own code over in-memory stand-ins for its tables: who gets
 *      in, sessions, MCP links, service keys, tickets, internal calls,
 *      database down, evidence (req.builderUser), redaction.
 *   C. The conversation guard: outsiders, deleted accounts, no re-creation.
 *   D. The stream by principal.
 *
 * What it does NOT prove: the SQL itself against a real Postgres (migration
 * 076, the partial unique index behind "one live link").
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) passed++; else failed++;
  if (!ok || process.argv.includes('--all')) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
}
let sectionAt = 0;
function section(t) {
  if (sectionAt) console.log(`      ${passed + failed - sectionAt} checks`);
  sectionAt = passed + failed || 1;
  console.log(`\n── ${t} ──`);
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Status + the first bytes of the body; a stream is closed after its headers. */
async function ask(base, method, url, { headers = {}, body } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(base + url, {
      method, signal: ctl.signal, redirect: 'manual',
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (String(r.headers.get('content-type')).includes('event-stream')) return { status: r.status, text: '(stream)', json: null, headers: r.headers };
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* text */ }
    return { status: r.status, text, json, headers: r.headers };
  } catch (err) {
    return { status: 0, text: err.message, json: null, headers: new Headers() };
  } finally { clearTimeout(timer); ctl.abort(); }
}

// ─── A. The real server ────────────────────────────────────────────

const STUB_KEYS = { OPENAI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test', GEMINI_API_KEY: 'test', PINECONE_API_KEY: 'test' };

async function boot(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lybi-access-'));
  const port = await freePort();
  const deadDb = await freePort();
  const routes = path.join(dir, 'routes.json');
  // A clean environment: nothing of this machine's settings reaches the server.
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir,
    NODE_ENV: 'production', PORT: String(port), TEST_ROUTES_FILE: routes,
    DB_HOST: '127.0.0.1', DB_PORT: String(deadDb), DB_USER: 'none', DB_PASSWORD: 'none', DB_NAME: 'none',
    DB_POOL_MIN: '0', DB_CONNECTION_TIMEOUT: '500',
    GOOGLE_OAUTH_CLIENT_ID: 'test-client', ...STUB_KEYS, ...settings,
  };
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'lib/testServerPreload.js'), path.join(ROOT, 'server.js')], {
    cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const exited = new Promise(r => child.on('exit', code => r(code)));
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  let code = null;
  exited.then(c => { code = c; });
  for (let i = 0; i < 240 && !up && code === null; i++) {
    await new Promise(r => setTimeout(r, 250));
    up = (await ask(base, 'GET', '/health')).status === 200;
  }
  return {
    base, up, get code() { return code; }, output: () => out,
    routes: () => JSON.parse(fs.readFileSync(routes, 'utf8')),
    stop: async () => {
      child.kill();
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* temp */ }
    },
  };
}

const LOCKED = new Set(['sign_in_required', 'access_unavailable', 'no_builder_access', 'wrong_credential']);
const locked = r => !!(r.json && LOCKED.has(r.json.code));

async function realServer() {
  const { ruleFor, DEFAULT } = require('../access/manifest');

  section('A1. off — the lock does not exist');
  const off = await boot({});
  let all = [];
  try {
    check('the server starts', off.up, off.output().slice(-300));
    const cfg = await ask(off.base, 'GET', '/api/access/config');
    check("config says off, and nothing else", cfg.status === 200 && JSON.stringify(cfg.json) === '{"mode":"off"}', cfg.text);
    for (const [m, p] of [['POST', '/api/access/sign-in'], ['GET', '/api/access/me'], ['GET', '/api/access/my-link']]) {
      check(`${m} ${p} does not exist`, (await ask(off.base, m, p, { body: m === 'POST' ? {} : undefined })).status === 404);
    }
    all = off.routes();
    check('the server mounts its routes', all.length > 400, `${all.length} routes`);
    check('no personal-link mount', !all.some(r => r.path.startsWith('/builder/mcp/k/')));
    check('no public chat-info route (the page uses the old call)', !all.some(r => r.path === '/api/agents/1/chat'));
    const mcp = await ask(off.base, 'GET', '/builder/mcp');
    check('the MCP page is the MCP page, with the old bundle address', mcp.status === 200 && mcp.text.startsWith('# Lybi — building agents') && mcp.text.includes('/api/builder/ai-bundle') && !mcp.text.includes('The address of this page is personal'));
    for (const p of ['/api/builder/projects/list?ownerUserId=x', '/api/admin/users', '/api/taskboard/tasks', '/api/hq/sources', '/api/errors', '/builder/mcp/agents']) {
      check(`${p} is not locked`, !locked(await ask(off.base, 'GET', p)));
    }
  } finally { await off.stop(); }

  section('A2. on — every mounted route');
  const on = await boot({ LYBI_ACCESS: 'on' });
  try {
    check('the server starts', on.up, on.output().slice(-300));
    const routes = on.routes();
    check('the lock adds routes and removes none', all.every(r => routes.some(x => x.method === r.method && x.path === r.path)));
    const seen = new Set();
    const counts = {};
    for (const r of routes) {
      const method = r.method === 'ALL' ? 'POST' : r.method;
      const id = `${method} ${r.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const rule = ruleFor(method, r.path);
      counts[rule.access] = (counts[rule.access] || 0) + 1;
      check(`${id} is classified`, rule !== DEFAULT);
      // Long-lived streams of the board: classified above, not opened here.
      if (r.path === '/api/board/stream') continue;
      const a = await ask(on.base, method, r.path, { body: ['GET', 'HEAD', 'DELETE'].includes(method) ? undefined : {} });
      const detail = `${rule.access}: ${a.status} ${a.text.slice(0, 80)}`;
      switch (rule.access) {
        case 'hidden': check(`${id} → 404`, a.status === 404 && a.json?.error === 'Not found', detail); break;
        case 'mcp-door': check(`${id} → the how-to page, no data`, (a.status === 401 || (a.status === 200 && r.path === '/builder/mcp/')) && a.text.startsWith('# Lybi Builder — a personal link is needed'), detail); break;
        case 'mcp': check(`${id} → the dead-link page`, [200, 401].includes(a.status) && a.text.startsWith('# Lybi Builder — this link does not work'), detail); break;
        case 'staff': case 'builder': case 'service':
          check(`${id} → 401`, a.status === 401 && a.json?.code === 'sign_in_required', detail); break;
        case 'customer':
          // Behind the gate: the guard answers 503 (its database is down) or
          // passes on — what must not happen is the gate asking a customer to sign in.
          check(`${id} → passes the gate`, a.json?.code !== 'sign_in_required' && a.status !== 0, detail); break;
        default: check(`${id} → open`, !locked(a) && a.status !== 0, detail);
      }
    }
    console.log(`      ${seen.size} routes: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}`);

    check('an address nobody mounted → 401', (await ask(on.base, 'GET', '/api/something/new')).status === 401);
    check('the root → 401', (await ask(on.base, 'GET', '/')).status === 401);
    const tricks = [
      ['GET', '/API/Builder/Projects/List'], ['GET', '/api/builder/projects/list/'], ['GET', '//api/builder/projects/list'],
      ['GET', '/api//builder/projects/list'], ['GET', '/api/tasks/../builder/projects/list'], ['GET', '/api/tasks/%2e%2e/builder/projects/list'],
      ['GET', '/api/builder%2fprojects/list'], ['HEAD', '/api/builder/projects/list'], ['GET', '/api/agents/x%2f/admin/conversations'],
      ['GET', '/api/agents/x/chat/../admin/conversations'], ['GET', '/api/builder/projects/list?ticket=x'], ['GET', '/api/agents/x/admin/conversations?source=live'],
      ['POST', '/api/agents/x/conversations/1/proactive'], ['GET', '/api/agents/x/conversations/1/memory'], ['GET', '/api/agents/x/messages/1/runs'],
    ];
    for (const [m, p] of tricks) {
      const a = await raw(on.base, m, p);
      check(`${m} ${p} gives nothing`, [301, 400, 401, 404].includes(a.status) && !/"projects"|"conversations":\s*\[\{/.test(a.text), `${a.status} ${a.text.slice(0, 60)}`);
    }
    const cors = await ask(on.base, 'OPTIONS', '/api/builder/projects/list', { headers: { origin: 'https://lybi-staging.web.app', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
    check('a browser may ask (preflight passes)', cors.status === 204 && /authorization/i.test(cors.headers.get('access-control-allow-headers') || ''));
    const refused = await ask(on.base, 'GET', '/api/builder/projects/list', { headers: { origin: 'https://lybi.ai' } });
    check('a refusal carries CORS headers, so the page can read it', refused.status === 401 && refused.headers.get('access-control-allow-origin') === 'https://lybi.ai');
    const big = await ask(on.base, 'POST', '/api/builder/projects', { body: { x: 'y'.repeat(2_000_000) } });
    check('a closed route is refused before its body is read', big.status === 401 || big.status === 0);
    const down = await ask(on.base, 'GET', '/api/builder/projects/list', { headers: { authorization: 'Bearer lybi_svc_aaaaaaaaaaaa_' + 'b'.repeat(48) } });
    check('database down + a credential → 503 access_unavailable, retryable', down.status === 503 && down.json?.code === 'access_unavailable' && !!down.headers.get('retry-after'));
    const downPublic = await ask(on.base, 'GET', '/api/models', { headers: { authorization: 'Bearer lybi_svc_aaaaaaaaaaaa_' + 'b'.repeat(48) } });
    check('…but a public route still answers', downPublic.status === 200);
    const cfg = await ask(on.base, 'GET', '/api/access/config');
    check('config: on + the Google client', cfg.json?.mode === 'on' && cfg.json.clientId === 'test-client');
    const page = await ask(on.base, 'GET', '/builder/mcp');
    check('the MCP address: 200, how to get a link, no-store, no-referrer', page.status === 200 && page.text.includes('My AI link') && page.headers.get('cache-control') === 'no-store' && page.headers.get('referrer-policy') === 'no-referrer');
    check('a write to the old MCP address → 401', (await ask(on.base, 'POST', '/builder/mcp/agents', { body: { name: 'x' } })).status === 401);
  } finally { await on.stop(); }

  section('A3. on, with the old MCP address open for reading');
  const grace = await boot({ LYBI_ACCESS: 'on', LYBI_ACCESS_MCP_OPEN_UNTIL: new Date(Date.now() + 86400000).toISOString() });
  try {
    const page = await ask(grace.base, 'GET', '/builder/mcp');
    check('it answers the page, with the notice on top', page.status === 200 && page.text.startsWith('> **This address is being replaced') && page.text.includes('# Lybi — building agents') && page.text.includes('read-only'));
    const w = await ask(grace.base, 'POST', '/builder/mcp/agents', { body: { name: 'x' } });
    check('writes are refused', w.status === 401 && w.text.includes('personal link is needed'));
    check('the Builder API is closed all the same', (await ask(grace.base, 'GET', '/api/builder/projects/list')).status === 401);
  } finally { await grace.stop(); }
  const past = await boot({ LYBI_ACCESS: 'on', LYBI_ACCESS_MCP_OPEN_UNTIL: new Date(Date.now() - 1000).toISOString() });
  try {
    const page = await ask(past.base, 'GET', '/builder/mcp');
    check('after the date it is the how-to page only', page.text.startsWith('# Lybi Builder — a personal link is needed'));
  } finally { await past.stop(); }

  section('A4. report — nobody is refused');
  const rep = await boot({ LYBI_ACCESS: 'report' });
  try {
    for (const p of ['/api/builder/projects/list?ownerUserId=x', '/api/admin/users', '/api/hq/sources', '/api/taskboard/tasks', '/builder/mcp/agents', '/api/simulations?agentSlug=x']) {
      const a = await ask(rep.base, 'GET', p);
      check(`${p} is let through`, !locked(a) && a.status !== 0, `${a.status} ${a.text.slice(0, 60)}`);
    }
    const cred = await ask(rep.base, 'GET', '/api/builder/projects/list?ownerUserId=x', { headers: { authorization: 'Bearer lybi_svc_aaaaaaaaaaaa_' + 'b'.repeat(48) } });
    check('database down + a credential → still let through', !locked(cred), `${cred.status}`);
    const turn = await ask(rep.base, 'POST', '/api/agents/x/conversations', { body: { ownerUserId: 'anon1', source: 'live' } });
    check('a customer is not stopped by a failing guard', !locked(turn), `${turn.status} ${turn.text.slice(0, 60)}`);
    const page = await ask(rep.base, 'GET', '/builder/mcp');
    check('the old MCP address works and says how to switch', page.text.startsWith('> **This address is being replaced') && page.text.includes('It still works for now'));
    check('what would be refused is logged, with no key and no query', /\[access-report\] \{"why":"refused","method":"GET","path":"\/api\/builder\/projects\/list"/.test(rep.output()) && !rep.output().includes('ownerUserId=x'));
  } finally { await rep.stop(); }

  section('A5. a mistyped setting');
  for (const s of [{ LYBI_ACCESS: 'onn' }, { LYBI_ACCESS: 'on', LYBI_ACCESS_CUSTOMER_TABS_UNTIL: 'later' }, { LYBI_ACCESS: 'on', LYBI_ACCESS_CUSTOMER: 'maybe' }, { LYBI_ACCESS: 'on', LYBI_ACCESS_MCP_OPEN_UNTIL: 'soon' }]) {
    const bad = await boot(s);
    check(`${JSON.stringify(s)} stops the server from starting`, !bad.up && bad.code !== null && bad.code !== 0);
    await bad.stop();
  }
}

/** A request with its path exactly as written (fetch would normalise it). */
function raw(base, method, target) {
  return new Promise(resolve => {
    const { hostname, port } = new URL(base);
    const s = net.connect(Number(port), hostname, () => s.write(`${method} ${target} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`));
    let buf = '';
    s.setTimeout(6000, () => s.destroy());
    s.on('data', d => { buf += d; });
    s.on('error', () => {});
    s.on('close', () => resolve({ status: Number((/^HTTP\/1\.1 (\d+)/.exec(buf) || [])[1]) || 0, text: buf.split('\r\n\r\n').slice(1).join('\r\n\r\n') }));
  });
}

// ─── B–D. The lock's code over stand-ins ───────────────────────────

const T = { access: [], people: new Map(), keys: [], config: new Map(), log: [], down: false, inserts: 0 };

/** The finite set of statements access/ sends — anything else is a failure. */
async function fakeQuery(sql, p = []) {
  if (T.down) throw new Error('database down');
  const s = sql.replace(/\s+/g, ' ').trim();
  const rows = r => ({ rows: r, rowCount: r.length });
  // The stand-in obeys the statement's own condition: dropping it from the SQL fails here.
  const live = k => !/revoked_at IS NULL/.test(s) || !k.revoked_at;
  if (s.startsWith('INSERT INTO provider_config')) { if (!T.config.has(p[0])) T.config.set(p[0], p[1]); return rows([]); }
  if (s.startsWith('SELECT value FROM provider_config')) return rows(T.config.has(p[0]) ? [{ value: T.config.get(p[0]) }] : []);
  if (s === 'SELECT kind, value FROM builder_access') return rows(T.access);
  if (s.startsWith('SELECT email, name, hd, roster_name')) return rows(T.people.has(p[0]) ? [T.people.get(p[0])] : []);
  if (s.startsWith('INSERT INTO builder_people')) {
    const old = T.people.get(p[0]) || { roster_name: null, sessions_valid_after: null, blocked_at: null };
    T.people.set(p[0], { ...old, email: p[0], google_sub: p[1], name: p[2], hd: p[3], last_signed_in_at: new Date() });
    return rows([]);
  }
  if (s.startsWith('UPDATE builder_people SET sessions_valid_after')) { T.people.get(p[0]).sessions_valid_after = new Date(); return rows([]); }
  if (s.startsWith("SELECT id, created_at, last_used_at FROM access_keys")) return rows(T.keys.filter(k => k.kind === 'mcp' && k.email === p[0] && live(k)));
  if (s.startsWith('INSERT INTO access_keys (id, kind, scope, email)')) {
    if (!T.keys.some(k => k.kind === 'mcp' && k.email === p[1] && !k.revoked_at)) T.keys.push({ id: p[0], kind: 'mcp', scope: 'mcp', email: p[1], created_at: new Date(), last_used_at: null });
    return rows([]);
  }
  if (s.startsWith('INSERT INTO access_keys (id, kind, scope, label')) { T.keys.push({ id: p[0], kind: 'service', scope: p[1], label: p[2], key_hash: p[3] }); return rows([]); }
  if (s.startsWith('UPDATE access_keys SET revoked_at')) { const hit = T.keys.filter(k => k.kind === 'mcp' && k.email === p[0] && live(k)); hit.forEach(k => { k.revoked_at = new Date(); }); return rows(hit); }
  if (s.startsWith('UPDATE access_keys SET last_used_at')) { T.keys.filter(k => k.id === p[0]).forEach(k => { k.last_used_at = new Date(); }); return rows([]); }
  if (s.startsWith('SELECT email FROM access_keys')) return rows(T.keys.filter(k => k.id === p[0] && k.kind === 'mcp' && live(k)));
  if (s.startsWith('SELECT label, scope, key_hash FROM access_keys')) return rows(T.keys.filter(k => k.id === p[0] && k.kind === 'service' && live(k)));
  if (s.startsWith('INSERT INTO builder_write_log')) { T.log.push({ who: p[0], via: p[1], key_id: p[2], method: p[3], path: p[4], agent_slug: p[5], status: p[6] }); return rows([]); }
  if (s.startsWith('SELECT at, who, via')) return rows(T.log.filter(l => l.agent_slug === p[0]));
  if (s.startsWith('SELECT agent_id FROM manage_access')) return rows(p[0] === 'manager@bank.co.il' ? [{ agent_id: 'agent_x' }] : []);
  throw new Error(`unexpected SQL: ${s.slice(0, 90)}`);
}

// Users and conversations, for the guard.
const USERS = new Map(); // externalId → { id, externalId }
const CONVS = new Map(); // id → { conversation, owner }
let nextUser = 100;

function stub(file, exports) {
  const p = require.resolve(file);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

async function lockCode() {
  process.env.LYBI_ACCESS = 'on';
  stub('../services/db.pg', { query: fakeQuery, getDrizzle: () => { throw new Error('no drizzle here'); } });
  // Google, as services/google-auth.service.js returns it (its own code is checked in B1).
  const google = {
    isConfigured: () => true, CLIENT_ID: 'test-client',
    verify: async t => { if (!t || t === 'forged') throw Object.assign(new Error('no'), { name: 'AuthError', code: 401 }); return JSON.parse(t); },
  };
  stub('../services/google-auth.service', google);
  const owner = require('../builder/services/conversationOwner');
  Object.assign(owner, {
    findConversation: async id => { if (T.down) throw new Error('database down'); return CONVS.get(Number(id)) || null; },
    findOwner: async x => { if (T.down) throw new Error('database down'); return USERS.get(String(x)) || null; },
    createAnonymousOwner: async x => { if (owner.isAccountId(x)) throw new Error('account id'); T.inserts++; const u = { id: nextUser++, externalId: String(x) }; USERS.set(u.externalId, u); return u; },
    agentExists: async s => s === 'acme',
  });

  const express = require('express');
  const access = require('../access');
  const session = require('../access/session');
  const people = require('../access/people');
  const keys = require('../access/keys');
  const internal = require('../access/internal');
  const { sign } = require('../access/secret');
  const redact = require('../access/redact');

  const app = express();
  app.use(access.gate);
  app.use('/api/access', access.router);
  app.use(express.json({ limit: '5mb' }));
  // The real MCP router, so what it prints and refuses is what is tested.
  app.use('/builder/mcp/k/:key', require('../builder/routes/mcpRoute'));
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  app.use('/api/agents', access.runtimeGuard);
  // Every other route: echo what the handlers would see.
  app.use((req, res) => res.json({
    reached: true, user: req.builderUser || null, body: req.body || null, query: req.query, ownerRowId: req.ownerRowId ?? null, outsider: access.isOutsider(req),
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.PORT = String(server.address().port);
  const call = (method, url, { token, body, headers } = {}) => ask(base, method, url, { body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  const closed = '/api/builder/projects/list';
  const fresh = () => { people._resetForTests(); };
  const google1 = x => JSON.stringify({ sub: 's1', name: 'N', picture: null, hd: null, ...x });
  const signIn = async x => call('POST', '/api/access/sign-in', { body: { idToken: google1(x) } });

  section('B1. who gets in');
  T.access.push({ kind: 'domain', value: 'lybi.ai' });
  const noa = await signIn({ email: 'noa@lybi.ai', hd: 'lybi.ai', name: 'Noa' });
  check('@lybi.ai with hd lybi.ai → signed in to the Builder', noa.status === 200 && noa.json.builder === true && noa.json.manage === false && !!noa.json.builderExpiresAt, noa.text);
  const N = noa.json.token;
  check('…and the Builder opens', (await call('GET', closed, { token: N })).json?.reached === true);
  for (const [what, id] of [
    ['a private account with an @lybi.ai address (no hd)', { email: 'x@lybi.ai' }],
    ['another Workspace', { email: 'x@lybi.ai', hd: 'evil.com' }],
    ['hd lybi.ai on another address', { email: 'x@evil.com', hd: 'lybi.ai' }],
    ['a subdomain', { email: 'x@sub.lybi.ai', hd: 'sub.lybi.ai' }],
    ['a look-alike domain', { email: 'x@notlybi.ai', hd: 'notlybi.ai' }],
    ['two @ signs', { email: 'x@evil.com@lybi.ai', hd: 'lybi.ai' }],
    ['a gmail', { email: 'x@gmail.com' }],
  ]) {
    const r = await signIn(id);
    check(`${what} → 403 no_access, naming the address`, r.status === 403 && r.json.code === 'no_access' && r.json.email === id.email && !r.json.token, r.text);
    // Even with a token we issued ourselves, the rule is read on every request.
    const t = (await session.issue({ name: 'x', sub: 's', hd: null, ...id })).token;
    const c = await call('GET', closed, { token: t });
    check(`${what}: a token alone does not open the Builder → 403`, c.status === 403 && c.json.code === 'no_builder_access' && c.json.email === id.email, c.text);
  }
  check('a token Google does not vouch for → 401', (await call('POST', '/api/access/sign-in', { body: { idToken: 'forged' } })).status === 401);
  check('no token → 401', (await call('POST', '/api/access/sign-in', { body: {} })).status === 401);

  // The real verify(): hd only when Google says the address is verified.
  {
    delete require.cache[require.resolve('../services/google-auth.service')];
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client';
    const { OAuth2Client } = require('google-auth-library');
    const original = OAuth2Client.prototype.verifyIdToken;
    OAuth2Client.prototype.verifyIdToken = async ({ idToken }) => ({ getPayload: () => JSON.parse(idToken) });
    for (const f of ['../modules/services/module.service', '../services/conversation.service', '../insights/services/insights-store.service']) stub(f, {});
    const real = require('../services/google-auth.service');
    check('verify(): a verified address carries hd', (await real.verify(JSON.stringify({ email: 'A@Lybi.ai', email_verified: true, hd: 'Lybi.ai', sub: '1' }))).hd === 'lybi.ai');
    check('verify(): email_verified missing → no hd', (await real.verify(JSON.stringify({ email: 'a@lybi.ai', hd: 'lybi.ai' }))).hd === null);
    check('verify(): email_verified false → refused', await real.verify(JSON.stringify({ email: 'a@lybi.ai', email_verified: false, hd: 'lybi.ai' })).then(() => false, e => e.code === 403));
    OAuth2Client.prototype.verifyIdToken = original;
    stub('../services/google-auth.service', google);
  }

  const bank = await signIn({ email: 'manager@bank.co.il' });
  check('a bank manager: signed in for the management center only', bank.status === 200 && bank.json.builder === false && bank.json.manage === true);
  const M = bank.json.token;
  for (const p of [closed, '/api/admin/users', '/api/agents/acme/admin/conversations', '/api/access/me', '/api/access/my-link', '/api/hq/sources']) {
    const r = await call('GET', p, { token: M });
    check(`…and ${p} → 403 no_builder_access`, r.status === 403 && r.json.code === 'no_builder_access');
  }
  const mm = await call('GET', '/api/manage/me', { token: M });
  check('…the management center door is theirs, and they are not a builderUser', mm.json?.reached === true && mm.json.user === null);
  check('…nobody was added to builder_people', !T.people.has('manager@bank.co.il'));
  T.access.push({ kind: 'email', value: 'named@customer.com' }); fresh();
  check('a named address: the room for a customer environment', (await signIn({ email: 'named@customer.com' })).json?.builder === true);

  section('B2. sessions');
  const v1 = async (email, extra = {}) => {
    const { secret, hmac, b64url } = require('../access/secret');
    const p = b64url(JSON.stringify({ e: email, n: 'x', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, ...extra }));
    return `v1.${p}.${b64url(hmac(await secret(session.SECRET_KEY), `v1.${p}`))}`;
  };
  const oldNoa = await v1('noa@lybi.ai');
  check('a v1 token still proves who (management center)', (await session.verify(oldNoa))?.email === 'noa@lybi.ai');
  check('…the Builder asks for a new sign-in → 401', (await call('GET', closed, { token: oldNoa })).json?.code === 'sign_in_required');
  check('a v1 token cannot claim a Workspace', (await session.verify(await v1('x@lybi.ai', { h: 'lybi.ai' }))).hd === null);
  check('forged → 401', (await call('GET', closed, { token: `${N}x` })).status === 401);
  {
    const [v, p, sig] = N.split('.');
    const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), e: 'shlomi@lybi.ai' })).toString('base64url');
    check('another person in the same signature → 401', (await call('GET', closed, { token: `${v}.${other}.${sig}` })).status === 401);
    check('a manager\'s v2 body relabelled v1 → 401', (await call('GET', closed, { token: `v1.${p}.${sig}` })).status === 401);
  }
  const realNow = Date.now;
  Date.now = () => realNow() - 8 * 86400000;
  const old = (await session.issue({ email: 'noa@lybi.ai', name: 'Noa', sub: 's', hd: 'lybi.ai' })).token;
  Date.now = realNow;
  check('8 days old: the Builder → 401 sign_in_required', (await call('GET', closed, { token: old })).json?.code === 'sign_in_required');
  check('…still who they are for the management center', (await session.verify(old))?.email === 'noa@lybi.ai');
  Date.now = () => realNow() - 6 * 86400000;
  const six = (await session.issue({ email: 'noa@lybi.ai', name: 'Noa', sub: 's', hd: 'lybi.ai' })).token;
  Date.now = realNow;
  const meSix = await call('GET', '/api/access/me', { token: six });
  check('6 days old: opens, and says when it ends', meSix.status === 200 && Math.abs(new Date(meSix.json.builderExpiresAt) - (realNow() + 86400000)) < 5000);
  check('sign out everywhere', (await call('POST', '/api/access/sign-out-everywhere', { token: N })).json?.ok === true);
  check('…closes every session until now', (await call('GET', closed, { token: N })).json?.code === 'sign_in_required' && (await call('GET', closed, { token: six })).status === 401);
  T.people.get('noa@lybi.ai').sessions_valid_after = new Date(realNow() - 5000); fresh();
  check('…and a later sign-in opens', (await call('GET', closed, { token: N })).json?.reached === true);
  T.people.get('noa@lybi.ai').blocked_at = new Date(); fresh();
  check('blocked → 403 at once', (await call('GET', closed, { token: N })).status === 403);
  check('blocked → cannot sign in', (await signIn({ email: 'noa@lybi.ai', hd: 'lybi.ai' })).status === 403);
  T.people.get('noa@lybi.ai').blocked_at = null; fresh();

  section('B3. the personal MCP link');
  check('no link until asked', (await call('GET', '/api/access/my-link', { token: N })).json?.link === null);
  const [l1, l2] = await Promise.all([call('POST', '/api/access/my-link', { token: N }), call('POST', '/api/access/my-link', { token: N })]);
  check('made on first ask; two clicks make one', !!l1.json?.link && l1.json.link === l2.json.link && T.keys.filter(k => k.kind === 'mcp').length === 1);
  check('it can be shown again, and no key is stored', (await call('GET', '/api/access/my-link', { token: N })).json.link === l1.json.link && !JSON.stringify(T.keys).includes(l1.json.link.split('_').pop()));
  const link = new URL(l1.json.link).pathname;
  const key = link.split('/').pop();
  check('its shape', /^\/builder\/mcp\/k\/lybi_mcp_[a-z0-9]{12}_[0-9a-f]{40}$/.test(link));
  const entry = await call('GET', link);
  check('the link opens the MCP page, with the personal note', entry.status === 200 && entry.text.startsWith('# Lybi — building agents') && entry.text.includes('The address of this page is personal'));
  check('…no-store, no-referrer, noindex', entry.headers.get('cache-control') === 'no-store' && entry.headers.get('referrer-policy') === 'no-referrer' && /noindex/.test(entry.headers.get('x-robots-tag')));
  {
    const urls = [...new Set(entry.text.match(/https?:\/\/127\.0\.0\.1:\d+[^\s`)"'|]*/g) || [])];
    // The server's bare address is named once ("a local server (…)").
    const bad = urls.filter(u => new URL(u).pathname !== '/' && !new URL(u).pathname.startsWith(link) && !/\/api\/(models|agents\/)/.test(u));
    check('every own address the page prints carries the key (or is public)', urls.length > 40 && bad.length === 0, bad.slice(0, 3).join(' '));
    check('the customer API it documents is printed WITHOUT the key', /\/api\/agents\/<slug>\/conversations/.test(entry.text) && !urls.some(u => u.includes('/api/') && u.includes(key)));
    check('the source bundle is read through the same link', entry.text.includes(`${link}/ai-bundle`) && (await call('GET', `${link}/ai-bundle/version`)).json?.version?.length === 12);
    check('a page under it works by its printed address', (await call('GET', `${link}/addons`)).status === 200);
  }
  check('HEAD works', (await call('HEAD', link)).status === 200);
  check('the key is not a Builder session', (await call('GET', closed, { token: key })).status === 401);
  check('…nor does a Builder session open the MCP address', (await call('GET', '/builder/mcp/agents', { token: N })).status === 401);
  check('it cannot reach /api/access', (await call('GET', '/api/access/my-link', { token: key })).status === 401);
  for (const bad of [key.slice(0, -1), `${key}0`, key.replace(/_[0-9a-f]{40}$/, `_${'0'.repeat(40)}`), key.toUpperCase(), 'x', `${key}%00`, encodeURIComponent(`${key}/..`)]) {
    const r = await raw(base, 'GET', `/builder/mcp/k/${bad}/addons`);
    check(`a wrong key (${redact(bad).slice(0, 24)}) → 401, the dead-link page`, r.status === 401 && r.text.startsWith('# Lybi Builder — this link does not work'), `${r.status}`);
  }
  const dead = await call('GET', '/builder/mcp/k/nope');
  check('…its entry address answers 200, so the assistant can read why', dead.status === 200 && dead.text.startsWith('# Lybi Builder — this link does not work'));
  const guard1 = await call('POST', `${link}/agents`, { body: { name: 'x', body: { spec: `see ${l1.json.link}` } } });
  check('a save that contains a link is refused, in one sentence', guard1.status === 400 && /^Nothing was saved:.*\.$/.test(guard1.text) && !guard1.text.includes('\n') && !guard1.text.includes(key));
  const replaced = await call('POST', '/api/access/my-link/replace', { token: N });
  check('replace: a new link', !!replaced.json.link && replaced.json.link !== l1.json.link);
  check('…the old one is dead at once', (await call('GET', `${link}/addons`)).status === 401);
  const link2 = new URL(replaced.json.link).pathname;
  check('…the new one works', (await call('GET', `${link2}/addons`)).status === 200);
  T.people.get('noa@lybi.ai').last_signed_in_at = new Date(realNow() - 31 * 86400000); fresh();
  check('no sign-in for 31 days → the link stops', (await call('GET', `${link2}/addons`)).status === 401);
  T.people.get('noa@lybi.ai').last_signed_in_at = new Date(); fresh();
  T.people.get('noa@lybi.ai').blocked_at = new Date(); fresh();
  check('blocked → the link stops', (await call('GET', `${link2}/addons`)).status === 401);
  T.people.get('noa@lybi.ai').blocked_at = null; fresh();
  const rules = T.access.splice(0); fresh();
  check('no rule for their domain any more → the link stops', (await call('GET', `${link2}/addons`)).status === 401);
  T.access.push(...rules); fresh();
  check('turn off', (await call('DELETE', '/api/access/my-link', { token: N })).json?.revoked === true && (await call('GET', `${link2}/addons`)).status === 401);
  const link3 = new URL((await call('POST', '/api/access/my-link', { token: N })).json.link).pathname;

  section('B4. service keys, internal calls, tickets');
  const full = (await keys.createServiceKey({ label: 'scripts', scope: 'full' })).key;
  const read = (await keys.createServiceKey({ label: 'copy', scope: 'read' })).key;
  check('a service key is stored as a hash only', !JSON.stringify(T.keys).includes(full.split('_').pop()));
  check('full: the Builder API', (await call('POST', '/api/builder/projects', { token: full, body: {} })).json?.reached === true);
  check('full: the MCP without a personal link (our scripts)', (await call('GET', '/builder/mcp/addons', { token: full })).status === 200);
  check('full: the scheduler tick', (await call('POST', '/api/admin/triggers/tick', { token: full })).json?.reached === true);
  check('a person cannot tick the scheduler', (await call('POST', '/api/admin/triggers/tick', { token: N })).status === 403);
  check('full: not the personal things', (await call('GET', '/api/access/my-link', { token: full })).status === 403);
  check('full: Aspect\'s products do not exist here', (await call('GET', '/api/bi/datasets', { token: full })).status === 404 && (await call('GET', '/api/bi/datasets', { token: N })).status === 404);
  for (const p of ['/api/builder/projects?agentSlug=a', '/api/builder/projects/list', '/api/builder/workspaces', '/api/library/kbs/x/vectors', '/api/builder/alfred/agents/a/log']) {
    check(`read: GET ${p}`, (await call('GET', p, { token: read })).json?.reached === true);
  }
  for (const [m, p] of [['POST', '/api/builder/projects'], ['DELETE', '/api/library/files/1'], ['GET', '/api/admin/users'], ['GET', '/api/agents/acme/admin/conversations'], ['GET', '/builder/mcp/agents'], ['POST', '/api/admin/triggers/tick']]) {
    check(`read: ${m} ${p} is refused`, [401, 403].includes((await call(m, p, { token: read, body: m === 'GET' ? undefined : {} })).status));
  }
  check('read counts as an outsider on a conversation', (await call('POST', '/api/agents/acme/conversations', { token: read, body: { ownerUserId: 'a1', overrideCrewId: 'x' } })).status === 401);
  check('a made-up service key → 401', (await call('GET', closed, { token: `lybi_svc_aaaaaaaaaaaa_${'0'.repeat(48)}` })).status === 401);
  T.keys.find(k => k.label === 'copy').revoked_at = new Date();
  check('a revoked service key → 401', (await call('GET', '/api/builder/projects/list', { token: read })).status === 401);

  const self = p => `${base}${p}`;
  const int = (await internal.headersFor(self('/x'), 'Noa')).Authorization.split(' ')[1];
  check('internal: our own turn', (await call('POST', '/api/agents/acme/conversations', { token: int, body: { ownerUserId: 'sim-noa-1', source: 'simulation' } })).json?.body?.source === 'simulation');
  check('internal: a simulation release', (await call('POST', '/api/simulations', { token: int, body: {} })).json?.user?.name === 'Noa');
  check('internal: nothing else of the Builder', (await call('GET', closed, { token: int })).status === 403 && (await call('DELETE', '/api/builder/projects/1', { token: int })).status === 403);
  check('internal: expires', (await call('GET', '/api/simulations', { token: await sign('int', { by: 'x', exp: Math.floor(realNow() / 1000) - 1 }) })).status === 401);
  check('internal: no expiry → not one', (await call('GET', '/api/simulations', { token: await sign('int', { by: 'x' }) })).status === 401);
  for (const a of ['https://evil.example/x', 'http://169.254.169.254/x', 'https://lybi-server-700084613835.me-west1.run.app.evil.com/x', 'http://127.0.0.1:1/x', 'nonsense', 'https://lybi.ai@evil.com/x']) {
    check(`internal: our credential is never sent to ${a}`, Object.keys(await internal.headersFor(a, 'x')).length === 0);
  }
  const tk = (await call('POST', '/api/access/ticket', { token: N })).json.ticket;
  check('ticket: opens a file link', (await call('GET', `/api/builder/spec-files/1/download?ticket=${tk}`)).json?.reached === true);
  check('ticket: …and HQ media', (await call('GET', `/api/hq/media/1/file?ticket=${tk}`)).json?.reached === true);
  for (const p of [`${closed}?ticket=${tk}`, `/api/hq/sources?ticket=${tk}`, `/api/access/me?ticket=${tk}`, `/api/builder/spec-files/1?ticket=${tk}`]) {
    check(`ticket: not on ${p.split('?')[0]}`, (await call('GET', p)).status === 401);
  }
  check('ticket: not for a write', (await call('DELETE', `/api/builder/spec-files/1?ticket=${tk}`)).status === 401);
  check('ticket: not as a session', (await call('GET', closed, { token: tk })).status === 401);
  check('ticket: an internal token is not a ticket', (await call('GET', `/api/builder/spec-files/1/download?ticket=${int}`)).status === 401);
  check('ticket: a session is not a ticket', (await call('GET', `/api/builder/spec-files/1/download?ticket=${N}`)).status === 401);
  T.people.get('noa@lybi.ai').blocked_at = new Date(); fresh();
  check('ticket: blocked person → 401', (await call('GET', `/api/builder/spec-files/1/download?ticket=${tk}`)).status === 401);
  T.people.get('noa@lybi.ai').blocked_at = null; fresh();

  section('B5. evidence: req.builderUser and the write log');
  const who = async (url, o) => (await call('GET', url, o)).json?.user;
  const u = await who(closed, { token: N });
  check('a session', u?.email === 'noa@lybi.ai' && u.name === 'Noa' && u.via === 'session');
  check('a service key: no address, its label', JSON.stringify(await who(closed, { token: full })).includes('"email":null,"name":"service: scripts"'));
  check('a customer: nobody', (await who('/api/agents/acme/conversations?ownerUserId=a1&source=live')) === null);
  check('an open route: who is signed in, when they are', (await who('/api/tasks', { token: N }))?.email === 'noa@lybi.ai' && (await who('/api/tasks')) === null);
  check('never from the body', (await call('POST', '/api/tasks', { body: { builderUser: { email: 'shlomi@lybi.ai' } } })).json?.user === null);
  T.log.length = 0;
  await call('PUT', '/api/builder/agents/a1/active', { token: N, body: { x: 'secret body' } });
  await call('DELETE', '/api/agents/acme/conversations/1', { token: N });
  await call('POST', '/api/builder/projects', { token: full, body: {} });
  await call('POST', `${link3}/agents/acme/model-route`, { body: { route: `lybi_mcp_${'a'.repeat(12)}_${'b'.repeat(40)}` } });
  await call('POST', '/api/tasks', { token: N, body: {} });
  await call('GET', closed, { token: N });
  await new Promise(r => setTimeout(r, 50));
  check('every write by a person, a link or a key is recorded; reads and the open board are not', T.log.length === 4, JSON.stringify(T.log.map(l => `${l.method} ${l.path}`)));
  check('…who and how', T.log[0]?.who === 'noa@lybi.ai' && T.log[0].via === 'session' && T.log[2]?.who === 'service: scripts' && T.log[3]?.via === 'mcp' && T.log[3].key_id?.length === 12);
  check('…the agent and the outcome', T.log[1]?.agent_slug === 'acme' && T.log[3]?.agent_slug === 'acme' && T.log[3].status === 400);
  check('…never a body, never a key', !JSON.stringify(T.log).includes('secret body') && !/[0-9a-f]{40}/.test(JSON.stringify(T.log)), JSON.stringify(T.log[3]));

  section('B6. redaction');
  const someKey = `lybi_mcp_abcdef012345_${'a'.repeat(40)}`;
  check('a key in a path', redact(`/builder/mcp/k/${someKey}/agents`) === '/builder/mcp/k/lybi_mcp_abcdef012345_…/agents');
  check('a key in a text, any case', !/a{40}/i.test(redact(`x ${someKey.toUpperCase()} y`)));
  check('a mistyped key', redact('/builder/mcp/k/lybi_mcp_abc_zzz/agents') === '/builder/mcp/k/…/agents');
  check('a service key', !redact(`lybi_svc_abcdef012345_${'b'.repeat(48)}`).includes('bbbb'));
  const shapes = {
    '/api/agents/acme/conversations/4614/messages/9': '/api/agents/acme/conversations/:id/messages/:id',
    '/api/user/manual_acme_0501234567_1/conversations': '/api/user/:id/conversations',
    '/api/user/ronit/conversations': '/api/user/:id/conversations',
    '/api/admin/users/17/suspend': '/api/admin/users/:id/suspend',
    '/api/agents/acme/conversations?ownerUserId=manual_x': '/api/agents/acme/conversations',
    '/api/builder/crews/crew_ab12/versions/ver_x9': '/api/builder/crews/crew_ab12/versions/ver_x9',
    '/api/spec-files/Ronit%20Levi.pdf': '/api/spec-files/:id',
    '/api/x/0501234567': '/api/x/:id', '/api/x/ronit@bank.co.il': '/api/x/:id', '/api/x/%D7%A8%D7%95': '/api/x/:id',
    '/api/x/wa_972501234567': '/api/x/:id', '/api/x/manual_acme_1': '/api/x/:id', '/api/x/9b2e-77': '/api/x/:id',
    [`/builder/mcp/k/${someKey}/agents/acme`]: '/builder/mcp/agents/acme', '/builder/mcp/k/nope/agents/acme': '/builder/mcp/agents/acme',
  };
  for (const [from, to] of Object.entries(shapes)) check(`what is kept of ${redact(from).slice(0, 60)}`, redact.shape(from) === to, redact.shape(from));
  check('the write log keeps shapes, not paths', /redact\.shape\(path\)/.test(fs.readFileSync(path.join(ROOT, 'access/writeLog.js'), 'utf8')) && T.log.every(l => !/\/\d/.test(l.path)));
  check('a ticket', redact('/api/x?a=1&ticket=tkt.abc.def&b=2') === '/api/x?a=1&ticket=…&b=2');
  check('ordinary text is untouched', redact('/api/agents/acme/conversations/7?x=1') === '/api/agents/acme/conversations/7?x=1');
  check('the error center redacts the address it stores', /redact\(String\(req\.originalUrl/.test(fs.readFileSync(path.join(ROOT, 'builder/services/errorCenter.js'), 'utf8')));

  section('B7. the database is down');
  T.down = true; fresh();
  const d1 = await call('GET', closed, { token: N });
  check('on: a closed route → 503, held by the client', d1.status === 503 && d1.json.code === 'access_unavailable');
  check('on: no credential → still simply 401', (await call('GET', closed)).status === 401);
  check('on: a personal link → 503, not "dead link"', (await call('GET', `${link3}/addons`)).status === 503);
  check('on: the board and public routes answer', (await call('GET', '/api/tasks', { token: N })).json?.reached && (await call('GET', '/api/models', { token: N })).json?.reached);
  check('on: a Builder call on a conversation is never served as an outsider\'s', (await call('POST', '/api/agents/acme/conversations/1/messages', { token: N, body: { ownerUserId: 'a' } })).status === 503);
  process.env.LYBI_ACCESS = 'report';
  check('report: let through, closed route', (await call('GET', closed, { token: N })).json?.reached === true);
  check('report: let through, a customer\'s message', (await call('POST', '/api/agents/acme/conversations/1/messages', { body: { ownerUserId: 'a', userMessage: 'hi' } })).json?.reached === true);
  process.env.LYBI_ACCESS = 'on';
  T.down = false; fresh();

  section('C. conversations');
  USERS.set('manual_acme_0501234567_1', { id: 1, externalId: 'manual_acme_0501234567_1' });
  USERS.set('anon-1', { id: 2, externalId: 'anon-1' });
  const conv = (id, kind, userId, k = 'user') => CONVS.set(id, { conversation: { id, userId, kind: k, metadata: kind ? { kind, agentSlug: 'acme' } : null }, owner: [...USERS.values()].find(u => u.id === userId) || { id: userId, externalId: `u${userId}` } });
  conv(10, 'live', 2); conv(11, 'builder-preview', 3); conv(12, 'simulation', 4); conv(13, null, 5, 'alfred'); conv(14, 'live', 1);
  const C = '/api/agents/acme/conversations';
  T.inserts = 0;
  const start = await call('POST', C, { body: { ownerUserId: 'new-visitor', source: 'live' } });
  check('a new visitor starts a conversation', start.json?.reached === true && start.json.outsider === true && T.inserts === 1 && start.json.ownerRowId >= 100);
  check('…a partner that sends no source gets a live one', (await call('POST', C, { body: { ownerUserId: 'anon-1' } })).json?.body?.source === 'live');
  check('…on an agent nobody built → 404, no user made', (await call('POST', '/api/agents/nope/conversations', { body: { ownerUserId: 'v9', source: 'live' } })).status === 404 && T.inserts === 1);
  for (const bad of [{ source: 'builder' }, { source: 'builder-preview' }, { source: 'simulation' }, { source: 'live', seedMemory: [{ field: 'a', value: 1 }] }]) {
    check(`an outsider cannot start with ${JSON.stringify(bad)} → 401`, (await call('POST', C, { body: { ownerUserId: 'v8', ...bad } })).json?.code === 'sign_in_required');
  }
  check('an outsider\'s message runs the published version', (await call('POST', `${C}/10/messages`, { body: { ownerUserId: 'anon-1', userMessage: 'x', version: 'viewing' } })).json?.body?.version === 'published');
  for (const k of ['overrideAgentBody', 'overrideCrewBody', 'overrideCrewBodies', 'overrideCrewId', 'seedMemory']) {
    check(`an outsider cannot send ${k} → 401`, (await call('POST', `${C}/10/messages`, { body: { ownerUserId: 'anon-1', userMessage: 'x', [k]: k === 'overrideCrewId' ? 'c' : { a: 1 } } })).status === 401);
  }
  check('empty overrides are nothing', (await call('POST', `${C}/10/messages`, { body: { ownerUserId: 'anon-1', userMessage: 'x', overrideCrewId: null, seedMemory: [] } })).json?.reached === true);
  for (const p of ['live-brain', 'profiler']) {
    check(`panel read ${p}: the published version, whatever is asked`, (await call('GET', `${C}/10/${p}?ownerUserId=anon-1&version=viewing`)).json?.query?.version === 'published' && (await call('GET', `${C}/10/${p}?ownerUserId=anon-1`)).json?.query?.version === 'published');
  }
  check('Profiler refresh and ask need a Builder session', (await call('POST', `${C}/10/profiler/refresh`, { body: {} })).status === 401 && (await call('POST', `${C}/10/profiler/ask`, { body: {} })).status === 401);
  for (const id of [11, 12, 13]) {
    for (const [m, s] of [['GET', '/messages'], ['POST', '/messages'], ['DELETE', ''], ['PATCH', ''], ['GET', '/live'], ['POST', '/stop'], ['DELETE', '/messages/1']]) {
      check(`an outsider cannot ${m} ${CONVS.get(id).conversation.metadata?.kind || 'an Alfred chat'}${s} → 401`, (await call(m, `${C}/${id}${s}`, { body: m === 'GET' || m === 'DELETE' ? undefined : { ownerUserId: 'anon-1', userMessage: 'x', name: 'n' } })).status === 401);
    }
  }
  check('the list is the live one', (await call('GET', `${C}?ownerUserId=anon-1`)).json?.query?.source === 'live');
  check('…the Builder\'s list with an expired session → 401, not a wrong list', (await call('GET', `${C}?ownerUserId=anon-1&source=builder`, { token: old })).status === 401);
  const bt = await call('POST', `${C}/11/messages`, { token: N, body: { ownerUserId: 'anon-1', userMessage: 'x', version: 'viewing', overrideAgentBody: { a: 1 } } });
  check('a Builder session: test chat, viewing version, unsaved bodies — as before', bt.json?.reached === true && bt.json.body.version === 'viewing' && bt.json.body.overrideAgentBody.a === 1 && bt.json.outsider === false);
  check('…and its own starting values', (await call('POST', C, { token: N, body: { ownerUserId: 'anon-1', source: 'builder', seedMemory: [{ field: 'a', value: 1 }] } })).json?.body?.seedMemory?.length === 1);

  // #1029 — an open tab of a deleted customer.
  T.inserts = 0;
  const goneId = 'manual_acme_0509999999_1';
  const nine = [
    ['POST', C, { source: 'live' }], ['GET', `${C}/14/messages?ownerUserId=${goneId}`], ['POST', `${C}/14/messages`, { userMessage: 'x' }],
    ['GET', `${C}/14/live-brain?ownerUserId=${goneId}`], ['GET', `${C}/14/profiler?ownerUserId=${goneId}`], ['GET', `${C}/14/live?ownerUserId=${goneId}`],
  ];
  const staffNine = [['GET', `${C}/14/memory?ownerUserId=${goneId}`], ['PATCH', `${C}/14/memory`, { field: 'a' }], ['POST', `${C}/14/profiler/refresh`, {}], ['POST', `${C}/14/profiler/ask`, { question: 'q' }], ['POST', `${C}/14/proactive`, { crewId: 'c' }]];
  for (const mode of ['on', 'report']) {
    process.env.LYBI_ACCESS = mode;
    for (const [m, p, b] of [...nine, ...staffNine]) {
      const r = await call(m, p, { token: staffNine.some(x => x[1] === p && x[0] === m) ? N : undefined, body: b && { ownerUserId: goneId, ...b } });
      check(`${mode}: deleted account, ${m} ${p.split('?')[0].replace('/api/agents/acme', '')} → 404 account_not_found`, r.status === 404 && r.json.code === 'account_not_found', `${r.status} ${r.text.slice(0, 60)}`);
    }
    const r = await call('POST', `${C}/999/messages`, { body: { ownerUserId: 'anon-1', userMessage: 'x' } });
    check(`${mode}: deleted conversation → 404 JSON, before any stream`, r.status === 404 && r.json?.code === 'conversation_not_found');
    check(`${mode}: an unknown visitor reading → nothing made, nothing shown`, (await call('GET', `${C}/10/live-brain?ownerUserId=ghost`)).json?.ownerRowId === 0);
    check(`${mode}: an unknown visitor writing → 404`, (await call('POST', `${C}/10/messages`, { body: { ownerUserId: 'ghost', userMessage: 'x' } })).status === 404);
    for (const id of ['google_1', 'email_a@b.c', 'wa_97250', 'MANUAL_x']) check(`${mode}: ${id} is never created`, (await call('POST', C, { body: { ownerUserId: id, source: 'live' } })).json?.code === 'account_not_found');
  }
  process.env.LYBI_ACCESS = 'on';
  check('…and no user row was ever made by any of it', T.inserts === 0);
  check('a person of ours with no user row acts as the owner', (await call('GET', `${C}/10/memory?ownerUserId=ghost`, { token: N })).json?.ownerRowId === 2);
  check('the real createAnonymousOwner refuses account ids itself', /isAccountId\(externalId\)\) throw/.test(fs.readFileSync(path.join(ROOT, 'builder/services/conversationOwner.js'), 'utf8')));
  check('an existing named user still works while LYBI_ACCESS_CUSTOMER is off', (await call('GET', `${C}/14/messages?ownerUserId=manual_acme_0501234567_1`)).json?.ownerRowId === 1);
  for (const bad of ['abc', '-1', '0', '99999999999', '1e3', '%20']) {
    const r = await call('GET', `${C}/${bad}/messages`);
    check(`a nonsense conversation id (${bad}) → 404`, r.status === 404, `${r.status}`);
  }
  process.env.LYBI_ACCESS = 'report';
  const rep = await call('POST', `${C}/11/messages`, { body: { ownerUserId: 'anon-1', userMessage: 'x', version: 'viewing', overrideAgentBody: { a: 1 } } });
  check('report: an unsigned Builder tab works exactly as before', rep.json?.reached === true && rep.json.body.version === 'viewing' && rep.json.body.overrideAgentBody.a === 1 && rep.json.outsider === false);
  process.env.LYBI_ACCESS = 'on';

  section('E. a customer is who they say (LYBI_ACCESS_CUSTOMER)');
  {
    const customer = require('../access/customer');
    const NAMED = 'manual_acme_0501234567_1';
    USERS.set('manual_acme_0507777777_2', { id: 6, externalId: 'manual_acme_0507777777_2', phone: '0507777777' });
    USERS.set('anon-2', { id: 7, externalId: 'anon-2' });
    conv(20, 'live', 6); conv(21, 'live', 7);
    CONVS.get(14).conversation.lastMessageAt = new Date();
    const mine = await customer.issue(NAMED);
    const other = await customer.issue('manual_acme_0507777777_2');
    // Every call of a customer page on a conversation, and how it names its owner.
    const CALLS = [
      ['GET', '/messages'], ['POST', '/messages', { userMessage: 'x' }], ['GET', '/live'], ['PATCH', '', { name: 'n' }], ['DELETE', ''],
      ['DELETE', '/messages/1'], ['POST', '/stop', {}], ['GET', '/live-brain'], ['GET', '/profiler'],
    ];
    const on = async (conv2, o, who, label) => {
      for (const [m, sfx, b] of CALLS) {
        const q = who.owner && (m === 'GET' || m === 'DELETE') ? `?ownerUserId=${encodeURIComponent(who.owner)}` : '';
        const r = await call(m, `${C}/${conv2}${sfx}${q}`, { token: who.token, body: b ? { ...b, ...(who.owner ? { ownerUserId: who.owner } : {}) } : undefined });
        check(`${label}: ${m} ${sfx || '(conversation)'}`, o(r, m, sfx), `${r.status} ${r.text.slice(0, 70)}`);
      }
    };
    const reached = r => r.json?.reached === true;
    const hidden = r => r.status === 404 && r.json?.code === 'conversation_not_found';
    const signInC = (r, m, sfx) => (m === 'POST' && sfx === '/messages' ? r.status === 200 && r.text === '(stream)' : r.status === 401 && r.json?.code === 'customer_sign_in');

    await on(14, reached, { owner: 'anon-1' }, 'switch off: as today (P1)');
    process.env.LYBI_ACCESS_CUSTOMER = 'on';
    await on(14, reached, { token: mine, owner: NAMED }, 'their own, with their token');
    await on(14, reached, { token: mine }, 'their own, the token alone is enough');
    await on(14, hidden, { token: other, owner: 'manual_acme_0507777777_2' }, 'another customer\'s token');
    await on(14, hidden, { token: other, owner: NAMED }, 'another customer\'s token, claiming the owner\'s id');
    await on(14, signInC, { owner: NAMED }, 'the id alone proves nothing');
    await on(14, signInC, {}, 'nothing at all');
    await on(14, signInC, { owner: 'anon-1' }, 'a visitor on a named conversation');
    await on(10, reached, { owner: 'anon-1' }, 'a visitor, holding their id');
    await on(10, hidden, { owner: 'anon-2' }, 'another visitor\'s id');
    await on(10, r => r.status === 404, { owner: 'ghost' }, 'an id nobody has');
    await on(10, hidden, {}, 'no id at all (counting through numbers)');
    await on(10, hidden, { token: mine }, 'a customer\'s token on a visitor\'s conversation');
    await on(14, reached, { token: N, owner: 'anon-1' }, 'a Builder session');
    await on(11, r => r.status === 401 && r.json.code === 'sign_in_required', { token: mine, owner: NAMED }, 'a customer\'s token on a Builder test chat');
    const forged = `${mine.slice(0, -3)}xyz`;
    check('a forged token, on a message: 401, so a new page signs in again by itself', (await call('POST', `${C}/14/messages`, { token: forged, body: { ownerUserId: NAMED, userMessage: 'x' } })).json?.code === 'customer_sign_in');
    const expired = await sign('cus', { u: NAMED, exp: Math.floor(realNow() / 1000) - 1 });
    check('an expired token: the same', (await call('POST', `${C}/14/messages`, { token: expired, body: { ownerUserId: NAMED, userMessage: 'x' } })).json?.code === 'customer_sign_in');
    check('a token is not a file ticket, a session or an own call', (await call('GET', closed, { token: mine })).status === 401 && (await call('GET', `/api/builder/spec-files/1/download?ticket=${mine}`)).status === 401);
    check('a ticket or an own call is not a customer token', (await customer.fromRequest({ headers: { authorization: `Bearer ${tk}` } })) === null && (await customer.fromRequest({ headers: { authorization: `Bearer ${int}` } })) === null);
    check('a customer token opens nothing of the Builder or the MCP', (await call('GET', '/builder/mcp/agents', { token: mine })).status === 401 && (await call('GET', '/api/agents/acme/admin/conversations', { token: mine })).status === 401);
    check('the handlers act for the token\'s user, whatever id is claimed', (await call('POST', `${C}/14/messages`, { token: mine, body: { ownerUserId: 'anon-1', userMessage: 'x' } })).json?.ownerRowId === 1);
    check('a named list needs the token', (await call('GET', `${C}?ownerUserId=${NAMED}&source=live`)).json?.code === 'customer_sign_in' && reached(await call('GET', `${C}?ownerUserId=${NAMED}&source=live`, { token: mine })));
    check('another\'s token does not open the list', hidden(await call('GET', `${C}?ownerUserId=${NAMED}&source=live`, { token: other })));
    check('a named start needs the token', (await call('POST', C, { body: { ownerUserId: NAMED, source: 'live' } })).json?.code === 'customer_sign_in' && reached(await call('POST', C, { token: mine, body: { ownerUserId: NAMED, source: 'live' } })));
    check('a visitor still starts and lists', reached(await call('POST', C, { body: { ownerUserId: 'brand-new', source: 'live' } })) && reached(await call('GET', `${C}?ownerUserId=brand-new&source=live`)));
    check('a renamed agent: the owner under the NEW slug still reaches the conversation', reached(await call('GET', '/api/agents/acme-renamed/conversations/14/messages', { token: mine })));
    check('a stranger under the right slug does not', hidden(await call('GET', `${C}/14/messages`, { token: other })));
    USERS.delete('manual_acme_0507777777_2');
    check('the token of a deleted account: account not found', (await call('GET', `${C}/14/messages`, { token: other })).json?.code === 'account_not_found');
    USERS.set('manual_acme_0507777777_2', { id: 6, externalId: 'manual_acme_0507777777_2', phone: '0507777777' });
    USERS.set('old-crm-77', { id: 8, externalId: 'old-crm-77', phone: '0500000000' }); conv(22, 'live', 8);
    check('an account is one by its phone too, whatever its id looks like', (await call('GET', `${C}/22/messages?ownerUserId=old-crm-77`)).json?.code === 'customer_sign_in');
    T.down = true; fresh();
    check('database down: 503 for a customer, never someone else\'s conversation', (await call('GET', `${C}/14/messages`, { token: mine })).status === 503);
    T.down = false; fresh();

    // A /go tab open since before pages had tokens: exactly what that page sends.
    const tab = { ownerUserId: NAMED, userMessage: 'hi', version: 'published', lang: 'he', surface: 'go' };
    const oldTab = async body => (await fetch(`${base}${C}/14/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).text();
    process.env.LYBI_ACCESS_CUSTOMER_TABS_UNTIL = new Date(realNow() + 86400000).toISOString();
    check('old tab: goes on writing in its conversation', reached(await call('POST', `${C}/14/messages`, { body: tab })));
    check('old tab: can start a new one', reached(await call('POST', C, { body: { ownerUserId: NAMED, source: 'live' } })));
    check('old tab: the exception is for writing only', (await call('GET', `${C}/14/messages`)).json?.code === 'customer_sign_in' && (await call('DELETE', `${C}/14`)).status === 401 && (await call('PATCH', `${C}/14`, { body: { ownerUserId: NAMED, name: 'x' } })).status === 401 && (await call('GET', `${C}/14/live?ownerUserId=${NAMED}`)).status === 401);
    check('old tab: only as the owner', (await oldTab({ ...tab, ownerUserId: 'manual_acme_0507777777_2' })).includes('refresh_page'));
    CONVS.get(14).conversation.lastMessageAt = new Date(realNow() - 25 * 3600000);
    const told = await oldTab(tab);
    check('old tab, conversation of yesterday: told to refresh, in the stream it can show', told.includes('"instanceId":null') && told.includes('refresh_page') && /[֐-׿]{3}/.test(told) && told.includes('"type":"done"'));
    check('in its own language', (await oldTab({ ...tab, lang: 'en' })).includes('Please refresh the page to continue'));
    CONVS.get(14).conversation.lastMessageAt = new Date();
    check('a page that has a token is never in the exception', (await call('POST', `${C}/14/messages`, { token: forged, body: tab })).json?.code === 'customer_sign_in');
    process.env.LYBI_ACCESS_CUSTOMER_TABS_UNTIL = new Date(realNow() - 1000).toISOString();
    check('after the date: told to refresh', (await oldTab(tab)).includes('refresh_page'));
    delete process.env.LYBI_ACCESS_CUSTOMER_TABS_UNTIL;
    check('no date: told to refresh', (await oldTab(tab)).includes('refresh_page'));
    delete process.env.LYBI_ACCESS_CUSTOMER;
    process.env.LYBI_ACCESS = 'report';
    check('report: nobody is refused, named or not', reached(await call('GET', `${C}/14/messages`)) && reached(await call('POST', `${C}/14/messages`, { body: tab })));
    process.env.LYBI_ACCESS = 'on';
  }

  section('F. Alfred chats');
  {
    // The real service over a small stand-in of drizzle: rows by table, and the
    // conditions taken from drizzle's own SQL (its parameters, in order).
    const { PgDialect } = require('drizzle-orm/pg-core');
    const { conversations: CT, messages: MT, users: UT } = require('../db/schema');
    const { getTableName } = require('drizzle-orm');
    const rows = { [getTableName(CT)]: [], [getTableName(MT)]: [], [getTableName(UT)]: [] };
    const order = [];
    const where = cond => {
      const q = new PgDialect().sqlToQuery(cond);
      const cols = [...q.sql.matchAll(/"(\w+)" = \$\d+/g)].map(m => m[1]);
      return r => cols.every((c, i) => r[c] === q.params[i]);
    };
    const tx = {
      select: () => ({ from: t => ({ where: c => ({ limit: () => {
        const hit = rows[getTableName(t)].filter(where(c));
        const p = Promise.resolve(hit);
        p.for = mode => { order.push(`select ${mode}`); return Promise.resolve(hit); };
        return p;
      } }) }) }),
      delete: t => ({ where: async c => { const n = getTableName(t); order.push(`delete ${n}`); const gone = where(c); rows[n] = rows[n].filter(r => !gone(r)); } }),
      insert: t => ({ values: v => ({ returning: async () => { rows[getTableName(t)].push({ id: 900, external_id: v.externalId }); return [{ id: 900 }]; } }) }),
      transaction: async fn => fn(tx),
    };
    require('../services/db.pg').getDrizzle = () => tx;
    delete require.cache[require.resolve('../alfred/services/alfredChats')];
    const chats = require('../alfred/services/alfredChats');
    rows.conversations.push({ id: 1, kind: 'user' }, { id: 2, kind: 'alfred' }, { id: 3, kind: 'alfred' });
    rows.messages.push({ id: 10, conversation_id: 1 }, { id: 11, conversation_id: 1 }, { id: 20, conversation_id: 2 }, { id: 30, conversation_id: 3 });
    const count = id => rows.messages.filter(m => m.conversation_id === id).length;
    check("a customer's conversation id: nothing is deleted, not one message", (await chats.deleteChat(1)) === false && count(1) === 2 && rows.conversations.length === 3 && !order.some(o => o.startsWith('delete')), order.join(' | '));
    check('an id nobody has: the same', (await chats.deleteChat(99)) === false && rows.messages.length === 4);
    check('a nonsense id: the same', (await chats.deleteChat('abc')) === false && rows.messages.length === 4);
    order.length = 0;
    check('an Alfred chat: it and its messages, nothing else', (await chats.deleteChat('2')) === true && count(2) === 0 && count(1) === 2 && count(3) === 1 && rows.conversations.map(c => c.id).join() === '1,3');
    check('checked (and locked) before anything is deleted', order[0] === 'select update' && order.slice(1).every(o => o.startsWith('delete')), order.join(' | '));
    for (const id of ['manual_acme_0509999999_1', 'google_1', 'email_a@b.c', 'wa_1']) {
      check(`${id} is never created from Alfred either`, (await chats.resolveUserId(id).then(() => 'made', e => e.code)) === 'account_not_found' && rows.users.length === 0);
    }
    process.env.LYBI_ACCESS = 'off';
    check('with the lock off, as before', (await chats.resolveUserId('manual_x')) === 900);
    process.env.LYBI_ACCESS = 'on';
    check('a new Builder owner is made as before', (await chats.resolveUserId('builder-owner-1')) === 900);
    check('the route says so: 404, not "ok"', /if \(!\(await alfredChats\.deleteChat\(req\.params\.chatId\)\)\) return res\.status\(404\)/.test(fs.readFileSync(path.join(ROOT, 'alfred/routes/alfredRoute.js'), 'utf8')));
  }

  section('D. the stream by principal (#1028)');
  const { emitterFor, OUTSIDE, SURFACES } = require('../builder/runtime/streamSurface');
  const BIG = 'x'.repeat(5000);
  const EVENTS = [
    ['addon.prompt', { prompt: BIG }], ['addon.output', { instanceId: 'i', label: 'L', rawOutput: BIG, parsedOutput: { a: BIG }, memoryWrites: [BIG], prompt: BIG, transition: { to: 'c', reason: 'r', detail: BIG } }],
    ['enum.resolved', { text: BIG }], ['dc.resolved', { text: BIG }], ['addon.skipped', { detail: BIG }], ['warning', { message: BIG }], ['something.new', { secret: BIG }],
    ['addon.error', { instanceId: null, rawOutput: BIG, error: { code: 'c', message: 'm', stack: BIG } }],
    ['addon.websearch', { instanceId: 'i', id: 'w', status: 'done', query: 'q', kind: 'search', sources: [{ url: 'https://a' }], raw: BIG }],
    ['brain.panel', { panelId: 'p', index: 0, panel: { text: 'hi' }, prompt: BIG }], ['profiler.panel', { panelId: 'p', index: 0, panel: null }],
    ['assistant.message', { messageId: 1, text: 'hello' }], ['constructor', { x: BIG }], ['__proto__', { x: BIG }], ['done', { totalMs: 1 }],
  ];
  const collect = (surface, opts) => { const out = []; const e = emitterFor(surface, (t, p) => out.push([t, p]), opts); EVENTS.forEach(([t, p]) => e(t, p)); return out; };
  const emit = () => {};
  check('ours: the very same stream, untouched', emitterFor(undefined, emit, { outsider: false }) === emit && emitterFor(undefined, emit) === emit);
  for (const asked of [undefined, null, 'live', 'builder', 'full', {}, '__proto__', 'toString']) {
    const got = collect(asked, { outsider: true });
    check(`outsider asking ${JSON.stringify(asked) ?? 'nothing'}: no prompt, output, KB text or new event`, !JSON.stringify(got).includes('xxxxx'));
  }
  const go = collect('go', { outsider: true });
  check("outsider asking 'go' gets exactly what 'go' always was", JSON.stringify(go) === JSON.stringify(collect('go', { outsider: false })));
  const out = Object.fromEntries(collect(undefined, { outsider: true }));
  check('outside: the reply, the search sources and the panels', out['assistant.message'].text === 'hello' && out['addon.websearch'].sources.length === 1 && out['brain.panel'].panel.text === 'hi' && 'profiler.panel' in out && out.done.totalMs === 1);
  check("outside: no sources and no panels on 'go'", !JSON.stringify(go).includes('https://a') && !go.some(([t]) => t.endsWith('.panel')));
  check('outside is a whitelist that only adds to go', Object.keys(SURFACES.go).every(k => OUTSIDE[k]));
  check('the route decides by the request, not the body', /outsider: access\.isOutsider\(req\)/.test(fs.readFileSync(path.join(ROOT, 'builder/routes/runtimeRoute.js'), 'utf8')));
  {
    const policy = require('../access/policy');
    const was = { ...policy.OUTSIDER_PANELS };
    policy.OUTSIDER_PANELS.profiler = 'none';
    delete require.cache[require.resolve('../builder/runtime/streamSurface')];
    delete require.cache[require.resolve('../access/manifest')];
    const m = require('../access/manifest');
    const s2 = require('../builder/runtime/streamSurface');
    check('the panels policy is one line: stream and read follow it', !s2.OUTSIDE['profiler.panel'] && !!s2.OUTSIDE['brain.panel']
      && m.ruleFor('GET', `${C}/1/profiler`).access === 'staff' && m.ruleFor('GET', `${C}/1/live-brain`).access === 'customer');
    policy.V1_CHATS = 'open';
    delete require.cache[require.resolve('../access/manifest')];
    const m2 = require('../access/manifest');
    check('the V1 policy is one line', m.ruleFor('POST', '/api/finance-assistant/stream').access === 'staff' && m2.ruleFor('POST', '/api/finance-assistant/stream').access === 'open' && m2.ruleFor('GET', '/api/agents/freeda/crew').access === 'open' && m2.ruleFor('GET', '/api/agents/freeda/prompts').access === 'staff');
    policy.V1_CHATS = 'staff';
    Object.assign(policy.OUTSIDER_PANELS, was);
  }
  server.close();
}

(async () => {
  const quiet = console.error;
  if (!process.argv.includes('--verbose')) { console.error = () => {}; console.warn = () => {}; }
  const log = console.log;
  console.log = (...a) => { if (!/^\[(mcp|access-report)\]/.test(String(a[0]))) log(...a); };
  try {
    if (!process.argv.includes('--code')) await realServer();
    if (!process.argv.includes('--server')) await lockCode();
  } catch (err) {
    quiet(err);
    failed++;
  }
  console.log(`      ${passed + failed - sectionAt} checks`);
  console.log(`\n${failed ? 'FAILED' : 'OK'} — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
