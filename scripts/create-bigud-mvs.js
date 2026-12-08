/**
 * Create materialized views for the bigud schema.
 *
 * MVs precompute sales aggregates over bigud.facts (~19M sales lines in the
 * two-year window) so the LLM answers "revenue / top stores / top items /
 * categories by period" by reading thousands of rows instead of millions,
 * inside the uniform 15s timeout.
 *
 * Every sales MV carries the same measure columns under the same names
 * (total_qty / revenue_ex_vat / revenue_inc_vat / cogs / profit / line_count) —
 * thestock learned that a measure present on one view and missing on its
 * sibling sends the SQL generator to a full facts scan.
 *
 * Returns are already netted: a return line carries a NEGATIVE quantity and
 * value (profiled 2026-12-08, 622K lines), so SUM() is net sales.
 *
 * Building logic lives in scripts/lib/mv-builder.js; this file is the list.
 *
 * Run: node scripts/create-bigud-mvs.js
 */

require('dotenv').config();
const { getPool, endPool } = require('../services/db.zer4u');
const { createMVsForSchema } = require('./lib/mv-builder');

const SCHEMA = 'bigud';

const MEASURES = `
          SUM(qty_sold)       AS total_qty,
          SUM(sales_ex_vat)   AS revenue_ex_vat,
          SUM(sales_inc_vat)  AS revenue_inc_vat,
          SUM(cogs)           AS cogs,
          SUM(profit)         AS profit,
          COUNT(*)            AS line_count`;

function mvs(schema) {
  return [
    // ── mv_sales_daily — one row per day (~700 rows) ───────────────────────
    // Totals and trends. invoice_count is a distinct count and is NOT
    // additive across stores — it lives only here and on the store view.
    {
      name: 'mv_sales_daily',
      sql: `
        SELECT
          transaction_date,${MEASURES},
          COUNT(DISTINCT invoice_number)                                     AS invoice_count,
          SUM(sales_ex_vat) FILTER (WHERE member_status = 'חבר מועדון')     AS member_revenue_ex_vat,
          SUM(qty_returned)                                                  AS returned_qty,
          SUM(sales_ex_vat) FILTER (WHERE is_return_line = 'כן')             AS returned_value_ex_vat
        FROM ${schema}.facts
        WHERE record_type = 'מכירות'
        GROUP BY transaction_date
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_date', col: 'transaction_date', unique: true },
      ],
    },

    // ── mv_sales_daily_store — day x store (~40K rows) ─────────────────────
    // Store rankings, store trends, basket size (revenue / invoice_count).
    {
      name: 'mv_sales_daily_store',
      sql: `
        SELECT
          transaction_date,
          warehouse_code,
          MAX(store_name)                                                    AS store_name,${MEASURES},
          COUNT(DISTINCT invoice_number)                                     AS invoice_count,
          COUNT(DISTINCT invoice_number) FILTER (WHERE member_status = 'חבר מועדון') AS member_invoice_count,
          SUM(sales_ex_vat) FILTER (WHERE member_status = 'חבר מועדון')     AS member_revenue_ex_vat,
          SUM(qty_returned)                                                  AS returned_qty,
          SUM(sales_ex_vat) FILTER (WHERE is_return_line = 'כן')             AS returned_value_ex_vat
        FROM ${schema}.facts
        WHERE record_type = 'מכירות'
        GROUP BY transaction_date, warehouse_code
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_store_key',  col: 'transaction_date, warehouse_code', unique: true },
        { name: 'idx_mv_sales_daily_store_wh',   col: 'warehouse_code' },
      ],
    },

    // ── mv_sales_daily_category — day x store x category (~500K rows) ──────
    // facts.category (Qlik ClassTemp: הלבשה תחתונה, ילדים, בית ספר, נשים …)
    // is filled on every line, so category questions never need the products join.
    {
      name: 'mv_sales_daily_category',
      sql: `
        SELECT
          transaction_date,
          warehouse_code,
          category,${MEASURES}
        FROM ${schema}.facts
        WHERE record_type = 'מכירות'
        GROUP BY transaction_date, warehouse_code, category
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_category_date', col: 'transaction_date' },
        { name: 'idx_mv_sales_daily_category_cat',  col: 'category' },
      ],
    },

    // ── mv_sales_daily_item — day x item (millions of rows) ────────────────
    // Top / slow items by period. JOIN products for names AFTER aggregating,
    // through a DISTINCT ON (item_code) CTE: six item codes repeat in Pritim.
    {
      name: 'mv_sales_daily_item',
      sql: `
        SELECT
          transaction_date,
          item_code,${MEASURES}
        FROM ${schema}.facts
        WHERE record_type = 'מכירות' AND item_code IS NOT NULL AND item_code <> ''
        GROUP BY transaction_date, item_code
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_item_date', col: 'transaction_date' },
        { name: 'idx_mv_sales_daily_item_item', col: 'item_code' },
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
    statementTimeoutMs: 3600000, // 60 min per MV — biggest aggregates over ~19M lines
    log,
  });

  if (!targetSchema) await endPool();
}

if (require.main === module) {
  createMVs().catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { createMVs };
