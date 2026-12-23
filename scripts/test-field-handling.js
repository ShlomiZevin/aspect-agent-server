#!/usr/bin/env node
/**
 * Battery for field setup (board #1022): what the next steps get of a field,
 * what is saved of it, and the customer's message it was written in.
 * No .env, no network, no model, no real database: real turns
 * (BuilderRunner.runOnce) on a Postgres inside this process (PGlite), with a
 * scripted model that records every prompt and history it was given.
 *
 *   node scripts/test-field-handling.js
 *   TEST_PG_URL=... node scripts/test-field-handling.js --races
 *        only section L, on a real Postgres
 *   node scripts/test-field-handling.js --dump <server folder>
 *        prints what an agent WITHOUT field setup is given and writes, on the
 *        code of that folder — run it on two versions and compare
 *
 *   A. settings: what applies, what is refused, what is stored
 *   B. accept / persist / readers, choice by choice
 *   C. write-back: nothing we showed a model comes back as the value
 *   D. real turns, every combination of steps × save
 *   E. stop, failure, cascade, a crew that does not declare the field, old values
 *   F. the message: hide and remove, and everything that must not be touched
 *   G. the leak search: exactly what the page promises, and what it says stays
 *   H. a set value, a starting value, a proactive turn, a crash
 *   I. an agent without field setup: the same objects, no new key, no new query
 *   K. the Builder MCP and the service behind it: read, change, conflict, keep-rule
 *   L. two connections at once (a real Postgres only, TEST_PG_URL)
 *   J. the routes: a set value, starting values, what the customer is shown
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
process.env.DB_HOST = '127.0.0.255';
delete process.env.DATABASE_URL;

const path = require('path');
const fs = require('fs');
const DUMP = process.argv[2] === '--dump' ? path.resolve(process.argv[3] || path.join(__dirname, '..')) : null;
const SERVER = DUMP || path.join(__dirname, '..');
const need = rel => require(path.join(SERVER, rel));
const { getTableConfig } = require('drizzle-orm/pg-core');
const { drizzle } = require('drizzle-orm/node-postgres');

let passes = 0;
let fails = 0;
function check(name, ok, extra) {
  if (ok) passes++; else fails++;
  if (!ok || !process.argv.includes('--quiet')) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
const section = t => console.log(`\n── ${t} ──`);

// ─── The throwaway database ────────────────────────────────────────

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}
let E = null;
const statements = [];

/**
 * A REAL Postgres named by TEST_PG_URL: a local one, or the empty database
 * lybi_test. Everything happens in a schema of our own, made here and dropped
 * here; never in one that was there before.
 */
async function realEngine(url) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && u.pathname !== '/lybi_test') throw new Error('TEST_PG_URL must be a local Postgres, or the database named lybi_test');
  const { Pool } = require('pg');
  const schema = `fields_test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: url, max: 6, options: `-c search_path=${schema}` });
  const track = f => (t, v) => { statements.push(typeof t === 'string' ? t : t.text); return f(t, v); };
  return {
    real: true, query: track((t, v) => pool.query(t, v)),
    connect: async () => { const c = await pool.connect(); return { query: track((t, v) => c.query(t, v)), release: () => c.release() }; },
    close: async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); },
    empty: async () => { for (const { t } of (await admin.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = $1', [schema])).rows) await admin.query(`DROP TABLE ${schema}.${t} CASCADE`); },
  };
}
function engine() {
  const lite = new (loadPglite())();
  const RAW = { 1114: v => v, 1184: v => v, 1082: v => v, 1186: v => v };
  let held = null;
  const queue = [];
  const free = () => { held = null; if (queue.length) queue.shift()(); };
  const take = who => (held === null ? (held = who, Promise.resolve()) : new Promise(r => queue.push(() => { held = who; r(); })));
  const send = async (t, v) => {
    const cfg = typeof t === 'string' ? { text: t } : t;
    statements.push(cfg.text);
    const params = (v || cfg.values || []).map(x => (x instanceof Date ? x.toISOString() : x));
    const r = params.length || /^\s*(select|insert|update|delete|with)/i.test(cfg.text)
      ? await lite.query(cfg.text, params, { ...(cfg.rowMode === 'array' ? { rowMode: 'array' } : {}), ...(cfg.types ? { parsers: RAW } : {}) })
      : (await lite.exec(cfg.text)).pop() || { rows: [] };
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  const query = async (t, v) => { const me = {}; await take(me); try { return await send(t, v); } finally { free(); } };
  return { query, connect: async () => { const me = {}; await take(me); return { query: send, release: free }; }, close: () => lite.close() };
}
let failOn = null;
const guardQuery = f => (t, v) => {
  const s = typeof t === 'string' ? t : t.text;
  if (failOn && failOn.test(s)) { failOn = null; return Promise.reject(new Error('the database failed')); }
  return f(t, v);
};
const dbStub = {
  get pool() { return E; },
  query: (t, v) => guardQuery(E.query)(t, v),
  getClient: async () => { const c = await E.connect(); return { query: guardQuery(c.query), release: c.release }; },
  getDrizzle: () => drizzle({ query: (t, v) => guardQuery(E.query)(t, v), connect: () => E.connect() }),
  initialize: async () => {},
};
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(SERVER, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const isTable = v => { try { return !!getTableConfig(v).name; } catch { return false; } };
function ddlOf(table) {
  const c = getTableConfig(table);
  return `CREATE TABLE ${c.name} (${c.columns.map(x => {
    const type = x.getSQLType();
    const def = x.hasDefault && !/serial/.test(type)
      ? (/timestamp/.test(type) ? ' DEFAULT now()' : ['string', 'number', 'boolean'].includes(typeof x.default) ? ` DEFAULT '${x.default}'` : type === 'jsonb' ? " DEFAULT '{}'" : '')
      : '';
    return `"${x.name}" ${type}${x.primary ? ' PRIMARY KEY' : ''}${x.notNull && !x.primary ? ' NOT NULL' : ''}${def}`;
  }).join(', ')})`;
}
const one = async (sql, v) => (await E.query(sql, v)).rows[0];
async function fresh() {
  if (process.env.TEST_PG_URL && E) await E.empty();
  else {
    if (E) await E.close();
    E = process.env.TEST_PG_URL ? await realEngine(process.env.TEST_PG_URL) : engine();
  }
  const all = [...Object.values(need('db/schema')), ...Object.values(need('db/schema/builder'))].filter(isTable);
  const seen = new Set();
  for (const t of all) {
    const n = getTableConfig(t).name;
    if (seen.has(n) || !['agents', 'users', 'conversations', 'messages', 'thinking_steps', 'message_feedback', 'context_data', 'llm_usage', 'addon_runs', 'trigger_events', 'error_events', 'protection_events', 'provider_config', 'builder_projects', 'builder_workspaces', 'builder_agents', 'builder_agent_versions', 'builder_crews', 'builder_crew_versions', 'kb_links'].includes(n)) continue;
    seen.add(n);
    await E.query(ddlOf(t));
  }
}

// ─── The scripted model ────────────────────────────────────────────

/** Every model call: { who, prompt, message, history }. */
let calls = [];
/** instance label → what its model answers: a value or a function of the call. */
let answers = {};
let onCall = async () => {};
const texts = h => (h || []).map(m => `${m.role}: ${m.content}`).join('\n');
stub('services/db.pg.js', dbStub);
stub('services/usageLogger.js', { logUsage: () => {}, logWebSearches: () => {}, getProviderFromModel: () => 'openai' });
stub('services/kb.vectorStore.service.js', { query: async () => ({ results: [] }) });
stub('services/llm.js', {
  sendMessageStreamWithPrompt(message, _c, cfg) {
    const call = { who: 'talker', prompt: cfg.prompt || cfg.instructions || cfg.systemPrompt || JSON.stringify(cfg), message, history: texts(cfg.historyMessages || cfg.history) };
    calls.push(call);
    return (async function* run() {
      await onCall(call);
      const a = answers.talker;
      yield String(typeof a === 'function' ? a(call) : (a ?? 'OK'));
      yield { type: 'usage', inputTokens: 1, outputTokens: 1, durationMs: 1 };
    }());
  },
  async sendOneShot(prompt, message, o) {
    const who = (/##WHO (\S+)/.exec(prompt) || [])[1] || String(o.context);
    const call = { who, prompt, message, history: texts(o.historyMessages) };
    calls.push(call);
    await onCall(call);
    const a = answers[who];
    const v = typeof a === 'function' ? a(call) : a;
    return { text: typeof v === 'string' ? v : JSON.stringify(v ?? {}), stopReason: 'end_turn', usage: {} };
  },
});

// ─── An agent ──────────────────────────────────────────────────────

const MODEL = { providerId: 'openai', modelId: 'gpt-5.6-terra' };
const PROMPT = who => `##WHO ${who}\nMEM {{memory}}\nF={{field:full_name}}\nT={{tag:id:values}}\nDC={{dc:city}}\nCUR={{fields_current}}`;
const addon = (instanceId, pluginId, over = {}) => ({
  instanceId, pluginId, lane: 'main', enabled: true, promptTemplate: '{{prompt}}',
  context: { history: { mode: 'all' }, ...(over.lane === 'offline' ? { trigger: { kind: 'every_n_messages', n: 1 } } : {}) },
  outputType: 'json-to-memory', ...over,
  config: { name: instanceId, model: MODEL, prompt: PROMPT(instanceId), ...(over.config || {}) },
});
const CITY = { id: 'en_city', name: 'city', values: [{ value: 'haifa', umbrellaText: 'HAIFA TEXT' }, { value: 'eilat', umbrellaText: 'EILAT TEXT' }] };
const fieldsOf = (h = {}) => [
  { id: 'f_name', name: 'full_name', type: 'string', source: 'explicit', tags: ['id'], domain: 'person', handling: h.full_name },
  { id: 'f_income', name: 'income', type: 'int', source: 'explicit', handling: h.income },
  { id: 'f_city', name: 'city', type: 'enum', enumType: 'en_city', source: 'explicit', handling: h.city },
  { id: 'f_ok', name: 'agreed', type: 'boolean', source: 'explicit', handling: h.agreed },
  { id: 'f_mood', name: 'mood', type: 'string', source: 'inferred', handling: h.mood },
].map(f => { if (f.handling === undefined) delete f.handling; return f; });

const RULE = addon('rules', 'rules', { config: { rules: [
  { conditions: [{ type: 'fields-collected', fields: ['full_name'] }], actions: [{ type: 'set', field: 'r_collected', valueMode: 'fixed', value: 'yes' }] },
  { conditions: [{ type: 'field', field: 'full_name', op: 'equals', value: 'Dana Levi' }], actions: [{ type: 'set', field: 'r_equals', valueMode: 'fixed', value: 'yes' }] },
  { conditions: [{ type: 'field', field: 'full_name', op: 'is-not-null' }], actions: [{ type: 'set', field: 'r_notnull', valueMode: 'fixed', value: 'yes' }] },
  { conditions: [{ type: 'field', field: 'full_name', op: 'is-null' }], actions: [{ type: 'set', field: 'r_null', valueMode: 'fixed', value: 'yes' }] },
] } });
const ids = fs0 => fs0.map(f => f.id);
function runnableOf(handling, { crewFields = [], extra = [], panels = true, allFields } = {}) {
  const fields = allFields || fieldsOf(handling);
  return {
    agent: { id: 'ag', body: { name: 'Acme', cortex: [], fields, enums: [CITY],
      liveBrain: panels ? { enabled: true, panels: [{ id: 'lb', title: 'lb', render: 'text', source: { kind: 'text', text: 'PANEL {{field:full_name}}' } }] } : undefined } },
    crew: { id: 'cr', body: { name: 'Main', fields: crewFields, addons: [
      addon('extract', 'field-extractor', { config: { extractsFields: ids([...fields, ...crewFields]) } }),
      RULE,
      addon('talk', 'talker', { outputType: 'text-to-user', config: { prompt: PROMPT('talk') } }),
      ...extra,
      addon('late', 'field-extractor', { lane: 'offline', config: { extractsFields: [] } }),
    ] } },
  };
}

let W = null;
async function world() {
  await fresh();
  const agent = await one(`INSERT INTO agents (name, url_slug, domain, is_active) VALUES ('Builder · acme','acme','builder-v2',false) RETURNING id`);
  const user = await one(`INSERT INTO users (external_id, name, tenant, role) VALUES ('manual_1','x','acme','user') RETURNING id, external_id`);
  const conv = await one(`INSERT INTO conversations (user_id, agent_id, kind, channel, status, metadata) VALUES ($1,$2,'user','web','active',$3) RETURNING *`,
    [user.id, agent.id, JSON.stringify({ kind: 'live', agentSlug: 'acme' })]);
  W = { agent, user, conv };
  calls = []; answers = { talker: 'OK' }; onCall = async () => {};
  return W;
}
const quietLog = { log: console.log, warn: console.warn, error: console.error };
const quiet = on => { for (const k of Object.keys(quietLog)) console[k] = on ? () => {} : quietLog[k]; };

