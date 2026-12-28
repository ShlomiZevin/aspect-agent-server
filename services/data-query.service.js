const { Pool } = require('pg');
const biData = require('./biData');
const sqlGeneratorService = require('./sql-generator.service');
const slowQueryService = require('./slow-query.service');
const emptyResultDiagnosis = require('./empty-result-diagnosis.service');
const periodCoverage = require('./period-coverage.service');
const dataThrough = require('./data-through.service');
const coverageService = require('./coverage.service');

const QUERY_TIMEOUT_MS = parseInt(process.env.QUERY_TIMEOUT_MS || '15000');

// Long run (task #134, Shlomi 2026-12-24: "identify long ones and run them as
// a report"). A chat question that hits the 15s timeout gets ONE more run with
// the Reports budget instead of a second 15s attempt. Guarded so it cannot
// pile up on the shared, small data DB:
//   - at most LONG_RUN_MAX_ACTIVE long runs per server instance at a time;
//   - after a long run fails in a conversation, further timeouts there skip it
//     for LONG_RUN_COOLDOWN_MS — on 2026-12-23 one answer fanned out into ten
//     per-store queries and the user waited 8 minutes for "no data".
const LONG_QUERY_TIMEOUT_MS = parseInt(process.env.LONG_QUERY_TIMEOUT_MS || '75000');
const LONG_RUN_MAX_ACTIVE = 1;
const LONG_RUN_COOLDOWN_MS = 5 * 60 * 1000;
let longRunsActive = 0;
const longRunFailedAt = new Map(); // conversationId -> ms of the last failed long run

// A heavy question that finds the long run busy WAITS for it, in order, and
// is told so (2026-12-28: a second user got a 15s timeout and a period the
// model had narrowed on its own). Bounded both ways: at most this many wait,
// for at most this long — past that the user is told the chat is busy and
// offered a retry or a shorter period, at once.
const LONG_RUN_QUEUE_MAX = parseInt(process.env.LONG_RUN_QUEUE_MAX || '3');
const LONG_RUN_QUEUE_MAX_WAIT_MS = parseInt(process.env.LONG_RUN_QUEUE_MAX_WAIT_MS || '90000');
const longRunQueue = []; // { resolve, timer, onPosition }

function notifyQueuePositions() {
  longRunQueue.forEach((entry, index) => entry.onPosition?.(longRunsActive + index));
}

/**
 * Takes a long-run slot, waiting in line when they are all busy.
 * @param {(ahead: number) => void} [onPosition] called on entering the line and whenever it moves
 * @returns {Promise<boolean>} true = slot held (release with releaseLongRunSlot), false = line full or waited too long
 */
function acquireLongRunSlot(onPosition) {
  if (longRunsActive < LONG_RUN_MAX_ACTIVE && longRunQueue.length === 0) {
    longRunsActive++;
    return Promise.resolve(true);
  }
  if (longRunQueue.length >= LONG_RUN_QUEUE_MAX) return Promise.resolve(false);
  return new Promise(resolve => {
    const entry = { resolve, onPosition };
    entry.timer = setTimeout(() => {
      const index = longRunQueue.indexOf(entry);
      if (index !== -1) longRunQueue.splice(index, 1);
      resolve(false);
      notifyQueuePositions();
    }, LONG_RUN_QUEUE_MAX_WAIT_MS);
    longRunQueue.push(entry);
    onPosition?.(longRunsActive + longRunQueue.length - 1);
  });
}

function releaseLongRunSlot() {
  longRunsActive--;
  const next = longRunQueue.shift();
  if (next) {
    clearTimeout(next.timer);
    longRunsActive++;
    next.resolve(true);
  }
  notifyQueuePositions();
}

// The rows of recent long runs. The chat's full-table viewer and Excel
// export re-run the answer's SQL (POST /api/data-query/rerun), and a query
// that needed the long run timed out there at 15s: "HTTP 500" in the viewer
// (2026-12-28). Opening the table right after the answer reads it from here;
// a miss (an old conversation, another instance) re-runs under the long limit.
const LONG_RUN_ROWS_TTL_MS = 30 * 60 * 1000;
const LONG_RUN_ROWS_MAX_ENTRIES = 10;
const LONG_RUN_ROWS_MAX_ROWS = 100000;
const longRunRows = new Map(); // `${schema}\n${sql}` -> { columns, rows, at }

function rememberLongRunRows(schema, sql, result) {
  if (result.rows.length > LONG_RUN_ROWS_MAX_ROWS) return;
  longRunRows.delete(`${schema}\n${sql}`);
  longRunRows.set(`${schema}\n${sql}`, { columns: result.fields?.map(f => f.name) || [], rows: result.rows, at: Date.now() });
  while (longRunRows.size > LONG_RUN_ROWS_MAX_ENTRIES) longRunRows.delete(longRunRows.keys().next().value);
}

// Pre-flight estimate (#134): the planner's total cost from a plain EXPLAIN
// (no execution, ~0.1s). At or above this cost the query starts as a long run
// right away instead of first burning 15s on a timeout. Calibrated 2026-12-25
// on the last 30 days of chat SQL: 200K flagged 51/57 Bigud timeouts and 1/112
// Bigud queries that finished in time. A false flag only means the query runs
// under the longer limit and the user is told it is heavy.
const HEAVY_QUERY_COST = parseInt(process.env.HEAVY_QUERY_COST || '200000');
// Above this the query does not finish even as a long run: of 10 past timeouts
// re-run under 75s, 5 of 6 between 200K and 1.5M finished, all 4 from 1.7M up
// did not. Such a query is sent back once for a cheaper rewrite and otherwise
// not run at all — the user gets the "shorter period?" offer at once instead
// of after a 75s wait.
const TOO_HEAVY_QUERY_COST = parseInt(process.env.TOO_HEAVY_QUERY_COST || '2000000');
const EXPLAIN_TIMEOUT_MS = 3000;

