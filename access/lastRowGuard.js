/**
 * "Never remove the last one" for the management center's team page:
 * the last Builder rule, domain rules counted (access/people.js) and the last every-agent
 * grant (builder/services/manageAccess.js).
 *
 * The DELETE carries its own count (`... AND (SELECT count(*) ...) > 1`) and
 * runs after a transaction-level advisory lock on `lock`, so two removals at
 * the same moment take turns: the second one counts after the first one's
 * delete is committed, and cannot leave nobody.
 */

const db = require('../services/db.pg');

/** Runs `sql` (a DELETE ... RETURNING) under the lock; its returned rows. */
async function deleteUnlessLast({ lock, sql, params }) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lock]);
    const { rows } = await client.query(sql, params);
    await client.query('COMMIT');
    return rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { deleteUnlessLast };
