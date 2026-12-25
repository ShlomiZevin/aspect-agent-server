/**
 * The conversation list and the conversation reader — one engine behind
 * Admin → Conversations (builder/routes/adminConversationsRoute.js, tasks
 * #922 #917 #924) and the management center's conversations page
 * (builder/routes/manageRoute.js → manageConversations.js, task #1066).
 * Read-only.
 *
 * ── Last activity (#1066) ──────────────────────────────────────────
 *
 * A list orders and filters by the conversation's LAST ACTIVITY:
 * `conversations.last_message_at`, stamped on every message insert by the
 * database trigger of migration 044 — from any writer, the runtime, the
 * WhatsApp channel and triggers included. It used to be `updated_at`,
 * which the runtime does NOT move on a turn (only a rename, a crew move
 * or an override touch it). A web chat is short, so the two were close; a
 * WhatsApp conversation is ONE ongoing conversation per phone, so its
 * `updated_at` stayed at the day it began: it sank below every newer
 * Builder test chat and fell out of every "today" / "last 7 days" range —
 * the WhatsApp conversations Admin "did not show".
 *
 * ── Channel (#1066) ────────────────────────────────────────────────
 *
 * Every row carries `channel` (conversationChannel.js): whatsapp · web ·
 * voice · builder · simulation — and Admin's older `source` (live ·
 * builder · simulation) stays as it was.
 */

const { eq, asc, sql } = require('drizzle-orm');
const db = require('../../services/db.pg');
const { agents, conversations, messages, users, addonRuns } = require('../../db/schema');
const builderProjects = require('./builderProjects');
const builderMemory = require('../runtime/builderMemory');
const { resolveProfilerPanelsForClient } = require('../runtime/profilerDispatcher');
const { audienceOf } = require('../runtime/conversationAudience');
const { CHANNELS, CHANNEL_SQL, channelOf } = require('./conversationChannel');

const drizzle = () => db.getDrizzle();

const KIND_OF_SOURCE = { live: 'live', builder: 'builder-preview', simulation: 'simulation' };
const sourceOf = meta => (meta?.kind === 'live' ? 'live'
  : meta?.kind === 'builder-preview' ? 'builder'
    : meta?.kind === 'simulation' ? 'simulation' : null);

/** Last activity (timestamptz): the last message, else when it began (`created_at` is UTC without a zone). */
const ACTIVITY_SQL = `COALESCE(c.last_message_at, c.created_at AT TIME ZONE 'UTC')`;

/** Raw SQL returns `timestamp` (UTC, no zone) as text — make it ISO with Z. */
const iso = v => (v instanceof Date ? v.toISOString() : v ? `${String(v).replace(' ', 'T')}Z` : null);
const isoTz = v => (v ? new Date(v).toISOString() : null);

/** The agent's Builder name (the legacy agents row says "Builder — <slug>"). */
async function builderNameOf(slug, fallback) {
  try {
    const p = await builderProjects.hydrateProject({ agentSlug: slug });
    return (p && p.agents[0] && p.agents[0].name) || fallback;
  } catch { return fallback; }
}

async function agentRowOf(slug) {
  const [row] = await drizzle().select().from(agents).where(eq(agents.urlSlug, slug)).limit(1);
  return row || null;
}

/** Builder agents' display names (active version) for these slugs. */
async function builderNames(slugs) {
  const list = [...new Set(slugs.filter(Boolean))];
  if (!list.length) return new Map();
  const { rows } = await db.query(
    `SELECT b.slug, COALESCE(NULLIF(v.body->>'name', ''), b.slug) AS name
       FROM builder_agents b LEFT JOIN builder_agent_versions v ON v.id = b.active_version_id
      WHERE b.slug = ANY($1::text[])`,
    [list],
  );
  return new Map(rows.map(r => [r.slug, r.name]));
}

const emptyCounts = () => ({
  bySource: { all: 0, live: 0, builder: 0, simulation: 0 },
  byChannel: Object.fromEntries([['all', 0], ...CHANNELS.map(c => [c, 0])]),
});

