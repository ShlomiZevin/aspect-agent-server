/**
 * Error center (task #903) — one way to record an error on the
 * conversation path, and the reads behind Admin → Errors.
 *
 *   record(err, ctx)    keep one error; never throws, never waits the caller
 *   classify(err)       what kind of error it is (model rate limit, database…)
 *   listGroups(…)       the agent's errors grouped by fingerprint
 *   listOccurrences(…)  every time one group happened
 *   listCases(…)        every time one kind / add-on / trigger failed, every agent (#1065, #1118)
 *   countByAddon(…)     failures per add-on · countByTrigger(…) per trigger and stage (#1118)
 *   handlingOf(…)       one occurrence's handling status, in words (#1065)
 *
 * ── The one rule ───────────────────────────────────────────────────
 *
 * Recording an error must never change or break a conversation. `record`
 * returns at once (the write happens after), swallows every failure of its
 * own, and the caller carries on exactly as it did before the hook existed.
 * Call it as `errorCenter.record(err, {...})` — no `await` needed.
 *
 * ── What is kept ───────────────────────────────────────────────────
 *
 * Where (area + the hook's code), which agent / conversation / message,
 * where the conversation came from (Builder · Customer · Simulation), the
 * kind, a scrubbed message, a few technical facts (error code, HTTP status,
 * a short stack) and a fingerprint. No keys, no prompts — the message and
 * add-on run the error links to hold the full story.
 *
 * ── Grouping ───────────────────────────────────────────────────────
 *
 * The fingerprint is area + kind + code + the message with its numbers and
 * ids blanked, so "conversation 1812 not found" and "conversation 1907 not
 * found" are one line. Groups are computed at read time — one table.
 *
 * ── Kept for three months ──────────────────────────────────────────
 *
 * The management center's error center reads any period of up to 92 days
 * (#1118); Admin → Errors reads the last month (ADMIN_DAYS), as always.
 * Older rows are deleted by the service itself, at most once an hour per
 * process, piggy-backed on recording and reading. No scheduler needed.
 */

const { safeError } = require('../../services/safeError');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const db = require('../../services/db.pg');
const redact = require('../../access/redact');
const registry = require('./errorRegistry');

/** How long a row is kept: the longest period the error center offers (customerProblems.MAX_RANGE_DAYS), in whole days. */
const KEEP_DAYS = process.env.BI_DATA === 'off' ? 93 : 30; // off = a Lybi environment (services/biData.js); elsewhere a month, as before
/** What Admin → Errors (and the MCP's /agents/<slug>/errors) reads. */
const ADMIN_DAYS = 30;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const MAX_MESSAGE = 2000;
const STACK_LINES = 8;

// Areas and kinds are written down once, in the error registry (#1046) —
// what each means, its severity, its names. Add or change them there.
const AREAS = registry.AREA_IDS;
const KINDS = registry.KIND_IDS;
const SOURCES = ['builder', 'customer', 'simulation'];

// ─── Context and "already recorded" ────────────────────────────────
//
// A turn / add-on / background job runs inside withContext({...}) so that
// anything recording deeper down (a model call inside an add-on) knows the
// agent, conversation and add-on without being told. And an error is marked
// once recorded, so the layers above it (add-on → turn) don't count it twice.

const als = new AsyncLocalStorage();
const RECORDED = Symbol('errorCenterRecorded');

/** Run `fn` with these facts added to the current error context. */
function withContext(facts, fn) {
  const parent = als.getStore() || {};
  return als.run({ ...parent, ...facts, detail: { ...(parent.detail || {}), ...((facts && facts.detail) || {}) } }, fn);
}

function currentContext() {
  return als.getStore() || {};
}

function markRecorded(err) {
  if (err && typeof err === 'object') {
    try { Object.defineProperty(err, RECORDED, { value: true }); } catch { /* frozen */ }
  }
}

function wasRecorded(err) {
  return !!(err && typeof err === 'object' && err[RECORDED]);
}

// ─── What kind of error ────────────────────────────────────────────

/**
 * Best guess from the error itself. A hook that knows better passes
 * `ctx.kind` and this is skipped.
 */
