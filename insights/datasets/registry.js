/**
 * Static registry of every dataset Aspect Intelligence can potentially serve —
 * the structural facts that don't change at runtime (which schema, which pool,
 * default branding) plus sensible starting defaults for the admin-editable
 * config (see ../services/intelligence-config.service.js, which layers
 * per-dataset overrides — enabled flag, data model description, brand label,
 * bootstrap/example prompts — on top of these defaults via the generic
 * `provider_config` table, the same pattern services/schedule-config.service.js
 * already uses).
 *
 * Adding a 7th dataset later: add one entry here (reusing its existing
 * services/db.<id>.js pool getter) — nothing else needs to change for it to
 * show up in the admin panel and, once enabled there, in the public product.
 *
 * This registry is also the list of Aspect agents: adding a customer means
 * adding its Intelligence (Shlomi, 2026-12-08), so the All screen
 * (/api/admin/intelligence/agents) lists exactly these entries that have an
 * active `agents` row. `about` is that screen's one-line "what is this client";
 * `demo: true` puts an entry under Demos instead of client data agents.
 */

const hypertoy = require('../../services/db.hypertoy');
const zer4u = require('../../services/db.zer4u');
const newdeli = require('../../services/db.newdeli');
const thestock = require('../../services/db.thestock');
const zolstock = require('../../services/db.zolstock');
const tevanaot = require('../../services/db.tevanaot');
const superhist = require('../../services/db.superhist');
const bigud = require('../../services/db.bigud');
const idan2000 = require('../../services/db.idan2000');
const aspect = require('../../services/db.aspect');
const realestate = require('../../services/db.realestate');

// Exported so migration 056 writes the exact same text into the stored
// admin override (intel_config_superhist), which otherwise wins over this.
const SUPERHIST_DATA_MODEL = "an online grocery order model: orders joined to their order lines and a product catalogue, pre-aggregated into materialized views by day (mv_orders_daily), day x item (mv_sales_daily_item), day x supplier (mv_sales_daily_supplier) and lifetime per item (mv_sales_item). Common measures: product revenue (what members paid, VAT-inclusive), cost, gross profit = revenue minus cost (the client's own definition — subsidy NOT added, so subsidised items often show NEGATIVE gross profit, which is real), margin %, order count, units, basket size, subsidy funded by the union, shipping charged, coupons and discounts redeemed (negative lines). Common dimensions: date (day/week/month), product, supplier (filled on every item that sold), member, payment method, shipping method, coupon code, order status. IMPORTANT: cost is each product's CURRENT purchase price applied to all history, so gross profit is at current cost and purchase-price changes over time CANNOT be measured — never ask for cost trends or price increases. Also: there is NO product category (the categories table holds marketing collections, not a taxonomy) and NO store/branch/cashier — the shop is online only. History starts in 2026, so no year-on-year. Subsidy is the union's contribution recorded alongside what the member paid and must never be subtracted from revenue.";

