/**
 * Running a live source — the ONE path for the tick, "Run now" in the
 * Builder / Admin / management center, and the MCP.
 *
 *   startRun(source, { trigger, actor })  claim the source and start; returns
 *     { runId, alreadyRunning } at once. A source already running returns
 *     ITS run id — never a second run.
 *   runNow(...) = startRun + the run itself (awaited) — the tick uses it.
 *
 * The claim is one conditional UPDATE on the source row (running_since +
 * running_run_id, a RUN_LEASE_MIN lease): two Cloud Run copies, a tick and a
 * click, or two clicks can never run the same source at once. A run whose
 * server died keeps its lease until it expires; the next claim marks that
 * run failed ("the server stopped during the run").
 *
 * Every step is logged on the run (live_source_runs.log). The source keeps
 * the latest text, capped at its maxChars (a cut is logged and shown), the
 * per-input status, and when the next run is due.
 */
const llmService = require('../services/llm');
const modelsService = require('../services/models.service');
const service = require('./service');
const registry = require('./registry');
const schedule = require('./schedule');

const MAX_LOG = 200;

let errorCenter = null;
function recordError(err, ctx) {
  try {
    errorCenter = errorCenter || require('../builder/services/errorCenter');
    errorCenter.record(err, { area: 'live-data', code: 'live_data_failed', ...ctx });
  } catch { /* recording never breaks a run */ }
}

function costOf(model, usage) {
  const m = model && modelsService.getModel(model);
  if (!m || !m.price || !usage) return null;
  const inT = Number(usage.inputTokens) || 0;
  const outT = Number(usage.outputTokens) || 0;
  return Math.round(((inT / 1e6) * m.price.in + (outT / 1e6) * m.price.out) * 1e6) / 1e6;
}

/** Cut at the last line break before the cap (a whole line, never mid-word when possible). */
function capText(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: null };
  const nl = text.lastIndexOf('\n', maxChars);
  const cut = nl > maxChars * 0.6 ? nl : maxChars;
  return { text: text.slice(0, cut).trimEnd(), truncated: { from: text.length, to: cut } };
}

/**
 * Claim the source for a new run. Returns { runId, alreadyRunning, row }.
 * `row` is the source as claimed (null when already running).
 */
async function claim(sourceId, { trigger, actor }) {
  const runId = service.genId('lrun');
  const [row] = await service.q(
    `WITH old AS (SELECT id, running_run_id FROM live_sources WHERE id = $1 FOR UPDATE)
     UPDATE live_sources s SET running_since = now(), running_run_id = $2
       FROM old
      WHERE s.id = old.id AND (s.running_since IS NULL OR s.running_since < now() - make_interval(mins => $3))
     RETURNING s.*, old.running_run_id AS stale_run_id`,
    [sourceId, runId, service.RUN_LEASE_MIN],
  );
  if (!row) {
    const [cur] = await service.q('SELECT running_run_id FROM live_sources WHERE id = $1', [sourceId]);
    if (!cur) throw new service.LiveDataError('The live source no longer exists.', 404, 'source_not_found');
    return { runId: cur.running_run_id, alreadyRunning: true, row: null };
  }
  if (row.stale_run_id) {
    await service.q(
      `UPDATE live_source_runs SET status = 'failed', ended_at = now(), error_code = 'interrupted',
              error = 'The server stopped during the run (its lease ran out).'
        WHERE id = $1 AND status = 'running'`,
      [row.stale_run_id],
    );
  }
  await service.q(
    `INSERT INTO live_source_runs (id, source_id, agent_id, trigger, started_by, status, log)
     VALUES ($1, $2, $3, $4, $5, 'running', '[]'::jsonb)`,
    [runId, row.id, row.agent_id, trigger, actor ? String(actor).slice(0, 255) : null],
  );
  return { runId, alreadyRunning: false, row };
}

