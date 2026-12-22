/**
 * עידן 2000 (Idan 2000) database pool.
 *
 * Its data lives in the `idan2000` schema inside the same database as zer4u,
 * hypertoy, thestock, zolstock, superhist and bigud (the aspect-data-db Cloud
 * SQL instance), so this re-exports the zer4u pool — no separate connection
 * is needed.
 */

const { getPool, endPool } = require('./db.zer4u');

module.exports = { getPool, endPool };
