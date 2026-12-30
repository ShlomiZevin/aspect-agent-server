#!/usr/bin/env node
/**
 * The error registry (task #1046) — offline battery. No database, no network,
 * no model calls; ERROR_ALERTS and Gmail are never touched.
 *
 *   node scripts/test-error-registry.js
 *
 *   A. the registry is complete: every kind, area and report point has what
 *      the platform reads from it
 *   B. every report point in the source code is registered: each code passed to
 *      errorCenter.record / recordNow / swallowed, and every registered code is
 *      used somewhere (no stale entries)
 *   C. the tables built from the registry are the ones the platform had before
 *      #1046 (errorRules.RULES — the oracle is written out below)
 *   D. alerts: with the default settings, every kind × source × conversation ×
 *      area alerts exactly as the pre-#1046 isAlertable did (the oracle below);
 *      a setting changes who gets it and from which severity
 *   E. the settings, on a throwaway Postgres inside this process (PGlite): the
 *      real SQL — save, merge two kinds, reset, a broken read answers the default
 *   F. the doors, mounted alone: GET /api/errors/registry, the management
 *      center's /api/manage/error-center (every-agent only) and the Builder MCP's
 *      /error-center (changes only through a Lybi-team personal link);
 *      #1065: the handling statuses, and the cases behind a kind's count
 *      (/api/manage/error-center/kinds/:kind/cases + the MCP's) on PGlite
 *
 * Add a section when you add to the registry's readers.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

// Stub the database before anything loads it: nothing here may connect.
// Section E points it at a PGlite inside this process.
let E = null;
const dbPath = require.resolve(path.join(ROOT, 'services/db.pg'));
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: async (t, v) => { if (!E) throw new Error('no database in this battery'); return E.query(t, v); },
    getClient: async () => { throw new Error('no client connections in this battery'); },
    initialize: async () => {},
    getDrizzle: () => { throw new Error('no database in this battery'); },
  },
};

const registry = require(path.join(ROOT, 'builder/services/errorRegistry'));
const errorRules = require(path.join(ROOT, 'builder/services/errorRules'));
const errorCenter = require(path.join(ROOT, 'builder/services/errorCenter'));

let passed = 0;
let failed = 0;
const steps = [];
/** Checks run in order, after the file is read (some are async). */
function check(name, fn) { steps.push({ name, fn }); }
const section = t => steps.push({ section: t });
async function runSteps() {
  for (const st of steps) {
    if (st.section) { console.log(`\n${st.section}`); continue; }
    try { await st.fn(); passed++; console.log(`  ✓ ${st.name}`); } catch (e) { failed++; console.log(`  ✗ ${st.name}\n      ${String(e.message).split('\n').join('\n      ')}`); }
  }
}

// ─── A. The registry is complete ───────────────────────────────────
section('A. the registry is complete');

const ICONS = ['message', 'clock', 'busy', 'alert', 'bell', 'sparkle']; // client types/manage.ts ProblemIcon

check('every kind has its names, a severity and the management center words', () => {
  for (const [id, k] of Object.entries(registry.KINDS)) {
    for (const f of ['label', 'title', 'name', 'about']) assert.ok(typeof k[f] === 'string' && k[f].trim(), `${id}.${f}`);
    assert.ok(registry.SEVERITIES.includes(k.severity), `${id}.severity`);
    if (k.severityInTests) assert.ok(registry.SEVERITIES.includes(k.severityInTests), `${id}.severityInTests`);
    const c = k.customer;
    assert.ok(c && c.problem && c.handled && c.reason, `${id}.customer words`);
    assert.ok(['customer', 'shlomi'].includes(c.ask), `${id}.customer.ask`);
    assert.strictEqual(typeof c.transient, 'boolean', `${id}.customer.transient`);
    assert.ok(ICONS.includes(c.icon), `${id}.customer.icon`);
    if (k.retry) assert.ok(k.retry.times === k.retry.waitMs.length, `${id}.retry`);
  }
});

check('every area has its names; every code its meaning, with a known kind if fixed', () => {
  for (const [id, a] of Object.entries(registry.AREAS)) for (const f of ['label', 'phrase', 'part']) assert.ok(a[f], `${id}.${f}`);
  for (const [code, c] of Object.entries(registry.CODES)) {
    assert.ok(/^[a-z][a-z0-9_]*$/.test(code), `code name ${code}`);
    assert.ok(c.about, `${code}.about`);
    if (c.kind) assert.ok(registry.KINDS[c.kind], `${code}.kind ${c.kind}`);
  }
});

check('errorCenter takes its kinds and areas from the registry', () => {
  assert.deepStrictEqual(errorCenter.KINDS, Object.keys(registry.KINDS));
  assert.deepStrictEqual(errorCenter.AREAS, Object.keys(registry.AREAS));
});

check('classify() only ever answers a registered kind', () => {
  const samples = [
    { status: 429 }, { code: 'insufficient_quota' }, { code: 'output_cut_off' }, { code: '57014' }, { code: 'ETIMEDOUT' },
    { message: 'refused for safety' }, { message: 'overloaded' }, { code: 'ENOTFOUND' }, { message: 'x is not a function' }, null,
  ];
  for (const s of samples) assert.ok(registry.KINDS[errorCenter.classify(s)], JSON.stringify(s));
});

check('describe() lists every kind with where it shows', () => {
  const d = registry.describe();
  assert.deepStrictEqual(d.kinds.map(k => k.id), Object.keys(registry.KINDS));
  for (const k of d.kinds) assert.ok(k.where && k.where.admin && k.where.customerSees, k.id);
  assert.deepStrictEqual(d.severities.map(s => s.id), registry.SEVERITIES);
});

// ─── B. Every report point is registered ───────────────────────────
check('#1065: the handling statuses — the error groups\' four, plus "back", each with a Hebrew name', () => {
  assert.deepStrictEqual(registry.STATUSES, ['new', 'looking', 'handled', 'ignored']);
  assert.deepStrictEqual(errorCenter.STATUSES, registry.STATUSES);
  for (const id of [...registry.STATUSES, 'back']) {
    const st = registry.STATUS_NAMES[id];
    assert.ok(st && /[\u0590-\u05FF]/.test(st.name) && st.label, id);
  }
  assert.deepStrictEqual(registry.describe().statuses.map(x => x.id).sort(), [...registry.STATUSES, 'back'].sort());
});

