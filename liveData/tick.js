/**
 * The live data tick — POST /api/live-data/tick, from its own Cloud Scheduler
 * job (every 5 minutes). Independent of the trigger clock (paused on
 * staging on purpose) and of the data-loader tick: pausing that job is the
 * environment's off switch; each source has its own on/off.
 *
 * Each tick:
 *   1. finds the due sources (enabled, next_run_at passed, not running, the
 *      agent not archived),
 *   2. a due source outside its active hours is moved to its next opening,
 *      without a run record (nothing ran),
 *   3. runs the rest, CONCURRENCY at a time, until the time budget is spent
 *      (what is left is due on the next tick) — each run claims its own
 *      source (executor.claim), so overlapping ticks never double-run,
 *   4. deletes runs older than RUNS_KEPT_DAYS (no conversation is involved,
 *      so this is not part of the conversation data retention, BUILDER_V2 §76).
 *
 * No local clock: a local server may point at a shared database. "Run now"
 * works anywhere.
 */
const service = require('./service');
const executor = require('./executor');
const schedule = require('./schedule');

const CONCURRENCY = 3;
const BUDGET_MS = 8 * 60 * 1000;
const DUE_LIMIT = 30;
const RUNS_KEPT_DAYS = 90;

const log = msg => console.log(`[live-data] ${msg}`);

/**
 * @param {object} [opts]
 * @param {number} [opts.budgetMs]
 * @param {string[]} [opts.onlyAgentIds] only these agents' sources (the battery — never a real agent's)
 * @param {boolean} [opts.prune] delete runs past RUNS_KEPT_DAYS (default true)
 */
async function runTick({ budgetMs = BUDGET_MS, onlyAgentIds = null, prune = true } = {}) {
  const started = Date.now();
  let due;
  try {
    due = await service.q(
      `SELECT s.*, a.slug AS agent_slug FROM live_sources s
         JOIN builder_agents a ON a.id = s.agent_id AND a.archived_at IS NULL
        WHERE s.enabled AND (s.next_run_at IS NULL OR s.next_run_at <= now())
          AND (s.running_since IS NULL OR s.running_since < now() - make_interval(mins => $1))
          AND ($3::text[] IS NULL OR s.agent_id = ANY($3))
        ORDER BY s.next_run_at NULLS FIRST LIMIT $2`,
      [service.RUN_LEASE_MIN, DUE_LIMIT, onlyAgentIds],
    );
  } catch (err) {
    if (err.code === 'live_data_missing') return { skipped: service.MISSING, due: 0, ran: 0, durationMs: Date.now() - started };
    throw err;
  }

  const queue = [];
  let waiting = 0;
  for (const row of due) {
    if (!schedule.isActive(row.schedule)) {
      const delayMs = schedule.nextDelayMs({ ...row.schedule, everyMinutes: 1 }, new Date());
      await service.q('UPDATE live_sources SET next_run_at = now() + make_interval(secs => $2) WHERE id = $1', [row.id, Math.round(delayMs / 1000)]);
      waiting += 1;
    } else {
      queue.push(row);
    }
  }

  const results = [];
  const worker = async () => {
    while (queue.length && Date.now() - started < budgetMs) {
      const row = queue.shift();
      try {
        const r = await executor.runToEnd(row, { trigger: 'schedule', actor: 'schedule', agentSlug: row.agent_slug });
        results.push({ agent: row.agent_slug, key: row.key, ...r });
      } catch (err) {
        results.push({ agent: row.agent_slug, key: row.key, status: 'failed', error: err.message });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const pruned = !prune ? 0 : await service.q(
    'DELETE FROM live_source_runs WHERE started_at < now() - make_interval(days => $1) RETURNING id',
    [RUNS_KEPT_DAYS],
  ).then(rows => rows.length).catch(() => 0);

  const count = s => results.filter(r => r.status === s).length;
  const summary = {
    due: due.length,
    outsideHours: waiting,
    ran: results.filter(r => !r.alreadyRunning).length,
    updated: count('updated'),
    unchanged: count('unchanged'),
    failed: count('failed'),
    leftForNextTick: queue.length,
    prunedRuns: pruned,
    durationMs: Date.now() - started,
    results,
  };
  if (due.length) log(`tick — ${summary.ran} ran (${summary.updated} updated, ${summary.unchanged} unchanged, ${summary.failed} failed), ${waiting} outside their hours, ${queue.length} left, ${summary.durationMs}ms`);
  return summary;
}

module.exports = { runTick, RUNS_KEPT_DAYS };
