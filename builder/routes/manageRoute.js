/**
 * The management center for non-technical users (task #985) — its API.
 * Client: `/lybi/manage/<slug>` and `/lybi/manage/all` (aspect-react-client/src/manage/;
 * the old `/manage/...` links redirect there).
 *
 * Signing in (open):
 *   GET  /api/manage/auth/config        { clientId } — the Google OAuth web client
 *   POST /api/manage/auth/google        { idToken } → { token, expiresAt, me }
 *        403 { code: 'no_access', email } when that address has no grant
 *
 * Everything else needs `Authorization: Bearer <token>` (401 code
 * 'signed_out' without a valid one) AND a grant in `manage_access` (403
 * code 'no_access'), re-read on every request:
 *   GET /api/manage/me
 *       { email, name, picture, all, agents: [{ slug, name, archived, test }] }
 *       (test = in a test domain, #1064: left out of the agent lists, still openable)
 *   GET /api/manage/agents/:slug/customer-problems?range=today|week  (or ?from=YYYY-MM-DD&to=YYYY-MM-DD)
 *       one agent's customer-chat problems of the period
 *       (403 'no_agent_access' if not theirs; 400 'bad_range' for a bad period)
 *   GET /api/manage/agents/:slug/conversations?range=… (or from/to)
 *       every customer conversation of the period, each with its status (#1001)
 *   GET /api/manage/agents/:slug/conversations/:id
 *       one customer conversation's basic facts + last messages (the "צפייה" window)
 *   GET /api/manage/agents/:slug/conversation-list?range=… (or from/to)[&q][&channel][&filter][&page]
 *       the conversations page (#1066): every Builder conversation whose last
 *       activity is in the period, newest first, 50 a page, each with its
 *       channel (whatsapp · web · voice · builder · simulation) and, for a
 *       customer conversation, its status; counts per channel; `filter` =
 *       a problems-page tile (act · ok · problems · slow · test)
 *   GET /api/manage/agents/:slug/conversations/:id/reader
 *       one conversation turn by turn: messages (each reply's wait; on
 *       WhatsApp each reply's delivery — sent / delivered / read / failed, #1100),
 *       add-on runs, profile, Profiler panels, its problems
 *   GET  /api/manage/agents/:slug/conversations/:id/whatsapp-templates
 *   POST /api/manage/agents/:slug/conversations/:id/whatsapp-templates { name, language, values }
 *       a WhatsApp conversation: the number's approved templates; send one on
 *       its own to the conversation's phone (#1101) — every-agent grant only
 *       (whatsappWebhook/sendTemplate.js)
 *   GET /api/manage/agents/:slug/runs/:runId    one add-on run in full
 *   GET /api/manage/conversation-list?…         every agent (every-agent grant only)
 *       (builder/services/manageConversations.js → conversationReader.js, Admin's engine)
 *   GET /api/manage/customer-problems?range=today|week (or from/to)[&agent=<slug>]
 *   GET /api/manage/conversations?range=… (or from/to)[&agent=<slug>]
 *       every agent — only for an every-agent grant (403 'not_all' otherwise)
 *   GET    /api/manage/agents/:slug/users               the agent's users, each of one kind: real / demo / internal (#1067)
 *          + `counts` per kind
 *   GET    /api/manage/agents/:slug/users/:id           one user + their customer (and simulated) conversations
 *   POST   /api/manage/agents/:slug/users               { name, phone, autoSuspendHours: 24|48|null } — add a user (#1002)
 *          (400 'bad_user', 409 'user_exists' — same name + phone on this agent)
 *   DELETE /api/manage/agents/:slug/users/:id/auto-suspend   turn the auto-suspend off (409 'already_suspended')
 *   POST   /api/manage/agents/:slug/users/:id/suspend        { suspended: bool }
 *   DELETE /api/manage/agents/:slug/users/:id
 *       (404 'no_user' if not a user of that agent; 409 'user_shared' when
 *       the person belongs to other agents too — the actions act on the person)
 *   GET    /api/manage/users[?agent=<slug>]             every agent's users (every-agent grant only)
 *   GET    /api/manage/agents/:slug/field-setup         every field's setup (#1022) + canEdit
 *   POST   /api/manage/agents/:slug/field-setup         { token, changes: [{ field, crewId, handling }] } — a new version
 *          (403 'read_only' without an every-agent grant; 409 'changed' when the agent changed since `token`)
 *   GET    /api/manage/team                      the "צוות" page: who opens the Builder, who manages every agent
 *   POST   /api/manage/team                      { email, builder: bool, manage: bool } — add a person
 *   PATCH  /api/manage/team/:email               { builder: bool } or { manage: bool } — one switch
 *   DELETE /api/manage/team/:email               both switches off (per-agent grants stay)
 *          every-agent grant only (403 'not_all'); each write answers with the whole list;
 *          refusals carry a Hebrew `error` the page shows: 400 'bad_email' | 'domain_not_email' |
 *          'nothing_chosen' | 'bad_change', 403 'own_switch', 404 'not_in_team',
 *          409 'last_builder' | 'last_manager' | 'person_exists' | 'builder_lock_off'
 *          (builder/services/manageTeam.js)
 *   GET    /api/manage/agents-overview           the "סוכנים" page (#1118): every agent — published version and
 *                                                when, WhatsApp numbers, demo users, other channels, last
 *                                                conversation; every-agent grant only (agentsOverview.js)
 *   GET    /api/manage/error-center              the "מרכז התקלות" page (#1046): every kind of error,
 *                                                where it shows, its alert setting, how often it happened;
 *                                                the failures by add-on and by trigger + stage, and
 *                                                the customers left without an answer (#1118)
 *   GET    /api/manage/error-center/kinds/:kind/cases   the cases behind a kind's count (#1065): every time
 *                                                it happened, newest first (at most 100) — agent,
 *                                                where, which part and why, handling status (400 'unknown_kind');
 *                                                :kind = no_reply → the unanswered customers (#1118)
 *   GET    /api/manage/error-center/addon-cases?agent=&addon=              one agent's add-on (#1118)
 *   GET    /api/manage/error-center/trigger-cases?agent=&trigger=&stage=   one agent's trigger at one stage
 *                                                (find | fire | send); 404 'no_cases'
 *          every error-center call: ?range=today|week|month (the default) or ?from=&to= (400 'bad_range')
 *   PUT    /api/manage/error-center/kinds/:kind  { recipients?: [email], minSeverity?: critical|high|medium|low|off }
 *   DELETE /api/manage/error-center/kinds/:kind  back to the default (high and up, to ERROR_ALERT_EMAIL)
 *          every-agent grant only (403 'not_all'); each answers with the whole overview;
 *          refusals: 400 'unknown_kind' | 'bad_severity' | 'bad_recipients' | 'empty_setting'
 *          (builder/services/errorCenterOverview.js, errorAlertSettings.js)
 *   GET /api/manage/retention; GET/PUT /api/manage/retention/agent?slug=|id=, POST …/agent/preview, POST …/agent/run
 *          data retention, per agent — retentionRoute.js (whoever may open the agent reads;
 *          an every-agent grant changes and runs it, 403 'read_only' otherwise)
 *   GET    /api/manage/agents/:slug/model-usage?range…[&crew&addon&model&view=runs|conversations&offset&limit]
 *   GET    /api/manage/agents/:slug/model-usage/conversation?id=<conversationId|unlinked>&range…
 *          "שימוש במודלים" (#1068) — Admin's LLM Usage report (llmUsageReport.js) on this period
 *   GET    /api/manage/model-usage?range…       every agent's calls / tokens / estimated cost (every-agent grant only)
 *   GET    /api/manage/billing?range… (or from/to)   "חיוב בפועל" (#1068 / #964): what OpenAI and Anthropic
 *          really charged (their Admin APIs) next to our estimate, UTC days — every-agent grant only
 *          (builder/services/modelSpend.js, providerSpend.js)
 *
 * Who is who: builder/services/manageSession.js (the token — identity only)
 * and builder/services/manageAccess.js (the grants). The problem words come
 * from builder/services/customerProblems.js — the MCP prints the same ones.
 */

