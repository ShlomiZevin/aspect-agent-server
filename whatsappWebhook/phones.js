/**
 * A customer's phone matched to an agent on one of our numbers (#1092 / #1095)
 * — one service under every door: the management center (manageRoute.js), the
 * Builder MCP (mcpRoute.js), and who answers an incoming message
 * (numbers.agentFor).
 *
 * The rule: on a number, a matched phone is answered by its agent; every
 * other phone by the number's own agent (numbers.js), as before. So several
 * agents work on one WhatsApp number. A phone has at most one agent per
 * number. A match whose agent is archived doesn't answer: the phone falls back
 * to the number's agent. Deleting an agent removes its matches (the table's
 * foreign key). Table: whatsapp_phone_agents (db/migrations/085).
 *
 * Phones are stored as Meta writes `from` (digits with the country code):
 * "050-1234567" and "+972 50 123 4567" are both 972501234567 (team.normalizePhone).
 */
const db = require('../services/db.pg');
const numbers = require('./numbers');
const { normalizePhone } = require('./team');

const MISSING = 'Matching phones to agents is not set up in this environment yet (migration 085 has not run).';
const MAX_PER_NUMBER = 500;
const iso = d => (d ? new Date(d).toISOString() : null);

async function q(text, params, client = db) {
  try {
    return (await client.query(text, params)).rows;
  } catch (err) {
    if (err && err.code === '42P01') throw new numbers.NumbersError(MISSING, 503, 'whatsapp_phones_missing');
    throw err;
  }
}

function phoneOf(raw) {
  const phone = normalizePhone(raw);
  if (!phone) throw new numbers.NumbersError(`Not a phone number: ${raw == null || raw === '' ? '(empty)' : String(raw)}`, 400, 'bad_phone');
  return phone;
}

const agentOut = a => (a ? { id: a.id, slug: a.slug, name: a.name, archived: !!a.archived_at } : null);

/**
 * Every number's matched phones, newest change first:
 * { "<phoneNumberId>": [{ phone, agent, contactName, updatedBy, updatedAt }] }.
 * contactName: the person's WhatsApp name, when they have written to us.
 * Before migration 085 → {} (nothing matched).
 */
async function list() {
  let rows;
  try {
    rows = (await db.query(
      `SELECT p.phone_number_id, p.phone, p.updated_by, p.updated_at, u.name AS contact_name,
              a.id, a.slug, a.archived_at, COALESCE(v.body->>'name', a.slug) AS name
         FROM whatsapp_phone_agents p
         JOIN builder_agents a ON a.id = p.agent_id
         LEFT JOIN builder_agent_versions v ON v.id = COALESCE(a.viewing_version_id, a.active_version_id)
         LEFT JOIN users u ON u.external_id = 'wa_' || p.phone
        ORDER BY p.updated_at DESC, p.phone`)).rows;
  } catch (err) {
    if (err && err.code === '42P01') return {};
    throw err;
  }
  const out = {};
  for (const r of rows) {
    (out[r.phone_number_id] = out[r.phone_number_id] || []).push({
      phone: r.phone, agent: agentOut(r), contactName: r.contact_name || null, updatedBy: r.updated_by || null, updatedAt: iso(r.updated_at),
    });
  }
  return out;
}

/** The agent matched to this phone on this number (not archived), or null. Never throws. */
async function agentFor(phoneNumberId, phone) {
  const p = normalizePhone(phone);
  if (!p || !phoneNumberId) return null;
  try {
    const [row] = (await db.query(
      `SELECT p.agent_id FROM whatsapp_phone_agents p JOIN builder_agents a ON a.id = p.agent_id
        WHERE p.phone_number_id = $1 AND p.phone = $2 AND a.archived_at IS NULL`, [String(phoneNumberId), p])).rows;
    return row ? row.agent_id : null;
  } catch (err) {
    if (err && err.code === '42P01') return null;
    throw err;
  }
}

/**
 * Match a phone to an agent on a number, or move it to another agent.
 * target: { agentId } or { agentSlug }.
 * → { changed, number, phone, from, to }
 */
async function setPhone(phoneNumberId, rawPhone, target, { actor = null } = {}) {
  const phone = phoneOf(rawPhone);
  const number = await numbers.numberAtMeta(phoneNumberId);
  const to = await numbers.resolveAgent(target || {});
  if (to.archived_at) throw new numbers.NumbersError(`${to.name} is archived; an archived agent can't answer WhatsApp.`, 400, 'agent_archived');
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const [cur] = await q(
      `SELECT p.agent_id, a.slug, a.archived_at, COALESCE(v.body->>'name', a.slug) AS name, a.id
         FROM whatsapp_phone_agents p
         JOIN builder_agents a ON a.id = p.agent_id
         LEFT JOIN builder_agent_versions v ON v.id = COALESCE(a.viewing_version_id, a.active_version_id)
        WHERE p.phone_number_id = $1 AND p.phone = $2 FOR UPDATE OF p`, [number.phoneNumberId, phone], client);
    if (!cur) {
      const [{ n }] = await q('SELECT count(*)::int AS n FROM whatsapp_phone_agents WHERE phone_number_id = $1', [number.phoneNumberId], client);
      if (n >= MAX_PER_NUMBER) throw new numbers.NumbersError(`At most ${MAX_PER_NUMBER} matched phones per number.`, 400, 'too_many');
    }
    const from = agentOut(cur);
    const toOut = agentOut(to);
    if (cur && cur.agent_id === to.id) {
      await client.query('ROLLBACK');
      return { changed: false, number, phone, from, to: toOut };
    }
    await q(
      `INSERT INTO whatsapp_phone_agents (phone_number_id, phone, agent_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (phone_number_id, phone) DO UPDATE SET agent_id = EXCLUDED.agent_id, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [number.phoneNumberId, phone, to.id, actor], client);
    await client.query('COMMIT');
    return { changed: true, number, phone, from, to: toOut };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Remove a phone's match: it goes back to the number's own agent.
 * → { removed, phoneNumberId, phone, from }
 */
async function removePhone(phoneNumberId, rawPhone) {
  const phone = phoneOf(rawPhone);
  const rows = await q(
    `DELETE FROM whatsapp_phone_agents p USING builder_agents a
      WHERE p.phone_number_id = $1 AND p.phone = $2 AND a.id = p.agent_id
      RETURNING a.id, a.slug, a.archived_at, a.slug AS name`, [String(phoneNumberId), phone]);
  if (!rows.length) return { removed: false, phoneNumberId: String(phoneNumberId), phone, from: null };
  const names = await numbers.agentNames([rows[0].id]);
  return { removed: true, phoneNumberId: String(phoneNumberId), phone, from: names.get(rows[0].id) || agentOut(rows[0]) };
}

module.exports = { MISSING, MAX_PER_NUMBER, list, agentFor, setPhone, removePhone };