function classify(err) {
  const e = err || {};
  const msg = String(e.message || e || '');
  const status = Number(e.status || e.statusCode || (e.response && e.response.status)) || 0;
  const code = String(e.code || (e.cause && e.cause.code) || '');

  // Postgres SQLSTATE codes are five characters (e.g. 23505, 42P01, 57014
  // statement timeout) — checked first so a slow query is not a "model timeout".
  if (/^[0-9A-Z]{5}$/.test(code) || /relation .* does not exist|duplicate key|violates .* constraint|database|connection terminated|too many clients/i.test(msg)) return 'database';
  // Out of prepaid credit at the provider (task #925). OpenAI sends it as a
  // 429, so it must be caught BEFORE the rate limit: retrying is pointless,
  // and it stops every conversation until someone adds credit. Gemini says it
  // as a 402 "Your prepayment credits are depleted" (seen on staging, #975).
  if (code === 'insufficient_quota' || code === 'credit_balance_exhausted'
      || /insufficient_quota|credit_balance_exhausted|no credits remaining|credit balance is too low|exceeded your current quota|billing_hard_limit|prepayment credits are depleted/i.test(msg)) return 'model_no_credit';
  // An addon run that returned but failed our checks (#920) — the model's
  // answer was cut off, empty or not JSON. A setup problem, not a bug.
  if (['output_cut_off', 'empty_output', 'bad_json'].includes(code)) return 'model_bad_answer';
  if (status === 429 || /rate.?limit|too many requests|quota/i.test(msg)) return 'model_rate_limit';
  if (/ETIMEDOUT|ESOCKETTIMEDOUT/.test(code) || e.name === 'AbortError' || /timed? ?out|timeout/i.test(msg)) return 'model_timeout';
  if (/refus|content.?(policy|filter)|safety/i.test(msg)) return 'model_refusal';
  if (/overloaded|model.*(not found|does not exist)|(openai|anthropic|gemini|google).*error/i.test(msg) || status >= 500) return 'model_other';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN/.test(code) || /fetch failed|socket hang up/i.test(msg)) return 'external';
  return 'code';
}

// ─── Scrubbing and fingerprint ─────────────────────────────────────

function scrub(text) {
  return String(text || '')
    .replace(/sk-(?:ant-)?[A-Za-z0-9_-]{10,}/g, 'sk-…')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza…')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer …')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1…@')
    .replace(/(password|passwd|secret|api[_-]?key|token)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2…');
}

