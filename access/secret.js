/**
 * This environment's secrets for signing things we hand out, and the one
 * HMAC everything uses.
 *
 * Each secret is random, made on first use and kept in `provider_config` —
 * one per environment, by itself, with nothing to set up. provider_config's
 * admin API lists and edits only its whitelisted API-key names, so these
 * rows are never shown there.
 *
 *   manage_session_secret  the sign-in tokens (access/session.js). Deleting
 *                          the row signs everyone out.
 *   access_secret          MCP links, internal calls, file tickets, customer
 *                          tokens — each under its own purpose, so one kind
 *                          can never be replayed as another. Deleting the
 *                          row replaces every personal link.
 */

const crypto = require('crypto');
const db = require('../services/db.pg');

const ACCESS = 'access_secret';
const cache = new Map();

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * The secret under `key`, created on first use. Insert-then-read, so two
 * instances racing on the very first use agree on one secret.
 */
async function secret(key) {
  if (cache.has(key)) return cache.get(key);
  await db.query(
    `INSERT INTO provider_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
    [key, b64url(crypto.randomBytes(48))],
  );
  const { rows } = await db.query(`SELECT value FROM provider_config WHERE key = $1`, [key]);
  const value = rows[0] && rows[0].value;
  if (!value) throw new Error(`access: no secret "${key}"`);
  cache.set(key, value);
  return value;
}

const hmac = (key, body) => crypto.createHmac('sha256', key).update(body).digest();

/** Constant-time string comparison. */
function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** `<prefix>.<payload>.<mac>` — a short signed statement for one purpose. */
async function sign(prefix, payload) {
  const body = `${prefix}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${b64url(hmac(await secret(ACCESS), body))}`;
}

/** The payload, or null when missing, forged, of another purpose, or past `exp` (seconds). */
async function open(prefix, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  const body = `${parts[0]}.${parts[1]}`;
  if (!same(b64url(hmac(await secret(ACCESS), body)), parts[2])) return null;
  let p;
  try { p = JSON.parse(fromB64url(parts[1]).toString('utf8')); } catch { return null; }
  if (!p || typeof p !== 'object') return null;
  if (typeof p.exp === 'number' && p.exp * 1000 <= Date.now()) return null;
  return p;
}

module.exports = {
  secret, hmac, same, sign, open, b64url, fromB64url, ACCESS,
  _resetForTests: () => cache.clear(),
};
