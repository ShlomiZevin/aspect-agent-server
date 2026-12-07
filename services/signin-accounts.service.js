/**
 * Sign-in accounts (allowed_emails): add one, set or clear its password, revoke it.
 *
 * Shared by the admin's account routes (auth/routes/google-auth.routes.js) and Aspect
 * Management 2, whose own users screen creates its people's logins on project `aspect`.
 * Only the hash is ever stored; a plaintext password is returned once, to be handed over.
 */
const { eq } = require('drizzle-orm');

const db = require('./db.pg');
const { allowedEmails } = require('../db/schema');
const passwords = require('./password.service');

class ValidationError extends Error {
  constructor(message) { super(message); this.name = 'ValidationError'; }
}

/** Never send a hash to a browser, not even to a super-admin. */
function strip(row) {
  const { passwordHash, ...rest } = row;
  return { ...rest, hasPassword: Boolean(passwordHash) };
}

async function findByEmail(email) {
  const [row] = await db.getDrizzle()
    .select().from(allowedEmails)
    .where(eq(allowedEmails.email, String(email ?? '').trim().toLowerCase()))
    .limit(1);
  return row || null;
}

async function findById(id) {
  const [row] = await db.getDrizzle()
    .select().from(allowedEmails)
    .where(eq(allowedEmails.id, Number(id)))
    .limit(1);
  return row || null;
}

/**
 * Adds an account, or — when the login already exists — adds this project to it and brings it
 * back if it was revoked (its password untouched). A password may be given, or generated.
 * @returns {{ allowed: object, password: string|null, created: boolean }}
 */
async function addAccount({ email, tenant, role, note, invitedBy, password, generatePassword }) {
  const clean = String(email ?? '').trim().toLowerCase();

  // Not a full RFC check — just enough to catch a typo before it becomes a
  // grant nobody can use and nobody notices is broken.
  // A customer's own user need not be an address — e.g. `thereforyou.aspect.com`
  // (task #113); it signs in with its password.
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
  const isUserName = /^[a-z0-9][a-z0-9._-]{2,63}$/.test(clean);
  if (!isEmail && !isUserName) {
    throw new ValidationError('Use an email address or a user name (letters, digits, dots, dashes)');
  }
  if (role && !['user', 'admin'].includes(role)) {
    throw new ValidationError('role must be user or admin');
  }

  const drizzle = db.getDrizzle();

  // One account per login. Adding a login that already exists adds this
  // project to it (and brings it back if it was revoked) — which is what
  // whoever typed it on this project's page meant.
  const existing = await findByEmail(clean);
  if (existing) {
    const tenants = existing.tenants === null || !tenant
      ? existing.tenants
      : Array.from(new Set([...existing.tenants, tenant]));
    const [revived] = await drizzle
      .update(allowedEmails)
      .set({ revokedAt: null, tenants, role: role || existing.role, note: note ?? existing.note })
      .where(eq(allowedEmails.id, existing.id))
      .returning();
    return { allowed: strip(revived), password: null, created: false };
  }

  // A password may be set at invite time, or generated so it can be read out
  // once and handed over. Either way only the hash is stored, so the plaintext
  // below is the only time anyone will see it.
  let passwordHash = null;
  let plaintext = null;
  if (password || generatePassword) {
    plaintext = password || passwords.generate();
    passwordHash = await passwords.hash(plaintext);
  }

  const [created] = await drizzle
    .insert(allowedEmails)
    .values({
      email: clean,
      tenants: tenant ? [tenant] : null,
      role: role || 'user',
      note: note || null,
      invitedBy: invitedBy || null,
      passwordHash,
      passwordSetAt: passwordHash ? new Date() : null,
    })
    .returning();

  return { allowed: strip(created), password: plaintext, created: true };
}

/**
 * Sets (given or generated) or clears one account's password.
 * @returns {{ allowed: object, password: string|null } | null} null when there is no such account.
 */
async function setAccountPassword(id, { clear = false, password } = {}) {
  const plaintext = clear ? null : (password || passwords.generate());
  const passwordHash = clear ? null : await passwords.hash(plaintext);

  const [updated] = await db.getDrizzle()
    .update(allowedEmails)
    .set({ passwordHash, passwordSetAt: passwordHash ? new Date() : null })
    .where(eq(allowedEmails.id, Number(id)))
    .returning();

  return updated ? { allowed: strip(updated), password: plaintext } : null;
}

/** Revoked, not deleted: who was given access and when is worth keeping. @returns the account, or null. */
async function revokeAccount(id) {
  const [revoked] = await db.getDrizzle()
    .update(allowedEmails)
    .set({ revokedAt: new Date() })
    .where(eq(allowedEmails.id, Number(id)))
    .returning();
  return revoked ? strip(revoked) : null;
}

module.exports = { addAccount, setAccountPassword, revokeAccount, findByEmail, findById, strip, ValidationError };