/** The message with the parts that differ between repeats blanked out. */
function normalise(message) {
  return String(message || '')
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
    .replace(/\b[a-z]+_[a-z0-9]{6,}\b/g, '<id>')   // crew_x8k2…, run_…, ver_…
    .replace(/\b[0-9a-f]{16,}\b/g, '<id>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** `group` splits otherwise-equal errors (e.g. the same failure in two different add-ons). */
function fingerprintOf({ area, kind, code, message, group }) {
  return crypto.createHash('sha1')
    .update([area, kind, code || '', normalise(message), ...(group ? [group] : [])].join('|'))
    .digest('hex');
}

// ─── Record ────────────────────────────────────────────────────────

/** builder-preview → builder, live → customer, simulation → simulation. */
async function sourceOfConversation(conversationId) {
  if (!conversationId) return null;
  const { rows } = await db.query(
    "SELECT metadata->>'kind' AS kind FROM conversations WHERE id = $1 LIMIT 1",
    [Number(conversationId)],
  );
  const k = rows[0] && rows[0].kind;
  return k === 'live' ? 'customer' : k === 'builder-preview' ? 'builder' : k === 'simulation' ? 'simulation' : null;
}

/** Recorded instead of the text when the conversation has been deleted (#1029). */
const GONE_MESSAGE = '(text removed: the conversation was deleted)';

let lastPrune = 0;
function pruneSoon() {
  if (Date.now() - lastPrune < PRUNE_EVERY_MS) return;
  lastPrune = Date.now();
  db.query(`DELETE FROM error_events WHERE created_at < now() - interval '${KEEP_DAYS} days'`)
    .catch(e => console.warn('[error-center] prune failed:', e.message));
}

/**
 * Every report point's code is registered (errorRegistry.CODES). One that
 * isn't is still recorded as it came — recording never breaks — and says so
 * once per process; scripts/test-error-registry.js fails on it before a deploy.
 */
const warnedCodes = new Set();
function warnIfUnregistered(code, area) {
  if (registry.isRegisteredCode(code, area) || warnedCodes.has(code)) return;
  warnedCodes.add(code);
  console.warn(`[error-center] code "${code}" is not in builder/services/errorRegistry.js — register it there`);
}

async function write(err, ctxIn) {
  const ctx = ctxIn;
  const area = AREAS.includes(ctx.area) ? ctx.area : 'server';
  const kind = KINDS.includes(ctx.kind) ? ctx.kind : classify(err);
  const code = ctx.code ? String(ctx.code).slice(0, 60) : null;
  warnIfUnregistered(code, area);
  const message = scrub((err && err.message) || err || 'Unknown error').slice(0, MAX_MESSAGE) || 'Unknown error';
  const source = SOURCES.includes(ctx.source) ? ctx.source : await sourceOfConversation(ctx.conversationId).catch(() => null);

  const detail = {};
  if (err && err.code) detail.errorCode = String(err.code);
  const status = err && (err.status || err.statusCode);
  if (status) detail.httpStatus = Number(status) || String(status);
  if (err && err.name && err.name !== 'Error') detail.name = String(err.name);
  if (err && err.stack) detail.stack = scrub(String(err.stack).split('\n').slice(0, STACK_LINES).join('\n'));
  if (ctx.detail && typeof ctx.detail === 'object') Object.assign(detail, ctx.detail);

  // A deleted conversation (#1029): the error is still counted, without the
  // link and without its words, which may quote the customer. Decided inside
  // the statement, which waits for a delete in progress (FOR KEY SHARE).
  const { rows: kept } = await db.query(
    `WITH conv AS (SELECT id FROM conversations WHERE id = $2::int FOR KEY SHARE),
          gone AS (SELECT $2::int IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conv) AS yes)
     INSERT INTO error_events
       (agent_slug, conversation_id, message_id, addon_run_id, source, area, kind, code, message, detail, fingerprint)
     SELECT $1, (SELECT id FROM conv), CASE WHEN gone.yes THEN NULL ELSE $3::int END, CASE WHEN gone.yes THEN NULL ELSE $4 END,
            $5, $6, $7, $8, CASE WHEN gone.yes THEN $12 ELSE $9 END, CASE WHEN gone.yes THEN '{}'::jsonb ELSE $10::jsonb END, $11
       FROM gone
     RETURNING message`,
    [
      ctx.agentSlug ? String(ctx.agentSlug).slice(0, 100) : null,
      Number.isInteger(Number(ctx.conversationId)) && ctx.conversationId ? Number(ctx.conversationId) : null,
      Number.isInteger(Number(ctx.messageId)) && ctx.messageId ? Number(ctx.messageId) : null,
      ctx.addonRunId ? String(ctx.addonRunId).slice(0, 64) : null,
      source,
      area,
      kind,
      code,
      message,
      JSON.stringify(detail),
      fingerprintOf({ area, kind, code, message, group: ctx.group }),
      GONE_MESSAGE,
    ],
  );
  pruneSoon();
  // What the alert email may say: the words that were kept.
  const said = (kept && kept[0] && kept[0].message) || message;
  return { area, kind, code, message: said, source, fingerprint: fingerprintOf({ area, kind, code, message, group: ctx.group }), agentSlug: ctx.agentSlug || null, conversationId: ctx.conversationId || null };
}

/**
 * Keep one error. Returns at once; the write happens after and can never
 * throw into the caller.
 *
 * @param {Error|string} err
 * @param {object} ctx
 * @param {string} ctx.area            turn | addon | model | offline | trigger | profiler | live-brain | simulation | server
 * @param {string} [ctx.code]          the hook's own name for it, e.g. 'runtime_failed'
 * @param {string} [ctx.agentSlug]
 * @param {number} [ctx.conversationId]
 * @param {number} [ctx.messageId]     the assistant message of the turn
 * @param {string} [ctx.addonRunId]
 * @param {string} [ctx.source]        builder | customer | simulation — read from the conversation when left out
 * @param {string} [ctx.kind]          overrides classify()
 * @param {object} [ctx.detail]        extra technical facts (no prompts, no secrets)
 */
function record(err, ctx = {}) {
  try {
    markRecorded(err);
    // The surrounding context fills what the caller did not say.
    const store = currentContext();
    const merged = { ...store, ...(ctx || {}), detail: { ...(store.detail || {}), ...((ctx && ctx.detail) || {}) } };
    setImmediate(() => {
      write(err, merged)
        .then(written => { if (written) afterWrite(written); })
        .catch(e => {
          // Never recurse into ourselves; the original error is already in the log.
          console.warn('[error-center] could not record an error:', e.message);
        });
    });
  } catch (e) {
    console.warn('[error-center] could not record an error:', e.message);
  }
}

/**
 * For a catch that logs and carries on ("best-effort"): keep the error
 * unless a deeper hook already did. Same guarantees as record().
 */
function swallowed(err, area, code, extra = {}) {
  if (!wasRecorded(err)) record(err, { area, code, ...extra });
}

/**
 * Same as record(), but resolves once the row is written (or after
 * `timeoutMs`) — for the crash catch-all, which must write before the
 * process exits. Never rejects.
 */
function recordNow(err, ctx = {}, timeoutMs = 2000) {
  markRecorded(err);
  const store = currentContext();
  const merged = { ...store, ...(ctx || {}), detail: { ...(store.detail || {}), ...((ctx && ctx.detail) || {}) } };
  return Promise.race([
    write(err, merged).catch(e => console.warn('[error-center] could not record an error:', e.message)),
    new Promise(r => setTimeout(r, timeoutMs).unref()),
  ]);
}

/** Hooks that run after a write (alerts) — registered by other modules, never throw into record(). */
const afterWriteHooks = [];
function onWrite(fn) { afterWriteHooks.push(fn); }
function afterWrite(written) {
  for (const fn of afterWriteHooks) {
    Promise.resolve().then(() => fn(written)).catch(e => console.warn('[error-center] after-write hook failed:', e.message));
  }
}

// ─── The catch-all (#8) ────────────────────────────────────────────
//
// Records what nothing else caught, then behaves exactly as before:
//  - a route error still goes on to Express's default handler (next(err));
//  - an unhandled rejection / uncaught exception still ends the process
//    with exit code 1, as Node's default does — after the record is
//    written (2 s at most).

/** /api/agents/<slug>/conversations/<id>/… → { agentSlug, conversationId } */
function errorFactsFromUrl(url) {
  const m = String(url || '').match(/^\/api\/agents\/([^/?]+)(?:\/conversations\/(\d+))?/);
  if (!m) return {};
  let slug = m[1];
  try { slug = decodeURIComponent(slug); } catch { /* keep raw */ }
  return { agentSlug: slug, ...(m[2] ? { conversationId: Number(m[2]) } : {}) };
}

/** Express error middleware — mount after the routes. */
function expressCatchAll() {
  return (caught, req, res, next) => {
    // A body the server could not parse: the parser's error quotes it, so it
    // may hold the customer's words. Everything from here on (the record, and
    // Express's own console line) gets an error without them.
    let err = caught;
    const body = err && typeof err.type === 'string' && /^(entity|encoding|charset|request|stream|parameters)\./.test(err.type);
    if (body) {
      err = Object.assign(new Error(`the request body could not be read (${caught.type})`), { status: caught.status, statusCode: caught.statusCode, type: caught.type });
      err.stack = `Error: ${err.message}`;
    }
    if (!wasRecorded(err)) {
      record(err, {
        area: 'server',
        code: 'route_error',
        ...errorFactsFromUrl(req.originalUrl),
        detail: { route: `${req.method} ${redact(String(req.originalUrl || '').split('?')[0]).slice(0, 200)}` },
      });
    }
    next(err);
  };
}

let crashing = false;
function recordCrashThenExit(err, code) {
  if (crashing) return;
  crashing = true;
  console.error(`❌ ${code}:`, safeError(err, { stack: 12 }));
  const e = err instanceof Error ? err : new Error(String(err));
  recordNow(e, { area: 'server', code }).finally(() => process.exit(1));
}

/** Process-level catch-all. Same outcome as Node's default (exit 1), recorded first. */
function installCrashHandlers() {
  process.on('unhandledRejection', reason => recordCrashThenExit(reason, 'unhandled_rejection'));
  process.on('uncaughtException', err => recordCrashThenExit(err, 'uncaught_exception'));
}

// ─── Read ──────────────────────────────────────────────────────────

/** Shared WHERE for the agent's errors in the kept window, plus filters. */
function filterSql({ slug, kind, area, source }, params) {
  params.push(slug);
  const where = [`agent_slug = $${params.length}`, `created_at > now() - interval '${ADMIN_DAYS} days'`];
  if (kind && KINDS.includes(kind)) { params.push(kind); where.push(`kind = $${params.length}`); }
  if (area && AREAS.includes(area)) { params.push(area); where.push(`area = $${params.length}`); }
  if (source && SOURCES.includes(source)) { params.push(source); where.push(`source = $${params.length}`); }
  return where.join(' AND ');
}

// Written down once, in the error registry (#1065).
const STATUSES = registry.STATUSES;

/**
 * The handling status of ONE occurrence (#1065 — the management center's
 * "סטטוס טיפול"), from its group's decision row: no decision = new; a group
 * marked Handled counts as handled for what happened up to that moment, and
 * as `back` for what happened after it (the error came again). Looking at it
 * and Ignored are the group's, whenever it happened.
 * @param {{ status?: string|null, statusAt?: Date|string|null, at: Date|string }} o
 * @returns {'new'|'back'|'looking'|'handled'|'ignored'}
 */
function statusOfOccurrence({ status, statusAt, at }) {
  if (!status || !STATUSES.includes(status)) return 'new';
  if (status === 'handled' && statusAt && new Date(at).getTime() > new Date(statusAt).getTime()) return 'back';
  return status;
}

/**
 * The same as a plain object for a page / the MCP: the status, its Hebrew
 * name (errorRegistry.STATUS_NAMES), and the decision's note, who and when
 * (null when nobody decided yet).
 */
function handlingOf({ status, statusAt, note, by, at }) {
  const id = statusOfOccurrence({ status, statusAt, at });
  const decided = !!status && STATUSES.includes(status) && status !== 'new';
  return {
    status: id,
    name: registry.STATUS_NAMES[id].name,
    note: decided && note ? String(note) : null,
    by: decided && by ? String(by) : null,
    at: decided && statusAt ? new Date(statusAt).toISOString() : null,
  };
}

/**
 * The effective status of a group, in SQL: no decision yet = new; a group
 * marked handled whose errors came back after that = new again (reopened).
 * `g` is the aggregated group, `s` its error_groups row.
 */
const EFFECTIVE_STATUS = `CASE WHEN s.status IS NULL THEN 'new'
       WHEN s.status = 'handled' AND g.last_seen > s.status_at THEN 'new'
       ELSE s.status END`;

/**
 * The agent's error groups: what, where, how many times, first and last
 * seen, how the occurrences split across Builder / Customer / Simulation,
 * and what was decided about it (status + note).
 *
 * @param {object} a
 * @param {string} a.slug
 * @param {string} [a.kind] [a.area] [a.source] [a.status]   filters
 * @param {'recent'|'frequent'} [a.sort]
 */
async function listGroups({ slug, kind, area, source, status, sort, limit }) {
  pruneSoon();
  const params = [];
  const where = filterSql({ slug, kind, area, source }, params);
  params.push(slug);
  const slugParam = params.length;
  let statusWhere = '';
  if (status && STATUSES.includes(status)) { params.push(status); statusWhere = `WHERE ${EFFECTIVE_STATUS} = $${params.length}`; }
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
  const order = sort === 'frequent' ? 'g.count DESC, g.last_seen DESC' : 'g.last_seen DESC';
  const { rows } = await db.query(
    `WITH g AS (
       SELECT fingerprint,
              MIN(area) AS area,
              MIN(kind) AS kind,
              MIN(code) AS code,
              (ARRAY_AGG(message ORDER BY created_at DESC))[1] AS message,
              (ARRAY_AGG(detail ORDER BY created_at DESC))[1] AS last_detail,
              COUNT(*)::int AS count,
              COUNT(DISTINCT conversation_id)::int AS conversations,
              COUNT(*) FILTER (WHERE source = 'builder')::int AS builder,
              COUNT(*) FILTER (WHERE source = 'customer')::int AS customer,
              COUNT(*) FILTER (WHERE source = 'simulation')::int AS simulation,
              MIN(created_at) AS first_seen,
              MAX(created_at) AS last_seen
         FROM error_events
        WHERE ${where}
        GROUP BY fingerprint
     )
     SELECT g.*, ${EFFECTIVE_STATUS} AS status,
            (s.status = 'handled' AND g.last_seen > s.status_at) AS reopened,
            s.note, s.status_by, s.status_at
       FROM g
       LEFT JOIN error_groups s ON s.agent_slug = $${slugParam} AND s.fingerprint = g.fingerprint
       ${statusWhere}
      ORDER BY ${order}
      LIMIT $${params.length}`,
    params,
  );
  return rows.map(r => ({
    fingerprint: r.fingerprint,
    area: r.area,
    kind: r.kind,
    code: r.code,
    message: r.message,
    count: r.count,
    conversations: r.conversations,
    sources: { builder: r.builder, customer: r.customer, simulation: r.simulation },
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    where: whereOf(r.area, r.last_detail),
    status: r.status,
    reopened: !!r.reopened,
    note: r.note || '',
    statusBy: r.status_by || null,
    statusAt: r.status_at || null,
  }));
}

/** The add-on / model / trigger a group is about, in words — "Profile extractor", "gemini-2.5-flash". */
function whereOf(area, detail) {
  const d = detail || {};
  if (d.addon && d.addon.label) return String(d.addon.label);
  if (d.model) return String(d.model);
  if (d.trigger && (d.trigger.name || d.trigger.id)) return String(d.trigger.name || d.trigger.id);
  if (d.route) return String(d.route);
  return null;
}

/** Day buckets (UTC dates, oldest first) for the last `days` days, filled from rows of { day, n }. */
function dayBuckets(rows, days) {
  const byDay = new Map(rows.map(r => [new Date(r.day).toISOString().slice(0, 10), Number(r.n)]));
  const out = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i)).toISOString().slice(0, 10);
    out.push({ day: d, count: byDay.get(d) || 0 });
  }
  return out;
}

