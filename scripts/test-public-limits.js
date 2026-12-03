#!/usr/bin/env node
/**
 * Public chat limits (#1039) — offline battery. No database, no Google, no
 * model, no network, no env file.
 *
 *   node scripts/test-public-limits.js [--all] [--verbose]
 *
 *   A. The REAL server.js, booted with a dead database:
 *      unset (Aspect), lock on without the switch, the switch without the
 *      lock / with the lock in report → nothing changes: no 429, no 413,
 *      no `trust proxy`;
 *      lock on + LYBI_PUBLIC_LIMITS=on (small numbers) → 429 + message at
 *      the threshold, per bucket, per visitor; a made-up X-Forwarded-For
 *      cannot dodge it; IPv6 by /64; too-large bodies → 413 on the public
 *      routes (length, chunked, form, voice by Content-Length) while other
 *      routes keep 50 MB; the 429 log line shows the key masked;
 *      a mistyped setting stops the server from starting.
 *   B. The gate's real code over stand-ins: a signed-in Builder session, a
 *      service key (full and read) and our own internal calls are never
 *      counted, and keep the big body; a forged
 *      credential is a visitor.
 *   C. The counter itself: cooldown, the hour window, keys.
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

/** Status + body; a stream is closed after its headers. `raw` = a string body sent as is. */
async function ask(base, method, url, { headers = {}, body, raw } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(base + url, {
      method, signal: ctl.signal, redirect: 'manual',
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw !== undefined ? raw : body ? JSON.stringify(body) : undefined,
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

/** A request written by hand: headers, then the body pieces (chunked when asked). */
function handmade(base, head, pieces = [], { chunked = false } = {}) {
  return new Promise(resolve => {
    const { hostname, port } = new URL(base);
    const s = net.connect(Number(port), hostname, () => {
      s.write(`${head.join('\r\n')}\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`);
      for (const p of pieces) {
        if (s.destroyed) break;
        s.write(chunked ? `${Buffer.byteLength(p).toString(16)}\r\n${p}\r\n` : p);
      }
      if (chunked && !s.destroyed) s.write('0\r\n\r\n');
    });
    let buf = '';
    s.setTimeout(8000, () => s.destroy());
    s.on('data', d => { buf += d; });
    s.on('error', () => {});
    s.on('close', () => resolve({ status: Number((/^HTTP\/1\.1 (\d+)/.exec(buf) || [])[1]) || 0, text: buf.split('\r\n\r\n').slice(1).join('\r\n\r\n') }));
  });
}

// ─── A. The real server ────────────────────────────────────────────

const STUB_KEYS = { OPENAI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test', GEMINI_API_KEY: 'test', PINECONE_API_KEY: 'test' };

async function boot(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lybi-limits-'));
  const port = await freePort();
  const deadDb = await freePort();
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir,
    NODE_ENV: 'production', PORT: String(port), TEST_ROUTES_FILE: path.join(dir, 'routes.json'),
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
  const exited = new Promise(r => child.on('exit', c => r(c)));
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
    stop: async () => {
      child.kill();
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* temp */ }
    },
  };
}

const VOICE = '/api/voice/transcribe';
const MESSAGES = '/api/agents/acme/conversations/1/messages';
const START = '/api/agents/acme/conversations';
const V1 = '/api/finance-assistant/stream';
const as = ip => ({ 'x-forwarded-for': ip });
const big = kb => ({ ownerUserId: 'anon-1', userMessage: 'x'.repeat(kb * 1024) });

/** Nothing of this feature exists on this server. */
async function unchanged(srv, label) {
  check(`${label}: the server starts`, srv.up, srv.output().slice(-300));
  check(`${label}: nothing is mounted (no "[public-limits] on")`, !srv.output().includes('[public-limits] on'));
  let limited = 0;
  for (let i = 0; i < 25; i++) if ((await ask(srv.base, 'POST', VOICE, { headers: as('203.0.113.7') })).status === 429) limited++;
  check(`${label}: 25 voice calls from one address → no 429`, limited === 0, `${limited}`);
  for (let i = 0; i < 25; i++) if ((await ask(srv.base, 'POST', MESSAGES, { headers: as('203.0.113.7'), body: {} })).status === 429) limited++;
  check(`${label}: 25 messages from one address → no 429`, limited === 0, `${limited}`);
  const b = await ask(srv.base, 'POST', MESSAGES, { body: big(2048) });
  check(`${label}: a 2 MB message body is read as before (not 413)`, b.status !== 413 && b.status !== 0, `${b.status} ${b.text.slice(0, 60)}`);
  const v = await handmade(srv.base, [`POST ${VOICE} HTTP/1.1`, 'Content-Type: multipart/form-data; boundary=x', `Content-Length: ${30 * 1024 * 1024}`]);
  check(`${label}: a 30 MB voice upload is not refused by length`, v.status !== 413, `${v.status}`);
}

async function realServer() {
  section('A1. unset — exactly as today');
  for (const [label, s] of [
    ['nothing set (Aspect)', {}],
    ['lock on, switch unset', { LYBI_ACCESS: 'on' }],
    ['lock on, switch off', { LYBI_ACCESS: 'on', LYBI_PUBLIC_LIMITS: 'off', LYBI_PUBLIC_LIMITS_MESSAGES_PER_MINUTE: '1' }],
  ]) {
    const srv = await boot(s);
    try { await unchanged(srv, label); } finally { await srv.stop(); }
  }

  section('A2. the switch without the lock refusing — inert');
  for (const [label, s] of [['lock off', { LYBI_PUBLIC_LIMITS: 'on' }], ['lock in report', { LYBI_ACCESS: 'report', LYBI_PUBLIC_LIMITS: 'on' }]]) {
    const srv = await boot({ ...s, LYBI_PUBLIC_LIMITS_MESSAGES_PER_MINUTE: '1', LYBI_PUBLIC_LIMITS_UPLOADS_PER_MINUTE: '1' });
    try {
      await unchanged(srv, label);
      check(`${label}: says once that it is inactive`, srv.output().includes('[public-limits] LYBI_PUBLIC_LIMITS=on, inactive'));
    } finally { await srv.stop(); }
  }

  section('A3. on — the limits');
  const srv = await boot({
    LYBI_ACCESS: 'on', LYBI_PUBLIC_LIMITS: 'on',
    LYBI_PUBLIC_LIMITS_MESSAGES_PER_MINUTE: '3', LYBI_PUBLIC_LIMITS_UPLOADS_PER_MINUTE: '3', LYBI_PUBLIC_LIMITS_CONVERSATIONS_PER_HOUR: '2',
  });
  try {
    const { base } = srv;
    check('the server starts', srv.up, srv.output().slice(-300));
    check('it says it is on, with its numbers', /\[public-limits\] on \{"MESSAGES_PER_MINUTE":3,"CONVERSATIONS_PER_HOUR":2,"UPLOADS_PER_MINUTE":3,"COOLDOWN_SECONDS":120,"JSON_BODY_KB":1024,"UPLOAD_MB":25,"PROXY_HOPS":1\}/.test(srv.output()), srv.output().slice(-400));

    // Voice: three go through (400: no file), the fourth is refused.
    const v = [];
    for (let i = 0; i < 4; i++) v.push(await ask(base, 'POST', VOICE, { headers: { ...as('203.0.113.7'), origin: 'https://lybi.ai' } }));
    check('voice: under the limit → the route answers', v.slice(0, 3).every(r => r.status === 400), v.map(r => r.status).join(','));
    const r429 = v[3];
    check('voice: at the limit → 429 rate_limited', r429.status === 429 && r429.json?.code === 'rate_limited', `${r429.status} ${r429.text.slice(0, 80)}`);
    check('…with a short polite sentence', r429.json?.error === 'Too many requests. Please try again in a few minutes.');
    check('…and Retry-After = the cooldown', Number(r429.headers.get('retry-after')) >= 119 && Number(r429.headers.get('retry-after')) <= 120 && r429.json.retryAfter === Number(r429.headers.get('retry-after')));
    check('…with CORS headers, so the page can read it', r429.headers.get('access-control-allow-origin') === 'https://lybi.ai');
    check('the cooldown holds: the next call is refused too', (await ask(base, 'POST', VOICE, { headers: as('203.0.113.7') })).status === 429);

    // X-Forwarded-For: the front end appends the caller; what is before it is the caller's own writing.
    let dodged = 0;
    for (let i = 1; i <= 6; i++) if ((await ask(base, 'POST', VOICE, { headers: as(`10.0.0.${i}, 198.18.0.${i}, 203.0.113.7`) })).status !== 429) dodged++;
    check('a made-up X-Forwarded-For before the real address → still refused', dodged === 0, `${dodged} got through`);
    check('…nor by claiming another visitor\'s address', (await ask(base, 'POST', VOICE, { headers: as('203.0.113.8, 203.0.113.7') })).status === 429);
    check('another visitor has their own allowance', (await ask(base, 'POST', VOICE, { headers: as('203.0.113.8') })).status === 400);
    check('the 429 is logged once per block, the key masked', (srv.output().match(/\[public-limits\] 429 .*"key":"203\.0\.113\.x #[0-9a-f]{8}"/g) || []).length === 1, (srv.output().match(/\[public-limits\] 429.*/g) || []).join(' | '));
    check('…never the whole address', !/\[public-limits\][^\n]*203\.0\.113\.7/.test(srv.output()));
    check('…with how many X-Forwarded-For entries arrived (to verify the hops)', /\[public-limits\] 429 .*"forwarded":1/.test(srv.output()));
    check('the first visitor of the instance is logged, masked', /\[public-limits\] first visitor on this instance \{"key":"203\.0\.113\.x #[0-9a-f]{8}","forwarded":1\}/.test(srv.output()));

    // IPv6: one /64 is one visitor.
    const six = [];
    for (const host of ['1', 'a', 'beef', 'ffff:1']) six.push((await ask(base, 'POST', VOICE, { headers: as(`2001:db8:1:2::${host}`) })).status);
    check('IPv6: the whole /64 is one visitor', six.join(',') === '400,400,400,429', six.join(','));
    check('IPv6: the next /64 is another', (await ask(base, 'POST', VOICE, { headers: as('2001:db8:1:3::1') })).status === 400);

    // Buckets are separate; V2 messages and V1 messages share one.
    const m = [];
    for (let i = 0; i < 4; i++) m.push((await ask(base, 'POST', MESSAGES, { headers: as('198.51.100.1'), body: {} })).status);
    check('messages: three, then 429', m.slice(0, 3).every(s => s !== 429 && s !== 413 && s !== 0) && m[3] === 429, m.join(','));
    check('…the same visitor\'s voice is a separate count', (await ask(base, 'POST', VOICE, { headers: as('198.51.100.1') })).status === 400);
    check('…a V1 message counts with the V2 ones', (await ask(base, 'POST', V1, { headers: as('198.51.100.1'), body: {} })).status === 429);
    const v1 = [];
    for (let i = 0; i < 4; i++) v1.push((await ask(base, 'POST', V1, { headers: as('198.51.100.2'), body: {} })).status);
    check('V1 messages: three, then 429', v1.slice(0, 3).every(s => s !== 429 && s !== 0) && v1[3] === 429, v1.join(','));
    const c = [];
    for (let i = 0; i < 3; i++) c.push((await ask(base, 'POST', START, { headers: as('198.51.100.3'), body: { ownerUserId: `anon-${i}` } })).status);
    check('new conversations: two, then 429', c.slice(0, 2).every(s => s !== 429 && s !== 0) && c[2] === 429, c.join(','));
    const r = await ask(base, 'POST', START, { headers: as('198.51.100.3'), body: { ownerUserId: 'x' } });
    check('…waiting until a place in the hour is free (Retry-After > the cooldown)', Number(r.headers.get('retry-after')) > 3000, r.headers.get('retry-after'));
    let pre = 0;
    for (let i = 0; i < 6; i++) if ((await ask(base, 'OPTIONS', MESSAGES, { headers: { ...as('198.51.100.4'), origin: 'https://lybi.ai', 'access-control-request-method': 'POST' } })).status === 204) pre++;
    check('preflights are not counted', pre === 6 && (await ask(base, 'POST', MESSAGES, { headers: as('198.51.100.4'), body: {} })).status !== 429);
    check('a GET of the conversation (not a limited route) is never counted', (await Promise.all(Array.from({ length: 6 }, () => ask(base, 'GET', `${START}?ownerUserId=a`, { headers: as('198.51.100.1') })))).every(x => x.status !== 429));

    // Bodies.
    const ok = await ask(base, 'POST', MESSAGES, { headers: as('192.0.2.1'), body: big(100) });
    check('a 100 KB message → read (not 413)', ok.status !== 413 && ok.status !== 0, `${ok.status} ${ok.text.slice(0, 60)}`);
    const tb = await ask(base, 'POST', MESSAGES, { headers: as('192.0.2.2'), body: big(1100) });
    check('a 1.1 MB message → 413 too_large', tb.status === 413 && tb.json?.code === 'too_large', `${tb.status} ${tb.text.slice(0, 60)}`);
    const ts = await ask(base, 'POST', START, { headers: as('192.0.2.3'), body: big(1100) });
    check('a 1.1 MB conversation start → 413', ts.status === 413, `${ts.status}`);
    const tv1 = await ask(base, 'POST', V1, { headers: as('192.0.2.4'), body: { message: 'x'.repeat(1100 * 1024), conversationId: 'c' } });
    check('a 1.1 MB V1 message → 413', tv1.status === 413, `${tv1.status}`);
    const piece = 'y'.repeat(64 * 1024);
    const chunked = await handmade(base, [`POST ${MESSAGES} HTTP/1.1`, 'Content-Type: application/json', 'Transfer-Encoding: chunked', 'X-Forwarded-For: 192.0.2.5'],
      ['{"ownerUserId":"a","userMessage":"', ...Array(20).fill(piece), '"}'], { chunked: true });
    check('a 1.3 MB message sent without a length (chunked) → 413', chunked.status === 413, `${chunked.status} ${chunked.text.slice(0, 60)}`);
    const form = await ask(base, 'POST', MESSAGES, { headers: { ...as('192.0.2.6'), 'content-type': 'application/x-www-form-urlencoded' }, raw: `ownerUserId=a&userMessage=${'z'.repeat(1100 * 1024)}` });
    check('a 1.1 MB form body → 413 (the 50 MB form parser never sees it)', form.status === 413, `${form.status}`);
    const voiceBig = await handmade(base, [`POST ${VOICE} HTTP/1.1`, 'Content-Type: multipart/form-data; boundary=x', `Content-Length: ${26 * 1024 * 1024}`, 'X-Forwarded-For: 192.0.2.7']);
    check('a 26 MB voice upload → 413 before it is read', voiceBig.status === 413, `${voiceBig.status}`);
    const voiceOk = await handmade(base, [`POST ${VOICE} HTTP/1.1`, 'Content-Type: multipart/form-data; boundary=x', 'Content-Length: 8', 'X-Forwarded-For: 192.0.2.8'], ['--x--\r\n\r\n'.slice(0, 8)]);
    check('a small voice upload → the route answers', voiceOk.status !== 413 && voiceOk.status !== 429 && voiceOk.status !== 0, `${voiceOk.status}`);
    const other = await ask(base, 'POST', '/api/tasks', { headers: as('192.0.2.9'), body: { title: 't', description: 'q'.repeat(2048 * 1024) } });
    check('another route keeps today\'s 50 MB (a 2 MB body reaches the board route)', other.status !== 413 && other.status !== 404 && other.status !== 0, `${other.status} ${other.text.slice(0, 60)}`);
    const broken = await ask(base, 'POST', MESSAGES, { headers: { ...as('192.0.2.10'), 'content-type': 'application/json' }, raw: '{"oops' });
    check('a broken JSON body → 400, as before', broken.status === 400, `${broken.status}`);
  } finally { await srv.stop(); }

  section('A4. a mistyped setting');
  for (const s of [
    { LYBI_ACCESS: 'on', LYBI_PUBLIC_LIMITS: 'yes' },
    { LYBI_PUBLIC_LIMITS: 'onn' },
    { LYBI_ACCESS: 'on', LYBI_PUBLIC_LIMITS: 'on', LYBI_PUBLIC_LIMITS_MESSAGES_PER_MINUTE: 'lots' },
    { LYBI_ACCESS: 'on', LYBI_PUBLIC_LIMITS: 'on', LYBI_PUBLIC_LIMITS_COOLDOWN_SECONDS: '0' },
  ]) {
    const bad = await boot(s);
    check(`${JSON.stringify(s)} stops the server from starting`, !bad.up && bad.code !== null && bad.code !== 0);
    await bad.stop();
  }
}

// ─── B. Who is never counted — the gate's real code ────────────────

const { T, stub, install } = require('./lib/accessStandIns');

async function exempt() {
  process.env.LYBI_ACCESS = 'on';
  process.env.LYBI_PUBLIC_LIMITS = 'on';
  process.env.LYBI_PUBLIC_LIMITS_MESSAGES_PER_MINUTE = '3';
  process.env.LYBI_PUBLIC_LIMITS_CONVERSATIONS_PER_HOUR = '2';
  process.env.LYBI_PUBLIC_LIMITS_UPLOADS_PER_MINUTE = '3';
  install();
  for (const f of ['modules/services/module.service', 'services/conversation.service', 'insights/services/insights-store.service']) stub(f, {});

  const express = require('express');
  const bodyParser = require('body-parser');
  const access = require('../access');
  const keys = require('../access/keys');
  const internal = require('../access/internal');
  const publicLimits = require('../access/publicLimits');

  // The order of server.js.
  const app = express();
  app.use(access.gate);
  app.use('/api/access', access.router);
  publicLimits.mount(app);
  app.use(bodyParser.json({ limit: '50mb' }));
  app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));
  app.use((req, res) => res.json({ reached: true, size: JSON.stringify(req.body || {}).length, ip: req.ip, via: req.builderUser ? req.builderUser.via : null }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.PORT = String(server.address().port);
  const call = (method, url, { token, body, headers } = {}) => ask(base, method, url, { body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });

  section('B. never counted: Lybi people, our scripts, our own calls');
  check('trust proxy is set to the hops: req.ip = the last X-Forwarded-For entry', (await call('GET', '/api/models', { headers: as('1.2.3.4, 203.0.113.50') })).json?.ip === '203.0.113.50');
  T.access.push({ kind: 'domain', value: 'lybi.ai' });
  const signIn = await call('POST', '/api/access/sign-in', { body: { idToken: JSON.stringify({ sub: 's1', email: 'noa@lybi.ai', hd: 'lybi.ai', name: 'Noa' }) } });
  const N = signIn.json?.token;
  check('a Lybi person signs in', !!N, String(signIn.status));
  const full = (await keys.createServiceKey({ label: 'scripts', scope: 'full' })).key;
  const read = (await keys.createServiceKey({ label: 'copy', scope: 'read' })).key;
  const int = (await internal.headersFor(`${base}/x`, 'Noa')).Authorization.split(' ')[1];

  for (const [who, token] of [['a signed-in Builder session', N], ['a full service key', full], ['a read service key', read], ['our own server (simulations, load tests, the MCP\'s turns)', int]]) {
    const st = [];
    for (let i = 0; i < 8; i++) st.push((await call('POST', MESSAGES, { token, headers: as('203.0.113.60'), body: { ownerUserId: 'a', userMessage: 'hi' } })).status);
    const voice = [];
    for (let i = 0; i < 8; i++) voice.push((await call('POST', VOICE, { token, headers: as('203.0.113.60') })).status);
    check(`${who}: 8 messages and 8 voice calls from one address → never 429`, !st.includes(429) && !voice.includes(429), `${st.join(',')} / ${voice.join(',')}`);
  }
  const bigN = await call('POST', MESSAGES, { token: N, headers: as('203.0.113.61'), body: big(3072) });
  check('a signed-in Builder test chat keeps the big body on a public route (3 MB, drafts)', bigN.json?.reached === true && bigN.json.size > 3 * 1024 * 1024, `${bigN.status} ${bigN.text.slice(0, 60)}`);
  const bigI = await call('POST', START, { token: int, headers: as('203.0.113.61'), body: { ownerUserId: 'sim-1', source: 'simulation', seed: 'q'.repeat(2048 * 1024) } });
  check('…and so does our own call', bigI.json?.reached === true, `${bigI.status}`);
  const builder = await call('POST', '/api/builder/projects', { token: N, headers: as('203.0.113.62'), body: big(5120) });
  check('a Builder route takes a 5 MB body (50 MB as today)', builder.json?.reached === true && builder.json.size > 5 * 1024 * 1024, `${builder.status}`);

  // A stranger on the same address is counted from zero; a forged credential is a stranger.
  const s = [];
  for (let i = 0; i < 4; i++) s.push((await call('POST', MESSAGES, { headers: as('203.0.113.60'), body: { ownerUserId: 'a', userMessage: 'hi' } })).status);
  check('a visitor on the same address: three, then 429 (staff calls did not use it up)', s.slice(0, 3).every(x => x === 200) && s[3] === 429, s.join(','));
  const f = [];
  for (let i = 0; i < 4; i++) f.push((await call('POST', MESSAGES, { token: `${N}x`, headers: as('203.0.113.63'), body: { ownerUserId: 'a', userMessage: 'hi' } })).status);
  check('a forged session → a visitor: three, then 429', f[3] === 429, f.join(','));
  const fk = [];
  for (let i = 0; i < 4; i++) fk.push((await call('POST', MESSAGES, { token: `lybi_svc_aaaaaaaaaaaa_${'0'.repeat(48)}`, headers: as('203.0.113.64'), body: { ownerUserId: 'a', userMessage: 'hi' } })).status);
  check('a made-up service key → a visitor: three, then 429', fk[3] === 429, fk.join(','));
  const sb = await call('POST', MESSAGES, { headers: as('203.0.113.65'), body: big(2048) });
  check('a visitor\'s 2 MB message → 413', sb.status === 413 && sb.json?.code === 'too_large');
  server.close();
}

// ─── C. The counter ────────────────────────────────────────────────

function counter() {
  section('C. the counter');
  const { _take: take, _seen: seen, keyOf, shown, NUMBERS, ROUTES } = require('../access/publicLimits');
  const n = { ...NUMBERS, MESSAGES_PER_MINUTE: 3, CONVERSATIONS_PER_HOUR: 2, COOLDOWN_SECONDS: 120 };
  seen.clear();
  const t0 = 1_000_000_000_000;
  const go = (b, k, at) => take(b, k, n, at);
  check('three in a minute go', [0, 1, 2].every(i => go('messages', 'k', t0 + i * 1000) === null));
  const over = go('messages', 'k', t0 + 3000);
  check('the fourth starts a cooldown of 120 s', over && over.started && over.wait === 120, JSON.stringify(over));
  check('inside the cooldown: refused, not a new block, not counted', (() => { const r = go('messages', 'k', t0 + 100_000); return r && !r.started && r.wait === 23; })());
  check('after the cooldown: free again', go('messages', 'k', t0 + 124_000) === null);
  go('conversations', 'c', t0); go('conversations', 'c', t0 + 1000);
  const c = go('conversations', 'c', t0 + 2000);
  check('the hour window: the block lasts until the first one is an hour old', c && c.wait === 3598, JSON.stringify(c));
  check('…and then one more is free', go('conversations', 'c', t0 + 3_600_001) === null);
  check('keys: IPv4 as is', keyOf('203.0.113.7') === '203.0.113.7');
  check('keys: an IPv4-mapped IPv6 is the IPv4', keyOf('::ffff:203.0.113.7') === '203.0.113.7');
  check('keys: IPv6 by /64', keyOf('2001:db8:1:2:aaaa:bbbb:cccc:dddd') === '2001:0db8:0001:0002::/64' && keyOf('2001:db8:1:2::9') === '2001:0db8:0001:0002::/64');
  check('keys: a short IPv6', keyOf('2001:db8::1') === '2001:0db8:0000:0000::/64' && keyOf('::1') === '0000:0000:0000:0000::/64');
  check('shown: IPv4 without its last part', /^203\.0\.113\.x #[0-9a-f]{8}$/.test(shown('203.0.113.7')) && shown('203.0.113.7') !== shown('203.0.113.8'));
  check('the routes are the manifest\'s public doors', Object.keys(ROUTES).every(id => ['customer', 'v1'].includes(require('../access/manifest').ruleFor(id.split(' ')[0], id.split(' ')[1].replace(/:\w+/g, '1')).access)));
}

(async () => {
  const quiet = console.error;
  if (!process.argv.includes('--verbose')) { console.error = () => {}; console.warn = () => {}; }
  const log = console.log;
  console.log = (...a) => { if (!/^\[(mcp|access-report|public-limits)\]/.test(String(a[0]))) log(...a); };
  try {
    if (!process.argv.includes('--code')) await realServer();
    if (!process.argv.includes('--server')) { await exempt(); counter(); }
  } catch (err) {
    quiet(err);
    failed++;
  }
  console.log(`      ${passed + failed - sectionAt} checks`);
  console.log(`\n${failed ? 'FAILED' : 'OK'} — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
