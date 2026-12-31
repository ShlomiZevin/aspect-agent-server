/**
 * Which Builder agent a conversation belongs to, by the agent's id (#1118).
 *
 * conversations.agent_id points at the legacy `agents` row, which is one per
 * ADDRESS: a renamed agent leaves its conversations behind, and an address
 * freed by one agent can be taken by another. So a new conversation also
 * carries the id of the agent that has the address at that moment:
 *
 *   conversations.metadata.builderAgentId = builder_agents.id
 *
 * Written once, when the conversation is created (POST /api/agents/:slug/conversations,
 * the one place every door creates one), and never changed after. Data
 * retention (dataRetention.js) deletes only by it. Older conversations:
 * scripts/backfill-conversation-agents.js.
 */

const db = require('../../services/db.pg');
const { safeError } = require('../../services/safeError');

const AGENT_KEY = 'builderAgentId';

/**
 * The metadata of a new conversation at this address: { builderAgentId }, or
 * {} when no agent, or more than one, has it. Never throws: a conversation is
 * always created, and one without the id is simply never deleted automatically.
 */
async function stampFor(slug) {
  try {
    const { rows } = await db.query('SELECT id FROM builder_agents WHERE slug = $1 LIMIT 2', [String(slug)]);
    return rows.length === 1 ? { [AGENT_KEY]: rows[0].id } : {};
  } catch (err) {
    console.warn('[builder] a new conversation got no agent id:', safeError(err));
    return {};
  }
}

module.exports = { AGENT_KEY, stampFor };