check('#1065: one occurrence\'s handling — handled before it happened = back; no decision = new, no note', () => {
  const at = '2026-12-20T10:00:00Z';
  const h = o => errorCenter.handlingOf({ at, ...o });
  assert.strictEqual(h({ status: 'handled', statusAt: '2026-12-19T10:00:00Z' }).status, 'back');
  assert.strictEqual(h({ status: 'handled', statusAt: '2026-12-21T10:00:00Z' }).status, 'handled');
  assert.strictEqual(h({ status: 'looking', statusAt: '2026-12-19T10:00:00Z', note: 'n', by: 'noa@lybi.ai' }).by, 'noa@lybi.ai');
  const none = h({ status: null, note: 'stale', by: 'x' });
  assert.deepStrictEqual([none.status, none.note, none.by, none.at], ['new', null, null, null]);
  assert.strictEqual(h({ status: 'weird' }).status, 'new');
  assert.strictEqual(h({ status: 'ignored' }).name, registry.STATUS_NAMES.ignored.name);
});

section('B. every report point in the source code is registered');

/** Every .js file under these roots (no node_modules). */
function filesUnder(rel) {
  const out = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) out.push(p);
    }
  };
  const abs = path.join(ROOT, rel);
  if (fs.statSync(abs).isFile()) return [abs];
  walk(abs);
  return out;
}

/** The argument text of a call whose '(' is at `open`, by balanced brackets (strings skipped). */
function argsAt(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') { depth--; if (depth === 0) return src.slice(open + 1, i); }
  }
  throw new Error('unbalanced call');
}

/**
 * The report points whose code is computed, not written out. Each is checked
 * by its own rule below; a NEW computed code fails this battery until it is
 * listed here with its rule.
 */
const COMPUTED = {
  // The add-on's failure code from its addon.error payload — every literal
  // `code: '…'` in addonRunner.js must be registered (checked below).
  'builder/runtime/addonRunner.js': 'e.code || null',
  // The model call's own name (area 'model' — codeIsCallName).
  'services/llm.js': "String(call || 'call').slice(0, 60)",
  // http_<status> (a CODE_PATTERN) or job_failed.
  'builder/services/simulationJobs.js': "err.upstreamStatus ? `http_${err.upstreamStatus}` : 'job_failed'",
};

const SCAN = ['builder', 'services', 'alfred', 'liveData', 'whatsappWebhook', 'voiceChannel', 'server.js'];
const literalCodes = new Map(); // code → [file:line]
const computedSeen = new Map(); // file → code expression
const badAreas = [];
const note = (code, where) => { if (!literalCodes.has(code)) literalCodes.set(code, []); literalCodes.get(code).push(where); };

for (const file of SCAN.flatMap(filesUnder)) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  if (rel === 'builder/services/errorCenter.js') continue; // its own catch-alls: checked below
  const src = fs.readFileSync(file, 'utf8');
  const re = /errorCenter\.(record|recordNow|swallowed)\(/g;
  let m;
  while ((m = re.exec(src))) {
    const line = src.slice(0, m.index).split('\n').length;
    const where = `${rel}:${line}`;
    const args = argsAt(src, m.index + m[0].length - 1);
    if (m[1] === 'swallowed') {
      const sm = args.match(/^[^,]+,\s*'([^']+)'\s*,\s*'([^']+)'/);
      assert.ok(sm, `${where}: swallowed(err, 'area', 'code') with literal area and code`);
      if (!registry.AREAS[sm[1]]) badAreas.push(`${where}: area ${sm[1]}`);
      note(sm[2], where);
      continue;
    }
    const am = args.match(/\barea:\s*'([^']+)'/);
    if (am && !registry.AREAS[am[1]]) badAreas.push(`${where}: area ${am[1]}`);
    const lit = args.match(/\bcode:\s*'([^']+)'/);
    if (lit) { note(lit[1], where); continue; }
    const expr = args.match(/\bcode:\s*(.+?),?\s*$/m);
    if (expr) computedSeen.set(rel, expr[1].trim());
  }
}

// errorCenter.js's own report points.
note('route_error', 'builder/services/errorCenter.js (expressCatchAll)');
note('unhandled_rejection', 'builder/services/errorCenter.js (installCrashHandlers)');
note('uncaught_exception', 'builder/services/errorCenter.js (installCrashHandlers)');
{
  const ec = fs.readFileSync(path.join(ROOT, 'builder/services/errorCenter.js'), 'utf8');
  for (const c of ['route_error', 'unhandled_rejection', 'uncaught_exception']) assert.ok(ec.includes(`'${c}'`), `errorCenter.js still reports ${c}`);
}
// addonRunner's payload codes (the computed code above).
{
  const ar = fs.readFileSync(path.join(ROOT, 'builder/runtime/addonRunner.js'), 'utf8');
  for (const m of ar.matchAll(/\bcode:\s*'([a-z_]+)'/g)) note(m[1], 'builder/runtime/addonRunner.js (addon.error payload)');
}
// simulationJobs' literal fallback.
note('job_failed', 'builder/services/simulationJobs.js');

check('every record / swallowed call names a registered area', () => {
  assert.deepStrictEqual(badAreas, []);
});

check('every literal code is registered in errorRegistry.CODES', () => {
  const missing = [...literalCodes].filter(([code]) => !registry.isRegisteredCode(code)).map(([code, w]) => `${code}  (${w.join(', ')})`);
  assert.deepStrictEqual(missing, [], 'register these in builder/services/errorRegistry.js');
});

check('the computed codes are exactly the known ones', () => {
  assert.deepStrictEqual(Object.fromEntries(computedSeen), COMPUTED);
});

check('every registered code is used somewhere (no stale entries)', () => {
  const stale = Object.keys(registry.CODES).filter(c => !literalCodes.has(c));
  assert.deepStrictEqual(stale, []);
});

check('a computed code is registered by its rule: http_503, a model call name', () => {
  assert.ok(registry.isRegisteredCode('http_503', 'simulation'));
  assert.ok(registry.isRegisteredCode('thinker', 'model'));
  assert.ok(!registry.isRegisteredCode('thinker', 'turn'));
  assert.ok(registry.isRegisteredCode(null, 'addon'));
});

