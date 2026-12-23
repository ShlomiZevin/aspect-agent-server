/**
 * The V1 chats' endpoints ('v1' in manifest.js) while the lock exists —
 * mounted in front of them all, after the body is read. They are open, and
 * they share their tables with the Builder's agents, so for an outsider (no
 * Builder session, full service key or own call):
 *
 *   - only the V1 agents of policy.js. The data agents write SQL, and where
 *     they have no database of their own (a Lybi server) that SQL runs on
 *     this one: an outsider could read every table through them;
 *   - a conversation, message or feedback of a Builder agent or of Alfred
 *     does not exist (404), by whatever id it is asked for;
 *   - a list of someone's conversations, and deleting them all, know only
 *     their V1 ones (req.v1Only);
 *   - a Builder agent's customer is never renamed to a phone number.
 *
 * Report: what it would refuse is logged, nothing else.
 */

const { eq, and, not } = require('drizzle-orm');
const db = require('../services/db.pg');
const { conversations, messages, messageFeedback } = require('../db/schema');
const { isV1, isV1Sql } = require('../services/v1Conversations');
const { safeError } = require('../services/safeError');
const settings = require('./settings');
const policy = require('./policy');
const { isOutsider } = require('./index');
const { report } = require('./gate');

const CONVERSATION = /^\/api\/conversation\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/i;
const MESSAGE = /^\/api\/messages\/([^/]+)\/feedback\/?$/i;
const FEEDBACK = /^\/api\/feedback\/([^/]+)\/?$/i;
const USER_LIST = /^\/api\/user\/(?:link-phone|[^/]+\/conversations)\/?$/i;
const FILL = /^\/api\/chat-attachments\/[^/]+\/fill\/?$/i;
const STREAM = /^\/api\/finance-assistant\/stream\/?$/i;
const OF_AGENT = /^\/api\/agents\/([^/]+)\//i;

const gone = why => ({ status: 404, why, body: { error: 'Conversation not found', code: 'conversation_not_found' } });
const signIn = why => ({ status: 401, why, body: { error: 'Sign in first', code: 'sign_in_required' } });

const CONV = { id: conversations.id, userId: conversations.userId, externalId: conversations.externalId, kind: conversations.kind, metadata: conversations.metadata };

/** What the guard reads; a battery with no database puts its own here. */
const find = {
  async conversation(externalId) {
    const [row] = await db.getDrizzle().select(CONV).from(conversations)
      .where(eq(conversations.externalId, externalId)).limit(1);
    return row || null;
  },
  async conversationOfMessage(id) {
    const [row] = await db.getDrizzle().select(CONV).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(eq(messages.id, id)).limit(1);
    return row || null;
  },
  async conversationOfFeedback(id) {
    const [row] = await db.getDrizzle().select(CONV).from(messageFeedback)
      .innerJoin(messages, eq(messages.id, messageFeedback.assistantMessageId))
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(eq(messageFeedback.id, id)).limit(1);
    return row || null;
  },
  async hasBuilderConversation(userId) {
    const [row] = await db.getDrizzle().select({ id: conversations.id }).from(conversations)
      .where(and(eq(conversations.userId, userId), not(isV1Sql()))).limit(1);
    return !!row;
  },
};

const decoded = s => { try { return decodeURIComponent(s); } catch { return s; } };
/** A row's number, only when it is nothing but a number (the handlers parseInt). */
const rowId = s => (/^[1-9]\d{0,8}$/.test(s) ? Number(s) : null);

/** Why an outsider does not get this — or null. */
async function refusal(req) {
  const { path } = req;
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  const agent = OF_AGENT.exec(path);
  if (STREAM.test(path) && !policy.V1_AGENTS.includes(body.agentName)) return signIn('not one of the V1 agents');
  if (agent && !policy.V1_AGENTS.includes(decoded(agent[1]))) return signIn('not one of the V1 agents');
  if (FILL.test(path) && body.sql) return signIn('SQL');

  const named = CONVERSATION.exec(path);
  const id = named ? decoded(named[1]) : body.conversationId;
  let conv = null;
  if (id !== undefined && id !== null && id !== '') {
    if (typeof id !== 'string') return gone('a conversation id that is not text');
    conv = await find.conversation(id);
    if (conv && !isV1(conv)) return gone('a Builder conversation');
  }

  const sub = named ? String(named[2] || '').toLowerCase() : '';
  const message = ['message', 'messages-from'].includes(sub) ? named[3] : (MESSAGE.exec(path) || [])[1];
  if (message !== undefined) {
    const n = rowId(message);
    const owner = n && await find.conversationOfMessage(n);
    if (!n || (owner && !isV1(owner))) return gone('a message of a Builder conversation');
    if (named && owner && (!conv || owner.id !== conv.id)) return gone('a message of another conversation');
  }

  const feedback = FEEDBACK.exec(path);
  if (feedback) {
    const n = rowId(feedback[1]);
    const owner = n && await find.conversationOfFeedback(n);
    if (!n || (owner && !isV1(owner))) return gone('feedback on a Builder conversation');
  }

  if (sub === 'link-phone' && conv && conv.userId && await find.hasBuilderConversation(conv.userId)) {
    return gone('a customer of a Builder agent');
  }
  return null;
}

async function guard(req, res, next) {
  const { rule, principal } = req.access || {};
  if (!rule || rule.access !== 'v1' || req.method === 'OPTIONS') return next();
  const outsider = isOutsider(req);
  if (!outsider && (settings.enforcing() || principal.kind !== 'none')) return next();
  try {
    const no = await refusal(req);
    if (!outsider) {
      if (no) report(req, rule, principal, `V1: ${no.why}`);
      return next();
    }
    if (no) return res.status(no.status).json(no.body);
    if (USER_LIST.test(req.path)) req.v1Only = true;
  } catch (err) {
    console.error('[access] V1 guard:', safeError(err));
    if (!outsider) return next();
    res.set('Retry-After', '3');
    return res.status(503).json({ error: 'That did not work right now. Try again in a moment.', code: 'access_unavailable' });
  }
  return next();
}

module.exports = guard;
module.exports.find = find;
