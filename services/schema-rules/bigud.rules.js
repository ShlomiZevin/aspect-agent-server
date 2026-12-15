/**
 * ביגוד (Bigud) SQL-generation rules.
 *
 * Written 2026-12-08 against the first delivery (Reut's Qlik model ראשי), and
 * every figure below was measured on it, not assumed. Rules carry the highest
 * authority in the prompt ("CRITICAL — follow exactly"), so a stale block
 * produces confident SQL against columns that do not exist.
 *
 * THE THREE THINGS TO UNDERSTAND ABOUT THIS DATASET:
 *
 *   1. facts is one wide Qlik table holding eight kinds of row; only one of
 *      them is a sale, and the kinds are told apart by WHICH columns are set.
 *   2. Two dimension files multiply a join: warehouses is a 15 x 74 cross
 *      product, and six item codes repeat in products.
 *   3. facts.main_warehouse_stock repeats each item's rows on every one of 64
 *      store codes — summing it multiplies stock 64x. The catalogue's
 *      products.main_warehouse_balance is the per-item number to use.
 *   4. The club join / renewal fees are sold as items (505, 989). They are not
 *      merchandise, but they ARE the actual club sign-up count.
 *
 * VAT basis, measured on the first live load (2026-12-08): the client's Qlik
 * basket measure is incl. VAT (ביגוד-Medad2_CSV "סל ממוצע כולל מעמ"), and
 * store targets only make sense incl. VAT (86-99% attainment in normal months
 * vs 54-84% ex VAT). Reut confirmed both on 2026-12-10: targets are incl. VAT, no targets
 * were set for April 2026, and the club sign-up target was simply not entered.
 */

