#!/usr/bin/env node
/**
 * The management center's "צוות" page (Team) — offline battery.
 * No database, no Google, no model, no env file.
 *
 *   node scripts/test-manage-team.js
 *
 * A stand-in for services/db.pg holds builder_access, builder_people,
 * manage_access, a few agents and the session secret; its DELETEs evaluate
 * their own "more than one left" count, and its transactions are recorded.
 * Then the real routes are mounted on a local port —
 * builder/routes/manageRoute.js (/api/manage/team) and the Builder MCP's
 * read-only /access — and driven with real session tokens.
 *
 *   A. validation: one address, trimmed + lowercased; never a domain
 *   B. who: every-agent managers only (401 / 403 not_all, nothing written)
 *   C. the list: union, names, last sign-in, domain rules, per-agent line
 *   D. writes: add, switches, remove; granted_by; the Builder cache drops
 *   E. guards: own switch, last Builder address, last every-agent manager
 *   F. the access lock off: nothing of builder_access is read or written
 *   G. the MCP lists it and cannot grant; the manifest classifies the routes
 */

const path = require('path');
const express = require('express');

// ─── Stand-ins ─────────────────────────────────────────────────────

const T0 = new Date('2026-11-30T08:00:00Z');
const config = new Map();
let nextId = 100;
const RULES = [
  { id: 1, kind: 'domain', value: 'lybi.ai', note: 'Everyone at Lybi', granted_by: 'migration 076', created_at: T0 },
  { id: 2, kind: 'email', value: 'ext@gmail.com', note: null, granted_by: 'shlomi@lybi.ai', created_at: T0 },
  { id: 3, kind: 'email', value: 'kosta@bank.co.il', note: null, granted_by: 'shlomi@lybi.ai', created_at: T0 },
];
const GRANTS = [
  { id: 1, email: 'shlomi@lybi.ai', agent_id: null, note: 'Lybi team', granted_by: 'migration 070', created_at: T0 },
  { id: 2, email: 'noa@lybi.ai', agent_id: null, note: 'Lybi team', granted_by: 'migration 070', created_at: T0 },
  { id: 3, email: 'super@acme.com', agent_id: 'agent_other', note: null, granted_by: null, created_at: T0 },
  { id: 4, email: 'super@acme.com', agent_id: 'agent_acme', note: null, granted_by: null, created_at: T0 },
];
const PEOPLE = new Map([
  ['noa@lybi.ai', { email: 'noa@lybi.ai', name: 'Noa', hd: 'lybi.ai', last_signed_in_at: T0, blocked_at: null }],
  ['ext@gmail.com', { email: 'ext@gmail.com', name: 'Ext Person', hd: null, last_signed_in_at: T0, blocked_at: null }],
  ['kosta@bank.co.il', { email: 'kosta@bank.co.il', name: 'kosta@bank.co.il', hd: null, last_signed_in_at: null, blocked_at: null }],
]);
const AGENTS = [
  { id: 'agent_acme', slug: 'acme', name: 'Acme bank', archived_at: null },
  { id: 'agent_other', slug: 'other', name: 'Other', archived_at: null },
];
const queries = [];
const tx = []; // what the transactions ran, in order

const rows = r => ({ rows: r, rowCount: r.length });
const agentOf = id => AGENTS.find(a => a.id === id);

