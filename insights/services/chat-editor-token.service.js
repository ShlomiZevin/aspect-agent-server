/**
 * Personal links for the chat welcome screen editor (task #127).
 *
 * Same construction as the #96 door's tokens (otto/services/mcp-token.service.js),
 * one link = one named person in one client, an HMAC rather than a stored row:
 *
 *   <base64url(person)>.<hmac(clientSecret, "chat-editor\n" + slug + "\n" + person)>
 *
 * - The SLUG is signed, so a Bigud link presented on any other client's URL
 *   fails verification — isolation does not depend on a route comparing ids.
 * - The PERSON is the name an admin typed when issuing the link ("Itzik"). It
 *   is what every change is recorded under in the screen's history.
 * - The SECRET is per client, random, kept as the `chat-editor` module's
 *   binding. Switching the module off closes every link at once (the gate
 *   checks it on every request); a new secret would void every link ever given.
 * - The purpose word is signed too, so a token can never be replayed against
 *   another door that happens to share a secret format.
 */

const crypto = require('crypto');
const moduleService = require('../../modules/services/module.service');

const MODULE_ID = 'chat-editor';
const MAX_PERSON = 60;

function b64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function sign(secret, slug, person) {
  return b64url(crypto.createHmac('sha256', secret).update(`${MODULE_ID}\n${slug}\n${person}`).digest()).slice(0, 32);
}

async function secretFor(datasetId) {
  const state = await moduleService.getState(datasetId, MODULE_ID);
  if (state?.binding?.secret) return state.binding.secret;
  await moduleService.setBinding(datasetId, MODULE_ID, { secret: b64url(crypto.randomBytes(32)) }, null, MODULE_ID);
  // Re-read rather than trust our own value: two first requests racing would
  // each write a secret, and only the one that landed last is real.
  const after = await moduleService.getState(datasetId, MODULE_ID);
  return after.binding.secret;
}

/** Is the editor switched on for this client? */
function isOpen(datasetId) {
  return moduleService.isLive(datasetId, MODULE_ID);
}

function cleanPerson(person) {
  return String(person || '').replace(/\s+/g, ' ').trim().slice(0, MAX_PERSON);
}

async function issue(datasetId, person) {
  const name = cleanPerson(person);
  if (!name) throw Object.assign(new Error('Say who the link is for (their name).'), { status: 400 });
  const secret = await secretFor(datasetId);
  return `${b64url(name)}.${sign(secret, datasetId, name)}`;
}

/** @returns {Promise<string|null>} the person the link was issued to, or null when malformed, forged or another client's. */
async function verify(datasetId, token) {
  const [idPart, sig] = String(token || '').split('.');
  if (!idPart || !sig) return null;
  let person;
  try { person = fromB64url(idPart); } catch { return null; }
  if (!person || person.length > MAX_PERSON || person !== cleanPerson(person)) return null;

  const state = await moduleService.getState(datasetId, MODULE_ID);
  const secret = state?.binding?.secret;
  if (!secret) return null;

  const expected = Buffer.from(sign(secret, datasetId, person));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return person;
}

// ── one link for every client (Aspect's own people) ─────────────────────────
//
// Shlomi, 2026-12-17: Itzik gets ONE short link for every client's screen and
// says which client in the conversation; clients will later get their own
// per-client links (above). Same HMAC idea, short on purpose:
//
//   <name>-<10 letters/digits of hmac(platformSecret, "chat-editor-all\n" + name)>
//
// The platform secret is a provider_config row, made on the first issue. A new
// secret voids every all-clients link at once; there is no per-link revoke.

const db = require('../../services/db.pg');
const { providerConfig } = require('../../db/schema');
const { eq } = require('drizzle-orm');

const ALL_KEY = 'chat_editor_all_secret';
const NAME_RE = /^[a-z][a-z0-9]{0,19}$/;
// No look-alikes (0/O, 1/l/I), so a link read aloud or retyped still works. 10 of 56 ≈ 58 bits.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

async function allSecret({ create }) {
  const drizzle = db.getDrizzle();
  const read = async () => (await drizzle.select().from(providerConfig).where(eq(providerConfig.key, ALL_KEY)).limit(1))[0]?.value || null;
  const found = await read();
  if (found || !create) return found;
  await drizzle.insert(providerConfig).values({ key: ALL_KEY, value: b64url(crypto.randomBytes(32)) }).onConflictDoNothing().returning({ key: providerConfig.key });
  return read(); // two first issues racing: only the row that landed is real
}

function shortSign(secret, name) {
  const digest = crypto.createHmac('sha256', secret).update(`${MODULE_ID}-all\n${name}`).digest();
  return [...digest.subarray(0, 10)].map(b => ALPHABET[b % ALPHABET.length]).join('');
}

async function issueForAll(person) {
  const name = String(person || '').trim().toLowerCase();
  if (!NAME_RE.test(name)) {
    throw Object.assign(new Error('The name in an all-clients link is one word in Latin letters, e.g. "itzik".'), { status: 400 });
  }
  return `${name}-${shortSign(await allSecret({ create: true }), name)}`;
}

/** @returns {Promise<string|null>} the person ("Itzik"), or null when malformed or forged. */
async function verifyForAll(token) {
  const m = /^([a-z][a-z0-9]{0,19})-([A-Za-z0-9]{10})$/.exec(String(token || ''));
  if (!m) return null;
  const secret = await allSecret({ create: false });
  if (!secret) return null;
  const expected = Buffer.from(shortSign(secret, m[1]));
  const given = Buffer.from(m[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return m[1][0].toUpperCase() + m[1].slice(1);
}

module.exports = { issue, verify, isOpen, issueForAll, verifyForAll, MODULE_ID };