// ─── C. Built tables = the pre-#1046 tables ───────────────────────
section('C. the tables built from the registry are the ones the platform had');

// errorRules.RULES as it was written by hand before #1046 (user_input — never
// reported anywhere — was dropped from the registry).
const RULES_BEFORE = {
  model_no_credit: { alert: true, alertAnySource: true, userMessage: 'Sorry — I can\'t answer right now. Please try again a little later.' },
  model_rate_limit: { retry: { times: 2, waitMs: [2000, 6000] }, alert: false, userMessage: 'I\'m getting a lot of messages right now — please send that again in a moment.' },
  model_timeout: { alert: false, userMessage: 'That took too long on my side — please send it again.' },
  model_refusal: { alert: false },
  model_refusal_handled: { alert: false },
  model_bad_answer: { alert: false },
  model_other: { alert: true },
  database: { alert: true },
  external: { alert: true },
  server_unavailable: { alert: true, userMessage: 'I\'m very busy right now — please try again in a minute.' },
  connection_lost: { alert: false },
  code: { alert: true },
};

check('errorRules.RULES', () => assert.deepStrictEqual(errorRules.RULES, RULES_BEFORE));
check('userMessageFor: every kind, and an unknown one', () => {
  for (const k of Object.keys(RULES_BEFORE)) assert.strictEqual(errorRules.userMessageFor(k), RULES_BEFORE[k].userMessage || errorRules.DEFAULT_USER_MESSAGE);
  assert.strictEqual(errorRules.userMessageFor('nope'), 'Sorry — something went wrong on my side. Please send that again.');
});

// ─── D. Alerts ─────────────────────────────────────────────────────
section('D. alerts: the default setting alerts exactly as before; a setting changes it');

const errorAlerts = require(path.join(ROOT, 'builder/services/errorAlerts'));
const alertSettings = require(path.join(ROOT, 'builder/services/errorAlertSettings'));

/** errorAlerts.isAlertable as it was before #1046 — the oracle. */
function isAlertableBefore(w) {
  const rule = RULES_BEFORE[w.kind] || {};
  if (!rule.alert) return false;
  if (rule.alertAnySource) return true;
  return w.source === 'customer' || (w.source == null && w.area === 'server') || (w.source == null && !w.conversationId);
}

/** Every kind (and an unknown one) × source × with/without a conversation × every area. */
function everyCase() {
  const out = [];
  for (const kind of [...registry.KIND_IDS, 'not_a_kind']) for (const source of ['customer', 'builder', 'simulation', null])
    for (const conversationId of [1812, null]) for (const area of registry.AREA_IDS) out.push({ kind, source, conversationId, area });
  return out;
}

check(`default setting = the old isAlertable on all ${everyCase().length} cases`, () => {
  const differ = everyCase().filter(w => errorAlerts.isAlertable(w) !== isAlertableBefore(w));
  assert.deepStrictEqual(differ, []);
});

check('the default setting is high and up, to ERROR_ALERT_EMAIL (unset → shlomi@boostart.io)', () => {
  const was = process.env.ERROR_ALERT_EMAIL;
  try {
    delete process.env.ERROR_ALERT_EMAIL;
    assert.deepStrictEqual(alertSettings.defaultSetting(), { recipients: ['shlomi@boostart.io'], minSeverity: 'high' });
    process.env.ERROR_ALERT_EMAIL = 'A@x.io, b@y.io';
    assert.deepStrictEqual(alertSettings.defaultSetting().recipients, ['a@x.io', 'b@y.io']);
  } finally {
    if (was === undefined) delete process.env.ERROR_ALERT_EMAIL; else process.env.ERROR_ALERT_EMAIL = was;
  }
});

check('severity: the kind\'s where customers are, low in tests, out of credit critical everywhere', () => {
  assert.strictEqual(registry.severityOf({ kind: 'database', source: 'customer', conversationId: 1, area: 'turn' }), 'high');
  assert.strictEqual(registry.severityOf({ kind: 'database', source: 'builder', conversationId: 1, area: 'turn' }), 'low');
  assert.strictEqual(registry.severityOf({ kind: 'database', source: null, conversationId: null, area: 'model' }), 'high');
  assert.strictEqual(registry.severityOf({ kind: 'model_no_credit', source: 'simulation', conversationId: 1, area: 'model' }), 'critical');
  assert.strictEqual(registry.severityOf({ kind: 'not_a_kind', source: 'customer' }), 'low');
});

check('a setting moves the line: medium → a customer timeout alerts; off → nothing; low → Builder too', () => {
  const timeout = { kind: 'model_timeout', source: 'customer', conversationId: 1, area: 'model' };
  assert.strictEqual(errorAlerts.isAlertable(timeout), false);
  assert.strictEqual(errorAlerts.isAlertable(timeout, { minSeverity: 'medium' }), true);
  const code = { kind: 'code', source: 'customer', conversationId: 1, area: 'turn' };
  assert.strictEqual(errorAlerts.isAlertable(code, { minSeverity: 'off' }), false);
  assert.strictEqual(errorAlerts.isAlertable({ ...code, source: 'builder' }), false);
  assert.strictEqual(errorAlerts.isAlertable({ ...code, source: 'builder' }, { minSeverity: 'low' }), true);
  assert.strictEqual(errorAlerts.isAlertable({ kind: 'model_no_credit', source: 'builder', conversationId: 1, area: 'model' }, { minSeverity: 'critical' }), true);
});

