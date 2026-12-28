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
 * Run: node scripts/create-bigud-mvs.js                 (all views)
 *      node scripts/create-bigud-mvs.js mv_inventory_current   (named views only)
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
          COUNT(*)            AS line_count,
          SUM(qty_returned)   AS returned_qty,
          SUM(sales_ex_vat) FILTER (WHERE is_return_line = 'כן') AS returned_value_ex_vat`;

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
          SUM(sales_ex_vat) FILTER (WHERE member_status = 'חבר מועדון')     AS member_revenue_ex_vat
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
          SUM(sales_ex_vat) FILTER (WHERE member_status = 'חבר מועדון')     AS member_revenue_ex_vat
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

    // ── mv_sales_daily_promo — day x store x promotion x category ──────────
    // ~35% of sales lines carry a promotion (promo_code / promo_name /
    // promo_type; voucher_* repeats the same values). "How did the pyjama
    // promotion do yesterday" grouped facts by promo_name and timed out even
    // for one day (2026-12-15). Lines without a promotion are left out: the
    // promotion share of sales is this view over mv_sales_daily(_store).
    // invoice_count is distinct per row — additive over days and stores,
    // NOT over categories or promotions (one receipt can hold several).
    {
      name: 'mv_sales_daily_promo',
      sql: `
        SELECT
          transaction_date,
          warehouse_code,
          promo_code,
          MAX(promo_name)                     AS promo_name,
          MAX(promo_type)                     AS promo_type,
          category,${MEASURES},
          COUNT(DISTINCT invoice_number)      AS invoice_count
        FROM ${schema}.facts
        WHERE record_type = 'מכירות' AND promo_code IS NOT NULL AND promo_code <> ''
        GROUP BY transaction_date, warehouse_code, promo_code, category
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_promo_date',  col: 'transaction_date' },
        { name: 'idx_mv_sales_daily_promo_promo', col: 'promo_code' },
      ],
    },

    // ── mv_sales_daily_seller — day x store x seller ───────────────────────
    // Seller rankings ("sales by seller in each store, with receipts") read
    // millions of facts lines: a year of it is ~3M in EXPLAIN cost, past
    // anything the chat can run. invoice_count is distinct per seller and day:
    // additive over days, and over sellers within a store (a receipt has one
    // seller).
    {
      name: 'mv_sales_daily_seller',
      sql: `
        SELECT
          transaction_date,
          warehouse_code,
          MAX(store_name)                     AS store_name,
          seller,${MEASURES},
          COUNT(DISTINCT invoice_number)      AS invoice_count,
          COUNT(DISTINCT invoice_number) FILTER (WHERE member_status = 'חבר מועדון') AS member_invoice_count
        FROM ${schema}.facts
        WHERE record_type = 'מכירות' AND seller IS NOT NULL AND seller <> ''
        GROUP BY transaction_date, warehouse_code, seller
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_seller_date',   col: 'transaction_date' },
        { name: 'idx_mv_sales_daily_seller_wh',     col: 'warehouse_code' },
      ],
    },

    // ── mv_sales_daily_store_hour — day x store x hour (~500K rows) ────────
    // "Sales by hour of day for each store, last 3 months" read ~5M facts
    // lines: 48-55s warm, past the 75s long run cold (2026-12-28). A receipt
    // has one hour, so invoice_count adds up over hours, days and stores.
    {
      name: 'mv_sales_daily_store_hour',
      sql: `
        SELECT
          transaction_date,
          warehouse_code,
          MAX(store_name)                     AS store_name,
          hour,${MEASURES},
          COUNT(DISTINCT invoice_number)      AS invoice_count
        FROM ${schema}.facts
        WHERE record_type = 'מכירות' AND hour IS NOT NULL
        GROUP BY transaction_date, warehouse_code, hour
      `,
      indexes: [
        { name: 'idx_mv_sales_daily_store_hour_date', col: 'transaction_date' },
        { name: 'idx_mv_sales_daily_store_hour_wh',   col: 'warehouse_code' },
      ],
    },

    // ── mv_inventory_current — item x store/warehouse (~400K rows) ─────────
    // The ~300K inventory lines ('מלאי') are scattered across the 7.5 GB facts
    // heap, so even the narrowest inventory question (one category, one store)
    // pulls ~300K random pages and runs past 15s — every inventory question
    // Itzik asked on 2026-12-23 timed out. This view is the current snapshot
    // summed over bin locations (stores hold one 'RC' location, warehouses many),
    // with each pair's sales velocity next to it, so "low / slow / dead stock"
    // is one read of this view instead of two facts scans.
    //
    // FULL OUTER JOIN keeps pairs that sold in the last 90 days but have no
    // inventory line: those are out of stock (stock_qty 0), the core of any
    // "low stock on items that sell" question. Windows end at data_as_of (the
    // last sales date loaded), not CURRENT_DATE — the data lands a day late.
    {
      name: 'mv_inventory_current',
      sql: `
        WITH asof AS (
          SELECT MAX(transaction_date) AS d FROM ${schema}.facts WHERE record_type = 'מכירות'
        ), inv AS (
          SELECT
            warehouse_code,
            item_code,
            MAX(store_name)                      AS store_name,
            MAX(category)                        AS category,
            MAX(location_kind)                   AS location_kind,
            SUM(inventory_balance)               AS stock_qty,
            SUM(inventory_value)                 AS stock_value,
            SUM(inventory_balance_all_channels)  AS stock_qty_all_channels
          FROM ${schema}.facts
          WHERE record_type = 'מלאי' AND item_code IS NOT NULL AND item_code <> ''
          GROUP BY warehouse_code, item_code
        ), sales AS (
          SELECT
            f.warehouse_code,
            f.item_code,
            MAX(f.store_name)                                                       AS store_name,
            MAX(f.category)                                                         AS category,
            SUM(f.qty_sold)     FILTER (WHERE f.transaction_date > a.d - 7)         AS qty_sold_7d,
            SUM(f.qty_sold)     FILTER (WHERE f.transaction_date > a.d - 30)        AS qty_sold_30d,
            SUM(f.qty_sold)     FILTER (WHERE f.transaction_date > a.d - 90)        AS qty_sold_90d,
            SUM(f.sales_ex_vat) FILTER (WHERE f.transaction_date > a.d - 30)        AS revenue_ex_vat_30d,
            SUM(f.sales_ex_vat) FILTER (WHERE f.transaction_date > a.d - 90)        AS revenue_ex_vat_90d,
            MAX(f.transaction_date) FILTER (WHERE f.qty_sold > 0)                   AS last_sale_date
          FROM ${schema}.facts f CROSS JOIN asof a
          WHERE f.record_type = 'מכירות' AND f.item_code IS NOT NULL AND f.item_code <> ''
          GROUP BY f.warehouse_code, f.item_code
        )
        SELECT
          COALESCE(i.warehouse_code, s.warehouse_code)  AS warehouse_code,
          COALESCE(i.item_code, s.item_code)            AS item_code,
          COALESCE(i.store_name, s.store_name)          AS store_name,
          COALESCE(i.category, s.category)              AS category,
          i.location_kind,
          COALESCE(i.stock_qty, 0)                      AS stock_qty,
          COALESCE(i.stock_value, 0)                    AS stock_value,
          COALESCE(i.stock_qty_all_channels, 0)         AS stock_qty_all_channels,
          COALESCE(s.qty_sold_7d, 0)                    AS qty_sold_7d,
          COALESCE(s.qty_sold_30d, 0)                   AS qty_sold_30d,
          COALESCE(s.qty_sold_90d, 0)                   AS qty_sold_90d,
          COALESCE(s.revenue_ex_vat_30d, 0)             AS revenue_ex_vat_30d,
          COALESCE(s.revenue_ex_vat_90d, 0)             AS revenue_ex_vat_90d,
          s.last_sale_date,
          (SELECT d FROM asof)                          AS data_as_of
        FROM inv i
        FULL OUTER JOIN sales s
          ON s.warehouse_code = i.warehouse_code AND s.item_code = i.item_code
        WHERE i.item_code IS NOT NULL OR s.qty_sold_90d <> 0
      `,
      indexes: [
        { name: 'idx_mv_inventory_current_key',  col: 'warehouse_code, item_code', unique: true },
        { name: 'idx_mv_inventory_current_item', col: 'item_code' },
        { name: 'idx_mv_inventory_current_cat',  col: 'category' },
      ],
    },

    // ── mv_facts_nonsales — the small row kinds of facts (~330K rows) ──────
    // Purchase orders, retail-channel item orders, store targets and min/max
    // levels all carry record_type NULL and are scattered across the 7.5 GB
    // heap like the inventory lines: 9 of 20 questions on them timed out by
    // 2026-12-24. Same columns and names as facts, plus row_kind, so the rules
    // read "use this view instead of facts" with no other change. The
    // main-warehouse stock rows are left out — RULE 6 forbids them anyway.
    {
      name: 'mv_facts_nonsales',
      sql: `
        SELECT
          CASE
            WHEN purchase_order IS NOT NULL                 THEN 'purchase_order'
            WHEN sales_channel IS NOT NULL                  THEN 'item_order'
            WHEN line_type = 'יעדים'                        THEN 'target'
            WHEN inv_min IS NOT NULL OR inv_max IS NOT NULL THEN 'min_max'
          END AS row_kind,
          item_code, warehouse_code, store_name, transaction_date, period, category, location_kind,
          line_type, sales_target, qty_target, target_standard_hours, club_signup_target,
          purchase_order, order_status, po_qty, po_balance, po_unit_price, po_currency,
          po_balance_value, po_total_price, po_details, order_year, order_season,
          order_year_season, order_season_summer_winter,
          requested_supply_date, stock_entry_date, requested_order_date, requested_arrival_date,
          sales_channel, qty_ordered, qty_arrived, qty_outstanding,
          inv_min, inv_max
        FROM ${schema}.facts
        WHERE record_type IS NULL
          AND (purchase_order IS NOT NULL OR sales_channel IS NOT NULL
               OR line_type = 'יעדים' OR inv_min IS NOT NULL OR inv_max IS NOT NULL)
      `,
      indexes: [
        { name: 'idx_mv_facts_nonsales_kind', col: 'row_kind, transaction_date' },
        { name: 'idx_mv_facts_nonsales_item', col: 'item_code' },
        { name: 'idx_mv_facts_nonsales_wh',   col: 'warehouse_code' },
      ],
    },

    // ── mv_club_customer_monthly — month x club member ─────────────────────
    // Segmentation, top customers and frequency questions group facts by
    // customer_code over months of club sales (~12M lines) — a scan that never
    // fits in 15s. invoice_count and visit_days are distinct counts per month;
    // summing them over months is correct (a receipt and a day belong to one
    // month), store_count is not additive.
    {
      name: 'mv_club_customer_monthly',
      sql: `
        SELECT
          DATE_TRUNC('month', transaction_date)::date  AS month,
          customer_code,
          SUM(sales_ex_vat)                            AS revenue_ex_vat,
          SUM(sales_inc_vat)                           AS revenue_inc_vat,
          SUM(profit)                                  AS profit,
          SUM(qty_sold)                                AS total_qty,
          COUNT(DISTINCT invoice_number)               AS invoice_count,
          COUNT(DISTINCT transaction_date)             AS visit_days,
          COUNT(DISTINCT warehouse_code)               AS store_count,
          MODE() WITHIN GROUP (ORDER BY warehouse_code) AS main_warehouse_code,
          MIN(transaction_date)                        AS first_purchase_date,
          MAX(transaction_date)                        AS last_purchase_date
        FROM ${schema}.facts
        WHERE record_type = 'מכירות' AND member_status = 'חבר מועדון'
          AND customer_code IS NOT NULL AND customer_code <> ''
        GROUP BY DATE_TRUNC('month', transaction_date)::date, customer_code
      `,
      indexes: [
        { name: 'idx_mv_club_customer_monthly_key',  col: 'month, customer_code', unique: true },
        { name: 'idx_mv_club_customer_monthly_cust', col: 'customer_code' },
      ],
    },
  ];
}

// `only` (CLI: view names as arguments) builds just those views, so a new view
// can be added to the live schema without rebuilding the others.
async function createMVs(targetSchema, emitLog, only = []) {
  const schema = targetSchema || SCHEMA;
  const log = emitLog
    ? (msg) => emitLog('creating_views', msg)
    : (msg) => console.log(msg);

  const list = mvs(schema).filter(m => !only.length || only.includes(m.name));
  if (only.length && list.length !== only.length) {
    throw new Error(`Unknown view name in: ${only.join(', ')}`);
  }

  await createMVsForSchema({
    pool: getPool(),
    schema,
    mvs: list,
    statementTimeoutMs: 3600000, // 60 min per MV — biggest aggregates over ~19M lines
    log,
  });

  if (!targetSchema) await endPool();
}

if (require.main === module) {
  createMVs(null, null, process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { createMVs };
