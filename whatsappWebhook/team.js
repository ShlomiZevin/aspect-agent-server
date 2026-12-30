/**
 * Our team's WhatsApp phones (#1077) — the people who may send the hidden
 * reset command. One row in provider_config, key 'whatsapp':
 *
 *   { teamPhones: ['972501234567', …], teamPhoneOwners: { '972501234567': 'x@lybi.ai' }, updatedBy, updatedAt }
 *
 * teamPhoneOwners (#1118): whose phone it is, a Builder sign-in address —
 * optional, read by the Users page (builder/services/teamIdentities.js).
 *
 * Set from the management center's WhatsApp page and the Builder MCP; read
 * by the replier. Phones are stored as digits with the country code (what
 * Meta sends as `from`): "+972 50-123-4567" and "050-1234567" are both
 * 972501234567.
 *
 * The command: a message that is exactly RESET_COMMAND, from a team phone,
 * starts a fresh conversation for that phone with the number's agent. The
 * agent never sees it. From any other phone it is an ordinary message — the
 * agent knows nothing about it, so it has nothing to reveal.
 */
const db = require('../services/db.pg');

const KEY = 'whatsapp';
const RESET_COMMAND = '#reset';
const CACHE_MS = 30 * 1000;
const MAX_PHONES = 50;

class TeamError extends Error {
  constructor(message, status = 400, code = 'bad_request') {
    super(message);
    this.name = 'TeamError';
    this.status = status;
    this.code = code;
  }
}

/** A phone as Meta writes it (digits, country code). Israeli "05…" gets 972. null when it can't be one. */
function normalizePhone(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (/^0\d{8,9}$/.test(d)) d = `972${d.slice(1)}`;
  if (d.startsWith('00')) d = d.slice(2);
  return /^\d{8,15}$/.test(d) ? d : null;
}

let cache = { at: 0, value: null };

async function read() {
  const { rows } = await db.query('SELECT value FROM provider_config WHERE key = $1 LIMIT 1', [KEY]);
  let v = rows[0] ? rows[0].value : null;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  return v && typeof v === 'object' ? v : {};
}

/** { phones, updatedBy, updatedAt, command } */
async function getTeam({ fresh = false } = {}) {
  if (fresh || !cache.value || Date.now() - cache.at > CACHE_MS) {
    const v = await read();
    const phones = Array.isArray(v.teamPhones) ? v.teamPhones.map(normalizePhone).filter(Boolean) : [];
    const kept = v.teamPhoneOwners && typeof v.teamPhoneOwners === 'object' ? v.teamPhoneOwners : {};
    cache = {
      at: Date.now(),
      value: { phones, owners: Object.fromEntries(phones.filter(p => kept[p]).map(p => [p, kept[p]])), updatedBy: v.updatedBy || null, updatedAt: v.updatedAt || null },
    };
  }
  return { ...cache.value, command: RESET_COMMAND };
}

/** The addresses that never signed in to the Builder. */
async function notOnTheTeam(emails) {
  const { rows } = await db.query('SELECT email FROM builder_people WHERE email = ANY($1::text[])', [emails]);
  const known = new Set(rows.map(r => r.email));
  return [...new Set(emails)].filter(e => !known.has(e));
}

/**
 * Replace the list. Each entry is normalized; one that can't be a phone is refused (nothing saved).
 * `owners` { phone: address | null } changes whose the named phones are; the others stay as they are.
 */
async function setTeam(phones, { owners = null, actor = null } = {}) {
  if (!Array.isArray(phones)) throw new TeamError('phones must be a list of phone numbers.', 400, 'phones_required');
  if (phones.length > MAX_PHONES) throw new TeamError(`At most ${MAX_PHONES} phones.`, 400, 'too_many');
  const bad = phones.filter(p => !normalizePhone(p));
  if (bad.length) throw new TeamError(`Not a phone number: ${bad.map(String).join(', ')}`, 400, 'bad_phone');
  const list = [...new Set(phones.map(normalizePhone))];
  const current = await read();
  const whose = { ...(current.teamPhoneOwners || {}) };
  if (owners && typeof owners === 'object' && !Array.isArray(owners)) {
    for (const [p, email] of Object.entries(owners)) whose[normalizePhone(p) || p] = String(email || '').trim().toLowerCase() || null;
  }
  const teamPhoneOwners = Object.fromEntries(list.filter(p => whose[p]).map(p => [p, whose[p]]));
  const strangers = Object.values(owners || {}).length ? await notOnTheTeam(Object.values(teamPhoneOwners)) : [];
  if (strangers.length) throw new TeamError(`Nobody signs in to the Builder as ${strangers.join(', ')}.`, 400, 'bad_owner');
  const value = { ...current, teamPhones: list, teamPhoneOwners, updatedBy: actor, updatedAt: new Date().toISOString() };
  await db.query(
    `INSERT INTO provider_config (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [KEY, JSON.stringify(value)]);
  cache = { at: 0, value: null };
  return getTeam({ fresh: true });
}

/** Is this phone one of ours? Never throws (false when it can't tell). */
async function isTeam(phone) {
  try {
    const p = normalizePhone(phone);
    return !!p && (await getTeam()).phones.includes(p);
  } catch (err) {
    console.warn('[whatsapp] could not read the team phones:', err.message);
    return false;
  }
}

/** Is this text the reset command? Exact, ignoring case and surrounding spaces. */
const isResetCommand = text => String(text || '').trim().toLowerCase() === RESET_COMMAND;

module.exports = {
  RESET_COMMAND, TeamError, normalizePhone, getTeam, setTeam, isTeam, isResetCommand,
  _resetCache: () => { cache = { at: 0, value: null }; },
};
