/**
 * Whose conversation it is — for the runtime routes while the access lock
 * exists (access/runtimeGuard.js calls this; with the lock off nothing does).
 *
 * The rule it keeps: the conversation is found first, and an account row is
 * made in exactly one place — starting a conversation, for a visitor with no
 * account. An open tab of a deleted customer used to re-create an empty row
 * under its old id, with the phone number inside (board #1029).
 */

const { eq } = require('drizzle-orm');
const db = require('../../services/db.pg');
const { conversations, users } = require('../../db/schema');

/**
 * Ids that belong to a real account: they are made when the account is
 * (Admin / management center, a Google or password sign-in, WhatsApp), never
 * by a visitor's browser.
 */
const ACCOUNT_ID = /^(manual|google|email|wa)_/i;

const isAccountId = externalId => ACCOUNT_ID.test(String(externalId || ''));

/** The conversation with its owner's row, or null. */
async function findConversation(convId) {
  const id = Number(convId);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) return null;
  const [row] = await db.getDrizzle()
    .select({ conversation: conversations, owner: users })
    .from(conversations)
    .leftJoin(users, eq(conversations.userId, users.id))
    .where(eq(conversations.id, id))
    .limit(1);
  return row || null;
}

/** The user with this external id, or null. Never creates. */
async function findOwner(externalId) {
  const [row] = await db.getDrizzle().select().from(users)
    .where(eq(users.externalId, String(externalId))).limit(1);
  return row || null;
}

/** Who opened an account with no name (#1067): someone of ours (a Builder session, our own server) or a visitor. */
const OPENED_BY = ['team', 'visitor'];

/**
 * A visitor with no account, starting a conversation. Refuses account ids.
 * `openedBy` ('team' | 'visitor') is kept in `metadata.openedBy`, once, at
 * creation: the only moment anyone can know whether the browser id is ours
 * (the management center's Users page sorts people by it — manageUsers.js).
 */
async function createAnonymousOwner(externalId, { openedBy = null } = {}) {
  if (isAccountId(externalId)) throw new Error('createAnonymousOwner: that id belongs to an account');
  const [made] = await db.getDrizzle().insert(users).values({
    externalId: String(externalId), role: 'user', source: 'web', subscription: 'demo',
    ...(OPENED_BY.includes(openedBy) ? { metadata: { openedBy } } : {}),
  }).onConflictDoNothing({ target: users.externalId }).returning();
  return made || findOwner(externalId);
}

/**
 * This browser is a team member's (#1118): it is signed in to the Builder and
 * starts a conversation. Kept once in `metadata.teamEmail`, only on a browser's
 * own id — never on an account (someone of ours may open a customer's).
 * Never throws and nobody waits for it.
 */
function markTeamBrowser(user, email) {
  if (!user || !email || !/^builder-owner-/.test(String(user.externalId || '')) || (user.metadata && user.metadata.teamEmail)) return;
  db.query(
    `UPDATE users SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('teamEmail', $2::text)
      WHERE id = $1 AND metadata->>'teamEmail' IS NULL`,
    [user.id, String(email).trim().toLowerCase()],
  ).catch(err => console.warn('[access] team browser not saved:', err.message));
}

/** Does this Builder agent exist? */
async function agentExists(slug) {
  const { rows } = await db.query('SELECT 1 FROM builder_agents WHERE slug = $1 LIMIT 1', [String(slug)]);
  return rows.length > 0;
}

module.exports = { isAccountId, findConversation, findOwner, createAnonymousOwner, markTeamBrowser, agentExists };
