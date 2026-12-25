/**
 * The management center's "חיוב בפועל" page (task #1068 / #964): what OpenAI
 * and Anthropic really charged, next to our own estimate, for one period.
 *
 *   actual    builder/services/providerSpend.js — the providers' Admin APIs
 *             (the whole organization: every key, every environment, scripts)
 *   estimate  llm_usage of THIS environment × list price (models.service
 *             costOf) — the same numbers as the "שימוש במודלים" page. Calls
 *             routed through Google Vertex (provider '<p>@vertex', #984) are
 *             billed by Google, not by OpenAI / Anthropic, so they are kept
 *             apart (`vertexEstimate`) and left out of the comparison.
 *
 * Compared per provider, per day and per model (a provider's dated model id
 * "gpt-5.5-2026-04-23" is our "gpt-5.5"), and per API key: the key this
 * environment sends is marked, and its tokens are set against ours — the
 * one place where the two sides count exactly the same calls.
 *
 * Days are UTC days, inclusive (the providers bill by UTC day), at most
 * MAX_DAYS. Read-only.
 */

const db = require('../../services/db.pg');
const models = require('../../services/models.service');
const providerSpend = require('./providerSpend');

const MAX_DAYS = 92;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROVIDER_IDS = ['openai', 'anthropic'];
const VERTEX_SUFFIX = '@vertex';

class BadSpendPeriodError extends Error {
  constructor(message) {
    super(message);
    this.code = 'bad_range';
  }
}

const round = (n, d = 6) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);
const todayUtc = () => new Date().toISOString().slice(0, 10);