const SCHEMA_RE = /^[a-z0-9_]+$/i;
const TABLE_RE  = /^[a-z0-9_]+$/i;

const TABLE_REF = /\b(FROM|JOIN)\s+([a-z_]\w*\.[a-z_]\w*)(?:\s+(?:AS\s+)?(?!(?:ON|JOIN|WHERE|LEFT|RIGHT|INNER|FULL|CROSS|GROUP|ORDER|LIMIT)\b)([a-z_]\w*))?/gi;
const DATE_LIKE = /(date|day|month|week|year|period)/i;

/**
 * Returns the table name when the SQL joins a table to ITSELF in one FROM
 * clause on a key with no date equality, then aggregates — the fan-out that
 * multiplies every SUM by the rows per key on the other side. Caught live
 * 2026-12-10: "top 5 stores, Nov vs Oct" joined daily rows of November to
 * daily rows of October on store_number, reporting ₪39.5M for a store whose
 * real November was ₪1.27M (x31). Aggregating each period in its own CTE and
 * then joining is the correct shape and is not flagged.
 */
function findFanOutSelfJoin(sql) {
  const text = String(sql || '');
  if (!/\b(SUM|COUNT|AVG)\s*\(/i.test(text)) return null;
  const refs = [...text.matchAll(TABLE_REF)].map(m => ({
    kind: m[1].toUpperCase(), table: m[2].toLowerCase(), alias: m[3] || null, start: m.index, end: m.index + m[0].length,
  }));
  for (let i = 0; i < refs.length; i++) {
    for (let j = i + 1; j < refs.length; j++) {
      const a = refs[i], b = refs[j];
      if (b.kind !== 'JOIN' || a.table !== b.table) continue;
      // Same FROM clause: no subquery or CTE boundary in between.
      if (/\bSELECT\b|\)/i.test(text.slice(a.end, b.start))) continue;
      const on = (text.slice(b.end).match(/^\s+ON\s+([\s\S]*?)(?=\b(?:LEFT|RIGHT|INNER|FULL|CROSS|JOIN|WHERE|GROUP|ORDER|LIMIT)\b|\)|;|$)/i) || [])[1] || '';
      const datesMatched = [...on.matchAll(/\w+\.(\w+)\s*=\s*\w+\.(\w+)/g)].some(m => DATE_LIKE.test(m[1]) && DATE_LIKE.test(m[2]));
      if (!datesMatched) return b.table;
    }
  }
  return null;
}

/**
 * Data Query Service
 *
 * Generic service for querying customer data schemas.
 * Handles the full flow: question → SQL → results.
 *
 * Accepts an optional pool in the constructor so zer4u (and future schemas
 * on dedicated databases) can use their own connection without affecting others.
 */
class DataQueryService {
  constructor(pool = null) {
    if (pool) {
      this.pool = pool;
    } else if (biData.off()) {
      this.pool = biData.refusingPool();
    } else {
      this.pool = new Pool({
        host:     process.env.DB_HOST,
        port:     process.env.DB_PORT,
        database: process.env.DB_NAME,
        user:     process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        max: 5
      });
      this.pool.on('error', (err) => {
        console.error('[data-query.service] Unexpected pool error:', err.message);
      });
    }
  }

