/**
 * Seed the עידן 2000 (Idan 2000) agent row in the main agents table.
 *
 * The `url_slug` is what routes the whole product: the folder under agents/,
 * the schema in the data DB, the chat URL and the per-customer LLM key scope
 * all carry it. The agent NAME has no space (Idan2000, like Zer4U / Bigud): the crew
 * loader resolves agents/<folder> from it, and "Idan 2000" finds no folder.
 *
 * Run: node scripts/seed-idan2000-agent.js
 * Requires cloud-sql-proxy on DB_PORT (5432) for the main DB.
 */

require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     process.env.DB_PORT     || 5432,
  database: process.env.DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

(async () => {
  try {
    const existing = await pool.query("SELECT id, name FROM agents WHERE url_slug = 'idan2000'");
    if (existing.rows.length > 0) {
      if (existing.rows[0].name !== 'Idan2000') {
        await pool.query("UPDATE agents SET name = 'Idan2000' WHERE url_slug = 'idan2000'");
        console.log('Renamed the agent (id=' + existing.rows[0].id + ') from "' + existing.rows[0].name + '" to Idan2000');
        return;
      }
      console.log('The Idan2000 agent already exists (id=' + existing.rows[0].id + ')');
      return;
    }

    const result = await pool.query(
      `INSERT INTO agents (name, url_slug, domain, description, is_active)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name`,
      ['Idan2000', 'idan2000', 'retail', 'עידן 2000 — toy store chain, main sales model (task #130)', true]
    );
    console.log('Inserted the Idan 2000 agent:', result.rows[0]);
  } catch (err) {
    console.error('Error:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
