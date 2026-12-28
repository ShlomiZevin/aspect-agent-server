/**
 * עידן 2000 (Idan 2000) SQL-generation rules.
 *
 * Written 2026-12-21 against the first delivery (the client's Qlik model
 * ראשי), and every figure below was measured on it, not assumed. Rules carry
 * the highest authority in the prompt ("CRITICAL — follow exactly"), so a stale
 * block produces confident SQL against columns that do not exist.
 *
 * WHAT TO UNDERSTAND ABOUT THIS DATASET:
 *
 *   1. One fact table, one row per receipt line. Unlike the wide Qlik facts of
 *      bigud / hypertoy there is no mix of record kinds: no inventory, no
 *      targets, no orders. Sales only.
 *   2. Returns are negative-quantity lines, so SUM() is already net.
 *   3. The items file carries a code and a name and nothing else — no category,
 *      brand, department or supplier. Supplier is on the sales line and is
 *      blank on 62% of lines.
 *   4. 35 stores under two brands (stores.store_group). Two store names occur
 *      under two franchise codes (מעלות, גלילות).
 */

function idan2000Rules(schemaName) {
  const s = schemaName;
  return `
## idan2000-Specific Rules (CRITICAL — follow exactly)

### What this dataset is
עידן 2000 is a toy store chain in Israel: 35 stores under two brands — "עידן 2000" and
"כפר השעשועים" (stores.store_group). Sales history runs from 2021-01-01 (a fixed fact of this dataset — date-ok) to the latest loaded day
(~5.9 years, ~8.8M receipt lines). Read the latest day from MAX(sale_date) of mv_sales_daily rather
than assuming it.

**Tables**: sales (one row per receipt line), products (~167K items), suppliers (~320), stores (35),
calendar; MVs mv_sales_daily, mv_sales_daily_store, mv_sales_daily_item, mv_sales_daily_supplier,
mv_sales_hourly.

### RULE 1 — sales is the only fact table, and it has sales lines only
There is NO inventory, no stock, no targets, no purchase orders, no categories in this dataset.
If asked about any of them, say plainly that the data does not contain it — never invent a column.
The only dimensions are: date, hour, store (and brand), item (code + name), supplier, seller,
customer label, promotion, register, invoice.

### RULE 2 — Prefer the materialized views for sales aggregates
All five carry the same measures: total_qty, revenue_ex_vat, revenue_inc_vat, cogs, profit, line_count,
returned_qty, returned_value_ex_vat (returns are also in the net sums — see RULE 3).
- \`${s}.mv_sales_daily\` (sale_date) — totals and trends; also invoice_count.
- \`${s}.mv_sales_daily_store\` (sale_date, store_key) — store and brand rankings, basket size;
  also invoice_count. It has NO store name: \`JOIN ${s}.stores st ON st.store_key = m.store_key\`
  and use st.store_name / st.store_group.
- \`${s}.mv_sales_daily_item\` (sale_date, item_code) — item rankings. Join products AFTER aggregating
  (\`JOIN ${s}.products p ON p.item_code = m.item_code\` for p.item_name). It has no store.
- \`${s}.mv_sales_daily_supplier\` (sale_date, supplier_id) — supplier rankings. Join suppliers AFTER
  aggregating for supplier_name. Only ~38% of sales lines carry a supplier id, so supplier totals are
  a PART of sales, never the whole — say so when a supplier share of total sales is asked.
- \`${s}.mv_sales_hourly\` (sale_date, store_key, hour) — busy hours / time of day; also invoice_count.
  hour is text like '10:00'.
invoice_count (distinct receipts) is correct to sum across days and stores — a receipt belongs to one
day and one store — but it cannot be split by item or supplier.
Go to raw ${s}.sales only for what the views do not carry: seller, customer, promo, register_number,
or a single invoice.

### RULE 3 — Measures and their meaning
- Net sales: SUM(revenue_ex_vat) (without VAT) or SUM(revenue_inc_vat) (with VAT). Default to
  ex VAT and say which one is shown. Returns are NEGATIVE lines, so these sums are already net of returns.
- Units: SUM(total_qty) (net of returns).
- Gross profit: SUM(profit) — the client's own profit measure. Margin % =
  SUM(profit) / NULLIF(SUM(revenue_ex_vat), 0) * 100. Cost of goods: SUM(cogs).
- Returns: returned_qty and returned_value_ex_vat are POSITIVE numbers (returns as a size). Use
  them for "how much was returned" — never SUM only the negative lines of sales by hand.
- Receipts: SUM(invoice_count). Average basket = SUM(revenue_inc_vat) / NULLIF(SUM(invoice_count), 0)
  (state ex or incl. VAT). Items per receipt = SUM(total_qty) / NULLIF(SUM(invoice_count), 0).

### RULE 4 — Stores and brands
\`${s}.stores\`: store_key (JOIN key = sales.store_key), franchise_code, store_name, store_group
('עידן 2000' / 'כפר השעשועים'), register_codes.
- "By brand": GROUP BY st.store_group. "By store": GROUP BY st.store_name.
- Two store names appear under two keys (עידן 2000 מעלות — 10122 and 69429; עידן 2000 גלילות — 12751 and
  12909), and franchise code 12909 hosts four stores. GROUP BY store_name (not franchise_code) for
  "per store", so each name is one row.
- Stores opened and closed over six years: a store with no sales in a period simply has no rows.
  For "stores that did not sell" / "closed stores", compare the store's MAX(sale_date) with the latest day.
- A store's first sale date (MIN(sale_date)) is the best available proxy for its opening date.

### RULE 5 — Items (no categories)
products has ONLY item_code, item_name and item_label. There is no category, department, brand or
supplier column — never write one. For a product group (e.g. "LEGO", "dolls", "puzzles") match
item_name with ILIKE on the group's words, say that it is a name match, and list what matched when it
is ambiguous. Ranking items: aggregate mv_sales_daily_item first, then join products for the name.

### RULE 6 — Customers, sellers, promotions
- sales.customer is a free-text label: ~7.1M of 8.8M lines say "לקוח כללי" (anonymous), plus a few hundred
  business accounts (the chain's own stores, franchisees). There is no customer id and no loyalty club.
  Never present it as customer counts.
- sales.seller is an employee name and is blank on 81% of lines; do not rank sellers without saying so.
- sales.promo is the promotion name; it is blank on 99.8% of lines (31 distinct promotions in total).

### RULE 7 — Dates
sale_date is DATE. "This year" = since January 1st; a month named without a year is the current year.
Compare periods of equal length. The latest months may be partial — say so. Time of day comes from
mv_sales_hourly.hour only.

### Examples

**Top 10 items this year by revenue and quantity (with names):**
\`\`\`sql
WITH agg AS (
  SELECT item_code, SUM(total_qty) AS units, SUM(revenue_ex_vat) AS revenue_ex_vat, SUM(profit) AS profit
  FROM ${s}.mv_sales_daily_item
  WHERE sale_date >= DATE_TRUNC('year', CURRENT_DATE)
  GROUP BY item_code
  ORDER BY revenue_ex_vat DESC
  LIMIT 10
)
SELECT a.item_code, p.item_name, a.units, a.revenue_ex_vat, a.profit
FROM agg a LEFT JOIN ${s}.products p ON p.item_code = a.item_code
ORDER BY a.revenue_ex_vat DESC
\`\`\`

**Revenue and margin by brand, this year:**
\`\`\`sql
SELECT st.store_group,
       SUM(m.revenue_ex_vat) AS revenue_ex_vat,
       SUM(m.profit) / NULLIF(SUM(m.revenue_ex_vat), 0) * 100 AS margin_pct
FROM ${s}.mv_sales_daily_store m
JOIN ${s}.stores st ON st.store_key = m.store_key
WHERE m.sale_date >= DATE_TRUNC('year', CURRENT_DATE)
GROUP BY st.store_group
ORDER BY revenue_ex_vat DESC
\`\`\`

**Monthly revenue, last 12 months vs the same months a year earlier:**
\`\`\`sql
SELECT DATE_TRUNC('month', sale_date)::date AS month, SUM(revenue_ex_vat) AS revenue_ex_vat
FROM ${s}.mv_sales_daily
WHERE sale_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '24 months'
GROUP BY 1
ORDER BY 1
\`\`\`

**Top suppliers this year (only lines that carry a supplier):**
\`\`\`sql
WITH agg AS (
  SELECT supplier_id, SUM(revenue_ex_vat) AS revenue_ex_vat, SUM(profit) AS profit
  FROM ${s}.mv_sales_daily_supplier
  WHERE sale_date >= DATE_TRUNC('year', CURRENT_DATE)
  GROUP BY supplier_id
  ORDER BY revenue_ex_vat DESC
  LIMIT 10
)
SELECT a.supplier_id, sp.supplier_name, a.revenue_ex_vat, a.profit
FROM agg a LEFT JOIN ${s}.suppliers sp ON sp.supplier_id = a.supplier_id
ORDER BY a.revenue_ex_vat DESC
\`\`\`

**Busiest hours of the day, this year:**
\`\`\`sql
SELECT hour, SUM(revenue_ex_vat) AS revenue_ex_vat, SUM(invoice_count) AS receipts
FROM ${s}.mv_sales_hourly
WHERE sale_date >= DATE_TRUNC('year', CURRENT_DATE)
GROUP BY hour
ORDER BY hour
\`\`\`
`;
}

module.exports = { idan2000Rules };
