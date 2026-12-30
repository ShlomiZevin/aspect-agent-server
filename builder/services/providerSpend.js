/**
 * What OpenAI and Anthropic really charged (task #1068 / #964) — read from
 * the providers' own Admin APIs with the organizations' Admin keys.
 *
 *   OpenAI     GET /v1/organization/costs            actual USD per day × API key × line item (model + token type) × project
 *              GET /v1/organization/usage/completions tokens per day × API key × model
 *              GET /v1/organization/usage/embeddings  (same, embeddings)
 *              GET /v1/organization/projects (+ /{id}/api_keys)  names + which key is this environment's
 *   Anthropic  GET /v1/organizations/cost_report       actual USD per day × workspace × description (model + token type);
 *                                                      `amount` is in CENTS (a decimal string) — divided by 100 here
 *              GET /v1/organizations/usage_report/messages  tokens per day × API key × workspace × model
 *              GET /v1/organizations/api_keys + /workspaces names + which key is this environment's
 *   Anthropic's cost report cannot be split by API key (only workspace /
 *   description), so a key's actual USD is known for OpenAI only.
 *
 * Keys: `openai_admin_api_key` / `anthropic_admin_api_key` through
 * provider-config (the provider_config table overrides the env file's
 * OPENAI_ADMIN_API_KEY / ANTHROPIC_ADMIN_API_KEY). Never the model key: an
 * ordinary key cannot read the organization's usage (the old Admin billing
 * screen fell back to it — one reason it never worked). The keys stay on the
 * server; nothing here returns or logs them.
 *
 * "This environment's key" = the model key this server sends
 * (`openai_api_key` / `anthropic_api_key`, same resolution as the LLM
 * services), recognised in the providers' key lists by the redacted hint
 * they show (start + end of the key).
 *
 * Days are UTC days (the providers' buckets), inclusive. Read-only; answers
 * are cached a few minutes per provider + period.
 */

const providerConfig = require('../../services/provider-config.service');

const CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 25 * 1000;
const MAX_PAGES = 30;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const PROVIDERS = {
  openai: { name: 'OpenAI', adminKey: 'openai_admin_api_key', modelKey: 'openai_api_key', envName: 'OPENAI_ADMIN_API_KEY' },
  anthropic: { name: 'Anthropic', adminKey: 'anthropic_admin_api_key', modelKey: 'anthropic_api_key', envName: 'ANTHROPIC_ADMIN_API_KEY' },
};

/** A provider's refusal or failure, with a code the page words. */
class ProviderSpendError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'refused' | 'error'
  }
}

// ─── Small helpers ────────────────────────────────────────────────────

const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;
const dayOfUnix = s => new Date(s * 1000).toISOString().slice(0, 10);
const dayOfIso = s => String(s).slice(0, 10);
const unixOfDay = d => Math.floor(Date.parse(`${d}T00:00:00Z`) / 1000);
const nextDay = d => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

/**
 * Does a provider's redacted key hint ("sk-proj-****…abcd", "sk-ant-api03-R2D...igAA")
 * belong to this key? Start and end must both match, and both must be long
 * enough to mean something.
 */
function hintMatches(hint, key) {
  if (!hint || !key) return false;
  const m = String(hint).match(/^(.*?)(?:\*+|\.{3,}|…)+(.*)$/);
  if (!m) return false;
  const [, head, tail] = m;
  if (head.length < 3 || tail.length < 2) return false;
  return key.startsWith(head) && key.endsWith(tail);
}

async function getJson(url, headers) {
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new ProviderSpendError('error', `No answer from the provider: ${err.message}`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || `HTTP ${res.status}`;
    throw new ProviderSpendError(res.status === 401 || res.status === 403 ? 'refused' : 'error', msg);
  }
  return body;
}

/** Every bucket of a paged report (`has_more` + `next_page`). */
async function allBuckets(baseUrl, headers) {
  const out = [];
  let page = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const body = await getJson(page ? `${baseUrl}&page=${encodeURIComponent(page)}` : baseUrl, headers);
    out.push(...(body?.data || []));
    if (!body?.has_more || !body.next_page) return out;
    page = body.next_page;
  }
  throw new ProviderSpendError('error', 'The provider kept paging — the period is too long');
}

/** A list endpoint paged by `after` id (`has_more` + `last_id`). */
async function allItems(baseUrl, headers, afterParam) {
  const out = [];
  let after = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const body = await getJson(after ? `${baseUrl}&${afterParam}=${encodeURIComponent(after)}` : baseUrl, headers);
    out.push(...(body?.data || []));
    if (!body?.has_more || !body.last_id) return out;
    after = body.last_id;
  }
  return out;
}