/**
 * The strip at the top of Admin → Errors: how many groups per status
 * (effective — a handled group that came back counts as "back"), how many
 * customer conversations an error hit in the last 24 h, and errors per day
 * over the last 14 days.
 */
async function summary({ slug }) {
  const params = [];
  const where = filterSql({ slug }, params);
  params.push(slug);
  const { rows: st } = await db.query(
    `WITH g AS (
       SELECT fingerprint, MAX(created_at) AS last_seen FROM error_events WHERE ${where} GROUP BY fingerprint
     )
     SELECT CASE WHEN s.status = 'handled' AND g.last_seen > s.status_at THEN 'back'
                 ELSE COALESCE(s.status, 'new') END AS status, COUNT(*)::int AS n
       FROM g LEFT JOIN error_groups s ON s.agent_slug = $${params.length} AND s.fingerprint = g.fingerprint
      GROUP BY 1`,
    params,
  );
  const byStatus = { new: 0, back: 0, looking: 0, handled: 0, ignored: 0 };
  for (const r of st) byStatus[r.status] = r.n;
  const { rows: c } = await db.query(
    `SELECT COUNT(DISTINCT conversation_id)::int AS n FROM error_events
      WHERE agent_slug = $1 AND source = 'customer' AND created_at > now() - interval '24 hours'`,
    [slug],
  );
  const { rows: days } = await db.query(
    `SELECT date_trunc('day', created_at AT TIME ZONE 'UTC') AS day, COUNT(*)::int AS n FROM error_events
      WHERE agent_slug = $1 AND created_at > now() - interval '14 days' GROUP BY 1`,
    [slug],
  );
  return { byStatus, customerConversations24h: c[0] ? c[0].n : 0, perDay: dayBuckets(days, 14) };
}