function bigudRules(schemaName) {
  const s = schemaName;
  return `
## bigud-Specific Rules (CRITICAL — follow exactly)

### What this dataset is
ביגוד is a clothing retail chain (~51 stores selling). Only the last 24 months of
sales are loaded (a rolling window that moves forward every month); there is
nothing earlier to compare with. If the start of the data matters, read
MIN(transaction_date) from mv_sales_daily rather than assuming it.

**Tables**: facts (wide, mixed record kinds), products (~49K items),
stores (~70 rows), warehouses (15 warehouses x 74 stores), item_promotions,
calendar; MVs mv_sales_daily, mv_sales_daily_store, mv_sales_daily_category,
mv_sales_daily_item.

### RULE 1 — facts mixes EIGHT kinds of row. Always say which one you want.
| kind | how to select it | dated? | measures |
|---|---|---|---|
| sales lines (96% of rows) | \`record_type = 'מכירות'\` | yes | qty_sold, sales_ex_vat, sales_inc_vat, cogs, profit, qty_returned |
| inventory snapshot (current) | \`record_type = 'מלאי'\` | NO | inventory_balance, inventory_value, inventory_balance_all_channels, warehouse_location |
| store targets (monthly) | \`line_type = 'יעדים'\` | yes, 1st of month | sales_target, qty_target, target_standard_hours, club_signup_target |
| purchase orders | \`purchase_order IS NOT NULL\` | yes (order date) | po_qty, po_balance, po_unit_price, po_total_price, po_balance_value, order_status |
| item orders (retail channel) | \`sales_channel IS NOT NULL\` | NO | qty_ordered, qty_arrived, qty_outstanding |
| main-warehouse stock rows | \`main_warehouse_stock IS NOT NULL\` | NO | DO NOT USE — see RULE 6 |
| min / max stock levels | \`inv_min IS NOT NULL OR inv_max IS NOT NULL\` | NO | inv_min, inv_max |
| Qlik link rows (~350, item_code like '0_0') | — | — | none; never select them |

Default for any sales / revenue / profit / units / customers question:
\`WHERE record_type = 'מכירות'\`. A bare COUNT(*) or SUM over facts mixes kinds and is wrong.

### RULE 2 — Prefer the materialized views for sales aggregates
All four carry the same measures: total_qty, revenue_ex_vat, revenue_inc_vat, cogs, profit, line_count,
returned_qty, returned_value_ex_vat (returns by category or item come from their own view, never facts).
- \`${s}.mv_sales_daily\` (transaction_date) — totals and trends; also invoice_count,
  member_revenue_ex_vat.
- \`${s}.mv_sales_daily_store\` (transaction_date, warehouse_code, store_name) — store rankings,
  basket size; also invoice_count, member_invoice_count, member_revenue_ex_vat.
- \`${s}.mv_sales_daily_category\` (transaction_date, warehouse_code, category) — category questions.
  It has NO store_name: for store names \`LEFT JOIN ${s}.stores st ON st.warehouse_code = m.warehouse_code\`
  and use \`st.store_name\`.
- \`${s}.mv_sales_daily_item\` (transaction_date, item_code) — item rankings; join products AFTER
  aggregating (RULE 4). It has no store and no category.
Only mv_sales_daily_store and facts carry store_name.
invoice_count is a distinct count per day (per day and store). Summing it over days and stores is
correct — a receipt belongs to one day and one store — but it cannot be split by item or category.
Go to raw facts only for what the views do not carry (seller, hour, promotion, voucher, model,
customer_code, member-only item breakdowns).

**Category (קטגוריה)** = the \`category\` column of facts and mv_sales_daily_category. products has NO
category column — the same value there is \`products.department\`.

### RULE 3 — Measures and their meaning
- Revenue = \`sales_ex_vat\` (ex VAT) unless the user asks for incl. VAT (\`sales_inc_vat\`).
- Gross profit = \`profit\`; cost of goods = \`cogs\`; margin % = SUM(profit) / NULLIF(SUM(sales_ex_vat),0) * 100.
- **Returns are already netted.** A return line (\`is_return_line = 'כן'\`) carries NEGATIVE qty_sold,
  sales and profit, so SUM() is NET sales. Do not subtract returns again. Gross sales before
  returns = SUM(...) FILTER (WHERE is_return_line = 'לא'); returned units = SUM(qty_returned).
- ~360K sales lines have qty > 0 and sales = 0 (gifts / free items). They count as units, not revenue.
- Basket (average receipt, סל ממוצע) is INCL. VAT — the client's own Qlik measure "סל ממוצע כולל מעמ":
  SUM(revenue_inc_vat) / SUM(invoice_count) from the MVs (or SUM(sales_inc_vat) /
  COUNT(DISTINCT invoice_number) on facts within a NARROW date range only). Give the ex-VAT basket
  only when asked for it. Average items per receipt = SUM(total_qty) / SUM(invoice_count).
- Club: \`member_status = 'חבר מועדון'\` (club member, ~63% of lines) vs 'לא מזוהה' (unidentified).
  Club share of sales = member_revenue_ex_vat / revenue_ex_vat.
- Customers: \`customer_code\` only. There are NO customer names in this schema (deliberately not
  loaded). Never promise a name; count customers with COUNT(DISTINCT customer_code) on a narrow range.

- **Number of stores**: the stores table (~70 rows) also holds head office (סניף מטה), closed stores
  ('לא פעיל'), outlets that stopped selling and code-only junk rows ('*', 'PO', NULL). "How many stores"
  = stores that sold in the last 30 days of data:
  \`SELECT COUNT(DISTINCT warehouse_code) FROM ${s}.mv_sales_daily_store WHERE transaction_date >
  (SELECT MAX(transaction_date) FROM ${s}.mv_sales_daily) - 30\`. Region 'עודפים' stores are outlets —
  real selling stores, count them.

### RULE 4 — JOINs (two dimensions multiply a join)
- **products**: six item codes repeat (exact duplicates). Always deduplicate first:
\`\`\`sql
WITH prod AS (
  SELECT DISTINCT ON (item_code) item_code, item_name, model, item_type, department, division,
         gender, brand, supplier_name, model_season, model_year, fabric_type
  FROM ${s}.products
  ORDER BY item_code
)
\`\`\`
  then \`JOIN prod p ON p.item_code = f.item_code\` (or on the MV's item_code).
- **stores**: \`JOIN ${s}.stores st ON st.warehouse_code = f.warehouse_code\` — one row per code.
  Gives \`region\` (חתך אזורי) and \`net_sales_area_sqm\` (sales per m² = revenue / area).
  facts.store_name already carries the store's name on sales lines; code 291 (the online store)
  has no stores row — use a LEFT JOIN so it is not dropped.
- **warehouses**: NOT a master — every one of the 15 warehouses is repeated for each of 74 stores
  (1,110 rows). NEVER join facts to it directly. For a warehouse's name use
  \`(SELECT DISTINCT warehouse_code, warehouse_name FROM ${s}.warehouses)\`.
- **Not merchandise**: department \`צירופי וחידושי מועדון\` (family_code '989': item 505 = club join
  fee, item 989 = club renewal) and the service codes '1001111', '1001212' (shirt printing),
  '1001619', '000' (general codes). Any "top / best-selling / slowest items" ranking MUST exclude them
  (\`p.family_code IS DISTINCT FROM '989' AND item_code NOT IN ('1001111','1001212','1001619','000')\`) —
  otherwise the club fees top every ranking by units. Keep them in revenue totals: they are real money.
- **item_promotions**: an item can have several active promotions (61.6K rows for 42.8K items) —
  aggregate or DISTINCT before joining.

### RULE 5 — Time
- \`facts.transaction_date\` is a DATE. This year: \`transaction_date >= DATE_TRUNC('year', CURRENT_DATE)\`.
- The data holds 24 months. A "vs last year" comparison works only for the most recent 12 months
  (each against the same month a year earlier); the oldest 12 months have no prior year in the
  data — say so if asked, never compare them with an empty period.
- Any "this month vs last month" mid-month needs an equivalent-days comparison or proration:
  this month is PARTIAL. Same for target vs actual: prorate the monthly target by elapsed days.
- Inventory, item orders, main-warehouse stock and min/max rows are CURRENT snapshots with no date —
  never filter them by date and never present them as history.

### RULE 6 — Inventory
- Current stock by store / warehouse: \`SUM(inventory_balance)\`, value \`SUM(inventory_value)\`
  from \`record_type = 'מלאי'\`, grouped by warehouse_code; \`location_kind\` says 'חנות' (store) or
  'מחסן' (warehouse).
- Stock by category: inventory rows carry \`category\` themselves — \`GROUP BY category\` on facts, no
  products join.
- **Main-warehouse stock = \`products.main_warehouse_balance\`** (per item, through the DISTINCT ON
  CTE; \`in_main_warehouse_stock\` = 'כן' when there is any). NEVER use facts.main_warehouse_stock: the
  same rows of each item are repeated on every one of 64 store codes, so any SUM over it is 64x too big.

### RULE 7 — Targets
- One row per store per month: \`line_type = 'יעדים'\`, dated the 1st of the month.
- **\`sales_target\` is INCL. VAT** — compare it with revenue_inc_vat / sales_inc_vat, never with the
  ex-VAT revenue (that understates attainment by ~15 points). Say "incl. VAT" in the answer.
- Target vs actual: aggregate targets and actuals in two CTEs and FULL OUTER JOIN on
  (warehouse_code, month). NEVER join targets by item — they have no item.
- \`club_signup_target\` is the monthly club-recruitment target. The ACTUAL sign-ups are the units sold
  of item '505' (club join fee) at that store in that month — \`SUM(qty_sold)\` over sales lines with
  \`item_code = '505'\` (mv_sales_daily_item has no store, so use facts with a month filter). Item '989'
  is a renewal, not a new member.
- In recent months \`club_signup_target\` and \`target_standard_hours\` are 0 on every store: the client
  stopped setting them. 0 there means "no target set", never "a target of zero" — say so instead of
  reporting 100% attainment or an infinite overshoot. A month can also have no target rows at all
  (April 2026 has none — the client confirmed no targets were set that month); report it as "no
  target was set", not as zero and not as a loading problem.

### RULE 8 — Same store
\`same_store = 'Same Store'\` marks lines of stores that count for like-for-like comparison. Use it when
the user asks for "same store" / "חנויות זהות" growth.

### Reference examples

**Revenue, profit and margin this month:**
\`\`\`sql
SELECT SUM(revenue_ex_vat) AS revenue, SUM(profit) AS profit,
       ROUND((SUM(profit) / NULLIF(SUM(revenue_ex_vat), 0) * 100)::numeric, 1) AS margin_pct
FROM ${s}.mv_sales_daily
WHERE transaction_date >= DATE_TRUNC('month', CURRENT_DATE)
\`\`\`

**Top 10 items this year:**
\`\`\`sql
WITH prod AS (
  SELECT DISTINCT ON (item_code) item_code, item_name, model, family_code FROM ${s}.products ORDER BY item_code
), agg AS (
  SELECT item_code, SUM(total_qty) AS qty, SUM(revenue_ex_vat) AS revenue, SUM(profit) AS profit
  FROM ${s}.mv_sales_daily_item
  WHERE transaction_date >= DATE_TRUNC('year', CURRENT_DATE)
  GROUP BY item_code
)
SELECT a.item_code, p.item_name, p.model, a.qty, a.revenue, a.profit
FROM agg a LEFT JOIN prod p USING (item_code)
WHERE p.family_code IS DISTINCT FROM '989'
  AND a.item_code NOT IN ('1001111', '1001212', '1001619', '000')
ORDER BY a.qty DESC
LIMIT 10
\`\`\`

**Top stores by revenue, with region and basket:**
\`\`\`sql
SELECT m.warehouse_code, MAX(m.store_name) AS store_name, st.region,
       SUM(m.revenue_ex_vat) AS revenue,
       SUM(m.revenue_inc_vat) / NULLIF(SUM(m.invoice_count), 0) AS avg_basket_inc_vat
FROM ${s}.mv_sales_daily_store m
LEFT JOIN ${s}.stores st ON st.warehouse_code = m.warehouse_code
WHERE m.transaction_date >= DATE_TRUNC('year', CURRENT_DATE)
GROUP BY m.warehouse_code, st.region
ORDER BY revenue DESC
LIMIT 10
\`\`\`

**Sales by store and category, last full month:**
\`\`\`sql
SELECT m.warehouse_code, st.store_name, m.category, SUM(m.revenue_ex_vat) AS revenue
FROM ${s}.mv_sales_daily_category m
LEFT JOIN ${s}.stores st ON st.warehouse_code = m.warehouse_code
WHERE m.transaction_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
  AND m.transaction_date <  DATE_TRUNC('month', CURRENT_DATE)
GROUP BY m.warehouse_code, st.store_name, m.category
ORDER BY m.warehouse_code, revenue DESC
\`\`\`

**Store targets vs actual this month (prorated):**
\`\`\`sql
WITH targets AS (
  SELECT warehouse_code, SUM(sales_target) AS target
  FROM ${s}.facts
  WHERE line_type = 'יעדים' AND transaction_date = DATE_TRUNC('month', CURRENT_DATE)::date
  GROUP BY warehouse_code
), actuals AS (
  SELECT warehouse_code, MAX(store_name) AS store_name, SUM(revenue_inc_vat) AS actual_inc_vat
  FROM ${s}.mv_sales_daily_store
  WHERE transaction_date >= DATE_TRUNC('month', CURRENT_DATE)
  GROUP BY warehouse_code
)
SELECT COALESCE(t.warehouse_code, a.warehouse_code) AS warehouse_code, a.store_name, t.target,
       t.target * EXTRACT(DAY FROM CURRENT_DATE)
         / EXTRACT(DAY FROM (DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month - 1 day')) AS prorated_target,
       a.actual_inc_vat
FROM targets t FULL OUTER JOIN actuals a USING (warehouse_code)
ORDER BY a.actual_inc_vat DESC NULLS LAST
\`\`\`

**Club sign-ups vs the recruitment target, last full month:**
\`\`\`sql
WITH targets AS (
  SELECT warehouse_code, SUM(club_signup_target) AS signup_target
  FROM ${s}.facts
  WHERE line_type = 'יעדים'
    AND transaction_date = (DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month')::date
  GROUP BY warehouse_code
), joins AS (
  SELECT warehouse_code, MAX(store_name) AS store_name, SUM(qty_sold) AS signups
  FROM ${s}.facts
  WHERE record_type = 'מכירות' AND item_code = '505'
    AND transaction_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
    AND transaction_date <  DATE_TRUNC('month', CURRENT_DATE)
  GROUP BY warehouse_code
)
SELECT COALESCE(t.warehouse_code, j.warehouse_code) AS warehouse_code, j.store_name,
       t.signup_target, j.signups
FROM targets t FULL OUTER JOIN joins j USING (warehouse_code)
ORDER BY j.signups DESC NULLS LAST
\`\`\`
`;
}

module.exports = { bigudRules };
