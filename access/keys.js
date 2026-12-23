/**
 * Keys (migration 076, `access_keys`).
 *
 *   mcp      a person's own MCP link: lybi_mcp_<id>_<mac>. The mac is derived
 *            from this environment's secret and the id, so the Builder can
 *            show the link again any time while the database holds no key at
 *            all. One live link per person; "replace" makes a new one and
 *            turns the old one off at once (nothing about keys is cached).
 *   service  for our own scripts and server-to-server copies:
 *            lybi_svc_<id>_<random>, stored as a hash, shown to nobody
 *            (scripts/access-key.js writes it straight into an env file).
 *            scope 'read' (what copying an agent reads) or 'full'.
 */

const crypto = require('crypto');
const db = require('../services/db.pg');
const { safeError } = require('../services/safeError');
const people = require('./people');
const { secret, hmac, same, ACCESS } = require('./secret');

const MCP_KEY = /^lybi_mcp_([a-z0-9]{12})_([0-9a-f]{40})$/;
const SERVICE_KEY = /^lybi_svc_([a-z0-9]{12})_([0-9a-f]{48})$/;
/** Either key anywhere inside a text. */
const KEY_IN_TEXT = /lybi_(?:mcp|svc)_[a-z0-9]{12}_[0-9a-f]{40,48}/i;
const TOUCH_MS = 60 * 1000;

const newId = () => crypto.randomBytes(6).toString('hex');
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const mcpMac = async id => hmac(await secret(ACCESS), `mcp-link:${id}`).toString('hex').slice(0, 40);
const mcpKey = async id => `lybi_mcp_${id}_${await mcpMac(id)}`;

const touched = new Map(); // id → ms
/** Remember the last use, at most once a minute per key and instance; never waited for. */
function touch(id) {
  const now = Date.now();
  if (now - (touched.get(id) || 0) < TOUCH_MS) return;
  touched.set(id, now);
  db.query('UPDATE access_keys SET last_used_at = now() WHERE id = $1', [id])
    .catch(err => console.warn('[access] last_used_at:', safeError(err)));
}

/** A person's live link, or null. */
async function myLink(email) {
  const { rows } = await db.query(
    `SELECT id, created_at, last_used_at FROM access_keys
      WHERE kind = 'mcp' AND email = $1 AND revoked_at IS NULL`,
    [people.clean(email)],
  );
  if (!rows[0]) return null;
  return { keyId: rows[0].id, key: await mcpKey(rows[0].id), createdAt: rows[0].created_at, lastUsedAt: rows[0].last_used_at };
}

/** The person's link, made on first ask. Safe against two clicks at once. */
async function ensureLink(email) {
  const have = await myLink(email);
  if (have) return have;
  await db.query(
    `INSERT INTO access_keys (id, kind, scope, email) VALUES ($1, 'mcp', 'mcp', $2)
     ON CONFLICT (email) WHERE kind = 'mcp' AND revoked_at IS NULL DO NOTHING`,
    [newId(), people.clean(email)],
  );
  return myLink(email);
}

/** Turn the person's link off; returns true when there was one. */
async function revokeLink(email, by) {
  const { rowCount } = await db.query(
    `UPDATE access_keys SET revoked_at = now(), revoked_by = $2
      WHERE kind = 'mcp' AND email = $1 AND revoked_at IS NULL`,
    [people.clean(email), by || null],
  );
  return rowCount > 0;
}

async function replaceLink(email, by) {
  await revokeLink(email, by);
  return ensureLink(email);
}

/** Whose link this is — { keyId, person } — or null (unknown, replaced, or its person is out). */
async function verifyMcp(key) {
  const m = MCP_KEY.exec(String(key || ''));
  if (!m || !same(await mcpMac(m[1]), m[2])) return null;
  const { rows } = await db.query(
    `SELECT email FROM access_keys WHERE id = $1 AND kind = 'mcp' AND revoked_at IS NULL`, [m[1]],
  );
  if (!rows[0]) return null;
  const person = await people.checkOwner(rows[0].email);
  if (!person) return null;
  touch(m[1]);
  return { keyId: m[1], person };
}

/** A new service key. The caller must store it: it cannot be read back. */
async function createServiceKey({ label, scope = 'full', by = null }, query = (sql, p) => db.query(sql, p)) {
  if (!['read', 'full'].includes(scope)) throw new Error('scope is "read" or "full"');
  if (!String(label || '').trim()) throw new Error('a service key needs a label');
  const id = newId();
  const key = `lybi_svc_${id}_${crypto.randomBytes(24).toString('hex')}`;
  await query(
    `INSERT INTO access_keys (id, kind, scope, label, key_hash, created_by) VALUES ($1, 'service', $2, $3, $4, $5)`,
    [id, scope, String(label).trim(), sha256(key), by],
  );
  return { id, key };
}

/** { keyId, label, scope } or null. */
async function verifyService(key) {
  const m = SERVICE_KEY.exec(String(key || ''));
  if (!m) return null;
  const { rows } = await db.query(
    `SELECT label, scope, key_hash FROM access_keys WHERE id = $1 AND kind = 'service' AND revoked_at IS NULL`, [m[1]],
  );
  if (!rows[0] || !same(rows[0].key_hash, sha256(key))) return null;
  touch(m[1]);
  return { keyId: m[1], label: rows[0].label, scope: rows[0].scope };
}

module.exports = {
  myLink, ensureLink, revokeLink, replaceLink, verifyMcp, createServiceKey, verifyService,
  MCP_KEY, SERVICE_KEY, KEY_IN_TEXT,
};