/** One group's occurrences per day over the last 14 days. */
async function groupPerDay({ slug, fingerprint }) {
  const { rows } = await db.query(
    `SELECT date_trunc('day', created_at AT TIME ZONE 'UTC') AS day, COUNT(*)::int AS n FROM error_events
      WHERE agent_slug = $1 AND fingerprint = $2 AND created_at > now() - interval '14 days' GROUP BY 1`,
    [slug, String(fingerprint || '')],
  );
  return dayBuckets(rows, 14);
}

/** How many of the agent's groups are new (incl. reopened) — the Admin menu count. */
async function countNew({ slug }) {
  const params = [];
  const where = filterSql({ slug }, params);
  params.push(slug);
  const { rows } = await db.query(
    `WITH g AS (
       SELECT fingerprint, MAX(created_at) AS last_seen FROM error_events WHERE ${where} GROUP BY fingerprint
     )
     SELECT COUNT(*)::int AS n FROM g
       LEFT JOIN error_groups s ON s.agent_slug = $${params.length} AND s.fingerprint = g.fingerprint
      WHERE ${EFFECTIVE_STATUS} = 'new'`,
    params,
  );
  return rows[0] ? rows[0].n : 0;
}

/**
 * Decide about a group: New → Looking at it → Handled (or Ignored), with
 * a short note on what was done. Handled reopens by itself if the error
 * comes back; Ignored stays quiet.
 */