/** One real turn, as the route runs it. */
async function say(text, runnable, { answer, name = true, stopKey, expectThrow } = {}) {
  const { conv, user } = W;
  if (answer) answers.extract = answer;
  const u = await one(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user',$2) RETURNING id`, [conv.id, text]);
  const { metadata } = await one('SELECT metadata FROM conversations WHERE id = $1', [conv.id]);
  if (name && !metadata.name) await E.query(`UPDATE conversations SET metadata = metadata || $2::jsonb WHERE id = $1`, [conv.id, JSON.stringify({ name: text.replace(/\s+/g, ' ').trim().slice(0, 60) })]);
  const a = await one(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'assistant','') RETURNING id`, [conv.id]);
  const from = calls.length;
  const events = [];
  const { runOnce } = need('builder/runtime/BuilderRunner');
  const convRow = await one('SELECT * FROM conversations WHERE id = $1', [conv.id]);
  quiet(true);
  let out = null;
  let thrown = null;
  try {
    out = await runOnce({
      agentSlug: 'acme', ownerUserId: user.external_id, userId: user.id, conversationId: conv.id,
      userMessageId: u.id, assistantMessageId: a.id, userMessage: text, version: 'active',
      emit: (t, p) => events.push({ t, p }), convRow, runnable, stopKey,
    });
  } catch (err) { thrown = err; } finally { quiet(false); }
  await new Promise(r => setTimeout(r, 15)); // reply timing and errors are written after
  if (thrown && !expectThrow) throw thrown;
  const row = async () => (await one('SELECT content, metadata FROM messages WHERE id = $1', [u.id]));
  return { u: u.id, a: a.id, out, thrown, events, calls: calls.slice(from), row, call: who => calls.slice(from).find(c => c.who === who) };
}
const blob = async () => (await one(`SELECT data FROM context_data WHERE namespace = 'builder_memory' AND conversation_id = $1`, [W.conv.id]))?.data;
const runsOf = async t => (await E.query('SELECT instance_id, run_data FROM addon_runs WHERE message_id = $1', [t.a])).rows;
const valueOf = (b, f) => { for (const d of Object.values((b && b.memory) || {})) if (f in d) return d[f]; return undefined; };
const line = (prompt, key) => ((prompt || '').split('\n').find(l => l.startsWith(`${key}=`)) || '').slice(key.length + 1);

// ─── A, B, C: the engine alone ─────────────────────────────────────

function settingsTests() {
  const H = need('builder/runtime/fieldHandling');
  section('A. Settings');
  const str = (handling, over) => ({ name: 'x', type: 'string', source: 'explicit', handling, ...over });
  check('absent, empty and all-default = no handling', H.handlingOf(str()) === null && H.handlingOf(str({})) === null && H.handlingOf(str({ steps: 'value', save: 'value', message: 'keep' })) === null);
  check('unknown choices read as the default', H.handlingOf(str({ steps: 'secret', save: 1, message: null })) === null);
  check('a pinned field has none', H.handlingOf(str({ steps: 'nothing' }, { source: 'pinned' })) === null);
  check('"only what the steps got" of the whole value = the value', H.handlingOf(str({ save: 'steps' })) === null);
  check('hide: Explicit String and Integer only', ['string', 'int'].every(type => H.handlingOf(str({ message: 'hide' }, { type })).message === 'hide')
    && H.handlingOf(str({ message: 'hide' }, { type: 'enum' })) === null && H.handlingOf(str({ message: 'hide' }, { type: 'boolean' })) === null && H.handlingOf(str({ message: 'hide' }, { source: 'inferred' })) === null);
  check('remove: every type', ['string', 'int', 'enum', 'boolean'].every(type => H.handlingOf(str({ message: 'remove' }, { type })).message === 'remove') && H.handlingOf(str({ message: 'remove' }, { source: 'inferred' })).message === 'remove');
  check('a save is refused: wrong value, unknown key, not an object, hide on a choice, pinned',
    [str({ steps: 'x' }), str({ foo: 1 }), str('x'), str([]), str({ message: 'hide' }, { type: 'enum' }), str({ save: 'none' }, { source: 'pinned' })].every(d => H.problemsOf(d).length === 1));
  check('a save is accepted: absent, null, every valid choice', H.problemsOf(str()).length === 0 && H.problemsOf(str(null)).length === 0
    && H.STEPS.every(steps => H.SAVE.every(save => H.MESSAGE.every(message => H.problemsOf(str({ steps, save, message })).length === 0))));
  check('stored without the defaults; nothing set = absent', JSON.stringify(H.tidy({ steps: 'value', save: 'none', message: 'keep' })) === '{"save":"none"}' && H.tidy({ steps: 'value' }) === undefined && H.tidy(null) === undefined);
  check('part: the last 4 digits, or the first word', H.partOf('Dana Levi') === 'Dana' && H.partOf('050-1234567') === '4567' && H.partOf(12000) === '2000' && H.partOf('הרצל 5, חיפה') === 'הרצל');
  check('part: never the whole value', ['Dana', '1234', 7, true, ['a'], '', null].every(v => H.partOf(v) === null));
}

function engineTests() {
  const H = need('builder/runtime/fieldHandling');
  const M = need('builder/runtime/builderMemory');
  section('B. Accept, persist, read');
  const def = (handling, over) => [{ name: 'full_name', type: 'string', source: 'explicit', domain: 'person', handling, ...over }];
  const put = (b, defs, value, source) => { const r = H.accept(b, [{ field: 'full_name', domain: 'person', value }], { defs, source }); M.applyWrites(b, r.writes); return r; };
  const readers = (b, defs) => H.promptReaders(b, () => ({ agent: { body: { fields: defs } }, crew: { body: {} } }), M.rawReaders(b));
  for (const steps of H.STEPS) for (const save of H.SAVE) {
    const defs = def({ steps, save });
    const b = { memory: {} };
    put(b, defs, 'Dana Levi');
    const r = readers(b, defs);
    const seen = r.fieldValueOf('full_name');
    const code = b.handled && b.handled.full_name && b.handled.full_name.code;
    const want = { value: 'Dana Levi', part: 'Dana', code, nothing: H.COLLECTED }[steps];
    check(`${steps}/${save}: a prompt this turn gets ${steps}`, seen === want && (steps !== 'code' || /^FULL_NAME-[0-9A-F]{6}$/.test(code)), seen);
    check(`${steps}/${save}: {{memory}} says the same`, JSON.stringify(r.memoryValuesByDomain('person')) === JSON.stringify({ full_name: want }));
    check(`${steps}/${save}: rules see the real value this turn`, valueOf(b, 'full_name') === 'Dana Levi');
    const kept = JSON.parse(JSON.stringify(H.persist(b)));
    const effective = save === 'steps' && steps === 'value' ? 'value' : save;
    const wantKept = effective === 'value' ? 'Dana Levi' : effective === 'none' || steps === 'nothing' ? undefined : want;
    check(`${steps}/${save}: kept = ${effective}`, valueOf(kept, 'full_name') === wantKept, kept);
    check(`${steps}/${save}: the value is nowhere in what is written unless it is saved`, /Levi/.test(JSON.stringify(kept)) === (effective === 'value'));
    check(`${steps}/${save}: the turn's own memory was not touched by saving`, valueOf(b, 'full_name') === 'Dana Levi');
    const later = readers(kept, defs);
    const wantLater = effective === 'value' ? want : wantKept === undefined ? H.COLLECTED : want;
    check(`${steps}/${save}: the next turn gets ${wantLater}`, later.fieldValueOf('full_name') === wantLater, later.fieldValueOf('full_name'));
    check(`${steps}/${save}: …and in {{memory}}, under its domain`, later.memoryValuesByDomain('person').full_name === wantLater && later.memoryDomainList().includes('person'));
    const same = steps === 'value' && effective === 'value';
    check(`${steps}/${save}: {{fields_current}} never shows a part or a code`, later.fieldCurrentOf('full_name') === (same ? 'Dana Levi' : H.COLLECTED));
    check(`${steps}/${save}: {{dc:}} is chosen only by a value the steps get whole`, (later.fieldDcOf('full_name') === 'Dana Levi') === same && later.withheld('full_name') === !same);
    check(`${steps}/${save}: saving again changes nothing`, JSON.stringify(H.persist(kept)) === JSON.stringify(kept) && JSON.stringify(M.loadMemory.length) !== '');
    // Out of scope: a crew that does not declare the field.
    const elsewhere = readers(kept, []);
    check(`${steps}/${save}: handled the same in a crew that does not declare it`, elsewhere.fieldValueOf('full_name') === wantLater, elsewhere.fieldValueOf('full_name'));
  }
  {
    const defs = def({ steps: 'code' });
    const b = { memory: {} };
    put(b, defs, 'Dana Levi'); const c1 = readers(b, defs).fieldValueOf('full_name');
    put(b, defs, 'Dana Levi'); const c2 = readers(b, defs).fieldValueOf('full_name');
    put(b, defs, 'Dana Cohen'); const c3 = readers(b, defs).fieldValueOf('full_name');
    check('the same value keeps its code; a new value gets a new one', c1 === c2 && c1 !== c3);
    const other = { memory: {} }; put(other, defs, 'Dana Levi');
    check('the same value has another code in another conversation', readers(other, defs).fieldValueOf('full_name') !== c1);
    check('the code cannot be computed from the value', !JSON.stringify(b.handled).includes(Buffer.from('Dana Levi').toString('hex').slice(0, 6).toUpperCase()));
  }
  {
    const b = { memory: { person: { full_name: 'Dana Levi' } } }; // saved before the field had setup
    const defs = def({ steps: 'part', save: 'none' });
    check('already saved: the steps get the part from now on', readers(b, defs).fieldValueOf('full_name') === 'Dana');
    put(b, defs, 'Dana Levi');
    check('…and collected again unchanged, it stays saved as it was', valueOf(H.persist(b), 'full_name') === 'Dana Levi');
    put(b, defs, 'Dana Cohen');
    check('…but a new value follows the setup', valueOf(H.persist(b), 'full_name') === undefined && H.isCollected(H.persist(b), 'full_name'));
    const c = { memory: { person: { full_name: 'Dana Levi' } } };
    readers(c, def({ steps: 'code', save: 'none' })).fieldValueOf('full_name');
    check('…showing a code for it does not unsave it', valueOf(H.persist(c), 'full_name') === 'Dana Levi');
  }
  {
    const defs = def({ save: 'none' });
    const b = { memory: {} }; put(b, defs, 'Dana Levi');
    const kept = H.persist(b);
    const r = H.accept(kept, [{ field: 'full_name', clear: true, domain: '*' }], { defs, source: 'rule' });
    check('Rules Clear also clears "collected"', r.writes.length === 1 && !H.isCollected(kept, 'full_name') && !('handled' in kept));
    const k2 = H.persist(b); M.clearField(k2, 'full_name');
    check('clearing by hand too', !('handled' in k2));
    const k3 = H.persist(b); H.stampSet(k3, 'full_name', 'person', defs); M.setField;
    check('a field turned back to "as always" is released when it is next set', (() => { const k = H.persist(b); put(k, def(undefined), 'Noa'); return !('handled' in k) && valueOf(k, 'full_name') === 'Noa'; })());
  }

  section('C. Write-back');
  const tryBack = (handling, first, back, saved = true) => {
    const defs = def(handling);
    let b = { memory: {} };
    put(b, defs, first);
    readers(b, defs).fieldValueOf('full_name');
    if (saved) b = JSON.parse(JSON.stringify(H.persist(b)));
    const before = valueOf(b, 'full_name');
    const value = typeof back === 'function' ? back(b) : back;
    const r = put(b, defs, value);
    return { refused: r.rejected.length === 1, reason: r.rejected[0] && r.rejected[0].reason, same: valueOf(b, 'full_name') === before, value };
  };
  for (const [what, handling, first, back] of [
    ['the mark', { steps: 'nothing' }, 'Dana Levi', '[collected]'],
    ['the mark, reworded', { steps: 'nothing' }, 'Dana Levi', ' "Collected". '],
    ['the mark inside a sentence', { steps: 'nothing' }, 'Dana Levi', 'name: [Collected]'],
    ['the mark for a value not kept', { save: 'none' }, 'Dana Levi', '[collected]'],
    ['the code', { steps: 'code' }, 'Dana Levi', b => b.handled.full_name.code],
    ['the code, lower case', { steps: 'code' }, 'Dana Levi', b => b.handled.full_name.code.toLowerCase()],
    ['the code inside a sentence', { steps: 'code' }, 'Dana Levi', b => `${b.handled.full_name.code}, Haifa`],
    ['the code when only the code is kept', { steps: 'code', save: 'steps' }, 'Dana Levi', b => `"${b.handled.full_name.code}"`],
    ['the part', { steps: 'part' }, 'Dana Levi', 'Dana'],
    ['the part, quoted and lower case', { steps: 'part' }, 'Dana Levi', '"dana".'],
    ['a piece of the value', { steps: 'part' }, 'Dana Ruth Levi', 'Ruth Levi'],
    ['the last digits', { steps: 'part' }, '0501234567', '4567'],
    ['the last digits as a number', { steps: 'part' }, '0501234567', 4567],
    ['the Hebrew part', { steps: 'part' }, 'הרצל 5, חיפה', 'הרצל'],
    ['the mark left in a message', { message: 'hide' }, 'Dana Levi', '[full_name hidden]'],
    ['…without its brackets', { message: 'hide' }, 'Dana Levi', 'full_name hidden'],
    ['…reworded and inside a sentence', { steps: 'code' }, 'Dana Levi', 'Hi, it is Full Name Hidden.'],
    ['…when nothing of the value is kept', { save: 'none', message: 'hide' }, 'Dana Levi', '[full_name hidden]'],
    ['the mark of a removed message', { message: 'remove' }, 'Dana Levi', '[message removed]'],
    ['the code inside a list', { steps: 'code' }, 'Dana Levi', b => ['x', b.handled.full_name.code]],
  ]) {
    const r = tryBack(handling, first, back);
    check(`refused: ${what}`, r.refused && r.same && !!r.reason, r);
  }
  {
    const r = tryBack({ steps: 'part', save: 'steps' }, 'Dana Levi', 'Dana');
    check('refused: the part when only the part is kept', r.refused && r.same, r);
  }
  for (const [what, handling, first, back] of [
    ['a correction with the same first word', { steps: 'part' }, 'Dana Levi', 'Dana Cohen'],
    ['a fuller value', { steps: 'part' }, 'Dana Levi', 'Dana Ruth Levi'],
    ['another name', { steps: 'code' }, 'Dana Levi', 'Noa Bar'],
    ['a shorter value the steps never saw a part of', { steps: 'nothing' }, 'Herzl 5 Haifa', 'Haifa'],
    ['another number', { steps: 'part' }, '0501234567', '0521112222'],
    ['a value with one of our words in it', { message: 'hide' }, 'Dana Levi', 'Hidden Valley'],
    ['a short number inside the old one', { steps: 'part' }, '0501234567', '123'],
  ]) {
    const r = tryBack(handling, first, back);
    check(`accepted: ${what}`, !r.refused && !r.same, r);
  }
  {
    const b = { memory: {} };
    const r = H.accept(b, [{ field: 'full_name', value: '[collected]' }], { defs: def(undefined) });
    check('a field without setup is never judged', r.rejected.length === 0 && r.writes[0].value === '[collected]' && !('handled' in b));
    const rr = H.accept({ memory: {}, handled: { full_name: { domain: null, steps: 'code', save: 'value', code: 'FULL_NAME-ABC123' } } }, [{ field: 'full_name', value: 'FULL_NAME-ABC123' }], { defs: def({ steps: 'code' }), source: 'rule' });
    check('a Rule (the author\'s own code) is not judged', rr.rejected.length === 0);
    const two = [...def({ message: 'hide' }), { name: 'nickname', type: 'string', source: 'explicit' }, { name: 'state', type: 'enum', source: 'explicit' }];
    for (const [what, field, value, refused] of [
      ['a field without setup: the mark of another field', 'nickname', '[full_name hidden]', true],
      ['…without its brackets', 'nickname', 'full_name hidden', true],
      ['…inside a sentence', 'nickname', 'I am [full_name hidden]', true],
      ['…a mark of a field we do not know any more', 'nickname', '[old_field hidden]', true],
      ['…the removed mark', 'nickname', '[message removed]', true],
      ['…the collected mark', 'nickname', '[collected]', true],
      ['…a list with a mark in it', 'nickname', ['x', '[collected]'], true],
      ['…a choice: the mark as written', 'state', '[collected]', true],
      ['…an ordinary word', 'nickname', 'collected', false],
      ['…ordinary words', 'nickname', 'message removed', false],
      ['…an ordinary sentence with "hidden"', 'nickname', 'my hidden gem', false],
      ['…brackets of its own', 'nickname', '[VIP] customer', false],
      ['a choice called "collected" can be chosen', 'state', 'collected', false],
      ['…a number', 'nickname', 12, false],
      ['…yes / no', 'nickname', true, false],
    ]) {
      const x = { memory: {}, handled: { full_name: { domain: null, steps: 'value', save: 'value' } } };
      const out = H.accept(x, [{ field, value }], { defs: two });
      check(`${refused ? 'refused' : 'accepted'}: ${what}`, (out.rejected.length === 1) === refused && (out.writes.length === 0) === refused && !(field in x.handled), out);
    }
    check('a choice WITH setup called "collected" can be chosen too', H.accept({ memory: {} }, [{ field: 'state', value: 'collected' }], { defs: [{ ...two[2], handling: { steps: 'code' } }] }).rejected.length === 0);
    check('free text with setup: "collected" alone is still the mark', H.accept({ memory: {} }, [{ field: 'full_name', value: 'Collected.' }], { defs: def({ steps: 'code' }) }).rejected.length === 1);
    check('a Rule and a person are not judged for marks either', H.accept({ memory: {} }, [{ field: 'nickname', value: '[collected]' }], { defs: two, source: 'rule' }).rejected.length === 0);
    const other = [{ kind: 'thinking', field: 'full_name', value: '[collected]' }, { kind: 'summary', name: 's', entry: {} }, { kind: 'panel', panelId: 'p', entry: {} }];
    check('writes that are not fields pass as they are', JSON.stringify(H.accept({ memory: {} }, other, { defs: def({ steps: 'code' }) }).writes) === JSON.stringify(other));
  }
}

