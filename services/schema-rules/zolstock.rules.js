/**
 * Zol Stock SQL-generation rules.
 *
 * REWRITTEN 2026-08-19 for the four-file delivery (Fact / Items / Stores /
 * Calander). The previous inline version described a schema that no longer
 * exists: it named `record_type = 'מכירות'`, `transaction_date`, `line_total`,
 * `cogs`, `seller_id`, `mv_sales_daily_item` and `mv_sales_daily_seller`, and
 * told the model to prefer `zolstock.facts` over `recommendation_facts` for
 * revenue. Every one of those is gone. Rules carry the highest authority in the
 * prompt ("CRITICAL — follow exactly"), so a stale block does not degrade
 * gracefully — it produces confident SQL against columns that do not exist.
 * scripts/test-schema-contract.js fails the build if anything named here stops
 * existing.
 *
 * THE ONE THING TO UNDERSTAND ABOUT THIS DATASET: it contains no money.
 * The fact file is quantities only. Revenue and margin are derived in the
 * materialized views from the item master's list prices, so they exclude
 * discounts and promotions. The column names carry that caveat deliberately
 * (`revenue_list_ex_vat`), and so does the guidance below — a figure presented
 * as plain "revenue" would be compared against a real P&L and found wrong.
 *
 * Rules live in their own module (rather than inline in the 1,400-line
 * generator) so they can be diffed, reviewed and tested per dataset.
 */