/** Run errorAlerts.onWritten with stand-ins for the settings read, the claim and the email. */
async function alertRun(w, { setting, claim = true, settingsThrow = false } = {}) {
  const sent = [];
  const emailPath = require.resolve(path.join(ROOT, 'services/email.service'));
  const keep = { email: require.cache[emailPath], forKind: alertSettings.forKind, read: errorCenter.readGroupRow, claim: errorCenter.claimAlert,
    env: { off: process.env.ERROR_ALERTS, u: process.env.GMAIL_USER, p: process.env.GMAIL_APP_PASSWORD } };
  require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { sendErrorCenterAlert: async a => { sent.push(a); } } };
  alertSettings.forKind = settingsThrow ? keep.forKind : async () => setting || alertSettings.defaultSetting();
  errorCenter.readGroupRow = async () => null;
  errorCenter.claimAlert = async () => claim;
  delete process.env.ERROR_ALERTS;
  process.env.GMAIL_USER = 'sender@example.com';
  process.env.GMAIL_APP_PASSWORD = 'not-a-real-password';
  const log = console.log; const warn = console.warn;
  console.log = () => {}; console.warn = () => {};
  try {
    await errorAlerts._internal.onWritten({ agentSlug: 'a', fingerprint: 'f'.repeat(40), message: 'boom', ...w });
  } finally {
    console.log = log; console.warn = warn;
    if (keep.email) require.cache[emailPath] = keep.email; else delete require.cache[emailPath];
    alertSettings.forKind = keep.forKind; errorCenter.readGroupRow = keep.read; errorCenter.claimAlert = keep.claim;
    for (const [k, v] of [['ERROR_ALERTS', keep.env.off], ['GMAIL_USER', keep.env.u], ['GMAIL_APP_PASSWORD', keep.env.p]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  return sent;
}

const customerCode = { kind: 'code', source: 'customer', conversationId: 5, area: 'turn' };

check('onWritten: the default emails the default recipient, with the severity', async () => {
  const sent = await alertRun(customerCode);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].to, alertSettings.defaultSetting().recipients.join(', '));
  assert.strictEqual(sent[0].error.severity, 'high');
});

check('onWritten: the kind\'s recipients get it; none or below the line → no email', async () => {
  const sent = await alertRun(customerCode, { setting: { recipients: ['noa@lybi.ai', 'hila@lybi.ai'], minSeverity: 'high' } });
  assert.deepStrictEqual(sent.map(s => s.to), ['noa@lybi.ai, hila@lybi.ai']);
  assert.strictEqual((await alertRun(customerCode, { setting: { recipients: [], minSeverity: 'low' } })).length, 0);
  assert.strictEqual((await alertRun(customerCode, { setting: { recipients: ['noa@lybi.ai'], minSeverity: 'critical' } })).length, 0);
});

check('onWritten: one email per appearance — a lost claim sends nothing', async () => {
  assert.strictEqual((await alertRun(customerCode, { claim: false })).length, 0);
});

check('onWritten: an unreadable setting answers the default (the alert still goes out)', async () => {
  alertSettings._internal.clearCache();
  const sent = await alertRun(customerCode, { settingsThrow: true }); // no database here → the read fails
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].to, alertSettings.defaultSetting().recipients.join(', '));
});

// ─── E. The settings on a real Postgres ───────────────────────────
section('E. the settings, on a throwaway Postgres (PGlite)');

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}

check('PGlite is here, with provider_config as the platform has it', async () => {
  const PGlite = loadPglite();
  assert.ok(PGlite, 'PGlite not found (set PGLITE_PATH)');
  const lite = new PGlite();
  E = { query: async (t, v) => { const r = await lite.query(t, v || []); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; }, lite };
  await lite.exec(`CREATE TABLE provider_config (id serial PRIMARY KEY, key varchar(100) NOT NULL UNIQUE, value text, updated_at timestamp DEFAULT now() NOT NULL);
    INSERT INTO provider_config (key, value) VALUES ('openai_api_key', 'kept-as-is');`);
});

check('nothing saved → every kind reads the default, not custom', async () => {
  const l = await alertSettings.list();
  assert.deepStrictEqual(l.kinds.map(k => k.kind), registry.KIND_IDS);
  assert.ok(l.kinds.every(k => !k.custom && k.minSeverity === 'high'));
  assert.deepStrictEqual(l.minSeverities, ['critical', 'high', 'medium', 'low', 'off']);
});

check('save one kind; then another — both kept (merged inside one statement)', async () => {
  await alertSettings.set('database', { recipients: ['Noa@Lybi.ai', 'noa@lybi.ai'], minSeverity: 'medium' }, 'shlomi@lybi.ai');
  await alertSettings.set('code', { minSeverity: 'off' }, 'mcp');
  const l = await alertSettings.list();
  const db = l.kinds.find(k => k.kind === 'database');
  const code = l.kinds.find(k => k.kind === 'code');
  assert.deepStrictEqual([db.recipients, db.minSeverity, db.custom, db.by], [['noa@lybi.ai'], 'medium', true, 'shlomi@lybi.ai']);
  assert.deepStrictEqual([code.recipients, code.minSeverity, code.by], [alertSettings.defaultSetting().recipients, 'off', 'mcp']);
  const { rows } = await E.query("SELECT value FROM provider_config WHERE key = 'openai_api_key'");
  assert.strictEqual(rows[0].value, 'kept-as-is');
});

check('two saves at once to two kinds both land', async () => {
  await Promise.all([
    alertSettings.set('external', { minSeverity: 'low' }, 'a'),
    alertSettings.set('model_other', { minSeverity: 'critical' }, 'b'),
  ]);
  const l = await alertSettings.list();
  assert.strictEqual(l.kinds.find(k => k.kind === 'external').minSeverity, 'low');
  assert.strictEqual(l.kinds.find(k => k.kind === 'model_other').minSeverity, 'critical');
  assert.strictEqual(l.kinds.find(k => k.kind === 'database').minSeverity, 'medium');
});

check('forKind reads the saved setting (a save refreshes the cache at once)', async () => {
  assert.deepStrictEqual(await alertSettings.forKind('database'), { recipients: ['noa@lybi.ai'], minSeverity: 'medium' });
  await alertSettings.set('database', { minSeverity: 'high' }, 'x');
  assert.strictEqual((await alertSettings.forKind('database')).minSeverity, 'high');
});

check('reset → back to the default; the others stay', async () => {
  await alertSettings.reset('database');
  const l = await alertSettings.list();
  assert.strictEqual(l.kinds.find(k => k.kind === 'database').custom, false);
  assert.strictEqual(l.kinds.find(k => k.kind === 'code').minSeverity, 'off');
});

