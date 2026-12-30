/**
 * Personal OpenAI keys for a Lybi team member — so their own AI assistant
 * (Claude Code, Codex, …) calls OpenAI directly, with no Lybi server in
 * between, and reads what it spent itself.
 *
 * Each person gets two keys:
 *
 *   the project key  their OWN key: a SERVICE ACCOUNT in Lybi's OpenAI project
 *                    (the project this environment's own model key
 *                    `openai_api_key` belongs to, recognised by the redacted
 *                    hint OpenAI shows — the same match as providerSpend.js),
 *                    named by them and marked with their address —
 *                    "<name> [personal <email>]" — so usage shows per person
 *                    and one person's key is revoked without touching anyone
 *                    else's.
 *                    POST/GET/DELETE /v1/organization/projects/{id}/service_accounts[/{sa}]
 *   the admin key    Lybi's ONE existing admin key — the server's own
 *                    (`openai_admin_api_key`, provider config over the env
 *                    file's OPENAI_ADMIN_API_KEY), for the usage and costs
 *                    reports. The same for everyone; no admin key is ever made
 *                    or revoked here (Shlomi, 2026-12-30).
 *
 * Nothing is stored: the values go back to the caller once and are never
 * logged. Issuing again for the same person makes the new project key FIRST,
 * then revokes their older project keys — a failure on the way never leaves
 * them keyless.
 *
 * Before 2026-12-30 each person also got a NEW admin key of their own. Those
 * (an `sk-admin…` key marked "[personal <email>]", never the server's own)
 * are cleaned up by revokeAll only.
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

/** This person's project keys (service accounts in the project). */
async function theirAccounts(email, adminKey, project) {
  return (await all(`${saBase(project)}?limit=100`, adminKey)).filter(s => isTheirs(s.name, email));
}

/**
 * Old personal admin keys of this person, from before 2026-12-30 — for the
 * clean-up in revokeAll only. OpenAI's admin-key list also holds the
 * organization's project keys (sk-proj-…) and service-account keys
 * (sk-svcacct-…, with the person's mark; 2026-12-30): only real admin keys
 * (sk-admin…), and never the server's own.
 */
async function theirOldAdminKeys(email, adminKey) {
  return (await all(`${ADMIN_BASE}?limit=100`, adminKey)).filter(k => String(k.redacted_value || '').startsWith('sk-admin')
    && isTheirs(k.name, email) && !hintMatches(k.redacted_value, adminKey));
}

/** DELETE each url; counts what went and what did not. */
async function revoke(urls, adminKey) {
  let revoked = 0; let notRevoked = 0;
  for (const url of urls) {
    // A key deleted moments ago can still be listed for a while: its 404 means
    // already gone — counted as neither.
    try { await call('DELETE', url, adminKey); revoked++; } catch (err) { if (err.httpStatus !== 404) notRevoked++; }
  }
  return { revoked, notRevoked };
}
const accountUrls = (accounts, project) => accounts.map(s => `${saBase(project)}/${encodeURIComponent(s.id)}`);

const inFlight = new Map(); // email → promise: one issue per person at a time on this instance

/**
 * Make this person's new project key, then revoke their older project keys.
 * The admin key handed back is the server's own (Lybi's one admin key).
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
    if (!key) {
      if (account?.id) await call('DELETE', `${saBase(project)}/${encodeURIComponent(account.id)}`, adminKey).catch(() => {});
      throw new PersonalKeyError(502, 'OpenAI made the project key\'s account but sent no key back.');
    }
    // Listed only now, after the new key exists: OpenAI's lists lag behind a
    // key made moments ago, so listing later catches more of the old ones.
    // The new one itself is left out by id.
    const before = (await theirAccounts(who, adminKey, project)).filter(s => s.id !== account.id);
    const { revoked, notRevoked } = await revoke(accountUrls(before, project), adminKey);
    return { key, adminKey, name: stored, project, revoked, notRevoked };
  })();
  inFlight.set(who, job);
  try { return await job; } finally { if (inFlight.get(who) === job) inFlight.delete(who); }
}

/**
 * Revoke every personal key of this person (tests, or someone who leaves):
 * their project keys, plus any old personal admin key of theirs from before
 * 2026-12-30. Never the server's own admin key.
 * @returns {Promise<{ revoked, notRevoked }>}
 */
async function revokeAll(email) {
  const who = cleanEmail(email);
  const { adminKey, modelKey } = await serverKeys();
  const project = await findProject(adminKey, modelKey);
  const [accounts, oldAdmins] = await Promise.all([theirAccounts(who, adminKey, project), theirOldAdminKeys(who, adminKey)]);
  return revoke([...accountUrls(accounts, project), ...oldAdmins.map(k => `${ADMIN_BASE}/${encodeURIComponent(k.id)}`)], adminKey);
}

module.exports = { issue, revokeAll, keyName, PersonalKeyError, _internal: { resetProject: () => { projectCache = { modelTail: null, project: null }; } } };
