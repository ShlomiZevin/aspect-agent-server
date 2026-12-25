#!/usr/bin/env node
/**
 * Battery for the Summarizer's Domain line (board #1080): Name is the card
 * label, Domain is the slot it writes (`brain.summary[DOMAIN]`,
 * `{{summary:DOMAIN}}`, `since_summarizer`). A summarizer made before #1080
 * (no `domain`) keeps writing to its name.
 * No .env, no network, no model, no real database: real turns
 * (BuilderRunner.runOnce) on a Postgres inside this process (PGlite), with a
 * scripted model that records every prompt and history it was given — the
 * harness of test-field-handling.js.
 *
 *   node scripts/test-summarizer-domain.js
 *   node scripts/test-summarizer-domain.js --dump <server folder> [<agent json>]
 *        prints what an agent's summarizer writes and what the next steps
 *        read, on the code of that folder (default agent: an old-shape one).
 *        Run it on master and on this branch and compare: must be equal.
 *
 *   A. the slot rule (server) and the descriptor
 *   B. an old summarizer (no domain): same slot, same token, same history
 *   C. a new summarizer with its own domain: writes there, read there
 */

process.env.TZ = 'UTC';
process.env.ERROR_ALERTS = 'off';
process.env.DB_HOST = '127.0.0.255';
delete process.env.DATABASE_URL;

const path = require('path');
const fs = require('fs');
const DUMP = process.argv[2] === '--dump' ? path.resolve(process.argv[3] || path.join(__dirname, '..')) : null;
const DUMP_AGENT = DUMP && process.argv[4] ? JSON.parse(fs.readFileSync(process.argv[4], 'utf8')) : null;
const SERVER = DUMP || path.join(__dirname, '..');
const need = rel => require(path.join(SERVER, rel));
const { getTableConfig } = require('drizzle-orm/pg-core');
const { drizzle } = require('drizzle-orm/node-postgres');