check('refusals: unknown kind, bad severity, bad address, too many, nothing to save', async () => {
  const code = async p => { try { await p; return 'saved'; } catch (e) { return `${e.status}:${e.code}`; } };
  assert.strictEqual(await code(alertSettings.set('nope', { minSeverity: 'high' })), '400:unknown_kind');
  assert.strictEqual(await code(alertSettings.set('code', { minSeverity: 'urgent' })), '400:bad_severity');
  assert.strictEqual(await code(alertSettings.set('code', { recipients: ['not an email'] })), '400:bad_recipients');
  assert.strictEqual(await code(alertSettings.set('code', { recipients: 'a@b.io' })), '400:bad_recipients');
  assert.strictEqual(await code(alertSettings.set('code', { recipients: Array.from({ length: 11 }, (_, i) => `p${i}@x.io`) })), '400:bad_recipients');
  assert.strictEqual(await code(alertSettings.set('code', {})), '400:empty_setting');
});

check('a malformed stored blob reads as the default, never breaks', async () => {
  await E.query("UPDATE provider_config SET value = 'not json' WHERE key = $1", [alertSettings.KEY]);
  alertSettings._internal.clearCache();
  assert.deepStrictEqual(await alertSettings.forKind('code'), alertSettings.defaultSetting());
  await alertSettings.set('code', { minSeverity: 'low' }, 'x'); // a save over garbage starts clean
  assert.strictEqual((await alertSettings.forKind('code')).minSeverity, 'low');
});

check('the database goes away → forKind answers the default', async () => {
  await E.lite.close();
  E = null;
  alertSettings._internal.clearCache();
  const warn = console.warn; console.warn = () => {};
  try { assert.deepStrictEqual(await alertSettings.forKind('code'), alertSettings.defaultSetting()); } finally { console.warn = warn; }
});

// ─── F. The doors: the management center and the Builder MCP ──────
section('F. the doors: the management center page\'s API and the Builder MCP');

