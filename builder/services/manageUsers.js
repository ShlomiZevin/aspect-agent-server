/**
 * The users of an agent (tasks #999, #982, #991, #1067) — the management
 * center's "Users" page and the Builder MCP's `/agents/<slug>/users`. Read
 * here; the actions (add user, suspend, turn auto-suspend off, delete) reuse
 * services/admin.service.js — the same operations Admin → Users runs — after
 * the checks below. No table of its own: it reads `users` and
 * `conversations` as they are.
 *
 * ── Who is a user of an agent ──────────────────────────────────────
 *
 *  A person who talked to it in the CUSTOMER chat (`conversations.kind =
 *  'user'`, `metadata.kind = 'live'`), a simulated person of its
 *  simulations (`metadata.kind = 'simulation'`), or someone created for it
 *  (Admin → Users / the management center's Add user write `users.tenant =
 *  <slug>`), so a new user shows before their first conversation. Builder
 *  test-chat owners are not users (the Builder shows those chats), and
 *  neither are synthetic personas (`metadata.synthetic`, hidden in Admin too).
 *
 * ── Three kinds (#1067, Noa's #1055) — decided when read, never marked ──
 *
 *  The rule is KIND_SQL below, the ONE place it lives.
 *
 *  internal  us and simulations — first match wins:
 *              · a check of a voice page: an id the page itself never makes
 *                (it makes `v` + 24 hex digits);
 *              · a simulated person (`sim-…` id, or any simulation);
 *              · a Builder identity: the same browser id has Builder test
 *                chats (the Builder needs a team sign-in);
 *              · a browser that signed in to the Builder (`metadata.teamEmail`);
 *              · opened by the team (`metadata.openedBy = 'team'`, stamped
 *                when the customer chat made the account for a request that
 *                carried a Builder session or our own server's key —
 *                builder/services/conversationOwner.js);
 *              · one of our team's phones (the WhatsApp page's team list,
 *                whatsappWebhook/team.js) or emails (anyone who signs in to
 *                the Builder, builder_people).
 *            They are listed as people, not accounts: up to two fixed
 *            identities per team member (#1118, teamIdentities.js).
 *  demo      anyone we sent a link to (#1118): opened through Admin → Users
 *            or the management center (`metadata.createdManually`), a visitor
 *            of the public chat (`metadata.openedBy = 'visitor'`), a WhatsApp
 *            phone that is not ours (`wa_…`), a visitor of a voice page.
 *  real      came to the agent by themselves. Nobody yet: today nobody
 *            reaches an agent without a link from us (Shlomi, 2026-12-30), so
 *            the rule never answers it. The day customers start arriving by
 *            themselves, it changes in KIND_SQL.
 *  Anything else — a browser id from before the stamp existed (2026-12-25),
 *  or made with the access lock off — has no sign of a visitor: internal.
 *
 *  The "Real customer" tick of Admin → Users (#968) is not read here: it is
 *  the trigger audience of NEW conversations (runtime/conversationAudience.js),
 *  a separate switch that stays in Admin.
 *
 * ── Shared users ───────────────────────────────────────────────────
 *
 *  `users` is one table for every agent, and the actions are per person:
 *  suspending stops them on every agent, deleting removes ALL their
 *  conversations. So an action from one agent's page is allowed only on a
 *  person who belongs to that agent alone — no conversation on any other
 *  agent and no other agent's tenant. Anyone else is `shared` and the
 *  actions refuse (409 `user_shared`); the Lybi team handles them in Admin.
 */

const db = require('../../services/db.pg');
const manageAccess = require('./manageAccess');
const access = require('../../access');
const whatsappTeam = require('../../whatsappWebhook/team');
const { suspensionOf, AUTO_SUSPEND_HOURS } = require('../runtime/userSuspension');
const teamIdentities = require('./teamIdentities');