function run(sql, p = []) {
  queries.push(sql);
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/INSERT INTO provider_config/.test(s)) { if (!config.has(p[0])) config.set(p[0], p[1]); return rows([]); }
  if (/FROM provider_config/.test(s)) return rows(config.has(p[0]) ? [{ value: config.get(p[0]) }] : []);

  // builder_access
  if (s === 'SELECT kind, value FROM builder_access') return rows(RULES.map(r => ({ kind: r.kind, value: r.value })));
  if (/^SELECT kind, value, note, granted_by, created_at FROM builder_access ORDER BY kind, value$/.test(s)) {
    return rows([...RULES].sort((a, b) => a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value)));
  }
  if (/^INSERT INTO builder_access \(kind, value, note, granted_by\) VALUES \('email', \$1, \$2, \$3\) ON CONFLICT \(kind, value\) DO NOTHING$/.test(s)) {
    if (!RULES.some(r => r.kind === 'email' && r.value === p[0])) RULES.push({ id: nextId++, kind: 'email', value: p[0], note: p[1], granted_by: p[2], created_at: new Date() });
    return rows([]);
  }
  if (/^DELETE FROM builder_access WHERE kind = 'email' AND value = \$1 AND \(SELECT count\(\*\) FROM builder_access\) > 1 RETURNING id$/.test(s)) {
    if (RULES.length <= 1) return rows([]);
    const i = RULES.findIndex(r => r.kind === 'email' && r.value === p[0]);
    return i < 0 ? rows([]) : rows(RULES.splice(i, 1).map(r => ({ id: r.id })));
  }
  if (/^SELECT 1 FROM builder_access WHERE kind = 'email' AND value = \$1$/.test(s)) return rows(RULES.filter(r => r.kind === 'email' && r.value === p[0]).map(() => ({ '?column?': 1 })));

  // builder_people
  if (/FROM builder_people WHERE email = ANY\(\$1::text\[\]\)/.test(s)) return rows(p[0].filter(e => PEOPLE.has(e)).map(e => PEOPLE.get(e)));
  if (/FROM builder_people WHERE email = \$1/.test(s)) return rows(PEOPLE.has(p[0]) ? [PEOPLE.get(p[0])] : []);

  // manage_access
  if (/^SELECT agent_id FROM manage_access WHERE email = \$1$/.test(s)) return rows(GRANTS.filter(g => g.email === p[0]).map(g => ({ agent_id: g.agent_id })));
  if (/FROM manage_access m/.test(s)) {
    return rows(GRANTS.map(g => {
      const a = agentOf(g.agent_id);
      return { ...g, slug: a ? a.slug : null, name: a ? a.name : null };
    }).sort((x, y) => (x.agent_id !== null) - (y.agent_id !== null) || x.email.localeCompare(y.email)));
  }
  if (/^INSERT INTO manage_access \(email, agent_id, note, granted_by\) VALUES \(\$1, NULL, \$2, \$3\) ON CONFLICT DO NOTHING$/.test(s)) {
    if (!GRANTS.some(g => g.email === p[0] && g.agent_id === null)) GRANTS.push({ id: nextId++, email: p[0], agent_id: null, note: p[1], granted_by: p[2], created_at: new Date() });
    return rows([]);
  }
  if (/^DELETE FROM manage_access WHERE email = \$1 AND agent_id IS NULL AND \(SELECT count\(\*\) FROM manage_access WHERE agent_id IS NULL\) > 1 RETURNING id$/.test(s)) {
    if (GRANTS.filter(g => g.agent_id === null).length <= 1) return rows([]);
    const i = GRANTS.findIndex(g => g.email === p[0] && g.agent_id === null);
    return i < 0 ? rows([]) : rows(GRANTS.splice(i, 1).map(g => ({ id: g.id })));
  }
  if (/^SELECT 1 FROM manage_access WHERE email = \$1 AND agent_id IS NULL$/.test(s)) return rows(GRANTS.filter(g => g.email === p[0] && g.agent_id === null).map(() => ({ '?column?': 1 })));

  // agents (me → every agent)
  if (/a\.id = ANY/.test(s)) return rows(AGENTS.filter(a => !p[0] || p[0].includes(a.id)));
  throw new Error(`unexpected query in the stand-in: ${s.slice(0, 120)}`);
}

