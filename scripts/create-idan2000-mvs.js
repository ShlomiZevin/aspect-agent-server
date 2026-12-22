/**
 * Create materialized views for the idan2000 schema.
 *
 * MVs precompute sales aggregates over idan2000.sales (~8.8M receipt lines,
 * 2021 to now) so the LLM answers "revenue / top stores / top items / top
 * suppliers / busy hours by period" by reading thousands of rows instead of
 * millions, inside the uniform 15s timeout.
 *
 * Every sales MV carries the same measure columns under the same names
 * (total_qty / revenue_ex_vat / revenue_inc_vat / cogs / profit / line_count /
 * returned_qty / returned_value_ex_vat) — thestock learned that a measure
 * present on one view and missing on its sibling sends the SQL generator to a
 * full scan of the fact table.
 *
 * Returns are already netted: a return line carries a NEGATIVE quantity and
 * value (293K lines), so SUM() is net sales. returned_qty / returned_value_ex_vat
 * are the same returns as POSITIVE numbers.
 *
 * Building logic lives in scripts/lib/mv-builder.js; this file is the list.
 *
 * Run: node scripts/create-idan2000-mvs.js
 */

require('dotenv').config();
const { getPool, endPool } = require('../services/db.zer4u');
const { createMVsForSchema } = require('./lib/mv-builder');

const SCHEMA = 'idan2000';

const MEASURES = `
          SUM(qty_sold)       AS total_qty,
          SUM(sales_ex_vat)   AS revenue_ex_vat,
          SUM(sales_inc_vat)  AS revenue_inc_vat,
          SUM(cogs)           AS cogs,
          SUM(profit)         AS profit,
          COUNT(*)            AS line_count,
          -SUM(qty_sold)      FILTER (WHERE qty_sold < 0) AS returned_qty,
          -SUM(sales_ex_vat)  FILTER (WHERE qty_sold < 0) AS returned_value_ex_vat`;

function mvs(schema) {
  return [
    // ── mv_sales_daily — one row per day (~2,000 rows) ─────────────────────
    // Totals and trends. invoice_count is a distinct count and is NOT
    // additive across stores — it lives only here and on the store view.
    {
      name: 'mv_sales_daily',
      sql: `
        SELECT
          sale_date,${MEASURES},
          COUNT(DISTINCT invoice_id)                                         AS invoice_count
        FROM ${schema}.sales
        WHERE sale_date IS NOT NULL
        GROUP BY sale_date
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_date', col: 'sale_date', unique: true },
      ],
    },

    // ── mv_sales_daily_store — day x store (~40K rows) ─────────────────────
    // Store rankings, store trends, basket size (revenue / invoice_count).
    {
      name: 'mv_sales_daily_store',
      sql: `
        SELECT
          sale_date,
          store_key,${MEASURES},
          COUNT(DISTINCT invoice_id)                                         AS invoice_count
        FROM ${schema}.sales
        WHERE sale_date IS NOT NULL
        GROUP BY sale_date, store_key
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_store_key',   col: 'sale_date, store_key', unique: true },
        { name: 'idx_mv_sales_daily_store_store', col: 'store_key' },
      ],
    },

    // ── mv_sales_daily_item — day x item (millions of rows) ────────────────
    // Top / slow items by period. JOIN products for names AFTER aggregating.
    {
      name: 'mv_sales_daily_item',
      sql: `
        SELECT
          sale_date,
          item_code,${MEASURES}
        FROM ${schema}.sales
        WHERE sale_date IS NOT NULL AND item_code IS NOT NULL AND item_code <> ''
        GROUP BY sale_date, item_code
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_item_date', col: 'sale_date' },
        { name: 'idx_mv_sales_daily_item_item', col: 'item_code' },
      ],
    },

    // ── mv_sales_daily_supplier — day x supplier ───────────────────────────
    // Only the ~38% of lines that carry a supplier id are here (62% have none).
    {
      name: 'mv_sales_daily_supplier',
      sql: `
        SELECT
          sale_date,
          supplier_id,${MEASURES}
        FROM ${schema}.sales
        WHERE sale_date IS NOT NULL AND supplier_id IS NOT NULL AND BTRIM(supplier_id) <> ''
        GROUP BY sale_date, supplier_id
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_supplier_date',     col: 'sale_date' },
        { name: 'idx_mv_sales_daily_supplier_supplier', col: 'supplier_id' },
      ],
    },

    // ── mv_sales_hourly — day x store x hour of day (~800K rows) ───────────
    // Busy hours. hour is the receipt's hour as exported ('10:00').
    {
      name: 'mv_sales_hourly',
      sql: `
        SELECT
          sale_date,
          store_key,
          hour,${MEASURES},
          COUNT(DISTINCT invoice_id)                                         AS invoice_count
        FROM ${schema}.sales
        WHERE sale_date IS NOT NULL
        GROUP BY sale_date, store_key, hour
      `,
      indexes: [
        { name: 'idx_mv_sales_hourly_date', col: 'sale_date' },
        { name: 'idx_mv_sales_hourly_hour', col: 'hour' },
      ],
    },
  ];
}

async function createMVs(targetSchema, emitLog) {
  const schema = targetSchema || SCHEMA;
  const log = emitLog
    ? (msg) => emitLog('creating_views', msg)
    : (msg) => console.log(msg);

  await createMVsForSchema({
    pool: getPool(),
    schema,
    mvs: mvs(schema),
    statementTimeoutMs: 3600000, // 60 min per MV — biggest aggregates over ~8.8M lines
    log,
  });

  if (!targetSchema) await endPool();
}

if (require.main === module) {
  createMVs().catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { createMVs, mvs };
