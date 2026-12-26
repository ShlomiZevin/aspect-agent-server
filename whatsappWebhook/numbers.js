/**
 * Which agent answers each WhatsApp number (#1037) — one service under every
 * door: the management center (manageRoute.js), the Builder MCP (mcpRoute.js),
 * and the webhook (who answers an incoming message).
 *
 * The rule: a number has at most one agent; an agent may hold several numbers.
 * No agent = the number sends the default reply. Taking a number away from an
 * agent that answers on it (switch or disconnect) needs `confirm: true`; without
 * it the answer is 409 `confirm_needed` with the warning to show — the same
 * warning wherever it is asked. Every change is a row in whatsapp_number_changes.
 * A customer's phone matched to another agent on the number (phones.js, #1092)
 * is answered by that agent instead — agentFor(phoneNumberId, phone) decides.
 */
const crypto = require('crypto');
const db = require('../services/db.pg');
const meta = require('./meta');

class NumbersError extends Error {
  constructor(message, status = 400, code = 'bad_request', extra = {}) {
    super(message);
    this.name = 'NumbersError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const MISSING = 'WhatsApp numbers are not set up in this environment yet (migration 083 has not run).';
const newId = () => `wnc_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
const iso = d => (d ? new Date(d).toISOString() : null);

async function q(text, params, client = db) {
  try {
    return (await client.query(text, params)).rows;
  } catch (err) {
    if (err && err.code === '42P01') throw new NumbersError(MISSING, 503, 'whatsapp_numbers_missing');
    throw err;
  }
}

// ─── Agents ────────────────────────────────────────────────────────

const AGENT_SQL = `SELECT a.id, a.slug, a.archived_at, COALESCE(v.body->>'name', a.slug) AS name
  FROM builder_agents a
  LEFT JOIN builder_agent_versions v ON v.id = COALESCE(a.viewing_version_id, a.active_version_id)`;

/** { agentId } or { agentSlug } → the agent; a slug that names several agents is refused. */
async function resolveAgent({ agentId = null, agentSlug = null }) {
  if (agentId) {
    const [a] = await q(`${AGENT_SQL} WHERE a.id = $1`, [String(agentId)]);
    if (!a) throw new NumbersError(`No agent with id "${agentId}".`, 404, 'agent_not_found');
    return a;
  }
  if (!agentSlug) throw new NumbersError('Say which agent: agentId or agent (its slug).', 400, 'agent_required');
  const rows = await q(`${AGENT_SQL} WHERE a.slug = $1`, [String(agentSlug)]);
  if (!rows.length) throw new NumbersError(`No agent with slug "${agentSlug}".`, 404, 'agent_not_found');
  if (rows.length > 1) {
    throw new NumbersError(`"${agentSlug}" names ${rows.length} agents (${rows.map(r => r.id).join(', ')}). Pass agentId.`, 409, 'agent_ambiguous');
  }
  return rows[0];
}

async function agentNames(ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return new Map();
  const rows = await q(`${AGENT_SQL} WHERE a.id = ANY($1::varchar[])`, [list]);
  return new Map(rows.map(r => [r.id, { id: r.id, slug: r.slug, name: r.name, archived: !!r.archived_at }]));
}

// ─── Meta's numbers (cached briefly) ───────────────────────────────

let cache = { at: 0, numbers: null };
const CACHE_MS = 60 * 1000;

async function metaNumbers({ fresh = false } = {}) {
  if (!fresh && cache.numbers && Date.now() - cache.at < CACHE_MS) return cache.numbers;
  const numbers = await meta.listNumbers();
  cache = { at: Date.now(), numbers };
  return numbers;
}

// ─── The warning — one wording for every door ──────────────────────

// A phone number inside Hebrew text reads backwards ("55-988-0607 972+")
// unless it is isolated left-to-right (U+2066 … U+2069).
const ltr = t => `\u2066${t}\u2069`;
const shown = (number, id) => ltr((number && number.displayPhone) || id);

function warningFor({ phone, from, to }) {
  if (to) {
    return {
      he: `המספר ${phone} מחובר היום ל-${from.name}. חיבור ל-${to.name} יעביר אליו את כל ההודעות החדשות במספר הזה, ו-${from.name} יפסיק לענות בוואטסאפ.`,
      en: `${phone} is connected to ${from.name} today. Connecting it to ${to.name} moves every new message on this number to ${to.name}, and ${from.name} stops answering on WhatsApp.`,
    };
  }
  return {
    he: `המספר ${phone} מחובר היום ל-${from.name}. ניתוק יפסיק את התשובות של ${from.name} בוואטסאפ, והמספר יחזור לשלוח את התשובה האוטומטית.`,
    en: `${phone} is connected to ${from.name} today. Disconnecting stops ${from.name} answering on WhatsApp; the number goes back to the default reply.`,
  };
}

// ─── Reading ───────────────────────────────────────────────────────

function changeOut(r, names) {
  const who = id => (id ? names.get(id) || { id, slug: null, name: id, archived: false } : null);
  return {
    id: r.id, phoneNumberId: r.phone_number_id, displayPhone: r.display_phone,
    from: who(r.from_agent_id), to: who(r.to_agent_id),
    changedBy: r.changed_by, via: r.via, changedAt: iso(r.changed_at),
  };
}

/**
 * The numbers as Meta has them, each with who answers it, + the latest changes.
 * Meta unreachable → the numbers we know from our own table, with metaError.
 */
async function listNumbers({ changesLimit = 20 } = {}) {
  let numbers = null;
  let metaError = null;
  let metaErrorCode = null;
  try {
    numbers = await metaNumbers();
  } catch (err) {
    metaError = err.message;
    metaErrorCode = err.code || 'meta_failed'; // whatsapp_not_configured | meta_refused | meta_failed
  }
  const links = await q('SELECT * FROM whatsapp_numbers');
  const changes = await q('SELECT * FROM whatsapp_number_changes ORDER BY changed_at DESC LIMIT $1', [changesLimit]);
  const byId = new Map(links.map(l => [l.phone_number_id, l]));
  if (!numbers) {
    numbers = links.map(l => ({ phoneNumberId: l.phone_number_id, displayPhone: l.display_phone, name: null, quality: null, limit: null, status: null, nameStatus: null }));
  }
  const names = await agentNames([...links.map(l => l.agent_id), ...changes.flatMap(c => [c.from_agent_id, c.to_agent_id])]);
  return {
    numbers: numbers.map(n => {
      const l = byId.get(n.phoneNumberId);
      const agent = l && l.agent_id ? names.get(l.agent_id) || { id: l.agent_id, slug: null, name: l.agent_id, archived: false } : null;
      return {
        ...n,
        agent,
        // An archived agent doesn't answer (agentFor skips it): the number sends the default reply.
        answeredBy: agent && !agent.archived ? 'agent' : 'default-reply',
        connectedBy: agent ? l.connected_by : null,
        connectedAt: agent ? iso(l.connected_at) : null,
      };
    }),
    changes: changes.map(c => changeOut(c, names)),
    metaError,
    metaErrorCode,
  };
}

/**
 * The agent that answers this phone on this number, or null (the default
 * reply). A phone matched to an agent on the number (phones.js, #1092) goes
 * to that agent; any other phone — or no phone given — to the number's own
 * agent. Never throws.
 */
async function agentFor(phoneNumberId, phone = null) {
  if (phone) {
    const matched = await require('./phones').agentFor(phoneNumberId, phone);
    if (matched) return matched;
  }
  try {
    const [row] = (await db.query(
      `SELECT n.agent_id FROM whatsapp_numbers n JOIN builder_agents a ON a.id = n.agent_id
        WHERE n.phone_number_id = $1 AND a.archived_at IS NULL`, [String(phoneNumberId)])).rows;
    return row ? row.agent_id : null;
  } catch (err) {
    if (err && err.code === '42P01') return null;
    throw err;
  }
}

// ─── Changing ──────────────────────────────────────────────────────

async function numberAtMeta(phoneNumberId) {
  let numbers;
  try {
    numbers = await metaNumbers({ fresh: true });
  } catch (err) {
    throw new NumbersError(`Can't check the number with Meta right now: ${err.message}`, 502, 'meta_unreachable');
  }
  const n = numbers.find(x => x.phoneNumberId === String(phoneNumberId));
  if (!n) {
    const known = numbers.map(x => `${x.displayPhone} (${x.phoneNumberId})`).join(', ') || 'none';
    throw new NumbersError(`No number "${phoneNumberId}" in this environment's WhatsApp account. Its numbers: ${known}.`, 404, 'number_not_found');
  }
  return n;
}