/** Per kind: each kind lists up to this many (a load test's simulated people never push real ones out). */
const MAX_USERS = 1000;
const MAX_CONVERSATIONS = 50;
const IDENTITY_PAGE = 50;
const KINDS = ['real', 'demo', 'internal'];
const iso = v => (v ? new Date(v).toISOString() : null);

// A phone as whatsappWebhook/team.js normalizePhone writes it: digits, an
// Israeli 0… becomes 972…, a leading 00 goes. `ph.d` = the digits.
const PHONE_SQL = `CASE WHEN ph.d ~ '^0[0-9]{8,9}$' THEN '972' || substr(ph.d, 2)
                        WHEN ph.d LIKE '00%' THEN substr(ph.d, 3) ELSE ph.d END`;

const PHONE_DIGITS = `SELECT regexp_replace(COALESCE(u.phone, ''), '[^0-9]', '', 'g') AS d`;

/**
 * A person's kind. Over `users u`, `builder_trace bt` (who has Builder
 * chats or simulations) and `ph` (PHONE_DIGITS); `teamPhones` = the
 * placeholder of our team's phones.
 */
const KIND_SQL = teamPhones => `CASE
             WHEN u.external_id LIKE 'sim-%'
               OR bt.user_id IS NOT NULL
               OR u.metadata->>'teamEmail' IS NOT NULL
               OR u.metadata->>'openedBy' = 'team'
               OR (ph.d <> '' AND ${PHONE_SQL} = ANY(${teamPhones}::text[]))
               OR EXISTS (SELECT 1 FROM builder_people bp WHERE bp.email = lower(btrim(u.email)))
               OR (u.external_id ~* '^voice_' AND u.external_id !~ '^voice_[a-z0-9-]+_v[0-9a-f]{24}$')
               THEN 'internal'
             WHEN u.metadata->>'createdManually' = 'true' OR u.metadata->>'openedBy' = 'visitor'
               OR u.external_id ~* '^(wa|voice)_' THEN 'demo'
             ELSE 'internal'
           END`;

// One row per (user, agent): a person on two agents is two rows in "all".
// $1 = builder agent slugs (lowercased), $2 = one slug or NULL, $3 = one user id or NULL,
// $4 = our team's phones (normalized).
const MEMBERS = `
  WITH conv AS (
    SELECT c.user_id, lower(a.url_slug) AS slug, COUNT(*)::int AS conversations,
           MAX(c.last_user_message_at) AS last_customer_at
      FROM conversations c
      JOIN agents a ON a.id = c.agent_id
     WHERE c.kind = 'user' AND c.metadata->>'kind' IN ('live', 'simulation') AND c.status <> 'deleted'
       AND c.user_id IS NOT NULL
       AND lower(a.url_slug) = ANY($1::text[])
       AND ($2::text IS NULL OR lower(a.url_slug) = $2)
       AND ($3::int IS NULL OR c.user_id = $3)
     GROUP BY c.user_id, lower(a.url_slug)
  ), member AS (
    SELECT user_id, slug FROM conv
    UNION
    SELECT u.id, lower(u.tenant) FROM users u
     WHERE lower(u.tenant) = ANY($1::text[])
       AND ($2::text IS NULL OR lower(u.tenant) = $2)
       AND ($3::int IS NULL OR u.id = $3)
  ), builder_trace AS (
    SELECT DISTINCT c.user_id FROM conversations c
     WHERE c.user_id IN (SELECT user_id FROM member)
       AND c.metadata->>'kind' IN ('builder-preview', 'simulation')
  ), classified AS (
    SELECT u.id, NULLIF(u.name, '') AS name, NULLIF(u.phone, '') AS phone, NULLIF(u.email, '') AS email,
           u.external_id, u.created_at, u.last_active_at,
           u.metadata->>'suspendedAt' AS suspended_at,
           u.metadata->>'autoSuspendAt' AS auto_suspend_at,
           m.slug, COALESCE(l.conversations, 0) AS conversations,
           GREATEST(u.last_active_at, l.last_customer_at) AS last_seen,
           (EXISTS (SELECT 1 FROM conversations c2 LEFT JOIN agents a2 ON a2.id = c2.agent_id
                     WHERE c2.user_id = u.id AND lower(COALESCE(a2.url_slug, '')) <> m.slug)
             OR (COALESCE(u.tenant, '') <> '' AND lower(u.tenant) <> m.slug)) AS shared,
           ${KIND_SQL('$4')} AS kind
      FROM member m
      JOIN users u ON u.id = m.user_id
      LEFT JOIN conv l ON l.user_id = m.user_id AND l.slug = m.slug
      LEFT JOIN builder_trace bt ON bt.user_id = u.id
     CROSS JOIN LATERAL (${PHONE_DIGITS}) ph
     WHERE (u.metadata->>'synthetic' IS NULL OR u.metadata->>'synthetic' = 'false')
  )
  SELECT * FROM (
    SELECT k.*, COUNT(*) OVER (PARTITION BY k.kind)::int AS kind_total,
           ROW_NUMBER() OVER (PARTITION BY k.kind ORDER BY k.last_seen DESC NULLS LAST, k.created_at DESC, k.id DESC) AS kind_rank
      FROM classified k
  ) ranked
   WHERE kind_rank <= ${MAX_USERS}
   ORDER BY last_seen DESC NULLS LAST, created_at DESC, id DESC`;