/**
 * One page of conversations, newest activity first.
 *
 * @param {object} a
 * @param {string|null} a.slug      one agent; null = every Builder agent (the management center's "all")
 * @param {string} [a.q]            a conversation id (#4707 or 4707), or part of a user's name / id / the conversation's name
 * @param {Date} [a.fromTs] [a.toTs] last activity in [fromTs, toTs)
 * @param {string} [a.source]       live | builder | simulation (Admin)
 * @param {string} [a.channel]      whatsapp | web | voice | builder | simulation
 * @param {number} [a.userId]       one owner (Admin → Users drill-down)
 * @param {number[]|null} [a.ids]   only these conversations
 * @param {boolean} [a.builderOnly] only Builder conversations (a surface tag) — V1 rows stay out
 * @param {boolean} [a.realAgentsOnly] with no slug: leave test agents out (agents in a test domain,
 *                                  builderWorkspaces.TEST_AGENT_IDS_SQL — the management center, #1064)
 * @param {number} [a.limit] [a.offset]
 * @returns {Promise<{ agent: object|null, total: number, counts: { bySource, byChannel }, conversations: object[] }>}
 *   counts are over every filter but `source` / `channel`.
 */
async function listPage({
  slug = null, q = '', fromTs = null, toTs = null, source = null, channel = null,
  userId = null, ids = null, builderOnly = false, realAgentsOnly = false, limit = 50, offset = 0,
} = {}) {
  let agent = null;
  if (slug) {
    const row = await agentRowOf(slug);
    if (!row) return { agent: null, total: 0, counts: emptyCounts(), conversations: [] };
    agent = { id: row.id, slug: row.urlSlug, name: await builderNameOf(row.urlSlug, row.name) };
  }
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const off = Math.max(Number(offset) || 0, 0);

  const w = [sql`c.kind = 'user'`];
  if (agent) w.push(sql`c.agent_id = ${agent.id}`);
  else w.push(sql`a.url_slug IN (SELECT slug FROM builder_agents)`);
  if (!agent && realAgentsOnly) {
    const { TEST_AGENT_IDS_SQL } = require('./builderWorkspaces');
    w.push(sql.raw(`a.url_slug NOT IN (SELECT ta.slug FROM builder_agents ta WHERE ta.id IN (${TEST_AGENT_IDS_SQL}))`));
  }
  if (builderOnly) w.push(sql`c.metadata->>'kind' IN ('live', 'builder-preview', 'simulation')`);
  if (userId) w.push(sql`c.user_id = ${Number(userId)}`);
  // A Postgres array literal of checked integers (drizzle would spread a JS array into a list).
  if (Array.isArray(ids)) w.push(sql`c.id = ANY(${`{${ids.map(Number).filter(Number.isInteger).join(",")}}`}::int[])`);
  if (fromTs) w.push(sql`${sql.raw(ACTIVITY_SQL)} >= ${new Date(fromTs).toISOString()}::timestamptz`);
  if (toTs) w.push(sql`${sql.raw(ACTIVITY_SQL)} < ${new Date(toTs).toISOString()}::timestamptz`);
  const text = String(q || '').trim().replace(/^#/, '');
  if (text) {
    const like = `%${text}%`;
    w.push(/^\d+$/.test(text)
      ? sql`(c.id = ${Number(text)} or u.name ilike ${like} or u.external_id ilike ${like} or u.phone ilike ${like})`
      : sql`(u.name ilike ${like} or u.external_id ilike ${like} or c.metadata->>'name' ilike ${like})`);
  }
  const whereAll = sql.join(w, sql` and `);
  const shown = [whereAll];
  const src = KIND_OF_SOURCE[source];
  if (src) shown.push(sql`c.metadata->>'kind' = ${src}`);
  if (CHANNELS.includes(channel)) shown.push(sql`${sql.raw(CHANNEL_SQL)} = ${channel}`);
  const whereShown = sql.join(shown, sql` and `);
  const from = sql`from conversations c join agents a on a.id = c.agent_id left join users u on u.id = c.user_id`;

  const d = drizzle();
  const [countRes, totalRes, rowsRes] = await Promise.all([
    d.execute(sql`select c.metadata->>'kind' as kind, ${sql.raw(CHANNEL_SQL)} as channel, count(*) as n ${from} where ${whereAll} group by 1, 2`),
    d.execute(sql`select count(*) as n ${from} where ${whereShown}`),
    d.execute(sql`select c.id, c.channel, c.metadata, c.created_at, c.updated_at, ${sql.raw(ACTIVITY_SQL)} as last_activity,
        c.user_id, a.url_slug as agent_slug, u.external_id, u.name as user_name, u.phone as user_phone,
        (select count(*) from messages m where m.conversation_id = c.id and m.role in ('user', 'assistant') and m.content <> '') as message_count
      ${from} where ${whereShown} order by ${sql.raw(ACTIVITY_SQL)} desc, c.id desc limit ${lim} offset ${off}`),
  ]);
  const counts = emptyCounts();
  for (const r of countRes.rows) {
    const n = Number(r.n);
    counts.bySource.all += n;
    counts.byChannel.all += n;
    const s = sourceOf({ kind: r.kind });
    if (s) counts.bySource[s] += n;
    if (r.channel && counts.byChannel[r.channel] !== undefined) counts.byChannel[r.channel] += n;
  }
  const names = agent ? new Map([[agent.slug, agent.name]]) : await builderNames(rowsRes.rows.map(r => r.agent_slug));
  return {
    agent: agent && { slug: agent.slug, name: agent.name },
    total: Number(totalRes.rows[0]?.n || 0),
    counts,
    conversations: rowsRes.rows.map(r => ({
      id: r.id,
      name: r.metadata?.name || null,
      source: sourceOf(r.metadata),
      channel: channelOf(r),
      // 'real' | 'test' (#968) — fail closed: no mark reads as test.
      audience: audienceOf(r.metadata),
      agentSlug: r.agent_slug,
      agentName: names.get(r.agent_slug) || r.agent_slug,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
      lastActivityAt: isoTz(r.last_activity),
      messageCount: Number(r.message_count) || 0,
      userId: r.user_id,
      ownerUserId: r.external_id || null,
      ownerName: r.user_name || null,
      ownerPhone: r.user_phone || null,
      simulatedBy: r.metadata?.simulation?.by || null,
    })),
  };
}

const clip = (v, n) => {
  const t = typeof v === 'string' ? v : JSON.stringify(v);
  return t && t.length > n ? `${t.slice(0, n - 1)}…` : (t ?? '');
};

/** A readable name for a nested judgement: its name/decision, else its first text. */
function headOf(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['product_name', 'name', 'title', 'decision', 'recommendation', 'label']) {
    if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k];
  }
  const first = Object.values(obj).find(v => typeof v === 'string' && v.trim());
  return first || null;
}