/** Sums keyed rows: add(map, key, { usd: 1 }) */
function add(map, key, fields, init = {}) {
  const row = map.get(key) || { ...init };
  for (const [k, v] of Object.entries(fields)) row[k] = (row[k] || 0) + (Number(v) || 0);
  map.set(key, row);
  return row;
}

// ─── OpenAI ───────────────────────────────────────────────────────────

async function readOpenAI({ adminKey, modelKey, fromDay, toDay }) {
  const headers = { Authorization: `Bearer ${adminKey}` };
  const api = 'https://api.openai.com/v1/organization';
  const range = `start_time=${unixOfDay(fromDay)}&end_time=${unixOfDay(nextDay(toDay))}&bucket_width=1d&limit=31`;

  const [costs, completions, embeddings, projects] = await Promise.all([
    allBuckets(`${api}/costs?${range}&group_by[]=api_key_id&group_by[]=line_item&group_by[]=project_id`, headers),
    allBuckets(`${api}/usage/completions?${range}&group_by[]=api_key_id&group_by[]=model&group_by[]=project_id`, headers),
    allBuckets(`${api}/usage/embeddings?${range}&group_by[]=api_key_id&group_by[]=model&group_by[]=project_id`, headers),
    allItems(`${api}/projects?limit=100&include_archived=true`, headers, 'after'),
  ]);
  const keyLists = await Promise.all(projects.map(p =>
    allItems(`${api}/projects/${encodeURIComponent(p.id)}/api_keys?limit=100`, headers, 'after')
      .then(keys => keys.map(k => ({ ...k, projectId: p.id })))
      .catch(() => [])));
  const keyInfo = new Map();
  for (const k of keyLists.flat()) {
    keyInfo.set(k.id, { name: k.name || null, project: k.projectId, thisEnvironment: hintMatches(k.redacted_value, modelKey) });
  }

  const byDay = new Map(); const byModel = new Map(); const byKey = new Map(); const byProject = new Map();
  let total = 0;
  for (const b of costs) {
    const day = dayOfUnix(b.start_time);
    for (const r of b.results || []) {
      const usd = Number(r.amount?.value) || 0;
      total += usd;
      add(byDay, day, { usd });
      const model = r.model || r.line_item || 'other';
      add(byModel, model, { usd });
      add(byKey, r.api_key_id || '', { usd });
      add(byProject, r.project_id || '', { usd }).name = r.project_name || null;
    }
  }
  for (const b of [...completions, ...embeddings]) {
    for (const r of b.results || []) {
      const t = { input: r.input_tokens, output: r.output_tokens, cachedInput: r.input_cached_tokens, requests: r.num_model_requests };
      add(byKey, r.api_key_id || '', t);
      add(byModel, r.model || 'other', t);
    }
  }
  const projectName = new Map(projects.map(p => [p.id, p.name]));

  return {
    total: round(total),
    byDay: [...byDay].map(([day, v]) => ({ day, usd: round(v.usd) })),
    byModel: [...byModel].map(([model, v]) => ({ model, usd: round(v.usd || 0), input: v.input || 0, output: v.output || 0, cachedInput: v.cachedInput || 0 })),
    byKey: [...byKey].map(([id, v]) => ({
      id: id || null,
      name: keyInfo.get(id)?.name || null,
      thisEnvironment: !!keyInfo.get(id)?.thisEnvironment,
      usd: round(v.usd || 0),
      input: v.input || 0, output: v.output || 0, cachedInput: v.cachedInput || 0, requests: v.requests || 0,
    })),
    projects: [...byProject].map(([id, v]) => ({ id: id || null, name: v.name || projectName.get(id) || null, usd: round(v.usd) })),
    keyCostKnown: true,
  };
}

// ─── Anthropic ────────────────────────────────────────────────────────