/** Every Builder agent, slug → name (the active version's name). */
async function agentNames() {
  const all = await manageAccess.agentsFor({ all: true, agentIds: [] });
  const map = new Map();
  for (const a of all) if (!map.has(a.slug.toLowerCase())) map.set(a.slug.toLowerCase(), a);
  return map;
}

/** Our team's phones (the WhatsApp page's list); none when it can't be read — the rest still sorts. */
async function teamPhones() {
  try {
    return (await whatsappTeam.getTeam()).phones;
  } catch (err) {
    console.warn('[manage] users: could not read the team phones:', err.message);
    return [];
  }
}

function shape(r, names) {
  const agent = names.get(r.slug);
  // Suspended by an admin, or by the auto-suspend time passing (#1002) —
  // decided as of now, the same helper the runtime enforces with.
  const s = suspensionOf({ suspendedAt: r.suspended_at, autoSuspendAt: r.auto_suspend_at });
  return {
    id: r.id,
    name: r.name || null,
    phone: r.phone || null,
    email: r.email || null,
    externalId: r.external_id || null,
    kind: KINDS.includes(r.kind) ? r.kind : 'internal',
    // Made by Add user (Admin / the management center): signs in at the
    // agent's /<slug>/go with their name and phone — their personal link.
    signsInAtGo: /^manual_/i.test(r.external_id || '') && !!r.name && !!r.phone,
    suspended: s.suspended,
    suspendedAt: s.suspendedAt,
    autoSuspendAt: s.autoSuspendAt,
    autoSuspended: s.auto,
    agentSlug: agent ? agent.slug : r.slug,
    agentName: agent ? agent.name : r.slug,
    conversations: Number(r.conversations) || 0,
    createdAt: iso(r.created_at),
    lastActiveAt: iso(r.last_seen),
    shared: !!r.shared,
  };
}

const noCounts = () => ({ real: 0, demo: 0, internal: 0 });

/**
 * The users of one agent (slug) or of every Builder agent (slug = null).
 * `users` = the real and demo ones, each kind its `limit` most recently
 * active (`truncated` = a kind has more); our team is in `identities`
 * (teamIdentities.js). `counts` are each kind's full number.
 * `team: false` = without our team at all (no identities, count 0): what a
 * manager of one agent gets, who may be a customer (#1118).
 * @returns {Promise<{ users: object[], identities: object[], counts: { real: number, demo: number, internal: number }, truncated: boolean, limit: number, checkedAt: string }>}
 */
