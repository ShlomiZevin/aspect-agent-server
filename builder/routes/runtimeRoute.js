/**
 * Builder V2 — runtime + conversations routes.
 *
 * Mounted on `/api/agents/:slug` so a future customer-facing v2
 * chat can call the same endpoints with `version: 'active'` (no
 * rename). Today only the builder UI calls them, with
 * `version: 'viewing'`.
 *
 * Endpoints:
 *   POST   /:slug/conversations
 *   GET    /:slug/conversations           ?ownerUserId=…
 *   GET    /:slug/conversations/:convId/messages
 *   DELETE /:slug/conversations/:convId
 *   POST   /:slug/conversations/:convId/messages   → SSE stream
 */

const { safeError } = require('../../services/safeError');
const express = require('express');
const { eq, and, desc, inArray, sql } = require('drizzle-orm');
const db = require('../../services/db.pg');
const { agents, conversations, messages, users } = require('../../db/schema');
const { runOnce, runProactive, resolveTurnRunnable } = require('../runtime/BuilderRunner');
const protection = require('../protection');
const fieldHandling = require('../runtime/fieldHandling');
const messageHandling = require('../runtime/messageHandling');
const protectionEvents = require('../services/protectionEvents');
const stopRegistry = require('../runtime/stopRegistry');
const conversationPush = require('../../services/conversation-push.service');
const errorCenter = require('../services/errorCenter');
const errorRules = require('../services/errorRules');
const conversationAudience = require('../runtime/conversationAudience');
const conversationAgent = require('../services/conversationAgent');
const { suspensionOf } = require('../runtime/userSuspension');
const { mergeMetadata } = require('../runtime/conversationMeta');
const streamSurface = require('../runtime/streamSurface');
const { isLeftOutOfHistory } = require('../runtime/refusalTurn');
const customerDeletion = require('../services/customerDeletion');
const access = require('../../access');

const router = express.Router({ mergeParams: true });

// Admin → Conversations list + conversation screen (#922, #917, #924).
router.use(require('./adminConversationsRoute'));

function drizzle() {
  return db.getDrizzle();
}

/** Fields that were collected but of which nothing is kept (#1022); absent when there are none. */
function collectedOf(blob) {
  const names = fieldHandling.collectedNames(blob);
  return names.length ? { collected: names } : {};
}

/**
 * Every field an agent declares — its own and its crews' — as the Builder has
 * them now. For values that are set outside a turn (#1022): by a person, or
 * when a conversation starts.
 */
async function fieldDefsOf(slug) {
  const project = await require('../services/builderProjects').hydrateProject({ agentSlug: slug });
  const a = project && project.agents[0];
  return a ? [...(a.fields || []), ...(a.crews || []).flatMap(c => c.fields || [])] : [];
}

/**
 * Resolve / create the legacy `agents` row that backs builder
 * conversations for this slug. Conversations.agentId is a FK to
 * legacy agents (serial int), so we either reuse the existing row
 * or insert a placeholder. Builder-preview conversations are
 * tagged via metadata.kind = 'builder-preview'.
 */
async function resolveLegacyAgentId(slug) {
  const d = drizzle();
  const existing = await d.select().from(agents).where(eq(agents.urlSlug, slug)).limit(1);
  if (existing.length > 0) return existing[0].id;
  // Insert a placeholder agent for the builder. Keeps FK happy
  // without polluting the legacy listing — name distinct.
  const [created] = await d.insert(agents).values({
    name: `Builder · ${slug}`,
    urlSlug: slug,
    domain: 'builder-v2',
    description: 'Auto-created by the V2 builder for preview conversations.',
    isActive: false,
  }).returning();
  return created.id;
}

/** Shown to a suspended user (#909) instead of an answer. */
const SUSPENDED_MESSAGE = "This account is paused, so I can't reply right now. Please contact whoever gave you access.";

/** The user's metadata — suspension (#909) and "Real customer" (#968) live there. */
async function userRowOf(userId) {
  const [u] = await drizzle().select({ metadata: users.metadata }).from(users).where(eq(users.id, userId)).limit(1);
  return u || null;
}

/** True when this user is suspended right now — by an admin (#909) or by their auto-suspend time passing (#1002). */
async function isSuspended(userId) {
  const u = await userRowOf(userId);
  return !!u && suspensionOf(u.metadata).suspended;
}

/**
 * The user (internal id) a request acts for. While the access lock exists
 * its guard has already settled it (access/runtimeGuard.js: the conversation
 * first, and no account is ever re-created); the rest is the lock being off.
 */
async function resolveUserId(ownerUserId, req) {
  const d = drizzle();
  if (!ownerUserId) throw new Error('Missing ownerUserId');
  if (req.ownerRowId !== undefined) return req.ownerRowId;
  const existing = await d.select().from(users)
    .where(eq(users.externalId, String(ownerUserId)))
    .limit(1);
  if (existing.length > 0) return existing[0].id;
  const [created] = await d.insert(users).values({
    externalId: String(ownerUserId),
    role: 'user',
    source: 'web',
    subscription: 'demo',
  }).returning();
  return created.id;
}

/**
 * POST /api/agents/:slug/conversations
 *   Body: { ownerUserId, seedMemory?: [{ field, value, domain? }] }
 *   Creates a new conversation row, returns { conversationId }.
 *
 *   `seedMemory` (optional) — starting field values the conversation is
 *   BORN with (builder "enter data before the chat starts", task #765).
 *   Written through the same brain path the memory PATCH endpoint uses,
 *   as part of creation — so the very first turn's extractors, DC
 *   tokens and {{fields_current}} already see them. Mirrors the pinned-
 *   fields precedent (values existing before the user says anything is
 *   a runtime concept, owned server-side).
 */