/**
 * One line that says what a step concluded — so the chain reads as a story
 * without opening anything (failure/skip reason, the reply, a crew move,
 * the main judgement, or what it wrote).
 */
function oneLineOf(run, crewNameOf) {
  const d = run.runData || {};
  if (run.status === 'skipped') return d.reason || d.skipReason || 'skipped';
  if (d.error?.message) return d.error.message;
  if (run.pluginId === 'talker') return 'wrote the reply';
  if (d.transition?.to) return `moved the conversation to ${crewNameOf(d.transition.to)}`;
  const p = d.parsedOutput;
  if (p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length === 0) return 'found nothing new';
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    const parts = [];
    for (const [k, v] of Object.entries(p)) {
      if (parts.length >= 3) break;
      if (v === null || v === '' || v === undefined) continue;
      if (typeof v === 'object' && !Array.isArray(v)) { const h = headOf(v); if (h) parts.push(`${k}: ${clip(h, 40)}`); }
      else if (typeof v !== 'object') parts.push(`${k}: ${clip(v, 40)}`);
    }
    if (parts.length) return parts.join(' · ');
  }
  const writes = (d.memoryWrites || []).filter(w => w && w.field && w.value !== undefined);
  if (writes.length) return `wrote ${writes.slice(0, 3).map(w => `${w.field} = ${clip(w.value, 24)}`).join(', ')}`;
  if (d.parseError) return d.parseError;
  const raw = String(d.rawOutput || '').replace(/\s+/g, ' ').trim();
  return raw ? clip(raw, 90) : '';
}

