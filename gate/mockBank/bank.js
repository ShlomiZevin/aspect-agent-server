/**
 * The mock bank — stands in for the bank's side of Lybi Gate so the flow is
 * real end to end: Lybi calls it over HTTP like any bank API.
 *
 * It has an API secret (gate_mockbank_keys keeps its hash), answers lookups
 * with an invented customer, and confirms handoffs WITHOUT echoing the values.
 * Every answer is invented and stable per person. A row made before #1035 also
 * holds the key pair that opens what was sealed back then; it stays there.
 */

const crypto = require('crypto');
const db = require('../../services/db.pg');

async function row() {
  const { rows } = await db.query(`SELECT * FROM gate_mockbank_keys ORDER BY id DESC LIMIT 1`);
  return rows[0] || null;
}

const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const newSecret = () => `mb_${crypto.randomBytes(24).toString('base64url')}`;

/** A new API secret (the old one stops working). Returned once. */
async function rotateSecret() {
  const secret = newSecret();
  const r = await row();
  if (r) await db.query(`UPDATE gate_mockbank_keys SET api_secret_hash = $1 WHERE id = $2`, [hash(secret), r.id]);
  else await db.query(`INSERT INTO gate_mockbank_keys (private_key_pem, public_key_pem, api_secret_hash) VALUES ('', '', $1)`, [hash(secret)]);
  return secret;
}

async function authorized(header) {
  const m = /^Bearer\s+(\S+)\s*$/.exec(String(header || ''));
  const r = await row();
  return !!(m && r && crypto.timingSafeEqual(Buffer.from(hash(m[1])), Buffer.from(r.api_secret_hash)));
}

function validIlId(seed) {
  let x = seed;
  const d = [];
  for (let i = 0; i < 8; i++) { x = (x * 1103515245 + 12345) % 2147483648; d.push(i === 0 ? 1 + (x % 9) : x % 10); }
  let s = 0;
  d.forEach((n, i) => { let v = n * (i % 2 ? 2 : 1); if (v > 9) v -= 9; s += v; });
  return d.join('') + ((10 - (s % 10)) % 10);
}

/** An invented answer about one person, stable for the same passport / ref. */
async function lookup(body) {
  const f = body.fields;
  const who = f.passportNumber || f.leadId || body.ref || 'unknown';
  const seed = [...String(who)].reduce((s, c) => (s * 31 + c.charCodeAt(0)) % 1000003, 7);
  const existing = seed % 3 !== 0;
  return {
    existingCustomer: existing ? 'כן' : 'לא',
    accountStatus: existing ? 'חשבון עו״ש פעיל' : 'אין חשבון',
    creditLimit: existing ? String(4000 + (seed % 7) * 1500) : '0',
    riskScore: (0.05 + (seed % 9) / 40).toFixed(2),
    branch: ['סניף חיפה', 'סניף ירושלים', 'סניף תל אביב'][seed % 3],
    internalNotes: `נבדק מול מערכת הליבה. ת״ז ממליץ ${validIlId(seed)} מאומתת.`,
  };
}

/** Confirm a handoff: how many fields arrived — never the values. */
async function handoff(body) {
  return { received: Object.keys(body.fields).length, reference: `BJ-${hash(body.ref).slice(0, 8).toUpperCase()}` };
}

module.exports = { rotateSecret, authorized, lookup, handoff };