// ─── D, E: real turns ──────────────────────────────────────────────

async function turnTests() {
  const H = need('builder/runtime/fieldHandling');
  section('D. Real turns: every steps × save');
  for (const steps of H.STEPS) for (const save of H.SAVE) {
    await world();
    const r = runnableOf({ full_name: { steps, save } });
    const t1 = await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    const b1 = await blob();
    const eff = save === 'steps' && steps === 'value' ? 'value' : save;
    const code = b1.handled?.full_name?.code;
    const shown = { value: 'Dana Levi', part: 'Dana', code, nothing: H.COLLECTED }[steps];
    const L = `${steps}/${save}`;
    check(`${L}: the extractor got the message as always`, t1.call('extract').message === 'Hi, I am Dana Levi');
    check(`${L}: the Talker's prompt: {{field}}, {{tag}}, {{memory}}`, line(t1.call('talker').prompt, 'F') === shown
      && line(t1.call('talker').prompt, 'T') === `full_name: ${shown}` && (steps === 'value' || !/Dana Levi/.test(t1.call('talker').prompt)), t1.call('talker').prompt);
    check(`${L}: the background step too`, line(t1.call('late').prompt, 'F') === shown);
    check(`${L}: a text panel too`, b1.panels.lb && b1.panels.lb.text === `PANEL ${shown}`, b1.panels.lb);
    check(`${L}: rules in that turn had the value`, valueOf(b1, 'r_equals') === 'yes' && valueOf(b1, 'r_collected') === 'yes' && valueOf(b1, 'r_notnull') === 'yes' && valueOf(b1, 'r_null') === undefined, b1.memory);
    const kept = eff === 'value' ? 'Dana Levi' : eff === 'none' || steps === 'nothing' ? undefined : shown;
    check(`${L}: the database keeps ${eff}`, valueOf(b1, 'full_name') === kept, b1.memory);
    // The next turn, with a model that has nothing new to say and one that sends back what it was shown.
    await E.query(`UPDATE context_data SET data = jsonb_set(data, '{memory,_general}', '{}'::jsonb)`);
    const t2 = await say('what now?', r, { answer: {} });
    const later = eff === 'value' ? shown : kept === undefined ? H.COLLECTED : shown;
    check(`${L}: next turn, the prompt gets ${later}`, line(t2.call('talker').prompt, 'F') === later, line(t2.call('talker').prompt, 'F'));
    check(`${L}: next turn, "already collected" ${steps === 'value' && eff === 'value' ? 'is the value' : 'says only collected'}`,
      t2.call('extract').prompt.includes(steps === 'value' && eff === 'value' ? '"full_name": "Dana Levi"' : '"full_name": "[collected]"'));
    const b2 = await blob();
    check(`${L}: next turn, "collected" holds, so nothing asks again`, valueOf(b2, 'r_collected') === 'yes' && valueOf(b2, 'r_notnull') === 'yes' && valueOf(b2, 'r_null') === undefined, b2.memory);
    check(`${L}: next turn, a rule on the value works only while it is kept`, (valueOf(b2, 'r_equals') === 'yes') === (eff === 'value'));
    if (steps !== 'value' || eff !== 'value') {
      const t3 = await say('and now?', r, { answer: { full_name: line(t2.call('talker').prompt, 'F') } });
      const b3 = await blob();
      check(`${L}: a model that sends back what it was shown changes nothing`, valueOf(b3, 'full_name') === kept && JSON.stringify(b3.handled) === JSON.stringify(b2.handled), b3);
      {
        const run = (await runsOf(t3)).find(x => x.instance_id === 'extract').run_data;
        check(`${L}: …and the refusal is on the run card, with its reason`, run.rejectedWrites?.length === 1 && !!run.rejectedWrites[0].reason && run.memoryWrites.length === 0, run.rejectedWrites);
      }
    }
  }
  {
    await world();
    const r = runnableOf({ city: { steps: 'nothing' } });
    const t1 = await say('from Haifa', r, { answer: { city: 'haifa' } });
    const run = (await runsOf(t1)).find(x => x.instance_id === 'talk').run_data;
    check('{{dc:}} of a field the steps do not get injects nothing, and the run card says it was held back', line(t1.call('talker').prompt, 'DC') === '' && run.targetedKb?.[0]?.withheld === true && !/HAIFA TEXT/.test(JSON.stringify(run)), run.targetedKb);
    await world();
    const t2 = await say('from Haifa', runnableOf({}), { answer: { city: 'haifa' } });
    const run2 = (await runsOf(t2)).find(x => x.instance_id === 'talk').run_data;
    check('…and of a field without setup it injects as always, with nothing new on the card', /HAIFA TEXT/.test(t2.call('talker').prompt) && !('withheld' in run2.targetedKb[0]));
  }

  section('E. Stop, failure, cascade, another crew, old values');
  {
    await world();
    const stop = need('builder/runtime/stopRegistry');
    const key = stop.convKey(W.conv.id);
    stop.start(key);
    onCall = async c => { if (c.who === 'extract') stop.stop(key); };
    const t = await say('Hi, I am Dana Levi', runnableOf({ full_name: { save: 'none', message: 'hide' } }), { answer: { full_name: 'Dana Levi' }, stopKey: key });
    const b = await blob();
    check('stopped: the value was never written, only that it was collected', t.out.stopped && !/Levi/.test(JSON.stringify(b)) && b.handled.full_name.held === 'none', b);
    check('stopped: the message is still settled', (await t.row()).content === 'Hi, I am [full_name hidden]', (await t.row()).content);
  }
  {
    // One Rules step: clear the field, then ask whether it was collected.
    await world();
    const r = runnableOf({ full_name: { save: 'none' } });
    await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    const rules = r.crew.body.addons.find(x => x.pluginId === 'rules');
    r.crew.body.addons[r.crew.body.addons.indexOf(rules)] = addon('rules', 'rules', { config: { rules: [
      { conditions: [], actions: [{ type: 'clear', field: 'full_name' }] },
      { conditions: [{ type: 'fields-collected', fields: ['full_name'] }], actions: [{ type: 'set', field: 'still', valueMode: 'fixed', value: 'yes' }] },
    ] } });
    await say('forget it', r, { answer: {} });
    const b = await blob();
    check('a Rule clears it: the next rule of the same step already sees it as not collected', valueOf(b, 'still') === undefined && !('handled' in b), b);
  }
  {
    await world();
    onCall = async c => { if (c.who === 'extract') failOn = /never matches/; if (c.who === 'late') throw new Error('model down'); };
    const t = await say('Hi, I am Dana Levi', runnableOf({ full_name: { message: 'hide' } }), { answer: { full_name: 'Dana Levi' } });
    check('a background step that fails: the message is still settled', (await t.row()).content === 'Hi, I am [full_name hidden]');
  }
  {
    // A crew that declares and handles the field, then one that does not know it.
    await world();
    const crewField = { id: 'f_c', name: 'employer', type: 'string', source: 'explicit', handling: { steps: 'code', save: 'value' } };
    const a = runnableOf({}, { crewFields: [crewField] });
    await say('I work at Intel Haifa', a, { answer: { employer: 'Intel Haifa' } });
    const b = runnableOf({});
    for (const x of b.crew.body.addons) if (x.config.prompt) x.config.prompt += '\nE={{field:employer}}';
    const t2 = await say('ok', b, { answer: {} });
    check('in a crew that does not declare it, the field stays handled', /^EMPLOYER-/.test(line(t2.call('talker').prompt, 'E')) && !/Intel/.test(t2.call('talker').prompt), t2.call('talker').prompt);
    check('…and what is saved is unchanged', valueOf(await blob(), 'employer') === 'Intel Haifa');
  }
  {
    await world();
    await say('Hi, I am Dana Levi', runnableOf({}), { answer: { full_name: 'Dana Levi' } });
    const r = runnableOf({ full_name: { steps: 'part', save: 'none', message: 'remove' } });
    const t2 = await say('what now?', r, { answer: { full_name: 'Dana Levi' } });
    check('setup turned on mid-conversation: an unchanged value stays saved and no message is touched', valueOf(await blob(), 'full_name') === 'Dana Levi' && (await t2.row()).content === 'what now?' && line(t2.call('talker').prompt, 'F') === 'Dana');
  }
}

// ─── F, G, H: the message ──────────────────────────────────────────