async function listUsers({ slug = null, team = true } = {}) {
  const names = await agentNames();
  const one = slug ? String(slug).toLowerCase() : null;
  const empty = { users: [], identities: [], counts: noCounts(), truncated: false, limit: MAX_USERS, checkedAt: new Date().toISOString() };
  if (one && !names.has(one)) return empty;
  const [{ rows }, identities] = await Promise.all([
    teamPhones().then(phones => db.query(MEMBERS, [[...names.keys()], one, null, phones])),
    team ? teamIdentities.list({ slugs: [...names.keys()], slug: one }) : [],
  ]);
  const users = rows.map(r => shape(r, names)).filter(u => u.kind !== 'internal');
  const counts = noCounts();
  for (const r of rows) {
    const k = KINDS.includes(r.kind) ? r.kind : 'internal';
    if (k !== 'internal') counts[k] = Math.max(counts[k], Number(r.kind_total) || 0);
  }
  counts.internal = identities.length;
  return {
    users,
    identities,
    counts,
    truncated: KINDS.some(k => counts[k] > MAX_USERS),
    limit: MAX_USERS,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * One team identity with a page of ALL its conversations (every Builder agent,
 * or one), newest first — the rows of the conversations page. null = no such identity.
 * @param {{ slug?: string|null, side: string, email?: string|null, page?: number }} a
 */
async function identityPage({ slug = null, side, email = null, page = 1 }) {
  const names = await agentNames();
  const one = slug ? String(slug).toLowerCase() : null;
  if (one && !names.has(one)) return null;
  const who = await teamIdentities.one({ slugs: [...names.keys()], slug: one, side, email });
  if (!who) return null;
  const { ids, ...identity } = who;
  const n = Math.max(Number(page) || 1, 1);
  const list = await require('./conversationReader').listPage({ ids, builderOnly: true, limit: IDENTITY_PAGE, offset: (n - 1) * IDENTITY_PAGE });
  return {
    identity, total: list.total, page: n, pageSize: IDENTITY_PAGE, checkedAt: new Date().toISOString(),
    conversations: list.conversations.map(c => ({ ...c, status: null, problemIds: [] })),
  };
}

/** One user of one agent, or null when they are not a user of it. */
async function getUser({ slug, userId }) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const names = await agentNames();
  const one = String(slug).toLowerCase();
  if (!names.has(one)) return null;
  const { rows } = await db.query(MEMBERS, [[...names.keys()], one, id, await teamPhones()]);
  return rows[0] ? shape(rows[0], names) : null;
}

/** One user's customer-chat (and simulated) conversations on one agent, newest first (the user window). */
async function listConversations({ slug, userId }) {
  const { rows } = await db.query(
    `SELECT c.id, c.created_at, c.last_message_at, c.metadata->>'audience' AS audience,
            c.metadata->>'kind' = 'simulation' AS simulation,
            (SELECT COALESCE(NULLIF(cv.body->>'name', ''), cr.id)
               FROM builder_crews cr LEFT JOIN builder_crew_versions cv ON cv.id = cr.active_version_id
              WHERE cr.id = c.metadata->>'currentCrewId') AS phase,
            (SELECT COUNT(*)::int FROM messages m
              WHERE m.conversation_id = c.id AND m.role IN ('user', 'assistant') AND m.content <> '') AS message_count
       FROM conversations c
       JOIN agents a ON a.id = c.agent_id
      WHERE c.user_id = $1 AND lower(a.url_slug) = $2
        AND c.kind = 'user' AND c.metadata->>'kind' IN ('live', 'simulation') AND c.status <> 'deleted'
      ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
      LIMIT ${MAX_CONVERSATIONS}`,
    [Number(userId), String(slug).toLowerCase()],
  );
  return rows.map(c => ({
    id: c.id,
    startedAt: iso(c.created_at),
    lastActivityAt: iso(c.last_message_at),
    audience: c.audience === 'real' ? 'real' : 'test',
    simulation: !!c.simulation,
    phase: c.phase || null,
    messageCount: Number(c.message_count) || 0,
  }));
}

/** A refused action — the route turns it into its HTTP answer. */
class UserActionError extends Error {
  constructor(message, status, code) { super(message); this.name = 'UserActionError'; this.status = status; this.code = code; }
}

// Loaded on first action only: it pulls drizzle and the schema.
const admin = () => require('../../services/admin.service');
const customerDeletion = () => require('./customerDeletion');

async function actionable({ slug, userId }) {
  const user = await getUser({ slug, userId });
  if (!user) throw new UserActionError('No such user on this agent', 404, 'no_user');
  if (user.shared) throw new UserActionError('This user also belongs to other agents', 409, 'user_shared');
  return user;
}

/** Suspend / reactivate — admin.service `setSuspended` (#909). Returns the user as the page shows it. */
async function setSuspended({ slug, userId, suspended }) {
  const user = await actionable({ slug, userId });
  await admin().setSuspended(user.id, !!suspended);
  return getUser({ slug, userId: user.id });
}

/**
 * Add a user for one agent (#1002 phase 2) — admin.service `createUser`,
 * the operation Admin → Users → Add user runs for a Builder agent: tenant =
 * the agent's slug (so they are its user before their first conversation),
 * demo / user, `createdManually` — a demo user (#1067), unless the phone is
 * one of our team's. They sign in at the agent's `/<slug>/go` with this
 * name and phone (`signsInAtGo`). `autoSuspendHours` 24 / 48 / null —
 * suspended by itself that long after creation.
 */
async function createUser({ slug, name, phone, autoSuspendHours = null }) {
  const names = await agentNames();
  const agent = names.get(String(slug).toLowerCase());
  if (!agent) throw new UserActionError('No such agent', 404, 'no_agent');
  const n = String(name || '').trim();
  const ph = String(phone || '').trim();
  if (!n || !ph) throw new UserActionError('Name and phone are required', 400, 'bad_user');
  const hours = autoSuspendHours == null || autoSuspendHours === '' ? null : Number(autoSuspendHours);
  if (hours !== null && !AUTO_SUSPEND_HOURS.includes(hours)) {
    throw new UserActionError(`Auto-suspend must be ${AUTO_SUSPEND_HOURS.join(' or ')} hours, or off`, 400, 'bad_user');
  }
  let made;
  try {
    made = await admin().createUser({ name: n, phone: ph, tenant: agent.slug, subscription: 'demo', role: 'user', autoSuspendHours: hours, privateId: access.settings.enabled() });
  } catch (err) {
    if (/already exists/.test(err.message)) throw new UserActionError('This agent already has a user with this name and phone', 409, 'user_exists');
    throw err;
  }
  return getUser({ slug: agent.slug, userId: made.id });
}

/** Turn the user's auto-suspend off — admin.service `clearAutoSuspend` (#1002). */
async function clearAutoSuspend({ slug, userId }) {
  const user = await actionable({ slug, userId });
  if (user.suspended) throw new UserActionError('Already suspended — reactivate instead', 409, 'already_suspended');
  await admin().clearAutoSuspend(user.id);
  return getUser({ slug, userId: user.id });
}

/** Delete the user and everything about them — customerDeletion (#1029), which re-checks `shared` under its lock. */
async function deleteUser({ slug, userId, actor }) {
  const user = await actionable({ slug, userId });
  try {
    const r = await customerDeletion().deleteUser({ userId: user.id, agentSlug: slug, door: 'manage', actor, onlyAgent: true });
    return { deleted: true, userId: user.id, conversations: r.conversations };
  } catch (err) {
    if (err.name === 'DeletionError') throw new UserActionError(err.message, err.status, err.code);
    throw err;
  }
}

module.exports = {
  listUsers, identityPage, getUser, listConversations, setSuspended, deleteUser, createUser, clearAutoSuspend,
  UserActionError, MAX_USERS, MAX_CONVERSATIONS, KINDS,
  // The rule in SQL, for teamIdentities.js (which this file loads: read when used).
  _sql: { KIND_SQL, PHONE_SQL, PHONE_DIGITS },
};