async function setGroupStatus({ slug, fingerprint, status, note, by }) {
  if (!STATUSES.includes(status)) {
    const e = new Error(`"status" is one of: ${STATUSES.join(', ')}.`);
    e.status = 400;
    throw e;
  }
  const fp = String(fingerprint || '');
  if (!/^[0-9a-f]{40}$/.test(fp)) {
    const e = new Error('Unknown error group.');
    e.status = 400;
    throw e;
  }
  const cleanNote = String(note ?? '').trim().slice(0, 1000);
  await db.query(
    `INSERT INTO error_groups (agent_slug, fingerprint, status, note, status_by, status_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (agent_slug, fingerprint)
     DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, status_by = EXCLUDED.status_by, status_at = now()`,
    [String(slug || ''), fp, status, cleanNote, by ? String(by).slice(0, 60) : null],
  );
  return { fingerprint: fp, status, note: cleanNote };
}

/**
 * Write only the note — the status and its time stay as they are, so a note
 * on a group that came back does not quietly mark it handled again.
 */
async function setGroupNote({ slug, fingerprint, note, by }) {
  const fp = String(fingerprint || '');
  if (!/^[0-9a-f]{40}$/.test(fp)) {
    const e = new Error('Unknown error group.');
    e.status = 400;
    throw e;
  }
  const cleanNote = String(note ?? '').trim().slice(0, 1000);
  await db.query(
    `INSERT INTO error_groups (agent_slug, fingerprint, status, note, status_by)
     VALUES ($1, $2, 'new', $3, $4)
     ON CONFLICT (agent_slug, fingerprint)
     DO UPDATE SET note = EXCLUDED.note, status_by = COALESCE(EXCLUDED.status_by, error_groups.status_by)`,
    [String(slug || ''), fp, cleanNote, by ? String(by).slice(0, 60) : null],
  );
  return { fingerprint: fp, note: cleanNote };
}