const express = require('express');
const customerProblems = require('../services/customerProblems');
const manageAccess = require('../services/manageAccess');
const manageSession = require('../services/manageSession');
const manageConversation = require('../services/manageConversation');
const manageConversations = require('../services/manageConversations');
const conversationReader = require('../services/conversationReader');
const manageUsers = require('../services/manageUsers');
const fieldSetup = require('../services/fieldSetup');
const manageTeam = require('../services/manageTeam');
const errorAlertSettings = require('../services/errorAlertSettings');
const errorCenterOverview = require('../services/errorCenterOverview');
const agentsOverview = require('../services/agentsOverview');
const { safeError } = require('../../services/safeError');
const access = require('../../access');
const people = require('../../access/people');

// Loaded on first use: it pulls the Aspect sign-in stack (modules,
// conversations, insights) that nothing else here needs. We use only its
// Google-token check (audience = our OAuth client, verified email).
const googleAuth = () => require('../../services/google-auth.service');

const router = express.Router();

function fail(res, err, what) {
  if (err instanceof customerProblems.BadRangeError) return res.status(400).json({ error: err.message, code: err.code });
  console.error(`[manage] ${what} failed:`, err);
  res.status(500).json({ error: err.message });
}

// ─── Signing in ────────────────────────────────────────────────────

router.get('/auth/config', (_req, res) => {
  const g = googleAuth();
  res.json({ clientId: g.isConfigured() ? g.CLIENT_ID : '' });
});

