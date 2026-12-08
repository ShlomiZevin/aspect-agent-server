/**
 * ביגוד (Bigud) database pool.
 *
 * Its data lives in the `bigud` schema inside the same database as zer4u,
 * hypertoy, thestock, zolstock and superhist (the aspect-data-db Cloud SQL
 * instance), so this re-exports the zer4u pool — no separate connection is
 * needed.
 */

const { getPool, endPool } = require('./db.zer4u');

module.exports = { getPool, endPool };