async function readAnthropic({ adminKey, modelKey, fromDay, toDay }) {
  const headers = { 'x-api-key': adminKey, 'anthropic-version': '2023-06-01' };
  const api = 'https://api.anthropic.com/v1/organizations';
  const range = `starting_at=${fromDay}T00:00:00Z&ending_at=${nextDay(toDay)}T00:00:00Z&limit=31`;

  const [costs, usage, keys, workspaces] = await Promise.all([
    allBuckets(`${api}/cost_report?${range}&group_by[]=workspace_id&group_by[]=description`, headers),
    allBuckets(`${api}/usage_report/messages?${range}&bucket_width=1d&group_by[]=api_key_id&group_by[]=workspace_id&group_by[]=model`, headers),
    allItems(`${api}/api_keys?limit=100`, headers, 'after_id'),
    allItems(`${api}/workspaces?limit=100&include_archived=true`, headers, 'after_id'),
  ]);
  const keyInfo = new Map(keys.map(k => [k.id, { name: k.name || null, thisEnvironment: hintMatches(k.partial_key_hint, modelKey) }]));
  const wsName = new Map(workspaces.map(w => [w.id, w.name]));

  const byDay = new Map(); const byModel = new Map(); const byKey = new Map(); const byProject = new Map();
  let total = 0;
  for (const b of costs) {
    const day = dayOfIso(b.starting_at);
    for (const r of b.results || []) {
      const usd = (Number(r.amount) || 0) / 100; // cents → USD
      total += usd;
      add(byDay, day, { usd });
      add(byModel, r.model || r.description || 'other', { usd });
      add(byProject, r.workspace_id || '', { usd });
    }
  }
  for (const b of usage) {
    for (const r of b.results || []) {
      const cacheWrite = (r.cache_creation?.ephemeral_1h_input_tokens || 0) + (r.cache_creation?.ephemeral_5m_input_tokens || 0);
      const cachedInput = r.cache_read_input_tokens || 0;
      const t = { input: (r.uncached_input_tokens || 0) + cacheWrite + cachedInput, output: r.output_tokens, cachedInput };
      add(byKey, r.api_key_id || '', t);
      add(byModel, r.model || 'other', t);
    }
  }

  return {
    total: round(total),
    byDay: [...byDay].map(([day, v]) => ({ day, usd: round(v.usd) })),
    byModel: [...byModel].map(([model, v]) => ({ model, usd: round(v.usd || 0), input: v.input || 0, output: v.output || 0, cachedInput: v.cachedInput || 0 })),
    byKey: [...byKey].map(([id, v]) => ({
      id: id || null,
      name: keyInfo.get(id)?.name || null,
      thisEnvironment: !!keyInfo.get(id)?.thisEnvironment,
      usd: null, // Anthropic's cost report has no per-key split
      input: v.input || 0, output: v.output || 0, cachedInput: v.cachedInput || 0, requests: null,
    })),
    // The default workspace has no id.
    projects: [...byProject].map(([id, v]) => ({ id: id || null, name: id ? (wsName.get(id) || null) : 'Default', usd: round(v.usd) })),
    keyCostKnown: false,
  };
}

const READERS = { openai: readOpenAI, anthropic: readAnthropic };

// ─── The door ─────────────────────────────────────────────────────────

const cache = new Map();

/** Which Admin keys this server has, and where from (values never leave). */
async function keyStatus() {
  const out = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    const d = await providerConfig.describe(p.adminKey);
    out[id] = { configured: !!d.value, source: d.value ? d.source : null, envName: p.envName };
  }
  return out;
}

/**
 * One provider's actual spend for UTC days fromDay..toDay (inclusive).
 * Never throws for the provider's sake: a missing key or a refusal comes
 * back as `status`.
 * @returns {Promise<{ provider, name, status: 'ok'|'not_configured'|'refused'|'error', error?, keySource, envName, total?, byDay?, byModel?, byKey?, projects?, keyCostKnown? }>}
 */
async function providerSpend(provider, { fromDay, toDay }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`Unknown provider "${provider}"`);
  if (!DAY_RE.test(fromDay) || !DAY_RE.test(toDay)) throw new Error('fromDay and toDay must be YYYY-MM-DD');
  const head = { provider, name: p.name, envName: p.envName };
  const described = await providerConfig.describe(p.adminKey);
  const adminKey = described.value;
  if (!adminKey) return { ...head, status: 'not_configured', keySource: null };
  const modelKey = await providerConfig.get(p.modelKey);

  // The cache knows which key answered, so a changed key reads again.
  const key = `${provider}|${fromDay}|${toDay}|${adminKey.slice(-6)}|${(modelKey || '').slice(-6)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  let data;
  try {
    const read = await READERS[provider]({ adminKey, modelKey, fromDay, toDay });
    data = { ...head, status: 'ok', keySource: described.source, ...read };
  } catch (err) {
    if (!(err instanceof ProviderSpendError)) throw err;
    // A refusal is not cached: fixing the key shows at once.
    return { ...head, status: err.code, keySource: described.source, error: err.message };
  }
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 40) cache.delete(cache.keys().next().value);
  return data;
}

module.exports = {
  providerSpend,
  keyStatus,
  hintMatches, // also personalOpenAIKey.js: which project holds this environment's key
  PROVIDERS,
  _internal: { hintMatches, readOpenAI, readAnthropic, nextDay, clearCache: () => cache.clear() },
};
