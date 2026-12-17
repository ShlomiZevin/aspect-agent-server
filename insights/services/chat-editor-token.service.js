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

module.exports = { issue, verify, isOpen, MODULE_ID };