  /**
   * Query data by asking a natural language question.
   *
   * @param {string} question - Natural language question
   * @param {string} customerSchema - Customer schema name (e.g., 'zer4u')
   * @param {Object} options
   * @param {number} options.maxRows - Safety-valve row cap applied only when the generated SQL
   *   has no LIMIT of its own (default: 20000). This is not a business limit — callers should not
   *   need to pass a low value just to keep chat replies short; that's the crew's job when it
   *   decides how much of `data` to write out in prose. The full `data` array (up to this cap)
   *   always flows through to the data_table viewer/Excel export, so that surface never truncates
   *   in practice.
   * @param {number} options.timeout - Statement timeout in ms (default: QUERY_TIMEOUT_MS)
   * @param {string} options.agentName - Schema-level agent identifier for slow-query logging (e.g., 'zer4u')
   * @param {string} options.llmAgentName - Canonical agent name for LLM usage logging (e.g., 'Zer4U' from agent config)
   * @param {string} options.conversationId - Conversation ID for usage logging
   * @param {number|string} options.userId - User ID for usage logging
   * @returns {Promise<Object>} { sql, data, rowCount, explanation, confidence, duration, columns }
   */
  async queryByQuestion(question, customerSchema, options = {}) {
    const {
      maxRows = 1000000,
      agentName = customerSchema,
      llmAgentName,
      usageContext,
      conversationId,
      userId,
    } = options;
    let timeout = options.timeout ?? QUERY_TIMEOUT_MS;
    // Chat (the default budget, with a conversation) gets the long run; Insights
    // already runs under its own long budget, scripts and admin calls have no
    // conversation.
    const longRunAllowed = options.longRun ?? (timeout === QUERY_TIMEOUT_MS && !!conversationId);
    let longRun = false;

    console.log(`Data Query: question for schema "${customerSchema}": "${question}"`);

    // ── Capability gate (Stage 2) — datasets with a manifest only ─────────
    // Deterministic, zero-LLM pre-flight: unambiguous questions about absent
    // dimensions refuse structurally BEFORE any SQL is generated (invariant
    // across runs, ~0s instead of a generation+query round-trip), and
    // unresolved client vocabulary is detected so the answer names it
    // instead of hunting for fields that do not exist. Datasets without a
    // manifest skip all of this — behavior unchanged.
    const manifest = require('./dataset-manifest').get(customerSchema);
    let gateUnresolvedTerms = [];
    if (manifest) {
      const gate = require('./capability-gate.service').check(question, manifest);
      if (gate.action === 'refuse') {
        console.log(`   Capability gate: refused ("${gate.refusal.dimension}" is absent) — no SQL generated`);
        return {
          error: false, refused: true,
          refusal: gate.refusal,
          message: `${gate.refusal.reason} ${gate.refusal.roadmap}`,
          sql: null, explanation: null, confidence: null,
          data: [], rowCount: 0,
          annotations: { capabilityRefusal: gate.refusal },
        };
      }
      gateUnresolvedTerms = gate.unresolvedTerms;
      if (gateUnresolvedTerms.length) {
        console.log(`   Capability gate: unresolved vocabulary detected — ${gateUnresolvedTerms.map(t => t.terms[0]).join('; ')}`);
      }
    }

    // Anchor relative expressions to the data, not the wall clock. Insights
    // has always passed this; chat never did, so "the last 7 days" asked in
    // chat searched a week that the export does not contain and came back
    // empty. Resolved here rather than in each agent's crew file so every
    // client — including the next one added — gets it without a code change.
    let dataThroughDate = options.dataThroughDate;
    if (!dataThroughDate) {
      dataThroughDate = await dataThrough.resolveDataThrough(this.pool, customerSchema).catch(() => null);
    }

    const startTime = Date.now();
    // Up to 3 attempts: the LLM occasionally emits SQL that errors at execution
    // (ambiguous column, SUM on a TEXT column, a wrong column name). On a non-timeout
    // execution error we feed the exact DB error back to the generator so it fixes
    // that specific problem, then re-run. Only the FINAL outcome is logged, so a
    // question that succeeds on retry records no error.
    const MAX_ATTEMPTS = 3;
    const BUDGET_MULTIPLIER = 2.5; // total query-phase wall clock, as a multiple of one timeout
    let prevError = null, prevSql = null;
    let rewroteForCost = false;

    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        let sql, explanation, confidence;

        // Step 1: Generate SQL — no DB connection held during the LLM call
        try {
          const generated = await sqlGeneratorService.generateSQL(question, customerSchema, {
            agentName: llmAgentName || agentName,
            usageContext,
            conversationId,
            userId,
            previousError: attempt > 1 ? prevError : undefined,
            previousSql: attempt > 1 ? prevSql : undefined,
            // The date the data actually ends, so relative windows anchor to it
            // instead of CURRENT_DATE — see _buildDataRecencySection.
            dataThroughDate,
          });
          sql = generated.sql;
          explanation = generated.explanation;
          confidence = generated.confidence;
          // Log the raw SQL BEFORE validation — otherwise a validation rejection
          // (e.g. the forbidden-keyword guard) leaves no trace of what was
          // actually generated, in either the console or the slow-query DB row,
          // making false positives there un-debuggable after the fact.
          console.log(`   [attempt ${attempt}] Generated SQL (confidence: ${confidence}): ${sql}`);
          // Safety guard: sql-generator validates too, but enforce here as the last line of defence
          this._validateSQL(sql);
          // A fan-out self-join runs fine and returns plausible, multiplied
          // numbers — nothing downstream can tell. Sent back for a rewrite while
          // attempts remain; the last attempt runs as written rather than fail.
          const selfJoin = findFanOutSelfJoin(sql);
          if (selfJoin && attempt < MAX_ATTEMPTS) {
            console.log(`   [attempt ${attempt}] Fan-out self-join on ${selfJoin}, asking for a rewrite`);
            prevError = `Your query joins ${selfJoin} to itself on a key without matching dates, then aggregates. Every row of one side is repeated for every matching row of the other (a daily table: ~30x per month), so every SUM is multiplied. Aggregate each period on its own first — one CTE per period grouped by the key, then join the CTEs — or use one pass with SUM(x) FILTER (WHERE date BETWEEN ...) per period.`;
            prevSql = sql;
            continue;
          }
          // Ensure the query can't return more rows than the caller allows
          sql = this._enforceLimit(sql, maxRows);
        } catch (error) {
          const duration = Date.now() - startTime;
          // Real bug found 2026-08-07 via scripts/test-insights-battery.js: a
          // GENERATION-step failure (most commonly the LLM's own JSON response
          // being malformed — e.g. "Bad escaped character in JSON" from an
          // unescaped backslash inside the "sql" string it wrote) used to
          // return here immediately with ZERO retries, despite MAX_ATTEMPTS=3
          // existing right here in this same loop and already being used for
          // the EXECUTION-step error a few lines below. One JSON hiccup was
          // killing the whole investigation outright even though attempts
          // remained. Now retries the same way execution errors already do,
          // reusing the identical previousError/previousSql self-correction
          // channel sql-generator.service.js already reads — just fed a
          // parse-failure message instead of a Postgres error message.
          const canRetry = attempt < MAX_ATTEMPTS;
          if (canRetry) {
            console.log(`   [attempt ${attempt}] SQL generation failed, retrying: ${error.message}`);
            prevError = `Your previous response could not be parsed as valid JSON: ${error.message}. Common cause: a literal backslash inside the "sql" string (e.g. a regex or LIKE pattern) written as \\d instead of \\\\d, or a raw line break instead of \\n. Re-check escaping and return valid JSON this time.`;
            prevSql = null; // no valid SQL was produced — nothing real to show back
            continue;
          }
          slowQueryService.logSlowQuery({
            agentName, schemaName: customerSchema, question, sql: sql ?? '',
            durationMs: duration, queryType: 'error', errorMessage: error.message,
          }).catch(() => {});
          return { error: true, timeout: false, message: error.message, sql: null, explanation: null, confidence: null, data: [], rowCount: 0 };
        }

        // Step 2: Execute — connection acquired only now
        const client = await this.pool.connect();
        try {
          if (longRunAllowed && !longRun && !this._longRunCoolingDown(conversationId)) {
            const cost = await this._estimateCost(client, sql);
            if (cost != null && cost >= TOO_HEAVY_QUERY_COST) {
              if (!rewroteForCost && attempt < MAX_ATTEMPTS) {
                rewroteForCost = true;
                console.log(`   [attempt ${attempt}] Estimated cost ${Math.round(cost)} >= ${TOO_HEAVY_QUERY_COST}, asking for a cheaper rewrite`);
                prevError = await this._timeoutHint(customerSchema, LONG_QUERY_TIMEOUT_MS, { keepPeriod: true });
                prevSql = sql;
                continue;
              }
              console.log(`   [attempt ${attempt}] Estimated cost ${Math.round(cost)} >= ${TOO_HEAVY_QUERY_COST}, not run`);
              slowQueryService.logSlowQuery({
                agentName, schemaName: customerSchema, question, sql,
                durationMs: Date.now() - startTime, queryType: 'timeout',
                errorMessage: `Not run: estimated cost ${Math.round(cost)} is beyond what finishes in ${Math.round(LONG_QUERY_TIMEOUT_MS / 1000)} seconds`,
              }).catch(() => {});
              return {
                error: true, timeout: true,
                message: this._getTimeoutMessage(LONG_QUERY_TIMEOUT_MS, { notRun: true }),
                sql, explanation, confidence, data: [], rowCount: 0,
                annotations: gateUnresolvedTerms.length ? { unresolvedTerms: gateUnresolvedTerms } : null,
              };
            }
            if (cost != null && cost >= HEAVY_QUERY_COST) {
              if (!await this._takeLongRunSlot(conversationId)) {
                return this._longRunBusyResult({ agentName, customerSchema, question, sql, explanation, confidence, startTime, gateUnresolvedTerms });
              }
              longRun = true;
              timeout = LONG_QUERY_TIMEOUT_MS;
              console.log(`   [attempt ${attempt}] Estimated cost ${Math.round(cost)} >= ${HEAVY_QUERY_COST}, starting as a long run (${timeout}ms)`);
              this._announceLongRun(
                conversationId,
                `Heavy question - this one takes longer than usual (up to ${Math.round(timeout / 1000)} seconds)`,
                timeout
              );
            }
          }
          await client.query(`SET statement_timeout = ${timeout}`);
          const result = await client.query(sql);
          const duration = Date.now() - startTime;

          console.log(`   Query done in ${duration}ms, ${result.rows.length} rows (attempt ${attempt}${longRun ? ', long run' : ''})`);

          // A long run is always logged: it is the list of questions that need
          // a summary or an index, whether or not it made it in time.
          if (longRun || duration > slowQueryService.threshold) {
            slowQueryService.logSlowQuery({
              agentName, schemaName: customerSchema, question, sql,
              durationMs: duration, rowsReturned: result.rows.length, queryType: longRun ? 'long' : 'slow',
            }).catch(() => {});
          }
          if (longRun) rememberLongRunRows(customerSchema, sql, result);

          // Zero rows is ambiguous — a genuine "none" and an unsatisfiable
          // predicate look identical to the caller. Probe for the second case
          // so the answer can say which one it is. Only runs on empty results,
          // so it costs nothing on the normal path.
          let emptyReason = null;
          if (result.rows.length === 0) {
            emptyReason = await emptyResultDiagnosis
              .diagnoseEmptyResult(this.pool, sql, { schemaHint: customerSchema })
              .catch(() => null);
            if (emptyReason) console.log(`   Empty result explained: ${emptyReason.relation}."${emptyReason.column}" is all-NULL`);
          }

          // Structural, not prose: an answer whose newest period is four days
          // long must say so in both surfaces, and a model cannot forget a field.
          const coverage = periodCoverage.computeCoverage({ dataThroughDate, sql, rows: result.rows });

          // Stage-2 answer-contract annotations (manifest datasets only) —
          // deterministic facts the renderer MUST surface: measure basis,
          // partial last day, known exclusions, entity/scope mismatches,
          // unresolved vocabulary. Never blocks: a failure yields null.
          const annotations = manifest
            ? await this._buildAnnotations({ manifest, question, sql, dataThroughDate, unresolvedTerms: gateUnresolvedTerms })
            : null;

          return {
            sql, explanation, confidence,
            data: result.rows,
            rowCount: result.rows.length,
            duration,
            columns: result.fields?.map(f => f.name) || [],
            emptyReason,
            dataThroughDate: dataThroughDate || null,
            coverage,
            annotations,
            // Stage 3: lets the renderer apply manifest-gated presentation rules
            // (answer-first line) even when nothing else was annotated.
            manifestActive: !!manifest,
          };

        } catch (error) {
          const duration = Date.now() - startTime;
          const isTimeout = error.message?.includes('canceling statement due to statement timeout')
            || error.message?.includes('Query read timeout')
            || error.code === '57014';

          let skippedLongRun = false;
          if (isTimeout && longRunAllowed && !longRun) {
            if (this._longRunCoolingDown(conversationId)) {
              // A long run already failed in this conversation: answer now
              // instead of making the user wait through another one.
              skippedLongRun = true;
            } else if (await this._takeLongRunSlot(conversationId)) {
              longRun = true;
              timeout = LONG_QUERY_TIMEOUT_MS;
              console.log(`   [attempt ${attempt}] SQL timeout, retrying as a long run (${timeout}ms)`);
              this._announceLongRun(
                conversationId,
                `Heavy question - running it longer than usual (up to ${Math.round(timeout / 1000)} seconds)`,
                timeout
              );
              prevError = await this._timeoutHint(customerSchema, QUERY_TIMEOUT_MS, { keepPeriod: true });
              prevSql = sql;
              continue;
            } else {
              // The line is full or did not move in time. Never the 15s retry
              // here: its hint lets the model narrow the period the user asked for.
              return this._longRunBusyResult({ agentName, customerSchema, question, sql, explanation, confidence, startTime, gateUnresolvedTerms });
            }
          }
          if (isTimeout && longRun) longRunFailedAt.set(conversationId, Date.now());

          // Retry on a fixable (non-timeout) error while attempts remain; timeouts get one
          // retry too (the model may rewrite to a materialized view), but no more.
          // A timeout retry is only worth taking if there is time left to take it.
          // Two full 75s timeouts plus generation overhead is ~3 minutes of dead
          // wall-clock for a question that is expensive for structural reasons —
          // the budget stops that at the point it stops being a retry and starts
          // being a second failure.
          const budgetLeft = (Date.now() - startTime) + timeout <= timeout * BUDGET_MULTIPLIER;
          // A long run that timed out is final: the user has already waited for it.
          const canRetry = !skippedLongRun && attempt < MAX_ATTEMPTS
            && (!isTimeout || (!longRun && attempt < 2 && budgetLeft));
          if (canRetry) {
            console.log(`   [attempt ${attempt}] SQL ${isTimeout ? 'timeout' : 'error'}, retrying: ${error.message}`);
            prevError = isTimeout ? await this._timeoutHint(customerSchema, timeout) : error.message;
            prevSql = sql;
            continue;
          }

          slowQueryService.logSlowQuery({
            agentName, schemaName: customerSchema, question, sql: sql ?? '',
            durationMs: duration, queryType: isTimeout ? 'timeout' : 'error',
            errorMessage: longRun ? `Long run: ${error.message}`
              : skippedLongRun ? `${error.message} (long run skipped: an earlier one in this conversation failed)`
              : error.message,
          }).catch(() => {});

          return {
            error: true, timeout: isTimeout,
            // Report the timeout THIS query actually ran under, not the module
            // default — Insights passes 75s, so a message saying "stopped after
            // 15 seconds" sent anyone debugging it looking in the wrong place.
            message: isTimeout ? this._getTimeoutMessage(timeout) : error.message,
            sql, explanation, confidence, data: [], rowCount: 0,
            // On failure, unresolved vocabulary is the most valuable thing we
            // can say — "the field you named does not exist in this feed" ends
            // a retry marathon; a bare SQL error invites another attempt.
            annotations: gateUnresolvedTerms.length ? { unresolvedTerms: gateUnresolvedTerms } : null,
          };

        } finally {
          await client.query('RESET statement_timeout').catch(() => {});
          client.release();
        }
      }
    } finally {
      if (longRun) releaseLongRunSlot();
    }
  }

  /**
   * @private — a long-run slot for this conversation's question, waiting in
   * line when needed; the chat is told its place and every move of the line.
   */
  async _takeLongRunSlot(conversationId) {
    let lastAhead = null;
    return acquireLongRunSlot(ahead => {
      if (ahead === lastAhead) return;
      lastAhead = ahead;
      console.log(`   Long run busy: waiting in line, ${ahead} ahead`);
      const thinkingService = require('./thinking.service');
      thinkingService.addProcessingStep(conversationId, `Waiting in line - ${ahead} heavy question(s) ahead`, {
        longRun: true,
        queued: true,
        ahead,
        limitSeconds: Math.round(LONG_QUERY_TIMEOUT_MS / 1000),
        elapsedMs: thinkingService.getElapsedMs(conversationId),
      });
    });
  }

  /** @private — the answer when the line was full or did not move in time */
  _longRunBusyResult({ agentName, customerSchema, question, sql, explanation, confidence, startTime, gateUnresolvedTerms }) {
    console.log('   Long run busy: line full or wait exceeded, not run');
    slowQueryService.logSlowQuery({
      agentName, schemaName: customerSchema, question, sql: sql ?? '',
      durationMs: Date.now() - startTime, queryType: 'timeout',
      errorMessage: `Not run: other heavy questions were running (line of ${LONG_RUN_QUEUE_MAX}, up to ${Math.round(LONG_RUN_QUEUE_MAX_WAIT_MS / 1000)}s wait)`,
    }).catch(() => {});
    return {
      error: true, timeout: true,
      message: 'Several heavy questions are being answered right now, and this one could not start in time, so it was not run.\n\n'
        + 'Tell the user this plainly, and OFFER to run the same question again in a minute, or for a shorter period. '
        + 'Do NOT narrow it yourself and present that as the answer — ask first. Do NOT split it into many smaller data calls in this reply.',
      sql, explanation, confidence, data: [], rowCount: 0,
      annotations: gateUnresolvedTerms.length ? { unresolvedTerms: gateUnresolvedTerms } : null,
    };
  }

  /**
   * Execute a pre-generated SQL query directly (admin use only).
   *
   * @param {string} sql - The SQL query to execute
   * @param {Object} options
   * @returns {Promise<Object>} { data, rowCount, columns, duration }
   */
  async executeSQL(sql, options = {}) {
    const { timeout = 30000 } = options;

    this._validateSQL(sql);

    const client = await this.pool.connect();
    try {
      await client.query(`SET statement_timeout = ${timeout}`);
      const startTime = Date.now();
      const result = await client.query(sql);
      const duration = Date.now() - startTime;

      console.log(`   executeSQL done in ${duration}ms, ${result.rows.length} rows`);
      return {
        data: result.rows,
        rowCount: result.rows.length,
        columns: result.fields?.map(f => f.name) || [],
        duration,
      };
    } catch (error) {
      console.error('SQL execution failed:', error.message);
      throw error;
    } finally {
      await client.query('RESET statement_timeout').catch(() => {});
      client.release();
    }
  }

  /**
   * Get sample data from a table.
   * @param {string} customerSchema
   * @param {string} tableName
   * @param {number} limit
   */
  async getSampleData(customerSchema, tableName, limit = 10) {
    this._validateIdentifiers(customerSchema, tableName);
    return this.executeSQL(`SELECT * FROM ${customerSchema}.${tableName} LIMIT ${parseInt(limit)}`);
  }

  /**
   * Get row count, column count, and 5-row sample for a table.
   * @param {string} customerSchema
   * @param {string} tableName
   */
  async getTableStats(customerSchema, tableName) {
    this._validateIdentifiers(customerSchema, tableName);

    // Use pool.query() (not a single client) so the three queries run truly in parallel,
    // each on its own connection automatically acquired and released by the pool.
    const [countResult, colResult, sampleResult] = await Promise.all([
      this.pool.query(`SELECT COUNT(*) AS count FROM ${customerSchema}.${tableName}`),
      this.pool.query(
        `SELECT COUNT(*) AS count FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
        [customerSchema, tableName]
      ),
      this.pool.query(`SELECT * FROM ${customerSchema}.${tableName} LIMIT 5`),
    ]);

    return {
      rowCount:    parseInt(countResult.rows[0].count),
      columnCount: parseInt(colResult.rows[0].count),
      sampleData:  sampleResult.rows,
    };
  }

  /** @private — injected at the end of generated SQL when no LIMIT is present */
  _enforceLimit(sql, maxRows) {
    if (/\bLIMIT\b/i.test(sql)) return sql;
    const clean = sql.trimEnd().replace(/;+$/, '');
    return `${clean}\nLIMIT ${maxRows}`;
  }

  /** @private — rejects any SQL that contains DDL/DML keywords */
  _validateSQL(sql) {
    // Word-boundary match, not a raw substring check — `upper.includes('CREATE')`
    // used to false-positive on any query selecting a `created_at` column
    // (contains "CREATE"), `updated_at` (contains "UPDATE"), or an alias like
    // `dropoff_rate`/`drop_pct` (contains "DROP"), rejecting perfectly valid
    // SELECTs. \b anchors require an actual word-break around the keyword, so
    // real DDL/DML ("CREATE TABLE", "DROP INDEX") still matches.
    const forbidden = ['DROP', 'DELETE', 'UPDATE', 'INSERT', 'TRUNCATE', 'ALTER', 'CREATE'];
    const upper = sql.toUpperCase();
    for (const kw of forbidden) {
      if (new RegExp(`\\b${kw}\\b`).test(upper)) throw new Error(`SQL contains forbidden keyword: ${kw}`);
    }
  }

  /** @private — guards getSampleData / getTableStats against injection via identifier args */
  _validateIdentifiers(schema, table) {
    if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name: ${schema}`);
    if (!TABLE_RE.test(table))   throw new Error(`Invalid table name: ${table}`);
  }

  /** @private */
  /**
   * A timeout is not a fixable-error retry: the shape is expensive for
   * structural reasons, so "try again" without telling the model what is
   * cheaper just buys the same timeout twice. The schema's real
   * pre-aggregated views are read live from pg_matviews rather than named in
   * a per-client string — every dataset gets whatever it actually has, and a
   * schema with no views gets honest advice instead of a phantom table name.
   */
  async _timeoutHint(customerSchema, timeout, { keepPeriod = false } = {}) {
    let views = [];
    try {
      const { rows } = await this.pool.query(
        'SELECT matviewname FROM pg_matviews WHERE schemaname = $1 ORDER BY matviewname',
        [customerSchema]
      );
      views = rows.map(r => `${customerSchema}.${r.matviewname}`);
    } catch { /* the hint is best-effort; a failed lookup must not mask the timeout */ }

    const base = `Query timed out after ${timeout}ms. Do NOT re-send the same shape — it will time out again. Rewrite it to read less data.`;
    // The long run answers the question as asked: narrowing the period there
    // would return a different answer than the user requested, unannounced.
    if (keepPeriod) {
      const viewsLine = views.length
        ? ` Pre-aggregated materialized views are far cheaper than the raw fact table: ${views.join(', ')}. Use the one whose grain matches the question.`
        : '';
      return `${base}${viewsLine} Keep EXACTLY the period, stores and filters the question asks for — never narrow them; the query now gets a longer time budget.`;
    }
    return views.length
      ? `${base} This schema has pre-aggregated materialized views that are far cheaper than the raw fact table: ${views.join(', ')}. Use the one whose grain matches the question. If none matches the grain, aggregate from the closest coarser view rather than the fact table, or narrow the date range.`
      : `${base} There are no pre-aggregated views in this schema, so narrow the date range, reduce the number of grouping columns, or drop joins that are not needed for the answer.`;
  }

  /** @private — a failed long run in this conversation blocks further ones for a while */
  _longRunCoolingDown(conversationId) {
    const failedAt = longRunFailedAt.get(conversationId);
    return !!failedAt && Date.now() - failedAt < LONG_RUN_COOLDOWN_MS;
  }


  /**
   * Rows of a long run of exactly this SQL in the last 30 minutes, or null.
   * @returns {{columns: string[], rows: Object[], rowCount: number}|null}
   */
  getRecentLongRunRows(schema, sql) {
    const hit = longRunRows.get(`${schema}\n${sql}`);
    if (!hit) return null;
    if (Date.now() - hit.at > LONG_RUN_ROWS_TTL_MS) {
      longRunRows.delete(`${schema}\n${sql}`);
      return null;
    }
    return { columns: hit.columns, rows: hit.rows, rowCount: hit.rows.length };
  }

  /** The long-run time limit (ms) — the full-table re-run uses it too. */
  get longQueryTimeoutMs() {
    return LONG_QUERY_TIMEOUT_MS;
  }

  /**
   * @private — tells the chat a long run has started. The metadata is what the
   * client's long-run notice reads (the description stays for the steps panel):
   * the run's limit, and how long the turn had already taken, so the notice's
   * clock counts from the question, not from the moment the notice appeared.
   */
  _announceLongRun(conversationId, description, limitMs) {
    const thinkingService = require('./thinking.service');
    thinkingService.addProcessingStep(conversationId, description, {
      longRun: true,
      limitSeconds: Math.round(limitMs / 1000),
      elapsedMs: thinkingService.getElapsedMs(conversationId),
    });
  }

  /**
   * @private — the planner's total cost for `sql`, without running it; null when
   * EXPLAIN itself fails (the query then runs as usual and reports its own error).
   */
  async _estimateCost(client, sql) {
    try {
      await client.query(`SET statement_timeout = ${EXPLAIN_TIMEOUT_MS}`);
      const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`);
      return rows[0]?.['QUERY PLAN']?.[0]?.Plan?.['Total Cost'] ?? null;
    } catch {
      return null;
    }
  }

  _getTimeoutMessage(timeoutMs = QUERY_TIMEOUT_MS, { notRun = false } = {}) {
    const what = notRun
      ? `The query was estimated to need more than ${Math.round(timeoutMs / 1000)} seconds, so it was not run.`
      : `The query took too long and was automatically stopped after ${Math.round(timeoutMs / 1000)} seconds.`;
    return `${what}\n\nIt has been logged in the Query Optimizer dashboard where an admin can analyze it and create the necessary database indexes to make similar queries much faster.\n\nTell the user this question reads more data than can be answered right now, and OFFER to run the same question for a shorter period (e.g. the last 3 months) or a narrower scope (one store, one category). Do NOT narrow it yourself and present that as the answer — ask first. Do NOT split it into many smaller data calls in this reply.`;
  }

  /**
   * Stage-2 answer-contract annotations for manifest datasets — deterministic
   * post-checks computed in code, never by the model. Each key is a fact the
   * renderer must surface (table-format.service embeds them in the fetch
   * result so the conversation model cannot omit them).
   *
   * All checks are best-effort: any failure returns what was computed so far
   * — annotations inform, they never block an answer.
   * @private
   */
  async _buildAnnotations({ manifest, question, sql, dataThroughDate, unresolvedTerms }) {
    const a = {};
    try {
      const sqlL = (sql || '').toLowerCase();

      // 1. Measure basis — any list-price money column in the SQL means the
      // figures are estimates; say so with the measured delta, every time.
      if (/revenue_list|profit_list/.test(sqlL)) {
        const rev = manifest.measures?.['revenue'];
        if (rev) {
          a.basis = { fidelity: rev.fidelity, detail: rev.basis, knownDelta: rev.knownDelta || null };
        }
        const excl = (manifest.dataFacts || []).find(f => /revenue/i.test(f.appliesTo || ''));
        if (excl) a.exclusions = excl.fact;
      }

      // 2. Unresolved client vocabulary detected by the gate.
      if (unresolvedTerms && unresolvedTerms.length) a.unresolvedTerms = unresolvedTerms;

      // 3. Data-through: EVERY money answer carries it (Stage 3, A4e — was
      // recency-targeting only, which left period-scoped money answers at
      // 78% coverage). Partial-day detection stays recency-scoped: an
      // all-time total is not materially affected by a short last day.
      if (a.basis && dataThroughDate) a.dataThrough = String(dataThroughDate);
      const targetsLatest =
        /אתמול|היום|yesterday|today|latest|אחרון|העדכני|this week|השבוע/i.test(question || '')
        || (dataThroughDate && sqlL.includes(String(dataThroughDate)))
        || /max\s*\(\s*(row_date|transaction_date)/.test(sqlL);
      if (targetsLatest && manifest.coverage) {
        const cov = await coverageService.get(this.pool, manifest);
        if (cov) {
          a.dataThrough = cov.dataThrough;
          if (cov.partialLastDay) a.partialLastDay = cov.partialLastDay;
        }
      }

      // 3b. Asked beyond the data (Stage 3, A1): the question names a day or
      // period that ends AFTER the data does — the answer's first line must
      // say so, and the only suggestions offered are re-anchored to dates
      // that actually exist (A3: a suggested request must never fail).
      if (dataThroughDate) {
        const asked = this._askedPeriodEnd(question || '');
        if (asked && asked.end > String(dataThroughDate)) {
          a.askedBeyondData = { asked: asked.label, dataThrough: String(dataThroughDate) };
          if (asked.partial) a.askedBeyondData.partial = true;
          else a.suggestedRequests = this._buildSuggestions(String(dataThroughDate));
        }
      }

      // 4. Entity match (D3 guard): question names an entity, SQL has a GROUP
      // BY, and none of that entity's expected columns appear in it.
      const groupBy = /group\s+by\s+([^)]+?)(order\s+by|limit|$)/is.exec(sql || '');
      if (groupBy) {
        for (const marker of manifest.entityMarkers || []) {
          if (!marker.pattern.test(question || '')) continue;
          const grouped = groupBy[1].toLowerCase();
          if (!marker.expectGroupByAny.some(c => grouped.includes(c))) {
            a.entityMismatch = {
              asked: marker.entity,
              delivered: groupBy[1].trim().split(',').map(s => s.trim()).slice(0, 3).join(', '),
            };
          }
          break; // first matching marker decides
        }
      }

      // 5. Scope added (D4 guard): the question named no period, but the SQL
      // filters on a date — the answer's scope must be stated, not implied.
      const questionHasPeriod =
        /20\d\d|month|year|week|day|quarter|ytd|last|recent|today|yesterday|חודש|שנה|שבוע|יום|רבעון|היום|אתמול|אחרון|תקופה|מתחילת/i.test(question || '');
      const sqlHasDateFilter = /(row_date|transaction_date|month)\s*(>=|<=|=|between)/.test(sqlL);
      if (!questionHasPeriod && sqlHasDateFilter) {
        const range = (sql.match(/'\d{4}-\d{2}-\d{2}'/g) || []).join(' … ');
        a.scopeAdded = { detail: range || 'a date filter was applied', };
      }
    } catch (err) {
      console.warn(`⚠️  Annotation build failed (${manifest?.id}): ${err.message}`);
    }
    return Object.keys(a).length ? a : null;
  }

  /**
   * When the question names a specific day or a relative recent period,
   * return {end: 'YYYY-MM-DD', label} for the LATEST date it refers to —
   * null when no period (or only a past/explicit range) is named.
   * Deterministic: explicit dd.mm.yyyy / yyyy-mm-dd dates, and the
   * today/yesterday/this-week/this-month vocabulary in both languages.
   * @private
   */
  _askedPeriodEnd(question) {
    const iso = d => d.toISOString().slice(0, 10);
    const today = new Date();
    // Explicit dates: dd.mm.yyyy / dd/mm/yyyy / yyyy-mm-dd — take the latest named.
    const found = [];
    const dm = question.matchAll(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/g);
    for (const m of dm) found.push(`${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`);
    const ymd = question.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g);
    for (const m of ymd) found.push(`${m[1]}-${m[2]}-${m[3]}`);
    if (found.length) {
      const end = found.sort().pop();
      return { end, label: end };
    }
    // Hebrew words must match whole (\b does not work on Hebrew letters), with
    // an optional one-letter prefix: a bare substring test read "החודש" inside
    // "בשלושת החודשים האחרונים" (the last three months) as "this month", and
    // the answer opened with "there is no data for the asked period" (2026-12-28).
    const he = word => new RegExp(`(?<![\\u0590-\\u05FF])[ובלמשכ]?${word}(?![\\u0590-\\u05FF])`);
    if (/\b(today)\b/i.test(question) || he('היום').test(question)) return { end: iso(today), label: 'today' };
    if (/\b(yesterday)\b/i.test(question) || he('אתמול').test(question)) {
      const y = new Date(today); y.setDate(y.getDate() - 1);
      return { end: iso(y), label: 'yesterday' };
    }
    // This week / month has data up to the last loaded day: covered in part,
    // not "no data".
    // "החודש שעבר / הקודם" is LAST month, a closed period.
    const past = /^\s+(שעבר|הקודם)/;
    const current = word => {
      const m = he(word).exec(question);
      return !!m && !past.test(question.slice(m.index + m[0].length));
    };
    if (/\bthis (week|month)\b/i.test(question) || current('השבוע') || current('החודש')) {
      return { end: iso(today), label: 'current period', partial: true };
    }
    return null;
  }

  /**
   * Suggestions that CANNOT fail (Stage 3, A3): built only from dates the
   * data actually contains — the last loaded day and the last complete
   * month. The model may offer these re-anchorings; it may not invent its
   * own. @private
   */
  _buildSuggestions(dataThrough) {
    const [y, m, d] = dataThrough.split('-').map(Number);
    // Last complete month: the month before dataThrough's month, unless
    // dataThrough IS that month's final day.
    const lastOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let cy = y, cm = m;
    if (d < lastOfMonth) { cm = m - 1; if (cm === 0) { cm = 12; cy = y - 1; } }
    const month = `${cy}-${String(cm).padStart(2, '0')}`;
    return [
      { type: 'reanchor_date', date: dataThrough, hint: `the same view for ${dataThrough} (the last loaded day)` },
      { type: 'reanchor_month', month, hint: `the same view for ${month} (the last complete month)` },
    ];
  }

  async close() {
    await this.pool.end();
  }
}

const instance = new DataQueryService();
module.exports = instance;
module.exports.DataQueryService = DataQueryService;
module.exports.findFanOutSelfJoin = findFanOutSelfJoin;
// For the offline queue check (scripts/test-stage3-unit.js) only.
module.exports._longRunSlots = { acquire: acquireLongRunSlot, release: releaseLongRunSlot };