/** One group's decision row (or null) — used by alerts. */
async function readGroupRow({ slug, fingerprint }) {
  const { rows } = await db.query(
    'SELECT status, status_at, last_alert_at FROM error_groups WHERE agent_slug = $1 AND fingerprint = $2',
    [String(slug || ''), fingerprint],
  );
  return rows[0] || null;
}

/** How many times this group has happened (in the last month). */
async function countOccurrences({ slug, fingerprint }) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n, MIN(created_at) AS first_seen FROM error_events
      WHERE agent_slug IS NOT DISTINCT FROM $1 AND fingerprint = $2 AND created_at > now() - interval '${ADMIN_DAYS} days'`,
    [slug || null, fingerprint],
  );
  return rows[0] || { n: 0 };
}

/**
 * Claim the right to alert about this group, atomically — so two errors at
 * once (or two server instances) send one email. Allowed when the group is
 * brand new, or was marked handled and came back, and has not alerted
 * since that decision. "Looking at it" and "Ignored" never alert.
 * Resolves true when this caller won the claim.
 */
async function claimAlert({ slug, fingerprint }) {
  const { rows } = await db.query(
    `INSERT INTO error_groups (agent_slug, fingerprint, status, status_at, last_alert_at)
     VALUES ($1, $2, 'new', now(), now())
     ON CONFLICT (agent_slug, fingerprint) DO UPDATE SET last_alert_at = now()
      WHERE error_groups.status IN ('new', 'handled')
        AND (error_groups.last_alert_at IS NULL OR error_groups.last_alert_at < error_groups.status_at)
     RETURNING status`,
    [String(slug || ''), fingerprint],
  );
  return rows.length > 0;
}

/** Every occurrence of one group, newest first. */
async function listOccurrences({ slug, fingerprint, limit }) {
  const params = [];
  const where = filterSql({ slug }, params);
  params.push(String(fingerprint || ''));
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
  const { rows } = await db.query(
    `SELECT id, conversation_id, message_id, addon_run_id, source, area, kind, code, message, detail, created_at
       FROM error_events
      WHERE ${where} AND fingerprint = $${params.length - 1}
      ORDER BY created_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows.map(r => ({
    id: r.id,
    conversationId: r.conversation_id,
    messageId: r.message_id,
    addonRunId: r.addon_run_id,
    source: r.source,
    area: r.area,
    kind: r.kind,
    code: r.code,
    message: r.message,
    detail: r.detail || {},
    createdAt: r.created_at,
  }));
}

/**
 * A trigger's failure, in SQL over error_events `e` + its trigger event `te`
 * (the WhatsApp sender's rows name only the event) (#1118). The stage:
 *   find   looking for the conversations it is due in
 *   fire   running its crew (the crew's add-ons and model calls included)
 *   send   carrying its message to the phone (WhatsApp)
 */
const TRIGGER_STAGES = ['find', 'fire', 'send'];
const SEND_CODES_SQL = `('whatsapp_trigger_not_sent', 'whatsapp_trigger_failed')`;
const IS_TRIGGER_SQL = `(e.area = 'trigger' OR e.detail->'trigger' IS NOT NULL OR e.code IN ${SEND_CODES_SQL})`;
const TRIGGER_ID_SQL = `COALESCE(e.detail->'trigger'->>'id', e.detail->>'triggerId', te.trigger_id)`;
const TRIGGER_STAGE_SQL = `(CASE WHEN e.code = 'trigger_find_due' THEN 'find' WHEN e.code IN ${SEND_CODES_SQL} THEN 'send' ELSE 'fire' END)`;
const TRIGGER_JOIN_SQL = `LEFT JOIN trigger_events te ON te.id = e.detail->>'triggerEventId'`;

/**
 * The cases behind one row of the error center (#1065, #1118) in [from, to),
 * newest first, the whole environment: one KIND, one agent's add-on, or one
 * agent's trigger at one stage. Each with its group's decision row, so the
 * caller can say its handling status, and what names the part that failed
 * (add-on / trigger / error code). `total` = every occurrence, `cases` at
 * most `limit`.
 * @param {{ from: Date, to: Date, limit?: number, kind?: string,
 *   addon?: { agentSlug: string|null, instanceId: string },
 *   trigger?: { agentSlug: string|null, triggerId: string|null, stage: string } }} a
 * @returns {Promise<{ total: number, cases: object[] }>}
 */