router.post('/auth/google', async (req, res) => {
  let identity;
  try {
    identity = await googleAuth().verify(req.body && req.body.idToken);
  } catch (err) {
    if (err.name === 'AuthError') return res.status(err.code || 401).json({ error: err.message, code: 'google_failed' });
    return fail(res, err, 'Google sign-in');
  }
  try {
    const grants = await manageAccess.grantsFor(identity.email);
    if (!grants) {
      // Say which address it was, so a wrong Google account is obvious.
      return res.status(403).json({ error: 'No access for this address', code: 'no_access', email: identity.email });
    }
    // One sign-in for both: someone the Builder also lets in (#1027) is remembered there too.
    if (access.settings.enabled() && await people.allowedBy(identity)) await people.recordSignIn(identity);
    const { token, expiresAt } = await manageSession.issue(identity);
    res.json({ token, expiresAt, me: await meOf({ ...identity, ...grants }) });
  } catch (err) {
    fail(res, err, 'sign-in');
  }
});

// ─── The door: who, and may they ───────────────────────────────────

async function requireManageUser(req, res, next) {
  try {
    const who = await manageSession.verify(manageSession.fromRequest(req));
    if (!who) return res.status(401).json({ error: 'Sign in first', code: 'signed_out' });
    const grants = await manageAccess.grantsFor(who.email);
    if (!grants) return res.status(403).json({ error: 'No access for this address', code: 'no_access', email: who.email });
    req.manageUser = { ...who, ...grants };
    next();
  } catch (err) {
    fail(res, err, 'checking the session');
  }
}

async function requireAgentAccess(req, res, next) {
  try {
    const { exists, allowed } = await manageAccess.canOpen(req.manageUser, req.params.slug);
    // An every-agent person may learn that a slug does not exist; anyone
    // else gets the same answer for "not yours" and "no such agent".
    if (!exists && req.manageUser.all) return res.status(404).json({ error: `No agent "${req.params.slug}".`, code: 'no_agent' });
    if (!allowed) return res.status(403).json({ error: 'No access to this agent', code: 'no_agent_access' });
    next();
  } catch (err) {
    fail(res, err, 'checking agent access');
  }
}

function requireAll(req, res, next) {
  if (!req.manageUser.all) return res.status(403).json({ error: 'Every-agent view is for an every-agent grant', code: 'not_all' });
  next();
}

async function meOf(user) {
  const agents = await manageAccess.agentsFor(user);
  return {
    email: user.email,
    name: user.name || user.email,
    picture: user.picture || null,
    all: !!user.all,
    agents: agents.map(a => ({ slug: a.slug, name: a.name, archived: a.archived, test: a.test })),
  };
}

router.use(requireManageUser);

// Data retention — each agent's periods and the automatic deletion (retentionRoute.js).
router.use('/retention', require('./retentionRoute'));

router.get('/me', async (req, res) => {
  try {
    res.json(await meOf(req.manageUser));
  } catch (err) {
    fail(res, err, 'me');
  }
});

// ─── Pages ─────────────────────────────────────────────────────────

/** The period of a problems read: ?range=today|week, or ?from=&to= (Israel days, #1001). */
function periodOf(req) {
  const q = req.query;
  if (q.from || q.to) return { from: q.from ? String(q.from) : null, to: q.to ? String(q.to) : null };
  return { range: q.range === 'week' ? 'week' : 'today' };
}

router.get('/agents/:slug/customer-problems', requireAgentAccess, async (req, res) => {
  try {
    const slug = String(req.params.slug);
    const data = await customerProblems.listProblems({ slug, ...periodOf(req) });
    res.json({ scope: 'agent', agent: data.agents.find(a => a.slug === slug) || { slug, name: slug }, ...data });
  } catch (err) {
    fail(res, err, 'customer problems');
  }
});

router.get('/agents/:slug/conversations', requireAgentAccess, async (req, res) => {
  try {
    const slug = String(req.params.slug);
    res.json({ scope: 'agent', agentSlug: slug, ...(await customerProblems.listConversations({ slug, ...periodOf(req) })) });
  } catch (err) {
    fail(res, err, 'conversations');
  }
});

router.get('/agents/:slug/conversations/:id', requireAgentAccess, async (req, res) => {
  try {
    const conv = await manageConversation.getConversation({ slug: req.params.slug, conversationId: req.params.id });
    if (!conv) return res.status(404).json({ error: 'No such customer conversation on this agent', code: 'no_conversation' });
    res.json(conv);
  } catch (err) {
    fail(res, err, 'conversation');
  }
});

// ─── The conversations page (#1066) ────────────────────────────────
// Admin's conversation list and reader (builder/services/conversationReader.js)
// with each customer conversation's problems — builder/services/manageConversations.js.

const listQuery = req => ({
  period: periodOf(req),
  q: req.query.q ? String(req.query.q) : '',
  channel: req.query.channel ? String(req.query.channel) : null,
  filter: req.query.filter ? String(req.query.filter) : null,
  page: req.query.page,
});