const REGISTRY = {
  hypertoy: {
    id: 'hypertoy',
    about: 'Toy retail chain. Sales, profit, inventory and customers.',
    schemaName: 'hypertoy',
    getPool: hypertoy.getPool,
    defaultMeta: {
      name: 'Hyper Toy',
      description: 'AI-powered business intelligence for the Hyper Toy toy retail chain — sales, profit, inventory, customers.',
      logoText: 'HT',
      gradientFrom: '#8B5CF6',
      gradientTo: '#D946EF',
    },
    defaultBrandLabel: 'Hyper Toy, a toy retail chain',
    defaultDataModelDescription: 'a facts table with sales, inventory, and target rows (record types), joined to products, stores/warehouses, and customers. Common measures: revenue (ex VAT), profit, margin %, units sold, target attainment %, inventory value/units, loyalty signups. Common dimensions: store, region, branch, product, product family, date (day/week/month/quarter), cashier, campaign, customer city. IMPORTANT: sales targets/attainment exist only at store+time granularity — never ask for target attainment broken down by product/product family/SKU, that dimension does not exist on target rows.',
    defaultBootstrapPrompts: [
      'Which stores are furthest behind their sales target this quarter, and why',
      'Which product family has the steepest margin decline recently',
      'Which SKUs are tying up the most inventory value with the slowest sell-through',
      'What is the loyalty signup trend over the last several weeks, and what is driving it',
    ],
    defaultExamplePrompts: [
      'Main risks for the next 6 months',
      'Which stores will miss Q3 target',
      'Which product family has the steepest margin decline',
    ],
  },
  zer4u: {
    id: 'zer4u',
    about: 'Flower shop chain. Sales, stock and branch performance.',
    schemaName: 'zer4u',
    getPool: zer4u.getPool,
    defaultMeta: {
      name: 'Zer4U',
      description: 'AI-powered business intelligence for Zer4U, a florist and gift retail chain — sales, targets, inventory, customers.',
      logoText: 'Z4',
      gradientFrom: '#0D9488',
      gradientTo: '#14B8A6',
    },
    defaultBrandLabel: 'Zer4U, a florist and gift retail chain',
    defaultDataModelDescription: 'BI-correct sales, revenue and transaction-count figures come only from materialized views (never the raw sales table), joined to stores, items (with a real item_group product category), and customers, plus a targets table for sales-target attainment by store. Common measures: revenue and profit (ex VAT), transaction count, quantity sold, inventory value/stock, target attainment %. Common dimensions: store, item/product, item category, date (day/week/month/quarter/year), customer.',
    defaultBootstrapPrompts: [
      'Which stores are furthest behind their sales target this quarter, and why',
      'Which product categories have the steepest revenue decline recently',
      'Which items are tying up the most inventory value with the slowest sell-through',
      'What is the customer count trend over the last several months, and what is driving it',
    ],
    defaultExamplePrompts: [
      'Main risks for the next 6 months',
      'Which stores will miss this quarter\'s target',
      'Which product category has the steepest revenue decline',
    ],
  },
  newdeli: {
    id: 'newdeli',
    about: 'Fast-food chain. Orders, branches and revenue.',
    schemaName: 'newdeli',
    getPool: newdeli.getPool,
    defaultMeta: {
      name: 'New Deli',
      description: 'AI-powered business intelligence for New Deli — completed orders, branches, order items.',
      logoText: 'ND',
      gradientFrom: '#EA580C',
      gradientTo: '#F59E0B',
    },
    defaultBrandLabel: 'New Deli, a food ordering/delivery business',
    defaultDataModelDescription: 'an order-level facts table (each row is one completed order, status = completed) joined to branches, plus an order_items table for item-level basket detail. Common measures: order count, revenue, average order value. Common dimensions: branch, month, order item/dish.',
    defaultBootstrapPrompts: [
      'Which branches have the steepest order-volume decline over the last few months',
      'Which dishes/items appear most often in recent completed orders',
      'What is the average order value trend over the last several months',
      'Which branch has the highest average order value',
    ],
    defaultExamplePrompts: [
      'Main risks for the next few months',
      'Which branches are declining fastest',
      'What is driving the average order value trend',
    ],
  },
  thestock: {
    id: 'thestock',
    about: 'Retail chain, sister brand of Hyper Toy. Customers, payments, products and stock.',
    schemaName: 'thestock',
    getPool: thestock.getPool,
    defaultMeta: {
      name: 'The Stock',
      description: 'AI-powered business intelligence for The Stock discount retail chain — sales, inventory, targets, customers.',
      logoText: 'TS',
      gradientFrom: '#2563EB',
      gradientTo: '#6366F1',
    },
    defaultBrandLabel: 'The Stock, a discount retail chain',
    // Hebrew shell name: Chrome's auto-translate rendered "The Stock" as
    // "המניה" (a share) for the client (2026-10-05). Prompts stay as configured.
    i18n: { he: { name: 'הסטוק' } },
    defaultDataModelDescription: 'a large facts table mixing sales/inventory/targets/purchase-order rows by record type, pre-aggregated into daily materialized views by SKU, store, and cashier for fast BI queries, joined to products, warehouses, and customers. Common measures: revenue (ex/inc VAT), quantity sold, transaction count, loyalty signups, inventory balance/value. Common dimensions: store/warehouse, product/SKU, cashier, date (day/week/month/quarter), customer.',
    defaultBootstrapPrompts: [
      'Which stores are furthest behind their sales target this quarter, and why',
      'Which products have the steepest sales decline recently',
      'Which SKUs are tying up the most inventory value with the slowest sell-through',
      'What is the loyalty signup trend over the last several weeks, and what is driving it',
    ],
    defaultExamplePrompts: [
      'Main risks for the next 6 months',
      'Which stores will miss this quarter\'s target',
      'Which products have the steepest sales decline',
    ],
  },
  superhist: {
    id: 'superhist',
    about: 'The Social Supermarket. Orders, products, members and subsidy.',
    schemaName: 'superhist',
    getPool: superhist.getPool,
    defaultMeta: {
      name: 'The Social Supermarket',
      description: "AI-powered business intelligence for הסופר החברתי, the Histadrut's members-only online grocery — orders, products, members, subsidy.",
      logoText: 'SH',
      gradientFrom: '#1D4ED8',
      gradientTo: '#38BDF8',
    },
    defaultBrandLabel: "The Social Supermarket, the Histadrut's members-only online grocery",
    // Rewritten 2026-09-23 when the client added line cost, supplier and a
    // coupon/discount row kind. NOTE: provider_config intel_config_superhist
    // carries its own copy of this text — migration 056 updates it.
    defaultDataModelDescription: SUPERHIST_DATA_MODEL,
    defaultBootstrapPrompts: [
      'How is order revenue trending week over week, and what is driving it',
      'Which products sell the most units, and which are sitting in stock unsold',
      'How many members order more than once, and how does their basket compare',
      'How much subsidy is the union funding, and on which products',
      'Which suppliers and products drive gross profit, and which sell below cost',
    ],
    defaultExamplePrompts: [
      'Which products are quietly losing sales week over week',
      'Where is subsidy going, and is it reaching the busiest baskets',
      'Which members ordered once and never came back',
    ],
    // The customer is Hebrew-speaking (super-hist.co.il, a Histadrut members'
    // grocery). `reportLang` makes bootstrap() generate the shared "Suggested
    // reports" set in Hebrew; the `i18n` block gives the shell header name and
    // the hero chips a Hebrew face when the viewer's UI language is Hebrew,
    // falling back to the English defaults above otherwise. See localeName() /
    // examplePromptsFor() / bootstrapPromptsFor() below.
    reportLang: 'he',
    i18n: {
      he: {
        name: 'הסופר החברתי',
        examplePrompts: [
          'אילו מוצרים מאבדים מכירות בשקט משבוע לשבוע',
          'לאן הולך הסבסוד, והאם הוא מגיע לסלים הפעילים ביותר',
          'אילו חברים הזמינו פעם אחת ולא חזרו',
        ],
        bootstrapPrompts: [
          'כיצד מתפתחת הכנסת ההזמנות משבוע לשבוע, ומה מניע את השינוי',
          'אילו מוצרים נמכרים ביחידות הרבות ביותר, ואילו יושבים במלאי ללא מכירה',
          'כמה חברים מזמינים יותר מפעם אחת, וכיצד הסל שלהם משתווה לאחרים',
          'כמה סבסוד מממנת ההסתדרות, ועל אילו מוצרים',
          'אילו ספקים ומוצרים מניעים את הרווח הגולמי, ואילו נמכרים מתחת לעלות',
        ],
      },
    },
  },
  zolstock: {
    id: 'zolstock',
    about: 'Discount retail chain. Sales, stock, items and stores.',
    schemaName: 'zolstock',
    getPool: zolstock.getPool,
    defaultMeta: {
      name: 'Zol Stock',
      description: 'AI-powered business intelligence for Zol Stock, a discount retail chain — sales, inventory, agent/wholesale.',
      logoText: 'ZS',
      gradientFrom: '#1D4ED8',
      gradientTo: '#FACC15',
    },
    defaultBrandLabel: 'Zol Stock, a discount retail chain',
    // Rewritten 2026-08-19 for the four-file delivery. The previous text
    // described sellers, wholesale rows and a separate recommendation_facts
    // table, none of which exist any more — and it promised revenue and profit
    // as if they were recorded, when the new feed carries no money at all.
    defaultDataModelDescription: 'a single facts table (29.9M rows) holding five kinds of row, separated by a record_type column: retail sales (26.9M), store inventory, warehouse inventory, customer orders and purchase orders. Sales are pre-aggregated into materialized views by day, by store, by month-and-item, by category, and as lifetime item totals. IMPORTANT: the source data contains NO monetary columns — revenue and gross profit are DERIVED from the item master list prices (consumer price ex-VAT minus cost), so every money figure is a list-price estimate that excludes discounts and promotions, and must be described that way. Measures: units sold, list-price revenue, list-price gross profit, stock on hand, quantity on order. Dimensions: store (139 stores, 96 with sales), item (139k items sold, with name, category, subcategory and supplier), category, and date (day/month) covering 2025-01-01 to 2026-08-17. Inventory rows carry NO date — they are a current snapshot, not a history, and cannot be trended. There is no seller, campaign, discount, invoice or customer dimension for retail sales.',
    defaultBootstrapPrompts: [
      'Which stores have the steepest sales decline recently',
      'Which items are below their safety stock level in the warehouse',
      'What is the monthly sales trend across the chain',
      'Which product categories generate the most gross profit',
    ],
    defaultExamplePrompts: [
      'Main risks for the next few months',
      'What are the top 10 items by quantity sold',
      'Which product category has the steepest margin decline',
    ],
  },
  tevanaot: {
    id: 'tevanaot',
    about: 'Footwear retailer (shoes). Sales, models, stores and inventory.',
    schemaName: 'tevanaot',
    getPool: tevanaot.getPool,
    defaultMeta: {
      name: 'Teva Naot',
      description: 'AI-powered business intelligence for Teva Naot, a footwear retail chain — sales, inventory, orders, customers.',
      logoText: 'TN',
      gradientFrom: '#78350F',
      gradientTo: '#D97706',
    },
    defaultBrandLabel: 'Teva Naot, a footwear retail chain',
    // Rewritten 2026-09-03 after the reload + capability manifest. The generic
    // text before it claimed "revenue" and "purchase orders" flatly and named
    // raw `parts`, which fans every product measure out 16-50x.
    defaultDataModelDescription: 'resolved item-level POS sales (a QlikSense export, composite keys already resolved) in the materialized view mv_sales, with a daily rollup mv_sales_daily and a deduplicated product dimension mv_parts_dim. ALWAYS join mv_parts_dim for product attributes, NEVER raw parts — parts carries one row per size and fans product measures out 16-50x. Joined to sites (store/warehouse) and customers; separate inventory (current snapshot, no dates, cannot be trended), inventory_in_date (month-end stock), orders and purchase_orders tables. Measures: revenue ex-VAT and inc-VAT (both recorded on each POS line — EXACT, not derived), units sold (net of returns), transaction count (distinct invoice_number), average basket, inventory units/value, order quantity. Dimensions: store/site, product (model, color, shoe_type, gender, season, family) via mv_parts_dim, date day/week/month/quarter/year with history from 2022-11. IMPORTANT: there is NO cost-of-goods on the sale line, so gross profit and margin CANNOT be computed — never ask for them. There is NO sales-target table. Supplier is populated on only ~4% of products. warhs = 0 is a non-retail bucket with net-negative units that must be excluded from store rankings, and a raw store ranking also mixes in warehouses and the website channel. A blank-model bucket (accessories / shoe-care) legitimately leads unit-volume rankings.',
    defaultBootstrapPrompts: [
      'Which stores have the steepest sales decline over the last several months',
      'Which shoe models are tying up the most inventory value with the slowest sell-through',
      'How is revenue trending by shoe type and season across recent months',
      'Which shoe models and colors are growing or shrinking fastest by units sold',
    ],
    defaultExamplePrompts: [
      'Main risks for the next 6 months',
      'Which stores are declining fastest',
      'Which shoe models are overstocked',
    ],
  },
  bigud: {
    id: 'bigud',
    about: 'Clothing retail chain. Sales, items, stores, categories and stock.',
    schemaName: 'bigud',
    getPool: bigud.getPool,
    defaultMeta: {
      name: 'Bigud',
      description: 'AI-powered business intelligence for ביגוד, a clothing retail chain — sales, profit, stores, categories, stock, club.',
      logoText: 'BG',
      gradientFrom: '#1E3A8A',
      gradientTo: '#DB2777',
    },
    defaultBrandLabel: 'ביגוד, a clothing retail chain',
    // Task #118, main model (ראשי). The how-to lives in
    // services/schema-rules/bigud.rules.js; this says what can be asked.
    defaultDataModelDescription: 'a wide Qlik facts table whose sales lines are pre-aggregated into materialized views by day (mv_sales_daily), day x store (mv_sales_daily_store), day x store x category (mv_sales_daily_category) and day x item (mv_sales_daily_item), joined to products (department, division, gender, brand, supplier, season) and stores (region, sales area). Measures: revenue ex VAT and incl. VAT, gross profit, cost of goods, margin %, units sold, receipts, basket (incl. VAT, the client\'s own measure), items per receipt, returns, club members\' share of sales, current stock units and value, monthly store sales targets (incl. VAT). Dimensions: date (day/week/month/quarter/year), store, region, category, department, item, model, gender, brand, club member vs unidentified, same-store flag. IMPORTANT: only the last 24 months are loaded, so year-on-year works only for the latest 12 months. Stock is a current snapshot with no history. Targets exist per store and month only, never per item or category. There are no customer names. The club join and renewal fees are sold as items and must not appear in item rankings.',
    defaultBootstrapPrompts: [
      'Which stores are furthest behind their sales target this month, and why',
      'Which categories have the steepest margin decline recently',
      'Which items tie up the most stock value with the slowest sell-through',
      'How is the club members\' share of sales trending, and which stores lead or lag',
    ],
    defaultExamplePrompts: [
      'Main risks for the next 6 months',
      'Which stores will miss this month\'s target',
      'Which category has the steepest revenue decline',
    ],
  },
  idan2000: {
    id: 'idan2000',
    about: 'Toy store chain (two brands, 35 stores). Sales, items, stores, suppliers and hours.',
    schemaName: 'idan2000',
    getPool: idan2000.getPool,
    defaultMeta: {
      name: 'Idan 2000',
      description: 'AI-powered business intelligence for עידן 2000, a toy store chain — sales, profit, stores, items, suppliers.',
      logoText: 'ID',
      gradientFrom: '#1D4ED8',
      gradientTo: '#F59E0B',
    },
    defaultBrandLabel: 'עידן 2000, a toy store chain',
    // Task #130. The how-to lives in services/schema-rules/idan2000.rules.js;
    // this says what can be asked.
    defaultDataModelDescription: 'one sales table with a row per receipt line (about 8.8M lines, 2021 to now) pre-aggregated into materialized views by day (mv_sales_daily), day x store (mv_sales_daily_store), day x item (mv_sales_daily_item), day x supplier (mv_sales_daily_supplier) and day x store x hour (mv_sales_hourly), joined to products (code and name only), suppliers and stores (35 stores in two brands, עידן 2000 and כפר השעשועים). Measures: revenue ex VAT and incl. VAT, gross profit, cost of goods, margin %, units sold, receipts, average basket, items per receipt, returns (negative lines, already netted). Dimensions: date (day/week/month/quarter/year), hour of day, store, brand, item, supplier, promotion, seller. IMPORTANT: there is no inventory or stock, no targets, no purchase orders, no item categories or brands and no customer identities or loyalty club in the data. A supplier is recorded on only about 38% of sales lines, so supplier totals are a part of sales. A product group (e.g. LEGO) can only be found by matching the item name.',
    defaultBootstrapPrompts: [
      'Which stores are growing and which are declining compared with last year, and why',
      'Which items drive the most revenue and profit, and which have the weakest margin',
      'How do the two brands (עידן 2000 and כפר השעשועים) compare on sales, margin and basket',
      'Which suppliers contribute the most profit, and how is their share changing',
    ],
    defaultExamplePrompts: [
      'Main risks for the next 6 months',
      'Which stores are declining fastest',
      'Which items have the steepest revenue decline',
    ],
  },
  aspect: {
    id: 'aspect',
    about: 'Demo with made-up data: TechZone electronics, an FMCG chain and a fashion chain.',
    demo: true,
    schemaName: 'aspect',
    getPool: aspect.getPool,
    defaultMeta: {
      name: 'TechZone',
      description: 'AI-powered business intelligence for TechZone, an electronics retail chain — sales, attach rate, warranty, inventory.',
      logoText: 'TZ',
      gradientFrom: '#2563EB',
      gradientTo: '#7C3AED',
    },
    defaultBrandLabel: 'TechZone, an electronics retail chain',
    // Synthetic demo data (task #73) — the Aspect demo agent's Technology
    // vertical only; there is no real client feed behind it. See
    // scripts/seed-aspect-synthetic.js and agents/aspect/AGENT.md.
    defaultDataModelDescription: 'a sales-line facts table joined to stores (28 physical branches plus one row with is_online=true representing the online channel — never count that row as a physical store) and products (SKU, category, brand, price, cost, plus is_accessory/is_warranty flags). Common measures: revenue and profit (price/cost are recorded ex-VAT on each line), units sold, attach rate (share of transactions, grouped by transaction_id, that include an accessory line alongside a non-accessory line), extended warranty attach rate (same idea, is_warranty line), online revenue share. Common dimensions: store, category, brand, date (day/week/month/quarter), transaction. IMPORTANT: this is a synthetic demo dataset for the Technology vertical only (TechZone) — it has no FMCG or Fashion data, no customer/loyalty dimension, and no sales-target table.',
    defaultBootstrapPrompts: [
      'How is revenue trending month over month, and what is driving it',
      'Which product categories have the steepest margin decline recently',
      'Which stores have the strongest accessory attach rate, and which lag behind',
      'What is the online revenue share trend over the last several months',
    ],
    defaultExamplePrompts: [
      'How is operating profit trending vs last year',
      'Which branches are the most profitable this year',
      'How did cash and inventory change on the balance sheet',
    ],
    // Aspect is the internal demo agent, shown to Hebrew-speaking prospects as
    // often as English ones — unlike every other dataset above (each a real
    // client in one working language), it needs BOTH. Without this block the
    // Home hero chips stayed in English under the Hebrew toggle while every
    // other string on the page switched, which read as broken rather than as
    // an untranslated corner (task, 2026-09-17).
    // Finance chips for the demo (task #112) - the same questions the
    // Reports page's suggested reports are built from, verified there.
    i18n: {
      he: {
        examplePrompts: [
          'כיצד מתפתח הרווח התפעולי חודש אחר חודש לעומת אשתקד',
          'אילו סניפים מובילים ואילו מפגרים ברווחיות מתחילת השנה',
          'כיצד השתנו המזומנים, המלאי והחוב לספקים במאזן לעומת אשתקד',
        ],
      },
    },
  },
  realestate: {
    id: 'realestate',
    about: 'Demo with made-up data: Ofek Development, a residential developer. Leads, buyers, apartments.',
    demo: true,
    schemaName: 'realestate',
    getPool: realestate.getPool,
    defaultMeta: {
      name: 'Ofek Development',
      description: 'AI-powered sales intelligence for Ofek Development, a residential developer — leads, buyers, apartments, campaigns.',
      logoText: 'OD',
      gradientFrom: '#1F3A5F',
      gradientTo: '#C8A165',
    },
    defaultBrandLabel: 'Ofek Development, a residential real-estate developer selling apartments off-plan',
    // Synthetic demo data — see scripts/seed-realestate-synthetic.js and
    // services/schema-rules/realestate.rules.js (which routes to the views).
    defaultDataModelDescription: 'a residential developer selling apartments off-plan in 5 projects (אופק פארק ראשון לציון, אופק ים נתניה, אופק כרמל חיפה, אופק הנגב באר שבע, אופק העיר ירושלים). leads = one row per inquiry with source, campaign, buyer demographics (age, gender, profession, income decile, family), purchase_purpose (first home / upgraders / investment / for the children), rooms wanted, budget, sales rep, first-response minutes and funnel status (new → in progress → office visit → negotiation → signed / lost). deals = signed contracts (list price, discount, final price, benefit given). units = every apartment (building, floor, rooms, type, direction, price, status sold/reserved/free). campaigns = marketing spend per source. activities = calls, WhatsApp and visits per lead. Ready views hold the agreed definitions: v_project_sellout (pace + sell-out forecast), v_stuck_units (THE stuck apartments: over 180 days on the market AND 10%+ above comparable sales — count stuck units only from it), v_source_performance and v_campaign_roi (cost per deal), v_rep_performance (response time, discounts above company average — discount_above_company_avg_ils per rep), v_rep_discount_monthly (discount per rep per month), v_segment_benefit (close rate per segment x benefit), v_call_today (open leads with a lead score), v_deals (deals with buyer profile). Money = deals.final_price in ₪. Conversion = signed leads / all leads.',
    defaultBootstrapPrompts: [
      'Which lead sources bring buyers at the lowest cost per deal, and where is marketing money wasted',
      'How many apartments are stuck (v_stuck_units), in which project, size and side, how far above comparable sales, and which segment wants that size',
      'How does the speed of the first call-back affect conversion, and which reps are slow',
      'Which benefit closes each buyer segment best',
      'Which sales rep gives the highest discounts above the company average, since which month, and how much his discounts above the average cost',
    ],
    defaultExamplePrompts: [
      'Who should we call today',
      'When will each project sell out at the current pace',
      'Who are our buyers',
    ],
    // Shown to an Israeli developer in Hebrew; reports are generated in Hebrew.
    reportLang: 'he',
    i18n: {
      he: {
        name: 'אופק יזמות',
        examplePrompts: [
          'למי כדאי להתקשר היום',
          'מתי כל פרויקט יימכר עד הסוף בקצב הנוכחי',
          'מי הרוכשים שלנו — גיל, מקצוע, עשירון ומטרת הרכישה',
        ],
        bootstrapPrompts: [
          'אילו מקורות לידים מביאים רוכשים בעלות הנמוכה ביותר לעסקה, ואיפה כסף השיווק מתבזבז',
          'כמה דירות תקועות (מעל 180 יום על המדף ומחיר גבוה ב־10% ומעלה מעסקאות דומות), באיזה פרויקט, גודל וכיוון, ואיזה סגמנט מחפש את הגודל הזה',
          'איך מהירות החזרה הראשונה לליד משפיעה על ההמרה, ואילו אנשי מכירות איטיים',
          'איזו הטבה סוגרת הכי טוב כל סגמנט של רוכשים',
          'איזה איש מכירות נותן את ההנחות הגבוהות ביותר מעל ממוצע החברה, ממתי זה התחיל, וכמה עלו ההנחות שלו מעל הממוצע',
        ],
      },
    },
  },
};

