/**
 * Remove the test conversations created while building and testing the
 * Idan 2000 agent (task #130) — accuracy battery and UI checks, 2026-12-22.
 *
 * Does what the app's own "delete all conversations" does: hard-deletes
 * message feedback, thinking steps and messages, then soft-deletes the
 * conversations (status 'deleted'). Scoped to agent url_slug 'idan2000'.
 *
 * Run: node db/migrations/run-clean-idan2000-test-conversations.js          (dry run)
 *      node db/migrations/run-clean-idan2000-test-conversations.js --apply
 * Requires cloud-sql-proxy on DB_PORT (5432) for the main DB.
 */

require('dotenv').config();
const { Pool } = require('pg');

const APPLY = process.argv.includes('--apply');

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     process.env.DB_PORT     || 5432,
  database: process.env.DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

(async () => {
  const client = await pool.connect();
  try {
    const agent = await client.query("SELECT id, name FROM agents WHERE url_slug = 'idan2000'");
    if (agent.rows.length !== 1) throw new Error('Expected exactly one idan2000 agent, found ' + agent.rows.length);
    const agentId = agent.rows[0].id;

    const convs = await client.query(
      `SELECT count(*)::int AS n, min(created_at) AS first, max(created_at) AS last
         FROM conversations WHERE agent_id = $1 AND status <> 'deleted'`, [agentId]);
    const msgs = await client.query(
      `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.agent_id = $1 AND c.status <> 'deleted'`, [agentId]);
    console.log(`Agent ${agent.rows[0].name} (id=${agentId}): ${convs.rows[0].n} live conversations, ${msgs.rows[0].n} messages, ${convs.rows[0].first} .. ${convs.rows[0].last}`);

    if (!APPLY) { console.log('Dry run — nothing changed. Add --apply to delete.'); return; }

    await client.query('BEGIN');
    const ids = `(SELECT id FROM conversations WHERE agent_id = $1 AND status <> 'deleted')`;
    const msgIds = `(SELECT id FROM messages WHERE conversation_id IN ${ids})`;
    const fb = await client.query(
      `DELETE FROM message_feedback WHERE assistant_message_id IN ${msgIds} OR user_message_id IN ${msgIds}`, [agentId]);
    const ts = await client.query(`DELETE FROM thinking_steps WHERE message_id IN ${msgIds}`, [agentId]);
    const ms = await client.query(`DELETE FROM messages WHERE conversation_id IN ${ids}`, [agentId]);
    const cv = await client.query(
      `UPDATE conversations SET status = 'deleted', updated_at = now()
        WHERE agent_id = $1 AND status <> 'deleted'`, [agentId]);
    await client.query('COMMIT');
    console.log(`Deleted: ${fb.rowCount} feedback, ${ts.rowCount} thinking steps, ${ms.rowCount} messages; ${cv.rowCount} conversations marked deleted.`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
})();
