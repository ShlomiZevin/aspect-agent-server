/**
 * Create indexes for the idan2000 schema, after a cleanup step.
 *
 * All index-building logic lives in scripts/lib/index-builder.js — this file
 * is the idan2000-specific list plus the Phase 2 cleanup.
 *
 * Heavy aggregation questions (revenue by day / store / item / supplier / hour)
 * are served by materialized views (create-idan2000-mvs.js); the indexes here
 * cover ad-hoc lookups and date ranges.
 *
 * Run: node scripts/create-idan2000-indexes.js
 */

require('dotenv').config();
const { getPool, endPool } = require('../services/db.zer4u');
const { createIndexesForSchema } = require('./lib/index-builder');

const SCHEMA = 'idan2000';

/**
 * Phase 2 cleanup. Idempotent — Phase 2 is retried up to five times on the
 * same shadow schema.
 *
 * 1. `qlik_placeholder` is Qlik's "(ללא)" column, empty on every row.
 * 2. One sales row is dated 2042-04-24 (profiled 2026-12-21) — a data-entry
 *    error. Anything dated after today is removed from sales and from the
 *    calendar (the calendar runs to 2042), so "latest date" and every
 *    "up to now" question stay honest.
 */
async function cleanup(client, schema, log) {
  await client.query(`ALTER TABLE ${schema}.sales DROP COLUMN IF EXISTS "qlik_placeholder"`);
  log('Dropped qlik_placeholder from sales (empty Qlik column).');

  const del = await client.query(`DELETE FROM ${schema}.sales WHERE "sale_date" > CURRENT_DATE`);
  log(`Removed ${del.rowCount.toLocaleString()} sales row(s) dated in the future.`);

  const cal = await client.query(`DELETE FROM ${schema}.calendar WHERE "date" IS NULL OR "date" > CURRENT_DATE`);
  log(`Removed ${cal.rowCount.toLocaleString()} future / undated calendar row(s).`);
}

const INDEXES = [
  // ── sales ─────────────────────────────────────────────────────────────────
  // Date range — the workhorse filter for raw-line questions the MVs don't cover.
  { name: 'idx_sales_sale_date',        table: 'sales', col: '"sale_date"' },
  { name: 'idx_sales_item_code',        table: 'sales', col: '"item_code"' },
  { name: 'idx_sales_store_key',        table: 'sales', col: '"store_key"' },
  { name: 'idx_sales_invoice_id',       table: 'sales', col: '"invoice_id"' },

  // ── dimensions — small, indexed for planner stability ─────────────────────
  { name: 'idx_products_item_code',     table: 'products',  col: '"item_code"' },
  { name: 'idx_suppliers_supplier_id',  table: 'suppliers', col: '"supplier_id"' },
  { name: 'idx_stores_store_key',       table: 'stores',    col: '"store_key"' },
  { name: 'idx_calendar_date',          table: 'calendar',  col: '"date"' },
];

async function createIndexes(targetSchema, emitLog) {
  const schema = targetSchema || SCHEMA;
  const log = emitLog
    ? (msg) => emitLog('creating_indexes', msg)
    : (msg) => console.log(msg);

  const pool = getPool();

  const client = await pool.connect();
  try {
    await client.query('SET statement_timeout = 3600000');
    await cleanup(client, schema, log);
  } finally {
    await client.query('RESET statement_timeout').catch(() => {});
    client.release();
  }

  await createIndexesForSchema({
    pool,
    schema,
    indexes: INDEXES,
    statementTimeoutMs: 3600000, // 60 min per index — sales is ~8.8M rows on db-g1-small
    log,
  });

  if (!targetSchema) await endPool();
}

if (require.main === module) {
  createIndexes().catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { createIndexes };