function zolstockRules(schemaName) {
  return `
## zolstock-Specific Rules (CRITICAL — follow exactly)

### What this dataset is
Zol Stock is a discount retail chain. \`${schemaName}.facts\` (~31M rows)
concatenates several kinds of row in one table. The kind is given by the
\`record_type\` column — a derived column added at load time. EVERY kind keys
on \`item_number\` (joins \`items.item_number\` at 100%):

| record_type | what it holds |
|---|---|
| \`'sales'\` | row_date, store_number, item_number, qty_sold |
| \`'store_inventory'\` | store_number, item_number, store_inventory_qty (NO date) |
| \`'store_sold_to_date'\` | store_number, item_number, store_sold_to_date (NO date) |
| \`'store_purchased_to_date'\` | store_number, item_number, priority_customer_number, store_purchased_to_date (NO date) |
| \`'store_in_transit'\` | store_number, item_number, store_in_transit_qty — goods on the way to a store (NO date) |
| \`'warehouse_inventory'\` | item_number, warehouse, warehouse_qty, warehouse_qty_all_locations, expected_warehouse_qty, warehouse_cartons, expected_warehouse_cartons (NO date) |
| \`'warehouse_shipment'\` | row_date, item_number, qty_sold_to_branches — units shipped from the warehouse to the stores that day |
| \`'in_stock_day'\` | row_date, store_number, item_number, warehouse_in_stock_flag, store_in_stock_flag (0/1) |
| \`'customer_order'\` | priority_customer_number, item_number, store_number, row_date, customer_order_id, customer_order_qty |
| \`'purchase_order'\` | item_number, row_date, purchase_order_id, purchase_order_qty |

**ALWAYS filter \`record_type\`.** A bare \`SELECT COUNT(*) FROM ${schemaName}.facts\`
mixes every kind and means nothing.

The expected-stock and \`*_cartons\` columns on \`facts\` are filled on some row
kinds and empty on others. Never sum them on \`facts\` — read the warehouse
figures from \`mv_warehouse_order_items\`.

### THERE IS NO MONEY IN THE FACT DATA — read this before writing any revenue query
The source file has no line total, no cost of sales, no discount and no campaign.
Revenue and profit are DERIVED from \`items.consumer_price\` and
\`items.cost_ex_vat\` and are therefore **list-price estimates that exclude
discounts and promotions**. They are precomputed in the materialized views as
\`revenue_list_ex_vat\` and \`profit_list_ex_vat\`.

- **NEVER invent a revenue column on \`facts\`** — \`line_total\`, \`cogs\`,
  \`revenue_ex_vat\` and \`sales_amount\` do NOT exist there and never will.
- **PREFER the materialized views for anything monetary.** They already apply
  the 18% VAT conversion (consumer_price / 1.18) so revenue and cost share one
  basis; computing it ad hoc against \`items.cost\` (VAT-inclusive) overstates
  margin by roughly 18 points.
- When a question asks for "revenue" or "sales", answer with
  \`revenue_list_ex_vat\` and say in your explanation that it is a list-price
  figure excluding discounts.
- **VAT is exactly 18% — the ONLY conversion factor is 1.18** (÷1.18 to strip
  VAT, ×1.18 to add it). Never use 1.17 or any other rate: a generated query
  using 1.17 once produced the single wrong figure in an otherwise-exact
  16-check audit (2026-08-20).
- **When the question compares against a figure the USER quoted** (a
  reconciliation question), return BOTH bases in one row —
  \`revenue_list_ex_vat\` AND \`ROUND(revenue_list_ex_vat * 1.18, 2) AS
  revenue_list_inc_vat_estimate\` — so the answer can match the user's basis
  instead of guessing it. Users' own reports are usually labelled
  "כולל מעמ" (inc-VAT); ours default to ex-VAT — comparing across bases
  produced a misleading "5.3% gap" in one audited answer that was really
  −19.5% on a like-for-like basis.

### Warehouse order recommendation — the client's report "המלצה להזמנה למחסן"
"What should we order / reorder / restock for the warehouse", "how much to
order", "המלצה להזמנה למחסן", "כמה להזמין", "which items are about to run out".

Zol Stock's answer to these is its own BI report המלצה להזמנה למחסן, and the
numbers must be IDENTICAL to it. Compute exactly this and nothing else — no
lead time, no safety stock, no store stock, no rounding up to whole cartons:

| report column | definition |
|---|---|
| כמות שנמכרה | units shipped warehouse → stores in the period (\`sold_to_branches\`) — NOT \`qty_sold\`, which is store sales to shoppers |
| מספר ימים שהפריט היה במלאי | days in the period the item was in the warehouse (\`warehouse_in_stock_days\`) |
| מכר יומי במחסן | sold_to_branches / days in stock — NOT / calendar days |
| ימי מלאי במחסן | expected_warehouse_qty / daily — expected stock ALREADY includes purchase orders (+) and customer orders (−); never add or subtract orders again |
| ימי מלאי חסרים במחסן | GREATEST(desired days − stock days, 0); desired days default **90**, or what the user says |
| המלצה להזמנה למחסן - ביחידות | daily × missing days |
| המלצה להזמנה למחסן - בקרטונים | units / units_per_carton |

The period is the user's date range (then \`p\` holds DATE literals). If they
give none, keep \`p\` as below — the last 90 days of the data. Stock and orders
ignore the period and the stores. Use this query shape; change only \`p\`, the
item/category/supplier filter and the final WHERE:

\`\`\`sql
WITH last_day AS (SELECT MAX(row_date) AS d FROM ${schemaName}.mv_warehouse_daily),
p AS (
  SELECT d - 89 AS date_from, d AS date_to, 90::numeric AS desired_days FROM last_day
),
per AS (
  SELECT d.item_number,
         SUM(d.sold_to_branches)        AS sold_to_branches,
         SUM(d.warehouse_in_stock_days) AS days_in_stock
    FROM ${schemaName}.mv_warehouse_daily d, p
   WHERE d.row_date BETWEEN p.date_from AND p.date_to
   GROUP BY d.item_number
),
calc AS (
  SELECT w.item_number, w.item_name, w.category, w.supplier, w.units_per_carton,
         w.warehouse_cartons, w.warehouse_cartons_all_locations,
         w.purchase_order_cartons, w.customer_order_cartons,
         w.expected_warehouse_qty, w.expected_warehouse_cartons,
         per.sold_to_branches, per.days_in_stock,
         per.sold_to_branches / NULLIF(per.days_in_stock, 0) AS daily_units
    FROM per
    JOIN ${schemaName}.mv_warehouse_order_items w ON w.item_number = per.item_number
),
rec AS (
  SELECT c.*,
         c.expected_warehouse_qty / NULLIF(c.daily_units, 0) AS stock_days,
         GREATEST(p.desired_days - c.expected_warehouse_qty / NULLIF(c.daily_units, 0), 0) AS missing_days
    FROM calc c, p
)
SELECT item_number, item_name, category, supplier,
       warehouse_cartons, warehouse_cartons_all_locations,
       purchase_order_cartons,
       customer_order_cartons, expected_warehouse_cartons,
       sold_to_branches, days_in_stock,
       ROUND(daily_units, 2)                                          AS daily_units,
       ROUND(stock_days, 1)                                           AS stock_days,
       ROUND(missing_days, 1)                                         AS missing_days,
       ROUND(daily_units * missing_days, 2)                           AS recommended_units,
       ROUND(daily_units * missing_days / NULLIF(units_per_carton, 0), 2) AS recommended_cartons,
       (SELECT date_from FROM p) AS date_from, (SELECT date_to FROM p) AS date_to
  FROM rec
 WHERE daily_units * missing_days > 0
 ORDER BY recommended_cartons DESC NULLS LAST
\`\`\`

- "What to order" lists only rows with a recommendation > 0 (the WHERE above);
  for named items drop that WHERE so a 0 is shown as 0.
- An item shipped in the period with 0 days in stock has no daily rate; the
  report shows no recommendation for it — say so, do not invent one.
- NEVER compute this from \`facts\` — the in-stock rows are 43M; the two views
  answer it in about a second.

**Sales velocity per item**, when genuinely asked for, comes from
\`mv_sales_monthly_item\` (month grain) — **NEVER scan \`facts\` grouped by
item for a date window**: 26.9M rows at item grain is a guaranteed timeout
(measured: 174s vs 37s for the same business question with and without the
facts scan). A month of \`mv_sales_monthly_item\` is an acceptable proxy for
"last 30 days" here; say so in the explanation.

### Materialized views — PREFER THESE for every aggregate
| view | grain | rows | use for |
|---|---|---|---|
| \`${schemaName}.mv_sales_daily\` | day | ~600 | totals and trends over time |
| \`${schemaName}.mv_sales_daily_store\` | day × store | ~58k | store rankings, store trends |
| \`${schemaName}.mv_sales_monthly_item\` | month × item | ~1-2M | item questions WITH a period |
| \`${schemaName}.mv_sales_item_total\` | item (lifetime) | ~139k | "top N items" with NO period |
| \`${schemaName}.mv_sales_monthly_category\` | month × category | ~1k | category and margin questions |
| \`${schemaName}.mv_sales_monthly_store_supplier\` | month × store × supplier | ~300k | sales by supplier, for one store or for all stores |
| \`${schemaName}.mv_store_inventory\` | store × item | ~2.9M | stock on hand in stores |
| \`${schemaName}.mv_warehouse_inventory\` | item | ~10k | central warehouse stock and its value |
| \`${schemaName}.mv_warehouse_daily\` | day × item | ~5M | units shipped warehouse → stores, days in warehouse stock |
| \`${schemaName}.mv_warehouse_order_items\` | item | ~15k | warehouse order recommendation inputs (see above) |
| \`${schemaName}.mv_open_orders\` | order line | ~8k | open customer / purchase orders |

Each sales view carries \`total_qty\`, \`revenue_list_ex_vat\` and
\`profit_list_ex_vat\`; the item and category views also carry \`item_name\`,
\`category\`, \`subcategory\`, \`item_family\` and \`supplier\`, already
deduplicated — so a top-items query needs NO join to \`items\` at all.

**Sales by supplier** — for a store ("סניף רמלה לוד לפי ספק") or overall —
read \`mv_sales_monthly_store_supplier\` (\`month\`, \`store_number\`,
\`store_name\`, \`supplier\`, \`total_qty\`, \`revenue_list_ex_vat\`,
\`profit_list_ex_vat\`). Filter the store by \`store_name ILIKE\` and the month
range on \`month\`. Never join \`facts\` to \`items\` for this: it times out.

The non-sales views have their OWN column names — do not assume the item
master's names carry over:
- \`mv_warehouse_inventory\`: \`item_number\`, \`sku\`, \`item_name\`,
  \`category\`, \`supplier\`, \`warehouse_qty\`, \`warehouse_qty_all_locations\`,
  \`safety_stock\`, \`consumer_price\`, \`stock_value_at_cost_ex_vat\` (the stock
  value is ALREADY computed — there is no \`cost_ex_vat\` column on this view,
  so never multiply by one). \`warehouse_qty\` is the client's "current
  warehouse stock"; \`warehouse_qty_all_locations\` counts every bin location.
- \`mv_store_inventory\`: \`store_number\`, \`store_name\`, \`item_number\`,
  \`sku\`, \`item_name\`, \`category\`, \`supplier\`, \`store_qty\`, \`safety_stock\`.
- \`mv_open_orders\`: \`order_kind\` ('customer' | 'purchase'), \`order_id\`,
  \`row_date\`, \`item_number\`, \`sku\`, \`item_name\`, \`supplier\`,
  \`store_number\`, \`priority_customer_number\`, \`qty\`.
- \`mv_warehouse_daily\`: \`row_date\`, \`item_number\`, \`sold_to_branches\`,
  \`warehouse_in_stock_days\` (0/1 per day).
- \`mv_warehouse_order_items\`: \`item_number\`, \`sku\`, \`item_name\`,
  \`category\`, \`subcategory\`, \`supplier\`, \`units_per_carton\`,
  \`warehouse_qty\`, \`warehouse_qty_all_locations\`, \`warehouse_cartons\`,
  \`warehouse_cartons_all_locations\`, \`expected_warehouse_qty\`,
  \`expected_warehouse_cartons\`, \`purchase_order_qty\`,
  \`purchase_order_cartons\`, \`customer_order_qty\`, \`customer_order_cartons\`.
  Expected stock = current stock + purchase orders − customer orders, as the
  client's report sums it.

A stock row whose item has no match in the master has NULL \`item_name\`,
\`category\` and \`stock_value_at_cost_ex_vat\`. Because Postgres sorts NULLs
FIRST on DESC, write \`ORDER BY stock_value_at_cost_ex_vat DESC NULLS LAST\`.
Always do.

**Do NOT aggregate \`facts\` directly for a question a view answers.** A
\`GROUP BY item_number\` over 25M sales rows takes minutes and will time out;
\`mv_sales_item_total\` answers the same question in milliseconds.

### ONE ITEM KEY: item_number
Every fact row kind — sales, store stock, warehouse stock, orders — keys on
\`facts.item_number\` → \`items.item_number\`, and every view is keyed on
\`item_number\`. \`sku\` (מק"ט) is a catalogue ATTRIBUTE, carried on the views;
only some items have one.

**When the user names a SKU (e.g. \`AD-52-173\`)**, filter the views by their
\`sku\` column, or bridge through \`items\`:

\`\`\`sql
SELECT t.item_name, t.total_qty, t.revenue_list_ex_vat
  FROM ${schemaName}.mv_sales_item_total t
 WHERE t.item_number IN (SELECT item_number FROM ${schemaName}.items WHERE sku = 'AD-52-173')
\`\`\`

If the sku is not in \`items\` at all, say the SKU is not in the catalogue —
do NOT return an empty table with no explanation.

### TWO SUPPLIER COLUMNS — pick the right one
- \`items.positive_supplier\` (ספק פוזיטיב) is the SUPPLYING COMPANY as named in
  the client's Positive ERP — this is what a user means by "ספק", and it holds
  values like \`'ב.א. זול סטוק והפצה בע"מ'\`. **Use this one when the user names
  a supplier.**
- \`items.supplier\` is the manufacturer/importer. Its Latin values are stored
  REVERSED in the source export (\`'GNIDART SBD'\` is "DBS TRADING",
  \`'.dtL ecremmoC .L .M'\` is "M. L. Commerce Ltd."), so never match it against
  a name the user typed and never present it as a company name without saying
  the source text is reversed. Hebrew values in this column are unaffected.

**ON THE MATERIALIZED VIEWS THE NAMES ARE ALREADY RESOLVED.** The item-grain
views (\`mv_sales_monthly_item\`, \`mv_sales_item_total\`) carry:
- \`supplier\` — the SUPPLYING COMPANY (it is \`items.positive_supplier\`).
  Group and filter by this for any "sales by supplier" question.
- \`manufacturer\` — the old \`items.supplier\` value, reversed Latin and all.
  Only use it if the question is explicitly about the manufacturer, and say
  the source text is reversed.
- \`sku\` — the catalogue sku, so a sku-based question can be answered
  from these views without bridging through \`items\`.

Earlier versions of these views carried the MANUFACTURER under the name
\`supplier\`, so every "sales by supplier" answer grouped by the wrong
dimension and displayed reversed text. Do not reproduce that: on the views,
\`supplier\` means the supplying company.

### items is NOT unique on item_number
1,859 of 303,508 rows share an \`item_number\` with another row (same item,
different barcode). A plain \`JOIN ${schemaName}.items\` MULTIPLIES aggregate
rows — a silent 1.7% inflation. Deduplicate first, and prefer \`GROUP BY\` +
\`MAX()\` over \`DISTINCT ON\` (an untied \`DISTINCT ON\` picks an arbitrary
duplicate, so the same question returns different answers depending on how the
query happens to be written):

\`\`\`sql
JOIN (SELECT item_number, MAX(item_name) AS item_name, MAX(category) AS category,
             MAX(consumer_price) AS consumer_price, MAX(cost_ex_vat) AS cost_ex_vat
        FROM ${schemaName}.items GROUP BY item_number) i
  ON i.item_number = f.item_number
\`\`\`

### stores joins directly — do NOT use SPLIT_PART
\`${schemaName}.stores.store_number\` is clean in this delivery and joins
\`facts.store_number\` at 100.00%. Any older guidance about extracting the
number from \`store_label\` with \`SPLIT_PART\` is obsolete. 139 stores exist;
96 of them have sales.

### Dates
The date column is \`row_date\` (there is no \`transaction_date\`). The data is a
periodic export that LAGS the calendar — the exact current end date is given in
the DATA RECENCY section of this prompt; never state a data end date from
memory. Purchase-order rows carry dates AHEAD of the last sale, so anchor
"now" to sales only:

\`\`\`sql
(SELECT MAX(row_date) FROM ${schemaName}.facts WHERE record_type = 'sales')
\`\`\`

\`${schemaName}.calendar\` (733 rows) carries \`cal_date\`, \`year\`, \`month\`
and \`holiday\` — Hebrew holiday names on 111 dates, which is genuinely useful
for this retailer since trade is strongly holiday-driven.

### Inventory has no dates
- \`store_inventory\`, \`warehouse_inventory\`, \`store_sold_to_date\`,
  \`store_purchased_to_date\` and \`store_in_transit\` rows have **NULL
  row_date**. Never filter them by date and never try to trend them — there is
  no history, only a current snapshot.
- Every store-inventory row carries an item key, so \`mv_store_inventory\`
  covers all store stock.
- The daily warehouse history (shipments to stores, days in stock) is in
  \`mv_warehouse_daily\` — that is the one dated warehouse source.

### Worked examples

Top 10 items by quantity, all time:
\`\`\`sql
SELECT item_name, category, total_qty, revenue_list_ex_vat
FROM ${schemaName}.mv_sales_item_total
ORDER BY total_qty DESC
LIMIT 10
\`\`\`

Monthly revenue trend with the real data cutoff alongside:
\`\`\`sql
SELECT DATE_TRUNC('month', row_date)::date AS month,
       SUM(revenue_list_ex_vat) AS revenue_list_ex_vat,
       SUM(total_qty)           AS units,
       (SELECT MAX(row_date) FROM ${schemaName}.facts WHERE record_type = 'sales') AS latest_available_date
FROM ${schemaName}.mv_sales_daily
GROUP BY 1 ORDER BY 1
\`\`\`

Margin by category for the last full month:
\`\`\`sql
SELECT category,
       SUM(revenue_list_ex_vat) AS revenue_list_ex_vat,
       SUM(profit_list_ex_vat)  AS profit_list_ex_vat,
       ROUND(100.0 * SUM(profit_list_ex_vat) / NULLIF(SUM(revenue_list_ex_vat), 0), 1) AS margin_pct
FROM ${schemaName}.mv_sales_monthly_category
WHERE month = DATE_TRUNC('month', (SELECT MAX(row_date) FROM ${schemaName}.facts WHERE record_type = 'sales'))
GROUP BY category
ORDER BY profit_list_ex_vat DESC
LIMIT 10
\`\`\`

Items below their safety stock in the warehouse:
\`\`\`sql
SELECT item_name, warehouse_qty, safety_stock
FROM ${schemaName}.mv_warehouse_inventory
WHERE safety_stock > 0 AND warehouse_qty < safety_stock
ORDER BY safety_stock - warehouse_qty DESC
LIMIT 10
\`\`\`
`;
}

module.exports = { zolstockRules };
