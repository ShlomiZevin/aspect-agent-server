#!/usr/bin/env node
/**
 * Battery for Lybi Gate (board #1035): the connection to the bank, and nothing
 * else. No .env, no network beyond this machine, no model, no real database:
 * the real router on real HTTP over a Postgres inside this process (PGlite),
 * with the rows a server of before #1035 left behind.
 *
 *   node scripts/test-gate.js
 *
 *   A. data in: a push with a key, a file — checked, counted, nothing saved
 *   B. data out: lookup and handoff against the mock bank and against odd ones
 *   C. nothing that came from the bank or went to it is in the database
 *   D. what came out: the old routes, the old services
 *   E. the rows of before #1035: shown read only, not changed by anything above
 *   F. keys, connections, doors, a server without the key
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
process.env.DB_HOST = '127.0.0.255';
delete process.env.DATABASE_URL;
delete process.env.GATE_TOKEN_KEY;
delete process.env.GATE_SIGNING_KEY;

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const SERVER = path.join(__dirname, '..');
process.env.GATE_SECRET_KEY = crypto.randomBytes(32).toString('base64');

let passes = 0;
let fails = 0;
function check(name, ok, extra) {
  if (ok) passes++; else fails++;
  if (!ok || !process.argv.includes('--quiet')) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
const section = t => console.log(`\n── ${t} ──`);

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

// Everything the server prints while a value is in its hands is part of the leak search.
const printed = [];
for (const k of ['log', 'warn', 'error']) {
  const real = console[k];
  console[k] = (...a) => { printed.push(a.map(x => (x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); real(...a); };
}

const TABLES = ['gate_policy_versions', 'gate_keys', 'gate_bank_keys', 'gate_connections', 'gate_records', 'gate_log', 'gate_mockbank_keys'];
const OLD = ['gate_policy_versions', 'gate_bank_keys', 'gate_records'];

(async () => {
  const PGlite = loadPglite();
  if (!PGlite) { console.log('SKIP  no PGlite here (set PGLITE_PATH)'); process.exit(1); }
  const pg = new PGlite();
  const statements = [];
  const query = async (t, v) => { statements.push(t); const r = await pg.query(t, v); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  const dbPath = require.resolve(path.join(SERVER, 'services/db.pg'));
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { query, initialize: async () => {} } };
  await pg.exec(fs.readFileSync(path.join(SERVER, 'db/migrations/074_gate.sql'), 'utf8'));

  // What a server of before #1035 left: a signed policy and a draft, the bank's key, a
  // record of every action with a bank answer, the mock bank's key pair, an old log row.
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = pair.publicKey.export({ type: 'spki', format: 'pem' });
  const priv = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const sealed = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from('OLD-PASS-1')).toString('base64');
  await pg.query(`INSERT INTO gate_policy_versions (version, status, fields, signature, signed_by) VALUES (1, 'signed', '[{"field":"phone","detected":"phone","by":"detector","action":"token"}]', 'sig', 'a@b.c'), (2, 'draft', '[]', null, null)`);
  await pg.query(`INSERT INTO gate_bank_keys (name, public_key_pem, fingerprint) VALUES ('old bank', $1, 'aaaa:bbbb')`, [pub]);
  await pg.query(`INSERT INTO gate_mockbank_keys (private_key_pem, public_key_pem, api_secret_hash) VALUES ($1, $2, 'x')`, [priv, pub]);
  const data = { name: { a: 'pass', v: 'OLD-NAME' }, phone: { a: 'token', t: 'TKN-TEL-1', enc: sealed }, pass: { a: 'enc', enc: sealed }, city: { a: 'conv', v: 'OLD-CITY', enc: sealed }, iban: { a: 'hide' }, note: { a: 'pass', empty: true } };
  const oldId = (await pg.query(`INSERT INTO gate_records (source, external_ref, policy_version, data) VALUES ('api', 'OLD-1', 1, $1) RETURNING id`, [JSON.stringify(data)])).rows[0].id;
  await pg.query(`INSERT INTO gate_records (source, parent_id, policy_version, data) VALUES ('bank', $1, 1, '{"limit":{"a":"pass","v":"9000"}}')`, [oldId]);
  await pg.query(`INSERT INTO gate_log (kind, direction, status, policy_version, summary) VALUES ('policy_signed', 'admin', 'ok', 1, '{"fields":1}')`);
  const dump = async tables => { const o = {}; for (const t of tables) o[t] = (await pg.query(`SELECT * FROM ${t} ORDER BY 1`)).rows; return JSON.stringify(o); };
  const before = await dump(OLD);
  const beforeLog = JSON.stringify((await pg.query(`SELECT * FROM gate_log ORDER BY id`)).rows);

  const express = require('express');
  const { createGateRouter } = require('../gate/routes');
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/gate', createGateRouter({ requireAdmin: (req, res, next) => { if (req.get('x-no')) return res.status(401).json({ code: 'signed_out' }); req.gateActor = 'tester@local'; next(); } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/gate`;
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, json, text };
  };
  const lastLog = async () => (await pg.query(`SELECT * FROM gate_log ORDER BY id DESC LIMIT 1`)).rows[0];
  const connections = require('../gate/services/connections');

  // Every value that passes through here starts with SECRET, so one search finds any of them.
  const LEAK = /SECRET/;

  section('A. Data in');
  const key = (await api('POST', '/keys', { name: 'CRM' })).json.key;
  const auth = { authorization: `Bearer ${key.key}` };
  const two = [{ leadId: 'SECRET-ref-1', fullName: 'SECRET-Dana', 'SECRET-header-less': 'SECRET-x' }, { leadId: 'SECRET-ref-2', phone: 'SECRET-052', nested: { a: 'SECRET-deep' } }];
  let r = await api('POST', '/v1/records', { records: two, refField: 'leadId' }, auth);
  check('a push with a key is accepted, and told that nothing is saved', r.status === 202 && JSON.stringify(r.json) === '{"accepted":2,"fields":5,"saved":false}', r.text);
  let l = await lastLog();
  check('…its log row: the key\'s name and counts', l.kind === 'inbound' && l.status === 'ok' && l.http_status === 202 && l.actor === key.prefix && JSON.stringify(l.summary) === '{"key":"CRM","fields":5,"records":2}', l);
  check('…no record id, no policy version', l.record_id === null && l.policy_version === null, l);
  r = await api('POST', '/v1/records', two[0], auth);
  check('one object is a batch of one', r.status === 202 && r.json.accepted === 1 && r.json.fields === 3, r.text);
  r = await api('POST', '/v1/records', two, auth);
  check('a bare list too', r.status === 202 && r.json.accepted === 2, r.text);
  for (const [name, body, status, code] of [
    ['an empty list', { records: [] }, 400, 'no_records'],
    ['a value that is not an object', { records: ['SECRET-str'] }, 400, 'bad_record'],
    ['a list inside the list', { records: [['SECRET-list']] }, 400, 'bad_record'],
    ['a record with no fields', { records: [{}] }, 400, 'bad_record'],
    ['501 records', { records: Array.from({ length: 501 }, () => ({ a: 'SECRET' })) }, 413, 'too_many'],
    ['101 fields', { records: [Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`SECRET${i}`, 1]))] }, 400, 'bad_record'],
  ]) {
    r = await api('POST', '/v1/records', body, auth);
    l = await lastLog();
    check(`${name} is refused, logged with the reason only, not quoted back`, r.status === status && r.json.code === code && l.status === 'rejected' && l.http_status === status && JSON.stringify(l.summary) === JSON.stringify({ reason: code }) && !LEAK.test(r.text), [r.text, l]);
  }
  r = await api('POST', '/v1/records', { records: [Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${i}`, 1]))] }, auth);
  check('100 fields are accepted', r.status === 202 && r.json.fields === 100, r.text);
  r = await api('POST', '/v1/records', { records: Array.from({ length: 500 }, () => ({ a: 'SECRET' })) }, auth);
  check('500 records are accepted', r.status === 202 && r.json.accepted === 500, r.text);
  for (const [name, h] of [['no key', {}], ['an unknown key', { authorization: 'Bearer gk_live_SECRETnotakey0000000000000' }], ['another scheme', { authorization: 'Basic abc' }]]) {
    r = await api('POST', '/v1/records', two[0], h);
    l = await lastLog();
    check(`${name} is refused before the body is looked at`, r.status === 401 && r.json.code === 'bad_key' && l.http_status === 401 && l.actor === null, [r.text, l]);
  }
  r = await api('POST', '/upload', { fileName: 'SECRET-Dana Levi.csv', records: two });
  l = await lastLog();
  check('a file is accepted the same way', r.status === 202 && JSON.stringify(r.json) === '{"accepted":2,"fields":5,"saved":false}', r.text);
  check('…its log row: who and counts, not the file\'s name', l.kind === 'file' && l.actor === 'tester@local' && JSON.stringify(l.summary) === '{"fields":5,"records":2}', l);
  r = await api('POST', '/upload', { fileName: 'SECRET.csv', records: ['SECRET'] });
  l = await lastLog();
  check('a bad file is refused and logged', r.status === 400 && l.kind === 'file' && l.status === 'rejected' && JSON.stringify(l.summary) === '{"reason":"bad_record"}', [r.text, l]);

  section('B. Data out');
  r = await api('POST', '/setup/mock-bank');
  const look = r.json.connections.find(c => c.kind === 'lookup');
  const hand = r.json.connections.find(c => c.kind === 'handoff');
  check('the mock bank connects: a lookup and a handoff', r.status === 200 && look && hand && !('bankKey' in r.json), r.text);
  check('…and its secret is not handed out', !/mb_|secretEnc|auth_secret/i.test(r.text), r.text);
  r = await api('POST', '/setup/mock-bank');
  check('connecting it again updates the same two', r.json.connections.map(c => c.id).sort().join() === [look.id, hand.id].sort().join(), r.text);
  r = await api('POST', `/connections/${look.id}/test`);
  check('a reachability check works', r.json.ok === true && r.json.httpStatus === 200, r.text);
  const values = { leadId: 'SECRET-ref-1', passportNumber: 'SECRET-123', phone: 'SECRET-052', blank: '', none: null };
  let c = await connections.call(look.id, { ref: 'SECRET-ref-1', values }, 'agent');
  check('a lookup sends only the fields its connection lists', c.ok && c.sent.sort().join() === 'leadId,passportNumber', c);
  check('…and its answer goes to the caller', c.answer && typeof c.answer.accountStatus === 'string' && c.answer.riskScore, c);
  const [answered, asked] = (await pg.query(`SELECT * FROM gate_log ORDER BY id DESC LIMIT 2`)).rows;
  check('…two log rows, with counts', asked.kind === 'bank_call' && asked.summary.fields === 2 && answered.kind === 'bank_answer' && answered.summary.fields === 6, [asked, answered]);
  c = await connections.call(hand.id, { ref: 'SECRET-ref-1', values }, 'agent');
  check('a handoff sends every field that has a value', c.ok && c.sent.sort().join() === 'leadId,passportNumber,phone' && c.answer.received === 3 && /^BJ-/.test(c.answer.reference), c);
  l = await lastLog();
  check('…one log row, with counts', l.kind === 'handoff' && l.status === 'ok' && l.actor === 'agent' && l.connection_id === hand.id && l.summary.fields === 3, l);
  c = await connections.call(hand.id, {}, 'agent');
  check('a handoff without values sends none', c.ok && c.sent.length === 0 && c.answer.received === 0, c);
  c = await connections.call(hand.id, { values: ['SECRET'] }, 'agent');
  check('a list is not values', c.sent.length === 0, c);

  // A bank of our own, to see what arrives and to answer badly.
  const seen = [];
  let reply = (req, res) => res.end('{}');
  const odd = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body: b }); reply(req, res); }); });
  await new Promise(done => odd.listen(0, '127.0.0.1', done));
  const oddUrl = `http://127.0.0.1:${odd.address().port}`;
  const oddC = (await api('POST', '/connections', { kind: 'lookup', name: 'odd', url: `${oddUrl}/x`, sendFields: ['*'], authHeader: 'X-Key', authSecret: 'SECRET-key' })).json.connection;
  const ask = () => connections.call(oddC.id, { ref: 'SECRET-r', values: { phone: 'SECRET-052' } }, 'agent');
  reply = (_q, res) => res.end(JSON.stringify({ data: { limit: 'SECRET-9000' } }));
  c = await ask();
  check('what leaves is POST { ref, fields } with the sealed header', seen[0].method === 'POST' && seen[0].url === '/x' && seen[0].headers['x-key'] === 'SECRET-key' && seen[0].body === '{"ref":"SECRET-r","fields":{"phone":"SECRET-052"}}', seen[0]);
  check('an answer inside { data } is opened', c.ok && JSON.stringify(c.answer) === '{"limit":"SECRET-9000"}', c);
  for (const [name, send] of [
    ['text that is not JSON', res => res.end('SECRET text')], ['a list', res => res.end('["SECRET"]')], ['nothing', res => res.end('')],
    ['an empty object', res => res.end('{}')], ['a value', res => res.end('"SECRET"')], ['a list inside data', res => res.end('{"data":["SECRET"]}')],
  ]) {
    reply = (_q, res) => send(res);
    c = await ask(); l = await lastLog();
    check(`a lookup answered with ${name} is refused, and logged with the reason only`, c.ok === false && !('answer' in c) && l.kind === 'bank_answer' && l.status === 'rejected' && JSON.stringify(l.summary) === '{"name":"odd","reason":"bad_record"}', [c, l]);
  }
  reply = (_q, res) => { res.statusCode = 500; res.end('{"error":"SECRET in the bank error"}'); };
  c = await ask(); l = await lastLog();
  check('a bank error is the caller\'s to see, not the log\'s', c.ok === false && /SECRET/.test(c.error) && l.http_status === 500 && JSON.stringify(l.summary) === '{"name":"odd","fields":1}', [c, l]);
  seen.length = 0;
  reply = (_q, res) => { res.statusCode = 307; res.setHeader('location', `${oddUrl}/elsewhere`); res.end(); };
  c = await ask();
  check('a redirect is not followed: values and secret stay', c.ok === false && seen.length === 1 && seen[0].url === '/x', seen.map(s => s.url));
  await pg.query(`UPDATE gate_connections SET method = 'GET' WHERE id = $1`, [oddC.id]);
  seen.length = 0; reply = (_q, res) => res.end('{"a":1}');
  await ask();
  check('a connection saved as GET long ago still never puts values in a URL', seen.length === 1 && seen[0].method === 'POST' && seen[0].url === '/x', seen);
  r = await api('POST', '/connections', { kind: 'lookup', name: 'g', url: 'https://x.y', method: 'GET' });
  check('a new one cannot be GET', r.status === 400 && r.json.code === 'bad_connection', r.text);
  await api('PUT', `/connections/${oddC.id}`, { method: 'POST', authSecret: 'SECRET\nשלום' });
  c = await ask(); l = await lastLog();
  const lc = (await api('GET', '/connections')).json.connections.find(x => x.id === oddC.id);
  check('a secret that cannot be a header fails without being quoted', c.ok === false && !LEAK.test(JSON.stringify(l)) && !LEAK.test(lc.lastStatus) && !LEAK.test(c.error), [c, l.summary, lc.lastStatus]);
  await api('PUT', `/connections/${oddC.id}`, { authSecret: 'ok', url: 'http://127.0.0.1:1/x' });
  c = await ask(); l = await lastLog();
  check('a bank that is not there: an error code in the log', c.ok === false && c.httpStatus === 0 && l.status === 'error' && /^[a-z0-9_]{3,40}$/i.test(l.summary.error), [c, l.summary]);
  await api('PUT', `/connections/${oddC.id}`, { enabled: false });
  let err = null; try { await ask(); } catch (e) { err = e; }
  check('a connection that is off is not called', err && err.status === 409 && err.code === 'disabled', String(err));
  await api('POST', `/connections/${look.id}/test`);

  section('C. Nothing that passed through is kept');
  for (const t of TABLES) check(`${t} holds none of it`, !LEAK.test(await dump([t])));
  const enc = (await pg.query(`SELECT auth_secret_enc FROM gate_connections WHERE id = $1`, [oddC.id])).rows[0].auth_secret_enc;
  check('the bank API\'s secret is sealed, and opens with our key only', require('../gate/services/crypto').open(enc) === 'ok' && !enc.includes('ok'), enc);
  check('the server printed none of it', !printed.some(p => LEAK.test(p) && !/^(PASS|FAIL)/.test(p)), printed.filter(p => LEAK.test(p)).slice(0, 2));
  check('nothing was ever written to the records or the policies', !statements.some(s => /\b(INSERT INTO|UPDATE|DELETE FROM)\s+gate_(records|policy_versions|bank_keys)/i.test(s)), statements.filter(s => /gate_(records|policy)/.test(s)));

  section('D. What came out');
  for (const [m, p] of [['GET', '/policy'], ['PUT', '/policy/draft'], ['POST', '/policy/learn'], ['POST', '/policy/sign'], ['GET', '/policy/versions'], ['POST', '/test'], ['GET', '/sample'], ['POST', `/connections/${look.id}/call`], ['GET', '/mock-bank/public-key'], ['DELETE', `/records/${oldId}`], ['PUT', `/records/${oldId}`]]) {
    r = await api(m, p, m === 'GET' ? undefined : { recordId: oldId, records: two, record: two[0] });
    check(`${m} ${p.replace(/[0-9a-f-]{36}/, ':id')} is gone`, r.status === 404 && !r.json, r.text.slice(0, 80));
  }
  const src = ['routes', 'services/intake', 'services/connections', 'services/crypto', 'services/history', 'services/log', 'services/keys', 'mockBank/bank', 'mockBank/router', 'index', 'harness'].map(f => fs.readFileSync(path.join(SERVER, 'gate', `${f}.js`), 'utf8')).join('\n');
  check('no code signs, seals for the bank, detects or reads the policy', !/publicEncrypt|privateDecrypt|signPolicy|classify|GATE_(TOKEN|SIGNING)_KEY|builder\/protection|FROM gate_policy_versions|gate_bank_keys/.test(src));
  check('no code deletes or changes old records', !/(INSERT INTO|UPDATE|DELETE FROM)\s+gate_(records|policy_versions|bank_keys)/i.test(src));

  section('E. The rows of before');
  check('policies, the bank\'s key and records are exactly as they were', (await dump(OLD)) === before);
  check('the old log row too', JSON.stringify((await pg.query(`SELECT * FROM gate_log ORDER BY id LIMIT 1`)).rows) === beforeLog);
  const mb = (await pg.query(`SELECT * FROM gate_mockbank_keys`)).rows;
  check('the mock bank\'s old key pair stays, only its secret changed', mb.length === 1 && mb[0].private_key_pem === priv && mb[0].public_key_pem === pub && mb[0].api_secret_hash !== 'x');
  check('…so what was sealed still opens at the bank', crypto.privateDecrypt({ key: mb[0].private_key_pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(JSON.parse(before).gate_records[0].data.pass?.enc || JSON.parse(before).gate_records[1].data.pass.enc, 'base64')).toString() === 'OLD-PASS-1');
  r = await api('GET', '/records');
  check('the old records list, without the answers as rows', r.json.records.length === 1 && r.json.records[0].externalRef === 'OLD-1', r.text);
  r = await api('GET', `/records/${oldId}`);
  check('one old record, with the bank\'s answer', r.json.record.answers.length === 1 && r.json.record.data.name.v === 'OLD-NAME' && r.json.record.data.phone.t === 'TKN-TEL-1', r.text);
  check('…sealed values are not handed out, only that they are sealed', !r.text.includes(sealed) && r.json.record.data.pass.sealed === true && !('sealed' in r.json.record.data.name), r.text);
  check('an unknown record is 404', (await api('GET', `/records/${crypto.randomUUID()}`)).status === 404);
  check('a wrong id is 404, not an error', (await api('GET', '/records/abc')).status === 404);
  const lg = (await api('GET', '/log?limit=500')).json.log;
  check('the log lists the old rows with the new', lg.some(x => x.kind === 'policy_signed' && x.policyVersion === 1) && lg.some(x => x.kind === 'inbound'));

  section('F. Keys, connections, doors');
  r = await api('GET', '/overview');
  check('the numbers: keys, connections, today — no policy, no bank key', Object.keys(r.json).join() === 'configured,keys,connections,today' && r.json.keys.active === 1 && r.json.today.some(t => t.kind === 'inbound' && t.status === 'rejected'), r.text);
  r = await api('GET', '/keys');
  check('a key is shown once: the list has its prefix only', !r.text.includes(key.key) && r.json.keys[0].prefix === key.prefix, r.text);
  check('a key needs a name', (await api('POST', '/keys', { name: ' ' })).status === 400);
  await api('DELETE', `/keys/${key.id}`);
  check('a revoked key is refused', (await api('POST', '/v1/records', two[0], auth)).status === 401);
  check('revoking it twice is 404', (await api('DELETE', `/keys/${key.id}`)).status === 404);
  for (const [name, b] of [['http', { url: 'http://bank.example/x' }], ['no name', { name: '' }], ['a wrong kind', { kind: 'push' }], ['a wrong url', { url: 'bank' }], ['fields that are not names', { sendFields: [1] }]]) {
    r = await api('POST', '/connections', { kind: 'lookup', name: 'n', url: 'https://bank.example/x', ...b });
    check(`a connection with ${name} is refused`, r.status === 400 && r.json.code === 'bad_connection', r.text);
  }
  r = await api('GET', '/connections');
  check('connections never carry their secret', !/auth_secret|authSecret|Bearer/.test(r.text) && r.json.connections.every(x => x.hasSecret), r.text);
  check('deleting a connection works', (await api('DELETE', `/connections/${oddC.id}`)).status === 200 && (await api('DELETE', `/connections/${oddC.id}`)).status === 404);
  for (const [m, p] of [['GET', '/overview'], ['GET', '/keys'], ['POST', '/keys'], ['GET', '/connections'], ['POST', '/connections'], ['PUT', `/connections/${look.id}`], ['DELETE', `/connections/${look.id}`], ['POST', `/connections/${look.id}/test`], ['POST', '/setup/mock-bank'], ['POST', '/upload'], ['GET', '/records'], ['GET', `/records/${oldId}`], ['GET', '/log']]) {
    r = await api(m, p, m === 'GET' ? undefined : {}, { 'x-no': '1' });
    check(`${m} ${p.replace(/[0-9a-f-]{36}/, ':id')} needs a signed-in person`, r.status === 401 && r.json && r.json.code === 'signed_out', r.text.slice(0, 80));
  }
  check('the mock bank needs its secret', (await api('POST', '/mock-bank/customers/lookup', { ref: 1, fields: {} }, { authorization: 'Bearer mb_x' })).status === 401);

  // A server without the key, in a fresh copy of the modules. A fresh database: the mock bank makes its first row.
  delete process.env.GATE_SECRET_KEY;
  for (const k of Object.keys(require.cache)) if (/[\\/]gate[\\/]/.test(k)) delete require.cache[k];
  const app2 = express();
  app2.use(express.json());
  app2.use('/api/gate', require('../gate/routes').createGateRouter({ requireAdmin: (req, _res, next) => { req.gateActor = 't'; next(); } }));
  const s2 = app2.listen(0, '127.0.0.1');
  await new Promise(d => s2.on('listening', d));
  const go = (p, body) => fetch(`http://127.0.0.1:${s2.address().port}/api/gate${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, json: await x.json() }));
  for (const [p, b] of [['/v1/records', two[0]], ['/upload', { records: two }], ['/setup/mock-bank', {}]]) {
    const x = await go(p, b);
    check(`without GATE_SECRET_KEY ${p} answers 503`, x.status === 503 && x.json.code === 'gate_not_configured', x);
  }
  process.env.GATE_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  await pg.query('DELETE FROM gate_mockbank_keys'); // this database is the test's own
  const x = await go('/setup/mock-bank', {});
  const fresh = (await pg.query('SELECT * FROM gate_mockbank_keys')).rows;
  check('on a new environment the mock bank gets a secret and no key pair', x.status === 200 && fresh.length === 1 && fresh[0].private_key_pem === '' && fresh[0].api_secret_hash.length === 64, x);
  const again = await go(`/connections/${x.json.connections[0].id}/test`, {});
  check('…and works', again.json.ok === true, again);

  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('FAILED', e); process.exit(1); });