router.get('/agents/:slug/conversation-list', requireAgentAccess, async (req, res) => {
  try {
    const slug = String(req.params.slug);
    res.json({ scope: 'agent', agentSlug: slug, ...(await manageConversations.listPage({ slug, ...listQuery(req) })) });
  } catch (err) {
    fail(res, err, 'conversation list');
  }
});

router.get('/agents/:slug/conversations/:id/reader', requireAgentAccess, async (req, res) => {
  try {
    const data = await manageConversations.readerOf({ slug: String(req.params.slug), conversationId: req.params.id });
    if (!data) return res.status(404).json({ error: 'No such conversation on this agent', code: 'no_conversation' });
    res.json(data);
  } catch (err) {
    fail(res, err, 'conversation reader');
  }
});

router.get('/agents/:slug/runs/:runId', requireAgentAccess, async (req, res) => {
  try {
    const run = await conversationReader.runOf({ slug: String(req.params.slug), runId: req.params.runId });
    if (!run) return res.status(404).json({ error: 'No such step on this agent', code: 'no_run' });
    res.json({ run });
  } catch (err) {
    fail(res, err, 'conversation step');
  }
});

// ─── Users (tasks #999, #982, #991) ────────────────────────────────
// builder/services/manageUsers.js: the agent's users, each of one kind —
// real / demo / internal (us and simulations), decided when read (#1067), never
// marked by hand. The actions reuse Admin's own
// operations (services/admin.service.js) and refuse a person who belongs
// to other agents too (409 user_shared) — suspend / delete act on the person.

function userFail(res, err, what) {
  if (err instanceof manageUsers.UserActionError) return res.status(err.status).json({ error: err.message, code: err.code });
  return fail(res, err, what);
}

// ─── Field setup (task #1022) ──────────────────────────────────────
// builder/services/fieldSetup.js — the Builder MCP's too. Whoever may open the
// agent reads it; only the Lybi team (an every-agent grant) changes it, and
// only what they saw: without the token of what was read there is no write.

function fieldSetupFail(res, err, what) {
  if (err instanceof fieldSetup.FieldSetupError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[manage] ${what} failed:`, safeError(err));
  return res.status(500).json({ error: `Could not ${what}` });
}

router.get('/agents/:slug/field-setup', requireAgentAccess, async (req, res) => {
  try {
    res.json({ ...(await fieldSetup.read({ slug: req.params.slug })), canEdit: !!req.manageUser.all });
  } catch (err) {
    fieldSetupFail(res, err, 'read the field setup');
  }
});

router.post('/agents/:slug/field-setup', requireAgentAccess, async (req, res) => {
  try {
    if (!req.manageUser.all) return res.status(403).json({ error: 'Read only', code: 'read_only' });
    const { token, changes } = req.body || {};
    if (typeof token !== 'string' || !token) return res.status(400).json({ error: 'The token of what was read is missing', code: 'bad_change' });
    const list = (Array.isArray(changes) ? changes : []).map(c => ({ field: c && c.field, crewId: (c && c.crewId) || null, handling: c && c.handling }));
    const out = await fieldSetup.change({
      slug: req.params.slug, changes: list, token,
      description: `Field setup, management center (${req.manageUser.name || req.manageUser.email})`,
    });
    res.json({ ...out, canEdit: true });
  } catch (err) {
    fieldSetupFail(res, err, 'change the field setup');
  }
});

router.get('/agents/:slug/users', requireAgentAccess, async (req, res) => {
  try {
    const slug = String(req.params.slug);
    const data = await manageUsers.listUsers({ slug, team: !!req.manageUser.all });
    res.json({ scope: 'agent', agentSlug: slug, ...data });
  } catch (err) {
    fail(res, err, 'users');
  }
});

// One team identity ("אנחנו וסימולציות", #1118) and all its conversations: ?side=builder|agent&email=&page= (no email = not attributed).
// Every-agent managers only: a manager of one agent may be a customer, and never gets our team's names, emails or chats as a list.
router.get('/agents/:slug/team-identity', requireAgentAccess, requireAll, async (req, res) => {
  try {
    const data = await manageUsers.identityPage({ slug: req.params.slug, side: String(req.query.side || ''), email: req.query.email ? String(req.query.email) : null, page: req.query.page });
    if (!data) return res.status(404).json({ error: 'No such team identity', code: 'no_identity' });
    res.json({ scope: 'agent', agentSlug: String(req.params.slug), ...data });
  } catch (err) {
    fail(res, err, 'team identity');
  }
});

router.get('/agents/:slug/users/:userId', requireAgentAccess, async (req, res) => {
  try {
    const user = await manageUsers.getUser({ slug: req.params.slug, userId: req.params.userId });
    if (!user || (user.kind === 'internal' && !req.manageUser.all)) return res.status(404).json({ error: 'No such user on this agent', code: 'no_user' });
    const conversations = await manageUsers.listConversations({ slug: req.params.slug, userId: user.id });
    res.json({ user, conversations, shownConversations: manageUsers.MAX_CONVERSATIONS });
  } catch (err) {
    fail(res, err, 'user');
  }
});

router.post('/agents/:slug/users', requireAgentAccess, async (req, res) => {
  try {
    const b = req.body || {};
    const user = await manageUsers.createUser({ slug: req.params.slug, name: b.name, phone: b.phone, autoSuspendHours: b.autoSuspendHours ?? null });
    res.status(201).json({ user });
  } catch (err) {
    userFail(res, err, 'add user');
  }
});

router.delete('/agents/:slug/users/:userId/auto-suspend', requireAgentAccess, async (req, res) => {
  try {
    const user = await manageUsers.clearAutoSuspend({ slug: req.params.slug, userId: req.params.userId });
    res.json({ user });
  } catch (err) {
    userFail(res, err, 'turn auto-suspend off');
  }
});

router.post('/agents/:slug/users/:userId/suspend', requireAgentAccess, async (req, res) => {
  try {
    const user = await manageUsers.setSuspended({ slug: req.params.slug, userId: req.params.userId, suspended: req.body?.suspended !== false });
    res.json({ user });
  } catch (err) {
    userFail(res, err, 'suspend user');
  }
});

router.delete('/agents/:slug/users/:userId', requireAgentAccess, async (req, res) => {
  try {
    res.json(await manageUsers.deleteUser({
      slug: req.params.slug, userId: req.params.userId, actor: require('../services/customerDeletion').actorOf(req),
    }));
  } catch (err) {
    userFail(res, err, 'delete user');
  }
});

router.get('/users', requireAll, async (req, res) => {
  try {
    const agent = req.query.agent ? String(req.query.agent) : null;
    const data = await manageUsers.listUsers({ slug: agent });
    res.json({ scope: 'all', agentSlug: null, filter: agent, ...data });
  } catch (err) {
    fail(res, err, 'all users');
  }
});

router.get('/team-identity', requireAll, async (req, res) => {
  try {
    const data = await manageUsers.identityPage({ slug: null, side: String(req.query.side || ''), email: req.query.email ? String(req.query.email) : null, page: req.query.page });
    if (!data) return res.status(404).json({ error: 'No such team identity', code: 'no_identity' });
    res.json({ scope: 'all', agentSlug: null, ...data });
  } catch (err) {
    fail(res, err, 'team identity');
  }
});

// ─── The team ("צוות") ──────────────────────────────────────────────
// builder/services/manageTeam.js: who may open the Builder (an `email` rule)
// and who manages every agent. Every-agent managers only, the same data in
// either scope; every write answers with the whole list again.

function teamFail(res, err, what) {
  if (err instanceof manageTeam.TeamError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[manage] ${what} failed:`, safeError(err));
  return res.status(500).json({ error: `Could not ${what}` });
}

