/**
 * Personal OpenAI keys for a Lybi team member — so their own AI assistant
 * (Claude Code, Codex, …) calls OpenAI directly, with no Lybi server in
 * between, and reads what it spent itself.
 *
 * Two keys per person, both named by them and marked with their address —
 * "<name> [personal <email>]" — so usage shows per person in OpenAI, and
 * one person's keys are revoked without touching anyone else's:
 *
 *   the project key  a SERVICE ACCOUNT in Lybi's OpenAI project (the project
 *                    this environment's own model key `openai_api_key`
 *                    belongs to, recognised by the redacted hint OpenAI shows
 *                    — the same match as providerSpend.js)
 *                    POST/GET/DELETE /v1/organization/projects/{id}/service_accounts[/{sa}]
 *   the admin key    an organization ADMIN key, for the usage and costs
 *                    reports. OpenAI's API makes admin keys with a name only
 *                    — no read-only kind (2026-12-30) — so it is a full admin
 *                    key; the door's text says to use it for reading only.
 *                    POST/GET/DELETE /v1/organization/admin_api_keys[/{id}]
 *
 * Made with the organization's Admin key (`openai_admin_api_key`, provider
 * config over the env file's OPENAI_ADMIN_API_KEY). Nothing is stored: the
 * values go back to the caller once and are never logged. Issuing again for
 * the same person makes the new keys FIRST, then revokes every older key
 * marked with their address — a failure on the way never leaves them
 * keyless. The server's own Admin key is never revoked.
 */

const providerConfig = require('../../services/provider-config.service');
const { hintMatches } = require('./providerSpend');

const API = 'https://api.openai.com/v1/organization';
const TIMEOUT_MS = 25 * 1000;
const MAX_PAGES = 30;
const NAME_MAX = 50;

class PersonalKeyError extends Error {
  constructor(status, message, httpStatus = null) {
    super(message);
    this.status = status;
    this.httpStatus = httpStatus; // OpenAI's own status, when it refused
  }
}

const cleanEmail = email => String(email || '').trim().toLowerCase();
const markOf = email => ` [personal ${cleanEmail(email)}]`;
const isTheirs = (name, email) => typeof name === 'string' && name.endsWith(markOf(email));

/** The name the person chose → the stored key name. Throws a 400 sentence. */
function keyName(name, email) {
  const n = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  if (!n) throw new PersonalKeyError(400, 'Send "name": what to call the key (e.g. the person\'s name). If you do not know, ask the person first.');
  if (n.length > NAME_MAX) throw new PersonalKeyError(400, `"name" is at most ${NAME_MAX} characters.`);
  if (/[\u0000-\u001f\u007f[\]]/.test(n)) throw new PersonalKeyError(400, '"name" cannot hold square brackets or control characters.');
  return `${n}${markOf(email)}`;
}

async function call(method, url, adminKey, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${adminKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new PersonalKeyError(502, `OpenAI did not answer (${err.message}).`);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = json?.error?.message || `HTTP ${res.status}`;
    throw new PersonalKeyError(502, `OpenAI refused (${res.status}): ${msg}`, res.status);
  }
  return json;
}

async function all(url, adminKey) {
  const out = [];
  let after = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const sep = url.includes('?') ? '&' : '?';
    const body = await call('GET', after ? `${url}${sep}after=${encodeURIComponent(after)}` : url, adminKey);
    out.push(...(body?.data || []));
    if (!body?.has_more || !body.last_id) return out;
    after = body.last_id;
  }
  return out;
}

// The project is found once per process and model key.
let projectCache = { modelTail: null, project: null };

/** The OpenAI project this environment's model key belongs to: { id, name }. */
async function findProject(adminKey, modelKey) {
  const tail = modelKey.slice(-6);
  if (projectCache.modelTail === tail && projectCache.project) return projectCache.project;
  const projects = (await all(`${API}/projects?limit=100`, adminKey)).filter(p => p.status !== 'archived');
  for (const p of projects) {
    const keys = await all(`${API}/projects/${encodeURIComponent(p.id)}/api_keys?limit=100`, adminKey);
    if (keys.some(k => hintMatches(k.redacted_value, modelKey))) {
      projectCache = { modelTail: tail, project: { id: p.id, name: p.name } };
      return projectCache.project;
    }
  }
  throw new PersonalKeyError(503, 'This environment\'s OpenAI key was not found in any project of the organization the Admin key opens, so no personal key can be made here.');
}