function daysBetween(fromDay, toDay) {
  const out = [];
  for (let t = Date.parse(`${fromDay}T00:00:00Z`); t <= Date.parse(`${toDay}T00:00:00Z`); t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** "gpt-5.5-2026-04-23" → "gpt-5.5", "claude-3-5-haiku-20241022" → "claude-3-5-haiku". */
function baseModel(id) {
  return String(id || '').replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-\d{8}$/, '');
}

/** The period, checked. Defaults: this UTC month so far. */
function periodOf({ fromDay, toDay } = {}) {
  const today = todayUtc();
  let from = fromDay || `${today.slice(0, 8)}01`;
  let to = toDay || today;
  if (!DAY_RE.test(from) || !DAY_RE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw new BadSpendPeriodError('from and to must be days, YYYY-MM-DD');
  }
  if (from > to) throw new BadSpendPeriodError('from is after to');
  // An Israel "today" can be a UTC tomorrow (00:00–03:00): the providers have no later day.
  if (to > today) to = today;
  if (from > today) from = today;
  if (daysBetween(from, to).length > MAX_DAYS) throw new BadSpendPeriodError(`at most ${MAX_DAYS} days`);
  return { fromDay: from, toDay: to };
}

/**
 * Our side: every llm_usage row of the period, summed per provider × model × UTC day.
 * created_at is a naive UTC timestamp; the bounds go in as text, so no
 * driver time-zone shift applies.
 */
async function estimateRows({ fromDay, toDay }) {
  const { rows } = await db.query(
    `select provider, model, to_char(created_at, 'YYYY-MM-DD') as day,
            count(*)::int as calls,
            coalesce(sum(input_tokens), 0)::bigint as input,
            coalesce(sum(output_tokens), 0)::bigint as output
       from llm_usage
      where created_at >= $1::timestamp and created_at < ($2::date + 1)::timestamp
      group by 1, 2, 3`,
    [fromDay, toDay],
  );
  return rows.map(r => {
    const input = Number(r.input); const output = Number(r.output);
    const search = models.isWebSearchUsage(r.model);
    return {
      provider: String(r.provider || ''),
      model: r.model,
      day: r.day,
      calls: r.calls,
      input: search ? 0 : input,
      output: search ? 0 : output,
      cost: models.costOf(r.model, input, output),
    };
  });
}

function compare(actual, estimate) {
  if (actual == null || estimate == null) return { gap: null, gapPct: null };
  const gap = actual - estimate;
  return { gap: round(gap), gapPct: estimate > 0 ? round((gap / estimate) * 100, 2) : null };
}

/** One provider: the providers' numbers merged with ours. */
function mergeProvider(spend, ours, vertex, days) {
  let estimate = 0; let unpriced = 0; let calls = 0; let input = 0; let output = 0;
  const estDay = new Map(); const estModel = new Map();
  for (const r of ours) {
    calls += r.calls; input += r.input; output += r.output;
    if (r.cost == null) { unpriced += r.calls; continue; }
    estimate += r.cost;
    estDay.set(r.day, (estDay.get(r.day) || 0) + r.cost);
    const m = estModel.get(baseModel(r.model)) || { id: r.model, cost: 0, input: 0, output: 0, calls: 0 };
    m.cost += r.cost; m.input += r.input; m.output += r.output; m.calls += r.calls;
    estModel.set(baseModel(r.model), m);
  }
  const ok = spend.status === 'ok';
  const actDay = new Map((spend.byDay || []).map(d => [d.day, d.usd]));

  // Models: the provider's rows by base id, ours joined in; ours alone after.
  const modelRows = new Map();
  for (const m of spend.byModel || []) {
    // The providers' web-search line ("web search tool calls") is our web-search usage row (#967).
    const k = /web.?search/i.test(m.model) ? models.webSearchUsageId(spend.provider) : baseModel(m.model);
    const row = modelRows.get(k) || { model: k, label: models.labelOf(k), actual: 0, providerInput: 0, providerOutput: 0, estimate: null, ourInput: 0, ourOutput: 0, calls: 0 };
    row.actual += m.usd; row.providerInput += m.input; row.providerOutput += m.output;
    modelRows.set(k, row);
  }
  for (const [k, m] of estModel) {
    const row = modelRows.get(k) || { model: k, label: models.labelOf(m.id), actual: ok ? 0 : null, providerInput: 0, providerOutput: 0, estimate: null, ourInput: 0, ourOutput: 0, calls: 0 };
    row.estimate = (row.estimate || 0) + m.cost; row.ourInput += m.input; row.ourOutput += m.output; row.calls += m.calls;
    modelRows.set(k, row);
  }
  const byModel = [...modelRows.values()]
    .map(r => ({ ...r, actual: round(r.actual), estimate: round(r.estimate ?? 0), ...compare(r.actual, r.estimate ?? 0) }))
    .filter(r => (r.actual || 0) > 0 || r.estimate > 0 || r.providerInput || r.ourInput)
    .sort((a, b) => Math.max(b.actual || 0, b.estimate) - Math.max(a.actual || 0, a.estimate));

  // Keys: the provider's list; this environment's key gets our tokens + estimate.
  const byKey = (spend.byKey || []).map(k => ({
    ...k,
    ...(k.thisEnvironment ? { ourInput: input, ourOutput: output, estimate: round(estimate), ...compare(k.usd, estimate) } : {}),
  })).sort((a, b) => (b.thisEnvironment ? 1 : 0) - (a.thisEnvironment ? 1 : 0) || (b.usd || 0) - (a.usd || 0) || b.input - a.input);

  return {
    provider: spend.provider,
    name: spend.name,
    status: spend.status,
    ...(spend.error ? { error: spend.error } : {}),
    envName: spend.envName,
    keySource: spend.keySource,
    actual: ok ? round(spend.total) : null,
    estimate: round(estimate),
    ...compare(ok ? spend.total : null, estimate),
    unpriced,
    calls,
    input,
    output,
    vertexEstimate: round(vertex.cost),
    vertexCalls: vertex.calls,
    byDay: days.map(day => ({ day, actual: ok ? round(actDay.get(day) || 0) : null, estimate: round(estDay.get(day) || 0) })),
    byModel,
    byKey,
    projects: spend.projects || [],
    keyCostKnown: !!spend.keyCostKnown,
  };
}

/**
 * The page's read.
 * @param {{ fromDay?: string, toDay?: string }} q  UTC days; default this month so far
 * @throws {BadSpendPeriodError}
 */
async function report(q = {}) {
  const period = periodOf(q);
  const days = daysBetween(period.fromDay, period.toDay);
  const [rows, ...spends] = await Promise.all([
    estimateRows(period),
    ...PROVIDER_IDS.map(id => providerSpend.providerSpend(id, period)),
  ]);

  const providers = PROVIDER_IDS.map((id, i) => {
    const ours = rows.filter(r => r.provider === id);
    const vertexRows = rows.filter(r => r.provider === `${id}${VERTEX_SUFFIX}`);
    const vertex = { cost: vertexRows.reduce((s, r) => s + (r.cost || 0), 0), calls: vertexRows.reduce((s, r) => s + r.calls, 0) };
    return mergeProvider(spends[i], ours, vertex, days);
  });

  const withActual = providers.filter(p => p.actual != null);
  const actual = withActual.length ? withActual.reduce((s, p) => s + p.actual, 0) : null;
  const estimate = providers.reduce((s, p) => s + p.estimate, 0);
  // The gap only over providers whose real bill came back.
  const estimateOfActual = withActual.reduce((s, p) => s + p.estimate, 0);

  return {
    ...period,
    timezone: 'UTC',
    maxDays: MAX_DAYS,
    checkedAt: new Date().toISOString(),
    totals: {
      actual: round(actual),
      estimate: round(estimate),
      ...compare(actual, withActual.length ? estimateOfActual : null),
      providersWithActual: withActual.length,
    },
    providers,
  };
}

module.exports = { report, BadSpendPeriodError, MAX_DAYS, _internal: { baseModel, periodOf, mergeProvider, daysBetween } };