const contents = async () => (await E.query('SELECT content FROM messages WHERE role = $1 ORDER BY id', ['user'])).rows.map(r => r.content);
const resultsOf = t => t.events.filter(e => e.t === 'message.handled').flatMap(e => e.p.results);

async function messageTests() {
  const MH = need('builder/runtime/messageHandling');
  section('F. Finding the words');
  for (const [text, value, want] of [
    ['Hi, I am Dana Levi.', 'Dana Levi', 'Hi, I am [x hidden].'],
    ['DANA   levi here', 'Dana Levi', '[x hidden] here'],
    ['אני גר בחיפה', 'חיפה', 'אני גר ב[x hidden]'],
    ['נמסר לדנה לוי', 'דנה לוי', 'נמסר ל[x hidden]'],
    ['דנה לוי, שוב דנה לוי', 'דנה לוי', '[x hidden], שוב [x hidden]'],
    ['I earn 12000 a month', 12000, 'I earn [x hidden] a month'],
    ['a.b+c (x)?', 'a.b+c (x)?', '[x hidden]'],
  ]) check(`found: ${text} / ${value}`, MH.contains(text, value) && MH.hideIn(text, value, 'x') === want, MH.hideIn(text, value, 'x'));
  for (const [text, value] of [
    ['Danae Levinson', 'Dana Levi'], ['I earn 12 thousand', 12000], ['I earn 12,000', 12], ['it is 12.5', 12], ['room 1200', 12], ['it is 12.50', 50], ['it is 12,500', 500], ['haifaland', 'haifa'], ['x', 'x'], ['yes', true], ['', 'Dana'],
  ]) check(`not found: ${text} / ${value}`, !MH.contains(text, value) && MH.hideIn(text, value, 'x') === text);

  section('F. Hide');
  const hide = { full_name: { message: 'hide' } };
  {
    await world();
    const t = await say('Hi, I am Dana Levi', runnableOf(hide), { answer: { full_name: 'Dana Levi' } });
    check('the value is hidden, the rest stays', (await t.row()).content === 'Hi, I am [full_name hidden]');
    check('what happened is on the message and in the stream', (await t.row()).metadata.fieldHandling.how === 'hide' && resultsOf(t)[0].result === 'hidden', resultsOf(t));
    const run = (await runsOf(t)).find(x => x.instance_id === 'extract').run_data;
    check('…and on the run card of the step that collected it', run.fieldHandling?.[0]?.result === 'hidden' && run.blanked === true, run);
    const t2 = await say('what now?', runnableOf(hide), { answer: { full_name: 'Dana Levi' } });
    check('the next turn: no step sees the name in the history', t2.calls.every(c => !/Dana Levi/.test(c.history) && !/I am Dana/.test(c.history)) && t2.calls.some(c => /\[full_name hidden\]/.test(c.history)));
    check('…and an unchanged value touches nothing again', (await t2.row()).content === 'what now?' && resultsOf(t2).length === 0);
    const t3 = await say('sorry, I am Dana Cohen', runnableOf(hide), { answer: { full_name: 'Dana Cohen' } });
    check('a changed value is hidden again', (await t3.row()).content === 'sorry, I am [full_name hidden]');
    const { messages } = { messages: (await E.query('SELECT content, metadata FROM messages WHERE role = $1 ORDER BY id', ['user'])).rows };
    check('the customer sees that something was hidden, without our field name', MH.textForCustomer(messages[0]) === `Hi, I am ${MH.CUSTOMER_HIDDEN}`);
    check('the customer sees every other message as it is', MH.textForCustomer(messages[1]) === 'what now?');
  }
  {
    await world();
    const t = await say('I earn twelve thousand', runnableOf({ income: { message: 'hide' } }), { answer: { income: 12000 } });
    check('not found: the message is untouched', (await t.row()).content === 'I earn twelve thousand');
    check('…and it says so, on the message, the stream and the run card — never a success', resultsOf(t)[0].result === 'not_found'
      && (await t.row()).metadata.fieldHandling.results[0].result === 'not_found' && !(await t.row()).metadata.fieldHandling.how
      && (await runsOf(t)).find(x => x.instance_id === 'extract').run_data.fieldHandling[0].result === 'not_found');
    check('…and nothing else was blanked', (await runsOf(t)).every(x => !x.run_data.blanked) && (await one('SELECT metadata FROM conversations')).metadata.name === 'I earn twelve thousand');
    check('the customer sees it as it was written', MH.textForCustomer(await t.row()) === 'I earn twelve thousand');
  }
  {
    await world();
    const none = runnableOf(hide);
    await say('Dana Levi speaking', none, { answer: {} });
    await say('can you help?', none, { answer: {} });
    const t = await say('well?', none, { answer: { full_name: 'Dana Levi' } });
    check('collected late: found in the earlier message, and only there', JSON.stringify(await contents()) === JSON.stringify(['[full_name hidden] speaking', 'can you help?', 'well?']), await contents());
    check('…and the runs of both turns are blanked', (await runsOf(t)).every(x => x.run_data.blanked));
  }
  {
    await world();
    const t = await say('Dana Levi, 12000, all me', runnableOf({ full_name: { message: 'hide' }, income: { message: 'hide' } }), { answer: { full_name: 'Dana Levi', income: 12000 } });
    check('two fields in one message', (await t.row()).content === '[full_name hidden], [income hidden], all me');
    await world();
    const t2 = await say('Dana Levi, 12000, all me', runnableOf({ full_name: { message: 'hide' }, income: { message: 'remove' } }), { answer: { full_name: 'Dana Levi', income: 12000 } });
    check('remove wins over hide', (await t2.row()).content === MH.REMOVED_MESSAGE && resultsOf(t2).map(x => x.result).sort().join() === 'hidden,removed');
  }

  for (const save of ['value', 'steps', 'none']) {
    // What a real model did (30.11): it read our mark in the history and called it the customer's name.
    await world();
    const r = runnableOf({ full_name: { message: 'hide', save, steps: save === 'steps' ? 'code' : 'value' }, city: { message: 'remove' } });
    await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    const b1 = await blob();
    const t2 = await say('what now?', r, { answer: { full_name: '[full_name hidden]' } });
    const b2 = await blob();
    check(`${save}: our own mark collected as the value: refused, shown, and nothing changed`, valueOf(b2, 'full_name') === valueOf(b1, 'full_name') && JSON.stringify(b2.handled) === JSON.stringify(b1.handled)
      && /mark left in a message/.test((await runsOf(t2)).find(x => x.instance_id === 'extract').run_data.rejectedWrites[0].reason) && resultsOf(t2).length === 0 && (await t2.row()).content === 'what now?', b2);
  }

  section('F. Remove');
  const remove = { full_name: { message: 'remove' } };
  {
    await world();
    const t = await say('Hi, I am Dana Levi', runnableOf(remove), { answer: { full_name: 'Dana Levi' } });
    check('the whole text goes, the row stays', (await t.row()).content === MH.REMOVED_MESSAGE && resultsOf(t)[0].result === 'removed');
    check('the customer sees that it was removed', MH.textForCustomer(await t.row()) === MH.CUSTOMER_REMOVED);
    check('a reply without the words is untouched', (await one('SELECT content FROM messages WHERE id = $1', [t.a])).content === 'OK');
  }
  {
    await world();
    const t = await say('I earn twelve thousand', runnableOf({ income: { message: 'remove' } }), { answer: { income: 12000 } });
    check('not found: this turn\'s message is removed, and it says which', (await t.row()).content === MH.REMOVED_MESSAGE && resultsOf(t)[0].result === 'removed_turn' && resultsOf(t)[0].messageId === t.u);
  }
  for (const [what, handling, answer, text] of [
    ['a yes/no', { agreed: { message: 'remove' } }, { agreed: true }, 'sure, go on'],
    ['a choice', { city: { message: 'remove' } }, { city: 'haifa' }, 'the northern capital'],
    ['an inferred field', { mood: { message: 'remove' } }, { mood: 'angry' }, 'this is outrageous'],
  ]) {
    await world();
    const t = await say(text, runnableOf(handling), { answer });
    check(`remove works on ${what}`, (await t.row()).content === MH.REMOVED_MESSAGE && resultsOf(t)[0].result === 'removed_turn');
  }
  {
    await world();
    const r = runnableOf({ full_name: { message: 'remove', save: 'none' } });
    const t1 = await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    answers.talker = 'Nice to meet you Dana Levi';
    const t2 = await say('what are the fees?', r, { answer: { full_name: 'Dana Levi' } });
    check('not saved, collected again from a reply: an unrelated message is NOT removed', (await t1.row()).content === MH.REMOVED_MESSAGE && (await t2.row()).content === 'what are the fees?' && resultsOf(t2)[0].result === 'recollected', [await contents(), resultsOf(t2)]);
    const t3 = await say('again, Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    check('…but a message that really holds the words is', (await t3.row()).content === MH.REMOVED_MESSAGE);
  }
  for (const save of ['steps', 'none']) for (const steps of ['part', 'code', 'nothing']) {
    await world();
    const r = runnableOf({ full_name: { message: 'remove', save, steps } });
    await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    const t2 = await say('what are the fees?', r, { answer: { full_name: 'Dana Levi' } });
    check(`${steps}/${save}: the same value again never removes an unrelated message`, (await t2.row()).content === 'what are the fees?', resultsOf(t2));
  }
  {
    await world();
    const none = runnableOf(remove);
    await say('Dana Levi speaking', none, { answer: {} });
    const t = await say('well?', none, { answer: { full_name: 'Dana Levi' } });
    check('collected late: the message that holds the words goes, not this turn\'s', JSON.stringify(await contents()) === JSON.stringify([MH.REMOVED_MESSAGE, 'well?']), [await contents(), resultsOf(t)]);
  }

  section('F. The reply of that turn');
  for (const [how, want] of [['hide', 'Hi, I am [full_name hidden]'], ['remove', MH.REMOVED_MESSAGE]]) {
    await world();
    const r = runnableOf({ full_name: { message: how } }, { panels: false });
    await say('hello', r, { answer: {} });
    answers.talker = 'Earlier words, Dana Levi';
    const t0 = await say('who knows', r, { answer: {} });
    answers.talker = 'Hello Dana Levi! Nice, dana levi.';
    const t = await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    const reply = async x => one('SELECT content, metadata FROM messages WHERE id = $1', [x.a]);
    check(`${how}: the same words in the reply are hidden, the rest of it stays`, (await t.row()).content === want && (await reply(t)).content === 'Hello [full_name hidden]! Nice, [full_name hidden].', await reply(t));
    check(`${how}: …its other metadata stays, and it says so in the result`, !!(await reply(t)).metadata.replyTiming && resultsOf(t)[0].replyHidden === true && (await t.row()).metadata.fieldHandling.results[0].replyHidden === true, await reply(t));
    check(`${how}: the customer sees no field name in it`, MH.textForCustomer(await reply(t)) === `Hello ${MH.CUSTOMER_HIDDEN}! Nice, ${MH.CUSTOMER_HIDDEN}.`);
    check(`${how}: another turn's reply stays, as the page says`, (await reply(t0)).content === 'Earlier words, Dana Levi');
    answers.talker = 'ok';
    const t2 = await say('what now?', r, { answer: {} });
    check(`${how}: the next turn's history does not have it from this turn`, t2.calls.every(c => !/Hello Dana Levi|I am Dana Levi/.test(c.history)) && t2.calls.some(c => /Hello \[full_name hidden\]/.test(c.history)));
  }
  {
    await world();
    answers.talker = 'So, 12000 a month';
    const t = await say('I earn twelve thousand', runnableOf({ income: { message: 'hide' } }), { answer: { income: 12000 } });
    check('not found in the message but said in the reply: hidden there, and the message still says not found', (await one('SELECT content FROM messages WHERE id = $1', [t.a])).content === 'So, [income hidden] a month'
      && (await t.row()).content === 'I earn twelve thousand' && resultsOf(t)[0].result === 'not_found' && resultsOf(t)[0].replyHidden === true && (await runsOf(t)).every(x => x.run_data.blanked), resultsOf(t));
  }
  {
    await world();
    const r = runnableOf({ full_name: { message: 'remove', save: 'none' } });
    answers.talker = 'ok';
    await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    answers.talker = 'Sure, Dana Levi';
    const t2 = await say('fees?', r, { answer: { full_name: 'Dana Levi' } });
    check('collected again: that reply is another turn\'s, it stays', (await one('SELECT content FROM messages WHERE id = $1', [t2.a])).content === 'Sure, Dana Levi' && resultsOf(t2)[0].result === 'recollected');
  }
  {
    await world();
    const r = runnableOf({ full_name: { message: 'hide' } });
    answers.talker = 'Hello Dana Levi';
    const t1 = await say('Dana Levi speaking', r, { answer: {} });
    answers.talker = 'ok';
    await say('well?', r, { answer: { full_name: 'Dana Levi' } });
    check('…and that reply keeps its other metadata', !!(await one('SELECT metadata FROM messages WHERE id = $1', [t1.a])).metadata.replyTiming);
    check('collected late: the reply to the message that held the words, too', (await one('SELECT content FROM messages WHERE id = $1', [t1.a])).content === 'Hello [full_name hidden]');
  }
  {
    // A message the agent sent on its own between the two, and a later prompt that carried the reply.
    await world();
    const r = runnableOf({ full_name: { message: 'hide' } });
    answers.talker = 'Hello Dana Levi';
    const t1 = await say('Dana Levi speaking', r, { answer: {} });
    const pro = await one(`INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1,'assistant','Still there, Dana Levi?','{"proactive":true}') RETURNING id`, [W.conv.id]);
    await E.query(`INSERT INTO addon_runs (id, conversation_id, message_id, instance_id, plugin_id, status, started_at, run_data) VALUES ('later', $1, $2, 'kb', 'kb-retriever', 'success', now(), $3)`, [W.conv.id, pro.id + 500, JSON.stringify({ prompt: 'HISTORY: Hello   Dana Levi' })]);
    answers.talker = 'ok';
    await say('well?', r, { answer: { full_name: 'Dana Levi' } });
    check('a message the agent sent on its own is not a reply of that turn: it stays', (await one('SELECT content FROM messages WHERE id = $1', [pro.id])).content === 'Still there, Dana Levi?' && (await one('SELECT content FROM messages WHERE id = $1', [t1.a])).content === 'Hello [full_name hidden]');
    check('a later prompt that carried the reply is blanked', !/Dana/.test(JSON.stringify((await one("SELECT run_data FROM addon_runs WHERE id = 'later'")).run_data)));
  }
  {
    await world();
    answers.talker = 'Hello Dana Levi';
    const t = await say('Hi, I am Dana Levi', runnableOf({ full_name: { steps: 'nothing', save: 'none' } }), { answer: { full_name: 'Dana Levi' } });
    check('message "keep": the reply is not touched', (await one('SELECT content FROM messages WHERE id = $1', [t.a])).content === 'Hello Dana Levi');
  }

  section('F. What must never be touched');
  {
    await world();
    const other = await one(`INSERT INTO conversations (user_id, agent_id, kind, channel, status, metadata) VALUES ($1,$2,'user','web','active',$3) RETURNING id`, [W.user.id, W.agent.id, JSON.stringify({ kind: 'live', name: 'Hi, I am Dana Levi' })]);
    const o = await one(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user','Hi, I am Dana Levi') RETURNING id`, [other.id]);
    answers.talker = 'Hello Dana Levi';
    const t = await say('Hi, I am Dana Levi', runnableOf(remove), { answer: { full_name: 'Dana Levi' } });
    check('a message of another conversation', (await one('SELECT content FROM messages WHERE id = $1', [o.id])).content === 'Hi, I am Dana Levi' && (await one('SELECT metadata FROM conversations WHERE id = $1', [other.id])).metadata.name === 'Hi, I am Dana Levi');
    await E.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'assistant','Noa Bar, welcome')`, [W.conv.id]);
    await E.query(`UPDATE messages SET content = 'I am Noa Bar' WHERE id = $1`, [o.id]);
    const t2 = await say('fine', runnableOf(hide), { answer: { full_name: 'Noa Bar' } });
    check('…also when the words are only there', (await one('SELECT content FROM messages WHERE id = $1', [o.id])).content === 'I am Noa Bar' && resultsOf(t2)[0].result === 'not_found', resultsOf(t2));
    check('a reply is never removed', (await one('SELECT content FROM messages WHERE id = $1', [t.a])).content === 'Hello [full_name hidden]');
  }
  {
    await world();
    const r = runnableOf({}, { allFields: [...fieldsOf({}), { id: 'f_r', name: 'r_equals', type: 'string', source: 'explicit', handling: { message: 'remove' } }] });
    const t = await say('Hi, I am Dana Levi', r, { answer: { full_name: 'Dana Levi' } });
    check('a value set by a Rule', (await t.row()).content === 'Hi, I am Dana Levi' && valueOf(await blob(), 'r_equals') === 'yes' && resultsOf(t).length === 0);
  }
  {
    await world();
    await E.query(`UPDATE agents SET url_slug = 'old_name'`);
    const t = await say('Hi, I am Dana Levi', runnableOf(hide), { answer: { full_name: 'Dana Levi' } });
    check('(must be touched) an agent that was renamed: its older conversations too', (await t.row()).content === 'Hi, I am [full_name hidden]', resultsOf(t));
  }
  {
    await world();
    const pin = { id: 'f_p', name: 'bank', type: 'enum', enumType: 'en_city', source: 'pinned', defaultValue: 'haifa', handling: { message: 'remove', save: 'none' } };
    const t = await say('hello haifa', runnableOf({}, { allFields: [...fieldsOf({}), pin] }), { answer: {} });
    check('a pinned value', (await t.row()).content === 'hello haifa' && valueOf(await blob(), 'bank') === 'haifa');
  }
  {
    await world();
    failOn = null;
    onCall = async c => { if (c.who === 'late') failOn = /UPDATE messages SET content/; };
    const t = await say('Hi, I am Dana Levi', runnableOf(hide), { answer: { full_name: 'Dana Levi' } });
    onCall = async () => {}; failOn = null;
    const m = await t.row();
    check('all or nothing: the database failed, nothing was touched, nothing claims it was', m.content === 'Hi, I am Dana Levi' && Array.isArray(m.metadata.fieldHandling.pending) && !m.metadata.fieldHandling.how && (await runsOf(t)).every(x => !x.run_data.blanked), m);
    check('…and what has to be done is noted without the value', !/Dana/.test(JSON.stringify(m.metadata)));
    const t2 = await say('what now?', runnableOf(hide), { answer: {} });
    check('a turn right after does not act for one that may still be running', (await t.row()).content === 'Hi, I am Dana Levi');
    await E.query(`UPDATE messages SET metadata = jsonb_set(metadata, '{fieldHandling,at}', '"2026-01-01T00:00:00Z"') WHERE id = $1`, [t.u]);
    const t3 = await say('hello?', runnableOf(hide), { answer: {} });
    check('a later turn finishes it', (await t.row()).content === 'Hi, I am [full_name hidden]' && resultsOf(t3)[0].late === true, await t.row());
    check('…and touches nothing else', (await t2.row()).content === 'what now?' && (await t3.row()).content === 'hello?');
  }
  {
    await world();
    onCall = async c => { if (c.who === 'late') failOn = /UPDATE messages SET content/; };
    const t = await say('Hi, I am Dana Levi', runnableOf({ full_name: { message: 'hide', save: 'none' } }), { answer: { full_name: 'Dana Levi' } });
    onCall = async () => {}; failOn = null;
    await E.query(`UPDATE messages SET metadata = jsonb_set(metadata, '{fieldHandling,at}', '"2026-01-01T00:00:00Z"') WHERE id = $1`, [t.u]);
    const t2 = await say('hello?', runnableOf({ full_name: { message: 'hide', save: 'none' } }), { answer: {} });
    check('hide after a crash, with the value not kept: not done, and it says so', (await t.row()).content === 'Hi, I am Dana Levi' && resultsOf(t2)[0].result === 'not_done' && (await t.row()).metadata.fieldHandling.results[0].result === 'not_done', resultsOf(t2));
  }
  {
    await world();
    onCall = async c => { if (c.who === 'late') await E.query('DELETE FROM messages'); };
    const t = await say('Hi, I am Dana Levi', runnableOf(hide), { answer: { full_name: 'Dana Levi' } });
    check('messages deleted meanwhile: nothing comes back, no error', (await one('SELECT count(*)::int n FROM messages')).n === 0 && !!t.out);
    await world();
    onCall = async c => { if (c.who === 'late') { await E.query('DELETE FROM messages'); await E.query('DELETE FROM conversations'); } };
    const t2 = await say('Hi, I am Dana Levi', runnableOf(hide), { answer: { full_name: 'Dana Levi' } });
    check('the conversation deleted meanwhile: no error', !!t2.out && (await one('SELECT count(*)::int n FROM error_events')).n === 0);
  }
  {
    await world();
    onCall = async c => { if (c.who === 'late') await E.query(`INSERT INTO messages (conversation_id, role, content) VALUES (${W.conv.id}, 'user', 'me again, Dana Levi')`); };
    const t = await say('Hi, I am Dana Levi', runnableOf(hide), { answer: { full_name: 'Dana Levi' } });
    check('a fast next message is not touched by this turn', JSON.stringify(await contents()) === JSON.stringify(['Hi, I am [full_name hidden]', 'me again, Dana Levi']), [await contents(), t.u]);
  }

  section('G. The leak search');
  for (const how of ['hide', 'remove']) for (const save of ['value', 'none']) {
    await world();
    const SECRET = 'Zelda Quark';
    const r = runnableOf({ full_name: { message: how, steps: 'nothing', save } });
    await say('hello', r, { answer: {}, name: false });
    await E.query(`UPDATE conversations SET metadata = metadata || '{"name":"My name is Zelda Quark, hi"}'`);
    answers.talker = 'Thanks Zelda Quark, noted.';
    answers.late = {};
    const text = 'My name is Zelda Quark, hi';
    const t = await say(text, r, { answer: { full_name: SECRET } });
    // A later run whose prompt carried the whole text (a fast next turn).
    await E.query(`INSERT INTO addon_runs (id, conversation_id, message_id, instance_id, plugin_id, status, started_at, run_data) VALUES ('early', $1, $2, 'x', 'x', 'success', now(), $3)`, [W.conv.id, t.a + 50, JSON.stringify({ prompt: 'nothing here' })]);
    const L = `${how}/${save}`;
    const find = async table => (await one(`SELECT count(*)::int n FROM ${table} x WHERE x::text ILIKE '%zelda quark%'`)).n;
    check(`${L}: not in any message`, await find('messages') === 0);
    check(`${L}: not in the conversation's title`, await find('conversations') === 0);
    check(`${L}: not in that turn's run records`, await find('addon_runs') === 0, (await E.query(`SELECT instance_id, run_data FROM addon_runs x WHERE x::text ILIKE '%zelda quark%'`)).rows);
    check(`${L}: the run records are still there, with their time and status`, (await runsOf(t)).length >= 4 && (await runsOf(t)).every(x => x.run_data.blanked && typeof x.run_data.durationMs === 'number' && x.run_data.label !== undefined), await runsOf(t));
    check(`${L}: ${save === 'none' ? 'nowhere in the memory' : 'in the memory only as the saved field'}`, (await find('context_data')) === (save === 'none' ? 0 : 1));
    check(`${L}: no error, trigger or usage row holds it`, (await find('error_events')) + (await find('trigger_events')) + (await find('llm_usage')) === 0);
    const all = [];
    for (const { t: tb } of (await E.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema()`)).rows) if (await find(tb)) all.push(tb);
    check(`${L}: the whole database: ${save === 'none' ? 'no trace' : 'the saved field and nothing else'}`, JSON.stringify(all) === JSON.stringify(save === 'none' ? [] : ['context_data']), all);
  }
  {
    // Later prompts that carried the text: blanked when it is found late.
    await world();
    const r = runnableOf({ full_name: { message: 'hide' } });
    const t1 = await say('this is Zelda Quark speaking', r, { answer: {} });
    await E.query(`INSERT INTO addon_runs (id, conversation_id, message_id, instance_id, plugin_id, status, started_at, run_data) VALUES ('kb', $1, $2, 'kb', 'kb-retriever', 'success', now(), $3)`, [W.conv.id, t1.a + 1, JSON.stringify({ prompt: 'HISTORY: this is   Zelda Quark speaking' })]);
    await say('well?', r, { answer: { full_name: 'Zelda Quark' } });
    check('a later prompt that carried the text is blanked', !/Zelda/.test(JSON.stringify((await one(`SELECT run_data FROM addon_runs WHERE id = 'kb'`)).run_data)));
  }
  {
    // What the page says STAYS. If one of these ever changes, the page must.
    await world();
    const r = runnableOf({ full_name: { message: 'hide' } }, { extra: [addon('summ', 'summarizer', { lane: 'offline', config: { name: 'S', prompt: '##WHO summ' } })] });
    answers.talker = 'Hello Zelda Quark';
    answers.summ = { text: 'The customer is Zelda Quark' };
    await say('earlier, also Zelda Quark', r, { answer: {} });
    const t = await say('I am Zelda Quark', r, { answer: { full_name: 'Zelda Quark' } });
    const b = await blob();
    check('stays, as the page says: replies of other turns', /Zelda Quark/.test((await one(`SELECT content FROM messages WHERE role = 'assistant' ORDER BY id LIMIT 1`)).content) && !/Zelda/.test((await one('SELECT content FROM messages WHERE id = $1', [t.a])).content));
    check('stays, as the page says: other messages', (await contents())[0] === 'earlier, also Zelda Quark' && (await contents())[1] === 'I am [full_name hidden]');
    check('stays, as the page says: summaries and panels', /Zelda Quark/.test(b.summary.S.text) && /Zelda Quark/.test(b.panels.lb.text), b.summary);
  }

  section('H. A set value, a starting value, a proactive turn');
  {
    await world();
    const H = need('builder/runtime/fieldHandling');
    const M = need('builder/runtime/builderMemory');
    const r = runnableOf({ full_name: { save: 'none', message: 'remove', steps: 'nothing' } });
    await say('hello, Dana Levi', r, { answer: {} });
    const b = await M.loadMemory(W.user.id, W.conv.id);
    M.setField(b, 'full_name', 'Dana Levi', 'person');
    H.stampSet(b, 'full_name', 'person', H.defsOf(r));
    await M.saveMemory(W.user.id, W.conv.id, b);
    check('set by a person: "not saved" holds for it too', !/Levi/.test(JSON.stringify((await blob()).memory)) && H.isCollected(await blob(), 'full_name'));
    const t = await say('ok', r, { answer: {} });
    check('…and no message is touched', JSON.stringify(await contents()) === JSON.stringify(['hello, Dana Levi', 'ok']) && line(t.call('talker').prompt, 'F') === H.COLLECTED);
  }
  {
    await world();
    const bp = need('builder/services/builderProjects');
    const runnerPath = require.resolve(path.join(SERVER, 'builder/runtime/BuilderRunner'));
    delete require.cache[runnerPath];
    const r = runnableOf({ full_name: { message: 'remove', save: 'none' } }, { panels: false });
    const real = bp.resolveRunnable;
    bp.resolveRunnable = async () => r;
    const { runProactive } = require(runnerPath);
    await E.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user','Hi, I am Dana Levi'), ($1,'user','bye now')`, [W.conv.id]);
    answers.extract = { full_name: 'Dana Levi' };
    answers.talker = '';
    quiet(true);
    await runProactive({ agentSlug: 'acme', userId: W.user.id, conversationId: W.conv.id, crewId: 'cr', brief: 'Say hi to Dana Levi' });
    quiet(false);
    check('a proactive turn: only a message the customer wrote is touched, never "this turn\'s"', JSON.stringify(await contents()) === JSON.stringify([need('builder/runtime/messageHandling').REMOVED_MESSAGE, 'bye now']), await contents());
    check('…and the runs of a silent one do not keep it', (await one(`SELECT count(*)::int n FROM addon_runs x WHERE x::text LIKE '%Dana Levi%'`)).n === 0);
    bp.resolveRunnable = real;
    delete require.cache[runnerPath];
  }
}

// ─── K. The setup service and the MCP ──────────────────────────────

async function setupWorld({ published = true } = {}) {
  await fresh();
  const body = { name: 'Acme', slug: 'acme', spec: '', persona: 'P', fields: fieldsOf({ income: { steps: 'code' } }), enums: [CITY], domains: [], parameters: [], personas: [], snippets: [], cortex: [], defaultCrewId: 'cr' };
  const pin = { id: 'f_pin', name: 'bank', type: 'enum', enumType: 'en_city', source: 'pinned', defaultValue: 'haifa' };
  const crew = { name: 'Main', description: '', spec: '', addons: [addon('extract', 'field-extractor')], fields: [{ id: 'c1', name: 'employer', type: 'string', source: 'explicit' }, pin, { id: 'c2', name: 'city', type: 'string', source: 'explicit' }] };
  const other = { name: 'Other', description: '', spec: '', addons: [], fields: [{ id: 'o1', name: 'shoe', type: 'int', source: 'explicit' }] };
  await E.query(`INSERT INTO builder_projects (id, name, owner_user_id) VALUES ('pr','Acme','o')`);
  await E.query(`INSERT INTO builder_agents (id, project_id, slug, viewing_version_id, active_version_id, published_version_id) VALUES ('ag','pr','acme','v1','v1',$1)`, [published ? 'v1' : null]);
  await E.query(`INSERT INTO builder_agent_versions (id, agent_id, number, body) VALUES ('v1','ag',4,$1)`, [JSON.stringify(body)]);
  for (const [id, b] of [['cr', crew], ['ot', other]]) {
    await E.query(`INSERT INTO builder_crews (id, agent_id, position, viewing_version_id, active_version_id, published_version_id) VALUES ($1,'ag',0,$2,$2,$3)`, [id, `v_${id}`, published ? `v_${id}` : null]);
    await E.query(`INSERT INTO builder_crew_versions (id, crew_id, number, body) VALUES ($1,$2,4,$3)`, [`v_${id}`, id, JSON.stringify(b)]);
  }
  return { body, crew, other };
}
const activeBody = async (kind, id) => (await one(`SELECT v.body, v.number, p.active_version_id, p.viewing_version_id, p.published_version_id FROM builder_${kind}s p JOIN builder_${kind}_versions v ON v.id = p.active_version_id WHERE p.id = $1`, [id]));

async function setupTests() {
  section('K. The setup service');
  const S = need('builder/services/fieldSetup');
  const refusal = async p => { try { await p; return null; } catch (e) { return `${e.status}/${e.code}`; } };
  let w = await setupWorld();
  let v = await S.read({ slug: 'acme' });
  const row = (x, f, crewId = null) => x.fields.find(y => y.field === f && y.crewId === crewId);
  check('reads every field of the agent and of every crew, with what really applies', v.fields.length === 9 && v.version === 4 && row(v, 'income').handling.steps === 'code' && row(v, 'income').set && !row(v, 'full_name').set && row(v, 'employer', 'cr').crewName === 'Main' && row(v, 'shoe', 'ot').canHide, v.fields);
  check('…what may be chosen', row(v, 'full_name').canHide && !row(v, 'city').canHide && !row(v, 'mood').canHide && !row(v, 'bank', 'cr').canHandle);
  check('…and that customers get a change after Publish', v.fields.every(f => f.live === 'after_publish'));
  check('reading writes nothing', (await one('SELECT count(*)::int n FROM builder_agent_versions')).n === 1);
  const untouched = JSON.stringify((await one("SELECT body FROM builder_agent_versions WHERE id = 'v1'")).body);

  let r = await S.change({ slug: 'acme', changes: [{ field: 'full_name', handling: { steps: 'part', message: 'hide' } }], token: v.token, description: 'noa' });
  let a = await activeBody('agent', 'ag');
  check('a change is a new active version; the published one did not move', r.saved && a.number === 5 && a.active_version_id === a.viewing_version_id && a.active_version_id !== 'v1' && a.published_version_id === 'v1' && r.version === 5, a);
  check('…that differs from the last active one only by that field', (() => { const x = JSON.parse(JSON.stringify(a.body)); const f = x.fields.find(y => y.name === 'full_name'); const ok = JSON.stringify(f.handling) === '{"steps":"part","message":"hide"}'; delete f.handling; return ok && JSON.stringify(x.fields) === JSON.stringify(JSON.parse(untouched).fields) && JSON.stringify({ ...x, fields: 0 }) === JSON.stringify({ ...JSON.parse(untouched), fields: 0 }); })(), a.body);
  check('…the old version is exactly as it was', JSON.stringify((await one("SELECT body FROM builder_agent_versions WHERE id = 'v1'")).body) === untouched);
  check('…and crews whose fields did not change got no version', (await one('SELECT count(*)::int n FROM builder_crew_versions')).n === 2);
  check('the answer is what is now saved, with its new token', row(r, 'full_name').handling.message === 'hide' && r.token !== v.token && r.token === (await S.read({ slug: 'acme' })).token);

  check('an old token: conflict, nothing saved', (await refusal(S.change({ slug: 'acme', changes: [{ field: 'mood', handling: { steps: 'nothing' } }], token: v.token }))) === '409/changed' && (await activeBody('agent', 'ag')).number === 5);
  v = await S.read({ slug: 'acme' });
  await E.query("UPDATE builder_agent_versions SET body = jsonb_set(body, '{persona}', '\"changed in place\"') WHERE number = 5");
  check('a body saved in place (same version): conflict too', (await refusal(S.change({ slug: 'acme', changes: [{ field: 'mood', handling: { steps: 'nothing' } }], token: v.token }))) === '409/changed');
  v = await S.read({ slug: 'acme' });
  await E.query("UPDATE builder_crew_versions SET body = jsonb_set(body, '{name}', '\"Renamed\"') WHERE id = 'v_ot'");
  check('a crew changed meanwhile: conflict too', (await refusal(S.change({ slug: 'acme', changes: [{ field: 'mood', handling: { steps: 'nothing' } }], token: v.token }))) === '409/changed');
  r = await S.change({ slug: 'acme', changes: [{ field: 'mood', handling: { steps: 'nothing' } }] });
  a = await activeBody('agent', 'ag');
  check('without a token it starts from the latest active version, in-place edits included', r.saved && a.body.persona === 'changed in place' && a.number === 6);

  r = await S.change({ slug: 'acme', changes: [{ field: 'employer', handling: { save: 'none' } }, { field: 'shoe', handling: { message: 'remove' } }, { field: 'income', handling: null }] });
  a = await activeBody('agent', 'ag');
  const c1 = await activeBody('crew', 'cr'); const c2 = await activeBody('crew', 'ot');
  check('agent and crews in one change: one shared number, all active', a.number === 7 && c1.number === 7 && c2.number === 7 && c1.body.fields[0].handling.save === 'none' && c2.body.fields[0].handling.message === 'remove' && !('handling' in a.body.fields.find(f => f.name === 'income')));
  check('…the crews\' other parts are as they were', c1.body.addons.length === 1 && c2.body.name === 'Renamed' && c1.published_version_id === 'v_cr');
  r = await S.change({ slug: 'acme', changes: [{ field: 'employer', handling: { steps: 'code' } }] });
  check('only the keys sent change', JSON.stringify(row(r, 'employer', 'cr').handling) === JSON.stringify({ steps: 'code', save: 'none', message: 'keep' }));
  r = await S.change({ slug: 'acme', changes: [{ field: 'employer', handling: { steps: null } }] });
  check('a key sent as null goes back to its default', row(r, 'employer', 'cr').handling.steps === 'value' && row(r, 'employer', 'cr').handling.save === 'none');
  const n0 = (await one('SELECT count(*)::int n FROM builder_agent_versions')).n;
  r = await S.change({ slug: 'acme', changes: [{ field: 'employer', handling: { save: 'none' } }] });
  check('nothing to change: no new version', r.saved === false && (await one('SELECT count(*)::int n FROM builder_agent_versions')).n === n0);
  for (const [what, changes, code] of [
    ['no such field', [{ field: 'nope', handling: {} }], '400/bad_change'],
    ['a field with that name in two places', [{ field: 'city', handling: { steps: 'code' } }], '400/bad_change'],
    ['hide on a choice', [{ field: 'city', crewId: null, handling: { message: 'hide' } }], '400/bad_change'],
    ['a pinned field', [{ field: 'bank', handling: { steps: 'code' } }], '400/bad_change'],
    ['a wrong value', [{ field: 'mood', handling: { save: 'maybe' } }], '400/bad_change'],
    ['an unknown key', [{ field: 'mood', handling: { hide: true } }], '400/bad_change'],
    ['not an object', [{ field: 'mood', handling: 'hide' }], '400/bad_change'],
    ['no field name', [{ handling: {} }], '400/bad_change'],
    ['no changes', [], '400/bad_change'],
    ['one good and one bad: nothing is saved', [{ field: 'mood', handling: { save: 'none' } }, { field: 'nope', handling: {} }], '400/bad_change'],
  ]) check(`refused: ${what}`, (await refusal(S.change({ slug: 'acme', changes }))) === code && (await one('SELECT count(*)::int n FROM builder_agent_versions')).n === n0);
  check('refused: no such agent', (await refusal(S.read({ slug: 'nope' }))) === '404/no_agent' && (await refusal(S.change({ slug: 'nope', changes: [{ field: 'x', handling: {} }] }))) === '404/no_agent');
  r = await S.change({ slug: 'acme', changes: [{ field: 'city', crewId: 'cr', handling: { message: 'hide' } }] });
  check('a name in two places: the crew says which', row(r, 'city', 'cr').handling.message === 'hide' && !row(r, 'city').set);
  failOn = /insert into "builder_agent_versions"/i;
  const crewsBefore = (await one('SELECT count(*)::int n FROM builder_crew_versions')).n;
  check('all or nothing: the database failed, the crew version is not there either', (await refusal(S.change({ slug: 'acme', changes: [{ field: 'shoe', handling: { save: 'none' } }] }))) !== null && (await one('SELECT count(*)::int n FROM builder_crew_versions')).n === crewsBefore);
  failOn = null;
  w = await setupWorld({ published: false });
  check('never published: it says a change applies at once', (await S.read({ slug: 'acme' })).fields.every(f => f.live === 'at_once'));
  await E.query("UPDATE builder_agents SET published_version_id = 'v1'");
  v = await S.read({ slug: 'acme' });
  check('…separately for the agent and each crew', row(v, 'mood').live === 'after_publish' && row(v, 'shoe', 'ot').live === 'at_once');

  section('K. The keep-rule');
  const cur = [{ fields: fieldsOf({ full_name: { steps: 'part' }, income: { save: 'none' } }) }, { fields: [{ id: 'c1', name: 'employer', type: 'string', source: 'explicit', handling: { message: 'hide' } }] }];
  const bare = () => ({ name: 'x', fields: fieldsOf({}) });
  const f = (b, n) => b.body.fields.find(x => x.name === n);
  let k = S.keep(bare(), cur);
  check('a body that does not mention it keeps it', f(k, 'full_name').handling.steps === 'part' && f(k, 'income').handling.save === 'none' && !('handling' in f(k, 'mood')));
  k = S.keep({ fields: [{ id: 'f_name', name: 'renamed', type: 'string', source: 'explicit' }] }, cur);
  check('…for a renamed field (same id)', f(k, 'renamed').handling.steps === 'part');
  k = S.keep({ fields: [{ id: 'new', name: 'employer', type: 'string', source: 'explicit' }] }, cur);
  check('…for a field that moved from a crew', f(k, 'employer').handling.message === 'hide');
  k = S.keep({ fields: [{ ...fieldsOf({})[0], handling: null }, { ...fieldsOf({})[1], handling: { save: 'value' } }] }, cur);
  check('null, or all defaults, removes it', !('handling' in f(k, 'full_name')) && !('handling' in f(k, 'income')));
  check('a wrong one is refused', S.keep({ fields: [{ ...fieldsOf({})[0], handling: { steps: 'x' } }] }, cur).problems.length === 1);
  check('kept, but the field became a choice: refused, not silently dropped', /kept from the current version/.test(S.keep({ fields: [{ id: 'c1', name: 'employer', type: 'enum', source: 'explicit' }] }, cur).problems[0]));
  check('a body without fields passes as it is', S.keep({ name: 'x' }, cur).body.name === 'x' && !('fields' in S.keep({ name: 'x' }, cur).body));
  const same = bare(); check('no setup anywhere: the same content', JSON.stringify(S.keep(same, [{ fields: fieldsOf({}) }]).body) === JSON.stringify(same));

  section('K. The Builder MCP');
  await setupWorld();
  const express = require('express');
  const bpPath = require.resolve(path.join(SERVER, 'builder/services/builderProjects'));
  const app = express();
  app.use(express.json());
  quiet(true);
  app.use('/builder/mcp', need('builder/routes/mcpRoute'));
  quiet(false);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/builder/mcp`;
  const call = async (method, p, body) => { const x = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, text: await x.text() }; };
  let t = await call('GET', '');
  check('the entry page teaches it, with the honest limits', t.text.includes('/agents/<slug>/field-setup') && /never say the model does not get it/.test(t.text) && /Replies of other turns, summaries, panels and logs stay/.test(t.text));
  t = await call('GET', '/agents/acme/field-setup');
  check('GET: every field in words', t.status === 200 && /income \(explicit int\): next steps get a code instead/.test(t.text) && /employer \(explicit string\) — as always/.test(t.text) && /bank — pinned/.test(t.text) && /Crew Main \(cr\)/.test(t.text) && !/AT ONCE:/.test(t.text), t.text);
  t = await call('POST', '/agents/acme/field-setup', { field: 'employer', handling: { steps: 'code', save: 'steps' }, description: 'why' });
  check('POST: saved as a new version, shown back', t.status === 200 && /Saved as v5: employer/.test(t.text) && /employer \(explicit string\): next steps get a code instead · saved: only what the steps got/.test(t.text) && (await activeBody('crew', 'cr')).body.fields[0].handling.save === 'steps', t.text);
  t = await call('POST', '/agents/acme/field-setup', { changes: [{ field: 'mood', handling: { save: 'none' } }, { field: 'city', crew: 'cr', handling: { message: 'hide' } }] });
  check('POST: several at once, a crew by its id', t.status === 200 && (await activeBody('crew', 'cr')).body.fields[2].handling.message === 'hide' && (await activeBody('agent', 'ag')).body.fields.find(x => x.name === 'mood').handling.save === 'none', t.text);
  t = await call('POST', '/agents/acme/field-setup', { field: 'city', handling: { message: 'hide' } });
  check('POST: refused with the reason, nothing saved', t.status === 400 && /Nothing saved/.test(t.text) && /say which/.test(t.text));
  t = await call('POST', '/agents/acme/field-setup', { field: 'mood', steps: 'code' });
  check('POST: an unknown key is refused', t.status === 400 && /unknown key\(s\): steps/.test(t.text));
  check('no such agent → 404', (await call('GET', '/agents/nope/field-setup')).status === 404);
  const whole = JSON.parse(JSON.stringify((await activeBody('agent', 'ag')).body));
  for (const x of whole.fields) delete x.handling;
  quiet(true); t = await call('POST', '/agents/acme', { body: whole }); quiet(false);
  check('a whole-body save without handling keeps every field\'s setup', t.status === 200 && (await activeBody('agent', 'ag')).body.fields.find(x => x.name === 'mood').handling.save === 'none' && (await activeBody('agent', 'ag')).body.fields.find(x => x.name === 'income').handling.steps === 'code', t.text);
  whole.fields.find(x => x.name === 'mood').handling = null;
  whole.fields.find(x => x.name === 'income').handling = { steps: 'oops' };
  t = await call('POST', '/agents/acme', { body: whole });
  check('…a wrong one refuses the save', t.status === 400 && /field setup has problems/.test(t.text));
  whole.fields.find(x => x.name === 'income').handling = { steps: 'part' };
  t = await call('POST', '/agents/acme', { body: whole });
  check('…null removes it, a new one is set', t.status === 200 && !('handling' in (await activeBody('agent', 'ag')).body.fields.find(x => x.name === 'mood')) && (await activeBody('agent', 'ag')).body.fields.find(x => x.name === 'income').handling.steps === 'part', t.text);
  const crewBody = JSON.parse(JSON.stringify((await activeBody('crew', 'cr')).body));
  for (const x of crewBody.fields) delete x.handling;
  t = await call('POST', '/agents/acme/crews/cr', { body: crewBody });
  check('a crew save keeps them too', t.status === 200 && (await activeBody('crew', 'cr')).body.fields[0].handling.save === 'steps', t.text);
  const born = h => ({ name: 'Born', slug: 'born', body: { fields: [{ id: 'f1', name: 'full_name', type: 'string', source: 'explicit', howToExtract: '', handling: h }] }, crew: { fields: [{ id: 'f2', name: 'kind', type: 'enum', source: 'explicit', howToExtract: '' }] } });
  t = await call('POST', '/agents', born({ message: 'burn' }));
  check('a new agent with a wrong setup is not created', t.status === 400 && /Nothing created/.test(t.text) && !(await one("SELECT 1 AS x FROM builder_agents WHERE slug = 'born'")), t.text);
  const badCrew = born(undefined); badCrew.crew.fields[0].handling = { message: 'hide' };
  t = await call('POST', '/agents', badCrew);
  check('…nor with a wrong one in its crew', t.status === 400 && !(await one("SELECT 1 AS x FROM builder_agents WHERE slug = 'born'")), t.text);
  t = await call('POST', '/agents', born({ steps: 'part', save: 'value' }));
  const bornBody = (await one("SELECT v.body FROM builder_agents a JOIN builder_agent_versions v ON v.id = a.active_version_id WHERE a.slug = 'born'"))?.body;
  check('a new agent with a setup is created with it, without the defaults', t.status === 200 && JSON.stringify(bornBody.fields[0].handling) === '{"steps":"part"}', [t.text, bornBody]);
  quiet(true); t = await call('POST', '/agents', { name: 'Bare one' }); quiet(false);
  check('a new agent with only a name is created as always', t.status === 200, t.text);
  server.close();
  void bpPath;

  section('K. The management center');
  await setupWorld();
  const me = { all: false, allowed: true, signedIn: true };
  stub('builder/services/manageAccess.js', { agentsFor: async () => [], canOpen: async () => ({ exists: true, allowed: me.allowed }), grantsFor: async () => ({ all: me.all }) });
  stub('builder/services/manageSession.js', { verify: async () => (me.signedIn ? { email: 'noa@lybi.ai', name: 'Noa' } : null), fromRequest: () => 'x' });
  stub('services/admin.service.js', {});
  const appM = express();
  appM.use(express.json());
  appM.use('/api/manage', need('builder/routes/manageRoute'));
  const srvM = appM.listen(0);
  const callM = async (method, body, slug = 'acme') => { const x = await fetch(`http://127.0.0.1:${srvM.address().port}/api/manage/agents/${slug}/field-setup`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, ...(await x.json()) }; };
  const versions = async () => (await one('SELECT count(*)::int n FROM builder_agent_versions')).n;
  let g = await callM('GET');
  check('a person with access to this agent reads it, and may not edit', g.status === 200 && g.fields.length === 9 && g.canEdit === false && !!g.token);
  let pp = await callM('POST', { token: g.token, changes: [{ field: 'mood', crewId: null, handling: { save: 'none' } }] });
  check('…and the server refuses their write, whatever the screen shows', pp.status === 403 && pp.code === 'read_only' && (await versions()) === 1, pp);
  me.allowed = false;
  check('without access to the agent: neither', (await callM('GET')).status === 403 && (await callM('POST', { token: g.token, changes: [] })).status === 403);
  me.signedIn = false;
  check('signed out: neither', (await callM('GET')).status === 401 && (await callM('POST', {})).status === 401);
  Object.assign(me, { all: true, allowed: true, signedIn: true });
  g = await callM('GET');
  check('the Lybi team may edit', g.canEdit === true);
  pp = await callM('POST', { changes: [{ field: 'mood', crewId: null, handling: { save: 'none' } }] });
  check('a write without what was read is refused', pp.status === 400 && (await versions()) === 1);
  pp = await callM('POST', { token: g.token, changes: [{ field: 'mood', crewId: null, handling: { steps: 'value', save: 'none', message: 'keep' } }] });
  const saved = await one('SELECT description, number FROM builder_agent_versions ORDER BY number DESC LIMIT 1');
  check('a write: a new version that says where and who, the answer is ready for the screen', pp.status === 200 && pp.saved && pp.version === 5 && pp.canEdit && pp.token !== g.token && saved.description === 'Field setup, management center (Noa)' && JSON.stringify((await activeBody('agent', 'ag')).body.fields.find(x => x.name === 'mood').handling) === '{"save":"none"}', [pp, saved]);
  check('…not published', (await activeBody('agent', 'ag')).published_version_id === 'v1');
  pp = await callM('POST', { token: g.token, changes: [{ field: 'income', crewId: null, handling: null }] });
  check('the old screen: 409 changed, nothing overwritten', pp.status === 409 && pp.code === 'changed' && (await versions()) === 2);
  g = await callM('GET');
  pp = await callM('POST', { token: g.token, changes: [{ field: 'city', crewId: null, handling: { message: 'hide' } }] });
  check('a choice that can not apply: 400', pp.status === 400 && pp.code === 'bad_change' && (await versions()) === 2);
  pp = await callM('POST', { token: g.token, changes: [{ field: 'city', crewId: 'cr', handling: { message: 'hide' } }] });
  check('a crew\'s field: by the crew', pp.status === 200 && (await activeBody('crew', 'cr')).body.fields[2].handling.message === 'hide');
  check('no such agent: 404', (await callM('GET', null, 'nope')).status === 404);
  failOn = /FROM "builder_agents"|from "builder_agents"/;
  quiet(true); pp = await callM('GET'); quiet(false); failOn = null;
  check('a database failure: 500 without database words', pp.status === 500 && pp.error === 'Could not read the field setup', pp);
  srvM.close();

  section('K. The export');
  await world();
  await E.query(`INSERT INTO builder_projects (id, name, owner_user_id) VALUES ('pr','Acme','o')`);
  const tt = await say('Hi, I am Dana Levi', runnableOf({ full_name: { message: 'hide' } }), { answer: { full_name: 'Dana Levi' } });
  quiet(true);
  const ex = await need('builder/services/conversationExport').exportConversation({ conversationId: W.conv.id, include: 'full' });
  quiet(false);
  const exRun = ex.messages.find(m => m.id === tt.a).addonRuns.find(x => x.instanceId === 'extract');
  check('says what was done with the message, on the message and the run', ex.messages.find(m => m.id === tt.u).fieldHandling.how === 'hide' && exRun.fieldHandling[0].result === 'hidden' && exRun.blanked === true && !/Dana/.test(JSON.stringify({ ...ex, x: 0 })), exRun);
}

// ─── J. The routes ─────────────────────────────────────────────────

async function routeTests() {
  section('J. The routes');
  await world();
  const express = require('express');
  const bp = need('builder/services/builderProjects');
  const access = need('access');
  const fields = fieldsOf({ full_name: { save: 'none', steps: 'nothing', message: 'remove' } });
  bp.hydrateProject = async () => ({ agents: [{ fields: [], crews: [{ fields }] }] });
  let outsider = false;
  access.isOutsider = () => outsider;
  const runnerPath = require.resolve(path.join(SERVER, 'builder/routes/runtimeRoute'));
  delete require.cache[runnerPath];
  const app = express();
  app.use(express.json());
  app.use('/api/agents', require(runnerPath));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/agents/acme/conversations`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  let r = await call('PATCH', `/${W.conv.id}/memory`, { ownerUserId: 'manual_1', field: 'full_name', value: 'Dana Levi', domain: 'person' });
  check('set in the Builder: the answer shows what was really kept', r.status === 200 && !/Levi/.test(JSON.stringify(r.body)) && JSON.stringify(r.body.collected) === '["full_name"]', r);
  check('…and that is what the database has', !/Levi/.test(JSON.stringify(await blob())));
  r = await call('GET', `/${W.conv.id}/memory?ownerUserId=manual_1`);
  check('reading the memory says what was collected', JSON.stringify(r.body.collected) === '["full_name"]');
  r = await call('PATCH', `/${W.conv.id}/memory`, { ownerUserId: 'manual_1', field: 'income', value: 5, domain: null });
  check('a field without setup is set as always', valueOf(await blob(), 'income') === 5 && r.body.memory._general.income === 5);
  r = await call('PATCH', `/${W.conv.id}/memory`, { ownerUserId: 'manual_1', field: 'full_name', clear: true });
  check('cleared in the Builder: not collected any more', !('collected' in r.body) && !('handled' in (await blob())));
  r = await call('POST', '', { ownerUserId: 'manual_1', source: 'live', seedMemory: [{ field: 'full_name', value: 'Dana Levi', domain: 'person' }, { field: 'income', value: 7 }] });
  const seeded = (await one("SELECT data FROM context_data WHERE conversation_id = $1", [r.body.conversationId]))?.data;
  check('a starting value follows the setup', !!seeded && !/Levi/.test(JSON.stringify(seeded)) && seeded.handled.full_name.held === 'none' && valueOf(seeded, 'income') === 7, [r, seeded]);
  const m = await one(`INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1,'user','Hi, I am [full_name hidden]',$2) RETURNING id`, [W.conv.id, JSON.stringify({ fieldHandling: { how: 'hide', fields: ['full_name'], at: 'x', results: [] } })]);
  await E.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user','plain [x hidden]')`, [W.conv.id]);
  r = await call('GET', `/${W.conv.id}/messages`);
  check('the Builder sees the field and what happened', r.body.messages[0].content === 'Hi, I am [full_name hidden]' && r.body.messages[0].fieldHandling.how === 'hide' && Object.keys(r.body.messages[1]).sort().join() === 'content,createdAt,id,role', r.body);
  outsider = true;
  r = await call('GET', `/${W.conv.id}/messages`);
  check('a customer sees only that something was hidden', !/full_name/.test(JSON.stringify(r.body)) && r.body.messages[0].content === need('builder/runtime/messageHandling').CUSTOMER_HIDDEN.replace(/^/, 'Hi, I am ') && r.body.messages[1].content === 'plain [x hidden]', r.body);
  server.close();
  void m;
}