function stubModule(rel, exportsObj) {
  const file = require.resolve(path.join(ROOT, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const doors = { me: { signedIn: true, email: 'bank@bank.example' }, owner: null, manage: null, mcp: null };

check('a fresh Postgres with provider_config and error_events; both doors mounted alone', async () => {
  const lite = new (loadPglite())();
  E = { query: async (t, v) => { const r = await lite.query(t, v || []); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; }, lite };
  await lite.exec(`CREATE TABLE provider_config (id serial PRIMARY KEY, key varchar(100) NOT NULL UNIQUE, value text, updated_at timestamp DEFAULT now() NOT NULL);
    CREATE TABLE error_events (id serial PRIMARY KEY, agent_slug varchar(100), conversation_id int, message_id int, addon_run_id varchar(64),
      source varchar(20), area varchar(40) NOT NULL, kind varchar(40) NOT NULL, code varchar(60), message text NOT NULL,
      detail jsonb NOT NULL DEFAULT '{}', fingerprint varchar(40) NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO error_events (agent_slug, source, area, kind, message, fingerprint) VALUES
      ('a', 'customer', 'turn', 'code', 'x', 'f1'), ('a', 'builder', 'turn', 'code', 'x', 'f1'), ('a', 'customer', 'model', 'model_timeout', 'y', 'f2'),
      ('a', 'customer', 'turn', 'code', 'old', 'f3');
    UPDATE error_events SET created_at = now() - interval '40 days' WHERE message = 'old';`);
  alertSettings._internal.clearCache();
  stubModule('builder/services/manageAccess.js', {
    agentsFor: async () => [{ slug: 'a', name: 'Agent A' }], canOpen: async () => ({ exists: true, allowed: true }), listGrants: async () => [],
    grantsFor: async email => (email === 'boss@lybi.ai' ? { email, all: true, agentIds: [] } : email === 'bank@bank.example' ? { email, all: false, agentIds: ['ag'] } : null),
  });
  stubModule('builder/services/manageSession.js', { verify: async () => (doors.me.signedIn ? { email: doors.me.email, name: 'X' } : null), fromRequest: () => 'x' });
  stubModule('services/admin.service.js', {});
  const express = require('express');
  const log = console.log; console.log = () => {};
  try {
    const m = express(); m.use(express.json()); m.use('/api/manage', require(path.join(ROOT, 'builder/routes/manageRoute')));
    const b = express(); b.use(express.json());
    b.use((req, _res, next) => { if (doors.owner) req.access = { principal: { kind: 'mcp', email: doors.owner, name: doors.owner, person: { email: doors.owner } } }; next(); });
    b.use('/builder/mcp', require(path.join(ROOT, 'builder/routes/mcpRoute')));
    const e = express(); e.use('/api/errors', require(path.join(ROOT, 'builder/routes/errorsRoute')));
    doors.manage = m.listen(0); doors.mcp = b.listen(0); doors.errors = e.listen(0);
  } finally { console.log = log; }
});

const callManage = async (method, p, body) => {
  const x = await fetch(`http://127.0.0.1:${doors.manage.address().port}/api/manage${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: x.status, body: await x.json() };
};
const callMcp = async (method, p, body) => {
  const x = await fetch(`http://127.0.0.1:${doors.mcp.address().port}/builder/mcp${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: x.status, text: await x.text() };
};
// The last days, in Israel days: the same on the 1st of a month.
const dayOf = ago => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() - ago * 86400000));
const RECENT = `from=${dayOf(3)}&to=${dayOf(0)}`;
const kindIn = (o, id) => o.kinds.find(k => k.id === id);

check('GET /api/errors/registry: every kind, area and code for the Builder\'s labels', async () => {
  const x = await fetch(`http://127.0.0.1:${doors.errors.address().port}/api/errors/registry`);
  const d = await x.json();
  assert.strictEqual(x.status, 200);
  assert.deepStrictEqual(d.kinds.map(k => k.id), registry.KIND_IDS);
  assert.deepStrictEqual(d.areas.map(a => a.id), registry.AREA_IDS);
  assert.ok(d.codes.some(c => c.code === 'runtime_failed'));
});

check('manage: someone without an every-agent grant → 403 not_all, read and write', async () => {
  const g = await callManage('GET', '/error-center');
  const p = await callManage('PUT', '/error-center/kinds/code', { minSeverity: 'low' });
  assert.deepStrictEqual([g.status, g.body.code, p.status, p.body.code], [403, 'not_all', 403, 'not_all']);
  doors.me.signedIn = false;
  assert.strictEqual((await callManage('GET', '/error-center')).status, 401);
  Object.assign(doors.me, { signedIn: true, email: 'boss@lybi.ai' });
});

check('manage: the overview — every kind, where it shows, the default setting, this month\'s counts', async () => {
  const { status, body } = await callManage('GET', '/error-center');
  assert.strictEqual(status, 200);
  assert.deepStrictEqual(body.kinds.map(k => k.id), registry.KIND_IDS);
  const code = kindIn(body, 'code');
  assert.deepStrictEqual(code.counts && [code.counts.total, code.counts.customer, code.counts.builder], [2, 1, 1]);
  assert.strictEqual(kindIn(body, 'model_timeout').counts.total, 1);
  assert.strictEqual(kindIn(body, 'database').counts.total, 0);
  assert.deepStrictEqual([code.alert.minSeverity, code.alert.custom], ['high', false]);
  assert.strictEqual(code.severity, 'high');
  assert.ok(code.where.customerSees && code.where.customerProblems.noAnswer.says);
  assert.deepStrictEqual(body.minSeverities, ['critical', 'high', 'medium', 'low', 'off']);
});

check('manage: save one kind in the person\'s name; a bad one → 400 with its code; reset', async () => {
  const p = await callManage('PUT', '/error-center/kinds/model_timeout', { recipients: ['noa@lybi.ai'], minSeverity: 'medium' });
  assert.strictEqual(p.status, 200);
  assert.deepStrictEqual(kindIn(p.body, 'model_timeout').alert, { recipients: ['noa@lybi.ai'], minSeverity: 'medium', custom: true, by: 'boss@lybi.ai', at: kindIn(p.body, 'model_timeout').alert.at });
  const bad = await callManage('PUT', '/error-center/kinds/model_timeout', { minSeverity: 'urgent' });
  assert.deepStrictEqual([bad.status, bad.body.code], [400, 'bad_severity']);
  assert.deepStrictEqual([(await callManage('PUT', '/error-center/kinds/nope', { minSeverity: 'low' })).body.code], ['unknown_kind']);
  const r = await callManage('DELETE', '/error-center/kinds/model_timeout');
  assert.deepStrictEqual([r.status, kindIn(r.body, 'model_timeout').alert.custom], [200, false]);
});

check('MCP: the entry page teaches it; GET /error-center reads every kind in words', async () => {
  const entry = await callMcp('GET', '');
  assert.ok(entry.text.includes('/error-center') && /who gets the email/i.test(entry.text));
  const t = await callMcp('GET', '/error-center');
  assert.strictEqual(t.status, 200);
  for (const id of registry.KIND_IDS) assert.ok(t.text.includes(`\`${id}\``), id);
  assert.ok(/Our code — `code` · severity high/.test(t.text), t.text.slice(0, 400));
  assert.ok(/2 this month \(customer 1, Builder 1/.test(t.text));
});

check('MCP: a change without a personal link, or by someone not on the Lybi team → 403, nothing changed', async () => {
  let t = await callMcp('POST', '/error-center/kinds/code', { minSeverity: 'low' });
  assert.strictEqual(t.status, 403);
  doors.owner = 'bank@bank.example';
  t = await callMcp('POST', '/error-center/kinds/code', { minSeverity: 'low' });
  assert.ok(t.status === 403 && /not an every-agent manager/.test(t.text));
  assert.strictEqual((await alertSettings.list()).kinds.find(k => k.kind === 'code').custom, false);
});

check('MCP: the Lybi team changes one kind (saved in the link owner\'s name), a bad value → 400, reset', async () => {
  doors.owner = 'boss@lybi.ai';
  let t = await callMcp('POST', '/error-center/kinds/code', { recipients: ['hila@lybi.ai'], minSeverity: 'critical' });
  assert.ok(t.status === 200 && /Saved by boss@lybi.ai/.test(t.text), t.text.slice(0, 200));
  const s = (await alertSettings.list()).kinds.find(k => k.kind === 'code');
  assert.deepStrictEqual([s.recipients, s.minSeverity, s.by], [['hila@lybi.ai'], 'critical', 'boss@lybi.ai']);
  t = await callMcp('POST', '/error-center/kinds/code', { recipients: ['nope'] });
  assert.ok(t.status === 400 && /Nothing changed/.test(t.text));
  t = await callMcp('POST', '/error-center/kinds/code', { reset: true });
  assert.strictEqual(t.status, 200);
  assert.strictEqual((await alertSettings.list()).kinds.find(k => k.kind === 'code').custom, false);
});

check('#1065: a kind\'s cases — newest first, 30 days, agent name, where, the detail line, handling (back / looking / new)', async () => {
  await E.lite.exec(`CREATE TABLE conversations (id int PRIMARY KEY, metadata jsonb);
    CREATE TABLE error_groups (agent_slug varchar(100) NOT NULL, fingerprint varchar(40) NOT NULL, status varchar(20), status_at timestamptz, note text, status_by varchar(200));
    INSERT INTO conversations VALUES (7, '{"audience":"real"}'), (8, '{}');
    INSERT INTO error_events (agent_slug, conversation_id, source, area, kind, message, fingerprint, detail, created_at) VALUES
      ('a', 7, 'customer', 'addon', 'model_rate_limit', 'r', 'r1', '{"addon":{"label":"Motive discovery"}}', now() - interval '1 hour'),
      ('a', NULL, 'builder', 'model', 'model_rate_limit', 'r', 'r2', '{}', now() - interval '3 hours'),
      (NULL, NULL, NULL, 'server', 'model_rate_limit', 'r', 'r3', '{}', now() - interval '40 days'),
      ('a', 8, 'customer', 'turn', 'model_rate_limit', 'r', 'r4', '{}', now() - interval '5 hours');
    INSERT INTO error_groups VALUES ('a', 'r1', 'handled', now() - interval '2 hours', 'fixed the key', 'noa@lybi.ai'),
      ('a', 'r2', 'looking', now() - interval '1 hour', NULL, 'hila@lybi.ai');`);
  const { status, body } = await callManage('GET', `/error-center/kinds/model_rate_limit/cases?${RECENT}`);
  assert.strictEqual(status, 200);
  assert.deepStrictEqual([body.kind.id, body.kind.name, body.range, body.total], ['model_rate_limit', registry.KINDS.model_rate_limit.name, 'custom', 3]);
  const [c1, c2, c3] = body.cases;
  assert.deepStrictEqual(body.cases.map(c => c.conversationId), [7, null, 8]);
  assert.deepStrictEqual([c1.agentName, c1.source, c1.audience, c1.handling.status, c1.handling.note, c1.handling.by], ['Agent A', 'customer', 'real', 'back', 'fixed the key', 'noa@lybi.ai']);
  assert.ok(/Motive discovery/.test(c1.detail), c1.detail);
  assert.deepStrictEqual([c2.source, c2.audience, c2.handling.status, c2.handling.name], ['builder', null, 'looking', registry.STATUS_NAMES.looking.name]);
  assert.deepStrictEqual([c3.audience, c3.handling.status, c3.handling.by], ['test', 'new', null]);
  assert.ok(body.cases.every(c => !('message' in c) && !('fingerprint' in c) && !('code' in c)), 'no raw error text');
});

check('#1065: the cases door — every-agent only, an unknown kind → 400', async () => {
  assert.deepStrictEqual([(await callManage('GET', '/error-center/kinds/nope/cases')).body.code], ['unknown_kind']);
  doors.me.email = 'bank@bank.example';
  const r = await callManage('GET', '/error-center/kinds/model_rate_limit/cases');
  doors.me.email = 'boss@lybi.ai';
  assert.deepStrictEqual([r.status, r.body.code], [403, 'not_all']);
});

check('#1065: MCP GET /error-center/kinds/:kind/cases — the same cases in words; the entry page lists it', async () => {
  const t = await callMcp('GET', `/error-center/kinds/model_rate_limit/cases?${RECENT}`);
  assert.strictEqual(t.status, 200);
  assert.ok(/3 in all/.test(t.text) && /REAL customer/.test(t.text) && /conversation 7/.test(t.text) && /the Builder's test chat/.test(t.text), t.text.slice(0, 500));
  assert.ok(t.text.includes(`${registry.STATUS_NAMES.back.name} (back)`) && /note: fixed the key/.test(t.text));
  assert.ok(/which part and why: .*Motive discovery/.test(t.text));
  assert.strictEqual((await callMcp('GET', '/error-center/kinds/nope/cases')).status, 404);
  assert.ok((await callMcp('GET', '')).text.includes('/error-center/kinds/<kind>/cases'));
});

check('#1064: MCP GET /test-domains — each domain, test or not, with its agents at any depth; a bad change → 400', async () => {
  await E.lite.exec(`CREATE TABLE builder_workspaces (id varchar(64) PRIMARY KEY, parent_id varchar(64), kind varchar(20), name text NOT NULL);
    CREATE TABLE builder_agents (id varchar(64) PRIMARY KEY, slug varchar(100) NOT NULL, workspace_id varchar(64), active_version_id varchar(64), archived_at timestamp);
    CREATE TABLE builder_agent_versions (id varchar(64) PRIMARY KEY, body jsonb);`);
  await E.lite.exec(fs.readFileSync(path.join(ROOT, 'db/migrations/084_test_domains.sql'), 'utf8'));
  await E.lite.exec(`INSERT INTO builder_workspaces VALUES ('ws_bank', NULL, 'domain', 'Banking', false), ('ws_cards', 'ws_bank', 'project', 'Cards', false),
      ('ws_shlomi', NULL, 'domain', 'Shlomi', true), ('ws_lab', 'ws_shlomi', 'project', 'Lab', false);
    INSERT INTO builder_agent_versions VALUES ('v1', '{"name":"Cards bot"}'), ('v2', '{"name":"Vertex Lab"}');
    INSERT INTO builder_agents VALUES ('ag1', 'cards', 'ws_cards', 'v1', NULL), ('ag2', 'vertex-lab', 'ws_lab', 'v2', NULL), ('ag3', 'zz-test', 'ws_shlomi', NULL, now());`);
  const t = await callMcp('GET', '/test-domains');
  assert.strictEqual(t.status, 200);
  assert.ok(/Test agents now: 2\./.test(t.text), t.text);
  assert.ok(/- Banking — id `ws_bank` · regular · 1 agent\(s\): Cards bot \(cards\)/.test(t.text), t.text);
  assert.ok(/- Shlomi — id `ws_shlomi` · TEST DOMAIN · 2 agent\(s\): Vertex Lab \(vertex-lab\), zz-test \(zz-test\) · archived/.test(t.text), t.text);
  assert.strictEqual((await callMcp('POST', '/test-domains/ws_bank', { forTests: 'yes' })).status, 400);
  assert.ok((await callMcp('GET', '')).text.includes('/test-domains'));
});

check('#1118: the period — month by default, today / week, from–to; older than 30 days is there; a bad one → 400', async () => {
  const read = async q => (await callManage('GET', `/error-center${q}`)).body;
  assert.deepStrictEqual([(await read('')).range, (await read('?range=today')).range, (await read('?range=week')).range], ['month', 'today', 'week']);
  const old = await read(`?from=${dayOf(45)}&to=${dayOf(35)}`);
  assert.deepStrictEqual([old.range, kindIn(old, 'code').counts.total, kindIn(old, 'model_rate_limit').counts.total, kindIn(old, 'model_timeout').counts.total], ['custom', 1, 1, 0]);
  assert.strictEqual((await callManage('GET', '/error-center?from=2026-02-31&to=2026-03-01')).status, 400);
  assert.strictEqual((await callMcp('GET', '/error-center?from=nope&to=2026-03-01')).status, 400);
  assert.ok(/this week/.test((await callMcp('GET', '/error-center?range=week')).text));
  // A setting is saved on the page's period.
  const put = await callManage('PUT', `/error-center/kinds/code?${RECENT}`, { minSeverity: 'high' });
  assert.strictEqual(put.body.range, 'custom');
  await callManage('DELETE', '/error-center/kinds/code');
});

check('#1118: by add-on, by trigger and stage, and no reply — counts, names, cases', async () => {
  await E.lite.exec(`ALTER TABLE builder_agents ADD COLUMN published_version_id varchar(64);
    INSERT INTO builder_agent_versions VALUES ('va', '{"name":"Agent A","triggers":{"triggers":[{"id":"t1","name":"Come back"},{"id":"t2"}]}}');
    INSERT INTO builder_agents (id, slug, workspace_id, active_version_id) VALUES ('aga', 'a', 'ws_bank', 'va');
    CREATE TABLE trigger_events (id text PRIMARY KEY, trigger_id text);
    INSERT INTO trigger_events VALUES ('te1', 't1');
    INSERT INTO error_events (agent_slug, conversation_id, source, area, kind, code, message, fingerprint, detail, created_at) VALUES
      ('a', 7, 'customer', 'addon', 'model_timeout', 'addon_run', 'x', 'k1', '{"addon":{"instanceId":"i1","label":"Old name"}}', now() - interval '5 minutes'),
      ('a', 7, 'customer', 'addon', 'model_timeout', 'addon_run', 'x', 'k1', '{"addon":{"instanceId":"i1","label":"Thinker"}}', now() - interval '3 minutes'),
      ('a', 7, 'customer', 'addon', 'code', 'addon_run', 'x', 'k2', '{"addon":{"instanceId":"i1","label":"Thinker"}}', now() - interval '4 minutes'),
      ('a', NULL, NULL, 'trigger', 'database', 'trigger_find_due', 'x', 'k3', '{"trigger":{"id":"t1","name":"Come back"}}', now() - interval '6 minutes'),
      ('a', 7, 'customer', 'addon', 'model_timeout', 'addon_run', 'x', 'k4', '{"addon":{"instanceId":"i2","label":"Talker"},"trigger":{"id":"t1","name":"Come back"}}', now() - interval '7 minutes'),
      ('a', 7, 'customer', 'channel', 'network', 'whatsapp_trigger_failed', 'x', 'k5', '{"triggerEventId":"te1"}', now() - interval '8 minutes'),
      ('a', 7, 'customer', 'trigger', 'code', 'trigger_fire', 'x', 'k6', '{"trigger":{"id":"t2"}}', now() - interval '9 minutes');
    INSERT INTO error_groups VALUES ('a', 'k5', 'handled', now(), 'renewed the number', 'noa@lybi.ai');
    CREATE TABLE agents (id int PRIMARY KEY, url_slug varchar(100));
    CREATE TABLE users (id int PRIMARY KEY, name text);
    CREATE TABLE messages (id int PRIMARY KEY, conversation_id int, role varchar(20), content text, metadata jsonb, created_at timestamp DEFAULT now());
    ALTER TABLE conversations ADD COLUMN kind varchar(20), ADD COLUMN agent_id int, ADD COLUMN user_id int, ADD COLUMN last_user_message_at timestamptz, ADD COLUMN last_message_at timestamptz;
    INSERT INTO agents VALUES (1, 'a');
    INSERT INTO conversations VALUES (20, '{"kind":"live","audience":"real"}', 'user', 1, NULL, now() - interval '30 minutes', now()),
      (21, '{"kind":"live"}', 'user', 1, NULL, now() - interval '30 minutes', now());
    INSERT INTO messages VALUES (1, 20, 'user', 'hello?', '{}'), (2, 20, 'assistant', '', '{}'), (3, 21, 'user', 'hi', '{}'), (4, 21, 'assistant', 'hi!', '{}');`);
  const { body } = await callManage('GET', `/error-center?${RECENT}`);
  assert.deepStrictEqual(body.addons.map(a => [a.instanceId, a.name, a.agentName, a.total]), [['i1', 'Thinker', 'Agent A', 3], ['i2', 'Talker', 'Agent A', 1]]);
  assert.deepStrictEqual(body.addons[0].reasons.map(r => r.count), [2, 1]);
  assert.deepStrictEqual(body.triggers.map(t => [t.triggerId, t.name, t.stage.id, t.total]).sort(),
    [['t1', 'Come back', 'find', 1], ['t1', 'Come back', 'fire', 1], ['t1', 'Come back', 'send', 1], ['t2', null, 'fire', 1]]);
  assert.deepStrictEqual([body.noReply.id, body.noReply.total], ['no_reply', 1]);

  const addon = (await callManage('GET', `/error-center/addon-cases?agent=a&addon=i1&${RECENT}`)).body;
  assert.deepStrictEqual([addon.kind.name, addon.total, addon.cases.length], ['Thinker', 3, 3]);
  const sent = (await callManage('GET', `/error-center/trigger-cases?agent=a&trigger=t1&stage=send&${RECENT}`)).body;
  assert.deepStrictEqual([sent.kind.name, sent.total, sent.cases[0].handling.note], ['Come back', 1, 'renewed the number']);
  assert.ok(/Come back/.test(sent.cases[0].detail), sent.cases[0].detail);
  const silent = (await callManage('GET', `/error-center/kinds/no_reply/cases?${RECENT}`)).body;
  assert.deepStrictEqual([silent.total, silent.cases[0].conversationId, silent.cases[0].audience, silent.cases[0].handling], [1, 20, 'real', null]);
  const none = await callManage('GET', `/error-center/addon-cases?agent=a&addon=nope&${RECENT}`);
  assert.deepStrictEqual([none.status, none.body.code], [404, 'no_cases']);
  doors.me.email = 'bank@bank.example';
  const shut = [];
  for (const u of ['addon-cases?agent=a&addon=i1', 'trigger-cases?agent=a&trigger=t1&stage=send', 'kinds/no_reply/cases']) shut.push((await callManage('GET', `/error-center/${u}`)).status);
  doors.me.email = 'boss@lybi.ai';
  assert.deepStrictEqual(shut, [403, 403, 403]);
});

check('#1118: MCP — the same three in words, each with a cases link that opens', async () => {
  const { text } = await callMcp('GET', `/error-center?${RECENT}`);
  assert.ok(/- Thinker · agent Agent A · 3×/.test(text) && /- Come back · agent Agent A · failed at: send/.test(text) && /## Customers left without an answer/.test(text), text.slice(-2500));
  const links = [...text.matchAll(/cases: \S*?\/builder\/mcp(\/error-center\/\S+)/g)].map(m => m[1]);
  assert.strictEqual(links.length, 7, links.join('\n'));
  for (const l of links) {
    const t = await callMcp('GET', l);
    assert.ok(t.status === 200 && /[1-9]\d* in all/.test(t.text), `${l} → ${t.status} ${t.text.slice(0, 200)}`);
  }
});

check('the doors close; the database goes', async () => {
  for (const d of [doors.manage, doors.mcp, doors.errors]) d.close();
  await E.lite.close();
  E = null;
});

runSteps().then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
