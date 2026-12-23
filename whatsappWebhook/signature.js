/**
 * Meta's two checks on the webhook (#1037).
 *
 *   verifyChallenge  GET: hub.mode=subscribe + hub.verify_token must equal
 *                    WHATSAPP_VERIFY_TOKEN → answer hub.challenge.
 *   checkSignature   POST: X-Hub-Signature-256 = "sha256=" + HMAC-SHA256 of
 *                    the RAW body with the app secret (WHATSAPP_APP_SECRET).
 *
 * Both fail closed: no token / no secret configured → nothing passes.
 */
const crypto = require('crypto');

function sameText(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** @returns {{ ok: true, challenge: string } | { ok: false, why: string }} */
function verifyChallenge(query, token = process.env.WHATSAPP_VERIFY_TOKEN) {
  if (!token) return { ok: false, why: 'WHATSAPP_VERIFY_TOKEN is not set on this server' };
  if (query['hub.mode'] !== 'subscribe') return { ok: false, why: 'hub.mode is not "subscribe"' };
  if (!query['hub.verify_token'] || !sameText(query['hub.verify_token'], token)) return { ok: false, why: 'wrong verify token' };
  if (typeof query['hub.challenge'] !== 'string' || !query['hub.challenge']) return { ok: false, why: 'no hub.challenge' };
  return { ok: true, challenge: query['hub.challenge'] };
}

/** @returns {{ ok: true } | { ok: false, status: number, why: string }} */
function checkSignature(rawBody, header, secret = process.env.WHATSAPP_APP_SECRET) {
  if (!secret) return { ok: false, status: 503, why: 'WHATSAPP_APP_SECRET is not set on this server' };
  if (!Buffer.isBuffer(rawBody)) return { ok: false, status: 400, why: 'no body' };
  const m = /^sha256=([0-9a-f]{64})$/i.exec(String(header || '').trim());
  if (!m) return { ok: false, status: 401, why: 'missing or malformed X-Hub-Signature-256' };
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(m[1], 'hex');
  if (!crypto.timingSafeEqual(expected, given)) return { ok: false, status: 401, why: 'signature does not match' };
  return { ok: true };
}

module.exports = { verifyChallenge, checkSignature };
