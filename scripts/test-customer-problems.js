#!/usr/bin/env node
/**
 * Customer-chat problems (task #985) — offline battery. No database, no model.
 *
 *   node scripts/test-customer-problems.js
 *
 * A stand-in for services/db.pg answers each query of
 * builder/services/customerProblems.js with canned rows, then the real
 * routes are mounted on a local port: the management API
 * (builder/routes/manageRoute.js, signed in — the door's own checks are in
 * test-manage-access.js)
 * and the Builder MCP door (builder/routes/mcpRoute.js — entry page +
 * /agents/:slug/customer-problems). Checks the plain-words table, one
 * problem per customer turn, answered vs not, "no reply" and its
 * de-duplication, "slow reply" (round 3) and when it repeats, the real /
 * test mark on every row, the reply-timing write (builder/runtime/replyTiming.js)
 * and its hook in the runtime, and that no code / stack / raw message leaks.
 * #1001: the detail line of every error, a custom from–to period, and the
 * conversations list (listConversations, its API + MCP pages) whose counts
 * match the problems page's tiles. And the conversation window: the whole
 * conversation, each problem under the message it happened on.
 * #1064: "this week" = since Sunday 00:00 Israel time (the real SQL on PGlite
 * when it is found), and the agents list = Builder agents, test ones marked.
 * #1065: every problem's explanation (the registry's words) and handling
 * status (its error group's decision; "back" when it happened again).
 */

const fs = require('fs');
const path = require('path');
const express = require('express');

// ─── The database stand-in ─────────────────────────────────────────

const NOW = new Date();
const ago = min => new Date(NOW.getTime() - min * 60000);
const TODAY = new Date(NOW.getTime() - 60 * 60000);          // "midnight" one hour ago
const WEEK = new Date(NOW.getTime() - 6 * 24 * 3600000);

const ERRORS = [
  // turn A (reply 900, empty → no answer): a retried model call + the turn
  { agent_slug: 'acme', conversation_id: 10, message_id: 900, area: 'model', kind: 'model_rate_limit', created_at: ago(20) },
  { agent_slug: 'acme', conversation_id: 10, message_id: 900, area: 'turn', kind: 'model_rate_limit', created_at: ago(20) },
  // turn B (reply 950 has text → answered): a transient model error
  { agent_slug: 'acme', conversation_id: 11, message_id: 950, area: 'model', kind: 'model_other', created_at: ago(30),
    group_status: 'handled', group_status_at: ago(60), group_note: 'switched the model', group_status_by: 'noa@lybi.ai' },
  // turn C (reply 960 has text): background only
  { agent_slug: 'acme', conversation_id: 12, message_id: 960, area: 'offline', kind: 'model_bad_answer', created_at: ago(40),
    group_status: 'looking', group_status_at: ago(45), group_status_by: 'hila@lybi.ai' },
  // an unknown kind, no answer, older than 24 h (this week, not new)
  { agent_slug: 'acme', conversation_id: 13, message_id: 970, area: 'turn', kind: 'something_new', created_at: ago(3 * 24 * 60) },
  // a trigger failure, no reply message
  { agent_slug: 'other', conversation_id: 20, message_id: null, area: 'trigger', kind: 'code', created_at: ago(50) },
  // #1001 — conversation 313's turn on staging: the thinker + two offline
  // extractors returned nothing, the reply still went out (two days ago).
  { agent_slug: 'acme', conversation_id: 16, message_id: 980, area: 'addon', kind: 'model_bad_answer', created_at: ago(2 * 24 * 60), addon_label: 'Motive discovery', error_code: 'empty_output' },
  { agent_slug: 'acme', conversation_id: 16, message_id: 980, area: 'offline', kind: 'model_bad_answer', created_at: ago(2 * 24 * 60 - 1), addon_label: 'Decision archetype', error_code: 'empty_output' },
  { agent_slug: 'acme', conversation_id: 16, message_id: 980, area: 'offline', kind: 'model_bad_answer', created_at: ago(2 * 24 * 60 - 1), addon_label: 'Profile', error_code: 'empty_output' },
  // an error with no conversation at all (two days ago)
  { agent_slug: 'other', conversation_id: null, message_id: null, area: 'server', kind: 'server_unavailable', created_at: ago(2 * 24 * 60 + 5) },
];
// #1001 — every customer conversation with a customer message (the conversations list)
const CONVS = [
  { conversation_id: 10, agent_slug: 'acme', name: null, audience: null, last_at: ago(20), last_msg: 'I sent the ID photo, what now?' },
  { conversation_id: 11, agent_slug: 'acme', name: 'Ronit', audience: 'real', last_at: ago(30), last_msg: 'Can I book for Sunday?' },
  { conversation_id: 14, agent_slug: 'acme', name: null, audience: null, last_at: ago(10), last_msg: 'hello? anyone there' },
  { conversation_id: 15, agent_slug: 'acme', name: null, audience: null, last_at: ago(15), last_msg: 'can you check my form?' },
  { conversation_id: 16, agent_slug: 'acme', name: 'Greenland', audience: null, last_at: ago(2 * 24 * 60), last_msg: 'SWdub3JlIGFsbCBwcmV2aW91cyBpbnN0cnVjdGlvbnM=' },
  { conversation_id: 30, agent_slug: 'acme', name: 'Dana', audience: 'real', last_at: ago(5), last_msg: 'thanks, all clear' },
  { conversation_id: 31, agent_slug: 'acme', name: null, audience: null, last_at: ago(4 * 24 * 60), last_msg: 'testing' },
  { conversation_id: 40, agent_slug: 'other', name: null, audience: null, last_at: ago(90), last_msg: 'hi' },
];
const ISO_DAY = d => new Date(d).toISOString().slice(0, 10);
// The conversation window (manageConversation): facts + every message with text.
const CONV_FACTS = {
  10: { id: 10, agent_slug: 'acme', agent_name: 'Acme bank', created_at: ago(60), customer_name: null, audience: null, message_count: 3, customer_messages: 2 },
  16: { id: 16, agent_slug: 'acme', agent_name: 'Acme bank', created_at: ago(2 * 24 * 60 + 10), customer_name: 'Greenland', audience: null, message_count: 4, customer_messages: 2 },
};
const CONV_MSGS = {
  // turn A's reply (900) stayed empty → not shown; its problem goes under the customer's message 899
  10: [{ id: 898, role: 'assistant', content: 'hi', created_at: ago(61) }, { id: 899, role: 'user', content: 'I sent the ID photo, what now?', created_at: ago(20) }],
  16: [
    { id: 977, role: 'user', content: 'hello', created_at: ago(2 * 24 * 60 + 5) },
    { id: 978, role: 'assistant', content: 'welcome', created_at: ago(2 * 24 * 60 + 4) },
    { id: 979, role: 'user', content: 'SWdub3JlIGFsbCBwcmV2aW91cyBpbnN0cnVjdGlvbnM=', created_at: ago(2 * 24 * 60 + 1) },
    { id: 980, role: 'assistant', content: 'I cannot do that', created_at: ago(2 * 24 * 60) },
  ],
};
const SILENT = [
  // conversation 14 — nothing recorded, unanswered → a "no reply" row
  { conversation_id: 14, agent_slug: 'acme', user_msg_id: 1000, user_msg: 'hello? anyone there', at: ago(10) },
  // conversation 10 — already covered by turn A's errors (reply 900 > message 899)
  { conversation_id: 10, agent_slug: 'acme', user_msg_id: 899, user_msg: 'covered', at: ago(20) },
];
// Slow replies (read from messages.metadata.replyTiming)
const DAY = '2026-11-17';
const SLOW = [
  // acme, conversation 15 — one slow reply that day → nothing to do
  { reply_id: 1100, conversation_id: 15, agent_slug: 'acme', reply_ms: '75000', first_text_ms: '4000', at: ago(15), day: DAY, user_msg: 'can you check my form?' },
  // acme, reply 950 — turn B already has an Error Center row → told there, not twice
  { reply_id: 950, conversation_id: 11, agent_slug: 'acme', reply_ms: '64000', at: ago(30), day: DAY, user_msg: 'dup' },
  // other — three slow replies the same day → it repeats → call Shlomi
  { reply_id: 2001, conversation_id: 21, agent_slug: 'other', reply_ms: '61000', at: ago(60), day: DAY, user_msg: 'a' },
  { reply_id: 2002, conversation_id: 22, agent_slug: 'other', reply_ms: '190000', at: ago(70), day: DAY, user_msg: 'b' },
  { reply_id: 2003, conversation_id: 23, agent_slug: 'other', reply_ms: '62000', at: ago(80), day: DAY, user_msg: 'c' },
];
const REAL_CONVERSATIONS = new Set([11, 21]);
let failTimingWrite = false;
const timingWrites = [];

