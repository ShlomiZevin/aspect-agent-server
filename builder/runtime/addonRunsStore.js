/**
 * addonRunsStore — thin Drizzle wrapper for the `addon_runs` table.
 *
 * One row per addon execution. `run_data` JSON mirrors the live SSE
 * `addon.output` event so the historical-view UI can rehydrate cards
 * from these rows verbatim.
 */

const db = require('../../services/db.pg');
const { addonRuns } = require('../../db/schema');
const { eq, and, asc, desc, isNull, gte, sql } = require('drizzle-orm');

function drizzle() {
  return db.getDrizzle();
}

function uid() {
  return `run_${Math.random().toString(36).slice(2, 9)}_${Date.now().toString(36)}`;
}

/**
 * Insert one run. Best-effort; failures bubble so the caller can log
 * without crashing the conversation.
 *
 * Writes NOTHING when the conversation, or the message the run belongs to,
 * has been deleted (#1029): a turn still running — possibly on another
 * server copy — must not put a deleted customer's words back. FOR KEY SHARE
 * makes it wait for a delete in progress. Blocking and offline add-ons, Live
 * Brain and Profiler all write through here.
 */
async function insertRun({
  conversationId,
  messageId,
  instance,
  status,
  startedAt,
  endedAt,
  durationMs,
  runData,
}) {
  const p = (value, column) => sql.param(value, column); // the column's own encoding (naive UTC timestamps, jsonb)
  const msgId = messageId ? Number(messageId) : null;
  // One statement (#914). `msg` is locked after `conv`, the order a delete
  // takes them; a reply deleted while we waited for `conv` is skipped there.
  await drizzle().execute(sql`
    WITH conv AS (SELECT id FROM conversations WHERE id = ${Number(conversationId)}::int FOR KEY SHARE),
         msg  AS (SELECT m.id FROM messages m JOIN conv ON true WHERE m.id = ${msgId}::int FOR KEY SHARE OF m)
    INSERT INTO addon_runs (id, conversation_id, message_id, instance_id, plugin_id, status, started_at, ended_at, duration_ms, run_data)
    SELECT ${uid()}, conv.id, ${msgId}::int, ${instance.instanceId}, ${instance.pluginId}, ${status},
           ${p(startedAt, addonRuns.startedAt)}::timestamp, ${p(endedAt ?? null, addonRuns.endedAt)}::timestamp,
           ${durationMs ?? null}::int, ${p(runData, addonRuns.runData)}::jsonb
      FROM conv
     WHERE ${msgId}::int IS NULL OR EXISTS (SELECT 1 FROM msg)`);
}

/**
 * Attach this run's rows to an assistant message that didn't exist yet
 * when they were written.
 *
 * A proactive turn (see BuilderRunner.runProactive) can't reserve an
 * assistant message up front the way a user turn does: staying silent is
 * a designed outcome there, and reserving-then-deleting a placeholder
 * would move `conversations.last_message_at` on every silent attempt —
 * a lie about when the conversation was last active. So the chain runs
 * with `messageId: null` and, only if a talker actually produced text,
 * the message is inserted and its rows are claimed here.
 *
 * Scoped by (conversation, still-unattached, started at or after this
 * run began), which is exact: a proactive turn is single-threaded per
 * conversation, so nothing else can have written an unattached row into
 * that window.
 *
 * @returns {Promise<void>}
 */
async function attachRunsToMessage({ conversationId, messageId, since }) {
  await drizzle().update(addonRuns)
    .set({ messageId: Number(messageId) })
    .where(and(
      eq(addonRuns.conversationId, Number(conversationId)),
      isNull(addonRuns.messageId),
      gte(addonRuns.startedAt, since),
    ));
}

/**
 * List all runs for a single assistant message id, ordered by
 * start time. Used by the historical-view endpoint.
 */
async function runsForMessage(messageId) {
  return drizzle().select()
    .from(addonRuns)
    .where(eq(addonRuns.messageId, Number(messageId)))
    .orderBy(asc(addonRuns.startedAt));
}

/**
 * Most-recent runs for one plugin across a whole conversation, newest
 * first. Powers the Live Brain run inspector (filtered to the
 * `live-brain-panel` plugin so brain runs stay separate from chat addons).
 */
async function recentRunsForConversation(conversationId, pluginId, limit = 40) {
  return drizzle().select()
    .from(addonRuns)
    .where(and(
      eq(addonRuns.conversationId, Number(conversationId)),
      eq(addonRuns.pluginId, pluginId),
    ))
    .orderBy(desc(addonRuns.startedAt))
    .limit(limit);
}

/**
 * Which add-on wrote each thinking domain last in this conversation:
 * `{ [domain]: { instanceId, at } }` (#1073). The brain keeps one slot per
 * domain, so when two crews share one only the runs can tell whose result it
 * holds. A run that wrote a domain carries its replace marker (Thinker, Field
 * Interviewer). Reads through `addon_runs_conversation_idx`.
 */
async function thinkingWriters(conversationId) {
  const res = await drizzle().execute(sql`
    SELECT DISTINCT ON (w->>'domain') w->>'domain' AS domain, r.instance_id, r.ended_at AT TIME ZONE 'UTC' AS at
      FROM addon_runs r
     CROSS JOIN LATERAL jsonb_array_elements(
       CASE WHEN jsonb_typeof(r.run_data->'memoryWrites') = 'array' THEN r.run_data->'memoryWrites' ELSE '[]'::jsonb END) AS w
     WHERE r.conversation_id = ${Number(conversationId)}::int
       AND r.plugin_id IN ('thinker', 'field-interviewer')
       AND r.status = 'success'
       AND w->>'kind' = 'thinking' AND w->>'replace' = 'true' AND w->>'domain' IS NOT NULL
     ORDER BY w->>'domain', r.ended_at DESC, r.started_at DESC`);
  return Object.fromEntries((res.rows || []).map(r => [r.domain, { instanceId: r.instance_id, at: r.at }]));
}

module.exports = {
  thinkingWriters,
  insertRun,
  attachRunsToMessage,
  runsForMessage,
  recentRunsForConversation,
};