let inTx = false;
const fakeDb = {
  async query(sql, p) {
    if (/DELETE/.test(sql) && /count\(\*\)/.test(sql)) throw new Error('a guarded DELETE ran outside its transaction');
    return run(sql, p);
  },
  async getClient() {
    let released = false;
    return {
      async query(sql, p) {
        if (released) throw new Error('query on a released client');
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s === 'BEGIN') { inTx = true; tx.push('BEGIN'); return rows([]); }
        if (s === 'COMMIT' || s === 'ROLLBACK') { inTx = false; tx.push(s); return rows([]); }
        if (/pg_advisory_xact_lock/.test(s)) { tx.push(`lock:${p[0]}`); return rows([{}]); }
        if (!inTx) throw new Error('outside BEGIN');
        tx.push(/DELETE FROM (\w+)/.exec(s)?.[1] || 'query');
        return run(sql, p);
      },
      release() { released = true; tx.push('release'); },
    };
  },
  getDrizzle() { throw new Error('no drizzle in the offline battery'); },
  close: async () => {},
};
const dbPath = require.resolve(path.join(__dirname, '..', 'services', 'db.pg'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

process.env.LYBI_ACCESS = 'on';

const manageSession = require('../builder/services/manageSession');
const manageTeam = require('../builder/services/manageTeam');
const people = require('../access/people');
const manifest = require('../access/manifest');

let fails = 0;
let passes = 0;
function check(name, cond, extra = '') {
  if (cond) passes++; else fails++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra && !cond ? ` — ${extra}` : ''}`);
}
const HEBREW = /[֐-׿]/;
const snapshot = () => JSON.stringify({ RULES, GRANTS });

(async () => {
  // ─── A. Validation ──────────────────────────────────────────────
  console.log('\n-- A. validation');
  const codeOf = v => { try { manageTeam.validateEmail(v); return 'ok'; } catch (e) { return e.code; } };
  check('trims and lowercases one address', manageTeam.validateEmail('  Noa@Lybi.AI ') === 'noa@lybi.ai');
  check('a company address and a Gmail are fine', ['first.last+x@bank.co.il', 'someone@gmail.com', "o'neil@x-y.com"].every(v => codeOf(v) === 'ok'));
  check('a bare domain → domain_not_email', ['lybi.ai', '@lybi.ai', ' LYBI.AI ', '@bank.co.il'].every(v => codeOf(v) === 'domain_not_email'));
  const bad = ['', '   ', 'noa', 'a@b', 'a b@x.com', 'a@@x.com', 'a@b@x.com', '*@lybi.ai', 'noa@lybi.ai, hila@lybi.ai',
    'noa@lybi.ai hila@lybi.ai', 'noa@.ai', 'noa@lybi.', 'noa@lybi..ai', '@', `${'x'.repeat(250)}@x.com`, null, undefined];
  const wrong = bad.filter(v => codeOf(v) !== 'bad_email');
  check('anything else that is not one address → bad_email', wrong.length === 0, JSON.stringify(wrong));
  try { manageTeam.validateEmail('lybi.ai'); } catch (e) { check('…with a Hebrew sentence and status 400', e.status === 400 && HEBREW.test(e.message)); }

  // ─── The routes ─────────────────────────────────────────────────
  const app = express();
  app.use(express.json());
  app.use('/api/manage', require('../builder/routes/manageRoute'));
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  const srv = app.listen(0);
  const port = srv.address().port;
  const call = async (method, p, { token, body } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* text */ }
    return { status: r.status, text, json };
  };
  const tokenOf = async email => (await manageSession.issue({ email, name: email.split('@')[0] })).token;
  const enc = encodeURIComponent;
  const find = (r, email) => r.json && r.json.people && r.json.people.find(p => p.email === email);

  try {
    const shlomi = await tokenOf('shlomi@lybi.ai');
    const noa = await tokenOf('noa@lybi.ai');
    const superT = await tokenOf('super@acme.com');

    // ─── B. Who ───────────────────────────────────────────────────
    console.log('\n-- B. every-agent managers only');
    check('no token → 401', (await call('GET', '/api/manage/team')).status === 401);
    const before = snapshot();
    const refused = await Promise.all([
      call('GET', '/api/manage/team', { token: superT }),
      call('POST', '/api/manage/team', { token: superT, body: { email: 'x@gmail.com', builder: true, manage: true } }),
      call('PATCH', `/api/manage/team/${enc('noa@lybi.ai')}`, { token: superT, body: { manage: false } }),
      call('DELETE', `/api/manage/team/${enc('ext@gmail.com')}`, { token: superT }),
    ]);
    check('a per-agent manager → 403 not_all on GET / POST / PATCH / DELETE', refused.every(r => r.status === 403 && r.json.code === 'not_all'), refused.map(r => r.status).join());
    check('…and nothing was written', snapshot() === before);

    // ─── C. The list ──────────────────────────────────────────────
    console.log('\n-- C. the list');
    const list = await call('GET', '/api/manage/team', { token: shlomi });
    check('GET → 200, the lock is on, the domain rule read only', list.status === 200 && list.json.builderLock === true
      && JSON.stringify(list.json.domains) === '[{"value":"lybi.ai","note":"Everyone at Lybi"}]', list.text.slice(0, 300));
    check('one row per address: the email rules + every manage_access address',
      list.json.people.map(p => p.email).sort().join() === 'ext@gmail.com,kosta@bank.co.il,noa@lybi.ai,shlomi@lybi.ai,super@acme.com');
    const noaRow = find(list, 'noa@lybi.ai');
    check('noa: the name from builder_people, in through the domain, every agent, sign-in known',
      noaRow.name === 'Noa' && noaRow.builder === false && noaRow.builderVia === 'lybi.ai' && noaRow.manageAll === true
      && noaRow.signInKnown === true && noaRow.lastSignedInAt === T0.toISOString(), JSON.stringify(noaRow));
    const kosta = find(list, 'kosta@bank.co.il');
    check('a name that is the address itself → no name; never signed in → null, but known',
      kosta.name === null && kosta.builder === true && kosta.lastSignedInAt === null && kosta.signInKnown === true);
    const sup = find(list, 'super@acme.com');
    check('a per-agent manager: both switches off, the agents by name (read-only line), sign-in not known',
      sup.builder === false && sup.manageAll === false && sup.builderVia === null && sup.signInKnown === false
      && sup.agents.map(a => a.name).join() === 'Acme bank,Other' && sup.agents.every(a => a.slug));
    check('counts: Builder rules (the domain included) and every-agent managers', list.json.counts.builder === 3 && list.json.counts.manageAll === 2);
    check('rows by name / address', list.json.people[0].email === 'ext@gmail.com');
    check('no ids, notes or who granted on the page', !/"(id|note|grantedBy|granted_by|hd)"/.test(list.text.replace(/"domains":\[[^\]]*\]/, '')));
    check('same content in either scope (one environment-wide list)', !list.json.scope);

    // ─── D. Writes ────────────────────────────────────────────────
    console.log('\n-- D. writes');
    check('before: the new address does not open the Builder', (await people.allowedBy({ email: 'new@gmail.com' })) === false); // primes the 30 s cache
    const add = await call('POST', '/api/manage/team', { token: shlomi, body: { email: '  New@Gmail.com ', builder: true, manage: false } });
    const newRule = RULES.find(r => r.value === 'new@gmail.com');
    check('add: 201 with the whole list, Builder on by itself', add.status === 201 && find(add, 'new@gmail.com')?.builder === true && find(add, 'new@gmail.com')?.manageAll === false, add.text.slice(0, 200));
    check('…an `email` rule, lowercased, granted_by = the signed-in manager, noted',
      newRule && newRule.kind === 'email' && newRule.granted_by === 'shlomi@lybi.ai' && newRule.note === manageTeam.NOTE);
    check('…no every-agent grant', !GRANTS.some(g => g.email === 'new@gmail.com'));
    check('…and the Builder lets them in at once (the 30 s cache was dropped)', (await people.allowedBy({ email: 'new@gmail.com' })) === true);

    const n0 = snapshot();
    const refusals = {
      domain: await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'lybi.ai', builder: true } }),
      at: await call('POST', '/api/manage/team', { token: shlomi, body: { email: '@acme.com', builder: true } }),
      bad: await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'not an email', builder: true } }),
      nothing: await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'z@gmail.com', builder: false, manage: false } }),
      exists: await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'EXT@gmail.com', builder: true, manage: true } }),
    };
    check('add a domain → 400 domain_not_email', refusals.domain.status === 400 && refusals.domain.json.code === 'domain_not_email' && refusals.at.json.code === 'domain_not_email');
    check('add junk → 400 bad_email; nothing chosen → 400 nothing_chosen', refusals.bad.json.code === 'bad_email' && refusals.nothing.json.code === 'nothing_chosen');
    check('add someone already on the team → 409 person_exists', refusals.exists.status === 409 && refusals.exists.json.code === 'person_exists');
    check('…each with a Hebrew sentence the page shows', Object.values(refusals).every(r => HEBREW.test(r.json.error)));
    check('…and nothing was written', snapshot() === n0);

    const addBoth = await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'both@lybi.ai', builder: true, manage: true } });
    check('add with both switches', addBoth.status === 201 && find(addBoth, 'both@lybi.ai')?.builder && find(addBoth, 'both@lybi.ai')?.manageAll);
    const addSuper = await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'super@acme.com', builder: true } });
    check('a per-agent manager may be added (their per-agent grants stay)', addSuper.status === 201 && find(addSuper, 'super@acme.com').builder === true
      && GRANTS.filter(g => g.email === 'super@acme.com').length === 2);

    const on = await call('PATCH', `/api/manage/team/${enc('new@gmail.com')}`, { token: shlomi, body: { manage: true } });
    check('switch on: every agent for new@gmail.com', on.status === 200 && find(on, 'new@gmail.com').manageAll === true
      && GRANTS.find(g => g.email === 'new@gmail.com' && g.agent_id === null)?.granted_by === 'shlomi@lybi.ai');
    const again = await call('PATCH', `/api/manage/team/${enc('new@gmail.com')}`, { token: shlomi, body: { manage: true } });
    check('…on again changes nothing', again.status === 200 && GRANTS.filter(g => g.email === 'new@gmail.com').length === 1);
    const n1 = snapshot();
    check('a PATCH with both switches / none / not a boolean → 400 bad_change, nothing written',
      (await call('PATCH', `/api/manage/team/${enc('new@gmail.com')}`, { token: shlomi, body: { manage: false, builder: false } })).json.code === 'bad_change'
      && (await call('PATCH', `/api/manage/team/${enc('new@gmail.com')}`, { token: shlomi, body: {} })).json.code === 'bad_change'
      && (await call('PATCH', `/api/manage/team/${enc('new@gmail.com')}`, { token: shlomi, body: { manage: 'false' } })).json.code === 'bad_change'
      && snapshot() === n1);
    check('a PATCH on a domain address → 400 domain_not_email', (await call('PATCH', `/api/manage/team/${enc('lybi.ai')}`, { token: shlomi, body: { builder: true } })).json.code === 'domain_not_email'
      && snapshot() === n1);

    tx.length = 0;
    const off = await call('PATCH', `/api/manage/team/${enc('ext@gmail.com')}`, { token: shlomi, body: { builder: false } });
    check('switch off the Builder: the rule is gone; their name and sign-in stay on the row', off.status === 200 && !RULES.some(r => r.value === 'ext@gmail.com')
      && !find(off, 'ext@gmail.com'), off.text.slice(0, 200));
    check('…in a transaction under its advisory lock, client released',
      JSON.stringify(tx) === JSON.stringify(['BEGIN', 'lock:builder_access:email', 'builder_access', 'COMMIT', 'release']), JSON.stringify(tx));
    check('…and the Builder refuses them at once', (await people.allowedBy({ email: 'ext@gmail.com' })) === false);

    tx.length = 0;
    const offM = await call('PATCH', `/api/manage/team/${enc('both@lybi.ai')}`, { token: noa, body: { manage: false } });
    check('switch off every agent (by another manager)', offM.status === 200 && find(offM, 'both@lybi.ai').manageAll === false && find(offM, 'both@lybi.ai').builder === true
      && JSON.stringify(tx) === JSON.stringify(['BEGIN', 'lock:manage_access:all', 'manage_access', 'COMMIT', 'release']), JSON.stringify(tx));
    check('switch off what is already off → 200, nothing changes', (await call('PATCH', `/api/manage/team/${enc('both@lybi.ai')}`, { token: shlomi, body: { manage: false } })).status === 200);

    const rm = await call('DELETE', `/api/manage/team/${enc('super@acme.com')}`, { token: shlomi });
    check('remove: both off — the per-agent grants stay, so the row stays with its read-only line',
      rm.status === 200 && find(rm, 'super@acme.com')?.builder === false && find(rm, 'super@acme.com')?.agents.length === 2
      && GRANTS.filter(g => g.email === 'super@acme.com').length === 2 && !RULES.some(r => r.value === 'super@acme.com'));
    const rm2 = await call('DELETE', `/api/manage/team/${enc('New@gmail.com')}`, { token: shlomi });
    check('remove someone with both switches: both rows go, the row leaves the list', rm2.status === 200 && !find(rm2, 'new@gmail.com')
      && !RULES.some(r => r.value === 'new@gmail.com') && !GRANTS.some(g => g.email === 'new@gmail.com'));
    check('remove someone not on the team → 404 not_in_team', (await call('DELETE', `/api/manage/team/${enc('super@acme.com')}`, { token: shlomi })).json?.code === 'not_in_team'
      && (await call('DELETE', `/api/manage/team/${enc('nobody@x.com')}`, { token: shlomi })).status === 404);

    // ─── E. Guards ────────────────────────────────────────────────
    console.log('\n-- E. guards');
    const n2 = snapshot();
    const own = [
      await call('PATCH', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: shlomi, body: { manage: false } }),
      await call('PATCH', `/api/manage/team/${enc(' SHLOMI@lybi.ai')}`, { token: shlomi, body: { manage: false } }),
      await call('DELETE', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: shlomi }),
    ];
    check('nobody turns off their own every-agent switch or removes themselves → 403 own_switch', own.every(r => r.status === 403 && r.json.code === 'own_switch' && HEBREW.test(r.json.error)), own.map(r => r.text).join(' | '));
    check('…nothing written', snapshot() === n2);
    const ownOn = await call('PATCH', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: shlomi, body: { builder: true } });
    check('turning their own switch ON is fine', ownOn.status === 200 && find(ownOn, 'shlomi@lybi.ai').builder === true);
    check('…but not off again → 403 own_switch', (await call('PATCH', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: shlomi, body: { builder: false } })).json?.code === 'own_switch'
      && RULES.some(r => r.value === 'shlomi@lybi.ai'));

    // Builder addresses now: kosta, both, shlomi. Leave shlomi's alone.
    await call('PATCH', `/api/manage/team/${enc('kosta@bank.co.il')}`, { token: shlomi, body: { builder: false } });
    await call('PATCH', `/api/manage/team/${enc('both@lybi.ai')}`, { token: shlomi, body: { builder: false } });
    check('(set-up) one Builder address left: shlomi', RULES.filter(r => r.kind === 'email').map(r => r.value).join() === 'shlomi@lybi.ai');
    // The domain rule stays for good, so a lone named address is never "the last": it can be removed.
    const viaDomain = await call('PATCH', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: noa, body: { builder: false } });
    check('domain rule + one email rule: turning that email off succeeds (the domain rule still opens the Builder)',
      viaDomain.status === 200 && !RULES.some(r => r.value === 'shlomi@lybi.ai') && RULES.some(r => r.kind === 'domain'), viaDomain.text);
    await call('PATCH', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: noa, body: { builder: true } });
    // Now the true last rule: take the domain row away for these checks, put it back after.
    const domainRow = RULES.splice(RULES.findIndex(r => r.kind === 'domain'), 1)[0];
    people._resetForTests();
    check('(set-up) no domain rule, shlomi\'s address is the only rule', RULES.length === 1 && RULES[0].value === 'shlomi@lybi.ai');
    const n3 = snapshot();
    const last = await call('PATCH', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: noa, body: { builder: false } });
    check('never the last Builder address → 409 last_builder (by another manager)', last.status === 409 && last.json.code === 'last_builder' && HEBREW.test(last.json.error), last.text);
    check('…the rule is still there (the DELETE itself refused it)', snapshot() === n3 && RULES.some(r => r.value === 'shlomi@lybi.ai'));
    const lastRm = await call('DELETE', `/api/manage/team/${enc('shlomi@lybi.ai')}`, { token: noa });
    check('remove the holder of the last Builder address → 409 last_builder, and NOTHING removed (not even their every-agent grant)',
      lastRm.json?.code === 'last_builder' && snapshot() === n3);

    // The last every-agent manager: through the API the caller is one, so the
    // own-switch guard comes first; the service guards it for any caller.
    await call('PATCH', `/api/manage/team/${enc('noa@lybi.ai')}`, { token: shlomi, body: { manage: false } });
    check('(set-up) one every-agent manager left: shlomi', GRANTS.filter(g => g.agent_id === null).map(g => g.email).join() === 'shlomi@lybi.ai');
    check('…and noa, no longer one, is shut out of the page at once', (await call('GET', '/api/manage/team', { token: noa })).status === 403);
    const n4 = snapshot();
    let lastM = null;
    try { await manageTeam.set('shlomi@lybi.ai', { manage: false }, { email: 'someone@else.com' }); } catch (e) { lastM = e; }
    check('never the last every-agent manager → 409 last_manager', lastM && lastM.status === 409 && lastM.code === 'last_manager' && HEBREW.test(lastM.message));
    let lastMRm = null;
    try { await manageTeam.remove('shlomi@lybi.ai', { email: 'someone@else.com' }); } catch (e) { lastMRm = e; }
    check('…nor by removing them (nothing removed)', lastMRm && ['last_builder', 'last_manager'].includes(lastMRm.code) && snapshot() === n4);
    check('the guarded DELETE on its own refuses the last row', (await require('../builder/services/manageAccess').revokeAll('shlomi@lybi.ai')) === 'last'
      && (await people.revokeEmail('shlomi@lybi.ai')) === 'last' && snapshot() === n4);
    check('…and says "none" for an address that has no row', (await people.revokeEmail('nobody@x.com')) === 'none');
    RULES.unshift(domainRow);
    people._resetForTests();

    // ─── F. The lock off ──────────────────────────────────────────
    console.log('\n-- F. the access lock off');
    delete process.env.LYBI_ACCESS;
    queries.length = 0;
    const offList = await call('GET', '/api/manage/team', { token: shlomi });
    check('GET: builderLock false, no domains, no Builder switch, sign-ins not known',
      offList.status === 200 && offList.json.builderLock === false && offList.json.domains.length === 0
      && offList.json.people.every(p => !p.builder && !p.builderVia && !p.signInKnown && p.lastSignedInAt === null), offList.text.slice(0, 300));
    check('…and builder_access / builder_people were never read (they may not exist here)', !queries.some(q => /builder_access|builder_people/.test(q)));
    const n5 = snapshot();
    check('Builder writes → 409 builder_lock_off, nothing written',
      (await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'q@gmail.com', builder: true, manage: true } })).json?.code === 'builder_lock_off'
      && (await call('PATCH', `/api/manage/team/${enc('noa@lybi.ai')}`, { token: shlomi, body: { builder: true } })).json?.code === 'builder_lock_off'
      && snapshot() === n5);
    const mOnly = await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'noa@lybi.ai', manage: true } });
    check('…the every-agent switch still works', mOnly.status === 201 && find(mOnly, 'noa@lybi.ai').manageAll === true);
    const mcpOff = await call('GET', '/builder/mcp/access');
    check('MCP /access with the lock off: one line, the Builder is open', mcpOff.status === 200 && /the Builder is open/.test(mcpOff.text) && !/builder_access/.test(queries.join()));
    process.env.LYBI_ACCESS = 'on';

    // ─── G. The MCP + the manifest ────────────────────────────────
    console.log('\n-- G. the MCP lists it, never grants; the manifest');
    await call('POST', '/api/manage/team', { token: shlomi, body: { email: 'ext@gmail.com', builder: true } });
    const mcp = await call('GET', '/builder/mcp/access');
    check('MCP /access: the domain rule and the named addresses', mcp.status === 200 && /Whole domains \(1\):/.test(mcp.text) && mcp.text.includes('every address @lybi.ai')
      && /Named addresses \(2\):/.test(mcp.text) && mcp.text.includes('- ext@gmail.com') && mcp.text.includes('granted by shlomi@lybi.ai'), mcp.text);
    check('…the every-agent managers by name', /Every-agent managers \(2\): noa@lybi\.ai, shlomi@lybi\.ai\./.test(mcp.text));
    check('…the grants as before ("N address(es), M grant(s)")', /\d+ address\(es\), \d+ grant\(s\)/.test(mcp.text) && mcp.text.includes('super@acme.com → Acme bank (acme)'));
    check('…says where granting happens (the team page), never here', mcp.text.includes('/lybi/manage/all/team') && /Never through this MCP/.test(mcp.text));
    const n6 = snapshot();
    const mcpWrites = await Promise.all(['POST', 'PATCH', 'DELETE', 'PUT'].map(m => call(m, '/builder/mcp/access', { body: { email: 'x@y.z', builder: true } })));
    const mcpTeam = await Promise.all(['GET', 'POST'].map(m => call(m, '/builder/mcp/team', m === 'GET' ? {} : { body: { email: 'x@y.z', builder: true } })));
    check('the MCP has no write on access, and no team route', mcpWrites.every(r => r.status === 404) && mcpTeam.every(r => r.status === 404) && snapshot() === n6);

    const rule = (m, p) => manifest.ruleFor(m, p);
    check('manifest: every /api/manage/team route is "own" (the route checks by itself)',
      ['GET /api/manage/team', 'POST /api/manage/team', 'PATCH /api/manage/team/noa%40lybi.ai', 'DELETE /api/manage/team/noa@lybi.ai']
        .every(x => { const [m, p] = x.split(' '); return rule(m, p).access === 'own'; }));
  } finally {
    srv.close();
  }

  console.log(`\n${fails === 0 ? `ALL PASS (${passes})` : `${fails} FAILED`}`);
  process.exit(fails === 0 ? 0 : 1);
})().catch(err => { console.error('BATTERY ERROR:', err); process.exit(1); });
