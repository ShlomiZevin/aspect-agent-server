/**
 * Bigud chat regression on REAL questions.
 *
 * Every question in the first part is the exact text the Bigud chat sent to the data tool
 * (fetch_bigud_data) for a real user — a store-side user on 2026-12-14/15 and
 * Itzik on 2026-12-23 — taken from slow_queries. Near-duplicates (the same
 * per-store question for ten stores) are kept once. Answering these is the
 * bar for Bigud; run the set after every change to the rules, the summary
 * tables or the query engine, and compare with the previous run.
 *
 * Calls queryByQuestion exactly as the crew does (agents/bigud/crew/bigud.crew.js),
 * so the cost pre-flight and the 75s long run apply. Questions run one at a
 * time; the run takes 15-30 minutes. Do not run it during a Bigud reload.
 * Its slow_queries rows (agent 'bigud-qa') are deleted at the end.
 *
 * Usage: node scripts/test-bigud-real-questions.js [--out file.json] [--compare prev.json] [--only text]
 */
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DataQueryService } = require('../services/data-query.service');
const { getPool } = require('../services/db.zer4u');
const slowQueryService = require('../services/slow-query.service');

const QUESTIONS = [
  ["user-1214", "10 הפריטים הנמכרים ביותר השנה לפי כמות שנמכרה, כולל הכנסות"],
  ["user-1214", "Top 10 stores by total net sales revenue including VAT year-to-date in 2026, ranked highest to lowest. Include revenue, gross profit, and gross margin percentage."],
  ["user-1214", "all stores ranked by total sales revenue this year, including store code, store name, region, sales including VAT, sales excluding VAT, gross profit and gross margin percentage"],
  ["user-1214", "Build a 2027 planning baseline for a 10% sales-growth plan: for each merchandise category, show 2026 year-to-date sales revenue including VAT, units sold, gross profit and gross margin, plus current on-hand inventory units and inventory cost/value. Also calculate the 2027 target at 10% above 2026 year-to-date sales and units, and show the 2026 sales by month for seasonality. Clearly note that December 2026 is month-to-date through December 13 and estimate full-year 2026 using the December daily run rate where possible."],
  ["user-1214", "For 2026 through December 13, show sales revenue including VAT, units sold, gross profit and gross margin by merchandise category, ranked by sales. Add the corresponding 2027 targets assuming 10% growth in revenue and units."],
  ["user-1214", "Show current inventory on hand by merchandise category: units, inventory cost value and retail/list-price value, ranked by retail value."],
  ["user-1214", "Show current inventory on hand by product department: inventory units, inventory cost value and retail value, ranked by retail value."],
  ["user-1214", "Build a 2027 planning baseline for a 10% sales growth target: show 2026 net sales including VAT, units sold, gross profit and gross margin by month and merchandise category, including the most recent available sales date. Also show current inventory quantity and value by merchandise category, and open purchase order quantity and value by merchandise category, to support a 2027 purchase plan."],
  ["user-1214", "For calendar year 2026, show total sales including VAT, units sold, gross profit and gross margin by month. Include the latest sales date available."],
  ["user-1214", "Show current inventory quantity and inventory value by merchandise category."],
  ["user-1214", "Show open purchase order quantity and value by merchandise category."],
  ["user-1214", "For each product category, what is the total revenue (ex VAT) in the most recent 6 months (2026-06-14 to 2026-12-13) compared to the prior 6 months (2025-12-14 to 2026-06-13), and which category shows the largest absolute and percentage decline?"],
  ["user-1214", "For each product category (item type), what is the total revenue (ex VAT) and units sold during summer 2026 season (approximately 2026-04-01 to 2026-09-30), broken down by category?"],
  ["user-1214", "Identify excess inventory in selling stores, excluding summer-season items. For each store and item, show items with unusually high current stock relative to their recent sales rate, using the last 90 days of sales as the demand benchmark. Include store, item code, item name, model, category, current quantity on hand, units sold in last 90 days, estimated months of cover, and inventory cost/value. Rank by highest excess inventory value. Return all matching rows."],
  ["user-1214", "For each selling store and non-summer product category, calculate current inventory units and value, units sold in the last 30 days, and inventory cover based on that sales rate. Return only the 20 store-category combinations with the highest inventory value where inventory exceeds recent demand. Exclude products whose season is summer. Rank by inventory value descending."],
  ["user-1214", "Show the 20 selling stores with the highest current inventory value excluding summer-season products. Include store name, current inventory units, inventory value at cost, and current inventory value at retail/list price. Rank descending by inventory cost value."],
  ["user-1214", "Find the 20 non-summer items with the largest current inventory cost value in selling stores that had no sales in the last 30 days. Show store name, item code, item name, model, current inventory units, inventory cost value, and last sale date. Rank by inventory cost value descending."],
  ["user-1214", "Identify current in-store inventory models with no sales in the last 30 days, excluding summer-season models. Show store, model, item details, current inventory quantity and inventory value, ranked by highest inventory value. Include all matching rows."],
  ["user-1214", "List all current store inventory items whose model had no sales during the last 30 days. Exclude products marked as summer season. For each row show store name, model, item code, item name, current quantity on hand, and inventory cost value. Sort descending by inventory cost value."],
  ["user-1214", "Show the top 100 non-summer product models that have current inventory in stores but had zero sales in the last 30 days. Aggregate across all stores and show model, total inventory units, and inventory cost value, ordered by inventory cost value descending."],
  ["user-1214", "For December 2026, which stores have revenue (incl. VAT) to date that, when projected to the full month, falls below the monthly sales target (incl. VAT), and by how much — broken down by store?"],
  ["user-1214", "daily replenishment order recommendations for all stores as of the latest inventory snapshot: exclude summer-season items; identify items with low stock relative to recent sales velocity, show store, item, model, available inventory, sales in the last 30 days, recommended order quantity, and estimated cost; prioritize by urgency"],
  ["user-1214", "Prepare a current daily replenishment recommendation report for all stores, excluding summer-season items. For each store and item, identify items with recent sales demand and insufficient stock based on recent sales pace, account for available central warehouse stock and open purchase orders where available, and recommend a replenishment quantity and action priority. Return the highest-priority recommendations, including store, item code, item name, model, category, current stock, sales in the last 30 days, recommended quantity, source/action (transfer or purchase), and priority."],
  ["user-1214", "For all stores, excluding summer-season products, show the top 50 urgent replenishment needs based on items sold in the last 7 days that currently have very low or zero store inventory. Include store, item code, item name, model, category, units sold in last 7 days, current store inventory, and a recommended replenishment quantity based on the recent weekly sales rate. Sort by urgency."],
  ["user-1214", "For all stores in the underwear category, excluding summer-season products, list the top 50 items sold in the last 7 days with zero or low current store inventory. Include store, item code, item name, model, units sold in last 7 days, current store inventory, and recommended replenishment quantity equal to two weeks of recent sales minus current inventory. Sort by urgency."],
  ["user-1214", "Top 20 items sold yesterday (14 December 2026) by quantity, including item code, item name, model, quantity sold, sales revenue including VAT, gross profit and gross margin percentage. Exclude returns from the ranking but show net sales measures if relevant."],
  ["user-1214", "ביצועי מבצעי פיג'מות אתמול: שם וקוד מבצע, מספר עסקאות, יחידות שנמכרו, הכנסות כולל מע\"מ, רווח גולמי ושיעור רווח גולמי. הצג רק מכירות שבהן המבצע חל בפועל."],
  ["user-1214", "אתמול בלבד: סיכום מכירות של פריטי פיג'מה שנמכרו במסגרת מבצע, לפי שם המבצע. הצג יחידות, הכנסות כולל מע\"מ ורווח גולמי."],
  ["itzik-1223", "פירוט ביצועי מכירות לפי מחלקה בחנות מול החוף מתחילת שנת 2026 ועד היום: הכנסות, רווח גולמי, שיעור רווח וכמות נמכרת"],
  ["itzik-1223", "For the Mol HaHof store, compare sales revenue by department year-to-date through December 22, 2026 versus the same dates in 2025. Identify the department with the largest decline in revenue, and show revenue in both periods, absolute change, percentage change, gross profit and margin for both periods."],
  ["itzik-1223", "טבלת מכירות לפי סניפים בחודש הנוכחי, כולל הכנסות כולל מע״מ, רווח גולמי, שיעור רווח וכמות יחידות נטו. מאחר שהחודש עדיין בתהליך, הצג נתונים עד היום."],
  ["itzik-1223", "Identify inventory issues for the top 10 stores by sales in the current month. For each store, show low-stock / stockout risk for items that sold recently, and overstock or slow-moving inventory value where possible; include the key issue, relevant item counts, inventory units/value, and sales context. Rank the stores by current-month sales."],
  ["itzik-1223", "For store יהוד, identify current inventory issues: count and units of items with zero or very low stock that had sales in the last 30 days, plus slow-moving inventory (items with stock and no sales in the last 90 days). Include inventory value where available."],
  ["itzik-1223", "For store ביג כרמיאל, identify current inventory issues: count and units of items with zero or very low stock that had sales in the last 30 days, plus slow-moving inventory (items with stock and no sales in the last 90 days). Include inventory value where available."],
  ["itzik-1223", "הכנסות, רווח גולמי ושיעור רווח גולמי לפי קטגוריה מתחילת השנה ועד היום"],
  ["itzik-1223", "Identify problematic inventory items as of the latest inventory snapshot: prioritize items with high stock value and low or no sales in the past 90 days, including item name, category, current stock quantity and value, recent sales quantity and revenue, sell-through indicator, and current promotion if any. Recommend a suitable promotion approach for each item or group based on the data."],
  ["itzik-1223", "Top 20 inventory items with the highest current stock value and zero sales in the last 30 days, showing item, category, stock quantity, stock value, and any current promotion."],
  ["itzik-1223", "Top 10 slowest-moving inventory items currently in stock, ranked by lowest sales velocity over the last 90 days. Include item code, item name, category, current inventory quantity, sales units in the last 90 days, last sale date, inventory value, and current list price. Exclude items with no current inventory."],
  ["itzik-1223", "List 10 currently stocked items with the oldest last sale date, including item code, item name, current inventory quantity, last sale date, and category. Rank from oldest last sale date."],
  ["itzik-1223", "Compare total net sales revenue by department for the most recent completed month versus the preceding month, and identify the department with the largest decline in shekels and percentage. Include sales in both months, absolute change, and percent change for all departments, sorted by largest shekel decline."],
  ["itzik-1223", "Which department had the largest drop in net sales revenue between November 2026 and October 2026? Return only the department with its November sales, October sales, decline in shekels, and percent decline."],
  ["itzik-1223", "פירוט לפי סניפים עבור מחלקת בייבי בחודש המלא האחרון מול החודש המלא שקדם לו: מכירות בכל חודש, שינוי כספי ושיעור שינוי, ממויין לפי הירידה הכספית הגדולה ביותר"],
  ["itzik-1223", "For the Baby department, compare the most recent completed month with the preceding month by store. Show each store's sales in both months, sales change in shekels and percent, and the chain-wide average percentage change. Identify stores whose percentage decline is worse than the chain-wide average. Include all matching stores, sorted from worst percentage decline."],
  ["itzik-1223", "In the Baby department, for November 2026 versus October 2026 only, which stores had a percentage sales decline worse than the chain-wide percentage sales decline? Return store name, October sales, November sales, change in shekels, store change percent, and chain change percent, sorted by worst store decline."],
  ["itzik-1223", "For the Baby department, recommend sales promotions by store based on current inventory quantity, recent sales velocity and the November versus October sales decline. Return stores with inventory quantity, recent unit sales, stock coverage or inventory-to-sales ratio, sales decline, and a suggested promotion priority/action. Focus on stores whose sales decline is worse than the chain average."],
  ["itzik-1223", "For the Baby department, show current inventory units and units sold in the last 7 days for these stores only: Netanya Outlets, Big Karmiel, Tayibe, Tira, Baka, Ramot Jerusalem, Azrieli HaNegev Outlets, Regba, Nazareth, Ariel, Be'er Sheva, Zichron, Kiryat Ata, Karkur, Karmiel Outlets, Beit Shemesh, Talpiot Jerusalem, Migdal HaEmek, Ofakim, Dimona. Include inventory-to-7-day-sales ratio and rank highest stock coverage first."],
  ["itzik-1223", "Current inventory quantity in the Baby department by store, ranked from highest to lowest, for: Netanya Outlets, Big Karmiel, Tayibe, Tira, Baka, Ramot Jerusalem, Azrieli HaNegev Outlets, Regba, Nazareth, Ariel, Be'er Sheva, Zichron, Kiryat Ata, Karkur, Karmiel Outlets, Beit Shemesh, Talpiot Jerusalem, Migdal HaEmek, Ofakim, Dimona."],
  ["itzik-1223", "For Big Carmiel store only, excluding outlet/clearance inventory, identify products with problematic current inventory: high on-hand quantity relative to their recent sales velocity. Return item code, item name, model, category/department, current inventory quantity, units sold in the last 60 days, inventory cover in days, sales revenue, current list price, and current active promotion if any. Rank by highest inventory cover and inventory value, focusing on products suitable for a local sales promotion."],
  ["itzik-1223", "At Big Carmiel store, excluding outlet/clearance items, list the 30 products with the largest current on-hand inventory that had zero or very low unit sales in the last 30 days. Include item code, item name, model, department, current inventory quantity, units sold in the last 30 days, and current list price. Rank by current inventory quantity descending. These are candidates for a local promotion."],
  ["itzik-1223", "Create actionable club-member customer segments for winter promotions based on the most recent winter season (December through February): segment members by winter purchase frequency, net spend, average basket value, and preferred product category. Include member count, net sales, transactions, average spend per member, average basket, preferred category, and suggested promotion focus for each segment. Use customer codes only, no names."],
  ["itzik-1223", "For club members who bought during December 2025 through February 2026, create four customer segments based only on purchase frequency and net sales: high-frequency high-spend, high-frequency lower-spend, low-frequency high-spend, and low-frequency lower-spend. For each segment show number of members, net sales, number of transactions, average net spend per member, and average transactions per member. Use median values within this winter period as the split points."],
  ["itzik-1223", "Top 20 club-member customers by net sales in December 2026 to date. Show customer code, net sales, transaction count, units purchased, and average transaction value."],
  // Variants: the same kinds of question with another store, department,
  // period or wording — a fix that only works for the exact sentence above
  // is not a fix.
  ['variant', 'Which department had the largest sales decline in Q4 2026 to date versus the same days of Q4 2025?'],
  ['variant', 'מאיזו מחלקה הירידה הכי גדולה בנובמבר 2026 לעומת נובמבר 2025?'],
  ['variant', 'For the Women department, compare November 2026 with October 2026 by store: sales in each month, change in shekels and percent.'],
  ['variant', 'Which stores grew sales the most in the last 3 months compared with the same 3 months last year?'],
  ['variant', 'Break down sales of store יהוד by department for the last month, with gross profit and margin.'],
  ['variant', 'טבלת מכירות לפי סניפים בשבוע האחרון, כולל רווח גולמי ומספר קבלות'],
  ['variant', 'Average basket and items per receipt by store this month.'],
  ['variant', 'For store נס ציונה, list items with zero stock that sold at least 5 units in the last 30 days.'],
  ['variant', 'Which items in the Shoes department have the most stock relative to their sales in the last 90 days?'],
  ['variant', 'תראה לי מלאי עודף בחנויות בקטגוריית בית ספר'],
  ['variant', 'Weeks of stock cover by store for the Kids department, based on the last 30 days of sales.'],
  ['variant', 'Top 15 items with the oldest last sale date that still have stock in store באר שבע.'],
  ['variant', 'Suggest items for a clearance promotion in the Women department: high stock, slow sales in the last 90 days.'],
  ['variant', 'In store כרכור, which products are overstocked compared to their sales in the last 30 days?'],
  ['variant', 'Segment club members by spend and frequency over the last 6 months.'],
  ['variant', 'כמה חברי מועדון קנו בחודש האחרון ומה הסל הממוצע שלהם?'],
  ['variant', 'Club members who bought in summer 2026 (June to August) but did not buy since October 2026: how many, and their total spend.'],
  ['variant', 'Top 20 club members by number of visits in the last 3 months.'],
  ['variant', "How did the promotion פיג'מות 1+2 חורף do since the start of December, by store?"],
  ['variant', 'השוואת כל המבצעים בנובמבר: הכנסות, יחידות ומספר קבלות לכל מבצע'],
  ['variant', 'What share of sales came from promotions in each month of 2026?'],
  ['variant', 'Sales by seller in store יהוד last month, with number of receipts and average receipt.'],
  ['variant', 'Top 10 sellers in the chain in the last quarter by revenue.'],
  ['variant', 'Sales by hour of day in the last month.'],
  ['variant', 'What was the inventory trend in the Kids department over the last 6 months?'],
  ['variant', 'מה היו המכירות אתמול לפי חנות?'],
];

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