router.get('/team', requireAll, async (req, res) => {
  try {
    res.json(await manageTeam.list());
  } catch (err) {
    teamFail(res, err, 'read the team');
  }
});

router.post('/team', requireAll, async (req, res) => {
  try {
    const b = req.body || {};
    res.status(201).json(await manageTeam.add({ email: b.email, builder: b.builder, manage: b.manage }, req.manageUser));
  } catch (err) {
    teamFail(res, err, 'add a person');
  }
});

router.patch('/team/:email', requireAll, async (req, res) => {
  try {
    res.json(await manageTeam.set(req.params.email, req.body || {}, req.manageUser));
  } catch (err) {
    teamFail(res, err, 'change a switch');
  }
});

router.delete('/team/:email', requireAll, async (req, res) => {
  try {
    res.json(await manageTeam.remove(req.params.email, req.manageUser));
  } catch (err) {
    teamFail(res, err, 'remove a person');
  }
});

// ─── The error center ("מרכז התקלות", #1046) ────────────────────────
// Every kind of error, where it shows, and per kind who gets the email and
// from which severity (builder/services/errorRegistry.js, errorAlertSettings.js).
// The setting is the environment's, the same in every scope: every-agent
// managers only. Every write answers with the whole overview again.

function alertFail(res, err, what) {
  if (err instanceof errorAlertSettings.AlertSettingsError || err instanceof customerProblems.BadRangeError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[manage] ${what} failed:`, safeError(err));
  return res.status(500).json({ error: `Could not ${what}` });
}

/** The error center's period (#1118): as periodOf, and ?range=month — the default. */
function errorPeriodOf(req) {
  const { range } = req.query;
  return req.query.from || req.query.to || range === 'today' || range === 'week' ? periodOf(req) : { range: 'month' };
}

router.get('/agents-overview', requireAll, async (_req, res) => {
  try {
    res.json(await agentsOverview.overview());
  } catch (err) {
    console.error('[manage] agents overview failed:', err.message);
    res.status(500).json({ error: 'Could not read the agents' });
  }
});

router.get('/error-center', requireAll, async (req, res) => {
  try {
    res.json(await errorCenterOverview.overview(errorPeriodOf(req)));
  } catch (err) {
    alertFail(res, err, 'read the error center');
  }
});

// The cases behind one kind's count (#1065) or "no_reply" (#1118), in the period — the window a click on a kind opens.
router.get('/error-center/kinds/:kind/cases', requireAll, async (req, res) => {
  try {
    const data = await errorCenterOverview.kindCases(String(req.params.kind), errorPeriodOf(req));
    if (!data) return res.status(400).json({ error: `Unknown kind "${req.params.kind}"`, code: 'unknown_kind' });
    res.json(data);
  } catch (err) {
    alertFail(res, err, 'read the cases');
  }
});

// The same for one agent's add-on, and for one agent's trigger at one stage (#1118).
router.get('/error-center/addon-cases', requireAll, async (req, res) => {
  try {
    const q = req.query;
    const data = await errorCenterOverview.addonCases({ agentSlug: q.agent ? String(q.agent) : null, instanceId: String(q.addon || '') }, errorPeriodOf(req));
    if (!data) return res.status(404).json({ error: 'No such add-on in this period', code: 'no_cases' });
    res.json(data);
  } catch (err) {
    alertFail(res, err, 'read the cases');
  }
});

router.get('/error-center/trigger-cases', requireAll, async (req, res) => {
  try {
    const q = req.query;
    const data = await errorCenterOverview.triggerCases({ agentSlug: q.agent ? String(q.agent) : null, triggerId: q.trigger ? String(q.trigger) : null, stage: String(q.stage || '') }, errorPeriodOf(req));
    if (!data) return res.status(404).json({ error: 'No such trigger in this period', code: 'no_cases' });
    res.json(data);
  } catch (err) {
    alertFail(res, err, 'read the cases');
  }
});

router.put('/error-center/kinds/:kind', requireAll, async (req, res) => {
  try {
    const b = req.body || {};
    await errorAlertSettings.set(req.params.kind, { recipients: b.recipients, minSeverity: b.minSeverity }, req.manageUser.email);
    res.json(await errorCenterOverview.overview(errorPeriodOf(req)));
  } catch (err) {
    alertFail(res, err, 'save the alert setting');
  }
});

router.delete('/error-center/kinds/:kind', requireAll, async (req, res) => {
  try {
    await errorAlertSettings.reset(req.params.kind);
    res.json(await errorCenterOverview.overview(errorPeriodOf(req)));
  } catch (err) {
    alertFail(res, err, 'reset the alert setting');
  }
});

router.get('/conversations', requireAll, async (req, res) => {
  try {
    const agent = req.query.agent ? String(req.query.agent) : null;
    res.json({ scope: 'all', agentSlug: null, filter: agent, ...(await customerProblems.listConversations({ slug: agent, ...periodOf(req) })) });
  } catch (err) {
    fail(res, err, 'all conversations');
  }
});

router.get('/conversation-list', requireAll, async (req, res) => {
  try {
    res.json({ scope: 'all', agentSlug: null, ...(await manageConversations.listPage({ slug: null, ...listQuery(req) })) });
  } catch (err) {
    fail(res, err, 'all conversation list');
  }
});

router.get('/customer-problems', requireAll, async (req, res) => {
  try {
    const agent = req.query.agent ? String(req.query.agent) : null;
    const [everyone, data] = await Promise.all([
      customerProblems.listProblems({ slug: null, ...periodOf(req) }),
      agent ? customerProblems.listProblems({ slug: agent, ...periodOf(req) }) : null,
    ]);
    const view = data || everyone;
    res.json({ scope: 'all', agent: null, filter: agent, ...view, agents: everyone.agents });
  } catch (err) {
    fail(res, err, 'all customer problems');
  }
});

// ─── Live data (#1058) — "מידע חי" ─────────────────────────────────
// What the agent knows right now, whether each source is healthy, and the
// runs. Read + "run now"; setting sources up is the Builder's (and the MCP's).
// Same service as the Builder: liveData/service.js + executor.js.

const liveData = require('../../liveData/service');
const liveDataExecutor = require('../../liveData/executor');

function liveFail(res, err, what) {
  if (err instanceof liveData.LiveDataError) return res.status(err.status).json({ error: err.message, code: err.code });
  return fail(res, err, what);
}

router.get('/agents/:slug/live-data', requireAgentAccess, async (req, res) => {
  try {
    const [{ agent, sources }, { runs }] = await Promise.all([
      liveData.listSources(req.params.slug),
      liveData.listRuns(req.params.slug, { limit: Number(req.query.limit) || 50 }),
    ]);
    res.json({ scope: 'agent', agent, sources, runs });
  } catch (err) {
    liveFail(res, err, 'live data');
  }
});

router.post('/agents/:slug/live-data/:key/run', requireAgentAccess, async (req, res) => {
  try {
    const { agent, row } = await liveData.getSource(req.params.slug, req.params.key);
    res.json(await liveDataExecutor.startRun(row, { trigger: 'manual', actor: req.manageUser.email, agentSlug: agent.slug }));
  } catch (err) {
    liveFail(res, err, 'live data run');
  }
});

/** One run with its log — only of an agent this person may open. */
router.get('/live-data/runs/:runId', async (req, res) => {
  try {
    const run = await liveData.getRun(req.params.runId);
    const { allowed } = await manageAccess.canOpen(req.manageUser, run.agentSlug);
    if (!allowed) return res.status(404).json({ error: `No live data run "${req.params.runId}".`, code: 'run_not_found' });
    res.json({ run });
  } catch (err) {
    liveFail(res, err, 'live data run');
  }
});

router.get('/live-data', requireAll, async (req, res) => {
  try {
    const [sources, runs] = await Promise.all([
      liveData.listAllSources(),
      liveData.listAllRuns({ limit: Number(req.query.limit) || 100 }),
    ]);
    res.json({ scope: 'all', sources, runs });
  } catch (err) {
    liveFail(res, err, 'all live data');
  }
});

// ─── WhatsApp (#1037) — which agent answers each number ────────────
// Every-agent only. The numbers are read live from Meta; the rule (one agent
// per number, confirm before taking a number from an agent) and its warning
// live in whatsappWebhook/numbers.js — the same for the Builder MCP.

const waNumbers = require('../../whatsappWebhook/numbers');
const waTeam = require('../../whatsappWebhook/team');
const teamIdentities = require('../services/teamIdentities');
const waTemplates = require('../../whatsappWebhook/templates');
const waPhones = require('../../whatsappWebhook/phones');
const waSend = require('../../whatsappWebhook/sendTemplate');

function waFail(res, err, what) {
  if (err instanceof waNumbers.NumbersError) {
    return res.status(err.status).json({
      error: err.message, code: err.code,
      ...(err.warning ? { warning: err.warning, current: err.current, next: err.next } : {}),
    });
  }
  return fail(res, err, what);
}

router.get('/whatsapp', requireAll, async (req, res) => {
  try {
    const [view, agents, team, templates, phones, people] = await Promise.all([
      waNumbers.listNumbers(), manageAccess.agentsFor(req.manageUser), waTeam.getTeam({ fresh: true }).catch(() => null),
      waTemplates.view().catch(() => null), waPhones.list(),
      teamIdentities.people().catch(() => []),
    ]);
    res.json({ ...view, team, people: people.map(({ email, name }) => ({ email, name })), templates, phones, agents: agents.filter(a => !a.archived).map(a => ({ id: a.id, slug: a.slug, name: a.name })) });
  } catch (err) {
    waFail(res, err, 'WhatsApp numbers');
  }
});

// Our team's phones — the only ones whose "#reset" starts a fresh conversation (#1077).
router.put('/whatsapp/team', requireAll, async (req, res) => {
  try {
    res.json(await waTeam.setTeam((req.body || {}).phones, { owners: (req.body || {}).owners || null, actor: req.manageUser.email }));
  } catch (err) {
    if (err instanceof waTeam.TeamError) return res.status(err.status).json({ error: err.message, code: err.code });
    fail(res, err, 'saving the team phones');
  }
});

// The templates a number may send when the customer hasn't written for over a day (#1094).
router.put('/whatsapp/numbers/:phoneNumberId/templates', requireAll, async (req, res) => {
  try {
    res.json(await waTemplates.setChoices(req.params.phoneNumberId, (req.body || {}).templates, { actor: req.manageUser.email }));
  } catch (err) {
    if (err instanceof waTemplates.TemplatesError) return res.status(err.status).json({ error: err.message, code: err.code });
    fail(res, err, 'saving the WhatsApp templates');
  }
});

// A customer's phone matched to an agent on a number (#1092): add or move (PUT), remove (DELETE).
router.put('/whatsapp/numbers/:phoneNumberId/phones', requireAll, async (req, res) => {
  try {
    const body = req.body || {};
    res.json(await waPhones.setPhone(req.params.phoneNumberId, body.phone, { agentId: body.agentId, agentSlug: body.agent },
      { actor: req.manageUser.email }));
  } catch (err) {
    waFail(res, err, 'matching a phone to an agent');
  }
});

router.delete('/whatsapp/numbers/:phoneNumberId/phones/:phone', requireAll, async (req, res) => {
  try {
    res.json(await waPhones.removePhone(req.params.phoneNumberId, req.params.phone));
  } catch (err) {
    waFail(res, err, 'removing a phone match');
  }
});

// A WhatsApp conversation: send one of the number's approved templates on its own (#1101).
function sendFail(res, err, what) {
  if (err instanceof waSend.SendError || err instanceof waTemplates.TemplatesError) {
    return res.status(err.status).json({ error: err.message, code: err.code, ...(err.detail ? { detail: err.detail } : {}) });
  }
  if (err && err.name === 'MetaError') return res.status(502).json({ error: err.message, code: err.code || 'meta_refused' });
  return fail(res, err, what);
}

router.get('/agents/:slug/conversations/:id/whatsapp-templates', requireAll, async (req, res) => {
  try {
    res.json(await waSend.options({ slug: String(req.params.slug), conversationId: req.params.id }));
  } catch (err) {
    sendFail(res, err, 'WhatsApp templates of a conversation');
  }
});

router.post('/agents/:slug/conversations/:id/whatsapp-templates', requireAll, async (req, res) => {
  try {
    const body = req.body || {};
    res.json(await waSend.send({
      slug: String(req.params.slug), conversationId: req.params.id,
      template: { name: body.name, language: body.language }, values: body.values, actor: req.manageUser.email,
    }));
  } catch (err) {
    sendFail(res, err, 'sending a WhatsApp template');
  }
});

router.post('/whatsapp/numbers/:phoneNumberId/connect', requireAll, async (req, res) => {
  try {
    const body = req.body || {};
    res.json(await waNumbers.connect(req.params.phoneNumberId, { agentId: body.agentId, agentSlug: body.agent },
      { actor: req.manageUser.email, via: 'manage', confirm: body.confirm === true }));
  } catch (err) {
    waFail(res, err, 'connecting a WhatsApp number');
  }
});

router.post('/whatsapp/numbers/:phoneNumberId/disconnect', requireAll, async (req, res) => {
  try {
    res.json(await waNumbers.disconnect(req.params.phoneNumberId,
      { actor: req.manageUser.email, via: 'manage', confirm: (req.body || {}).confirm === true }));
  } catch (err) {
    waFail(res, err, 'disconnecting a WhatsApp number');
  }
});

// ─── Model usage + billing (#1068 / #964) ──────────────────────────
// "שימוש במודלים": Admin's LLM Usage (#953) — the same report
// (builder/services/llmUsageReport.js), on the management center's period.
// "חיוב בפועל": what OpenAI / Anthropic really charged, next to our estimate
// (builder/services/modelSpend.js + providerSpend.js — the Admin keys stay on the server).

const llmUsage = require('../services/llmUsageReport');
const modelSpend = require('../services/modelSpend');

/**
 * The page's period as Israel days { from, to } — today, this week (the Israel
 * week, since Sunday — #1064) or ?from=&to=: customerProblems.periodDays, the
 * one place every page's period comes from. BadRangeError on a bad period.
 */
const daysOf = req => customerProblems.periodDays(periodOf(req));

/** llmUsageReport's period: 'today' or 'YYYY-MM-DD~YYYY-MM-DD' (Israel days). */
async function usagePeriodOf(req) {
  if (periodOf(req).range === 'today') return 'today';
  const { from, to } = await daysOf(req);
  return `${from}~${to}`;
}

const usageFilters = q => ({
  crew: q.crew != null && q.crew !== '' ? String(q.crew) : undefined,
  addon: q.addon ? String(q.addon) : undefined,
  model: q.model ? String(q.model) : undefined,
});

router.get('/agents/:slug/model-usage', requireAgentAccess, async (req, res) => {
  try {
    const out = await llmUsage.report({
      agentSlug: String(req.params.slug),
      period: await usagePeriodOf(req),
      ...usageFilters(req.query),
      view: req.query.view === 'conversations' ? 'conversations' : 'runs',
      offset: req.query.offset,
      limit: req.query.limit,
    });
    if (!out) return res.status(404).json({ error: `No agent "${req.params.slug}".`, code: 'no_agent' });
    res.json({ scope: 'agent', checkedAt: new Date().toISOString(), ...out });
  } catch (err) {
    fail(res, err, 'model usage');
  }
});

router.get('/agents/:slug/model-usage/conversation', requireAgentAccess, async (req, res) => {
  try {
    if (!req.query.id) return res.status(400).json({ error: 'Missing id', code: 'bad_request' });
    const out = await llmUsage.conversationDetail({
      agentSlug: String(req.params.slug),
      conversation: String(req.query.id),
      period: await usagePeriodOf(req),
      ...usageFilters(req.query),
    });
    if (!out) return res.status(404).json({ error: `No agent "${req.params.slug}".`, code: 'no_agent' });
    res.json(out);
  } catch (err) {
    fail(res, err, 'model usage conversation');
  }
});

router.get('/model-usage', requireAll, async (req, res) => {
  try {
    const agents = await manageAccess.agentsFor(req.manageUser);
    const out = await llmUsage.overview({ period: await usagePeriodOf(req), agents: agents.map(a => ({ slug: a.slug, name: a.name })) });
    res.json({ scope: 'all', checkedAt: new Date().toISOString(), ...out });
  } catch (err) {
    fail(res, err, 'all model usage');
  }
});

router.get('/billing', requireAll, async (req, res) => {
  try {
    const { from, to } = await daysOf(req);
    res.json(await modelSpend.report({ fromDay: from, toDay: to }));
  } catch (err) {
    if (err instanceof modelSpend.BadSpendPeriodError) return res.status(400).json({ error: err.message, code: err.code });
    fail(res, err, 'billing');
  }
});

module.exports = router;
