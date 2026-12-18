/**
 * Create materialized views for the zolstock schema.
 *
 * MVs precompute aggregates over zolstock.facts (29,910,277 rows) so the LLM
 * answers "top items / top stores / revenue / margin / trend" questions by
 * reading thousands of rows instead of tens of millions.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * MONEY IS DERIVED HERE, AND ONLY HERE.
 *
 * The 2026-08-19 four-file delivery removed every monetary column from the fact
 * data — no line total, no cost of sales, no discount, no campaign. What
 * survives is `items.consumer_price` (populated on 99.6% of items) and
 * `items.cost_ex_vat` (98.7%). So revenue and margin are computed as
 * quantity × list price, which means:
 *
 *   THESE ARE LIST-PRICE ESTIMATES, NOT TAKINGS. They exclude discounts,
 *   promotions and any price override at the till. Column names say so
 *   (`revenue_list_ex_vat`, not `revenue`) precisely so a downstream query
 *   cannot quietly present them as actual revenue.
 *
 * VAT: verified against the delivered item master at exactly 18%
 * (26.02 / 22.05 = 1.1800). `consumer_price` is the shelf price and therefore
 * VAT-inclusive, so ex-VAT revenue divides it by 1.18 — which is what makes it
 * comparable with `cost_ex_vat` on the same row. Mixing the two bases would
 * overstate margin by roughly 18 points.
 *
 * GRAIN CHOICES, measured rather than assumed.
 *
 *   - There is NO daily-by-item view. Distinct (date, store, item) exceeds
 *     16.7M of 26.9M sales rows, so a daily item view would barely compress the
 *     base table while costing 800MB+ — that grain is what made item questions
 *     take 566 seconds and time out in chat. Monthly and lifetime views
 *     collapse the same questions to thousands of rows.
 *   - Every view is deduplicated against the item master with DISTINCT ON.
 *     1,859 item numbers repeat in `items`, contributing 4,953 extra rows — a
 *     silent 1.7% inflation on any naive join. The same defect, unnoticed,
 *     inflated hypertoy revenue by 44.6%.
 *
 * Every view carries a UNIQUE index. That is not decoration: without one,
 * `REFRESH MATERIALIZED VIEW` cannot run CONCURRENTLY, and a plain refresh
 * takes ACCESS EXCLUSIVE — a full read outage on that view for its whole
 * duration. See insights/services/mv-refresh.service.js.
 *
 * Building logic lives in scripts/lib/mv-builder.js; this file is the list.
 *
 * Run: node scripts/create-zolstock-mvs.js [view_name]   (a name builds that one view only)
 * ─────────────────────────────────────────────────────────────────────────────
 */

require('dotenv').config();
const { getPool, endPool } = require('../services/db.zer4u');
const { createMVsForSchema } = require('./lib/mv-builder');

const SCHEMA = 'zolstock';

/** Israeli VAT, confirmed against items.cost / items.cost_ex_vat. */
const VAT = '1.18';

/**
 * One deduplicated row per item, with the price fields the money columns need.
 * DISTINCT ON keeps the first row per item_number; ordering by item_number then
 * consumer_price DESC makes that choice deterministic across rebuilds rather
 * than dependent on physical row order.
 */
const ITEM_DIM = schema => `
  SELECT DISTINCT ON (item_number)
         item_number, item_name, category, subcategory, item_family,
         -- TWO supplier columns, and the obvious name is the wrong one.
         -- items.positive_supplier is the SUPPLYING COMPANY, which is what a
         -- buyer means by "ספק" and what "sales by supplier" must group by.
         -- items.supplier is the manufacturer/importer, and its Latin values
         -- are stored CHARACTER-REVERSED in the export ('GNIDART SBD' is
         -- "DBS TRADING"), so it is unusable as a name.
         -- Until now the sales views carried the manufacturer under the name
         -- 'supplier', so every "sales by supplier" answer grouped by the
         -- wrong dimension and displayed reversed text. 'supplier' now means
         -- what everyone reading it assumed it meant; the old value is still
         -- available as 'manufacturer' for anyone who genuinely wants it.
         positive_supplier AS supplier,
         supplier          AS manufacturer,
         sku, consumer_price, cost_ex_vat, safety_stock, units_per_carton
    FROM ${schema}.items
   WHERE item_number IS NOT NULL
   ORDER BY item_number, consumer_price DESC NULLS LAST`;

