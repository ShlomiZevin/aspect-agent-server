/**
 * Create indexes for the bigud schema, after two cleanup steps on facts.
 *
 * All index-building logic lives in scripts/lib/index-builder.js — this file
 * is the bigud-specific list plus the Phase 2 cleanup.
 *
 * Heavy aggregation questions (revenue by day / store / item / category) are
 * served by materialized views (create-bigud-mvs.js); the indexes here cover
 * ad-hoc lookups, date ranges and the rare record kinds.
 *
 * Run: node scripts/create-bigud-indexes.js
 */

require('dotenv').config();
const { getPool, endPool } = require('../services/db.zer4u');
const { createIndexesForSchema } = require('./lib/index-builder');

const SCHEMA = 'bigud';

/**
 * Phase 2 cleanup. Idempotent — Phase 2 is retried up to five times on the
 * same shadow schema.
 *
 * 1. No personal details (agreed with Reut, 2026-12-08). Facts carries the
 *    customer's NAME twice (שם לקוח, לקוח); the loader has no per-column skip,
 *    so they are dropped here, before anything is built — the same way
 *    superhist drops columns it must not keep. The customer CODE stays.
 *    `qlik_placeholder` is Qlik's "(ללא)" column, empty on every row.
 *
 * 2. Rows from before the import window. Target rows dated 2022-2023 — and
 *    the matching 18 calendar rows — arrive as YYYY-MM-DD while every other
 *    date is DD/MM/YYYY, so the loader cannot parse them, keeps them (an
 *    unparseable date is never filtered) and loads them with no date.
 *    Undated targets would be summed into every target-vs-actual answer, so
 *    both are removed.
 */
const DROPPED_COLUMNS = ['customer_name', 'customer_label', 'qlik_placeholder'];

async function cleanupFacts(client, schema, log) {
  for (const column of DROPPED_COLUMNS) {
    await client.query(`ALTER TABLE ${schema}.facts DROP COLUMN IF EXISTS "${column}"`);
  }
  log(`Dropped ${DROPPED_COLUMNS.join(', ')} from facts (no personal details).`);

  const del = await client.query(
    `DELETE FROM ${schema}.facts WHERE "line_type" = 'יעדים' AND "transaction_date" IS NULL`
  );
  log(`Removed ${del.rowCount.toLocaleString()} undated target row(s) from before the import window.`);

  const cal = await client.query(`DELETE FROM ${schema}.calendar WHERE "date" IS NULL`);
  log(`Removed ${cal.rowCount.toLocaleString()} undated calendar row(s).`);
}

const INDEXES = [
  // ── facts ─────────────────────────────────────────────────────────────────
  // Date range — the workhorse filter for raw-facts questions the MVs don't cover.
  { name: 'idx_facts_transaction_date', table: 'facts', col: '"transaction_date"' },
  // The rare record kinds (inventory snapshots, targets, purchase and customer
  // orders) without scanning every sales line. Partial, so it stays small —
  // the same shape thestock settled on.
  {
    name: 'idx_facts_rt_date_nonsales',
    table: 'facts',
    col: '"record_type", "transaction_date"',
    where: `"record_type" IS NULL OR "record_type" <> 'מכירות'`,
  },
  // Item lookups ("how many of item X sold / in stock").
  { name: 'idx_facts_item_code',        table: 'facts', col: '"item_code"' },
  { name: 'idx_facts_warehouse_code',   table: 'facts', col: '"warehouse_code"' },

  // ── products (~48.5K rows) ────────────────────────────────────────────────
  { name: 'idx_products_item_code',     table: 'products', col: '"item_code"' },
  { name: 'idx_products_barcode',       table: 'products', col: '"barcode"' },
  { name: 'idx_products_model',         table: 'products', col: '"model"' },

  // ── stores / warehouses / promotions — small, indexed for planner stability
  { name: 'idx_stores_warehouse_code',  table: 'stores', col: '"warehouse_code"' },
  { name: 'idx_warehouses_warehouse_code', table: 'warehouses', col: '"warehouse_code"' },
  { name: 'idx_item_promotions_item_code', table: 'item_promotions', col: '"item_code"' },

  // ── calendar ──────────────────────────────────────────────────────────────
  { name: 'idx_calendar_date',          table: 'calendar', col: '"date"' },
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
    await cleanupFacts(client, schema, log);
  } finally {
    await client.query('RESET statement_timeout').catch(() => {});
    client.release();
  }

  await createIndexesForSchema({
    pool,
    schema,
    indexes: INDEXES,
    statementTimeoutMs: 3600000, // 60 min per index — facts is ~19M rows on db-g1-small
    log,
  });

  if (!targetSchema) await endPool();
}

if (require.main === module) {
  createIndexes().catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { createIndexes };