/** The run itself, on a claimed row. Never throws: a failure is the run's record. */
async function execute(row, runId, { agentSlug = null } = {}) {
  const started = Date.now();
  const log = [];
  const add = (step, message, data, level = 'info') => {
    if (log.length < MAX_LOG) log.push({ at: new Date().toISOString(), step, level, message, ...(data ? { data } : {}) });
  };
  const type = registry.getType(row.type_id);
  const settings = row.settings || {};
  let usage = null;
  let inputs = null;
  let out;
  try {
    if (!type) throw Object.assign(new Error(`Unknown source type "${row.type_id}" — this server does not have it.`), { code: 'unknown_type' });
    add('start', `${type.displayName} — "${row.name}" ({{live:${row.key}}})`);
    const callModel = async ({ model, prompt, message, maxTokens }) => {
      const res = await llmService.sendOneShot(prompt, message, {
        model, maxTokens, withMeta: true, context: 'live_data', agentName: agentSlug || undefined,
      });
      usage = res && res.usage ? { model, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens } : { model };
      return res;
    };
    out = await type.run({ settings, previous: { content: row.content, fingerprint: row.fingerprint }, log: add, callModel });
    inputs = out.inputs || null;
  } catch (err) {
    inputs = err.inputs || inputs;
    if (err.usage) usage = { model: settings.model, ...err.usage };
    add('end', `Failed — ${err.message}`, undefined, 'error');
    await finish(row, runId, { status: 'failed', error: err, usage, inputs, log, started });
    recordError(err, { agentSlug, detail: { liveSource: row.key, runId, typeId: row.type_id } });
    return { runId, status: 'failed', error: err.message };
  }

  let content = null;
  let truncated = null;
  if (out.status === 'updated') {
    const capped = capText(out.content, row.max_chars);
    content = capped.text;
    truncated = capped.truncated;
    if (truncated) add('cap', `The text was ${truncated.from.toLocaleString('en-US')} characters — cut to ${truncated.to.toLocaleString('en-US')} (this source's cap is ${row.max_chars.toLocaleString('en-US')}). Raise the cap or ask the prompt for less.`, truncated, 'warn');
    add('end', `Updated — the agent now gets ${content.length.toLocaleString('en-US')} characters.`);
  } else {
    add('end', 'Unchanged — the agent keeps the text it has.');
  }
  await finish(row, runId, { status: out.status, content, truncated, fingerprint: out.fingerprint, itemsRead: out.itemsRead, usage: out.usage || usage, inputs, log, started });
  return { runId, status: out.status };
}

async function finish(row, runId, { status, content = null, truncated = null, fingerprint = null, itemsRead = null, usage = null, inputs = null, error = null, log, started }) {
  const delayMs = schedule.nextDelayMs(row.schedule && row.schedule.everyMinutes ? row.schedule : { everyMinutes: 60 }, new Date());
  const model = usage && usage.model ? usage.model : null;
  const cost = usage ? costOf(model, usage) : null;
  const durationMs = Date.now() - started;
  const meta = { ...(row.content_meta || {}) };
  if (inputs) meta.inputs = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { ...v, at: new Date().toISOString() }]));
  if (status === 'updated') {
    meta.truncated = truncated;
    meta.model = model;
    meta.itemsRead = itemsRead;
    meta.runId = runId;
  }
  // The run record first, then the source (which releases the lease).
  await service.q(
    `UPDATE live_source_runs SET status = $2, ended_at = now(), duration_ms = $3, items_read = $4, model = $5,
            input_tokens = $6, output_tokens = $7, cost_usd = $8, truncated = $9, error_code = $10, error = $11,
            log = $12::jsonb, output = $13
      WHERE id = $1`,
    [runId, status, durationMs, itemsRead, model, usage ? usage.inputTokens ?? null : null, usage ? usage.outputTokens ?? null : null,
      cost, !!truncated, error ? String(error.code || 'run_failed').slice(0, 64) : null, error ? String(error.message).slice(0, 2000) : null,
      JSON.stringify(log), content],
  );
  await service.q(
    `UPDATE live_sources SET
        content = CASE WHEN $2 THEN $3 ELSE content END,
        content_at = CASE WHEN $2 THEN now() ELSE content_at END,
        fingerprint = COALESCE($4, fingerprint),
        content_meta = $5::jsonb,
        last_run_id = $6,
        running_since = NULL, running_run_id = NULL,
        next_run_at = CASE WHEN enabled THEN now() + make_interval(secs => $7) ELSE NULL END
      WHERE id = $1 AND running_run_id = $6`,
    [row.id, status === 'updated', content, status === 'failed' ? null : fingerprint, JSON.stringify(meta), runId, Math.round(delayMs / 1000)],
  );
}

/** Claim and start. The run goes on after this returns (Cloud Run runs with CPU always on). */
async function startRun(row, { trigger = 'manual', actor = null, agentSlug = null } = {}) {
  const c = await claim(row.id, { trigger, actor });
  if (c.alreadyRunning) return { runId: c.runId, alreadyRunning: true };
  execute(c.row, c.runId, { agentSlug }).catch(err => console.error('[live-data] run crashed:', err.message));
  return { runId: c.runId, alreadyRunning: false };
}

/** Claim and run to the end (the tick). */
async function runToEnd(row, { trigger = 'schedule', actor = null, agentSlug = null } = {}) {
  const c = await claim(row.id, { trigger, actor });
  if (c.alreadyRunning) return { runId: c.runId, alreadyRunning: true };
  return execute(c.row, c.runId, { agentSlug });
}

module.exports = { startRun, runToEnd, _internals: { capText, costOf } };