/** @returns {Object|null} the registry entry for a dataset id, or null if unknown. */
function get(datasetId) {
  return REGISTRY[datasetId] || null;
}

function all() {
  return Object.values(REGISTRY);
}

// ── Per-language display overlays ──────────────────────────────────────────
// A dataset's English defaults are canonical (used by the admin, logs, and as
// the fallback everywhere). An optional `entry.i18n[lang]` block overrides the
// viewer-facing name and prompt sets when the UI is in that language. Only
// datasets serving a client who works in another language carry one — for
// every other dataset these helpers return the English defaults unchanged, so
// nothing about them moves.

/** Normalises an arbitrary lang query param to a supported code. */
function normalizeLang(lang) {
  return lang === 'he' ? 'he' : 'en';
}

/** @returns {string} the dataset's display name in `lang`, English otherwise. */
function localeName(entry, lang) {
  return entry.i18n?.[normalizeLang(lang)]?.name || entry.defaultMeta.name;
}

/** @returns {string[]} the hero example chips in `lang` (falls back to the resolved config value passed in, then English). */
function examplePromptsFor(entry, lang, configValue) {
  return entry.i18n?.[normalizeLang(lang)]?.examplePrompts || configValue || entry.defaultExamplePrompts;
}

/** @returns {string[]} the bootstrap prompt set for this dataset's report language (`entry.reportLang`), else the resolved config value. */
function bootstrapPromptsFor(entry, configValue) {
  return (entry.reportLang && entry.i18n?.[entry.reportLang]?.bootstrapPrompts) || configValue || entry.defaultBootstrapPrompts;
}

module.exports = { get, all, normalizeLang, localeName, examplePromptsFor, bootstrapPromptsFor, SUPERHIST_DATA_MODEL };
