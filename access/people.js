/**
 * Who may open the Builder, and who has (migration 076).
 *
 *   builder_access   the rule: a whole Workspace domain, or one named
 *                    address. `manage_access` is NOT read here — managing an
 *                    agent's customers never opens the Builder.
 *   builder_people   everyone who signed in, and the two switches on a
 *                    person: blocked, and "sign out everywhere".
 *
 * Both are cached for CACHE_MS per instance, so blocking someone or
 * removing a rule acts everywhere within that time.
 */

const db = require('../services/db.pg');
const policy = require('./policy');
const { deleteUnlessLast } = require('./lastRowGuard');

const CACHE_MS = 30 * 1000;
const DAY_MS = 24 * 3600 * 1000;

let rules = { at: 0, rows: [] };
const people = new Map(); // email → { at, row }

const clean = email => String(email ?? '').trim().toLowerCase();

async function accessRules() {
  if (Date.now() - rules.at < CACHE_MS) return rules.rows;
  const { rows } = await db.query('SELECT kind, value FROM builder_access');
  rules = { at: Date.now(), rows };
  return rows;
}

/**
 * Does a rule let this identity in?
 *
 * A domain rule needs both: the address is exactly `@<domain>` AND Google's
 * own `hd` claim names that Workspace. The address alone is not enough — a
 * personal Google account can be made with any address.
 */
async function allowedBy({ email, hd }) {
  const e = clean(email);
  if (!e || e.split('@').length !== 2) return false;
  return (await accessRules()).some(r => {
    if (r.kind === 'domain') return e.endsWith(`@${r.value}`) && clean(hd) === r.value;
    return r.kind === 'email' && e === r.value;
  });
}

async function person(email) {
  const e = clean(email);
  const hit = people.get(e);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
  const { rows } = await db.query(
    `SELECT email, name, hd, roster_name, last_signed_in_at, sessions_valid_after, blocked_at
       FROM builder_people WHERE email = $1`,
    [e],
  );
  const row = rows[0] || null;
  people.set(e, { at: Date.now(), row });
  return row;
}

/** Someone signed in and may open the Builder: remember them. */
async function recordSignIn({ email, sub, name, hd }) {
  const e = clean(email);
  await db.query(
    `INSERT INTO builder_people (email, google_sub, name, hd, last_signed_in_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (email) DO UPDATE
       SET google_sub = EXCLUDED.google_sub, name = EXCLUDED.name, hd = EXCLUDED.hd, last_signed_in_at = now()`,
    [e, sub || null, name || e, clean(hd) || null],
  );
  people.delete(e);
}

const seconds = d => Math.floor(new Date(d).getTime() / 1000);

/**
 * May this session open the Builder right now?
 * @returns {Promise<{ ok: true, person, expiresAt: Date } | { ok: false, code }>}
 *   code: 'not_allowed' (no rule for them) · 'blocked' · 'session_old' (sign in again)
 */
async function checkSession(who) {
  const row = await person(who.email);
  if (row && row.blocked_at) return { ok: false, code: 'blocked' };
  // A v1 token carries no Workspace: a sign-in with this version settles it.
  if (who.version === 'v1') return { ok: false, code: 'session_old' };
  if (!(await allowedBy(who))) return { ok: false, code: 'not_allowed' };
  const expiresAt = new Date(who.issuedAt.getTime() + policy.BUILDER_SESSION_DAYS * DAY_MS);
  if (expiresAt <= new Date()) return { ok: false, code: 'session_old' };
  // Whole seconds: a token's `iat` has no fraction. A token of the same
  // second as the sign-out is the old one.
  if (row && row.sessions_valid_after && seconds(who.issuedAt) <= seconds(row.sessions_valid_after)) {
    return { ok: false, code: 'session_old' };
  }
  return { ok: true, person: row, expiresAt };
}

/**
 * May this person's personal MCP link still act? Not blocked, still let in
 * by a rule, and they signed in lately — a leaver's link dies by itself.
 */
async function checkOwner(email) {
  const row = await person(email);
  if (!row || row.blocked_at || !row.last_signed_in_at) return null;
  if (Date.now() - new Date(row.last_signed_in_at).getTime() > policy.MCP_LINK_IDLE_DAYS * DAY_MS) return null;
  return (await allowedBy({ email: row.email, hd: row.hd })) ? row : null;
}

/** "Sign out everywhere": every token issued until now stops opening the Builder. */
async function signOutEverywhere(email) {
  const e = clean(email);
  await db.query('UPDATE builder_people SET sessions_valid_after = now() WHERE email = $1', [e]);
  people.delete(e);
}

/** Their name on the LYBI board: set by hand in `roster_name`, or the part before the @ when the board has it. */
function rosterNameOf(row, roster) {
  if (!row) return null;
  for (const wanted of [row.roster_name, clean(row.email).split('@')[0]]) {
    if (!wanted) continue;
    const hit = roster.find(n => clean(n) === clean(wanted));
    if (hit) return hit;
  }
  return null;
}

// ─── The management center's "צוות" page (builder/services/manageTeam.js) ──
// Reads here are never cached: the page shows what the table says now.
// Writes touch only `email` rules — a domain rule is changed by a migration
// or access-admin.js — and drop this instance's cache at once.

/** Every rule, domains first. */
async function listRules() {
  const { rows } = await db.query(
    `SELECT kind, value, note, granted_by, created_at FROM builder_access ORDER BY kind, value`,
  );
  return rows.map(r => ({
    kind: r.kind, value: r.value, note: r.note || null, grantedBy: r.granted_by || null,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
  }));
}

/** builder_people rows of these addresses (name, last sign-in), by address. */
async function peopleByEmail(emails) {
  const list = [...new Set((emails || []).map(clean).filter(Boolean))];
  if (!list.length) return new Map();
  const { rows } = await db.query(
    `SELECT email, name, last_signed_in_at, blocked_at FROM builder_people WHERE email = ANY($1::text[])`,
    [list],
  );
  return new Map(rows.map(r => [r.email, r]));
}

/** Let one address open the Builder (an `email` rule). Already there = nothing changes. */
async function grantEmail(email, { grantedBy = null, note = null } = {}) {
  await db.query(
    `INSERT INTO builder_access (kind, value, note, granted_by) VALUES ('email', $1, $2, $3)
     ON CONFLICT (kind, value) DO NOTHING`,
    [clean(email), note, grantedBy],
  );
  rules = { at: 0, rows: [] };
}

/**
 * Remove one address's `email` rule — never the last one (access/lastRowGuard.js:
 * two removals at once take turns, so they cannot leave none).
 * @returns {Promise<'removed' | 'none' | 'last'>}
 */
async function revokeEmail(email) {
  const e = clean(email);
  const rows = await deleteUnlessLast({
    lock: 'builder_access:email',
    sql: `DELETE FROM builder_access
           WHERE kind = 'email' AND value = $1
             AND (SELECT count(*) FROM builder_access WHERE kind = 'email') > 1
           RETURNING id`,
    params: [e],
  });
  rules = { at: 0, rows: [] };
  if (rows.length) return 'removed';
  const left = await db.query(`SELECT 1 FROM builder_access WHERE kind = 'email' AND value = $1`, [e]);
  return left.rows.length ? 'last' : 'none';
}

module.exports = {
  allowedBy, person, recordSignIn, checkSession, checkOwner, signOutEverywhere, rosterNameOf, clean,
  listRules, peopleByEmail, grantEmail, revokeEmail,
  _resetForTests: () => { rules = { at: 0, rows: [] }; people.clear(); },
};
