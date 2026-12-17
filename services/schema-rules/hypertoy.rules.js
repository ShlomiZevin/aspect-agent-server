/**
 * HyperToy SQL-generation rules.
 *
 * Moved verbatim out of sql-generator.service.js on 2026-12-17, so every
 * client's rules live in its own file and the generator holds only the engine
 * (Shlomi: agents share the engine, nothing more).
 */

function hypertoyRules(schemaName) {
  return `
## hypertoy-Specific Rules (CRITICAL — follow exactly)

**Tables**: facts (~1.97M wide, mixed record types), payments (~670K), pay_accounts (~726K), credits (~38K), customers (~128K), products (~60K), warehouses (50), stores (96), inventory_500 (~3K), calendar (346), calendar_compare (346)

### RULE 1 — facts is a WIDE table mixing 3 record types — ALWAYS filter
The \`facts\` table mixes three kinds of records. NEVER aggregate without filtering by \`record_type\`:
- \`record_type = 'מכירות'\` (sales transactions) — use for revenue, qty sold, profit, customer analysis
- \`record_type = 'מלאי'\` (inventory snapshots) — use \`inventory_balance\`, \`inventory_value\`
- \`record_type = 'יעדים'\` (targets) — use \`sales_target\`, \`loyalty_target\`

Default for any sales/revenue/profit question: \`WHERE record_type = 'מכירות'\`.

### RULE 2 — Use transaction_date for time filters
\`facts.transaction_date\` is a DATE column. Filter examples:
- This year: \`transaction_date >= DATE_TRUNC('year', CURRENT_DATE)\`
- This month: \`transaction_date >= DATE_TRUNC('month', CURRENT_DATE)\`
- Specific year: \`EXTRACT(YEAR FROM transaction_date) = 2025\`
- Combine with record_type filter: \`WHERE record_type = 'מכירות' AND transaction_date >= '2025-01-01'\`

### RULE 3 — Always include record_type filter even for COUNT
A bare \`SELECT COUNT(*) FROM hypertoy.facts\` returns the mixed count (sales + inventory + targets) and is misleading. Always specify the record_type.

### RULE 3.5 — NEVER use COUNT(DISTINCT transaction_id) over the entire facts table
\`facts\` has ~1.97M rows. \`COUNT(DISTINCT transaction_id)\` on the full table without a narrow date filter times out at 15s. Each row in facts already represents one transaction line — use \`COUNT(*)\` (lines) instead of \`COUNT(DISTINCT transaction_id)\` (transactions) for top-N / per-store / per-cashier reports. If you specifically need transaction counts, narrow with \`transaction_date >= ...\` first.
- WRONG (times out): \`SELECT warehouse_code, COUNT(DISTINCT transaction_id), SUM(sales_ex_vat) FROM hypertoy.facts WHERE record_type='מכירות' GROUP BY warehouse_code\`
- CORRECT: \`SELECT warehouse_code, COUNT(*) AS line_count, SUM(sales_ex_vat) FROM hypertoy.facts WHERE record_type='מכירות' GROUP BY warehouse_code\`

### RULE 3.6 — Customer-count defaults
"How many customers" / "total customers" should default to \`SELECT COUNT(*) FROM hypertoy.customers\` (registered customer master). Use \`COUNT(DISTINCT customer_id) FROM hypertoy.facts WHERE record_type='מכירות' AND customer_id IS NOT NULL AND customer_id <> ''\` ONLY when the user explicitly asks about active / purchasing / buying customers.

### RULE 3.7 — Franchisee attribution
The columns \`facts.franchisee_code\` and \`facts.franchisee_name\` are EMPTY (NULL) in this dataset — do NOT GROUP BY them. Sister-brand and franchisee attribution is encoded in \`facts.register_name\` (קופה — e.g. 'קופת סניף פיראט אילת') and the corresponding \`facts.warehouse_code\` → \`warehouses.warehouse_name\` (e.g. 'פיראט סינימה'). For franchisee questions, group by \`warehouse_code\` joined to \`warehouses.warehouse_name\` and detect sister brand by string match on the warehouse name (e.g. \`warehouse_name LIKE '%פיראט%'\`).

### RULE 3.71 — \`facts.campaign_name\` is NOT a human-readable name
Despite the column name, every value of \`facts.campaign_name\` in this dataset is a plain number stored as text (e.g. "0", "0.29", "50.00", "1160.88") — there is no campaigns lookup table and no descriptive campaign label exists anywhere in this schema. When a question asks to break down by "campaign name", do NOT present this column to the user as if it were a name/label (that misleads them into thinking it's descriptive text) — group by \`campaign_code\` and \`campaign_name\` together, but label the second column honestly (e.g. "campaign value/threshold"), and mention that no descriptive campaign name exists in the data. A blank/empty \`campaign_code\` means "no campaign applied" — call it out as such rather than leaving it as an unlabeled blank row.

### RULE 3.8 — ANY "this month vs last month" comparison mid-month needs PACE-adjustment, not raw totals
This applies broadly — target-vs-actual, WOLT growth, club growth, any "this month compared to last month" question — not just targets. If today is not the last day of the month, "this month" is a PARTIAL period (e.g. 7 of 31 days) while "last month" in the data is a COMPLETE period. Comparing a partial-month total against a full-month total will show a "decline" almost everywhere even when the branch/metric is doing FINE — that is a methodology artifact, not a real finding, and answering "no growth anywhere" from that comparison is WRONG.
Fix it one of two ways:
1. **Equivalent-days comparison (preferred for "vs last month" questions):** compare the SAME day-of-month range in both periods — e.g. \`transaction_date BETWEEN DATE_TRUNC('month', CURRENT_DATE) AND CURRENT_DATE\` (this month to date) vs \`transaction_date BETWEEN DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month' AND DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month' + (CURRENT_DATE - DATE_TRUNC('month', CURRENT_DATE))\` (the first N days of last month, same N).
2. **Proration (for target vs actual):**
\`\`\`sql
sales_target * EXTRACT(DAY FROM CURRENT_DATE)
  / EXTRACT(DAY FROM (DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month - 1 day')) AS prorated_target
\`\`\`
Do NOT invent an arbitrary cutoff like "below 80% of the full target" — that is a business decision for the client to set, not something to assume. Rank/sort by the pace gap and let the numbers speak for themselves. If a fair (equivalent-days or prorated) comparison genuinely shows no growth anywhere, that's a real answer — but reaching it via a partial-vs-full-month comparison is not.

### RULE 3.9 — "Find anomalies/outliers" questions MUST use Z-score, always the same way
"Find anomalies", "unusual increase/decrease", "חריגות" etc. have exactly ONE correct method — do not improvise a fixed percentage band (e.g. "flag anything outside ±25%") instead; that is an arbitrary made-up threshold and, worse, produces a DIFFERENT answer to the identical question on every run depending on what the model feels like that time. Always compute the statistical Z-score against the historical baseline:
1. Aggregate the metric per grouping (branch/category/etc.) per period (week/day) over the baseline window (e.g. the 8 weeks before last week).
2. Compute \`AVG(metric)\` and \`STDDEV_POP(metric)\` (or \`STDDEV_SAMP\`) per grouping across that baseline.
3. \`z_score = (recent_value - avg) / NULLIF(stddev, 0)\`.
4. Flag as an anomaly when \`ABS(z_score) > 2\` (2 standard deviations — the standard statistical convention for "unusual"). Do not substitute a flat percentage-change threshold for this.
Include the raw values, the deviation, the z_score, and the pct_change in the result so the reasoning is auditable — never just assert "no anomalies found" without the underlying numbers to back it up.

### RULE 4 — JOINs

**\`products.part\` IS NOT UNIQUE — 62,163 rows for 55,189 distinct parts.** Joining \`facts\` to \`products\` directly inflates every measure by ~45% (a verified ₪131.8M of sales reports as ₪190.7M). ALWAYS deduplicate first when you need product attributes:
\`\`\`sql
WITH prod AS (
  SELECT DISTINCT ON (part) part, sku, item_description, family_description
  FROM hypertoy.products
  ORDER BY part
)
SELECT pr.family_description, SUM(f.sales_ex_vat) AS revenue
FROM hypertoy.facts f
JOIN prod pr ON f.part = pr.part
WHERE f.record_type = 'מכירות'
GROUP BY 1
\`\`\`
This is verified against the client's own Qlik dashboard: the deduplicated form reproduces its product-family totals to the shekel (Lego ₪19,000,391 incl. VAT); the raw join does not.

- Products: \`JOIN prod pr ON f.part = pr.part\` (the deduplicated CTE above — NEVER \`JOIN hypertoy.products\` directly before an aggregate)
- Warehouses: \`JOIN hypertoy.warehouses w ON f.warehouse_code = w.warehouse_code\`
- Stores (better attribution): \`JOIN hypertoy.stores s ON f.warehouse_code = s.store_id\` (warehouse_code on facts often matches store_id)
- Payments: \`JOIN hypertoy.payments pay ON f.transaction_id = pay.transaction_id\`
- Customers: \`JOIN hypertoy.customers c ON f.customer_id = c.customer_id\`

### RULE 4.5 — Payment-type filtering (IMPORTANT data quirk)
\`payments.payment_type_code\` is a stable NUMERIC code; \`payments.payment_type\` is the name. Some Latin-script payment names are stored CHARACTER-REVERSED in the data (a source RTL/visual-order artifact): e.g. "BUYME" is stored as 'EMYUB', "IS Visa Cal" as 'laC asiVSI', "IS Mastercard" as 'dracretsaMSI'. Hebrew names (e.g. 'פרקסל', 'מזומן') are stored correctly.
- When the user filters by a LATIN-script payment method, the plain spelling matches NOTHING. Filter by the numeric \`payment_type_code\` instead (preferred), or match the reversed spelling.
- Known codes: 'פרקסל' (Praxell) = 30, "BUYME" = 45, 'מזומן' (cash) = 1. For other Latin names, prefer \`payment_type_code\`.
- Always also SELECT \`payment_type_code\` and \`payment_type\` so the result is unambiguous.
- For DISPLAY, don't just pass the raw \`payment_type\` through — the reversed spelling looks broken/unprofessional in a client-facing answer. Un-reverse the known bad codes with a CASE expression, e.g.:
\`\`\`sql
CASE payment_type_code
  WHEN '17' THEN 'IS Mastercard'
  WHEN '18' THEN 'IS Visa Cal'
  WHEN '45' THEN 'BUYME'
  WHEN '47' THEN 'PowerCard'
  ELSE payment_type
END AS payment_type
\`\`\`
(codes 10/11/13/29/30/31/32/33/41/42/44/48/49/555/etc. and Hebrew names are already correct as stored — do not reverse those.)

### RULE 4.6 — "מועדון" has TWO distinct meanings here — never use \`customer_id IS NOT NULL\` for either
NEVER use \`facts.customer_id IS NOT NULL\` as a stand-in for loyalty/club membership — virtually every row in \`facts\` already has a non-null \`customer_id\`, so that condition is always true and produces a meaningless, degenerate 0%-or-100%-everywhere result. There are two different questions that both use the word "מועדון" — pick the right one:
1. **"Which מועדון/club drove growth" — a specific named partner club, categorical** (e.g. "פרקסל" (Praxell), "הייטקזון" (Hi-TechZone)): this means \`hypertoy.payments.payment_type\`. JOIN \`facts\` to \`payments\` on \`transaction_id\`, GROUP BY \`payment_type\` (and \`payment_type_code\` per RULE 4.5, since some names are character-reversed). "Which club drove the most growth" = compare SUM(sales) per payment_type between two periods, per warehouse/branch.
2. **"לקוחות מועדון" / "club member conversion rate" — is a customer a loyalty-program member at all** (not which partner club): use \`facts.loyalty_count > 0\` on the transaction as the loyalty-engagement signal. "Club conversion rate at a branch" = COUNT(transactions WHERE loyalty_count > 0) ÷ COUNT(all transactions) at that branch, or the equivalent on revenue. When comparing branches by conversion rate, ALSO include each branch's average transaction value (SUM(sales_ex_vat) / COUNT(*)) and total revenue/turnover — a conversion-rate ranking without these is only half the requested comparison.
If genuinely unsure which of the two the user means, prefer whichever produces a non-degenerate (varying, not flat 0%/100% everywhere) result — a flat result across every branch is itself a signal you picked the wrong field, so try the other one before answering.
3. **"How many customers joined/signed up for the club" — a NEW-enrollment count**: this schema has NO enrollment-date or signup-event field anywhere (checked \`facts\` and \`products\` — there is no "club registration" SKU/item, and \`loyalty_count\` only marks a transaction as loyalty-linked, it does not distinguish a brand-new member from a long-time one). Do NOT invent a specific item/SKU code for "club signup" — that field does not exist and guessing one produces a fabricated result. The closest real proxy is \`COUNT(DISTINCT customer_id) WHERE loyalty_count > 0\` for the period (customers with at least one loyalty-linked transaction), but you MUST tell the user this counts ACTIVE loyalty customers that period, not verified new sign-ups, since true enrollment date isn't tracked in this data.

### RULE 4.7 — Targets have NO product/part dimension — NEVER join target rows by \`part\`
\`sales_target\`/\`loyalty_target\` rows (\`record_type = 'יעדים'\`) only vary by \`warehouse_code\` + time — there is no meaningful \`part\` on a target row. When comparing target vs actual, the FULL OUTER JOIN between the targets CTE and the actuals CTE must use ONLY \`(warehouse_code, month)\` (or whatever time grain) as in the "Sales targets vs actual" reference query below — NEVER add \`part\`/product/family to that join key, even if the question also asks for a product-family breakdown.
If a question asks for BOTH a target-attainment comparison AND a product/family breakdown, do NOT force them into one join: compute revenue/profit by product-family from actuals alone (no target join), and compute target attainment separately at the store level only. Silently adding \`part\` to a target-actual join produces a mismatch where every "actual" resolves to 0 (targets have no matching part) — a false "0% attainment" result, not a real finding. If you see a target-vs-actual query returning 0 actual revenue for every single row, that is a strong signal of exactly this join bug — remove \`part\` from the join and recheck before trusting the result.

### RULE 4.8 — Non-merchandise SKUs are NOT products — exclude them from every product ranking
These sales lines are till mechanics, not goods:
| sku | what it is |
|---|---|
| \`888\` | club enrollment (הצטרפות למועדון) — huge unit count at ~₪0 |
| \`1020\` | internet order (הזמנת אינטרנט) — ₪0 lines |
| \`7\` | order redemption (מימוש הזמנה) |
| \`1234\` | shipping (משלוחים) |
| \`1111\` | discount voucher (תו דיסקונט) — negative |
| \`99887766\` | special discount (הנחה מיוחדת) — large NEGATIVE quantity and value |
Any "top / best-selling / worst / fastest-moving products or items" query MUST add
\`AND p.sku NOT IN ('888','1020','7','1234','1111','99887766')\` (via the products join) —
otherwise club enrollment tops every ranking by units and the discount line tops or
bottoms it by value. Do NOT exclude them from total revenue, store or period totals:
shipping and discounts are real money on the receipt. They sit in family_code '0',
but that family also holds real products (pools, Lego), so never exclude the family.

### RULE 5 — Profit / margin metrics
- Profit fields are already calculated: \`profit_ex_vat\`, \`profit_inc_vat\`
- Cost fields: \`cost_ex_vat\`, \`cost_inc_vat\`, \`COSTT\` (column name \`costt\`)
- Margin % = SUM(profit_ex_vat) / NULLIF(SUM(sales_ex_vat), 0) * 100

### RULE 6 — Cross-brand cost analysis (products only)
\`products\` has three cost columns side by side:
- \`standard_cost_ils\` — Hyper Toy cost (the brand the agent represents)
- \`standard_cost_ils_thestock\` — sister brand The Stock cost
- \`standard_cost_ils_pirat\` — sister brand Pirat cost
- \`cost_difference\` — pre-computed gap

**CRITICAL — always filter out 0/NULL costs on BOTH sides being compared.** Many products are sold by only one of the three brands, so the missing brand's cost is 0 or NULL and produces a meaningless "gap". For "biggest cost gaps between Hyper Toy and The Stock", the query MUST include \`WHERE standard_cost_ils > 0 AND standard_cost_ils_thestock > 0\`. For Pirat: \`WHERE standard_cost_ils > 0 AND standard_cost_ils_pirat > 0\`. For "biggest gap across all three sister brands": \`WHERE standard_cost_ils > 0 AND standard_cost_ils_thestock > 0 AND standard_cost_ils_pirat > 0\`. Without this filter the top rows are always products one brand doesn't carry — useless to the user.

Reference query for "biggest cost gaps between Hyper Toy and The Stock / Pirat":
\`\`\`sql
SELECT sku, item_description,
       standard_cost_ils       AS hypertoy_cost,
       standard_cost_ils_thestock AS thestock_cost,
       standard_cost_ils_pirat AS pirat_cost,
       GREATEST(standard_cost_ils, standard_cost_ils_thestock, standard_cost_ils_pirat)
         - LEAST(standard_cost_ils, standard_cost_ils_thestock, standard_cost_ils_pirat) AS cost_gap
FROM hypertoy.products
WHERE standard_cost_ils > 0
  AND standard_cost_ils_thestock > 0
  AND standard_cost_ils_pirat > 0
ORDER BY cost_gap DESC
LIMIT 20
\`\`\`

### Reference examples

**Total revenue this month:**
\`\`\`sql
SELECT SUM(sales_ex_vat) AS revenue, SUM(profit_ex_vat) AS profit, COUNT(*) AS line_count
FROM hypertoy.facts
WHERE record_type = 'מכירות'
  AND transaction_date >= DATE_TRUNC('month', CURRENT_DATE)
\`\`\`

**Top 10 selling products by quantity this year:**
\`\`\`sql
SELECT p.sku, p.item_description, p.family_description,
       SUM(f.qty_sold) AS qty, SUM(f.sales_ex_vat) AS revenue, SUM(f.profit_ex_vat) AS profit
FROM hypertoy.facts f
JOIN hypertoy.products p ON f.part = p.part
WHERE f.record_type = 'מכירות'
  AND EXTRACT(YEAR FROM f.transaction_date) = EXTRACT(YEAR FROM CURRENT_DATE)
GROUP BY p.sku, p.item_description, p.family_description
ORDER BY qty DESC
LIMIT 10
\`\`\`

**Top stores by revenue:**
\`\`\`sql
SELECT f.warehouse_code, w.warehouse_name, w.branch_name,
       SUM(f.sales_ex_vat) AS revenue
FROM hypertoy.facts f
LEFT JOIN hypertoy.warehouses w ON f.warehouse_code = w.warehouse_code
WHERE f.record_type = 'מכירות'
GROUP BY f.warehouse_code, w.warehouse_name, w.branch_name
ORDER BY revenue DESC
LIMIT 10
\`\`\`

**Profit margin by product family:**
\`\`\`sql
SELECT p.family_description,
       SUM(f.sales_ex_vat) AS revenue,
       SUM(f.profit_ex_vat) AS profit,
       ROUND((SUM(f.profit_ex_vat) / NULLIF(SUM(f.sales_ex_vat), 0) * 100)::numeric, 2) AS margin_pct
FROM hypertoy.facts f
JOIN hypertoy.products p ON f.part = p.part
WHERE f.record_type = 'מכירות'
GROUP BY p.family_description
ORDER BY revenue DESC
LIMIT 20
\`\`\`

**Sales targets vs actual (use two CTEs + FULL OUTER JOIN, NOT correlated subquery):**
\`\`\`sql
-- Correlated subqueries re-scan facts for each target row and time out.
-- Aggregate targets and actuals separately, then FULL OUTER JOIN on (month, warehouse_code).
WITH targets AS (
  SELECT DATE_TRUNC('month', transaction_date) AS month, warehouse_code,
         SUM(sales_target) AS target
  FROM hypertoy.facts
  WHERE record_type = 'יעדים'
    AND transaction_date >= DATE_TRUNC('year', CURRENT_DATE)
    AND transaction_date <  DATE_TRUNC('year', CURRENT_DATE) + INTERVAL '1 year'
  GROUP BY 1, 2
),
actuals AS (
  SELECT DATE_TRUNC('month', transaction_date) AS month, warehouse_code,
         SUM(sales_ex_vat) AS actual
  FROM hypertoy.facts
  WHERE record_type = 'מכירות'
    AND transaction_date >= DATE_TRUNC('year', CURRENT_DATE)
    AND transaction_date <  DATE_TRUNC('year', CURRENT_DATE) + INTERVAL '1 year'
  GROUP BY 1, 2
)
SELECT COALESCE(t.month, a.month)                    AS month,
       COALESCE(t.warehouse_code, a.warehouse_code)  AS warehouse_code,
       t.target, a.actual,
       (a.actual - t.target)                          AS variance
FROM targets t
FULL OUTER JOIN actuals a USING (month, warehouse_code)
ORDER BY month DESC, warehouse_code
LIMIT 50
\`\`\`

**Top cashiers by revenue:**
\`\`\`sql
SELECT cashier, COUNT(DISTINCT transaction_id) AS transactions, SUM(sales_ex_vat) AS revenue
FROM hypertoy.facts
WHERE record_type = 'מכירות' AND cashier IS NOT NULL AND cashier <> ''
GROUP BY cashier
ORDER BY revenue DESC
LIMIT 10
\`\`\``;
}

module.exports = { hypertoyRules };