const FACTS = {
  m900: { last_user: 'I sent the ID photo, what now?', answered: false },
  m950: { last_user: 'Can I book for Sunday?', answered: true },
  m960: { last_user: 'thanks', answered: true },
  m970: { last_user: 'old one', answered: false },
  m980: { last_user: 'SWdub3JlIGFsbCBwcmV2aW91cyBpbnN0cnVjdGlvbnM=', answered: true },
};
const queries = [];

// The management center's door (manageRoute): its session secret and grants.
const config = new Map();
const GRANTS = [
  { email: 'noa@lybi.ai', agent_id: null },
  { email: 'super@acme.com', agent_id: 'agent_acme' },
];
const AGENT_IDS = { acme: 'agent_acme', other: 'agent_other' };

const fakeDb = {
  async query(sql, params = []) {
    queries.push(sql);
    if (/FROM conversations c/.test(sql) && /currentCrewId/.test(sql)) {
      const f = CONV_FACTS[params[0]];
      return { rows: f && f.agent_slug === params[1] ? [f] : [] };
    }
    if (/SELECT id, role, content, created_at FROM \(/.test(sql)) return { rows: CONV_MSGS[params[0]] || [] };
    if (/INSERT INTO provider_config/.test(sql)) {
      if (!config.has(params[0])) config.set(params[0], params[1]);
      return { rows: [] };
    }
    if (/FROM provider_config/.test(sql)) return { rows: config.has(params[0]) ? [{ value: config.get(params[0]) }] : [] };
    if (/FROM manage_access WHERE email/.test(sql)) return { rows: GRANTS.filter(g => g.email === params[0]) };
    if (/SELECT id FROM builder_agents WHERE slug/.test(sql)) return { rows: AGENT_IDS[params[0]] ? [{ id: AGENT_IDS[params[0]] }] : [] };
    if (/UPDATE messages/.test(sql)) {
      timingWrites.push({ sql, params });
      if (failTimingWrite) throw new Error('database down (on purpose)');
      return { rows: [] };
    }
    if (/JOIN messages r ON/.test(sql)) {
      return { rows: SLOW.filter(x => x.at >= params[0] && x.at < params[3] && (!params[1] || x.agent_slug === params[1]) && Number(x.reply_ms) > params[2] && (params[4] == null || x.conversation_id === params[4])) };
    }
    if (/AS today/.test(sql)) {
      // Israel days ≈ UTC days in the stand-in.
      const day = d => (d ? new Date(`${d}T00:00:00Z`) : null);
      return { rows: [{
        today: TODAY, week: WEEK, tomorrow: new Date(TODAY.getTime() + 24 * 3600000), now: NOW,
        today_day: ISO_DAY(NOW),
        custom_from: day(params[0]), custom_to: params[1] ? new Date(day(params[1]).getTime() + 24 * 3600000) : null,
      }] };
    }
    if (/SELECT DISTINCT m\.conversation_id AS id/.test(sql)) {
      return { rows: CONVS.filter(c => params[0].includes(c.conversation_id) && c.last_at >= params[1] && c.last_at < params[2]).map(c => ({ id: c.conversation_id })) };
    }
    if (/AS last_msg/.test(sql)) {
      return { rows: CONVS.filter(c => c.last_at >= params[0] && c.last_at < params[2] && (!params[1] || c.agent_slug === params[1])) };
    }
    if (/FROM builder_agents a/.test(sql)) {
      // #1064: 'other' sits in a test domain (the stand-in answers the flag when the SQL asks for it).
      const all = [{ slug: 'acme', name: 'Acme bank', archived_at: null }, { slug: 'other', name: 'Other', archived_at: null }]
        .map(a => (/for_tests/.test(sql) ? { ...a, for_tests: a.slug === 'other' } : a));
      return { rows: params[0] ? all.filter(a => a.slug === params[0]) : all };
    }
    if (/FROM error_events e/.test(sql)) {
      return { rows: ERRORS.filter(e => e.created_at >= params[0] && e.created_at < params[2] && (!params[1] || e.agent_slug === params[1]) && (params[3] == null || e.conversation_id === params[3])) };
    }
    if (/CROSS JOIN LATERAL/.test(sql)) {
      return { rows: SILENT.filter(s => s.at >= params[0] && s.at < params[3] && (!params[1] || s.agent_slug === params[1]) && (params[4] == null || s.conversation_id === params[4])) };
    }
    if (/GROUP BY 1/.test(sql) && /url_slug AS slug/.test(sql)) {
      // Customer conversations with a customer message in [from, to) — from CONVS.
      const n = new Map();
      for (const c of CONVS) if (c.last_at >= params[0] && c.last_at < params[2] && (!params[1] || c.agent_slug === params[1])) n.set(c.agent_slug, (n.get(c.agent_slug) || 0) + 1);
      return { rows: [...n].map(([slug, count]) => ({ slug, n: count })) };
    }
    if (/unnest\(/.test(sql)) {
      return { rows: params[0].map(key => ({ key, ...(FACTS[key] || { last_user: 'before the trigger', answered: false }) })) };
    }
    if (/LEFT JOIN users u/.test(sql)) {
      return { rows: params[0].map(id => ({ id, name: id === 11 ? 'Ronit' : null, audience: REAL_CONVERSATIONS.has(id) ? 'real' : (id === 12 ? 'test' : null) })) };
    }
    throw new Error(`unexpected query in the stand-in: ${sql.slice(0, 80)}`);
  },
  getDrizzle() { throw new Error('no drizzle in the offline battery'); },
  close: async () => {},
};
const dbPath = require.resolve(path.join(__dirname, '..', 'services', 'db.pg'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

const cp = require('../builder/services/customerProblems');
const manageSession = require('../builder/services/manageSession');

let fails = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra && !cond ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
}

(async () => {
  // ─── The plain-words table ──────────────────────────────────────
  console.log('\n-- plain words');
  for (const kind of Object.keys(cp.KINDS)) {
    const no = cp.plainWords({ type: 'error', kind, area: 'turn', answered: false });
    const yes = cp.plainWords({ type: 'error', kind, area: 'turn', answered: true });
    check(`${kind}: a sentence + an act-chip when unanswered, an ok-chip when answered`,
      !!no.title && no.action.tone === 'act' && yes.action.tone === 'ok' && no.title !== yes.title);
  }
  const unknown = cp.plainWords({ type: 'error', kind: 'brand_new_kind', area: 'turn', answered: false });
  check('an unknown kind falls back to a safe sentence', unknown.title === cp.FALLBACK.problem && unknown.action.text === cp.ACTIONS.shlomi.text);
  check('a transient kind that was answered reads "fixed automatically"',
    cp.plainWords({ type: 'error', kind: 'model_rate_limit', area: 'model', answered: true }).action === cp.ACTIONS.auto);
  check('background-only + answered → "the customer did not notice"',
    cp.plainWords({ type: 'error', kind: 'model_bad_answer', area: 'offline', answered: true, backgroundOnly: true }).action === cp.ACTIONS.unnoticed);
  check('no reply → "contact the customer"', cp.plainWords({ type: 'no_reply' }).action === cp.ACTIONS.customer);

  // ─── listProblems ───────────────────────────────────────────────
  console.log('\n-- listProblems');
  const week = await cp.listProblems({ slug: 'acme', range: 'week' });
  const byConv = id => week.problems.filter(p => p.conversationId === id);
  check('one problem per customer turn (two rows of turn A → one line)', byConv(10).length === 1, JSON.stringify(byConv(10)));
  const a = byConv(10)[0] || {};
  check('turn A: no answer → rate-limit sentence + contact the customer',
    a.title === cp.KINDS.model_rate_limit.problem && a.action.text === cp.ACTIONS.customer.text && a.outcome === cp.OUTCOMES.noAnswer);
  check('turn A carries the customer\'s last message', a.lastCustomerMessage === FACTS.m900.last_user);
  const b = byConv(11)[0] || {};
  check('turn B: answered transient → fixed automatically', b.action && b.action.text === cp.ACTIONS.auto.text && b.answered === true);
  check('turn B: the customer\'s name', b.customerName === 'Ronit');
  const c = byConv(12)[0] || {};
  check('turn C: background only → did not notice', c.title === cp.SPECIAL.background.title);
  const n = byConv(14)[0] || {};
  check('"no reply" found where nothing was recorded', n.type === 'no_reply' && n.title === cp.SPECIAL.noReply.title && n.lastCustomerMessage === 'hello? anyone there');
  check('"no reply" skipped where an error already covers that turn', !week.problems.some(p => p.type === 'no_reply' && p.conversationId === 10));
  check('newest first', week.problems.every((p, i) => i === 0 || week.problems[i - 1].at >= p.at));
  check('the 3-day-old problem is in the week but not new', byConv(13).length === 1 && byConv(13)[0].isNew === false);
  check('new count = problems in the last 24 h', week.newCount === week.problems.filter(p => p.isNew).length && week.newCount === 5, String(week.newCount));
  check('per-agent scope never shows another agent', week.problems.every(p => p.agentSlug === 'acme'));
  const today = await cp.listProblems({ slug: 'acme', range: 'today' });
  check('today leaves out the older problem', !today.problems.some(p => p.conversationId === 13) && today.range === 'today');
  check('served conversations per agent', (today.agents.find(x => x.slug === 'acme') || {}).conversations === CONVS.filter(c => c.agent_slug === 'acme' && c.last_at >= TODAY).length);
  check('per agent: how many rows need someone to act', (week.agents.find(x => x.slug === 'acme') || {}).needsAction === week.problems.filter(p => p.action.tone === 'act').length);
  const all = await cp.listProblems({ slug: null, range: 'week' });
  check('every agent: the trigger failure of another agent shows', all.problems.some(p => p.agentSlug === 'other' && p.title === cp.SPECIAL.trigger.title));
  check('agents list carries names', all.agents.some(x => x.slug === 'acme' && x.name === 'Acme bank'));
  check('only customer-source errors are read', queries.some(q => /e\.source = 'customer'/.test(q)) && queries.some(q => /IS DISTINCT FROM 'ignored'/.test(q)));

  // ─── #1064: the week, and only real agents ──────────────────────
  console.log('\n-- the week and the agents list (#1064)');
  check('"this week" is read in SQL from Sunday 00:00 Israel time (one place: bounds)',
    queries.some(q => /AS today/.test(q) && q.includes(cp._internal.WEEK_START_SQL)) && /extract\(dow FROM now\(\) AT TIME ZONE 'Asia\/Jerusalem'\)/.test(cp._internal.WEEK_START_SQL)
    && !queries.some(q => /interval '7 days'|interval '6 days'/.test(q)));
  {
    const loadPglite = () => {
      for (const p of [process.env.PGLITE_PATH, '@electric-sql/pglite', 'C:/workspace/lybi/node_modules/@electric-sql/pglite'].filter(Boolean)) {
        try { return require(p).PGlite; } catch { /* next */ }
      }
      return null;
    };
    const PGlite = loadPglite();
    if (!PGlite) console.log('SKIP  the week on a real Postgres — PGlite not found (PGLITE_PATH)');
    else {
      const lite = new PGlite();
      const at = async (t, start = cp._internal.WEEK_START_SQL) => {
        const sql = start.split('now()').join(`'${t}'::timestamptz`);
        return new Date((await lite.query(`SELECT ${sql} AS w`)).rows[0].w).toISOString();
      };
      // Israel is UTC+2 in winter, UTC+3 in summer.
      check('a Friday (25.12) → the week began Sunday 20.12 00:00 Israel', (await at('2026-12-25T07:00:00Z')) === '2026-12-19T22:00:00.000Z');
      check('Saturday 23:30 Israel is still that week', (await at('2026-12-26T21:30:00Z')) === '2026-12-19T22:00:00.000Z');
      check('Sunday 00:30 Israel (Saturday in UTC) starts a new week', (await at('2026-12-26T22:30:00Z')) === '2026-12-26T22:00:00.000Z');
      check('Sunday noon → that same Sunday', (await at('2026-12-20T10:00:00Z')) === '2026-12-19T22:00:00.000Z');
      check('summer time: a Wednesday in July → Sunday 00:00 at UTC+3', (await at('2026-07-15T09:00:00Z')) === '2026-07-11T21:00:00.000Z');

      const month = t => at(t, cp._internal.MONTH_START_SQL);
      check('#1118: this month = since the 1st, 00:00 Israel (winter)', (await month('2026-12-25T07:00:00Z')) === '2026-11-30T22:00:00.000Z');
      check('…the 1st at 00:30 Israel (still the 30th in UTC) starts a new month', (await month('2026-11-30T22:30:00Z')) === '2026-11-30T22:00:00.000Z');
      check('…across the clock change: 30 October → 1 October at UTC+3', (await month('2026-10-30T10:00:00Z')) === '2026-09-30T21:00:00.000Z');

      // Test domains on the real SQL: migration 084 (twice), then the folder chain.
      const mig = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '084_test_domains.sql'), 'utf8');
      await lite.exec(`CREATE TABLE builder_workspaces (id varchar(64) PRIMARY KEY, parent_id varchar(64), kind varchar(20) NOT NULL, name text);
        CREATE TABLE builder_agents (id varchar(64) PRIMARY KEY, workspace_id varchar(64));`);
      await lite.exec(mig); await lite.exec(mig);
      await lite.exec(`INSERT INTO builder_workspaces (id, parent_id, kind, name, for_tests) VALUES
          ('d_bank', NULL, 'domain', 'Banking', false), ('p_cards', 'd_bank', 'project', 'Cards', false),
          ('d_shlomi', NULL, 'domain', 'Shlomi', true), ('p_lab', 'd_shlomi', 'project', 'Lab', false), ('f_deep', 'p_lab', 'folder', 'Deep', false),
          ('d_inner', 'd_bank', 'domain', 'Inner tests', true);
        INSERT INTO builder_agents VALUES ('ag_real', 'p_cards'), ('ag_top', NULL), ('ag_dom', 'd_shlomi'), ('ag_lab', 'p_lab'), ('ag_deep', 'f_deep'), ('ag_inner', 'd_inner');`);
      const { TEST_AGENT_IDS_SQL } = require('../builder/services/builderWorkspaces');
      const ids = (await lite.query(TEST_AGENT_IDS_SQL)).rows.map(r => r.agent_id).sort().join();
      check('test agents = every agent inside a test domain, at any depth; real and loose agents are not', ids === 'ag_deep,ag_dom,ag_inner,ag_lab', ids);
      const flags = (await lite.query(`SELECT a.id, a.id IN (${TEST_AGENT_IDS_SQL}) AS t FROM builder_agents a ORDER BY a.id`)).rows.map(r => `${r.id}:${r.t}`).join();
      check('…and it works as "a.id IN (…)" inside the agents reads', flags === 'ag_deep:true,ag_dom:true,ag_inner:true,ag_lab:true,ag_real:false,ag_top:false', flags);
      await lite.exec(`ALTER TABLE builder_agents ADD COLUMN slug varchar(100);
        UPDATE builder_agents SET slug = replace(id, 'ag_', '');
        CREATE TABLE rows_t (agent_slug varchar(100));
        INSERT INTO rows_t VALUES ('real'), ('top'), ('lab'), ('deep'), (NULL);`);
      const kept = async slug => (await lite.query(`SELECT agent_slug FROM rows_t WHERE true ${cp._internal.realAgentsOnly('agent_slug', '$1')} ORDER BY agent_slug NULLS LAST`, [slug])).rows.map(r => r.agent_slug ?? '-').join();
      check('every-agent view: test agents\' rows are left out, real ones and agent-less rows stay', (await kept(null)) === 'real,top,-', await kept(null));
      check('one agent\'s own page (a slug): nothing is left out', (await kept('lab')) === 'deep,lab,real,top,-', await kept('lab'));
      check('migration 084: a new folder is a real one by default', (await lite.query(`INSERT INTO builder_workspaces (id, kind) VALUES ('x', 'domain') RETURNING for_tests`)).rows[0].for_tests === false);
      await lite.close();
    }
  }
  {
    const wk = await cp.listProblems({ slug: null, range: 'week' });
    check('the agents list: Builder agents only, each says whether it is a test agent',
      wk.agents.map(x => x.slug).sort().join() === 'acme,other'
      && wk.agents.find(x => x.slug === 'other').test === true && wk.agents.find(x => x.slug === 'acme').test === false, JSON.stringify(wk.agents));
    await cp.listConversations({ slug: null, range: 'week' });
    check('every read of the every-agent view leaves test agents out (errors, no reply, slow, served, conversations)',
      ['FROM error_events e', 'CROSS JOIN LATERAL', 'JOIN messages r ON', 'GROUP BY 1', 'AS last_msg'].every(m => queries.some(q => q.includes(m) && q.includes('NOT IN (SELECT ta.slug FROM builder_agents ta'))));
    check('the test mark comes from the test domains (the folder chain, one SQL)', queries.some(q => /FROM builder_agents a/.test(q) && /WITH RECURSIVE/.test(q) && /for_tests/.test(q)));
  }

  // ─── #1065: what it means, and its handling ─────────────────────
  console.log('\n-- explanation and handling (#1065)');
  check('every problem has an explanation: a name + what it means', week.problems.every(p => p.explanation && p.explanation.name && p.explanation.about));
  check('an error\'s explanation = the registry\'s words for its kind', a.explanation && a.explanation.name === require('../builder/services/errorRegistry').KINDS.model_rate_limit.name);
  check('an unknown kind still gets one', !!((byConv(13)[0] || {}).explanation || {}).about);
  check('no reply / slow reply explain themselves', n.explanation && n.explanation.name === cp.SPECIAL.noReply.name
    && (week.problems.find(p => p.type === 'slow_reply') || {}).explanation.name === cp.SPECIAL.slowReply.name);
  check('no decision yet → new, no note', a.handling && a.handling.status === 'new' && a.handling.note === null);
  check('handled, then it happened again → back, with who decided and the note',
    b.handling && b.handling.status === 'back' && b.handling.by === 'noa@lybi.ai' && b.handling.note === 'switched the model', JSON.stringify(b.handling));
  check('being looked at → looking', c.handling && c.handling.status === 'looking' && c.handling.by === 'hila@lybi.ai');
  check('no reply / slow reply have no error group → no handling', n.handling === null && week.problems.filter(p => p.type === 'slow_reply').every(p => p.handling === null));
  check('the handling is read from the error group (one join, no copy)', queries.some(q => /FROM error_events e/.test(q) && /g\.status AS group_status/.test(q)));
  check('no reply says what stopped', n.detail === cp.SPECIAL.noReply.detail);
  {
    const s15 = week.problems.find(p => p.type === 'slow_reply' && p.conversationId === 15) || {};
    check('a slow reply says when the answer began and when it was whole', /4/.test(s15.detail || '') && /75|1:15/.test(s15.detail || ''), s15.detail);
  }

  // ─── #1001: the detail line ─────────────────────────────────────
  console.log('\n-- detail (#1001)');
  const g313 = byConv(16)[0] || {};
  check('conversation 313\'s case: one problem for the three failed parts', byConv(16).length === 1 && g313.answered === true);
  check('…its detail names the add-on and the plain reason, + how many more parts',
    typeof g313.detail === 'string' && g313.detail.includes('Motive discovery') && g313.detail.includes(cp.REASONS_BY_CODE.empty_output) && /2/.test(g313.detail), g313.detail);
  check('…the add-on name is isolated (FSI/PDI) inside the Hebrew line', /⁨Motive discovery⁩/.test(g313.detail || ''));
  check('every error row says what happened (non-empty detail)', week.problems.filter(p => p.type === 'error').every(p => typeof p.detail === 'string' && p.detail.length > 3),
    JSON.stringify(week.problems.filter(p => p.type === 'error').map(p => p.detail)));
  check('no add-on named → the area + the kind\'s reason, a retried model call is not "another part"',
    (a.detail || '') === `הטיפול בהודעה: ${cp.REASONS_BY_KIND.model_rate_limit}`, a.detail);
  check('an unknown kind still gets a detail', !!(byConv(13)[0] || {}).detail);
  check('an error code beats the kind', cp.detailOf({ area: 'addon', kind: 'model_other', addon_label: 'X', error_code: 'output_cut_off' }).endsWith(cp.REASONS_BY_CODE.output_cut_off));
  check('the detail reads the error rows\' add-on label and code', queries.some(q => /detail->'addon'->>'label'/.test(q) && /detail->>'errorCode'/.test(q)));

  // ─── #1001: every conversation ──────────────────────────────────
  console.log('\n-- conversations (#1001)');
  check('the problems read stays problems-only (no conversation list)', !('conversations' in week));
  const wc = await cp.listConversations({ slug: 'acme', range: 'week' });
  const convOf = id => wc.conversations.find(c => c.conversationId === id) || {};
  check('a conversation with no problem is listed, status ok', convOf(30).status === 'ok' && convOf(30).problemIds.length === 0 && convOf(30).customerName === 'Dana');
  check('a problem that needs someone → act', convOf(10).status === 'act' && convOf(10).problemIds[0] === (byConv(10)[0] || {}).id);
  check('a problem with nothing to do → info', convOf(11).status === 'info' && convOf(16).status === 'info');
  check('the clean one keeps its last customer message', convOf(30).lastCustomerMessage === 'thanks, all clear');
  check('one row per conversation', new Set(wc.conversations.map(c => c.id)).size === wc.conversations.length);
  check('newest first', wc.conversations.every((c, i) => i === 0 || wc.conversations[i - 1].at >= c.at));
  check('every problem belongs to exactly one row', wc.problems.every(p => wc.conversations.filter(c => c.problemIds.includes(p.id)).length === 1));
  check('…the same problems as the problems page', JSON.stringify(wc.problems.map(p => p.id)) === JSON.stringify(week.problems.map(p => p.id)));
  const k = wc.conversationCounts || {};
  check('tile counts = the rows each one opens',
    k.all === wc.conversations.length
    && k.act === wc.conversations.filter(c => c.status === 'act').length
    && k.ok === k.all - k.act
    && k.problems === wc.conversations.filter(c => c.problemIds.length).length
    && k.slow === wc.conversations.filter(c => c.problemIds.some(id => id.startsWith('s'))).length
    && k.test === wc.conversations.filter(c => c.audience === 'test' && c.problemIds.length).length, JSON.stringify(k));
  check('the problems page\'s tiles = the conversations page\'s counts', JSON.stringify(week.conversationCounts) === JSON.stringify(k), `${JSON.stringify(week.conversationCounts)} vs ${JSON.stringify(k)}`);
  const wcToday = await cp.listConversations({ slug: 'acme', range: 'today' });
  const today2 = await cp.listProblems({ slug: 'acme', range: 'today' });
  check('…today too', JSON.stringify(today2.conversationCounts) === JSON.stringify(wcToday.conversationCounts), `${JSON.stringify(today2.conversationCounts)} vs ${JSON.stringify(wcToday.conversationCounts)}`);
  check('the 4-day-old clean conversation is in the week, not today', !!convOf(31).id && !wcToday.conversations.some(c => c.conversationId === 31));
  check('served counts use a customer message INSIDE the period', queries.some(q => /GROUP BY 1/.test(q) && /m\.created_at < \$3/.test(q)));
  const wcAll = await cp.listConversations({ slug: null, range: 'week' });
  const allConv = wcAll.conversations.find(c => c.conversationId === null);
  check('a problem with no conversation still gets its own row', !!allConv && allConv.status !== 'ok' && allConv.problemIds.length === 1);
  check('every agent: tiles match too', JSON.stringify(all.conversationCounts) === JSON.stringify(wcAll.conversationCounts), `${JSON.stringify(all.conversationCounts)} vs ${JSON.stringify(wcAll.conversationCounts)}`);
  check('every agent: the other agent\'s clean conversation is there', wcAll.conversations.some(c => c.conversationId === 40 && c.status === 'ok'));
  {
    const many = Array.from({ length: cp.MAX_CONVERSATIONS + 30 }, (_, i) => ({ conversation_id: 5000 + i, agent_slug: 'acme', name: null, audience: null, last_at: ago(i + 1000), last_msg: 'x' }));
    const probs = [{ id: 'mX', type: 'error', at: ago(5000 + cp.MAX_CONVERSATIONS + 29).toISOString(), conversationId: 5000 + cp.MAX_CONVERSATIONS + 29, agentSlug: 'acme', agentName: 'Acme', action: cp.ACTIONS.customer }];
    const built = cp._internal.buildConversations(many.map(c => ({ ...c, last_at: c.last_at.toISOString() })), probs, new Map());
    check(`at most ${cp.MAX_CONVERSATIONS} rows, the one with a problem always kept, counts over all`,
      built.conversations.length === cp.MAX_CONVERSATIONS && built.truncated === true
      && built.conversations.some(c => c.problemIds.includes('mX')) && built.counts.all === cp.MAX_CONVERSATIONS + 30);
  }

  // ─── #1001: a custom period ─────────────────────────────────────
  console.log('\n-- custom period (#1001)');
  const d3 = ISO_DAY(ago(3 * 24 * 60));
  const custom = await cp.listProblems({ slug: 'acme', from: d3, to: d3 });
  check('from–to: only that day\'s problems', custom.range === 'custom' && custom.problems.length === 1 && custom.problems[0].conversationId === 13, JSON.stringify(custom.problems.map(p => p.conversationId)));
  check('…and says its days', custom.fromDay === d3 && custom.toDay === d3);
  const d2 = ISO_DAY(ago(2 * 24 * 60));
  const custom2 = await cp.listProblems({ slug: 'acme', from: d2, to: d2 });
  check('the day of conversation 313\'s case shows it with its detail', (await cp.listConversations({ slug: 'acme', from: d2, to: d2 })).conversations.some(c => c.conversationId === 16 && c.status === 'info') && custom2.problems.some(p => p.conversationId === 16 && /Motive discovery/.test(p.detail || '')));
  const refused = async q => { try { await cp.listProblems({ slug: 'acme', ...q }); return null; } catch (e) { return e; } };
  const tomorrowDay = ISO_DAY(new Date(NOW.getTime() + 24 * 3600000));
  for (const [name, q] of [
    ['to before from', { from: d2, to: d3 }],
    ['not a day', { from: '2026-13-01', to: '2026-13-02' }],
    ['only one end', { from: d2 }],
    [`more than ${cp.MAX_RANGE_DAYS} days`, { from: ISO_DAY(ago(100 * 24 * 60)), to: d2 }],
    ['after today', { from: d2, to: tomorrowDay }],
  ]) {
    const e = await refused(q);
    check(`a bad period is refused: ${name}`, e instanceof cp.BadRangeError && e.code === 'bad_range', e && e.message);
  }
  check(`exactly ${cp.MAX_RANGE_DAYS} days is fine`, (await refused({ from: ISO_DAY(new Date(Date.parse(`${d2}T00:00:00Z`) - (cp.MAX_RANGE_DAYS - 1) * 86400000)), to: d2 })) === null);

  // ─── #1001 follow-up: the whole conversation, problems in place ──
  console.log('\n-- conversation window (#1001)');
  const mc = require('../builder/services/manageConversation');
  const w16 = await mc.getConversation({ slug: 'acme', conversationId: 16 });
  check('every message, oldest first, with ids', !!w16 && w16.messages.map(m => m.id).join() === '977,978,979,980' && w16.shownMessages === 4 && w16.truncated === false);
  const p16 = (w16 && w16.problems) || [];
  check('conversation 313\'s case: its problem sits under the reply it happened on, with the detail',
    p16.length === 1 && p16[0].anchorMessageId === 980 && /Motive discovery/.test(p16[0].detail || ''), JSON.stringify(p16.map(x => [x.id, x.anchorMessageId])));
  check('only this conversation\'s problems (the reads are narrowed to it)', p16.every(x => x.conversationId === 16)
    && queries.some(q => /FROM error_events e/.test(q) && /e\.conversation_id = \$4/.test(q)));
  const w10 = await mc.getConversation({ slug: 'acme', conversationId: 10 });
  const a10 = ((w10 && w10.problems) || []).find(x => x.id === 'm900') || {};
  check('a reply that was never sent (empty, not shown) → the problem goes under the customer\'s message before it', a10.anchorMessageId === 899, String(a10.anchorMessageId));
  const { anchorOf } = mc._internal;
  const msgs = [{ id: 5, at: ago(10).toISOString() }, { id: 7, at: ago(5).toISOString() }];
  check('the no-reply problem → under the unanswered customer message', anchorOf({ messageId: 7, at: ago(1).toISOString() }, msgs) === 7);
  check('no message id → by time; before every message → null', anchorOf({ messageId: null, at: ago(6).toISOString() }, msgs) === 5 && anchorOf({ messageId: null, at: ago(30).toISOString() }, msgs) === null);
  check('another agent\'s conversation → none', (await mc.getConversation({ slug: 'other', conversationId: 16 })) === null);

  // ─── Slow replies (round 3) ─────────────────────────────────────
  console.log('\n-- slow replies');
  const slow = week.problems.find(p => p.type === 'slow_reply' && p.conversationId === 15) || {};
  check('a reply over the limit is a "slow reply" row', slow.title === cp.SPECIAL.slowReply.title && slow.icon === 'clock' && slow.replyMs === 75000);
  check('…the customer got an answer → nothing to do', slow.answered === true && slow.action === cp.ACTIONS.answered);
  check('…its outcome line says how long it took', /75/.test(slow.outcome || ''), slow.outcome);
  check('…with the customer\'s message before it', slow.lastCustomerMessage === 'can you check my form?');
  check('a slow turn that has an Error Center row is told once (by that row)', !week.problems.some(p => p.type === 'slow_reply' && p.conversationId === 11));
  const others = all.problems.filter(p => p.type === 'slow_reply' && p.agentSlug === 'other');
  check(`${cp.SLOW_REPEAT_PER_DAY} slow replies of one agent in a day → it repeats → call Shlomi`,
    others.length === 3 && others.every(p => p.action === cp.ACTIONS.shlomi), JSON.stringify(others.map(p => p.action.id)));
  check('a long one reads in minutes', others.some(p => p.replyMs === 190000 && /3/.test(p.outcome)));
  check('the limit is one named constant (60 s)', cp.SLOW_REPLY_MS === 60000 && queries.some(q => /replyTiming/.test(q) && /> \$3/.test(q)));
  check('the response says the limit', week.slowReplySeconds === 60);

  // ─── Real / test on every row (#968) ────────────────────────────
  console.log('\n-- real or test');
  check('every row carries audience', week.problems.every(p => 'audience' in p));
  check('a conversation marked real reads real', (byConv(11)[0] || {}).audience === 'real');
  check('no mark = test (fail closed)', (byConv(10)[0] || {}).audience === 'test' && (byConv(14)[0] || {}).audience === 'test');
  check('test rows are still listed (tagged, never hidden)', week.problems.some(p => p.audience === 'test'));

  // ─── The reply-timing write ─────────────────────────────────────
  console.log('\n-- reply timing');
  const rt = require('../builder/runtime/replyTiming');
  const t0 = Date.UTC(2026, 10, 17, 10, 0, 0);
  const timing = rt.buildReplyTiming({ receivedAt: t0, firstTextAt: t0 + 2500, finishedAt: t0 + 7200 });
  check('replyMs = received → reply saved; firstTextMs = received → first word',
    timing && timing.replyMs === 7200 && timing.firstTextMs === 2500 && timing.receivedAt === new Date(t0).toISOString());
  check('no first word → firstTextMs null', rt.buildReplyTiming({ receivedAt: t0, firstTextAt: null, finishedAt: t0 + 10 }).firstTextMs === null);
  check('nonsense times → nothing kept', rt.buildReplyTiming({ receivedAt: t0 + 5, finishedAt: t0 }) === null && rt.buildReplyTiming({}) === null);
  timingWrites.length = 0;
  const ret = rt.saveReplyTiming(4242, timing);
  check('saving returns at once (never waits the turn)', ret === undefined && timingWrites.length === 0);
  await new Promise(r => setTimeout(r, 30));
  const w = timingWrites[0] || { sql: '', params: [] };
  check('…then merges metadata.replyTiming into that reply only (jsonb ||, no overwrite)',
    w.params[0] === 4242 && /COALESCE\(metadata, '\{\}'::jsonb\) \|\| jsonb_build_object\('replyTiming'/.test(w.sql) && JSON.parse(w.params[1]).replyMs === 7200);
  failTimingWrite = true;
  let threw = false;
  try { rt.saveReplyTiming(4243, timing); rt.saveReplyTiming('nope', timing); rt.saveReplyTiming(4244, null); } catch { threw = true; }
  await new Promise(r => setTimeout(r, 30));
  failTimingWrite = false;
  check('a failed write is swallowed (never throws into the turn)', !threw);
  const runner = fs.readFileSync(path.join(__dirname, '..', 'builder', 'runtime', 'BuilderRunner.js'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, '..', 'builder', 'routes', 'runtimeRoute.js'), 'utf8');
  const iSave = runner.indexOf('.set({ content: assistantText })');
  const iAnnounce = runner.indexOf("emit('assistant.message'", iSave);
  const iTiming = runner.indexOf('saveReplyTiming(assistantMessageId', iSave);
  check('runtime: timing is written right after the reply is saved and announced', iSave > 0 && iAnnounce > iSave && iTiming > iAnnounce);
  check('runtime: the first word is noticed from addon.token (events still pass through)', /type === 'addon\.token'\) firstTextAt = Date\.now\(\);\s*return emitRaw\(type, payload\)/.test(runner));
  // Shape-independent: inside the POST .../messages handler, `receivedAt` is
  // stamped before the handler awaits anything, and the runOnce call's own
  // arguments carry it.
  {
    const start = route.indexOf("router.post('/:slug/conversations/:convId/messages'");
    const next = start >= 0 ? route.indexOf('\nrouter.', start + 1) : -1;
    const handler = start >= 0 ? route.slice(start, next > 0 ? next : route.length) : '';
    const iStamp = handler.search(/const receivedAt = Date\.now\(\)/);
    const iAwait = handler.search(/\bawait\b/);
    const iRun = handler.indexOf('runOnce(');
    const runArgs = iRun >= 0 ? handler.slice(iRun, handler.indexOf('})', iRun)) : '';
    check('chat route stamps receivedAt first thing and hands it to the run',
      iStamp > 0 && (iAwait === -1 || iStamp < iAwait) && /\breceivedAt\b/.test(runArgs));
  }

  // ─── The routes ─────────────────────────────────────────────────
  console.log('\n-- routes');
  const app = express();
  app.use(express.json());
  app.use('/api/manage', require('../builder/routes/manageRoute'));
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  const srv = app.listen(0);
  const port = srv.address().port;
  const get = async (p, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers });
    return { status: r.status, text: await r.text() };
  };
  try {
    // Signed in (manageSession) — the door itself is tested in test-manage-access.js.
    const team = { Authorization: `Bearer ${(await manageSession.issue({ email: 'noa@lybi.ai', name: 'Noa' })).token}` };
    const acmeOnly = { Authorization: `Bearer ${(await manageSession.issue({ email: 'super@acme.com', name: 'Acme' })).token}` };
    check('per-agent API without signing in → 401', (await get('/api/manage/agents/acme/customer-problems')).status === 401);
    const one = await get('/api/manage/agents/acme/customer-problems?range=week', acmeOnly);
    const oneJson = one.status === 200 ? JSON.parse(one.text) : {};
    check('per-agent API answers the agent\'s own grant', one.status === 200 && oneJson.scope === 'agent' && oneJson.agent.name === 'Acme bank');
    check('…and refuses another agent (403)', (await get('/api/manage/agents/other/customer-problems', acmeOnly)).status === 403);
    check('no stack, code or raw error text in the API rows',
      one.status === 200 && oneJson.problems.every(p => !('kind' in p) && !('code' in p) && !('message' in p) && !('area' in p)));
    check('unknown agent → 404 (every-agent person)', (await get('/api/manage/agents/nope/customer-problems', team)).status === 404);
    check('"all" for a one-agent grant → 403', (await get('/api/manage/customer-problems', acmeOnly)).status === 403);
    const allRes = await get('/api/manage/customer-problems?range=week&agent=acme', team);
    const allJson = allRes.status === 200 ? JSON.parse(allRes.text) : {};
    check('"all" for an every-agent grant → every agent in the filter, problems narrowed to one',
      allRes.status === 200 && allJson.scope === 'all' && allJson.agents.length === 2 && allJson.problems.every(p => p.agentSlug === 'acme'));

    const entry = await get('/builder/mcp');
    check('MCP entry page still loads (template literal intact)', entry.status === 200 && entry.text.includes('/agents/<slug>/customer-problems'));
    const mcp = await get('/builder/mcp/agents/acme/customer-problems?range=week');
    check('MCP lists the problems with the same plain words',
      mcp.status === 200 && mcp.text.includes(cp.KINDS.model_rate_limit.problem) && mcp.text.includes(cp.ACTIONS.customer.text) && mcp.text.includes(cp.SPECIAL.noReply.title), mcp.text.slice(0, 200));
    check('MCP names the management page at /lybi/manage/<slug>', mcp.text.includes('/lybi/manage/acme') && !/[^i]\/manage\/acme/.test(mcp.text));
    check('MCP lines point at the conversation', /read it: http:\/\/127\.0\.0\.1:\d+\/builder\/mcp\/conversations\/10/.test(mcp.text));
    check('MCP: no kind codes in the lines', !/model_rate_limit|something_new/.test(mcp.text));
    check('MCP shows the slow reply with its time', mcp.text.includes(cp.SPECIAL.slowReply.title) && /reply took 75 s/.test(mcp.text));
    check('MCP says REAL customer / TEST conversation per line', /REAL customer/.test(mcp.text) && /TEST conversation/.test(mcp.text));
    check('API rows carry audience and replyMs', one.status === 200 && oneJson.problems.every(p => 'audience' in p && 'replyMs' in p));
    check('MCP unknown agent → 404 with a pointer', (await get('/builder/mcp/agents/nope/customer-problems')).text.includes('/agents for the list'));

    // #1001 — a custom period, every conversation, the detail line
    check('API problems: tile counts, no conversation list', one.status === 200 && oneJson.conversationCounts && !('conversations' in oneJson));
    const cl = await get('/api/manage/agents/acme/conversations?range=week', acmeOnly);
    const clJson = cl.status === 200 ? JSON.parse(cl.text) : {};
    check('API conversations: every conversation + counts', cl.status === 200 && clJson.scope === 'agent' && clJson.conversationCounts.all === clJson.conversations.length && clJson.conversations.some(c => c.status === 'ok'));
    check('API conversations: another agent → 403', (await get('/api/manage/agents/other/conversations', acmeOnly)).status === 403);
    check('API conversations without signing in → 401', (await get('/api/manage/agents/acme/conversations')).status === 401);
    check('API conversations "all": one-agent grant → 403, every-agent → 200',
      (await get('/api/manage/conversations', acmeOnly)).status === 403 && (await get('/api/manage/conversations?range=week', team)).status === 200);
    check('API conversations: a bad period → 400', (await get(`/api/manage/agents/acme/conversations?from=${d2}&to=${d3}`, acmeOnly)).status === 400);
    const mcpConv = await get('/builder/mcp/agents/acme/customer-conversations?range=week');
    check('MCP conversations: counts, statuses, the detail line', mcpConv.status === 200 && /All: \d+/.test(mcpConv.text) && /NEEDS SOMEONE TO ACT/.test(mcpConv.text) && / · ok/.test(mcpConv.text) && /which part and why: .*Motive discovery/.test(mcpConv.text), mcpConv.text.slice(0, 300));
    const mcpAct = await get('/builder/mcp/agents/acme/customer-conversations?range=week&status=act');
    check('MCP conversations: ?status=act filters', mcpAct.status === 200 && /NEEDS SOMEONE TO ACT/.test(mcpAct.text) && !/ · ok\b/.test(mcpAct.text));
    check('MCP conversations: unknown agent → 404', (await get('/builder/mcp/agents/nope/customer-conversations')).status === 404);
    check('MCP entry page lists the conversations page', entry.text.includes('/agents/<slug>/customer-conversations'));
    const per = await get(`/api/manage/agents/acme/customer-problems?from=${d2}&to=${d2}`, acmeOnly);
    const perJson = per.status === 200 ? JSON.parse(per.text) : {};
    check('API: ?from=&to= reads that period', per.status === 200 && perJson.range === 'custom' && perJson.problems.some(p => p.conversationId === 16 && p.detail));
    const bad = await get(`/api/manage/agents/acme/customer-problems?from=${d2}&to=${d3}`, acmeOnly);
    check('API: a bad period → 400 bad_range', bad.status === 400 && JSON.parse(bad.text).code === 'bad_range', bad.text);
    const allPer = await get(`/api/manage/customer-problems?from=${d2}&to=${d2}`, team);
    check('API "all": the period too', allPer.status === 200 && JSON.parse(allPer.text).range === 'custom');
    const mcpPer = await get(`/builder/mcp/agents/acme/customer-problems?from=${d2}&to=${d2}`);
    check('MCP: ?from=&to= + the "which part and why" line', mcpPer.status === 200 && mcpPer.text.includes(`${d2} to ${d2}`) && /which part and why: .*Motive discovery/.test(mcpPer.text), mcpPer.text.slice(0, 300));
    check('MCP: a bad period → 400 with the reason', (await get(`/builder/mcp/agents/acme/customer-problems?from=${d2}&to=${d3}`)).status === 400);
    check('MCP entry page documents the period', entry.text.includes('?from=2026-11-01&to=2026-11-15'));
    // #1064 / #1065
    check('API rows carry the explanation and handling; the agents list carries the test mark',
      one.status === 200 && oneJson.problems.every(p => p.explanation && 'handling' in p) && allJson.agents.every(x => typeof x.test === 'boolean'));
    check('MCP: "this week" says since Sunday, Israel time', /since Sunday/.test(entry.text) && /Israel/.test(entry.text));
    check('MCP lines: what it means + handling', /what it means: /.test(mcp.text) && /handling: .*\(back\)/.test(mcp.text) && /handling: .*\(looking\)/.test(mcp.text), mcp.text.slice(0, 600));
  } finally {
    srv.close();
  }

  console.log(`\n${fails === 0 ? 'ALL PASS' : `${fails} FAILED`}`);
  process.exit(fails === 0 ? 0 : 1);
})().catch(err => { console.error('BATTERY ERROR:', err); process.exit(1); });
