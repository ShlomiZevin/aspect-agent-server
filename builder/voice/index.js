/**
 * An agent's voice (board #1072) — the server's door to the shared setting
 * (voiceSettings.mjs, the SAME file the Builder and the customer chat import)
 * and to the voice a chat runs with.
 *
 * The setting is an ES module so the client can import it as-is; CommonJS
 * loads it with `import()` (as builder/protection/index.js does). `load()`
 * resolves to the module.
 *
 *   storedVoice(slug, which)   the agent body's `voice` of the version a chat
 *                              runs: 'published' (the customer's: published,
 *                              else active, else viewing) or 'active'.
 *
 * The routes are in ./route.js; speaking is services/speech.service.js.
 */
const db = require('../../services/db.pg');

let mod = null;
const loading = import('./voiceSettings.mjs').then((m) => { mod = m; return m; });
// Never an unhandled rejection at boot: a load failure surfaces on the first load() call.
loading.catch(() => {});

async function load() {
  return mod || loading;
}

const VERSION_OF = {
  published: 'COALESCE(a.published_version_id, a.active_version_id, a.viewing_version_id)',
  active: 'COALESCE(a.active_version_id, a.viewing_version_id)',
};

/**
 * The stored `voice` of the agent's version, or undefined (the agent has no
 * voice setting); null when there is no such agent.
 */
async function storedVoice(slug, which = 'published') {
  const col = VERSION_OF[which] || VERSION_OF.published;
  const { rows: [row] } = await db.query(
    `SELECT v.body->'voice' AS voice
       FROM builder_agents a
       LEFT JOIN builder_agent_versions v ON v.id = ${col}
      WHERE a.slug = $1
      ORDER BY a.updated_at DESC
      LIMIT 1`,
    [slug],
  );
  if (!row) return null;
  return row.voice == null ? undefined : row.voice;
}

module.exports = { load, storedVoice };