// ─── I. No field setup ─────────────────────────────────────────────

async function identityTests() {
  section('I. An agent without field setup');
  const H = need('builder/runtime/fieldHandling');
  const M = need('builder/runtime/builderMemory');
  const defs = fieldsOf({});
  const b = { memory: { person: { full_name: 'Dana' } } };
  const before = JSON.stringify(b);
  const writes = [{ field: 'full_name', value: '[collected]' }, { field: 'x', clear: true, domain: '*' }, { kind: 'thinking', domain: 'p', replace: true }];
  const out = H.accept(b, writes, { defs });
  check('writes: the very same list', out.writes === writes && out.rejected.length === 0 && out.changes.length === 0 && JSON.stringify(b) === before);
  check('saving: the very same object', H.persist(b) === b);
  const raw = M.rawReaders(b);
  const r = H.promptReaders(b, () => ({ agent: { body: { fields: defs } }, crew: { body: {} } }), raw);
  check('reading: the very same values', r.memoryValuesByDomain('person') === raw.memoryValuesByDomain('person') && r.fieldValueOf('full_name') === 'Dana' && r.fieldCurrentOf('full_name') === 'Dana' && r.fieldDcOf('full_name') === 'Dana' && r.withheld('full_name') === false && r.fieldValueOf('nope') === undefined);
  await world();
  const t = await say('Hi, I am Dana Levi', runnableOf({}), { answer: { full_name: 'Dana Levi' } });
  const stored = await blob();
  check('a real turn: no new key in the memory, the message or the runs', !('handled' in stored) && (await t.row()).metadata === null && (await runsOf(t)).every(x => !('fieldHandling' in x.run_data) && !('blanked' in x.run_data)));
  check('…and no event of ours in the stream', !t.events.some(e => e.t === 'message.handled'));
  statements.length = 0;
  await say('again', runnableOf({}), { answer: {} });
  check('…and no statement of ours', !statements.some(s => /fieldHandling/.test(s)), statements.filter(s => /fieldHandling/.test(s)));
}