function outcome(r) {
  if (r.refused) return 'refused';
  if (r.timeout && /was not run/.test(r.message || '')) return 'not-run';
  if (r.timeout) return 'timeout';
  if (r.error) return 'error';
  return r.rowCount > 0 ? 'ok' : 'empty';
}

async function main() {
  const out = arg('--out') || path.join(os.tmpdir(), `bigud-qa-${new Date().toISOString().slice(0, 16).replace(/:/g, '')}.json`);
  const prev = arg('--compare') ? JSON.parse(fs.readFileSync(arg('--compare'), 'utf8')) : null;
  const only = arg('--only');
  const svc = new DataQueryService(getPool());
  const results = [];

  const set = only ? QUESTIONS.filter(([, q]) => q.includes(only)) : QUESTIONS;
  for (const [source, question] of set) {
    const t0 = Date.now();
    let r;
    try {
      r = await svc.queryByQuestion(question, 'bigud', {
        agentName: 'bigud-qa',
        conversationId: `bigud-qa-${Date.now()}`,
      });
    } catch (e) {
      r = { error: true, message: e.message };
    }
    const row = {
      source, question,
      outcome: outcome(r),
      seconds: +((Date.now() - t0) / 1000).toFixed(1),
      rows: r.rowCount ?? 0,
      columns: (r.columns || []).map(c => c.name || c),
      sql: r.sql || null,
      message: r.error ? (r.message || '').slice(0, 300) : undefined,
    };
    results.push(row);
    const was = prev?.find(p => p.question === question);
    const change = was && was.outcome !== row.outcome ? `  (was ${was.outcome})` : '';
    console.log(`${row.outcome.padEnd(7)} ${String(row.seconds).padStart(5)}s rows=${String(row.rows).padEnd(5)} ${source}  ${question.slice(0, 80)}${change}`);
  }

  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  const count = k => results.filter(r => r.outcome === k).length;
  console.log(`\nok ${count('ok')}, refused ${count('refused')}, empty ${count('empty')}, timeout ${count('timeout')}, not-run ${count('not-run')}, error ${count('error')} of ${results.length}`);
  console.log(`Median ${results.map(r => r.seconds).sort((a, b) => a - b)[Math.floor(results.length / 2)]}s. Saved to ${out}`);

  await slowQueryService.deleteQueries('bigud-qa').catch(e => console.warn('cleanup failed:', e.message));
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
