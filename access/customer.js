/**
 * A customer's proof of who they are (P3 of #1027).
 *
 *   A customer WITH an account (`/go`: name + phone, made by an admin) gets a
 *   token when they sign in (`POST /api/auth/login`) and sends it on every
 *   call. The page already keeps the name and phone they signed in with, so a
 *   page that has no token yet asks for one by itself; nobody types anything.
 *
 *   A visitor with NO account (/live, the embed, a partner's chat) is known by
 *   the random id their browser made: holding it is the proof, so it must be
 *   sent on every call — reading the history included.
 *
 * The rule is ONE: the conversation's owner is who is asking. Not the agent
 * in the address — renaming an agent leaves its conversations under the old
 * slug.
 *
 * Tokens are handed out as soon as the lock exists (report), so by the time
 * LYBI_ACCESS_CUSTOMER is turned on every page loaded since has one.
 */

const { sign, open } = require('./secret');
const settings = require('./settings');
const owner = require('../builder/services/conversationOwner');

const TOKEN_DAYS = 180;
const RECENT_MS = 24 * 3600 * 1000;

const issue = externalId => sign('cus', {
  u: String(externalId), exp: Math.floor(Date.now() / 1000) + TOKEN_DAYS * 24 * 3600,
});

/** The external id a request's customer token speaks for, or null. */
async function fromRequest(req) {
  const m = /^Bearer\s+(cus\.\S+)$/i.exec(String(req.headers.authorization || ''));
  const p = m && await open('cus', m[1]);
  return p && typeof p.u === 'string' ? p.u : null;
}

/** Did the request bring a customer token at all (valid or not)? A page loaded since has one. */
const hasToken = req => /^Bearer\s+cus\./i.test(String(req.headers.authorization || ''));

/** Someone with an account: their id alone proves nothing. */
const isNamed = user => owner.isAccountId(user.externalId) || !!user.phone || !!user.email;

/**
 * The /go tabs that were open since BEFORE pages had tokens, after the
 * switch: until LYBI_ACCESS_CUSTOMER_TABS_UNTIL they may go on writing in the
 * conversation they are in (used in the last 24 hours), and start one —
 * never read, rename or delete. Refreshing the page ends the exception.
 */
function oldTabMay(req, { starting, row }) {
  const until = settings.customerTabsUntil();
  if (!until || until <= new Date() || hasToken(req) || req.method !== 'POST') return false;
  if (starting) return true;
  const at = row.conversation.lastMessageAt || row.conversation.updatedAt;
  return /\/messages\/?$/i.test(req.path) && !!at && Date.now() - new Date(at).getTime() < RECENT_MS;
}

/**
 * May this outsider act on this conversation (or list / start their own)?
 * @param {{ claimed: string|null, claimedUser: object|null, row: {conversation, owner}|null, starting: boolean }} o
 * @returns {Promise<{ ok: true, userId?: number } | { ok: false, why: 'sign_in' | 'not_theirs' | 'account_gone' }>}
 */
async function check(req, { claimed, claimedUser, row, starting }) {
  const tokenId = await fromRequest(req);
  const user = row ? row.owner : claimedUser;
  // Nobody to compare with: a new visitor starting (or listing nothing yet).
  if (!row && !user) return { ok: true };
  if (!user) return { ok: false, why: 'not_theirs' };
  if (tokenId === user.externalId) return { ok: true, userId: user.id };
  if (!isNamed(user)) {
    return claimed && String(claimed) === user.externalId ? { ok: true, userId: user.id } : { ok: false, why: 'not_theirs' };
  }
  // A valid token of someone else: this is simply not their conversation.
  if (tokenId) return { ok: false, why: (await owner.findOwner(tokenId)) ? 'not_theirs' : 'account_gone' };
  if (String(claimed || '') === user.externalId && oldTabMay(req, { starting, row })) return { ok: true, userId: user.id };
  return { ok: false, why: 'sign_in' };
}

const REFRESH = {
  he: 'כדי להמשיך את השיחה צריך לרענן את הדף. השיחה נשמרה.',
  en: 'Please refresh the page to continue. Your conversation is saved.',
};

/**
 * A tab from before tokens sends a message outside its exception. It cannot
 * sign in by itself and would say "check your internet connection" to a
 * refusal, so it gets an answer it can show: the stream it expects, with one
 * sentence that tells the customer what to do.
 */
function answerOldTab(req, res) {
  const text = REFRESH[(req.body && req.body.lang) === 'en' ? 'en' : 'he'];
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  const send = (type, payload) => res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
  res.write(':ok\n\n');
  send('addon.error', { instanceId: null, error: { code: 'refresh_page', message: text } });
  send('done', { totalMs: 0 });
  res.end();
}

module.exports = { issue, fromRequest, hasToken, isNamed, check, answerOldTab, TOKEN_DAYS };