async function listCases({ from, to, limit, kind = null, addon = null, trigger = null }) {
  const params = [from, to];
  const where = ['e.created_at >= $1 AND e.created_at < $2'];
  const is = (sql, v) => { params.push(v ?? null); where.push(`${sql} IS NOT DISTINCT FROM $${params.length}::text`); };
  if (kind) {
    is('e.kind', kind);
  } else if (addon) {
    is('e.agent_slug', addon.agentSlug);
    is(`e.detail->'addon'->>'instanceId'`, addon.instanceId);
  } else if (trigger) {
    where.push(IS_TRIGGER_SQL);
    is('e.agent_slug', trigger.agentSlug);
    is(TRIGGER_ID_SQL, trigger.triggerId);
    is(TRIGGER_STAGE_SQL, trigger.stage);
  } else {
    return { total: 0, cases: [] };
  }
  const source = `FROM error_events e ${trigger ? TRIGGER_JOIN_SQL : ''}`;
  const max = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const [{ rows }, { rows: n }] = await Promise.all([
    db.query(
      `SELECT e.id, e.agent_slug, e.conversation_id, e.message_id, e.source, e.area, e.kind, e.code, e.created_at,
              e.detail->'addon'->>'label' AS addon_label,
              e.detail->'trigger'->>'name' AS trigger_name,
              e.detail->>'errorCode' AS error_code,
              c.metadata->>'audience' AS audience,
              s.status AS group_status, s.status_at AS group_status_at, s.note AS group_note, s.status_by AS group_status_by
         ${source}
         LEFT JOIN conversations c ON c.id = e.conversation_id
         LEFT JOIN error_groups s ON s.agent_slug = COALESCE(e.agent_slug, '') AND s.fingerprint = e.fingerprint
        WHERE ${where.join(' AND ')}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ${max}`,
      params,
    ),
    db.query(`SELECT COUNT(*)::int AS n ${source} WHERE ${where.join(' AND ')}`, params),
  ]);
  return { total: n[0] ? n[0].n : rows.length, cases: rows };
}

/** Failures per agent and add-on in [from, to), split by kind and code (#1118): errorCenterOverview words the reasons. */
async function countByAddon({ from, to }) {
  const { rows } = await db.query(
    `SELECT e.agent_slug, e.detail->'addon'->>'instanceId' AS instance_id, e.kind, e.code, e.detail->>'errorCode' AS error_code,
            (array_agg(e.detail->'addon'->>'label' ORDER BY e.created_at DESC))[1] AS label,
            COUNT(*)::int AS n, MAX(e.created_at) AS last_seen
       FROM error_events e
      WHERE e.created_at >= $1 AND e.created_at < $2 AND e.detail->'addon'->>'instanceId' IS NOT NULL
      GROUP BY 1, 2, 3, 4, 5`,
    [from, to],
  );
  return rows;
}

/** Failures per agent, trigger and stage in [from, to) (#1118). `name` null = these rows do not carry it. */
async function countByTrigger({ from, to }) {
  const { rows } = await db.query(
    `SELECT e.agent_slug, ${TRIGGER_ID_SQL} AS trigger_id, ${TRIGGER_STAGE_SQL} AS stage,
            (array_agg(e.detail->'trigger'->>'name' ORDER BY e.created_at DESC) FILTER (WHERE e.detail->'trigger'->>'name' <> ''))[1] AS name,
            COUNT(*)::int AS n, MAX(e.created_at) AS last_seen
       FROM error_events e ${TRIGGER_JOIN_SQL}
      WHERE e.created_at >= $1 AND e.created_at < $2 AND ${IS_TRIGGER_SQL}
      GROUP BY 1, 2, 3`,
    [from, to],
  );
  return rows;
}

module.exports = {
  record, recordNow, swallowed, classify, listGroups, listOccurrences, listCases, countByAddon, countByTrigger, statusOfOccurrence, handlingOf,
  countNew, setGroupStatus, setGroupNote, readGroupRow, countOccurrences, claimAlert, summary, groupPerDay,
  withContext, currentContext, wasRecorded, markRecorded, onWrite,
  expressCatchAll, installCrashHandlers,
  // exported for the offline battery
  _internal: { scrub, normalise, fingerprintOf, write, errorFactsFromUrl },
  AREAS, KINDS, SOURCES, STATUSES, KEEP_DAYS, ADMIN_DAYS, TRIGGER_STAGES,
};
