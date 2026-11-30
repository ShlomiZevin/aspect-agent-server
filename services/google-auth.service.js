/**
 * Sign-in: proving who someone is, deciding whether they may in, and handing
 * back the session the browser then holds.
 *
 * Two ways to prove it — Google or a login + password — and both need an
 * account added ahead of time for this project on the Access page (task #113:
 * Google used to be open registration; now it is sign-in only).
 * `toSession` is the one place that turns either proven identity into a
 * platform user, so anon-merge, history read-back and role handling cannot
 * drift apart between them.
 *
 * Nothing about the person is trusted from the request body: the email, the
 * name and the Google subject all come out of the verified ID token, because a
 * body field saying `email: shlomi@…` is a claim anyone can make.
 *
 * The module id stays `google-auth` (there are live `client_modules` rows under
 * that key) even though it now covers passwords too; user-facing copy says
 * "Sign-In".
 */
const { OAuth2Client } = require('google-auth-library');
const { eq, and, isNull, or, sql } = require('drizzle-orm');
const db = require('./db.pg');
const { users, allowedEmails } = require('../db/schema');
const moduleService = require('../modules/services/module.service');
const conversationService = require('./conversation.service');
const insightsStore = require('../insights/services/insights-store.service');
const passwords = require('./password.service');

const MODULE_ID = 'google-auth';
const CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || '';

// One shared refusal for every reason access is denied. "No such account" vs
// "wrong password" tells whoever is guessing which half they got right and
// turns the form into a way to enumerate who has access.
const DENIED = 'Incorrect login or password';

// A real scrypt hash of a value nothing will ever match, so the password check
// costs the same whether or not the account exists (see authenticateWithPassword).
const DUMMY_HASH = 'scrypt$16384$0000000000000000000000000000000000000000000000000000000000000000$'
  + '0'.repeat(128);