// ─── L. Two connections ────────────────────────────────────────────

async function raceTests() {
  section('L. Two connections at once');
  if (!E.real) { console.log('SKIP  needs a real Postgres (TEST_PG_URL)'); return; }
  const MH = need('builder/runtime/messageHandling');
  const del = need('builder/services/customerDeletion');
  const S = need('builder/services/fieldSetup');
  const hide = runnableOf({ full_name: { message: 'hide', save: 'none', steps: 'nothing' } }, { panels: false });
  const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };
  const within = (p, ms = 20000) => Promise.race([p, new Promise((_r, j) => setTimeout(() => j(new Error('stuck (deadlock?)')), ms))]);
  {
    // Turn 2 starts while turn 1's background step still runs; both save the memory.
    await world();
    const g = gate();
    let first = true;
    answers.extract = c => (/Dana/.test(c.message) ? { full_name: 'Dana Levi' } : { income: 12000 });
    onCall = async c => { if (c.who === 'late' && first) { first = false; await g.p; } };
    const t1p = say('Hi, I am Dana Levi', hide);
    await new Promise(r => setTimeout(r, 1500));
    const t2 = await within(say('I earn 12000', hide));
    g.open();
    const t1 = await within(t1p);
    const b = await blob();
    check('overlapping turns: the value never reaches the memory row, whoever saves last', !/Levi/.test(JSON.stringify(b)), b);
    check('…turn 1 hides its own message, turn 2\'s is untouched', (await t1.row()).content === 'Hi, I am [full_name hidden]' && (await t2.row()).content === 'I earn 12000', [await t1.row(), await t2.row()]);
    check('…turn 2 was allowed to see it, as the page says', t2.calls.some(c => /Dana Levi/.test(c.history)));
  }
  {
    // Many turns of the same conversation at once, all hiding.
    await world();
    answers.extract = c => ({ full_name: (/I am (\w+ \w+)/.exec(c.message) || [])[1] || 'x' });
    const names = ['Dana Levi', 'Noa Bar', 'Gil Oz', 'Tal Ben', 'Roi Lev'];
    const ts = await within(Promise.all(names.map(n => say(`Hi, I am ${n}`, hide))), 60000);
    const rows = await Promise.all(ts.map(t => t.row()));
    check('five turns at once: no deadlock, each message hidden', rows.every(r => r.content === 'Hi, I am [full_name hidden]'), rows.map(r => r.content));
    const all = JSON.stringify((await E.query('SELECT * FROM context_data')).rows);
    check('…and none of the five values is in the memory', names.every(n => !all.includes(n)));
  }
  {
    // Hide waits for another writer of the same conversation, and the other way round.
    await world();
    const c = await E.connect();
    await c.query('BEGIN');
    await c.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [W.conv.id]);
    let done = false;
    const ctx = { conversationId: W.conv.id, agentSlug: 'acme', memory: { memory: {}, handled: { full_name: { steps: 'value', save: 'value' } } }, runnable: hide, emit: () => {} };
    const u = await one(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user','I am Dana Levi') RETURNING id`, [W.conv.id]);
    ctx.userMessageId = u.id;
    ctx.fieldChanges = [{ field: 'full_name', value: 'Dana Levi', message: 'hide', hideable: true, certain: true, instanceId: 'extract' }];
    const p = MH.settle(ctx).then(() => { done = true; });
    await new Promise(r => setTimeout(r, 600));
    check('hide waits for whoever holds the conversation', !done && (await one('SELECT content FROM messages WHERE id = $1', [u.id])).content === 'I am Dana Levi');
    await c.query('COMMIT'); c.release();
    await within(p);
    check('…and then does it', (await one('SELECT content FROM messages WHERE id = $1', [u.id])).content === 'I am [full_name hidden]');
  }
  for (const what of ['the conversation', 'the message', 'the person']) {
    // A delete that started first and commits while hide waits.
    await world();
    const t0 = await say('hello', hide, { answer: {} });
    const u = await one(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user','I am Gil Ozeri') RETURNING id`, [W.conv.id]);
    const g = gate();
    const real = dbStub.getClient;
    let held = false;
    dbStub.getClient = async () => {
      const c = await real();
      return { release: c.release, query: async (s, v) => { const r = await c.query(s, v); if (!held && /FOR UPDATE/.test(typeof s === 'string' ? s : s.text)) { held = true; await g.p; } return r; } };
    };
    const args = { agentSlug: 'acme', door: 'chat', actor: 'x' };
    const dp = what === 'the conversation' ? del.deleteConversation({ conversationId: W.conv.id, ...args })
      : what === 'the message' ? del.deleteMessages({ conversationId: W.conv.id, messageId: u.id, ...args })
        : del.deleteUser({ userId: W.user.id, ...args });
    await new Promise(r => setTimeout(r, 400));
    dbStub.getClient = real;
    const sp = MH.settle({ conversationId: W.conv.id, agentSlug: 'acme', userMessageId: u.id, assistantMessageId: t0.a, memory: { memory: {} }, runnable: hide, emit: () => {},
      fieldChanges: [{ field: 'full_name', value: 'Gil Ozeri', message: 'remove', hideable: true, certain: true, instanceId: 'extract' }] });
    await new Promise(r => setTimeout(r, 300));
    g.open();
    quiet(true); await within(Promise.all([dp, sp])); quiet(false);
    const left = (await E.query(`SELECT content FROM messages WHERE id = $1`, [u.id])).rows;
    const traces = [];
    for (const tb of ['messages', 'conversations', 'addon_runs', 'context_data', 'error_events']) if ((await one(`SELECT count(*)::int n FROM ${tb} x WHERE x::text LIKE '%Gil Ozeri%'`)).n) traces.push(tb);
    check(`delete of ${what} during hide: no deadlock, nothing comes back, no trace`, left.length === 0 && traces.length === 0, [left, traces]);
  }
  {
    // Two people save the field setup from the same screen state at the same moment.
    await setupWorld();
    const v = await S.read({ slug: 'acme' });
    const one1 = c => S.change({ slug: 'acme', token: v.token, changes: c }).then(() => 'saved', e => e.code);
    const rs = await within(Promise.all([one1([{ field: 'full_name', handling: { save: 'none' } }]), one1([{ field: 'mood', handling: { save: 'none' } }]), one1([{ field: 'shoe', handling: { save: 'none' } }])]));
    check('three saves from the same screen at once: exactly one wins, the others are told', rs.filter(x => x === 'saved').length === 1 && rs.filter(x => x === 'changed').length === 2, rs);
    const a = await activeBody('agent', 'ag');
    check('…and one new version was made', a.number === 5 && (await one('SELECT count(*)::int n FROM builder_agent_versions')).n === 2);
    const free = await within(Promise.all([S.change({ slug: 'acme', changes: [{ field: 'income', handling: { save: 'none' } }] }), S.change({ slug: 'acme', changes: [{ field: 'shoe', handling: { steps: 'code' } }] })]));
    const last = await S.read({ slug: 'acme' });
    check('two changes without a screen: both are kept, none overwrites the other', free.every(x => x.saved) && last.fields.find(f => f.field === 'income').handling.save === 'none' && last.fields.find(f => f.field === 'shoe').handling.steps === 'code');
  }
}

