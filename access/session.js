/**
 * The sign-in token — one for the management center and the Builder.
 *
 * After Google vouches for someone (services/google-auth.service.js
 * `verify`, audience-checked), the server hands the browser this token and
 * the browser sends it back as `Authorization: Bearer …`. A cookie cannot
 * do it: the site (web.app) and the server (run.app) are different sites.
 *
 *   v2.<base64url(JSON payload)>.<base64url(HMAC-SHA256(secret, "v2." + payload))>
 *   payload = { e: email, n: name, p: picture, s: Google subject, h: Workspace
 *               domain (only when Google says the address is verified), iat, exp }
 *   v1 (before #1027) had no s / h. It stays valid for the management
 *   center, so nobody there was signed out; the Builder asks for a new one.
 *
 * The token proves WHO someone is, nothing more. What they may open is read
 * on every request: `manage_access` for the management center
 * (builder/services/manageAccess.js), `builder_access` + `builder_people`
 * for the Builder (access/people.js) — so revoking works at once although
 * the token lives 30 days.
 */

const { secret, hmac, same, b64url, fromB64url, _resetForTests } = require('./secret');

const SECRET_KEY = 'manage_session_secret';
const VERSIONS = ['v1', 'v2'];
const SESSION_DAYS = 30;

const mac = async body => b64url(hmac(await secret(SECRET_KEY), body));

/**
 * @param {{ email: string, name?: string, picture?: string|null, sub?: string|null,
 *           hd?: string|null }} who  — from a verified Google token
 * @returns {Promise<{ token: string, expiresAt: string }>}
 */
async function issue({ email, name, picture, sub, hd }) {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + SESSION_DAYS * 24 * 3600;
  const payload = b64url(JSON.stringify({
    e: email, n: name || email, p: picture || null, s: sub || null, h: hd || null, iat: now, exp,
  }));
  const body = `v2.${payload}`;
  return { token: `${body}.${await mac(body)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/**
 * @returns {Promise<{ email, name, picture, sub, hd, issuedAt: Date, version } | null>}
 *   null = missing, forged, malformed or expired.
 */
async function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !VERSIONS.includes(parts[0])) return null;
  const body = `${parts[0]}.${parts[1]}`;
  if (!same(await mac(body), parts[2])) return null;
  let p;
  try { p = JSON.parse(fromB64url(parts[1]).toString('utf8')); } catch { return null; }
  if (!p || typeof p.e !== 'string' || !p.e || typeof p.exp !== 'number') return null;
  if (p.exp * 1000 <= Date.now()) return null;
  return {
    email: p.e,
    name: p.n || p.e,
    picture: p.p || null,
    sub: p.s || null,
    hd: parts[0] === 'v2' ? (p.h || null) : null,
    issuedAt: new Date((Number(p.iat) || 0) * 1000),
    version: parts[0],
  };
}

/** The token from `Authorization: Bearer <token>`, or null. */
function fromRequest(req) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

module.exports = { issue, verify, fromRequest, SESSION_DAYS, SECRET_KEY, _resetForTests };