router.post('/:slug/conversations', async (req, res) => {
  try {
    const { slug } = req.params;
    const { ownerUserId, seedMemory, source } = req.body || {};
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const agentId = await resolveLegacyAgentId(slug);
    const userId = await resolveUserId(ownerUserId, req);
    const owner = await userRowOf(userId);
    if (owner && suspensionOf(owner.metadata).suspended) return res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'user_suspended' });
    const surface = source === 'live' ? 'live' : source === 'simulation' ? 'simulation' : 'builder-preview';
    // metadata.kind records which V2 surface the conversation was born in:
    // 'live' = customer-facing chat, 'builder-preview' = builder chat,
    // 'simulation' = started by an outside AI through /builder/mcp to
    // test the agent (task #894; builder/services/mcpConversations.js).
    // V1 conversations have no tag — that's what keeps them out of V2 lists.
    const [conv] = await drizzle().insert(conversations).values({
      userId,
      agentId,
      channel: 'web',
      status: 'active',
      kind: 'user',
      metadata: {
        kind: surface,
        agentSlug: slug,
        // The agent itself, by its id: the address can move to another one (#1118).
        ...(await conversationAgent.stampFor(slug)),
        // Real customer or test (#968) — decided HERE, once, and kept:
        // 'real' only for the customer chat by a user marked "Real
        // customer" in Admin → Users; everything else 'test'. Triggers
        // reach real conversations only. Unchecking the user later does
        // not rewrite this. See runtime/conversationAudience.js.
        audience: conversationAudience.audienceAtCreation({ surface, user: owner }),
      },
    }).returning();
    if (Array.isArray(seedMemory) && seedMemory.length > 0) {
      const builderMemory = require('../runtime/builderMemory');
      const blob = await builderMemory.loadMemory(userId, conv.id);
      const defs = await fieldDefsOf(slug);
      for (const s of seedMemory) {
        if (!s || typeof s.field !== 'string' || !s.field.trim() || s.value === undefined) continue;
        const domain = typeof s.domain === 'string' && s.domain.trim() ? s.domain.trim() : null;
        builderMemory.setField(blob, s.field.trim(), s.value, domain, 'memory');
        fieldHandling.stampSet(blob, s.field.trim(), domain, defs);
      }
      await builderMemory.saveMemory(userId, conv.id, blob);
    }
    res.json({ conversationId: conv.id });
  } catch (err) {
    console.error('[builder] POST conversation failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agents/:slug/conversations?ownerUserId=:uid
 *   List builder-preview conversations for this slug + owner. Each
 *   row includes a `name` derived from `metadata.name` (custom or
 *   auto-generated from the first user message).
 */
router.get('/:slug/conversations', async (req, res) => {
  try {
    const { slug } = req.params;
    const { ownerUserId, source } = req.query;
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const d = drizzle();
    const [agentRow] = await d.select().from(agents).where(eq(agents.urlSlug, slug)).limit(1);
    if (!agentRow) return res.json({ conversations: [] });
    const userRow = await d.select().from(users)
      .where(eq(users.externalId, String(ownerUserId))).limit(1);
    if (userRow.length === 0) return res.json({ conversations: [] });
    // Each surface lists only its own conversations. The metadata.kind
    // match also excludes untagged V1 rows that share the same legacy
    // agent row (e.g. V1 Freeda chats under a V2 agent with slug 'freeda').
    const surfaceKind = source === 'live' ? 'live' : 'builder-preview';
    const list = await d.select()
      .from(conversations)
      .where(and(
        eq(conversations.agentId, agentRow.id),
        eq(conversations.userId, userRow[0].id),
        eq(conversations.kind, 'user'),
        sql`${conversations.metadata}->>'kind' = ${surfaceKind}`,
      ))
      .orderBy(desc(conversations.updatedAt))
      .limit(50);
    res.json({ conversations: list.map(c => ({
      id: c.id,
      name: (c.metadata && c.metadata.name) || null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      // A customer's page needs one thing of it: the crew the conversation is in.
      metadata: access.isOutsider(req)
        ? { currentCrewId: (c.metadata && c.metadata.currentCrewId) || null }
        : c.metadata,
    })) });
  } catch (err) {
    console.error('[builder] GET conversations failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agents/:slug/admin/conversations?limit=:n
 *   ADMIN view: every `user`-kind conversation for this agent,
 *   regardless of owner (the owner-scoped list above filters by
 *   `ownerUserId`; admins need the whole picture). Keyed only by the
 *   runtime `agents.id` resolved from the slug. Joins the owning user
 *   so the admin can see who each conversation belongs to, and counts
 *   messages in one grouped query (no N+1).
 *
 *   Returns [] (not 404) when the agent has no runtime row yet — a
 *   brand-new builder agent simply has no conversations.
 */
router.get('/:slug/admin/conversations', async (req, res) => {
  try {
    const { slug } = req.params;
    const limit = Math.min(Number(req.query.limit) || 200, 500);
    // Optional: scope to a single owner (internal users.id) — powers the
    // Users tab → "view conversations" drill-down.
    const userIdFilter = req.query.userId ? Number(req.query.userId) : null;
    const d = drizzle();
    const [agentRow] = await d.select().from(agents).where(eq(agents.urlSlug, slug)).limit(1);
    if (!agentRow) return res.json({ conversations: [] });

    const rows = await d.select({ conv: conversations, user: users })
      .from(conversations)
      .leftJoin(users, eq(conversations.userId, users.id))
      .where(and(
        eq(conversations.agentId, agentRow.id),
        eq(conversations.kind, 'user'),
        ...(userIdFilter ? [eq(conversations.userId, userIdFilter)] : []),
      ))
      .orderBy(desc(conversations.updatedAt))
      .limit(limit);

    // Message counts for the listed conversations, grouped in one query.
    const ids = rows.map(r => r.conv.id);
    const counts = {};
    if (ids.length > 0) {
      const countRows = await d.select({
        conversationId: messages.conversationId,
        n: sql`count(*)`.mapWith(Number),
      })
        .from(messages)
        .where(inArray(messages.conversationId, ids))
        .groupBy(messages.conversationId);
      for (const c of countRows) counts[c.conversationId] = c.n;
    }

    res.json({ conversations: rows.map(({ conv, user }) => ({
      id: conv.id,
      name: (conv.metadata && conv.metadata.name) || null,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
      messageCount: counts[conv.id] || 0,
      currentCrewId: (conv.metadata && conv.metadata.currentCrewId) || null,
      // Where the conversation was born (stamped at creation, see POST
      // /conversations): 'live' = the outside chat, 'builder' = the
      // builder's own test chat, 'simulation' = an AI testing the agent
      // through /builder/mcp. null = untagged (older rows).
      source: conv.metadata && conv.metadata.kind === 'live' ? 'live'
        : conv.metadata && conv.metadata.kind === 'builder-preview' ? 'builder'
          : conv.metadata && conv.metadata.kind === 'simulation' ? 'simulation'
            : null,
      // Owner identity — `ownerUserId` is the external id the builder
      // mints client-side; `userId` is the internal serial.
      userId: conv.userId,
      ownerUserId: user ? user.externalId : null,
      ownerName: user ? (user.name || null) : null,
    })) });
  } catch (err) {
    console.error('[builder] GET admin conversations failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * PATCH /api/agents/:slug/conversations/:convId
 *   Body: { name }
 *   Renames a conversation by writing `metadata.name`.
 */
router.patch('/:slug/conversations/:convId', async (req, res) => {
  try {
    const { convId } = req.params;
    const { name } = req.body || {};
    if (typeof name !== 'string') return res.status(400).json({ error: 'Missing name' });
    const d = drizzle();
    const [conv] = await d.select().from(conversations)
      .where(eq(conversations.id, Number(convId))).limit(1);
    if (!conv) return res.status(404).json({ error: 'Not found' });
    const trimmed = name.trim();
    await d.update(conversations)
      .set({ metadata: mergeMetadata({ name: trimmed }), updatedAt: new Date() })
      .where(eq(conversations.id, Number(convId)));
    res.json({ ok: true, name: trimmed });
  } catch (err) {
    console.error('[builder] PATCH conversation failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/** This agent's V2 conversation, or null — a guessed id must not reach a stranger's. */
async function agentConversation(slug, convId) {
  const id = Number(convId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const [row] = await drizzle().select({ conv: conversations, slug: agents.urlSlug })
    .from(conversations)
    .leftJoin(agents, eq(conversations.agentId, agents.id))
    .where(eq(conversations.id, id)).limit(1);
  if (!row || row.slug !== slug || !(row.conv.metadata && row.conv.metadata.kind)) return null;
  return row.conv;
}

/** GET …/audience → { audience: 'real' | 'test' } — the builder chat header's pill. */
router.get('/:slug/conversations/:convId/audience', async (req, res) => {
  try {
    const conv = await agentConversation(req.params.slug, req.params.convId);
    if (!conv) return res.status(404).json({ error: `No conversation ${req.params.convId} on this agent.` });
    res.json({ conversationId: conv.id, audience: conversationAudience.audienceOf(conv.metadata) });
  } catch (err) {
    console.error('[builder] GET conversation audience failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * PATCH /api/agents/:slug/conversations/:convId/audience
 *   Body: { audience: 'real' | 'test' }
 *   Mark a conversation as a real customer's or as a test, by hand
 *   (#968) — the builder chat header and Admin → Conversations. Triggers
 *   reach real conversations only, so this is how a builder chat is
 *   pointed at the clock for testing, or a customer chat taken out of it.
 *   Writes metadata.audience; nothing else changes.
 */
router.patch('/:slug/conversations/:convId/audience', async (req, res) => {
  try {
    const audience = conversationAudience.parseAudience((req.body || {}).audience);
    if (!audience) return res.status(400).json({ error: 'audience is "real" or "test"' });
    const d = drizzle();
    const conv = await agentConversation(req.params.slug, req.params.convId);
    if (!conv) return res.status(404).json({ error: `No conversation ${req.params.convId} on this agent.` });
    const id = conv.id;
    const patch = { audience, audienceMarkedAt: new Date().toISOString() };
    // Merged IN the database (jsonb ||), not read-modify-written, so a
    // turn writing its own keys at the same moment is not overwritten.
    // updatedAt is left alone: marking is not activity, and the lists
    // sort by it.
    await d.update(conversations)
      .set({ metadata: mergeMetadata(patch) })
      .where(eq(conversations.id, id));
    res.json({ ok: true, conversationId: id, audience });
  } catch (err) {
    console.error('[builder] PATCH conversation audience failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agents/:slug/conversations/:convId/messages
 */
router.get('/:slug/conversations/:convId/messages', async (req, res) => {
  try {
    const { convId } = req.params;
    const list = await drizzle().select()
      .from(messages)
      .where(eq(messages.conversationId, Number(convId)))
      .orderBy(messages.createdAt);
    res.json({ messages: list.map(m => ({
      id: m.id, role: m.role, createdAt: m.createdAt,
      // Field setup (#1022): a customer sees that something was hidden, never our field names.
      content: access.isOutsider(req) ? messageHandling.textForCustomer(m) : m.content,
      ...(!access.isOutsider(req) && m.metadata && m.metadata.fieldHandling ? { fieldHandling: m.metadata.fieldHandling } : {}),
    })) });
  } catch (err) {
    console.error('[builder] GET messages failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agents/:slug/conversations/:convId/memory
 *   Returns the per-conversation brain blob — three parallel sections:
 *     {
 *       memory:    { "<domain>": { fieldName: value, ... }, ... },
 *       thinking:  { "<domain>": { fieldName: value, ... }, ... },
 *       summary:   { "<summarizerName>": { text, watermark, ranAt }, ... },
 *       thinkingWriters: { "<domain>": { instanceId, at }, ... }
 *     }
 *   `thinkingWriters` (#1073) = the add-on that wrote each thinking domain
 *   last; left out when it can't be read.
 *   `memory` holds facts (Field/Vibe Extractor writes); `thinking`
 *   holds the current plan (Thinker / Field Interviewer writes);
 *   `summary` holds rolling Summarizer checkpoints. The `_general`
 *   bucket inside the first two sections holds domain-less fields;
 *   `summary` is flat (keyed by free-form summarizer name, no domain).
 */
router.get('/:slug/conversations/:convId/memory', async (req, res) => {
  try {
    const { convId } = req.params;
    const { ownerUserId } = req.query;
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const userId = await resolveUserId(String(ownerUserId), req);
    const builderMemory = require('../runtime/builderMemory');
    const [blob, thinkingWriters] = await Promise.all([
      builderMemory.loadMemory(userId, Number(convId)),
      require('../runtime/addonRunsStore').thinkingWriters(convId).catch(err => {
        console.warn('[builder] thinking writers not read:', safeError(err));
        return null;
      }),
    ]);
    res.json({
      memory:    blob.memory,
      ...collectedOf(blob),
      thinking:  blob.thinking,
      ...(thinkingWriters ? { thinkingWriters } : {}),
      summary:   blob.summary || {},
      // Ephemeral KB Retriever slots ({{kb:NAME}} injection text) — the
      // Live Brain panel renders these under "Knowledge".
      retrieval: blob.retrieval || {},
      // Live Brain panel outputs, keyed by panel id. Raw (no filter/config
      // join) — the builder screen joins them with its working-copy config.
      panels: blob.panels || {},
    });
  } catch (err) {
    console.error('[builder] GET memory failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * PATCH /api/agents/:slug/conversations/:convId/memory
 *   Body: { ownerUserId, field, value?, domain?, kind?: 'memory'|'thinking', clear?: boolean }
 *   - clear=true → removes the field from every bucket of the section.
 *   - otherwise → sets it under `domain` (or `_general` if null/missing)
 *     in the requested section. Defaults to `kind: 'memory'`.
 *   Returns the updated brain blob ({ memory, thinking }).
 */
router.patch('/:slug/conversations/:convId/memory', async (req, res) => {
  try {
    const { convId } = req.params;
    const { ownerUserId, field, value, domain, kind, clear } = req.body || {};
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    if (!field) return res.status(400).json({ error: 'Missing field' });
    const userId = await resolveUserId(String(ownerUserId), req);
    const builderMemory = require('../runtime/builderMemory');
    const section = kind === 'thinking' ? 'thinking' : 'memory';
    const blob = await builderMemory.loadMemory(userId, Number(convId));
    if (clear) {
      builderMemory.clearField(blob, field, section);
    } else {
      builderMemory.setField(blob, field, value, domain ?? null, section);
      if (section === 'memory') fieldHandling.stampSet(blob, field, domain ?? null, await fieldDefsOf(req.params.slug));
    }
    await builderMemory.saveMemory(userId, Number(convId), blob);
    // What was really kept (#1022) — the same as a read after a reload.
    const kept = fieldHandling.persist(blob);
    res.json({
      memory:   kept.memory,
      ...collectedOf(kept),
      thinking: blob.thinking,
    });
  } catch (err) {
    console.error('[builder] PATCH memory failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agents/:slug/conversations/:convId/live-brain
 *   Resolve the agent's Live Brain panels for this conversation into
 *   render-ready content. Applies each panel's filter (hidden panels are
 *   omitted) and returns only panels that currently hold a valid value
 *   (text resolved from tokens every turn; AI panels computed on their
 *   cadence). This is what the customer Live Brain + the builder preview
 *   render.
 *
 *   Query: ownerUserId (required), version ('active' default | 'viewing' | 'published').
 *   Returns { panels: [{ id, title, render, text?|values?, ranAt }] }.
 */
router.get('/:slug/conversations/:convId/live-brain', async (req, res) => {
  try {
    const { slug, convId } = req.params;
    const { ownerUserId, version = 'active' } = req.query;
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const userId = await resolveUserId(String(ownerUserId), req);
    const builderMemory = require('../runtime/builderMemory');
    const { resolveRunnable } = require('../services/builderProjects');
    const { resolvePanelsForClient } = require('../runtime/liveBrainDispatcher');

    const mode = version === 'viewing' ? 'viewing'
      : version === 'published' ? 'published'
      : 'active';

    let runnable;
    try {
      runnable = await resolveRunnable({ agentSlug: String(slug), ownerUserId: String(ownerUserId), mode });
    } catch {
      // Agent not built / no active version yet — nothing to show.
      return res.json({ panels: [] });
    }

    // Master switch off → the whole Live Brain is hidden (no panels).
    const liveBrain = runnable?.agent?.body?.liveBrain;
    const panels = (liveBrain?.enabled === false || !Array.isArray(liveBrain?.panels))
      ? []
      : liveBrain.panels;
    if (panels.length === 0) return res.json({ panels: [] });

    const blob = await builderMemory.loadMemory(userId, Number(convId));
    // Same resolver the live `brain.snapshot` uses — the initial-load
    // shape is byte-for-byte what streaming updates deliver. `frame` is
    // the presentation config (arrangement / open mode).
    res.json({
      panels: resolvePanelsForClient(panels, blob),
      frame:  runnable?.agent?.body?.liveBrain?.frame || null,
    });
  } catch (err) {
    console.error('[builder] GET live-brain failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agents/:slug/conversations/:convId/live-brain/runs
 *   Recent Live Brain panel runs for a conversation (newest first),
 *   filtered to the `live-brain-panel` plugin so the builder's run
 *   inspector shows brain activity only — never chat addons. Each row's
 *   `runData` mirrors the addon.output shape (input prompt, output,
 *   duration, model).
 */
router.get('/:slug/conversations/:convId/live-brain/runs', async (req, res) => {
  try {
    const { convId } = req.params;
    const addonRunsStore = require('../runtime/addonRunsStore');
    const rows = await addonRunsStore.recentRunsForConversation(Number(convId), 'live-brain-panel', 40);
    res.json({
      runs: rows.map(r => ({
        id:         r.id,
        instanceId: r.instanceId,
        pluginId:   r.pluginId,
        status:     r.status,
        durationMs: r.durationMs,
        runData:    r.runData,
        startedAt:  r.startedAt,
        endedAt:    r.endedAt,
      })),
    });
  } catch (err) {
    console.error('[builder] GET live-brain runs failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

// ─── Profiler (second customer surface) ────────────────────────────
// Mirrors the Live Brain endpoints. The Profiler is a live, LLM-built
// customer profile; its panels compute during the turn and persist to
// the `profiler` memory slot. See profilerDispatcher.js + the Profiler
// plan.

/** Default system prompt for Ask Profiler — how the profile speaks about
 *  itself. Authors can override via `profiler.ask.prompt`; most won't. */
const DEFAULT_ASK_PROMPT =
  'You ARE this customer profile — the live understanding the assistant has built of the customer from the conversation. ' +
  'Answer the question about yourself using ONLY the profile JSON and the conversation provided: why something was inferred or classified, ' +
  "what's still missing, what to ask next, how the profile affects the next step. Be concise, specific and grounded in the data. " +
  'Never invent facts that are not supported by the profile or the conversation. Answer in the same language as the question. ' +
  "If the data doesn't support an answer, say so plainly.";

/** Default one-tap Ask chips, used when the author set none. Keep in sync
 *  with DEFAULT_ASK_CHIPS in the client ProfilerScreen. */
const DEFAULT_ASK_CHIPS = [
  'What do we know about this customer so far?',
  'What is still missing from the profile?',
  'Why was the customer classified this way?',
  'What should we ask next?',
];

/**
 * GET /api/agents/:slug/conversations/:convId/profiler
 *   Render-ready Profiler panels for a conversation (initial load /
 *   history), plus the presentation frame and the Ask-Profiler surface
 *   config (enabled + preset chips). Same resolver the live
 *   `profiler.panel` SSE uses, so first-load matches streaming updates.
 */
router.get('/:slug/conversations/:convId/profiler', async (req, res) => {
  try {
    const { slug, convId } = req.params;
    const { ownerUserId, version = 'active' } = req.query;
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const userId = await resolveUserId(String(ownerUserId), req);
    const builderMemory = require('../runtime/builderMemory');
    const { resolveRunnable } = require('../services/builderProjects');
    const { resolveProfilerPanelsForClient } = require('../runtime/profilerDispatcher');

    const mode = version === 'viewing' ? 'viewing'
      : version === 'published' ? 'published'
      : 'active';

    let runnable;
    try {
      runnable = await resolveRunnable({ agentSlug: String(slug), ownerUserId: String(ownerUserId), mode });
    } catch {
      return res.json({ panels: [], frame: null, ask: null });
    }

    // Master switch off → the whole Profiler is hidden (no panels, no Ask).
    const profiler = (runnable?.agent?.body?.profiler?.enabled === false)
      ? null
      : (runnable?.agent?.body?.profiler || null);
    const panels = Array.isArray(profiler?.panels) ? profiler.panels : [];
    if (panels.length === 0) return res.json({ panels: [], frame: null, ask: null });

    const blob = await builderMemory.loadMemory(userId, Number(convId));
    res.json({
      panels: resolveProfilerPanelsForClient(panels, blob),
      frame:  profiler?.frame || null,
      ask:    profiler?.ask?.enabled
        ? { enabled: true, chips: (Array.isArray(profiler.ask.chips) && profiler.ask.chips.length) ? profiler.ask.chips : DEFAULT_ASK_CHIPS }
        : null,
    });
  } catch (err) {
    console.error('[builder] GET profiler failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agents/:slug/conversations/:convId/profiler/runs
 *   Recent Profiler panel runs (newest first), filtered to the
 *   `profiler-panel` plugin so the run inspector shows Profiler activity
 *   only — never chat addons or Live Brain panels.
 */
router.get('/:slug/conversations/:convId/profiler/runs', async (req, res) => {
  try {
    const { convId } = req.params;
    const addonRunsStore = require('../runtime/addonRunsStore');
    const rows = await addonRunsStore.recentRunsForConversation(Number(convId), 'profiler-panel', 40);
    res.json({
      runs: rows.map(r => ({
        id:         r.id,
        instanceId: r.instanceId,
        pluginId:   r.pluginId,
        status:     r.status,
        durationMs: r.durationMs,
        runData:    r.runData,
        startedAt:  r.startedAt,
        endedAt:    r.endedAt,
      })),
    });
  } catch (err) {
    console.error('[builder] GET profiler runs failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/agents/:slug/conversations/:convId/profiler/refresh
 *   Hard refresh: recompute the WHOLE Profiler right now (every panel,
 *   ignoring cadence). Body: { ownerUserId, version? }. Returns the fresh
 *   render-ready panels — the client swaps them in.
 */
router.post('/:slug/conversations/:convId/profiler/refresh', async (req, res) => {
  try {
    const { slug, convId } = req.params;
    const { ownerUserId, version = 'active' } = req.body || {};
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const userId = await resolveUserId(String(ownerUserId), req);
    const { refreshProfilerPanels } = require('../runtime/profilerDispatcher');

    const mode = version === 'viewing' ? 'viewing'
      : version === 'published' ? 'published'
      : 'active';

    const panels = await refreshProfilerPanels({
      agentSlug:      String(slug),
      ownerUserId:    String(ownerUserId),
      userId,
      conversationId: Number(convId),
      mode,
    });
    res.json({ panels });
  } catch (err) {
    console.error('[builder] POST profiler refresh failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/agents/:slug/conversations/:convId/profiler/ask
 *   Ask Profiler: hand the whole current profiler state (as JSON) + the
 *   recent conversation + the question to the answering model, and return
 *   the answer. On-demand (not cadence). Body: { ownerUserId, question,
 *   version? }. Logged in llm_usage under `PF · Ask` / crew `profiler`.
 */
router.post('/:slug/conversations/:convId/profiler/ask', async (req, res) => {
  try {
    const { slug, convId } = req.params;
    const { ownerUserId, question, version = 'active' } = req.body || {};
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    if (!question || !String(question).trim()) return res.status(400).json({ error: 'Missing question' });

    const userId = await resolveUserId(String(ownerUserId), req);
    const builderMemory = require('../runtime/builderMemory');
    const { resolveRunnable } = require('../services/builderProjects');
    const { resolveProfilerPanelsForClient } = require('../runtime/profilerDispatcher');
    const llm = require('../../services/llm');
    const modelRoute = require('../../services/modelRoute');

    const mode = version === 'viewing' ? 'viewing'
      : version === 'published' ? 'published'
      : 'active';

    let runnable;
    try {
      runnable = await resolveRunnable({ agentSlug: String(slug), ownerUserId: String(ownerUserId), mode });
    } catch {
      return res.status(404).json({ error: 'Agent not built' });
    }

    const profiler = runnable?.agent?.body?.profiler || null;
    if (!profiler?.ask?.enabled) return res.status(400).json({ error: 'Ask Profiler is not enabled for this agent' });

    // The profile the model reasons over = the render-ready panels.
    const panels = Array.isArray(profiler.panels) ? profiler.panels : [];
    const blob = await builderMemory.loadMemory(userId, Number(convId));
    const profile = resolveProfilerPanelsForClient(panels, blob);

    // Recent conversation for grounding (last 20 turns, chronological).
    let history = [];
    try {
      const rows = await drizzle().select({ role: messages.role, content: messages.content, metadata: messages.metadata })
        .from(messages)
        .where(eq(messages.conversationId, Number(convId)))
        .orderBy(desc(messages.id))
        .limit(20);
      // A turn the provider refused never reaches a model again (refusalTurn.js).
      history = rows.reverse().filter(m => !isLeftOutOfHistory(m));
    } catch { /* history is best-effort */ }
    const historyText = history
      .map(m => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${m.content}`)
      .join('\n\n');

    const systemPrompt = (typeof profiler.ask.prompt === 'string' && profiler.ask.prompt.trim())
      ? profiler.ask.prompt
      : DEFAULT_ASK_PROMPT;

    const contextMessage = [
      '## Profile (JSON)',
      profile.length ? JSON.stringify(profile, null, 2) : 'No profile built yet.',
      '',
      '## Conversation',
      historyText || 'No messages yet.',
      '',
      '## Question',
      String(question),
    ].join('\n');

    const modelString = profiler.ask.model?.modelId || 'claude-sonnet-4-6';
    const answer = await llm.sendOneShot(systemPrompt, contextMessage, {
      model:          modelString,
      jsonOutput:     false,
      context:        'PF · Ask',
      agentName:      runnable.agent.body?.name || String(slug),
      crewMember:     'profiler',
      conversationId: String(convId),
      userId:         userId, // the internal number, never the external id (#1029)
      // Model route (#984): Ask Profiler is the agent's own call.
      ...(modelRoute.isVertex(modelRoute.routeOfAgentBody(runnable.agent.body)) ? { modelRoute: 'vertex' } : {}),
    });

    res.json({ answer: typeof answer === 'string' ? answer : (answer?.text || '') });
  } catch (err) {
    console.error('[builder] POST profiler ask failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/** A refused deletion says why; anything else is a 500. */
function deletionFailed(res, err, what) {
  if (err instanceof customerDeletion.DeletionError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[builder] ${what} failed:`, safeError(err));
  res.status(500).json({ error: 'Could not delete — nothing was deleted' });
}

/**
 * DELETE /api/agents/:slug/conversations/:convId
 *   The Builder chat and the customer chat. Everything of the conversation,
 *   everywhere (services/customerDeletion.js, #1029), or nothing.
 *   404 unless it is a conversation of THIS agent.
 */
router.delete('/:slug/conversations/:convId', async (req, res) => {
  try {
    await customerDeletion.deleteConversation({
      conversationId: req.params.convId, agentSlug: req.params.slug, door: 'chat', actor: customerDeletion.actorOf(req),
    });
    res.json({ ok: true });
  } catch (err) {
    deletionFailed(res, err, 'DELETE conversation');
  }
});

/**
 * DELETE /api/agents/:slug/admin/users/:userId
 *   Builder Admin → Users: the person and everything about them, on every
 *   agent. 404 unless they are a user of this agent. (The V1 dashboard and
 *   the super-admin page keep DELETE /api/admin/users/:userId.)
 */
router.delete('/:slug/admin/users/:userId', async (req, res) => {
  try {
    const r = await customerDeletion.deleteUser({
      userId: req.params.userId, agentSlug: req.params.slug, door: 'admin', actor: customerDeletion.actorOf(req),
    });
    res.json({ userId: r.userId, deletedConversations: r.conversations, deletedMessages: r.counts.messages || 0 });
  } catch (err) {
    deletionFailed(res, err, 'DELETE user');
  }
});

/**
 * GET /api/agents/:slug/messages/:messageId/runs
 *   Returns persisted addon_runs for an assistant message. The
 *   payloads mirror the live SSE addon.output shape, so the
 *   historical view can rehydrate AddonRunCards identically.
 */
router.get('/:slug/messages/:messageId/runs', async (req, res) => {
  try {
    const { messageId } = req.params;
    const addonRunsStore = require('../runtime/addonRunsStore');
    const rows = await addonRunsStore.runsForMessage(Number(messageId));
    res.json({
      runs: rows.map(r => ({
        id:         r.id,
        instanceId: r.instanceId,
        pluginId:   r.pluginId,
        status:     r.status,
        durationMs: r.durationMs,
        runData:    r.runData,
        startedAt:  r.startedAt,
        endedAt:    r.endedAt,
      })),
    });
  } catch (err) {
    console.error('[builder] GET runs failed:', safeError(err));
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /api/agents/:slug/conversations/:convId/messages/:messageId
 *   Body: { fromHereDown?: boolean, alsoMessageIds?: number[] }
 *   Deletes this message and `alsoMessageIds` (its reply), or with
 *   `fromHereDown` every message from this one on — with their add-on
 *   runs, in one operation (services/customerDeletion.js, #1029). Prompts
 *   of later runs that contain the text are blanked; fields, summaries and
 *   panels stay.
 */
router.delete('/:slug/conversations/:convId/messages/:messageId', async (req, res) => {
  try {
    const { fromHereDown, alsoMessageIds } = req.body || {};
    await customerDeletion.deleteMessages({
      conversationId: req.params.convId, messageId: req.params.messageId,
      fromHereDown: !!fromHereDown, alsoMessageIds,
      agentSlug: req.params.slug, door: 'chat', actor: customerDeletion.actorOf(req),
    });
    res.json({ ok: true });
  } catch (err) {
    deletionFailed(res, err, 'DELETE message');
  }
});

/**
 * POST /api/agents/:slug/conversations/:convId/messages
 *   The runtime call. Streams SSE.
 *   Body: { ownerUserId, userMessage, version: 'viewing'|'active' }
 */
/**
 * POST /:slug/conversations/:convId/stop  (task #816)
 *   Flags the in-flight turn of this conversation. The running turn
 *   notices at its next checkpoint, drops its reply and emits
 *   `turn.stopped` on its OWN SSE stream — this only flips the flag.
 */
router.post('/:slug/conversations/:convId/stop', (req, res) => {
  const running = stopRegistry.stop(stopRegistry.convKey(req.params.convId));
  res.json({ ok: true, running });
});

/**
 * POST /api/agents/:slug/conversations/:convId/proactive
 *
 * **Test fire** — run a crew's chain on this conversation right now,
 * with no user message, ignoring any trigger schedule entirely.
 *
 * This is the affordance that makes proactive authorable: a rule like
 * "nudge after 3 days of quiet" is otherwise untestable without waiting
 * three days. It is also the ONLY path that can run a proactive turn
 * against UNSAVED edits — it accepts `overrideAgentBody` /
 * `overrideCrewBody` exactly like the message endpoint, because it is
 * driven from the builder where the working copy lives in the browser.
 * The clock (T3) has no browser and will always run saved state.
 *
 * Body: { ownerUserId, crewId, brief?, version?, reason?,
 *         overrideAgentBody?, overrideCrewBody? }
 * Response: SSE — proactive.start · addon.* · assistant.message ·
 *           proactive.done · done
 */
/**
 * GET /api/agents/:slug/conversations/:convId/live
 *
 * A long-lived SSE stream an open chat holds so a PROACTIVE message
 * appears without a refresh.
 *
 * This carries no message text — only "something arrived, id N". The
 * client then fetches it like any other message. Two reasons: the
 * transport is a Postgres NOTIFY whose payload is capped at 8KB (an
 * assistant reply can exceed that), and keeping the wire dumb means the
 * chat renders a pushed message through exactly the same path as one it
 * loaded from history, so the two can't drift apart visually.
 *
 * The message is saved BEFORE any of this happens, so a closed tab, a
 * dropped connection or a failed push costs the customer a refresh and
 * never the message itself.
 */
router.get('/:slug/conversations/:convId/live', async (req, res) => {
  const convId = Number(req.params.convId);
  if (!Number.isFinite(convId)) return res.status(400).json({ error: 'Bad conversation id' });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.write(':ok\n\n');
  if (res.flush) res.flush();

  const send = (type, payload) => {
    try {
      res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
      if (res.flush) res.flush();
    } catch { /* client vanished; the close handler cleans up */ }
  };

  let unsubscribe = null;
  try {
    unsubscribe = await conversationPush.subscribe(convId, payload => send(payload.type || 'push', payload));
    send('subscribed', { conversationId: convId });
  } catch (err) {
    // Subscribing failed (no DB, LISTEN connection down). Say so and
    // close, so the client can fall back to polling rather than sitting
    // on a stream that will never deliver anything.
    send('error', { message: err.message });
    return res.end();
  }

  // Proxies and load balancers close an idle stream; a comment line is
  // enough to keep it open and costs nothing.
  const heartbeat = setInterval(() => {
    try { res.write(': keepalive\n\n'); if (res.flush) res.flush(); } catch { /* closing */ }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    if (unsubscribe) unsubscribe();
  });
});

router.post('/:slug/conversations/:convId/proactive', async (req, res) => {
  const { slug, convId } = req.params;
  const {
    ownerUserId,
    crewId,
    brief = '',
    version = 'viewing',
    reason = 'Test fire',
    overrideAgentBody = null,
    overrideCrewBody  = null,
  } = req.body || {};

  if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
  if (!crewId)      return res.status(400).json({ error: 'Missing crewId — pick the crew this trigger should run' });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.write(':ok\n\n');
  if (res.flush) res.flush();

  const emit = (type, payload) => {
    res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
    if (res.flush) res.flush();
  };

  try {
    const userId = await resolveUserId(ownerUserId, req);
    const result = await errorCenter.withContext({ agentSlug: slug, conversationId: Number(convId), lane: 'trigger' }, () => runProactive({
      agentSlug: slug,
      ownerUserId,
      userId,
      conversationId: Number(convId),
      crewId,
      brief,
      version,
      reason,
      overrideAgentBody,
      overrideCrewBody,
      emit,
    }));
    emit('done', { totalMs: result.totalMs, outcome: result.outcome });
    res.end();
  } catch (err) {
    console.error('[builder] proactive test fire failed:', safeError(err));
    if (!errorCenter.wasRecorded(err)) {
      errorCenter.record(err, { area: 'trigger', code: 'proactive_failed', agentSlug: slug, conversationId: Number(convId), detail: { crewId, version } });
    }
    emit('addon.error', { instanceId: null, error: { code: 'proactive_failed', message: err.message } });
    res.end();
  }
});

router.post('/:slug/conversations/:convId/messages', async (req, res) => {
  // Reply timing (#985): the moment the customer's message reached us.
  const receivedAt = Date.now();
  const { slug, convId } = req.params;
  const {
    ownerUserId,
    userMessage,
    version = 'viewing',
    overrideCrewId = null,
    // Working-copy bodies sent by the builder UI so unsaved edits run
    // against the actual draft state instead of the saved viewing
    // version. Both are optional — when missing the runtime falls back
    // to the DB version (the original behaviour).
    overrideAgentBody  = null,
    overrideCrewBody   = null,
    // Working-copy crew bodies keyed by crewId. The runtime consults
    // this map during Transition Router cascades so the target crew
    // runs against unsaved edits rather than the stale DB body. The
    // current crew is still covered by `overrideCrewBody` for backward
    // compat; we merge it in below.
    overrideCrewBodies = null,
    // The customer's UI language ('he' | 'en') — picks the data protection
    // message (#986). Anything else → Hebrew.
    lang = null,
  } = req.body || {};

  if (!ownerUserId || !userMessage) {
    return res.status(400).json({ error: 'Missing ownerUserId or userMessage' });
  }
  // Text only: an object or a list would pass the data protection check
  // unread and still be stored as text (#986).
  if (typeof userMessage !== 'string') {
    return res.status(400).json({ error: 'userMessage must be text' });
  }

  // SSE headers (match the existing pattern in server.js).
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.write(':ok\n\n');
  if (res.flush) res.flush();

  // `surface` (#1011): the login-gated customer chat sends 'go' and gets
  // only what it renders — builder/runtime/streamSurface.js is the one
  // place that decides. Without it the stream is exactly as before.
  // Where the access lock is on, the SERVER decides who may have the full
  // stream (#1028); what the browser asks for can only make it smaller.
  const emit = streamSurface.emitterFor(req.body && req.body.surface, (type, payload) => {
    res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
    if (res.flush) res.flush();
  }, { outsider: access.isOutsider(req) });

  // The reply row of this turn, once reserved — the error center links to it.
  let replyMessageId = null;
  try {
    const d = drizzle();

    // Resolve internal user id (memory persistence + future logging).
    const userId = await resolveUserId(ownerUserId, req);

    // A suspended user (#909) gets a clear note and nothing else: the
    // message isn't stored and no add-on runs.
    if (await isSuspended(userId)) {
      emit('addon.error', { instanceId: null, error: { code: 'user_suspended', message: SUSPENDED_MESSAGE } });
      return res.end();
    }

    // The conversation row, read ONCE for this turn (#914) — the gate, the
    // auto-name, the crew override, the `conversation` event and the runner
    // all use it. Each write below updates this copy too, so it always
    // matches the DB.
    const [convRow] = await d.select().from(conversations)
      .where(eq(conversations.id, Number(convId))).limit(1);

    // The agent + crew this turn starts on — resolved once, here, and handed
    // to the runner (the same definition it would use itself).
    const runnable = await resolveTurnRunnable({
      agentSlug: slug,
      ownerUserId,
      version,
      currentCrewId: overrideCrewId || (convRow?.metadata && convRow.metadata.currentCrewId) || null,
      overrideAgentBody,
      overrideCrewBody,
      overrideCrewBodies,
    });

    // Data protection (#986) — BEFORE anything is saved or reaches a model,
    // for every channel. The agent's settings with the current crew's
    // detector switches laid over them. A match: the message is not stored,
    // no add-on runs, the customer gets the agent's fixed message and the
    // block is recorded (detector ids only — never the text). A failed
    // record still blocks.
    const block = await protection.checkMessage(userMessage, runnable.agent.body, runnable.crew.body, lang);
    if (block) {
      let blockId = null;
      try {
        blockId = await protectionEvents.record({
          agentSlug: slug,
          conversationId: Number(convId),
          side: 'server',
          surface: protectionEvents.surfaceOf(convRow && convRow.metadata),
          detectors: block.detectors,
          lang,
        });
      } catch (err) {
        errorCenter.record(err, {
          area: 'turn', code: 'protection_record_failed',
          agentSlug: slug, conversationId: Number(convId),
          detail: { detectors: block.detectors },
        });
      }
      emit('protection.blocked', {
        conversationId: Number(convId),
        blockId,
        detectors: block.detectors,
        message: block.message,
      });
      emit('done', { totalMs: 0 });
      return res.end();
    }

    // Persist the user's message so we have an id to emit.
    const [userMsg] = await d.insert(messages).values({
      conversationId: Number(convId),
      role: 'user',
      content: userMessage,
    }).returning();

    // Auto-name the conversation on its first user message. Truncated
    // first message reads better than "Chat #1667" in the history
    // panel; user can still rename via the pencil affordance.
    try {
      if (convRow && !(convRow.metadata && convRow.metadata.name)) {
        const auto = userMessage.replace(/\s+/g, ' ').trim().slice(0, 60);
        if (auto) {
          // Merged in the database (#968) — see runtime/conversationMeta.js.
          await d.update(conversations)
            .set({ metadata: mergeMetadata({ name: auto }) })
            .where(eq(conversations.id, Number(convId)));
          convRow.metadata = { ...(convRow.metadata || {}), name: auto };
        }
      }
    } catch (err) {
      console.warn('[builder] auto-name failed:', err.message);
    }

    // Apply the override BEFORE emitting `conversation` so the event
    // reflects the post-override DB state (avoids a header flicker
    // where the chip briefly snaps to the pre-pick value).
    if (overrideCrewId && convRow) {
      try {
        const meta = convRow.metadata || {};
        if (meta.currentCrewId !== overrideCrewId) {
          await d.update(conversations)
            .set({ metadata: mergeMetadata({ currentCrewId: overrideCrewId }), updatedAt: new Date() })
            .where(eq(conversations.id, Number(convId)));
          convRow.metadata = { ...meta, currentCrewId: overrideCrewId };
        }
      } catch (err) {
        console.warn('[builder] pre-run override persist failed:', err.message);
      }
    }

    // Emit the conversation event with the active crew pointer so
    // the client header can show "you're talking to crew X right now"
    // before any addons fire this turn. Falls back to null →
    // client resolves to the agent's default crew.
    emit('conversation', {
      conversationId: Number(convId),
      messageId: userMsg.id,
      currentCrewId: (convRow?.metadata && convRow.metadata.currentCrewId) || null,
    });

    // Reserve the assistant message row up front (empty content) so
    // BuilderRunner can attach addon_runs to its id. We update the
    // content at the end of the turn with the accumulated stream.
    const [asstMsgPlaceholder] = await d.insert(messages).values({
      conversationId: Number(convId),
      role: 'assistant',
      content: '',
    }).returning();
    replyMessageId = asstMsgPlaceholder.id;

    // Run the chain. BuilderRunner now owns the assistant message
    // update + `assistant.message` emit (between the blocking and
    // offline phases) — the route handler only needs to clean up the
    // placeholder when the turn produced no assistant text at all.
    // Task #816: register this turn so POST .../stop can flag it. The
    // runner reads the flag between steps / per Talker chunk and bails
    // with an empty assistantText — the placeholder cleanup below then
    // applies unchanged.
    const stopKey = stopRegistry.convKey(convId);
    const stopHandle = stopRegistry.start(stopKey);
    let turn;
    try {
      // Error center (#903): everything recorded during this turn knows its agent / conversation / reply.
      turn = await errorCenter.withContext({ agentSlug: slug, conversationId: Number(convId), messageId: asstMsgPlaceholder.id }, () => runOnce({
        agentSlug: slug,
        ownerUserId,
        userId,
        conversationId:     Number(convId),
        userMessageId:      userMsg.id,
        assistantMessageId: asstMsgPlaceholder.id,
        userMessage,
        version,
        overrideCrewId,
        overrideAgentBody,
        overrideCrewBody,
        overrideCrewBodies,
        emit,
        stopKey,
        convRow,
        receivedAt,
        runnable,
        // The fixed reply after a provider refusal falls back to it (refusalTurn.js).
        lang,
      }));
    } finally {
      stopRegistry.end(stopKey, stopHandle);
    }
    const { assistantText } = turn;

    // Extractor-only crew, error before talker, etc. — drop the
    // empty placeholder so the conversation history doesn't carry a
    // ghost assistant row.
    if (!assistantText) {
      await d.delete(messages).where(eq(messages.id, asstMsgPlaceholder.id));
    }

    emit('done', { totalMs: 0 });
    res.end();
  } catch (err) {
    console.error('[builder] runtime POST failed:', safeError(err));
    // Error center (#903): keep it — unless a deeper hook (add-on, model call)
    // already did. Fire-and-forget; the reply below is unchanged.
    if (!errorCenter.wasRecorded(err)) errorCenter.record(err, {
      area: 'turn', code: 'runtime_failed',
      agentSlug: slug, conversationId: Number(convId), messageId: replyMessageId,
      detail: { version },
    });
    // Handling rule "tell the user nicely" (#903 step 7, errorRules.js): a
    // CUSTOMER sees a polite sentence instead of the technical message. The
    // Builder test chat and simulations keep the real message — their
    // author needs it.
    let shown = err.message;
    try {
      const [c] = await drizzle().select({ metadata: conversations.metadata }).from(conversations)
        .where(eq(conversations.id, Number(convId))).limit(1);
      if (c && c.metadata && c.metadata.kind === 'live') {
        let kind = errorCenter.classify(err);
        if (/^Failed to (stream|get)/.test(String(err.message)) && !kind.startsWith('model_')) kind = 'model_other';
        shown = errorRules.userMessageFor(kind);
      }
    } catch { /* keep the original message */ }
    emit('addon.error', { instanceId: null, error: { code: 'runtime_failed', message: shown } });
    res.end();
  }
});

module.exports = router;
