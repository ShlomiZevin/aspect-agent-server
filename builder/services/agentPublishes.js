/**
 * When an agent's version was published (#1118) — one row per Publish of a
 * whole agent in builder_agent_publishes (migration 091). The published
 * pointer stays on builder_agents; this only dates it. Written by the Publish
 * route (routes/projectsRoute.js) after the pointer moved; read by
 * agentsOverview.js. Without the table nothing is written and dates are unknown.
 */

const db = require('../../services/db.pg');

/** Note a publish. Never throws: the publish itself already happened. */
async function record({ agentId, versionId }) {
  if (!agentId || !versionId) return; // unpublish: nothing to date
  try {
    await db.query('INSERT INTO builder_agent_publishes (agent_id, version_id) VALUES ($1, $2)', [String(agentId), String(versionId)]);
  } catch (err) {
    if (err && err.code === '42P01') return; // an environment without the table keeps no dates
    console.warn('[builder] publish date not saved:', err.message);
  }
}

/** Each agent's latest publish of each version: Map "agentId|versionId" → ISO time. */
async function dates() {
  try {
    const { rows } = await db.query('SELECT agent_id, version_id, MAX(published_at) AS at FROM builder_agent_publishes GROUP BY 1, 2');
    return new Map(rows.map(r => [`${r.agent_id}|${r.version_id}`, new Date(r.at).toISOString()]));
  } catch (err) {
    if (err && err.code === '42P01') return new Map();
    throw err;
  }
}

module.exports = { record, dates };