/** The value a field holds in the brain: its own domain first, then any. */
function valueOf(memory, field) {
  const own = memory?.[field.domain || '_general'];
  if (own && own[field.name] !== undefined) return own[field.name];
  for (const bucket of Object.values(memory || {})) {
    if (bucket && typeof bucket === 'object' && bucket[field.name] !== undefined) return bucket[field.name];
  }
  return undefined;
}

/**
 * One conversation, turn by turn: its facts, every add-on run (summaries
 * in turn order — one is fetched in full with `runOf`), the profile
 * (every declared field, filled or not) and the Profiler panels.
 *
 * @param {{ slug: string, conversationId: number|string, withMessages?: boolean }} a
 *   withMessages — also the messages with text, each reply with its
 *   `replyTiming` (builder/runtime/replyTiming.js): how long the person waited.
 * @returns {Promise<null | { conversation, profile: { fields, panels }, runs, messages? }>}
 *   null = no such conversation on this agent.
 */
async function overview({ slug, conversationId, withMessages = false }) {
  const id = Number(conversationId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const d = drizzle();
  const agent = await agentRowOf(slug);
  const [row] = await d.select({ conv: conversations, user: users }).from(conversations)
    .leftJoin(users, eq(conversations.userId, users.id))
    .where(eq(conversations.id, id)).limit(1);
  if (!agent || !row || row.conv.agentId !== agent.id) return null;
  const { conv, user } = row;
  const meta = conv.metadata || {};

  const msgs = await d.select({
    id: messages.id, role: messages.role, content: messages.content, createdAt: messages.createdAt, metadata: messages.metadata,
  }).from(messages).where(eq(messages.conversationId, id)).orderBy(asc(messages.createdAt), asc(messages.id));
  // Turn = the n-th user message; an assistant reply belongs to the turn before it.
  const turnOf = {};
  const lineOf = {};
  let turn = 0;
  let lastUser = '';
  for (const m of msgs) {
    if (m.role === 'user') { turn += 1; lastUser = String(m.content || ''); }
    turnOf[m.id] = turn;
    lineOf[m.id] = lastUser;
  }

  const runRows = await d.select().from(addonRuns).where(eq(addonRuns.conversationId, id)).orderBy(asc(addonRuns.startedAt));
  let crewNames = {};
  // Which crew an add-on belongs to — so each turn can say which crew handled it.
  let crewOfInstance = {};
  let project = null;
  try {
    project = await builderProjects.hydrateProject({ agentSlug: slug });
    for (const c of (project && project.agents[0] && project.agents[0].crews) || []) {
      crewNames[c.id] = c.name;
      for (const a of c.addons || []) crewOfInstance[a.instanceId || a.id] = c.name;
    }
  } catch { crewNames = {}; crewOfInstance = {}; }
  const crewNameOf = cid => crewNames[cid] || cid;
  // Steps ran in parallel when one started (within 50 ms of the other's
  // start) while the other was still running — same reply, same lane. A
  // step that simply followed a very fast one is NOT parallel.
  let group = 0;
  const groupOf = [];
  runRows.forEach((r, i) => {
    const prev = runRows[i - 1];
    const startPrev = prev ? new Date(prev.startedAt).getTime() : 0;
    const start = new Date(r.startedAt).getTime();
    const together = prev && prev.messageId === r.messageId
      && (prev.runData?.lane || 'main') === (r.runData?.lane || 'main')
      && prev.status !== 'skipped' && r.status !== 'skipped'
      && start - startPrev < 50 && start < startPrev + (prev.durationMs || 0) - 5;
    if (!together) group += 1;
    groupOf.push(group);
  });
  const runs = runRows.map((r, i) => ({
    lane: r.runData?.lane || 'main',
    group: groupOf[i],
    summary: oneLineOf(r, crewNameOf),
    transitionTo: r.runData?.transition?.to ? crewNameOf(r.runData.transition.to) : null,
    writes: (r.runData?.memoryWrites || []).filter(w => w && w.field).map(w => ({
      kind: w.kind || 'memory', domain: w.domain || null, field: w.field, value: typeof w.value === 'string' ? clip(w.value, 400) : w.value,
    })),
    id: r.id,
    instanceId: r.instanceId,
    crewName: crewOfInstance[r.instanceId] || null,
    pluginId: r.pluginId,
    label: r.runData?.label || r.pluginId,
    status: r.status,
    startedAt: r.startedAt,
    durationMs: r.durationMs,
    messageId: r.messageId,
    turn: r.messageId ? (turnOf[r.messageId] ?? null) : null,
    userLine: r.messageId ? String(lineOf[r.messageId] || '').slice(0, 90) : '',
    modelLabel: r.runData?.modelLabel || null,
    error: r.runData?.error || null,
  }));

  // The profile: every declared field (agent + crews), filled or not, and the Profiler panels.
  let fields = [];
  let panels = [];
  let crewName = null;
  let agentDisplayName = null;
  try {
    const a = project && project.agents[0];
    if (a) {
      const blob = await builderMemory.loadMemory(conv.userId, id);
      const seen = new Set();
      const defs = [...(a.fields || []), ...(a.crews || []).flatMap(c => c.fields || [])]
        .filter(f => f && f.name && !seen.has(f.name) && seen.add(f.name));
      fields = defs.map(f => {
        const v = valueOf(blob.memory, f);
        const filled = v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
        return { name: f.name, domain: f.domain || null, type: f.type, value: filled ? v : null, filled };
      });
      const profiler = a.profiler?.enabled === false ? null : a.profiler;
      if (Array.isArray(profiler?.panels) && profiler.panels.length) {
        panels = resolveProfilerPanelsForClient(profiler.panels, blob);
      }
      agentDisplayName = a.name || null;
      const crew = (a.crews || []).find(c => c.id === (meta.currentCrewId || a.defaultCrewId));
      crewName = crew ? crew.name : null;
    }
  } catch (e) {
    console.warn('[conversation-reader] profile unavailable:', e.message);
  }

  const lastAt = conv.lastMessageAt || null;
  const out = {
    conversation: {
      id: conv.id,
      name: meta.name || null,
      source: sourceOf(meta),
      channel: channelOf(conv),
      audience: audienceOf(meta),
      agentSlug: agent.urlSlug,
      agentName: agentDisplayName || agent.name,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
      lastActivityAt: lastAt ? new Date(lastAt).toISOString() : null,
      messageCount: msgs.length,
      ownerUserId: user ? user.externalId : null,
      ownerName: user ? (user.name || null) : null,
      ownerPhone: user ? (user.phone || null) : null,
      simulatedBy: meta.simulation?.by || null,
      crewName,
    },
    profile: { fields, panels },
    runs,
  };
  if (withMessages) {
    out.messages = msgs
      .filter(m => (m.role === 'user' || m.role === 'assistant') && String(m.content || '') !== '')
      .map(m => {
        const t = m.role === 'assistant' && m.metadata && m.metadata.replyTiming;
        return {
          id: m.id,
          role: m.role,
          content: m.content,
          createdAt: m.createdAt,
          turn: turnOf[m.id] ?? 0,
          replyMs: t && Number.isFinite(Number(t.replyMs)) ? Number(t.replyMs) : null,
          firstTextMs: t && Number.isFinite(Number(t.firstTextMs)) && t.firstTextMs !== null ? Number(t.firstTextMs) : null,
        };
      });
  }
  return out;
}

/** One add-on run in full (the addon_runs row) — null unless it belongs to a conversation of this agent. */
async function runOf({ slug, runId }) {
  const d = drizzle();
  const [run] = await d.select().from(addonRuns).where(eq(addonRuns.id, String(runId))).limit(1);
  const agent = run ? await agentRowOf(slug) : null;
  const [conv] = run && agent ? await d.select({ agentId: conversations.agentId }).from(conversations)
    .where(eq(conversations.id, run.conversationId)).limit(1) : [];
  if (!run || !conv || conv.agentId !== agent.id) return null;
  return run;
}

module.exports = { listPage, overview, runOf, sourceOf, ACTIVITY_SQL, KIND_OF_SOURCE };