/** Sales rows only, with money derived from the item master. */
const SALES = schema => `
  SELECT f.row_date,
         f.store_number,
         f.item_number,
         f.qty_sold,
         f.qty_sold * i.consumer_price / ${VAT}                        AS revenue_list_ex_vat,
         f.qty_sold * (i.consumer_price / ${VAT} - i.cost_ex_vat)      AS profit_list_ex_vat,
         i.item_name, i.category, i.subcategory, i.item_family,
         i.supplier, i.manufacturer, i.sku
    FROM ${schema}.facts f
    LEFT JOIN (${ITEM_DIM(schema)}) i ON i.item_number = f.item_number
   WHERE f.record_type = 'sales'`;

/**
 * Since FactT (2026-09-25) every fact row kind keys on item_number and joins
 * the catalogue at 100%, so the stock and order views key on item_number too.
 * `sku` is carried as a catalogue attribute, so a sku-worded question still
 * filters these views directly.
 */

function mvs(schema) {
  return [
    // ── mv_sales_daily — one row per day (~600) ──────────────────────────────
    // Totals and trends: "revenue this month", "how are we tracking".
    {
      name: 'mv_sales_daily',
      sql: `
        SELECT row_date,
               COUNT(*)                     AS line_count,
               SUM(qty_sold)                AS total_qty,
               SUM(revenue_list_ex_vat)     AS revenue_list_ex_vat,
               SUM(profit_list_ex_vat)      AS profit_list_ex_vat
          FROM (${SALES(schema)}) s
         GROUP BY row_date`,
      indexes: [{ name: 'uq_mv_sales_daily', col: 'row_date', unique: true }],
    },

    // ── mv_sales_daily_store — day × store (~600 × 96 ≈ 58k) ─────────────────
    {
      name: 'mv_sales_daily_store',
      sql: `
        SELECT s.row_date,
               s.store_number,
               st.store_name,
               COUNT(*)                     AS line_count,
               SUM(s.qty_sold)              AS total_qty,
               SUM(s.revenue_list_ex_vat)   AS revenue_list_ex_vat,
               SUM(s.profit_list_ex_vat)    AS profit_list_ex_vat
          FROM (${SALES(schema)}) s
          LEFT JOIN ${schema}.stores st ON st.store_number = s.store_number
         GROUP BY s.row_date, s.store_number, st.store_name`,
      indexes: [
        { name: 'uq_mv_sales_daily_store', col: 'row_date, store_number', unique: true },
        { name: 'idx_mv_sales_daily_store_store', col: 'store_number' },
      ],
    },

    // ── mv_sales_monthly_item — month × item (~20 months × 139k items) ───────
    // The view that makes item questions answerable inside chat's 15s budget.
    {
      name: 'mv_sales_monthly_item',
      sql: `
        SELECT DATE_TRUNC('month', s.row_date)::date AS month,
               s.item_number,
               MIN(s.item_name)             AS item_name,
               MIN(s.category)              AS category,
               MIN(s.subcategory)           AS subcategory,
               MIN(s.item_family)           AS item_family,
               MIN(s.supplier)              AS supplier,
               MIN(s.manufacturer)          AS manufacturer,
               MIN(s.sku)                   AS sku,
               SUM(s.qty_sold)              AS total_qty,
               SUM(s.revenue_list_ex_vat)   AS revenue_list_ex_vat,
               SUM(s.profit_list_ex_vat)    AS profit_list_ex_vat
          FROM (${SALES(schema)}) s
         WHERE s.row_date IS NOT NULL
         GROUP BY 1, 2`,
      indexes: [
        { name: 'uq_mv_sales_monthly_item', col: 'month, item_number', unique: true },
        { name: 'idx_mv_sales_monthly_item_item', col: 'item_number' },
      ],
    },

    // ── mv_sales_item_total — lifetime per item (~139k rows) ─────────────────
    // "Top 10 items by quantity / revenue" with no period filter reads this and
    // nothing else.
    {
      name: 'mv_sales_item_total',
      sql: `
        SELECT s.item_number,
               MIN(s.item_name)             AS item_name,
               MIN(s.category)              AS category,
               MIN(s.subcategory)           AS subcategory,
               MIN(s.item_family)           AS item_family,
               MIN(s.supplier)              AS supplier,
               MIN(s.manufacturer)          AS manufacturer,
               MIN(s.sku)                   AS sku,
               COUNT(*)                     AS line_count,
               MIN(s.row_date)              AS first_sold,
               MAX(s.row_date)              AS last_sold,
               SUM(s.qty_sold)              AS total_qty,
               SUM(s.revenue_list_ex_vat)   AS revenue_list_ex_vat,
               SUM(s.profit_list_ex_vat)    AS profit_list_ex_vat
          FROM (${SALES(schema)}) s
         GROUP BY s.item_number`,
      indexes: [
        { name: 'uq_mv_sales_item_total', col: 'item_number', unique: true },
        { name: 'idx_mv_sales_item_total_qty', col: 'total_qty DESC' },
      ],
    },

    // ── mv_sales_monthly_category — month × category (~20 × 47) ──────────────
    // Category and margin questions, which the old model could not answer at
    // all because no category dimension was joined.
    {
      name: 'mv_sales_monthly_category',
      sql: `
        SELECT DATE_TRUNC('month', s.row_date)::date AS month,
               COALESCE(s.category, '(ללא קטגוריה)') AS category,
               SUM(s.qty_sold)              AS total_qty,
               SUM(s.revenue_list_ex_vat)   AS revenue_list_ex_vat,
               SUM(s.profit_list_ex_vat)    AS profit_list_ex_vat
          FROM (${SALES(schema)}) s
         WHERE s.row_date IS NOT NULL
         GROUP BY 1, 2`,
      indexes: [{ name: 'uq_mv_sales_monthly_category', col: 'month, category', unique: true }],
    },

    // ── mv_sales_monthly_store_supplier — month × store × supplier (~300k) ──
    // "Sales of branch X by supplier" (task #108). Without it that question
    // grouped every sales row in facts by store and the item's supplier, and
    // timed out at 15s every time.
    {
      name: 'mv_sales_monthly_store_supplier',
      sql: `
        SELECT DATE_TRUNC('month', s.row_date)::date AS month,
               s.store_number,
               st.store_name,
               COALESCE(s.supplier, '(ללא ספק)') AS supplier,
               SUM(s.qty_sold)              AS total_qty,
               SUM(s.revenue_list_ex_vat)   AS revenue_list_ex_vat,
               SUM(s.profit_list_ex_vat)    AS profit_list_ex_vat
          FROM (${SALES(schema)}) s
          LEFT JOIN ${schema}.stores st ON st.store_number = s.store_number
         WHERE s.row_date IS NOT NULL
         GROUP BY 1, 2, 3, 4`,
      indexes: [
        { name: 'uq_mv_sales_monthly_store_supplier', col: 'month, store_number, supplier', unique: true },
        { name: 'idx_mv_sales_monthly_store_supplier_store', col: 'store_number, month' },
      ],
    },

    // ── mv_store_inventory — store × item stock (~2.9M rows) ──────────────────
    // Since FactT every store-inventory row carries an item key (before, 85%
    // had none and were excluded).
    {
      name: 'mv_store_inventory',
      sql: `
        SELECT f.store_number,
               st.store_name,
               f.item_number,
               MIN(i.sku)                   AS sku,
               MIN(i.item_name)             AS item_name,
               MIN(i.category)              AS category,
               MIN(i.supplier)              AS supplier,
               SUM(f.store_inventory_qty)   AS store_qty,
               MIN(i.safety_stock)          AS safety_stock
          FROM ${schema}.facts f
          LEFT JOIN (${ITEM_DIM(schema)}) i ON i.item_number = f.item_number
          LEFT JOIN ${schema}.stores st ON st.store_number = f.store_number
         WHERE f.record_type = 'store_inventory' AND f.item_number IS NOT NULL
         GROUP BY f.store_number, st.store_name, f.item_number`,
      indexes: [
        { name: 'uq_mv_store_inventory', col: 'store_number, item_number', unique: true },
        { name: 'idx_mv_store_inventory_item', col: 'item_number' },
      ],
    },

    // ── mv_warehouse_inventory — central stock per item (~10k rows) ──────────
    // warehouse_qty is the client's "current warehouse stock";
    // warehouse_qty_all_locations (new in FactT) counts every bin location,
    // including ones the main figure leaves out — they differ, keep both.
    {
      name: 'mv_warehouse_inventory',
      sql: `
        SELECT f.item_number,
               MIN(i.sku)                   AS sku,
               MIN(i.item_name)             AS item_name,
               MIN(i.category)              AS category,
               MIN(i.supplier)              AS supplier,
               SUM(f.warehouse_qty)         AS warehouse_qty,
               SUM(f.warehouse_qty_all_locations) AS warehouse_qty_all_locations,
               MIN(i.safety_stock)          AS safety_stock,
               MIN(i.consumer_price)        AS consumer_price,
               SUM(f.warehouse_qty * i.cost_ex_vat) AS stock_value_at_cost_ex_vat
          FROM ${schema}.facts f
          LEFT JOIN (${ITEM_DIM(schema)}) i ON i.item_number = f.item_number
         WHERE f.record_type = 'warehouse_inventory' AND f.item_number IS NOT NULL
         GROUP BY f.item_number`,
      indexes: [{ name: 'uq_mv_warehouse_inventory', col: 'item_number', unique: true }],
    },

    // ── mv_warehouse_daily — item × day, warehouse side (task #128) ──────────
    // The two period inputs of the warehouse order recommendation report
    // (המלצה להזמנה למחסן): units shipped from the warehouse to the stores,
    // and whether the item was in the warehouse that day. The in-stock flag
    // sits on ~43.5M date × store × item rows; the warehouse flag is 1 on at
    // most one of them per item × day, so SUM over a period = days in stock.
    // Item-days with neither a shipment nor stock are dropped — they add
    // nothing to either sum.
    {
      name: 'mv_warehouse_daily',
      sql: `
        SELECT f.row_date,
               f.item_number,
               COALESCE(SUM(f.qty_sold_to_branches), 0)    AS sold_to_branches,
               COALESCE(SUM(f.warehouse_in_stock_flag), 0) AS warehouse_in_stock_days
          FROM ${schema}.facts f
         WHERE f.record_type IN ('warehouse_shipment', 'in_stock_day')
           AND f.row_date IS NOT NULL AND f.item_number IS NOT NULL
         GROUP BY f.row_date, f.item_number
        HAVING COALESCE(SUM(f.qty_sold_to_branches), 0) <> 0
            OR COALESCE(SUM(f.warehouse_in_stock_flag), 0) <> 0`,
      indexes: [
        { name: 'uq_mv_warehouse_daily', col: 'row_date, item_number', unique: true },
        { name: 'idx_mv_warehouse_daily_item', col: 'item_number' },
      ],
    },

    // ── mv_warehouse_order_items — the report's item columns (task #128) ─────
    // One row per item the warehouse holds, has shipped or has orders for.
    // Everything here ignores the date and the stores, as in the report — a
    // plain sum over every row of the item: current and expected warehouse
    // stock (units and the feed's own carton figures), purchase and customer
    // orders, and the carton size the recommendation divides by.
    //
    // EXPECTED STOCK IS NOT A SNAPSHOT FIELD. On the 2026-12-18 load
    // `expected_warehouse_qty` / `_cartons` sit on three row kinds: the stock
    // snapshot (= current stock), purchase orders (+, the ordered quantity)
    // and customer orders (−). The report's Sum([מלאי צפוי במחסן]) adds all
    // three — current + on order from suppliers − owed to customers — so
    // summing the snapshot alone overstates stock days wherever orders are
    // open. Every other row kind carries NULL there (measured).
    //
    // Items with no row get 0, not NULL — the report sums an empty set to 0,
    // and the recommendation then covers the full 90 days.
    {
      name: 'mv_warehouse_order_items',
      sql: `
        SELECT k.item_number,
               i.sku, i.item_name, i.category, i.subcategory, i.supplier,
               i.units_per_carton,
               COALESCE(k.warehouse_qty, 0)                    AS warehouse_qty,
               COALESCE(k.warehouse_qty_all_locations, 0)      AS warehouse_qty_all_locations,
               COALESCE(k.warehouse_cartons, 0)                AS warehouse_cartons,
               COALESCE(k.warehouse_cartons_all_locations, 0)  AS warehouse_cartons_all_locations,
               COALESCE(k.expected_warehouse_qty, 0)           AS expected_warehouse_qty,
               COALESCE(k.expected_warehouse_cartons, 0)       AS expected_warehouse_cartons,
               COALESCE(k.purchase_order_qty, 0)               AS purchase_order_qty,
               COALESCE(k.purchase_order_cartons, 0)           AS purchase_order_cartons,
               COALESCE(k.customer_order_qty, 0)               AS customer_order_qty,
               COALESCE(k.customer_order_cartons, 0)           AS customer_order_cartons
          FROM (
            SELECT item_number,
                   SUM(warehouse_qty)                   AS warehouse_qty,
                   SUM(warehouse_qty_all_locations)     AS warehouse_qty_all_locations,
                   SUM(warehouse_cartons)               AS warehouse_cartons,
                   SUM(warehouse_cartons_all_locations) AS warehouse_cartons_all_locations,
                   SUM(expected_warehouse_qty)          AS expected_warehouse_qty,
                   SUM(expected_warehouse_cartons)      AS expected_warehouse_cartons,
                   SUM(purchase_order_qty)              AS purchase_order_qty,
                   SUM(purchase_order_cartons)          AS purchase_order_cartons,
                   SUM(customer_order_qty)              AS customer_order_qty,
                   SUM(customer_order_cartons)          AS customer_order_cartons
              FROM ${schema}.facts
             WHERE record_type IN ('warehouse_inventory', 'warehouse_shipment',
                                   'purchase_order', 'customer_order')
               AND item_number IS NOT NULL
             GROUP BY item_number
          ) k
          LEFT JOIN (${ITEM_DIM(schema)}) i ON i.item_number = k.item_number`,
      indexes: [{ name: 'uq_mv_warehouse_order_items', col: 'item_number', unique: true }],
    },

    // ── mv_open_orders — customer and purchase orders (~12k rows) ────────────
    // Both order kinds in one view with an `order_kind` discriminator, because
    // every question about them ("what is on order", "what is due in") wants
    // them side by side.
    {
      name: 'mv_open_orders',
      sql: `
        SELECT o.*, i.sku, i.item_name, i.supplier
          FROM (
            SELECT 'customer'::text          AS order_kind,
                   f.customer_order_id       AS order_id,
                   f.row_date,
                   f.item_number,
                   f.store_number,
                   f.priority_customer_number,
                   SUM(f.customer_order_qty) AS qty
              FROM ${schema}.facts f
             WHERE f.record_type = 'customer_order'
             GROUP BY 1, 2, 3, 4, 5, 6
            UNION ALL
            SELECT 'purchase'::text,
                   f.purchase_order_id,
                   f.row_date,
                   f.item_number,
                   NULL::text,
                   NULL::text,
                   SUM(f.purchase_order_qty)
              FROM ${schema}.facts f
             WHERE f.record_type = 'purchase_order'
             GROUP BY 1, 2, 3, 4, 5, 6
          ) o
          LEFT JOIN (${ITEM_DIM(schema)}) i ON i.item_number = o.item_number`,
      indexes: [
        { name: 'uq_mv_open_orders', col: 'order_kind, order_id, row_date, item_number, store_number, priority_customer_number', unique: true },
        { name: 'idx_mv_open_orders_item', col: 'item_number' },
      ],
    },
  ];
}

async function createMVs(targetSchema, emitLog, only = null) {
  const schema = targetSchema || SCHEMA;
  const list = mvs(schema).filter(mv => !only || mv.name === only);
  if (list.length === 0) throw new Error(`No view named ${only}`);
  const log = emitLog
    ? (msg) => emitLog('creating_mvs', msg)
    : (msg) => console.log(msg);

  await createMVsForSchema({
    pool: getPool(),
    schema,
    mvs: list,
    statementTimeoutMs: 3600000, // 60 min per view
    log,
  });

  if (!targetSchema) await endPool();
}

if (require.main === module) {
  createMVs(null, null, process.argv[2] || null).catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { createMVs, mvs, VAT };