/**
 * Point a number at an agent (agent) or back to the default reply (agent = null).
 * @returns {{ changed: boolean, number, from, to }}
 */
async function setAgent(phoneNumberId, target, { actor = null, via, confirm = false } = {}) {
  const number = await numberAtMeta(phoneNumberId);
  const to = target ? await resolveAgent(target) : null;
  if (to && to.archived_at) throw new NumbersError(`${to.name} is archived; an archived agent can't answer WhatsApp.`, 400, 'agent_archived');
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const [cur] = await q('SELECT * FROM whatsapp_numbers WHERE phone_number_id = $1 FOR UPDATE', [number.phoneNumberId], client);
    const fromId = cur ? cur.agent_id : null;
    const toId = to ? to.id : null;
    const names = await agentNames([fromId]);
    const from = fromId ? names.get(fromId) || { id: fromId, slug: null, name: fromId } : null;
    const toOut = to ? { id: to.id, slug: to.slug, name: to.name } : null;
    if (fromId === toId) {
      await client.query('ROLLBACK');
      return { changed: false, number, from, to: toOut };
    }
    if (fromId && !confirm) {
      await client.query('ROLLBACK');
      throw new NumbersError('This takes the number away from the agent that answers on it. Confirm to go on.', 409, 'confirm_needed', {
        warning: warningFor({ phone: shown(number, number.phoneNumberId), from, to: toOut }),
        current: from,
        next: toOut,
      });
    }
    await q(
      `INSERT INTO whatsapp_numbers (phone_number_id, agent_id, display_phone, connected_by, connected_at, updated_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $2::varchar IS NULL THEN NULL ELSE now() END, now())
       ON CONFLICT (phone_number_id) DO UPDATE SET agent_id = EXCLUDED.agent_id, display_phone = EXCLUDED.display_phone,
         connected_by = EXCLUDED.connected_by, connected_at = EXCLUDED.connected_at, updated_at = now()`,
      [number.phoneNumberId, toId, number.displayPhone, actor], client);
    await q(
      `INSERT INTO whatsapp_number_changes (id, phone_number_id, display_phone, from_agent_id, to_agent_id, changed_by, via)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [newId(), number.phoneNumberId, number.displayPhone, fromId, toId, actor, via], client);
    await client.query('COMMIT');
    return { changed: true, number, from, to: toOut };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const connect = (phoneNumberId, agent, opts) => setAgent(phoneNumberId, agent, opts);
const disconnect = (phoneNumberId, opts) => setAgent(phoneNumberId, null, opts);

module.exports = {
  NumbersError, MISSING, listNumbers, agentFor, connect, disconnect, resolveAgent, agentNames, numberAtMeta, warningFor, newChangeId: newId,
  _resetCache: () => { cache = { at: 0, numbers: null }; },
};
