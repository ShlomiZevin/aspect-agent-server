/**
 * What {{live:KEY}} reads on a turn — loaded ONCE per turn (BuilderRunner)
 * for the agent of the turn: one indexed query (live_sources by agent_id).
 * Always loaded, not only when the current crew names a token: a
 * transition inside the turn can reach a crew that does.
 *
 * liveValueOf(key) → { content, at } | null  (null = the agent has no such source)
 *
 * Never throws into a turn: a database without migration 081, or any read
 * error, gives "no sources" (the token then renders like an unknown one).
 */
const db = require('../services/db.pg');

const NO_READER = () => null;
const MISSING_RECHECK_MS = 60 * 1000;
let missingUntil = 0;

/** @param {object} runnable  the turn's runnable (agent.id is builder_agents.id) */
async function loadLiveReader(runnable) {
  const agentId = runnable && runnable.agent && runnable.agent.id;
  if (!agentId) return NO_READER;
  if (Date.now() < missingUntil) return NO_READER;
  try {
    const { rows } = await db.query('SELECT key, content, content_at FROM live_sources WHERE agent_id = $1', [agentId]);
    const map = new Map(rows.map(r => [r.key, { content: r.content || '', at: r.content_at ? new Date(r.content_at) : null }]));
    return key => map.get(String(key)) || null;
  } catch (err) {
    if (err && err.code === '42P01') missingUntil = Date.now() + MISSING_RECHECK_MS;
    else console.warn('[live-data] could not read live texts for a turn:', err.message);
    return NO_READER;
  }
}

module.exports = { loadLiveReader, NO_READER };
