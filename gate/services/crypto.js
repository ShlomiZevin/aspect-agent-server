/**
 * Lybi Gate — the two cryptographic steps it has.
 *
 *   seal / open   AES-256-GCM with GATE_SECRET_KEY, for secrets Lybi must use
 *                 itself (a bank API's auth header).
 *   sha256        what is kept of an inbound key.
 *
 * GATE_SECRET_KEY comes from the environment (.env.production.<env>). Missing →
 * GateNotConfigured, which the routes answer as 503 'gate_not_configured'.
 */

const crypto = require('crypto');

class GateNotConfigured extends Error {
  constructor(name) { super(`Lybi Gate is not configured: ${name} is missing`); this.code = 'gate_not_configured'; }
}

let secret = null;
function secretKey() {
  if (!secret) {
    if (!process.env.GATE_SECRET_KEY) throw new GateNotConfigured('GATE_SECRET_KEY');
    secret = Buffer.from(process.env.GATE_SECRET_KEY, 'base64');
  }
  return secret;
}

function seal(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

function open(sealed) {
  const buf = Buffer.from(sealed, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');

/** Fail fast, before anything is done. */
function assertConfigured() { secretKey(); }

module.exports = { GateNotConfigured, seal, open, sha256, assertConfigured };
