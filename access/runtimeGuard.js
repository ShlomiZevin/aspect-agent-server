/**
 * The conversations of `/api/agents/:slug/conversations…` while the lock
 * exists — mounted in front of every router on that prefix (after the body
 * is read), so no handler has to check anything itself.
 *
 * Report and on:
 *   - the conversation is found first: gone → 404 `conversation_not_found`,
 *     as JSON, before any stream starts or anything is saved;
 *   - an account that no longer exists is never re-created: 404
 *     `account_not_found` (builder/services/conversationOwner.js);
 *   - req.conversation, req.conversationOwner and req.ownerRowId (the user
 *     the handlers act for).
 *
 * On, for an outsider (no Builder session, full service key or own call):
 *   - only live conversations: the Builder's test chats and simulations
 *     answer 401 `sign_in_required`;
 *   - only the published version: unsaved bodies, another crew or starting
 *     values are refused (an expired Builder session must sign in, not
 *     quietly run something else), and `version` is always 'published'.
 *
 * On + LYBI_ACCESS_CUSTOMER, for an outsider: the conversation's owner is who
 * is asking (customer.js). Before that switch, what it would refuse is logged.
 *
 * In report mode a failure here lets the request through, as it was before.
 */

const { safeError } = require('../services/safeError');
const settings = require('./settings');
const owner = require('../builder/services/conversationOwner');
const { isOutsider } = require('./index');
const customer = require('./customer');
const { report } = require('./gate');

const PATH = /^\/api\/agents\/([^/]+)\/conversations(?:\/([^/]+)(\/.*)?)?\/?$/i;
const OVERRIDES = ['overrideAgentBody', 'overrideCrewBody', 'overrideCrewBodies', 'overrideCrewId', 'seedMemory'];

// The empty lists are for a page loaded before this existed: its list calls
// read a 404's body as an answer.
const gone = res => res.status(404).json({ error: 'This conversation no longer exists.', code: 'conversation_not_found', messages: [] });
const customerSignIn = res => res.status(401).json({ error: 'Sign in first', code: 'customer_sign_in' });
const noAccount = res => res.status(404).json({ error: 'Account not found', code: 'account_not_found', messages: [], conversations: [] });
const signIn = res => res.status(401).json({ error: 'Sign in first', code: 'sign_in_required' });

/** Express 5's req.query is a getter that parses again on every read. */
function setQuery(req, patch) {
  const value = { ...req.query, ...patch };
  Object.defineProperty(req, 'query', { value, writable: true, configurable: true, enumerable: true });
}

async function guard(req, res, next) {
  const m = PATH.exec(`${req.baseUrl}${req.path}`);
  if (!m || req.method === 'OPTIONS') return next();
  const convId = m[2];
  const body = req.body && typeof req.body === 'object' ? req.body : null;
  const outsider = isOutsider(req);
  const starting = !convId && req.method === 'POST';
  let row = null;

  try {
    if (outsider) {
      if (body && OVERRIDES.some(k => body[k] != null && !(Array.isArray(body[k]) && !body[k].length))) return signIn(res);
      if (starting && body && body.source != null && body.source !== 'live') return signIn(res);
      if (!convId && req.method === 'GET') {
        if (req.query.source != null && req.query.source !== 'live') return signIn(res);
        setQuery(req, { source: 'live' });
      }
      if (body && req.method === 'POST') { body.version = 'published'; if (starting) body.source = 'live'; }
      if (req.query.version !== undefined) setQuery(req, { version: 'published' });
      else if (convId && /^\/(live-brain|profiler)\/?$/i.test(m[3] || '')) setQuery(req, { version: 'published' });
    }

    // An account that is gone comes before its conversations that went with it.
    const claimed = (body && body.ownerUserId) || req.query.ownerUserId || null;
    const claimedUser = claimed ? await owner.findOwner(claimed) : null;
    if (claimed && !claimedUser && owner.isAccountId(claimed)) return noAccount(res);

    if (convId) {
      row = await owner.findConversation(convId);
      if (!row) return gone(res);
      req.conversation = row.conversation;
      req.conversationOwner = row.owner;
      const kind = (row.conversation.metadata && row.conversation.metadata.kind) || null;
      if (kind !== 'live' || row.conversation.kind !== 'user') {
        if (outsider) return signIn(res);
        if (!settings.enforcing() && req.access && req.access.principal.kind === 'none') {
          report(req, req.access.rule, req.access.principal, `outsider on a ${kind || 'untagged'} conversation`);
        }
      }
    }

    if (claimed) {
      const staffEmail = starting && req.access && req.access.principal && req.access.principal.kind === 'builder' ? req.access.principal.email : null;
      if (claimedUser) {
        req.ownerRowId = claimedUser.id;
        owner.markTeamBrowser(claimedUser, staffEmail);
      } else if (starting) {
        let slug = m[1];
        try { slug = decodeURIComponent(slug); } catch { /* as it is */ }
        // The outside world cannot make users (and agent rows) for a name nobody built.
        if (outsider && !(await owner.agentExists(slug))) return res.status(404).json({ error: `No agent "${slug}"`, code: 'no_agent' });
        // Who opened it (#1067): anyone the gate knows (a Builder session, a
        // service key, our own server) is the team; nobody is a visitor.
        const openedBy = req.access && req.access.principal && req.access.principal.kind !== 'none' ? 'team' : 'visitor';
        const made = await owner.createAnonymousOwner(claimed, { openedBy });
        req.ownerRowId = made.id;
        owner.markTeamBrowser(made, staffEmail);
      } else if (convId) {
        // Nobody by that id, on a conversation that exists: a person of ours
        // acts as its owner; anyone else reads what a new visitor would read
        // (nothing — no user has id 0) and writes nothing.
        const staff = req.access && req.access.principal.kind !== 'none';
        if (staff && req.conversation.userId != null) req.ownerRowId = req.conversation.userId;
        else if (req.method === 'GET' || req.method === 'HEAD') req.ownerRowId = 0;
        else return noAccount(res);
      }
    }

    const stranger = outsider || (!settings.enforcing() && req.access && req.access.principal.kind === 'none'
      && (!row || (row.conversation.metadata && row.conversation.metadata.kind === 'live')));
    if (stranger) {
      const c = await customer.check(req, { claimed, claimedUser, row, starting });
      if (c.ok) {
        if (outsider && c.userId !== undefined) req.ownerRowId = c.userId;
      } else if (settings.customerEnforcing()) {
        if (c.why === 'account_gone') return noAccount(res);
        // Not saying whether it exists: the same answer as one that does not.
        if (c.why === 'not_theirs') return gone(res);
        if (!customer.hasToken(req) && req.method === 'POST' && /\/messages\/?$/i.test(m[3] || '')) return customer.answerOldTab(req, res);
        return customerSignIn(res);
      } else {
        report(req, req.access.rule, req.access.principal, `customer: ${c.why}`);
      }
    }
  } catch (err) {
    console.error('[access] conversation guard:', safeError(err));
    if (!settings.enforcing()) return next();
    res.set('Retry-After', '3');
    return res.status(503).json({ error: 'That did not work right now. Try again in a moment.', code: 'access_unavailable' });
  }
  next();
}

module.exports = guard;