class AuthError extends Error {
  constructor(message, code = 401) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

// ── module policy ───────────────────────────────────────────────────────────

/**
 * How this agent's sign-in behaves, resolved in one place.
 *
 *   live     — the Sign-In module is switched on for this agent
 *   methods  — 'both' | 'google' | 'password'
 *   purpose  — 'gate'  the surface is closed until the person signs in
 *              'sync'  the surface stays open; signing in only ties the person's
 *                      history to an account so it follows them between devices.
 *
 * `purpose` changes only whether the chat is usable before sign-in, never who
 * may sign in: either way, Google and a password both need an account for
 * this project.
 *
 * @returns {Promise<{live:boolean, methods:'both'|'google'|'password', purpose:'gate'|'sync'}>}
 */
async function policyFor(tenant) {
  const state = tenant ? await moduleService.getForDataset(tenant, MODULE_ID) : null;
  const live = Boolean(state?.live);
  const settings = live ? (state.settings || {}) : {};
  return {
    live,
    methods: settings.methods || 'both',
    purpose: settings.purpose === 'sync' ? 'sync' : 'gate',
  };
}

/** @returns {boolean} whether the server can accept Google logins at all. */
function isConfigured() {
  return Boolean(CLIENT_ID);
}

function assertMethod(policy, method) {
  if (policy.methods !== 'both' && policy.methods !== method) {
    throw new AuthError(
      method === 'google'
        ? 'This client signs in with an email and password'
        : 'This client signs in with Google',
      403,
    );
  }
}

// ── identity ────────────────────────────────────────────────────────────────

let oauthClient = null;
function oauth() {
  if (!oauthClient) oauthClient = new OAuth2Client(CLIENT_ID);
  return oauthClient;
}

/**
 * Verifies a Google ID token and returns the identity Google vouches for.
 *
 * `audience` is passed so a token minted for some other application cannot be
 * replayed here — without it, any valid Google token would verify.
 */
async function verify(idToken) {
  if (!isConfigured()) throw new AuthError('Google sign-in is not configured on this server', 503);
  if (!idToken) throw new AuthError('Missing Google credential', 400);

  let payload;
  try {
    const ticket = await oauth().verifyIdToken({ idToken, audience: CLIENT_ID });
    payload = ticket.getPayload();
  } catch {
    // The library's message names the signature or the clock; neither is the
    // caller's business, and both read as "sign in again".
    throw new AuthError('Google sign-in could not be verified', 401);
  }

  if (!payload?.email) throw new AuthError('Google account has no email address', 401);
  if (payload.email_verified === false) {
    throw new AuthError('That Google account has an unverified email address', 403);
  }

  return {
    sub: payload.sub,
    email: String(payload.email).toLowerCase(),
    name: payload.name || payload.email,
    picture: payload.picture || null,
    // The Workspace the account belongs to — only when Google itself says the
    // address is verified. What the Builder's domain rule checks (access/people.js).
    hd: payload.email_verified === true && payload.hd ? String(payload.hd).toLowerCase() : null,
  };
}

/**
 * The invitation for this email on this agent, or null.
 *
 * This is what permits a sign-in at all, by either method, and the role it
 * carries is the role the person signs in as.
 *
 * One account per login, added ahead of time, opening the projects listed in
 * `tenants` — or every project when that is NULL (us, not a customer). One
 * password and one admin mark for all of them.
 */
async function grantFor(email, tenant) {
  const [grant] = await db.getDrizzle()
    .select()
    .from(allowedEmails)
    .where(and(
      eq(allowedEmails.email, email),
      isNull(allowedEmails.revokedAt),
      or(isNull(allowedEmails.tenants), sql`${tenant} = ANY(${allowedEmails.tenants})`),
    ))
    .limit(1);

  return grant || null;
}

// ── the two ways in ─────────────────────────────────────────────────────────

/**
 * Sign in with Google — sign-in only, NOT registration (task #113).
 *
 * The address needs a grant for this project (or a global one — us), exactly
 * like a password; without one it gets the same refusal. Until #113 Google was
 * open registration, which let any Gmail into any customer's Intelligence
 * Center. The user row keys on `google_<sub>`, not on the email: Google
 * subjects are stable and addresses are not, and someone who changes their
 * address should keep their history rather than arrive as a stranger.
 *
 * Works whether or not the Sign-In module is on for the project: the module's
 * `purpose` decides whether an agent's chat needs sign-in, not whether signing
 * in is possible — the Intelligence Center always needs it.
 */
async function signInWithGoogle(idToken, tenant) {
  const policy = await policyFor(tenant);
  assertMethod(policy, 'google');

  const identity = await verify(idToken);
  const grant = await grantFor(identity.email, tenant);
  if (!grant) throw new AuthError(DENIED, 403);

  const user = await upsertUser({
    externalId: `google_${identity.sub}`,
    email: identity.email,
    name: identity.name,
    role: grant.role,
    tenant,
  });

  return { user, via: 'google' };
}

/**
 * Sign in with an email and a password.
 *
 * Every failure answers identically, and the hash is verified even when there
 * is no grant (against DUMMY_HASH) so an unknown address takes the same time as
 * a known one — otherwise the instant reply for addresses nobody invited is the
 * same disclosure the shared message is avoiding.
 */
async function signInWithPassword(email, password, tenant) {
  const policy = await policyFor(tenant);
  assertMethod(policy, 'password');

  const clean = String(email ?? '').trim().toLowerCase();
  const grant = await grantFor(clean, tenant);
  const matches = await passwords.verify(password, grant?.passwordHash || DUMMY_HASH);

  if (!grant || !grant.passwordHash || !matches) throw new AuthError(DENIED, 403);

  const user = await upsertUser({
    externalId: `email_${clean}`, // no external subject to key on
    email: clean,
    name: grant.note || clean.split('@')[0],
    role: grant.role,
    tenant,
  });

  return { user, via: 'password' };
}

// ── from a proven identity to a session ─────────────────────────────────────

/**
 * Finds or creates the platform user behind a proven identity.
 *
 * Refreshed rather than left as first seen: a changed display name, email or
 * role otherwise stays stale on the board and in every comment attribution.
 */
async function upsertUser({ externalId, email, name, role, tenant }) {
  const drizzle = db.getDrizzle();

  const [existing] = await drizzle
    .select().from(users).where(eq(users.externalId, externalId)).limit(1);

  if (existing) {
    const [updated] = await drizzle
      .update(users)
      .set({ email, name, role, lastActiveAt: new Date(), updatedAt: new Date() })
      .where(eq(users.id, existing.id))
      .returning();
    return updated;
  }

  const [created] = await drizzle
    .insert(users)
    .values({ externalId, email, name, role, source: 'web', tenant, lastActiveAt: new Date() })
    .returning();

  return created;
}

/**
 * Turns an authenticated user into the session payload the browser stores.
 *
 * `userId` is the external id — what every surface already stores and sends
 * back. When the browser was anonymous and passes that `anonUserId`, what it
 * built while anonymous is re-parented onto this account first, so it is not
 * stranded on a session the person can no longer reach:
 *   - chat conversations (always — `attachAnonConversations`)
 *   - Aspect Intelligence reports, saved + history (only into an account with
 *     none of its own for this dataset — `attachAnonInsights`; `tenant` is the
 *     dataset id, so this only runs for an Intelligence sign-in)
 * A second device signing in as the same person has nothing anon to move and
 * simply reads the account's data back.
 *
 * None of these may fail the sign-in: the person is authenticated either way.
 */
async function toSession(user, via, { anonUserId = null, agentName = null, tenant = null } = {}) {
  if (anonUserId && anonUserId !== user.externalId) {
    try {
      await conversationService.attachAnonConversations(anonUserId, user.externalId, agentName);
    } catch (err) {
      console.error('[sign-in] attachAnonConversations:', err.message);
    }
    if (tenant) {
      try {
        await insightsStore.attachAnonInsights(anonUserId, user.externalId, tenant);
      } catch (err) {
        console.error('[sign-in] attachAnonInsights:', err.message);
      }
    }
  }

  let conversations = [];
  try {
    conversations = await conversationService.getUserConversations(user.externalId, agentName);
  } catch (err) {
    console.error('[sign-in] getUserConversations:', err.message);
  }

  return {
    userId: user.externalId,
    name: user.name,
    email: user.email,
    role: user.role,
    via,
    conversations,
  };
}

module.exports = {
  policyFor,
  isConfigured,
  verify,
  grantFor,
  signInWithGoogle,
  signInWithPassword,
  toSession,
  AuthError,
  CLIENT_ID,
  MODULE_ID,
};