let passes = 0;
let fails = 0;
function check(name, ok, extra) {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
const section = t => { if (!DUMP) console.log(`\n── ${t} ──`); };

// ─── The throwaway database (same as test-field-handling.js) ───────

function loadPglite() {
  for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
    try { return require(p).PGlite; } catch { /* next */ }
  }
  return null;
}
let E = null;
function engine() {
  const lite = new (loadPglite())();
  const RAW = { 1114: v => v, 1184: v => v, 1082: v => v, 1186: v => v };
  let held = null;
  const queue = [];
  const free = () => { held = null; if (queue.length) queue.shift()(); };
  const take = who => (held === null ? (held = who, Promise.resolve()) : new Promise(r => queue.push(() => { held = who; r(); })));
  const send = async (t, v) => {
    const cfg = typeof t === 'string' ? { text: t } : t;
    const params = (v || cfg.values || []).map(x => (x instanceof Date ? x.toISOString() : x));
    const r = params.length || /^\s*(select|insert|update|delete|with)/i.test(cfg.text)
      ? await lite.query(cfg.text, params, { ...(cfg.rowMode === 'array' ? { rowMode: 'array' } : {}), ...(cfg.types ? { parsers: RAW } : {}) })
      : (await lite.exec(cfg.text)).pop() || { rows: [] };
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  const query = async (t, v) => { const me = {}; await take(me); try { return await send(t, v); } finally { free(); } };
  return { query, connect: async () => { const me = {}; await take(me); return { query: send, release: free }; }, close: () => lite.close() };
}
const dbStub = {
  get pool() { return E; },
  query: (t, v) => E.query(t, v),
  getClient: async () => E.connect(),
  getDrizzle: () => drizzle({ query: (t, v) => E.query(t, v), connect: () => E.connect() }),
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
  if (E) await E.close();
  E = engine();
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
let summaryNo = 0;
const texts = h => (h || []).map(m => `${m.role}: ${m.content}`).join('\n');
stub('services/db.pg.js', dbStub);
stub('services/usageLogger.js', { logUsage: () => {}, logWebSearches: () => {}, getProviderFromModel: () => 'openai' });
stub('services/kb.vectorStore.service.js', { query: async () => ({ results: [] }) });
stub('services/llm.js', {
  sendMessageStreamWithPrompt(message, _c, cfg) {
    calls.push({ who: 'talk', prompt: cfg.prompt || cfg.instructions || cfg.systemPrompt || JSON.stringify(cfg), message, history: texts(cfg.historyMessages || cfg.history) });
    return (async function* run() {
      yield 'OK';
      yield { type: 'usage', inputTokens: 1, outputTokens: 1, durationMs: 1 };
    }());
  },
  async sendOneShot(prompt, message, o) {
    const who = (/##WHO (\S+)/.exec(prompt) || [])[1] || String(o.context);
    calls.push({ who, prompt, message, history: texts(o.historyMessages) });
    // The summarizer answers a numbered synthesis, so each run is visible.
    const v = who === 'summ' ? { text: `SUMMARY #${++summaryNo}` } : { note: 'x' };
    return { text: JSON.stringify(v), stopReason: 'end_turn', usage: {} };
  },
});

// ─── An agent ──────────────────────────────────────────────────────

const MODEL = { providerId: 'openai', modelId: 'gpt-5.6-terra' };
const addon = (instanceId, pluginId, over = {}) => ({
  instanceId, pluginId, lane: 'main', enabled: true, promptTemplate: '{{prompt}}',
  context: { history: { mode: 'all' }, ...(over.lane === 'offline' ? { trigger: { kind: 'every_n_messages', n: 1 } } : {}), ...(over.context || {}) },
  outputType: 'json-to-memory', ...over,
  config: { model: MODEL, ...(over.config || {}) },
});

/**
 * The crew every test uses: a Thinker reading "since this summarizer"
 * (`since`), one reading everything (`every`), the Talker printing the
 * summary token and the whole summary block, and the Summarizer offline.
 *   summ    — the summarizer's config (name / domain as the case needs)
 *   slot    — what the next steps point at ({{summary:slot}}, since_summarizer)
 */
function runnableOf(summ, slot) {
  return {
    agent: { id: 'ag', body: { name: 'Acme', cortex: [], fields: [] } },
    crew: { id: 'cr', body: { name: 'Main', fields: [], addons: [
      addon('since', 'thinker', { context: { history: { mode: 'since_summarizer', summarizerName: slot } },
        config: { name: '', domain: 'since', prompt: `##WHO since\nSUM={{summary:${slot}}}` } }),
      addon('every', 'thinker', { config: { name: '', domain: 'every', prompt: '##WHO every' } }),
      addon('talk', 'talker', { outputType: 'text-to-user',
        config: { prompt: `##WHO talk\nSUM={{summary:${slot}}}\nALL=<<{{summary}}>>` } }),
      addon('summ', 'summarizer', { lane: 'offline', config: { prompt: '##WHO summ\nsummarise', ...summ } }),
    ] } },
  };
}

let W = null;
async function world() {
  await fresh();
  const agent = await one(`INSERT INTO agents (name, url_slug, domain, is_active) VALUES ('Builder · acme','acme','builder-v2',false) RETURNING id`);
  const user = await one(`INSERT INTO users (external_id, name, tenant, role) VALUES ('manual_1','x','acme','user') RETURNING id, external_id`);
  const conv = await one(`INSERT INTO conversations (user_id, agent_id, kind, channel, status, metadata) VALUES ($1,$2,'user','web','active',$3) RETURNING *`,
    [user.id, agent.id, JSON.stringify({ kind: 'live', agentSlug: 'acme', name: 'x' })]);
  W = { agent, user, conv };
  calls = []; summaryNo = 0;
  return W;
}
const quietLog = { log: console.log, warn: console.warn, error: console.error };
const quiet = on => { for (const k of Object.keys(quietLog)) console[k] = on ? () => {} : quietLog[k]; };

/** One real turn, as the route runs it. */
async function say(text, runnable) {
  const { conv, user } = W;
  const u = await one(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'user',$2) RETURNING id`, [conv.id, text]);
  const a = await one(`INSERT INTO messages (conversation_id, role, content) VALUES ($1,'assistant','') RETURNING id`, [conv.id]);
  const from = calls.length;
  const { runOnce } = need('builder/runtime/BuilderRunner');
  const convRow = await one('SELECT * FROM conversations WHERE id = $1', [conv.id]);
  quiet(true);
  try {
    await runOnce({
      agentSlug: 'acme', ownerUserId: user.external_id, userId: user.id, conversationId: conv.id,
      userMessageId: u.id, assistantMessageId: a.id, userMessage: text, version: 'active',
      emit: () => {}, convRow, runnable,
    });
  } finally { quiet(false); }
  await new Promise(r => setTimeout(r, 15));
  const mine = calls.slice(from);
  return { call: who => mine.find(c => c.who === who) || {} };
}
const blob = async () => (await one(`SELECT data FROM context_data WHERE namespace = 'builder_memory' AND conversation_id = $1`, [W.conv.id]))?.data;
const line = (prompt, key) => ((prompt || '').split('\n').find(l => l.startsWith(`${key}=`)) || '').slice(key.length + 1);
const allBlock = prompt => (/ALL=<<([\s\S]*?)>>/.exec(prompt || '') || [])[1];

/** Three turns; what each step read on turn 3 and what the brain holds. */
async function threeTurns(summ, slot) {
  await world();
  const runnable = runnableOf(summ, slot);
  await say('first message', runnable);
  await say('second message', runnable);
  const t3 = await say('third message', runnable);
  const b = await blob();
  const summary = (b && b.summary) || {};
  return {
    slots: Object.keys(summary).sort(),
    slotText: summary[slot] ? summary[slot].text : undefined,
    talkSum: line(t3.call('talk').prompt, 'SUM'),
    talkAll: allBlock(t3.call('talk').prompt),
    sinceSum: line(t3.call('since').prompt, 'SUM'),
    sinceHistory: t3.call('since').history,
    everyHistory: t3.call('every').history,
  };
}

// ─── A. the slot rule and the descriptor ───────────────────────────

function ruleTests() {
  section('A. the slot rule and the descriptor');
  const { summarySlotOf } = need('builder/plugins/summarizer/addon.summarizer');
  check('domain wins over the name', summarySlotOf({ name: 'Recap', domain: 'handoff' }) === 'handoff');
  check('no domain (made before #1080) → the name, as before', summarySlotOf({ name: 'recap' }) === 'recap');
  check('an empty / blank domain → the name', summarySlotOf({ name: 'recap', domain: '  ' }) === 'recap');
  check('both empty → main, as before', summarySlotOf({ name: '' }) === 'main' && summarySlotOf({}) === 'main' && summarySlotOf(undefined) === 'main');
  check('trimmed', summarySlotOf({ domain: ' handoff ' }) === 'handoff');
  const d = JSON.parse(fs.readFileSync(path.join(SERVER, 'builder/addons/summarizer.addon.json'), 'utf8'));
  check('a new summarizer starts with an empty label and domain "main"', d.defaultConfig.name === '' && d.defaultConfig.domain === 'main');
  check('the descriptor teaches {{summary:DOMAIN}}, since_summarizer on the domain and the fallback',
    d.description.includes('{{summary:DOMAIN}}') && d.purpose.includes('summarizerName: DOMAIN') && d.purpose.includes('made before #1080'));
  const ph = JSON.parse(fs.readFileSync(path.join(SERVER, 'builder/promptPlaceholders.json'), 'utf8'));
  check('promptPlaceholders lists {{summary:DOMAIN}}', JSON.stringify(ph).includes('{{summary:DOMAIN}}') && !JSON.stringify(ph).includes('{{summary:NAME}}'));
}

// ─── B. an old summarizer (no domain) ──────────────────────────────

async function oldTests() {
  section('B. an old summarizer (no domain): same slot, same token, same history');
  const r = await threeTurns({ name: 'recap' }, 'recap');
  check('it writes to its name, the only slot', JSON.stringify(r.slots) === '["recap"]', r.slots);
  check('the slot holds the newest synthesis', r.slotText === 'SUMMARY #3', r.slotText);
  check('{{summary:recap}} reads it (Talker, turn 3 = the turn-2 run)', r.talkSum === 'SUMMARY #2', r.talkSum);
  check('{{summary:recap}} reads it (Thinker)', r.sinceSum === 'SUMMARY #2', r.sinceSum);
  check('{{summary}} heads it "### recap"', /### recap\s+SUMMARY #2/.test(r.talkAll || ''), r.talkAll);
  check('since_summarizer "recap" sees only what came after the checkpoint (turn 3: nothing — the turn-2 run covered turns 1–2)',
    r.sinceHistory === '' && r.everyHistory.includes('first message') && r.everyHistory.includes('second message'),
    { since: r.sinceHistory, every: r.everyHistory });

  const e = await threeTurns({ name: '' }, 'main');
  check('an old summarizer with no name still writes to "main"', JSON.stringify(e.slots) === '["main"]' && e.talkSum === 'SUMMARY #2', e);
}

// ─── C. a new summarizer with its own domain ───────────────────────

async function newTests() {
  section('C. a new summarizer with its own domain: writes there, read there');
  const r = await threeTurns({ name: 'Conversation recap', domain: 'handoff' }, 'handoff');
  check('it writes to its domain only — never to its label', JSON.stringify(r.slots) === '["handoff"]', r.slots);
  check('the slot holds the newest synthesis', r.slotText === 'SUMMARY #3', r.slotText);
  check('a downstream {{summary:handoff}} reads it (Talker)', r.talkSum === 'SUMMARY #2', r.talkSum);
  check('a downstream {{summary:handoff}} reads it (Thinker)', r.sinceSum === 'SUMMARY #2', r.sinceSum);
  check('{{summary}} heads it "### handoff"', /### handoff\s+SUMMARY #2/.test(r.talkAll || '') && !(r.talkAll || '').includes('Conversation recap'), r.talkAll);
  check('since_summarizer "handoff" sees only what came after the checkpoint (turn 3: nothing — the turn-2 run covered turns 1–2)',
    r.sinceHistory === '' && r.everyHistory.includes('first message') && r.everyHistory.includes('second message'),
    { since: r.sinceHistory, every: r.everyHistory });

  // Pointing at the LABEL finds nothing: the slot is the domain.
  const l = await threeTurns({ name: 'recap', domain: 'handoff' }, 'recap');
  check('{{summary:<label>}} is empty and since_summarizer on the label falls back to everything',
    l.talkSum === '' && l.sinceHistory === l.everyHistory && JSON.stringify(l.slots) === '["handoff"]', l);
}

// ─── --dump: one agent on the code of a folder ─────────────────────

async function dump() {
  const summ = DUMP_AGENT ? DUMP_AGENT.summ : { name: 'recap' };
  const slot = DUMP_AGENT ? DUMP_AGENT.slot : 'recap';
  process.stdout.write(JSON.stringify(await threeTurns(summ, slot), null, 1));
}

(async () => {
  if (!loadPglite()) { check('a throwaway Postgres is available (PGLITE_PATH)', false); process.exit(1); }
  if (DUMP) { await dump(); await E.close(); process.exit(0); }
  ruleTests();
  await oldTests();
  await newTests();
  await E.close();
  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})().catch(err => { quiet(false); console.error('BATTERY CRASHED:', err); process.exit(1); });
