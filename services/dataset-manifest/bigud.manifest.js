/**
 * Bigud capability manifest — the truth card.
 *
 * ביגוד — clothing retail chain, ~51 selling stores. Qlik export of ONE
 * concatenated fact table (bigud.facts, 20.3M rows, 69 columns) that mixes
 * sales lines, an inventory snapshot, purchase orders, item orders, min/max
 * levels and store targets; the SQL rules (schema-rules/bigud.rules.js) say
 * how to read each kind through its own summary view.
 *
 * Evidence base (2026-12-28 profile of the live load):
 *  - sales lines 2025-01-01 to yesterday, ~19.6M; seller, customer_code, hour
 *    and member_status on 96% of lines; a promotion on ~35%.
 *  - inventory: ~240K lines, ONE current snapshot, no date — there is no
 *    inventory history in the export at all.
 *  - purchase orders 8.4K lines with no supplier (it comes from products).
 *
 * Kept thin on purpose: only what the data structurally cannot answer is
 * refused, and only on unambiguous wording — a false refusal is worse than a
 * slow answer.
 */

module.exports = {
  id: 'bigud',

  dimensions: {
    'inventory history': {
      status: 'absent',
      detail: 'inventory arrives as one current snapshot with no date (mv_inventory_current). Stock on a past date, stock at month-end, or stock over time cannot be calculated. Current stock with sales over the last 7/30/90 days is available.',
      roadmap: 'needs dated inventory snapshots (daily or month-end stock per item and store) in the Qlik export',
    },
    'customer names': {
      status: 'absent',
      detail: 'customers are identified by customer_code only; names are not loaded',
    },
  },

  dataFacts: [
    { fact: 'Inventory is a single current snapshot with no date: never present it as history or as stock on a past date', appliesTo: 'inventory / stock questions' },
    { fact: 'Promotion names come from the source with digits reversed ("2 ב05" means 2 for 50, "ב-01 ₪" means 10 ₪); show promo_name as stored, next to promo_code, and read the digits reversed only when explaining the deal in words', appliesTo: 'promotion questions' },
  ],

  // Data-through on money answers + partial-last-day detection.
  coverage: {
    dailyView: 'bigud.mv_sales_daily',
    dateColumn: 'transaction_date',
    volumeColumn: 'line_count',
  },

  refusals: {
    'inventory history': {
      triggers: [
        /\b(inventory|stock)\s+(history|over\s+time|trend|evolution)\b/i,
        /\b(history|trend|evolution)\s+of\s+(the\s+)?(inventory|stock)\b/i,
        /\b(month[-\s]end|end[-\s]of[-\s]month)\s+(inventory|stock)\b/i,
        /\b(inventory|stock)\s+(at|on|as\s+of)\s+(the\s+)?end\s+of\b/i,
        /(היסטוריית|התפתחות|מגמת)\s+(ה)?מלאי/,
        /מלאי\s+(לאורך\s+זמן|היסטורי|בסוף\s+(ה)?חודש)/,
      ],
      reason: 'In this data the inventory arrives as one current snapshot with no date, so stock on a past date or stock over time cannot be calculated.',
      roadmap: 'For that, Bigud\'s BI export would need dated inventory snapshots (daily or month-end stock per item and store).',
      alternatives: 'current stock by store, item or category, together with units sold in the last 7, 30 and 90 days and the last sale date',
    },
  },
};