async function serverKeys() {
  const adminKey = await providerConfig.get('openai_admin_api_key');
  const modelKey = await providerConfig.get('openai_api_key');
  if (!adminKey || !modelKey) {
    throw new PersonalKeyError(503, 'This environment has no OpenAI Admin key (OPENAI_ADMIN_API_KEY), so it cannot make personal keys.');
  }
  return { adminKey, modelKey };
}

const saBase = project => `${API}/projects/${encodeURIComponent(project.id)}/service_accounts`;
const ADMIN_BASE = `${API}/admin_api_keys`;

/** Every key of this person: { accounts, admins } — never the server's own Admin key. */
async function theirKeys(email, adminKey, project) {
  const [accounts, admins] = await Promise.all([
    all(`${saBase(project)}?limit=100`, adminKey),
    all(`${ADMIN_BASE}?limit=100`, adminKey),
  ]);
  return {
    accounts: accounts.filter(s => isTheirs(s.name, email)),
    // OpenAI's admin-key list also holds the organization's project keys
    // (sk-proj-…, 2026-12-30): only real admin keys, and never the server's own.
    admins: admins.filter(k => String(k.redacted_value || '').startsWith('sk-admin')
      && isTheirs(k.name, email) && !hintMatches(k.redacted_value, adminKey)),
  };
}

/** Revoke these; counts what went and what did not. */
async function revoke({ accounts, admins }, adminKey, project) {
  let revoked = 0; let notRevoked = 0;
  for (const url of [
    ...accounts.map(s => `${saBase(project)}/${encodeURIComponent(s.id)}`),
    ...admins.map(k => `${ADMIN_BASE}/${encodeURIComponent(k.id)}`),
  ]) {
    // A key deleted moments ago can still be listed for a while: its 404 means
    // already gone — counted as neither.
    try { await call('DELETE', url, adminKey); revoked++; } catch (err) { if (err.httpStatus !== 404) notRevoked++; }
  }
  return { revoked, notRevoked };
}

const inFlight = new Map(); // email → promise: one issue per person at a time on this instance

/**
 * Make this person's new project key + admin key, then revoke their older ones.
 * @returns {Promise<{ key, adminKey, name, project: { id, name }, revoked, notRevoked }>}
 *   `key` and `adminKey` are secrets — return them to the person once, never log or store them.
 */
async function issue(email, name) {
  const who = cleanEmail(email);
  if (!who.includes('@')) throw new PersonalKeyError(400, 'A personal key needs the person\'s address.');
  const stored = keyName(name, who);
  if (inFlight.has(who)) await inFlight.get(who).catch(() => {});
  const job = (async () => {
    const { adminKey, modelKey } = await serverKeys();
    const project = await findProject(adminKey, modelKey);
    const account = await call('POST', saBase(project), adminKey, { name: stored });
    const key = account?.api_key?.value;
    if (!key) throw new PersonalKeyError(502, 'OpenAI made the project key\'s account but sent no key back.');
    let admin;
    try {
      admin = await call('POST', ADMIN_BASE, adminKey, { name: stored });
      if (!admin?.value) throw new PersonalKeyError(502, 'OpenAI made the admin key but sent no value back.');
    } catch (err) {
      // All or nothing: the new project key goes again, the old keys stay.
      await call('DELETE', `${saBase(project)}/${encodeURIComponent(account.id)}`, adminKey).catch(() => {});
      if (admin?.id) await call('DELETE', `${ADMIN_BASE}/${encodeURIComponent(admin.id)}`, adminKey).catch(() => {});
      throw err;
    }
    // Listed only now, after the new pair exists: OpenAI's lists lag behind a
    // key made moments ago, so listing later catches more of the old ones.
    // The new pair itself is left out by id.
    const listed = await theirKeys(who, adminKey, project);
    const before = {
      accounts: listed.accounts.filter(s => s.id !== account.id),
      admins: listed.admins.filter(k => k.id !== admin.id),
    };
    const { revoked, notRevoked } = await revoke(before, adminKey, project);
    return { key, adminKey: admin.value, name: stored, project, revoked, notRevoked };
  })();
  inFlight.set(who, job);
  try { return await job; } finally { if (inFlight.get(who) === job) inFlight.delete(who); }
}

/** Revoke every personal key of this person (tests, or someone who leaves). @returns {Promise<{ revoked, notRevoked }>} */
async function revokeAll(email) {
  const { adminKey, modelKey } = await serverKeys();
  const project = await findProject(adminKey, modelKey);
  return revoke(await theirKeys(cleanEmail(email), adminKey, project), adminKey, project);
}

module.exports = { issue, revokeAll, keyName, PersonalKeyError, _internal: { resetProject: () => { projectCache = { modelTail: null, project: null }; } } };
