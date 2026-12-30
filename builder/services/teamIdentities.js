/**
 * Our team on the Users page (#1118): "אנחנו וסימולציות" lists, per team
 * member, up to TWO fixed identities — never one row per chat or simulation:
 *
 *   builder  their Builder identity: the test chats they opened in the
 *            Builder and the simulations they (or their AI) ran
 *   agent    their agent identity, one across every agent: their chats as a
 *            customer — on the site, WhatsApp or a voice page
 *
 * Read by manageUsers.listUsers (the page, the MCP); nothing is stored here.
 *
 * ── Whose conversation it is — first match wins ────────────────────
 *   simulation     metadata.simulation.by: the name of who ran it, matched to
 *                  a person by roster name, name, or the address before the @
 *   anything else  the account that talked:
 *     · users.metadata.teamEmail — stamped once, when a browser signed in to
 *       the Builder starts a conversation (access/runtimeGuard.js →
 *       conversationOwner.markTeamBrowser). It covers that browser's older
 *       conversations too;
 *     · the account's own email;
 *     · its phone, when the team phones say whose it is (whatsappWebhook/team.js).
 *   No match = "not attributed": one line per side. A browser from before the
 *   stamp stays there until it starts a new conversation.
 *
 * A person = anyone who has signed in to the Builder (builder_people). A
 * live conversation is the team's when manageUsers' kind of its account is
 * 'internal'; Builder chats and simulations always are.
 */

const db = require('../../services/db.pg');
const whatsappTeam = require('../../whatsappWebhook/team');
const { ACTIVITY_SQL } = require('./conversationReader');

const SIDES = ['builder', 'agent'];
const low = v => String(v ?? '').trim().toLowerCase();

/** Everyone who has signed in to the Builder: { email, name, roster }. */
async function people() {
  const { rows } = await db.query('SELECT email, name, roster_name FROM builder_people ORDER BY email');
  return rows.map(r => ({ email: r.email, name: (r.name || '').trim() || r.roster_name || r.email, roster: r.roster_name || null }));
}

/** A simulation's "by" → the person's address, or null (nobody, or more than one). */
function byName(list) {
  const map = new Map();
  const add = (key, email) => {
    if (!key) return;
    map.set(key, map.has(key) && map.get(key) !== email ? null : email);
  };
  // The name set by hand wins, then the full name and the address; a shared name matches nobody.
  for (const p of list) { add(low(p.name), p.email); add(low(p.email), p.email); add(low(p.email).split('@')[0], p.email); }
  for (const p of list) if (p.roster) map.set(low(p.roster), p.email);
  return by => map.get(low(by)) || null;
}

async function teamPhones() {
  try {
    return await whatsappTeam.getTeam();
  } catch (err) {
    console.warn('[manage] team identities: could not read the team phones:', err.message);
    return { phones: [], owners: {} };
  }
}

/** Every conversation of the team, with whose it is. @returns {Promise<Array<{ id, side, email: string|null, at }>>} */
async function conversationsOf({ slugs, slug = null }, list) {
  const { KIND_SQL, PHONE_SQL, PHONE_DIGITS } = require('./manageUsers')._sql;
  const team = await teamPhones();
  const { rows } = await db.query(
    `WITH team_conv AS (
       SELECT c.id, c.user_id, c.metadata->>'kind' AS surface, c.metadata->'simulation'->>'by' AS sim_by, ${ACTIVITY_SQL} AS at
         FROM conversations c JOIN agents a ON a.id = c.agent_id
        WHERE c.kind = 'user' AND c.metadata->>'kind' IN ('live', 'builder-preview', 'simulation') AND c.status <> 'deleted'
          AND lower(a.url_slug) = ANY($1::text[]) AND ($2::text IS NULL OR lower(a.url_slug) = $2)
     ), builder_trace AS (
       SELECT DISTINCT c.user_id FROM conversations c
        WHERE c.user_id IN (SELECT user_id FROM team_conv) AND c.metadata->>'kind' IN ('builder-preview', 'simulation')
     )
     SELECT t.id, t.surface, t.sim_by, t.at, u.metadata->>'teamEmail' AS team_email, lower(btrim(u.email)) AS email, ${PHONE_SQL} AS phone
       FROM team_conv t
       JOIN users u ON u.id = t.user_id
       LEFT JOIN builder_trace bt ON bt.user_id = u.id
      CROSS JOIN LATERAL (${PHONE_DIGITS}) ph
      WHERE (u.metadata->>'synthetic' IS NULL OR u.metadata->>'synthetic' = 'false')
        AND (t.surface <> 'live' OR ${KIND_SQL('$3')} = 'internal')`,
    [slugs, slug, team.phones],
  );
  const known = new Set(list.map(p => p.email));
  const ranBy = byName(list);
  const ours = e => (e && known.has(e) ? e : null);
  return rows.map(r => ({
    id: r.id,
    side: r.surface === 'live' ? 'agent' : 'builder',
    email: r.surface === 'simulation' ? ranBy(r.sim_by) : ours(low(r.team_email)) || ours(r.email) || ours((team.owners || {})[r.phone]),
    at: r.at ? new Date(r.at).toISOString() : null,
  }));
}

/**
 * The identities that have conversations, people first (by name, Builder
 * then agent), "not attributed" last.
 * @param {{ slugs: string[], slug: string|null }} scope  Builder agent slugs, lower case; one of them or null = all
 * @returns {Promise<Array<{ side: 'builder'|'agent', email: string|null, name: string|null, conversations: number, lastActiveAt: string|null }>>}
 */
async function list(scope) {
  const everyone = await people();
  const names = new Map(everyone.map(p => [p.email, p.name]));
  const out = new Map();
  for (const c of await conversationsOf(scope, everyone)) {
    const key = `${c.side}|${c.email || ''}`;
    const row = out.get(key) || { side: c.side, email: c.email, name: c.email ? names.get(c.email) : null, conversations: 0, lastActiveAt: null };
    row.conversations += 1;
    if (c.at && (!row.lastActiveAt || c.at > row.lastActiveAt)) row.lastActiveAt = c.at;
    out.set(key, row);
  }
  return [...out.values()].sort((a, b) => (!a.email - !b.email)
    || String(a.name || '').localeCompare(String(b.name || ''), 'he') || String(a.email || '').localeCompare(String(b.email || ''))
    || SIDES.indexOf(a.side) - SIDES.indexOf(b.side));
}

/**
 * One identity and the ids of all its conversations; null = no such side or person.
 * @param {{ slugs, slug, side: string, email: string|null }} a  email null = "not attributed"
 */
async function one({ slugs, slug, side, email }) {
  if (!SIDES.includes(side)) return null;
  const everyone = await people();
  const who = email ? everyone.find(p => p.email === low(email)) : null;
  if (email && !who) return null;
  const ids = (await conversationsOf({ slugs, slug }, everyone))
    .filter(c => c.side === side && c.email === (who ? who.email : null)).map(c => c.id);
  return { side, email: who ? who.email : null, name: who ? who.name : null, ids };
}

module.exports = { SIDES, people, list, one, _internal: { byName } };
