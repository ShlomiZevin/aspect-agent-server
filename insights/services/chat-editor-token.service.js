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
// per-client links (above). Short and plain on purpose — just a random key:
//
//   /chat-mcp/<10 letters/digits>
//
// The keys and the person each belongs to live in one provider_config row
// ({ key: person }), so a change is recorded under the person's name and one
// link can be revoked by removing its key.

const db = require('../../services/db.pg');
const { providerConfig } = require('../../db/schema');
const { and, eq } = require('drizzle-orm');

const LINKS_ROW = 'chat_editor_all_links';
const KEY_RE = /^[A-Za-z0-9]{10}$/;
// No look-alikes (0/O, 1/l/I), so a link read aloud or retyped still works. 10 of 56 ≈ 58 bits.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

async function readLinks() {
  const [row] = await db.getDrizzle().select().from(providerConfig).where(eq(providerConfig.key, LINKS_ROW)).limit(1);
  if (!row) return { raw: null, links: {} };
  try { return { raw: row.value, links: JSON.parse(row.value) || {} }; } catch { return { raw: row.value, links: {} }; }
}

/** The person's key — the same one on every issue, so re-issuing never breaks a link already handed out. */
async function issueForAll(person) {
  const name = cleanPerson(person);
  if (!name) throw Object.assign(new Error('Say who the link is for (their name).'), { status: 400 });
  for (let attempt = 1; attempt <= 5; attempt++) {
    const { raw, links } = await readLinks();
    const have = Object.keys(links).find(k => links[k] === name);
    if (have) return have;
    const key = [...crypto.randomBytes(10)].map(b => ALPHABET[b % ALPHABET.length]).join('');
    const value = JSON.stringify({ ...links, [key]: name });
    const drizzle = db.getDrizzle();
    // Compare-and-swap, so two issues at once cannot drop each other's key.
    const rows = raw === null
      ? await drizzle.insert(providerConfig).values({ key: LINKS_ROW, value }).onConflictDoNothing().returning({ key: providerConfig.key })
      : await drizzle.update(providerConfig).set({ value, updatedAt: new Date() })
        .where(and(eq(providerConfig.key, LINKS_ROW), eq(providerConfig.value, raw))).returning({ key: providerConfig.key });
    if (rows.length) return key;
  }
  throw new Error('The links kept changing while saving; try again.');
}

/** @returns {Promise<string|null>} the person the link belongs to, or null for an unknown key. */
async function verifyForAll(token) {
  const key = String(token || '');
  if (!KEY_RE.test(key)) return null;
  const { links } = await readLinks();
  return Object.prototype.hasOwnProperty.call(links, key) ? links[key] : null;
}

module.exports = { issue, verify, isOpen, issueForAll, verifyForAll, MODULE_ID };