async function dump() {
  await world();
  const out = [];
  const script = [['Hi, I am Dana Levi', { full_name: 'Dana Levi' }], ['from Haifa, 12000', { city: 'haifa', income: 12000 }], ['not Haifa, Eilat', { city: 'eilat', agreed: true, mood: 'calm' }], ['ok', {}]];
  statements.length = 0;
  for (const [text, answer] of script) {
    const t = await say(text, runnableOf({}, { extra: [addon('summ', 'summarizer', { lane: 'offline', config: { name: 'S', prompt: '##WHO summ {{memory}}' } })] }), { answer });
    out.push({ calls: t.calls, events: t.events });
  }
  const tables = {};
  for (const tb of ['messages', 'conversations', 'context_data', 'addon_runs']) tables[tb] = (await E.query(`SELECT * FROM ${tb} ORDER BY 1`)).rows;
  tables.addon_runs.sort((a, c) => (a.message_id - c.message_id) || a.instance_id.localeCompare(c.instance_id) || JSON.stringify(a.run_data).localeCompare(JSON.stringify(c.run_data)));
  const text = JSON.stringify({ out, tables, statements: statements.map(s => s.replace(/\s+/g, ' ')).sort() }, (k, v) => (/(^|_)(id)$/.test(k) && typeof v === 'string' ? '<id>' : /(Ms|_ms|At|_at|ranAt|timing)$/.test(k) ? '<time>' : v), 1);
  process.stdout.write(text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>').replace(/run_[a-z0-9]+/g, '<id>'));
}

(async () => {
  if (!process.env.TEST_PG_URL && !loadPglite()) { check('a throwaway Postgres is available (PGLITE_PATH)', false); process.exit(1); }
  if (DUMP) { await dump(); await E.close(); process.exit(0); }
  if (process.argv.includes('--races')) {
    await fresh();
    await raceTests();
    await E.close();
    console.log(passes + ' passed, ' + fails + ' failed');
    process.exit(fails ? 1 : 0);
  }
  settingsTests();
  engineTests();
  await turnTests();
  await messageTests();
  await identityTests();
  await setupTests();
  await routeTests();
  await raceTests();
  await E.close();
  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})().catch(err => { quiet(false); console.error('BATTERY CRASHED:', err); process.exit(1); });
