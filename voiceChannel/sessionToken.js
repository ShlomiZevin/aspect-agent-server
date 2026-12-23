/**
 * A voice session = one visitor's live talk on one page, bound to ONE Lybi
 * conversation. It travels as a signed token: our session endpoint makes it,
 * hands it to the voice provider (ElevenLabs dynamic variable / LiveAvatar's
 * connector), and ElevenLabs brings it back to our Custom LLM endpoint inside
 * the system prompt or the extra body. Signed with VOICE_LLM_SECRET, so a
 * caller can't point a turn at someone else's conversation.
 *
 *   token = base64url(JSON payload) + "." + base64url(HMAC-SHA256)
 *   payload = { v: 1, page, slug, conversationId, owner, exp }
 */
const crypto = require('crypto');

const PREFIX = 'vs1.';

const b64u = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function mac(secret, body) {
  return crypto.createHmac('sha256', secret).update(body).digest();
}

/** → "vs1.<body>.<sig>" */
function sign(secret, { page, slug, conversationId, owner, ttlSeconds = 3 * 60 * 60, now = Date.now() }) {
  if (!secret) throw new Error('no secret to sign the voice session');
  const payload = { v: 1, page, slug, conversationId: Number(conversationId), owner: String(owner), exp: Math.floor(now / 1000) + ttlSeconds };
  const body = b64u(JSON.stringify(payload));
  return `${PREFIX}${body}.${b64u(mac(secret, body))}`;
}

/** → the payload, or null (bad shape, bad signature, expired). */
function verify(secret, token, now = Date.now()) {
  if (!secret || typeof token !== 'string' || !token.startsWith(PREFIX)) return null;
  const [body, sig] = token.slice(PREFIX.length).split('.');
  if (!body || !sig) return null;
  const want = mac(secret, body);
  const got = unb64u(sig);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let p;
  try { p = JSON.parse(unb64u(body).toString('utf8')); } catch { return null; }
  if (!p || p.v !== 1 || typeof p.exp !== 'number' || p.exp * 1000 < now) return null;
  if (!p.slug || !Number.isFinite(p.conversationId) || !p.owner) return null;
  return p;
}

/** The first token-shaped string in a text (the system prompt carries it as `voice_session: vs1....`). */
function findIn(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/vs1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  return m ? m[0] : null;
}

module.exports = { sign, verify, findIn, PREFIX };
