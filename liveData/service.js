/**
 * Live data — sources and runs (#1058). The ONE place that reads and writes
 * live_sources / live_source_runs (migration 081). Routes (route.js), the
 * MCP (mcpText.js + builder/routes/mcpRoute.js), the executor, the tick and
 * the prompt reader all come through here.
 *
 * A source belongs to an agent (builder_agents.id) and is addressed by its
 * KEY, unique per agent — the name in the agent's prompt: {{live:KEY}}.
 * Its settings are NOT in the agent document: a run every hour must not
 * make an agent version.
 */
const db = require('../services/db.pg');
const registry = require('./registry');
const schedule = require('./schedule');

class LiveDataError extends Error {
  constructor(message, status = 400, code = 'bad_request') { super(message); this.name = 'LiveDataError'; this.status = status; this.code = code; }
}

/** Same shape as the Builder's ids (builderProjects.genId). */
const genId = prefix => `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;

const KEY_RE =/^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_CHARS = { min: 500, max: 50000 };
const SOURCES_PER_AGENT = 20;
const RUN_LEASE_MIN = 15;
const MISSING = 'Live data is not set up in this environment yet (migration 081 has not run).';

/** Postgres "relation does not exist" → a sentence, everything else as it is. */
function tablesMissing(err) {
  return err && err.code === '42P01';
}
async function q(text, params) {
  try {
    return (await db.query(text, params)).rows;
  } catch (err) {
    if (tablesMissing(err)) throw new LiveDataError(MISSING, 503, 'live_data_missing');
    throw err;
  }
}

// ─── Agents ────────────────────────────────────────────────────────

async function agentBySlug(slug) {
  const [a] = (await db.query(
    `SELECT a.id, a.slug, a.archived_at, COALESCE(v.body->>'name', a.slug) AS name
       FROM builder_agents a
       LEFT JOIN builder_agent_versions v ON v.id = COALESCE(a.viewing_version_id, a.active_version_id)
      WHERE a.slug = $1`, [String(slug || '')])).rows;
  if (!a) throw new LiveDataError(`No agent with slug "${slug}".`, 404, 'agent_not_found');
  return a;
}

// ─── Shapes ────────────────────────────────────────────────────────

const iso = d => (d ? new Date(d).toISOString() : null);

function sourceOut(r, { withContent = true } = {}) {
  const type = registry.getType(r.type_id);
  const meta = r.content_meta || {};
  return {
    id: r.id,
    agentId: r.agent_id,
    key: r.key,
    token: `{{live:${r.key}}}`,
    name: r.name,
    typeId: r.type_id,
    typeName: type ? type.displayName : r.type_id,
    icon: type ? type.icon : '📡',
    enabled: r.enabled,
    settings: r.settings,
    schedule: r.schedule,
    scheduleText: schedule.describeSchedule(r.schedule),
    maxChars: r.max_chars,
    ...(withContent ? { content: r.content } : {}),
    contentChars: r.content ? r.content.length : 0,
    contentAt: iso(r.content_at),
    inputs: meta.inputs || {},
    truncated: meta.truncated || null,
    lastRun: r.last_status ? { id: r.last_run_id, status: r.last_status, startedAt: iso(r.last_started_at), error: r.last_error || null } : null,
    running: r.running_since && Date.now() - new Date(r.running_since).getTime() < RUN_LEASE_MIN * 60000 ? { runId: r.running_run_id, since: iso(r.running_since) } : null,
    nextRunAt: r.enabled ? iso(r.next_run_at) : null,
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function runOut(r, { full = false } = {}) {
  return {
    id: r.id,
    sourceId: r.source_id,
    agentId: r.agent_id,
    ...(r.source_key ? { sourceKey: r.source_key, sourceName: r.source_name } : {}),
    ...(r.agent_slug ? { agentSlug: r.agent_slug, agentName: r.agent_name } : {}),
    trigger: r.trigger,
    startedBy: r.started_by,
    status: r.status,
    startedAt: iso(r.started_at),
    endedAt: iso(r.ended_at),
    durationMs: r.duration_ms,
    itemsRead: r.items_read,
    model: r.model,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    costUsd: r.cost_usd === null || r.cost_usd === undefined ? null : Number(r.cost_usd),
    truncated: r.truncated,
    errorCode: r.error_code,
    error: r.error,
    ...(full ? { log: r.log || [], output: r.output } : { logLines: Array.isArray(r.log) ? r.log.length : undefined }),
  };
}

const SOURCE_SELECT = `SELECT s.*, lr.status AS last_status, lr.started_at AS last_started_at, lr.error AS last_error
  FROM live_sources s LEFT JOIN live_source_runs lr ON lr.id = s.last_run_id`;

// ─── Sources ───────────────────────────────────────────────────────

async function listSources(agentSlug, opts) {
  const agent = await agentBySlug(agentSlug);
  const rows = await q(`${SOURCE_SELECT} WHERE s.agent_id = $1 ORDER BY s.created_at`, [agent.id]);
  return { agent: { id: agent.id, slug: agent.slug, name: agent.name }, sources: rows.map(r => sourceOut(r, opts)) };
}

async function sourceRow(agentId, key) {
  const [row] = await q(`${SOURCE_SELECT} WHERE s.agent_id = $1 AND s.key = $2`, [agentId, key]);
  return row || null;
}

async function getSource(agentSlug, key) {
  const agent = await agentBySlug(agentSlug);
  const row = await sourceRow(agent.id, key);
  if (!row) {
    const keys = (await q('SELECT key FROM live_sources WHERE agent_id = $1 ORDER BY created_at', [agent.id])).map(r => r.key);
    throw new LiveDataError(`No live source "${key}" on ${agent.slug}. ${keys.length ? `Its sources: ${keys.join(', ')}.` : 'It has none yet.'}`, 404, 'source_not_found');
  }
  return { agent, row };
}

function checkKey(key) {
  const k = String(key || '').trim().toLowerCase();
  if (!KEY_RE.test(k)) throw new LiveDataError('key: lowercase letters, digits and dashes, up to 63 — it becomes the token {{live:KEY}}.', 400, 'bad_key');
  return k;
}
function checkName(name) {
  const n = String(name || '').trim();
  if (!n) throw new LiveDataError('Give the source a name.', 400, 'bad_name');
  return n.slice(0, 200);
}
function checkMaxChars(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < MAX_CHARS.min || n > MAX_CHARS.max) {
    throw new LiveDataError(`maxChars must be a whole number from ${MAX_CHARS.min} to ${MAX_CHARS.max}.`, 400, 'bad_max_chars');
  }
  return n;
}
const asError = err => {
  if (err instanceof registry.SettingsError || err instanceof schedule.ScheduleError) return new LiveDataError(err.message, 400, err.code);
  return err;
};

/** Create. Defaults come from the type; enabled unless said otherwise (it runs on the next tick). */
async function createSource(agentSlug, input = {}, actor = null) {
  const agent = await agentBySlug(agentSlug);
  const typeId = String(input.typeId || '');
  const type = registry.getType(typeId);
  if (!type) throw new LiveDataError(`Unknown type "${typeId}". The types are ${registry.describeTypes().map(t => t.typeId).join(', ')}.`, 400, 'bad_type');
  const name = checkName(input.name || type.displayName);
  const key = checkKey(input.key || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || typeId);
  let settings; let sched;
  try {
    settings = registry.normalizeSettings(typeId, input.settings || {}, null);
    sched = schedule.normalizeSchedule(input.schedule || {}, type.defaultSchedule);
  } catch (err) { throw asError(err); }
  const maxChars = input.maxChars === undefined ? (type.defaultMaxChars || 6000) : checkMaxChars(input.maxChars);
  const enabled = input.enabled === undefined ? true : !!input.enabled;
  const [{ n }] = await q('SELECT count(*)::int AS n FROM live_sources WHERE agent_id = $1', [agent.id]);
  if (n >= SOURCES_PER_AGENT) throw new LiveDataError(`An agent can have at most ${SOURCES_PER_AGENT} live sources.`, 400, 'too_many_sources');
  if (await sourceRow(agent.id, key)) throw new LiveDataError(`${agent.slug} already has a live source "${key}". Pick another key.`, 409, 'key_taken');
  const id = genId('lsrc');
  await q(
    `INSERT INTO live_sources (id, agent_id, key, name, type_id, settings, schedule, enabled, max_chars, next_run_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $8 THEN now() ELSE NULL END, $10)`,
    [id, agent.id, key, name, typeId, JSON.stringify(settings), JSON.stringify(sched), enabled, maxChars, actor ? String(actor).slice(0, 255) : null],
  );
  return sourceOut(await sourceRow(agent.id, key));
}

/**
 * Change name / settings (partial, over the current) / schedule (partial) /
 * maxChars / enabled. The key never changes (prompts name it). Turning a
 * source on makes it due at once.
 */
async function updateSource(agentSlug, key, input = {}) {
  const { agent, row } = await getSource(agentSlug, key);
  const allowed = ['name', 'settings', 'schedule', 'maxChars', 'enabled'];
  const unknown = Object.keys(input || {}).filter(k => !allowed.includes(k));
  if (unknown.length) throw new LiveDataError(`Unknown field(s): ${unknown.join(', ')}. You can change ${allowed.join(', ')} (the key never changes — prompts name it).`, 400, 'bad_field');
  if (!Object.keys(input || {}).length) throw new LiveDataError(`Nothing to change. Send one or more of ${allowed.join(', ')}.`, 400, 'nothing_to_change');
  let settings = row.settings; let sched = row.schedule;
  try {
    if (input.settings !== undefined) settings = registry.normalizeSettings(row.type_id, input.settings, row.settings);
    if (input.schedule !== undefined) sched = schedule.normalizeSchedule(input.schedule, row.schedule);
  } catch (err) { throw asError(err); }
  const name = input.name !== undefined ? checkName(input.name) : row.name;
  const maxChars = input.maxChars !== undefined ? checkMaxChars(input.maxChars) : row.max_chars;
  const enabled = input.enabled !== undefined ? !!input.enabled : row.enabled;
  const turnedOn = enabled && !row.enabled;
  await q(
    `UPDATE live_sources SET name = $3, settings = $4, schedule = $5, max_chars = $6, enabled = $7,
            next_run_at = CASE WHEN $8 THEN now() WHEN NOT $7 THEN NULL ELSE next_run_at END,
            updated_at = now()
      WHERE agent_id = $1 AND key = $2`,
    [agent.id, row.key, name, JSON.stringify(settings), JSON.stringify(sched), maxChars, enabled, turnedOn],
  );
  return sourceOut(await sourceRow(agent.id, row.key));
}

/** Delete a source and its runs. The token in prompts then stays literal (a visible dead token). */
async function deleteSource(agentSlug, key) {
  const { agent, row } = await getSource(agentSlug, key);
  await q('DELETE FROM live_source_runs WHERE source_id = $1', [row.id]);
  await q('DELETE FROM live_sources WHERE id = $1', [row.id]);
  return { deleted: row.key, agent: agent.slug };
}

// ─── Runs ──────────────────────────────────────────────────────────

const RUN_SELECT = `SELECT r.*, s.key AS source_key, s.name AS source_name, a.slug AS agent_slug,
    COALESCE(v.body->>'name', a.slug) AS agent_name
  FROM live_source_runs r
  LEFT JOIN live_sources s ON s.id = r.source_id
  LEFT JOIN builder_agents a ON a.id = r.agent_id
  LEFT JOIN builder_agent_versions v ON v.id = COALESCE(a.viewing_version_id, a.active_version_id)`;

/** Runs of one agent (optionally one source), newest first, without logs. */
async function listRuns(agentSlug, { key = null, limit = 50, before = null } = {}) {
  const agent = await agentBySlug(agentSlug);
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = await q(
    `${RUN_SELECT} WHERE r.agent_id = $1 AND ($2::text IS NULL OR s.key = $2) AND ($3::text IS NULL OR r.started_at < $3::timestamp)
      ORDER BY r.started_at DESC LIMIT $4`,
    [agent.id, key, before, lim],
  );
  return { agent: { id: agent.id, slug: agent.slug, name: agent.name }, runs: rows.map(r => runOut(r)) };
}

/** Runs across agents (the management center's "all" view), optionally limited to some agent ids. */
async function listAllRuns({ agentIds = null, limit = 50 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = await q(
    `${RUN_SELECT} WHERE ($1::text[] IS NULL OR r.agent_id = ANY($1)) ORDER BY r.started_at DESC LIMIT $2`,
    [agentIds, lim],
  );
  return rows.map(r => runOut(r));
}

/** Every source across agents (for "all" scope), without content. */
async function listAllSources({ agentIds = null } = {}) {
  const rows = await q(
    `SELECT s2.*, a.slug AS agent_slug, COALESCE(v.body->>'name', a.slug) AS agent_name FROM (${SOURCE_SELECT}) s2
       JOIN builder_agents a ON a.id = s2.agent_id
       LEFT JOIN builder_agent_versions v ON v.id = COALESCE(a.viewing_version_id, a.active_version_id)
      WHERE a.archived_at IS NULL AND ($1::text[] IS NULL OR s2.agent_id = ANY($1))
      ORDER BY agent_name, s2.created_at`,
    [agentIds],
  );
  return rows.map(r => ({ ...sourceOut(r, { withContent: false }), agentSlug: r.agent_slug, agentName: r.agent_name }));
}

async function getRun(runId) {
  const [row] = await q(`${RUN_SELECT} WHERE r.id = $1`, [String(runId || '')]);
  if (!row) throw new LiveDataError(`No live data run "${runId}".`, 404, 'run_not_found');
  return runOut(row, { full: true });
}

module.exports = {
  LiveDataError, MISSING, genId, RUN_LEASE_MIN, MAX_CHARS, tablesMissing, q,
  agentBySlug, sourceRow, listSources, getSource, createSource, updateSource, deleteSource,
  listRuns, listAllRuns, listAllSources, getRun, sourceOut, runOut,
};
