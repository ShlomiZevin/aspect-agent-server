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
mv_sales_daily_item, mv_inventory_current (RULE 6), mv_club_customer_monthly (RULE 9),
mv_facts_nonsales (RULE 10), mv_sales_daily_promo (RULE 11), mv_sales_daily_seller (RULE 12),
mv_sales_daily_store_hour (RULE 12b).

### RULE 1 — facts mixes EIGHT kinds of row. Always say which one you want.
| kind | how to select it | dated? | measures |
|---|---|---|---|
| sales lines (96% of rows) | \`record_type = 'מכירות'\` | yes | qty_sold, sales_ex_vat, sales_inc_vat, cogs, profit, qty_returned |
| inventory snapshot (current) | \`record_type = 'מלאי'\` — query mv_inventory_current instead (RULE 6) | NO | inventory_balance, inventory_value, inventory_balance_all_channels, warehouse_location |
| store targets (monthly) | \`row_kind = 'target'\` in mv_facts_nonsales (RULE 10) | yes, 1st of month | sales_target, qty_target, target_standard_hours, club_signup_target |
| purchase orders | \`row_kind = 'purchase_order'\` in mv_facts_nonsales (RULE 10) | yes (order date) | po_qty, po_balance, po_unit_price, po_total_price, po_balance_value, order_status |
| item orders (retail channel) | \`row_kind = 'item_order'\` in mv_facts_nonsales (RULE 10) | NO | qty_ordered, qty_arrived, qty_outstanding |
| main-warehouse stock rows | \`main_warehouse_stock IS NOT NULL\` | NO | DO NOT USE — see RULE 6 |
| min / max stock levels | \`row_kind = 'min_max'\` in mv_facts_nonsales (RULE 10) | NO | inv_min, inv_max |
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
Promotions: RULE 11. Sellers: RULE 12. Hour of day: RULE 12b. Go to raw facts only for what the views
do not carry (hour by item or category, model, single receipts, customer_code detail, member-only item
breakdowns) — and then RULE 13 limits the period.

**Category (קטגוריה) = department (מחלקה)**: the \`category\` column of facts and mv_sales_daily_category.
products has NO category column — the same value there is \`products.department\`. Any sales question by
department or category (incl. "vs last year", by store, one department such as בייבי) reads
mv_sales_daily_category filtered on \`category\`. NEVER join facts to products to group sales by
department: it scans millions of lines and times out.

The category values, exactly as stored (the same in every view): 'ילדים', 'בית ספר', 'הלבשה תחתונה',
'אקססוריז', 'נשים', 'נעליים', 'בייבי', 'טייצים', 'גברים', 'טקסטיל בית', 'אונליין', 'משפחת מוצר כללית',
'מוצר קופה', 'צירופי וחידושי מועדון'. Map the user's word onto one of them — underwear / lingerie /
תחתונים / הלבשה תחתונה → 'הלבשה תחתונה'; kids → 'ילדים'; school → 'בית ספר'; women → 'נשים';
men → 'גברים'; shoes → 'נעליים'; leggings → 'טייצים'; baby → 'בייבי'; accessories → 'אקססוריז';
home textile → 'טקסטיל בית'. Never filter on a value that is not in this list: a made-up value
('תחתונים') returns zero rows and the answer says there is nothing.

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
- **Store names** of the stores selling now, exactly as stored (2026-12): אופקים, אור עקיבא, אריאל, אשדוד,
  באקה, באר שבע, ביג אור עקיבא, ביג כפר החורש, ביג כרמיאל, ביג כרמי גת, בית שאן, בית שמש, ברנע, גדרה,
  גן יבנה, דימונה, זכרון, חיפה, חריש, טייבה, טירה, יבנה, יהוד, יוקנעם, כפר סבא, כרכור, כרמיאל עודפים,
  מבקיעים, מגדל העמק, מול החוף, נס ציונה, נצרת, נתניה עודפים, סגולה פתח תקווה, עזריאלי הנגב עודפים,
  עכו עודפים, עפולה, פולג, פרדס חנה, פתח תקווה, קניון חדרה, קריית אתא, קריית שמונה, ראשון לציון, רגבה,
  רמות ירושלים, רמלה, רעננה, שדרות, שילת, תלפיות ירושלים. A store the user names in English or
  transliterated (Big Karmiel, Mol HaHof, Netanya Outlets) maps onto one of these — filter
  \`store_name = '<exact name>'\`; never guess a spelling with ILIKE ('%קרמיאל%' matches nothing). Several
  towns have two stores (ביג כרמיאל and כרמיאל עודפים): pick the one the user named, and an "outlet"
  / "עודפים" one only when asked.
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
- **Clearance / outlet (עודפים)**: \`products.surplus\` is EMPTY on every item — never filter on it.
  Item promotions do not mark clearance items either: a promotion named עודפים is active on ~85% of
  items (it is the outlet stores' price list), so never exclude items by promotion name. "Excluding
  outlet / clearance" = leave out the outlet STORES (store_name ending in עודפים) and say in the
  explanation that clearance items themselves are not marked in the data.

### RULE 5 — Time
- \`facts.transaction_date\` is a DATE. This year: \`transaction_date >= DATE_TRUNC('year', CURRENT_DATE)\`.
- The data holds 24 months. A "vs last year" comparison works only for the most recent 12 months
  (each against the same month a year earlier); the oldest 12 months have no prior year in the
  data — say so if asked, never compare them with an empty period.
- Any "this month vs last month" mid-month needs an equivalent-days comparison or proration:
  this month is PARTIAL. Same for target vs actual: prorate the monthly target by elapsed days.
- Inventory, item orders, main-warehouse stock and min/max rows are CURRENT snapshots with no date —
  never filter them by date and never present them as history.

### RULE 6 — Inventory: ALWAYS \`${s}.mv_inventory_current\`, NEVER facts \`record_type = 'מלאי'\`
The inventory lines are scattered across the whole facts table: any query on them, even for one store
and one category, runs past the timeout. The view holds the same current snapshot.
One row per (warehouse_code, item_code) — store or warehouse:
- \`store_name\`, \`category\` (= department), \`location_kind\` ('חנות' store / 'מחסן' warehouse;
  NULL = no stock line at all, i.e. out of stock).
- \`stock_qty\`, \`stock_value\`, \`stock_qty_all_channels\` — current stock (0 = out of stock).
- That item's NET units sold AT THAT store: \`qty_sold_7d\`, \`qty_sold_30d\`, \`qty_sold_90d\`, and
  \`revenue_ex_vat_30d\`, \`revenue_ex_vat_90d\`; \`last_sale_date\` (NULL = no sale there in the loaded
  24 months).
- \`data_as_of\` — the last sales date loaded; the 7/30/90-day windows end there. Say "as of <data_as_of>".
- Rows exist for every pair in stock and for every pair sold in the last 90 days (those with
  stock_qty 0 are the out-of-stock items that sell).
Typical measures: weeks of cover = stock_qty / NULLIF(qty_sold_30d / 30.0 * 7, 0); sell-through 30d =
qty_sold_30d / NULLIF(qty_sold_30d + stock_qty, 0); dead stock = stock_qty > 0 AND qty_sold_90d <= 0.
Chain-level (all stores) = SUM over warehouse_code. A store = \`location_kind = 'חנות'\`.
**Item sales per store come ONLY from this view's 7/30/90-day columns.** Never group facts by store and
item (any window, YTD included): it scans millions of lines and times out. If the user asks for a longer
window per store and item, use qty_sold_90d and say the window is the last 90 days.
For other windows chain-wide (no store), join mv_sales_daily_item by item_code.
Slow-mover rankings: qty_sold_90d below 0 means more returns than sales — exclude those rows from
"slowest" lists (or list them separately as net returns).
"Inventory issues" questions that want counts AND examples: return ONE result set — one row per issue
type (count, units, value) OR the item rows with an issue_type column. Never UNION summary rows with
detail rows of different columns.
Item names, model, price: join products AFTER filtering/aggregating, through the DISTINCT ON CTE (RULE 4),
and exclude the non-merchandise codes there for any ranking.
- **Main-warehouse stock = \`products.main_warehouse_balance\`** (per item, through the DISTINCT ON
  CTE; \`in_main_warehouse_stock\` = 'כן' when there is any). NEVER use facts.main_warehouse_stock: the
  same rows of each item are repeated on every one of 64 store codes, so any SUM over it is 64x too big.

### RULE 7 — Targets
- One row per store per month: \`row_kind = 'target'\` in \`${s}.mv_facts_nonsales\` (RULE 10), dated the
  1st of the month.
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

### RULE 9 — Club customers: \`${s}.mv_club_customer_monthly\`
Any per-customer question (top customers, segments, frequency, spend bands, lapsed / active members,
RFM) reads this view, never facts grouped by customer_code. One row per (month, customer_code), club
members only; \`month\` is the 1st of the month (a DATE).
Columns: revenue_ex_vat, revenue_inc_vat, profit, total_qty, invoice_count, visit_days, store_count,
main_warehouse_code (store where most lines were bought that month), first_purchase_date,
last_purchase_date.
- Period totals: SUM over the months of the period, per customer_code. invoice_count and visit_days are
  additive over months; store_count is not (use MAX, or say "stores in the busiest month").
- The current month is partial — "this month to date" is \`month = DATE_TRUNC('month', CURRENT_DATE)\`.
- A season (e.g. winter Dec-Feb) = the list of its months.
- Segments: aggregate per customer in a CTE, then bucket with CASE or NTILE / PERCENTILE_CONT over
  that CTE.
- No names (RULE 3): show customer_code. Facts by customer_code only for ONE customer's detail in a
  narrow date range.
- **Per-customer category mix (favourite category, category affinity) is NOT available for segments.**
  Never compute it from facts grouped by customer_code (it times out). Segment on spend, frequency and
  recency only, and say in the explanation that category mix per customer is not available.

### RULE 10 — Purchase orders, item orders, targets, min/max: \`${s}.mv_facts_nonsales\`, NEVER facts
These rows are scattered across the whole facts table exactly like inventory, so any query on them in
facts runs past the timeout. The view holds them with the same column names as facts, plus
\`row_kind\`: 'purchase_order' | 'item_order' | 'target' | 'min_max'. Always filter on row_kind.
- **Purchase orders** (\`row_kind = 'purchase_order'\`): one row per PO line. Ordered = po_qty / po_total_price;
  **still open = po_balance (units) and po_balance_value (value)** — open lines are \`po_balance > 0\`.
  order_status, order_season, order_year, requested_arrival_date describe the PO.
  qty_ordered / qty_arrived / qty_outstanding are NOT PO columns (always empty on PO rows) — never use
  or show them with purchase orders. Arrived so far on a PO = po_qty - po_balance.
  PO dates (requested_arrival_date, requested_supply_date, stock_entry_date) are TEXT 'DD/MM/YYYY':
  parse with TO_DATE(col, 'DD/MM/YYYY'). Year 1988 is the source's "no date" placeholder (~1% of lines) —
  show NULL for it (\`NULLIF(TO_DATE(...), DATE '1988-01-01')\` or a CASE on the year), never 1988.
  A list of PO lines uses these output names: purchase_order, supplier_name, item_code, item_name,
  order_status, po_qty, qty_arrived (po_qty - po_balance), open_qty (po_balance), open_value
  (po_balance_value), requested_arrival_date. Counts and totals use open_po_count
  (COUNT(DISTINCT purchase_order)), open_line_count, item_count (COUNT(DISTINCT item_code)),
  total_open_qty, total_open_value. A list per item always shows item_name. PO rows carry no
  supplier: for POs by supplier (or any products column) join products (DISTINCT ON item_code) to the
  PO LINES, then COUNT(DISTINCT purchase_order) — never SUM per-item PO counts (one PO spans many
  items, so the sum counts it many times). Only ~8.6K open lines, so this join is cheap.
  "Which items / לאילו פריטים" wants one row per item (item_code, item_name, open_po_count, open_qty,
  open_value), not only the grand total. po_currency is a numeric rate (e.g. 3.26), not a currency name: leave it out
  unless the user asks about currency. Do NOT repeat PO counts or totals on every line with
  window functions (COUNT(*) OVER () etc.): the totals over all returned lines are computed for you.
- **Item orders, retail channel** (\`row_kind = 'item_order'\`): qty_ordered, qty_arrived, qty_outstanding
  (outstanding = not arrived yet). No purchase_order, no date.
- **Targets** (\`row_kind = 'target'\`): RULE 7.
- **Min / max levels** (\`row_kind = 'min_max'\`): inv_min, inv_max per item and warehouse_code.
Item names / supplier: join products after aggregating (RULE 4).

### RULE 11 — Promotions: \`${s}.mv_sales_daily_promo\`, NEVER facts grouped by promotion
One row per (transaction_date, warehouse_code, promo_code, category), promotion lines only (~35% of
sales). Columns: promo_name, promo_type, the RULE 2 measures, invoice_count. No store_name: LEFT JOIN
\`${s}.stores\` for it (RULE 2).
- Find a promotion by name with \`promo_name ILIKE '%פיג%'\` (the user's word, short stem) and show
  promo_code and promo_name together; several codes can match — group by both.
- invoice_count adds up over days and stores, NOT over categories or promotions (one receipt can hold
  several): receipts for one promotion = SUM(invoice_count) only when the query is not split by
  category; never add receipts across promotions.
- Promotion share of sales = SUM(revenue) here / SUM(revenue_ex_vat) from mv_sales_daily (or
  mv_sales_daily_store for a store) over the same days.
- promo_name digits come reversed from the source ("2 ב05" = 2 for 50): show the name as stored.
- Promotion by item or model is not in the view: facts for a narrow period (RULE 13), filtered on
  promo_code.

### RULE 12 — Sellers: \`${s}.mv_sales_daily_seller\`, NEVER facts grouped by seller
One row per (transaction_date, warehouse_code, seller). Columns: store_name, the RULE 2 measures,
invoice_count, member_invoice_count. seller is the salesperson's name as stored.
- invoice_count adds up over days, and over sellers within a store (a receipt has one seller).
  Average receipt per seller = SUM(revenue_inc_vat) / SUM(invoice_count) (RULE 3: incl. VAT).
- A seller can work in several stores: "by seller" across the chain groups by seller only;
  "by seller in each store" groups by warehouse_code, store_name, seller.
- Seller by item or category is not in the view: facts for a narrow period (RULE 13).

### RULE 12b — Hour of day: \`${s}.mv_sales_daily_store_hour\`, NEVER facts grouped by hour
One row per (transaction_date, warehouse_code, hour). Columns: store_name, hour (text, e.g. '08:00'),
the RULE 2 measures, invoice_count. Any "by hour" question for the chain or by store reads this view,
for any period — RULE 13 does not apply to it.
- invoice_count adds up over hours, days and stores (a receipt has one hour).
- Chain by hour: GROUP BY hour. By store and hour: GROUP BY warehouse_code, store_name, hour.
- Hour by item, category or seller is not in the view: facts for a narrow period (RULE 13).

### RULE 13 — Raw facts: always a bounded period
When a question can only be answered from facts (hour by item or category, model, single receipts, one
customer's purchases, promotion or seller by item), the query MUST filter transaction_date:
- the period the user named; if none was named, the last 30 days of data;
- at most 3 months. For a longer period, query the last 3 months and say in the explanation that
  this detail is available for up to 3 months at a time.
Always state the period used in the explanation.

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

**Department revenue, this year to date vs the same days last year, one store:**
\`\`\`sql
WITH st AS (SELECT warehouse_code FROM ${s}.stores WHERE store_name ILIKE '%מול החוף%' LIMIT 1)
SELECT m.category AS department,
       SUM(m.revenue_ex_vat) FILTER (WHERE m.transaction_date >= DATE_TRUNC('year', CURRENT_DATE)) AS revenue_this_year,
       SUM(m.revenue_ex_vat) FILTER (WHERE m.transaction_date <  DATE_TRUNC('year', CURRENT_DATE)) AS revenue_last_year
FROM ${s}.mv_sales_daily_category m
WHERE m.warehouse_code IN (SELECT warehouse_code FROM st)
  AND ((m.transaction_date >= DATE_TRUNC('year', CURRENT_DATE) AND m.transaction_date < CURRENT_DATE)
    OR (m.transaction_date >= DATE_TRUNC('year', CURRENT_DATE) - INTERVAL '1 year'
        AND m.transaction_date < CURRENT_DATE - INTERVAL '1 year'))
GROUP BY m.category
ORDER BY revenue_this_year DESC NULLS LAST
\`\`\`

**One department by store, last full month vs the month before** (mv_sales_daily_category has NO
store_name — names come from stores):
\`\`\`sql
SELECT m.warehouse_code, st.store_name,
       SUM(m.revenue_ex_vat) FILTER (WHERE m.transaction_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month') AS revenue_last_month,
       SUM(m.revenue_ex_vat) FILTER (WHERE m.transaction_date <  DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month') AS revenue_month_before
FROM ${s}.mv_sales_daily_category m
LEFT JOIN ${s}.stores st ON st.warehouse_code = m.warehouse_code
WHERE m.category = 'בייבי'
  AND m.transaction_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '2 months'
  AND m.transaction_date <  DATE_TRUNC('month', CURRENT_DATE)
GROUP BY m.warehouse_code, st.store_name
ORDER BY revenue_last_month DESC NULLS LAST
\`\`\`

**Inventory problems at one store — out of stock or under two weeks of cover on items that sell:**
\`\`\`sql
WITH prod AS (
  SELECT DISTINCT ON (item_code) item_code, item_name, model, family_code FROM ${s}.products ORDER BY item_code
)
SELECT i.item_code, p.item_name, i.category, i.stock_qty, i.qty_sold_30d,
       ROUND((i.stock_qty / NULLIF(i.qty_sold_30d / 30.0 * 7, 0))::numeric, 1) AS weeks_of_cover,
       i.data_as_of
FROM ${s}.mv_inventory_current i
LEFT JOIN prod p USING (item_code)
WHERE i.warehouse_code = (SELECT warehouse_code FROM ${s}.stores WHERE store_name ILIKE '%יהוד%' LIMIT 1)
  AND i.qty_sold_30d > 0
  AND i.stock_qty < i.qty_sold_30d / 30.0 * 14
  AND p.family_code IS DISTINCT FROM '989'
  AND i.item_code NOT IN ('1001111', '1001212', '1001619', '000')
ORDER BY i.qty_sold_30d DESC
LIMIT 30
\`\`\`

**Dead stock chain-wide — highest stock value with no sale in 90 days:**
\`\`\`sql
WITH prod AS (
  SELECT DISTINCT ON (item_code) item_code, item_name, model, family_code FROM ${s}.products ORDER BY item_code
), agg AS (
  SELECT item_code, MAX(category) AS category, SUM(stock_qty) AS stock_qty, SUM(stock_value) AS stock_value,
         SUM(qty_sold_90d) AS qty_sold_90d, MAX(last_sale_date) AS last_sale_date, MAX(data_as_of) AS data_as_of
  FROM ${s}.mv_inventory_current
  GROUP BY item_code
  HAVING SUM(stock_qty) > 0 AND SUM(qty_sold_90d) <= 0
)
SELECT a.item_code, p.item_name, a.category, a.stock_qty, a.stock_value, a.last_sale_date, a.data_as_of
FROM agg a LEFT JOIN prod p USING (item_code)
WHERE p.family_code IS DISTINCT FROM '989'
  AND a.item_code NOT IN ('1001111', '1001212', '1001619', '000')
ORDER BY a.stock_value DESC
LIMIT 20
\`\`\`

**Club members, last winter (Dec-Feb), four segments by spend and visits:**
\`\`\`sql
WITH c AS (
  SELECT customer_code, SUM(revenue_ex_vat) AS revenue, SUM(invoice_count) AS receipts
  FROM ${s}.mv_club_customer_monthly
  WHERE month IN (DATE '2025-12-01', DATE '2026-01-01', DATE '2026-02-01')
  GROUP BY customer_code
), med AS (
  SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY revenue) AS mr,
         PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY receipts) AS mf
  FROM c
)
SELECT CASE WHEN c.revenue >= med.mr AND c.receipts >= med.mf THEN 'high spend, frequent'
            WHEN c.revenue >= med.mr THEN 'high spend, rare'
            WHEN c.receipts >= med.mf THEN 'low spend, frequent'
            ELSE 'low spend, rare' END AS segment,
       COUNT(*) AS customers, SUM(c.revenue) AS revenue,
       SUM(c.revenue) / NULLIF(SUM(c.receipts), 0) AS avg_receipt_ex_vat
FROM c CROSS JOIN med
GROUP BY 1
ORDER BY revenue DESC
\`\`\`

**Store targets vs actual this month (prorated):**
\`\`\`sql
WITH targets AS (
  SELECT warehouse_code, SUM(sales_target) AS target
  FROM ${s}.mv_facts_nonsales
  WHERE row_kind = 'target' AND transaction_date = DATE_TRUNC('month', CURRENT_DATE)::date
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
  FROM ${s}.mv_facts_nonsales
  WHERE row_kind = 'target'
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

**Open purchase orders by supplier (count POs on the lines, never sum per-item counts):**
\`\`\`sql
WITH prod AS (
  SELECT DISTINCT ON (item_code) item_code, item_name, supplier_name, family_code
  FROM ${s}.products ORDER BY item_code
)
SELECT p.supplier_name,
       COUNT(DISTINCT n.purchase_order) AS open_po_count,
       COUNT(*)                         AS open_line_count,
       COUNT(DISTINCT n.item_code)      AS item_count,
       SUM(n.po_balance)                AS total_open_qty,
       SUM(n.po_balance_value)          AS total_open_value
FROM ${s}.mv_facts_nonsales n
LEFT JOIN prod p USING (item_code)
WHERE n.row_kind = 'purchase_order' AND n.po_balance > 0
GROUP BY p.supplier_name
ORDER BY total_open_value DESC NULLS LAST
\`\`\`
`;
}

module.exports = { bigudRules };
