/**
 * Table Format Service
 *
 * Single, generic source of truth for how a SQL result set is presented —
 * used by every BI crew (zer4u, hypertoy, thestock, newdeli, zolstock, tevanaot)
 * and by server.js when building the data_table step for the popup viewer.
 *
 * Before this existed, the chat text was formatted by the talker LLM (which
 * could reorder/relabel/reround columns however it liked) while the popup and
 * Excel export rendered the raw SQL columns untouched — the same data ended up
 * looking like two different reports. Now labels, column order and number
 * formatting are computed ONCE here; the LLM is handed an already-formatted
 * markdown table and told to paste it verbatim, and the client uses the same
 * `displayColumns` metadata to render the popup and build the Excel file.
 */

const requestContext = require('../crew/base/request-context');

const PREVIEW_ROW_LIMIT = 20;

// Column-name heuristic for "this numeric column is money" — used to prefix ₪
// consistently everywhere. Deterministic and schema-agnostic (relies only on
// the English column-naming convention already used across all BI schemas).
//
// "sale" alone is NOT enough (task #101): a client saw "2₪" in a column of
// sales LINES — `sales_lines`, `sales_qty`, `sale_count` are counts of sales,
// not money. So a name whose only money word is "sale" is money only when it
// carries no quantity word; an explicit money word (revenue, cost, price,
// amount…) is money regardless. `ils` is matched as its own token — inside a
// word ("details") it is not a currency.
//
// Matched on whole WORDS of the name, not substrings: "baseline" is not
// "line", and "actual_sales_7days" is sales over 7 days (money), while
// "days_since_last_sale" is a duration. Checked against the 505 column names
// the chat had actually shown: exactly `sales_lines` and
// `days_since_last_sale` lose the ₪, nothing gains or loses it otherwise.
const STRONG_MONEY_KEY_RE = /revenue|cost|profit|price|amount|value|vat/i;
const QUANTITY_WORDS = new Set([
  'count', 'qty', 'quantity', 'quantities', 'unit', 'units', 'line', 'lines', 'transaction', 'transactions',
  'txn', 'txns', 'item', 'items', 'order', 'orders', 'customer', 'customers', 'visit', 'visits', 'ticket',
  'tickets', 'receipt', 'receipts', 'basket', 'baskets', 'sku', 'skus', 'member', 'members', 'num', 'number',
]);

const CALENDAR_WORDS = new Set(['year', 'month', 'quarter', 'week', 'day', 'date', 'hour', 'weekday']);

function keyWords(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isMoneyKey(key) {
  const words = keyWords(key);
  if (STRONG_MONEY_KEY_RE.test(key) || words.includes('ils')) return true;
  if (!words.some(w => w.startsWith('sale'))) return false;
  if (words.some(w => QUANTITY_WORDS.has(w))) return false;           // sales_lines, sale_count
  if (words.some(w => CALENDAR_WORDS.has(w))) return false;           // sale_year, sale_month ("₪2,026", 2026-12-28)
  const isDuration = (words[0] === 'days' || words[0] === 'day') || words.includes('since');
  return !isDuration;                                                  // days_since_last_sale
}

// Percentage/ratio columns (e.g. "revenue_pct_change", "conversion_pct") must
// NEVER get the ₪ prefix even though their name also contains a money word
// like "revenue" — they're a ratio, not a currency amount. Checked first so
// it overrides the money heuristic below.
const PERCENT_KEY_RE = /pct|percent/i;

// Statistical columns (e.g. "revenue_z_score", "revenue_deviation",
// "qty_stddev") are unitless/derived numbers, not currency, even though their
// name embeds a money word like "revenue" — a column named "revenue_z_score"
// is a z-score, not an amount of money. Checked alongside PERCENT_KEY_RE so
// neither the ₪ prefix nor thousands-only-integer formatting misfires on them.
const STATS_KEY_RE = /z[_-]?score|deviation|std[_-]?dev|variance/i;

// Numeric-LOOKING columns that are actually identifiers/codes/date-parts, not
// quantities — must never get thousands separators or be summed (a SKU like
// "44471" must render as "44471", not "44,471", and summing part numbers is
// meaningless). Deliberately broad since every BI schema has these.
// "order_year" is a date-part too, but "revenue_last_year" is money - so only named years.
const ID_KEY_RE = /^(id|code|sku|part|barcode|year|month|quarter|week|day|phone|fax|zip|zipcode|postal)$|_(id|code|number|no|num|phone|fax|zip)$|^(order|fiscal|calendar)_year$/i;
// The same, for Hebrew column labels (an attached file's own headers — task
// #100): barcode, catalogue number (מק"ט), phone, "code …".
const HEBREW_ID_KEY_RE = /ברקוד|מק["״׳']?ט|טלפון|^קוד/;
// Whole numbers of 12+ digits are identifiers (EAN/UPC barcodes), never
// quantities — no revenue or unit total reaches a trillion.
const LONG_DIGITS_RE = /^\d{12,}$/;

const HEBREW_RE = /[֐-׿]/;

// Common BI-vocabulary word -> Hebrew, applied per-token when the user's
// question is in Hebrew. Deterministic (no LLM in the loop, so it never
// drifts) — a token missing from the map just stays in English rather than
// guessing, which is a fine fallback (a mostly-Hebrew label with one English
// word beats either an all-English label or a mistranslated one).
const HE_WORD_MAP = {
  total: 'סה"כ', sum: 'סה"כ', code: 'קוד', name: 'שם', id: 'מזהה',
  warehouse: 'מחסן', branch: 'סניף', store: 'חנות', stores: 'חנויות', region: 'אזור',
  revenue: 'הכנסות', sales: 'מכירות', sale: 'מכירה', cost: 'עלות',
  profit: 'רווח', margin: 'שולי רווח', qty: 'כמות', quantity: 'כמות',
  sold: 'שנמכרה', count: 'מספר', line: 'שורות', lines: 'שורות', units: 'יחידות', unit: 'יחידה',
  items: 'פריטים', customer: 'לקוח', customers: 'לקוחות',
  product: 'מוצר', products: 'מוצרים', item: 'פריט', description: 'תיאור',
  family: 'משפחה', part: 'מק"ט', sku: 'מק"ט', price: 'מחיר', amount: 'סכום',
  ex: 'לפני', inc: 'כולל', vat: 'מע"מ', number: 'מספר', date: 'תאריך',
  payment: 'תשלום', type: 'סוג', transaction: 'עסקה', transactions: 'עסקאות',
  avg: 'ממוצע', average: 'ממוצע', percent: 'אחוז', percentage: 'אחוז',
  city: 'עיר', cities: 'ערים', barcode: 'ברקוד', supplier: 'ספק',
  inventory: 'מלאי', balance: 'יתרה', value: 'שווי', target: 'יעד',
  actual: 'בפועל', year: 'שנה', ly: 'שנה שעברה', ty: 'השנה', yoy: 'שינוי משנה שעברה', month: 'חודש', week: 'שבוע', day: 'יום',
  quarter: 'רבעון', employee: 'עובד', cashier: 'קופאי', register: 'קופה',
  campaign: 'קמפיין', discount: 'הנחה', credit: 'זיכוי', franchisee: 'זכיין',
  company: 'חברה', order: 'הזמנה', orders: 'הזמנות', branches: 'סניפים',
  category: 'קטגוריה', supplier_name: 'שם ספק',
  status: 'סטטוס', method: 'שיטה', channel: 'ערוץ', hour: 'שעה', minute: 'דקה',
  score: 'ציון', reason: 'סיבה', phone: 'טלפון', full: 'מלא', source: 'מקור', conversion: 'המרה',
  visit: 'ביקור', visits: 'ביקורים', rate: 'שיעור', days: 'ימים', without: 'ללא', contact: 'קשר',
  spend: 'הוצאה', marketing: 'שיווק', per: 'לכל', pct: '%', purchase: 'רכישה', age: 'גיל', gender: 'מגדר',
  pace: 'קצב', forecast: 'תחזית', months: 'חודשים', demand: 'ביקוש', supply: 'היצע',
  // Words the generator uses in its own aliases ("rank_within_segment", "top_items_by_store").
  rank: 'דירוג', within: 'בתוך', segment: 'סגמנט', segments: 'סגמנטים', all: 'כל', of: 'מתוך', share: 'נתח',
  band: 'טווח', group: 'קבוצה', median: 'חציון', response: 'תגובה', minutes: 'דקות', hours: 'שעות',
  top: 'מובילים', best: 'הכי טוב', worst: 'הכי חלש', by: 'לפי',
  gross: 'גולמי', seller: 'מוכר', sellers: 'מוכרים', salesperson: 'איש מכירות',
  receipt: 'קבלה', receipts: 'קבלות', invoices: 'חשבוניות', distinct: 'מספר',
  change: 'שינוי', prev: 'קודם', previous: 'קודם', prior: 'קודם', diff: 'הפרש', delta: 'הפרש',
};

// Whole headers the word-by-word translation gets wrong for every agent:
// "sale_year" read "מכירה שנה", "units_sold" read "יחידות שנמכרה" (2026-12-28).
const HE_COLUMN_MAP = {
  sale_year: 'שנה', sale_month: 'חודש', year_month: 'שנה-חודש',
  units_sold: 'יחידות שנמכרו', items_sold: 'פריטים שנמכרו', products_sold: 'מוצרים שנמכרו',
  prev_month_revenue: 'הכנסות חודש קודם', prev_revenue: 'הכנסות תקופה קודמת', revenue_change_pct: 'שינוי בהכנסות %',
  // "gross_margin_pct" read "גולמי שולי רווח %", "store_group" "חנות קבוצה" (2026-12-29).
  gross_margin: 'שולי רווח גולמי', gross_margin_pct: 'שולי רווח גולמי %', margin_percent: 'שולי רווח %',
  store_group: 'קבוצת חנויות', branch_group: 'קבוצת סניפים',
};

// Words and headers that belong to ONE agent's domain live in that agent's own
// file and apply to its tables only — this map stays domain-neutral, so one
// client's vocabulary never shows up in another's ("total apartments" on a
// flower chain, 2026-12-17). Keyed by the schema the crew passes in.
const AGENT_LABELS = {
  bigud: require('./table-labels/bigud'),
  realestate: require('./table-labels/realestate'),
  zolstock: require('./table-labels/zolstock'),
};

// Hebrew construct-state phrases usually put the "head" noun FIRST (e.g.
// "קוד מחסן" — code of-warehouse — not "מחסן קוד"), the reverse of English
// ("warehouse code"). When the last English token is one of these common
// head nouns, its Hebrew translation is moved to the front of the label.
const HE_HEAD_NOUNS = new Set(['change', 'diff', 'delta', 'code', 'name', 'description', 'number', 'count', 'id', 'price', 'value', 'balance', 'type', 'date', 'lines', 'units', 'items', 'score', 'rate', 'profit']);

function isHebrewText(str) {
  return HEBREW_RE.test(String(str || ''));
}

// A message is Hebrew when Hebrew letters outnumber Latin ones: an English
// question that names a store ("sales in יהוד last week") stays English.
function writesHebrew(str) {
  const text = String(str || '');
  const hebrew = (text.match(/[֐-׿]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return hebrew > 0 && hebrew >= latin;
}

/** @param {string} [schema] the agent's schema — its own words and headers apply on top of the shared ones. */
function prettifyLabel(key, hebrew = false, schema = null) {
  // "revenue_last_year" is one Hebrew phrase ("שנה שעברה"), not "last" + "year".
  const words = String(key)
    .replace(hebrew ? /(^|_)(last|prev|previous|prior)_year(?=_|$)/gi : /$^/, '$1ly')
    .replace(hebrew ? /(^|_)(this|current)_year(?=_|$)/gi : /$^/, '$1ty')
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(' ')
    .filter(Boolean);

  if (hebrew) {
    const own = AGENT_LABELS[schema] || {};
    const whole = own.columns?.[String(key).toLowerCase()] || HE_COLUMN_MAP[String(key).toLowerCase()];
    if (whole) return whole;
    const translated = words.map(w => own.words?.[w.toLowerCase()] || HE_WORD_MAP[w.toLowerCase()] || w);
    // "transaction_count" counts transactions: the noun before "count" takes
    // its plural ("מספר עסקאות", not "מספר עסקה").
    if (words.length === 2 && words[1].toLowerCase() === 'count') {
      const plural = own.words?.[`${words[0].toLowerCase()}s`] || HE_WORD_MAP[`${words[0].toLowerCase()}s`];
      if (plural) translated[0] = plural;
    }
    // A trailing unit ("visit_rate_pct") stays last; the head noun before it
    // still leads: "שיעור ביקור %", not "ביקור שיעור %".
    const unit = words.length > 2 && PERCENT_KEY_RE.test(words[words.length - 1]) ? translated.pop() : null;
    const core = unit ? words.slice(0, -1) : words;
    // "total_units" is "סה"כ יחידות" — a leading total already reads first in Hebrew.
    const leadingTotal = ['total', 'sum'].includes(core[0].toLowerCase());
    if (core.length > 1 && !leadingTotal && HE_HEAD_NOUNS.has(core[core.length - 1].toLowerCase())) {
      translated.unshift(translated.pop());
    }
    if (unit) translated.push(unit);
    return translated.join(' ');
  }

  return words.map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function isNumericValue(v) {
  return v != null && v !== '' && !isNaN(parseFloat(v)) && isFinite(v);
}

/**
 * Decide, once, the display shape of every column: label, decimal precision,
 * and whether it looks like a monetary figure. Same result is used for the
 * chat preview table, the popup table, and the Excel export.
 */
function buildDisplayColumns(columns, rows, hebrew = false, schema = null) {
  const keys = Array.isArray(columns) && columns.length
    ? columns
    : (rows[0] ? Object.keys(rows[0]) : []);

  return keys.map(key => {
    const values = rows.map(r => r[key]).filter(v => v != null && v !== '');
    const isIdLike = ID_KEY_RE.test(key) || HEBREW_ID_KEY_RE.test(key)
      || (values.length > 0 && values.every(v => LONG_DIGITS_RE.test(String(v).trim())));
    const allNumeric = !isIdLike && values.length > 0 && values.every(isNumericValue);
    let decimals = null;
    if (allNumeric) {
      const allIntegers = values.every(v => Number.isInteger(parseFloat(v)));
      decimals = allIntegers ? 0 : 2;
    }
    const isPercent = allNumeric && PERCENT_KEY_RE.test(key);
    const isStat = allNumeric && STATS_KEY_RE.test(key);
    return {
      key,
      // Semantic type (isIdLike/allNumeric/isMoney/isPercent) is always decided
      // from the underlying English column key, regardless of label language —
      // so formatting stays correct even when the label is translated below.
      label: prettifyLabel(key, hebrew, schema),
      decimals,                                    // null = plain text / identifier column
      isMoney: allNumeric && !isPercent && !isStat && isMoneyKey(key),
      isPercent,
    };
  });
}

function formatCellValue(value, col) {
  if (value == null || value === '') return '';
  // pg returns DATE/TIMESTAMP columns as native JS Date objects — String(date)
  // produces a locale-dependent monstrosity like "Fri Jan 01 1988 00:00:00
  // GMT+0100 (Central European Standard Time)". Always render as YYYY-MM-DD.
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (col.decimals != null) {
    const n = parseFloat(value);
    if (!isNaN(n)) {
      const formatted = n.toLocaleString('en-US', {
        minimumFractionDigits: col.decimals,
        maximumFractionDigits: col.decimals,
      });
      if (col.isPercent) return formatted + '%';
      return col.isMoney ? '₪' + formatted : formatted;
    }
  }
  return String(value);
}

function buildMarkdownTable(displayColumns, rows, limit = PREVIEW_ROW_LIMIT) {
  const slice = rows.slice(0, limit);
  const header = '| ' + displayColumns.map(c => c.label).join(' | ') + ' |';
  const sep = '| ' + displayColumns.map(() => '---').join(' | ') + ' |';
  const body = slice.map(
    r => '| ' + displayColumns.map(c => formatCellValue(r[c.key], c)).join(' | ') + ' |'
  );
  return [header, sep, ...body].join('\n');
}

function buildNumericTotalsText(displayColumns, rows) {
  const numericCols = displayColumns.filter(c => c.decimals != null).slice(0, 5);
  if (!numericCols.length) return '';
  let out = '\nNumeric totals across all ' + rows.length + ' rows:\n';
  for (const col of numericCols) {
    const vals = rows.map(r => parseFloat(r[col.key])).filter(v => !isNaN(v));
    if (vals.length > 0) {
      const sum = vals.reduce((a, b) => a + b, 0);
      out += '- ' + col.label + ': Sum=' + sum.toLocaleString('en-US') + ', Avg=' + (sum / vals.length).toFixed(2) + '\n';
    }
  }
  return out;
}

/**
 * Build the full tool-result payload a BI crew hands back to its talker model,
 * given the raw output of DataQueryService#queryByQuestion. Generic across all
 * BI agents — do not fork per-schema copies of this logic.
 *
 * @param {Object} params
 * @param {string} params.question
 * @param {string|null} params.tableTitle
 * @param {string} params.schema - customer schema name (e.g. 'hypertoy') — lets the
 *   client re-run `sql` against the right DB when opening the popup later, since
 *   rows are never persisted (see server.js POST /api/data-query/rerun).
 * @param {Object} params.result - { sql, explanation, confidence, rowCount, data, columns }
 * @returns {Object} tool-result payload (success case only — caller still handles result.error/result.timeout)
 */
function buildFetchResult({ question, tableTitle, schema, result }) {
  // Capability-gate refusal (Stage 2): the dataset's manifest declares the
  // asked dimension absent, so no SQL was generated at all. Return a
  // structured instruction instead of a "No data found" — the difference
  // between "we hold no such records" (false) and "this data does not carry
  // that dimension" (true) is the whole point of the gate.
  if (result.refused && result.refusal) {
    const r = result.refusal;
    return {
      success: false,
      refused: true,
      question,
      schema,
      rowCount: 0,
      summary: `CANNOT ANSWER — the "${r.dimension}" dimension does not exist in this dataset. `
        + `Reason: ${r.reason} `
        + (r.roadmap ? `What would unlock it: ${r.roadmap} ` : '')
        + (r.alternatives ? `Offer the user these instead: ${r.alternatives}. ` : '')
        + `Tell the user this plainly in their language. Do NOT attempt another data fetch for the same dimension — `
        + `no rephrasing will make the data exist.`,
    };
  }

  const data = result.data || [];
  const rowCount = result.rowCount ?? data.length;
  // The user's own message decides the header language. `question` is often
  // the model's English paraphrase, and `table_title` came back in Hebrew for
  // an English question (2026-12-28), so both are only the fallback outside a
  // chat turn (scripts, reports).
  const userMessage = requestContext.get()?.userMessage;
  const hebrew = userMessage
    ? writesHebrew(userMessage)
    : (isHebrewText(tableTitle) || isHebrewText(question));

  let summary;
  let displayColumns = [];
  let hasViewer = false;

  if (rowCount === 0) {
    // "No data found" is the right answer only when the data really is
    // absent. When the query filtered on a column that is empty for the rows
    // in question, the filter could never have matched — saying "no data"
    // there tells the user something false about their business.
    summary = result.emptyReason
      ? 'No rows came back, and the reason is structural, not a business fact: ' + result.emptyReason.message
        + ' Tell the user this is a gap in the recorded data — do NOT say the business has no such records.'
      : 'No data found.';
  } else {
    displayColumns = buildDisplayColumns(result.columns, data, hebrew, schema);
    const previewTable = buildMarkdownTable(displayColumns, data, PREVIEW_ROW_LIMIT);
    hasViewer = rowCount > PREVIEW_ROW_LIMIT;

    if (!hasViewer) {
      summary = 'Found ' + rowCount + ' record' + (rowCount === 1 ? '' : 's') + '. Below is the COMPLETE '
        + 'result, ALREADY formatted as a markdown table (correct columns, order, labels, number formatting). '
        + 'Paste it into your reply EXACTLY as given — do not retype, reorder, retranslate, reformat, or add '
        + 'any row of your own (including a "..." or "more rows" row — there are none, this table is already '
        + 'complete). For pure aggregate/summary questions you may skip the table and just give the numbers.\n\n'
        + previewTable + '\n';
    } else {
      summary = 'Found ' + rowCount + ' records. Below is a formatted PREVIEW of the first ' + PREVIEW_ROW_LIMIT
        + ' rows, ALREADY formatted as a markdown table (correct columns, order, labels, number formatting). '
        + 'Paste it into your reply EXACTLY as given — do not retype, reorder, retranslate, reformat, or append '
        + 'any row of your own to the table (including a "..." row to signal truncation) — end the table at the '
        + 'last real row. State the truncation in your own sentence AFTER the table instead: tell the user the '
        + 'complete ' + rowCount + '-row set is available to view/export below (every row is included there, it '
        + 'is not truncated). For pure aggregate/summary questions you may skip the table and just give the '
        + 'numbers.\n\n' + previewTable + '\n';
    }
    summary += buildNumericTotalsText(displayColumns, data);

    // Reports have caveated partial periods for a while; chat did not, and
    // reported a store "down 87%" between a full month and a 4-day one. This
    // is a computed fact about the data (see period-coverage.service.js), not
    // a judgement call, so it is stated to the model as a requirement.
    if (result.coverage?.partial) {
      summary += '\n\nIMPORTANT — INCOMPLETE PERIOD. ' + result.coverage.note
        + ' You MUST say this in your reply, in the user\'s language, wherever you quote a figure for '
        + result.coverage.period + '. Do NOT present a change into that period as growth or decline —'
        + ' a ' + result.coverage.daysCovered + '-day period cannot be compared with a full month.';
    }
  }

  // ── Stage-2 answer contract: annotations ALWAYS render ─────────────────
  // Deterministic facts computed by data-query.service._buildAnnotations
  // (basis, exclusions, partial last day, entity/scope mismatch, unresolved
  // vocabulary). They are embedded into `summary` — the text the talker model
  // quotes from — so a disclosure cannot be silently omitted; the model may
  // rephrase into the user's language but the fact is part of its source.
  // Datasets without a manifest never have `annotations` → output unchanged.
  if (result.annotations) {
    const a = result.annotations;
    const lines = [];
    if (a.basis && a.basis.fidelity !== 'exact') {
      lines.push(`Money figures are ESTIMATES: ${a.basis.detail}.`
        + (a.basis.knownDelta ? ` Measured gap vs the client's own reports: ${a.basis.knownDelta}.` : ''));
    }
    if (a.exclusions) lines.push(`Known exclusion: ${a.exclusions}.`);
    if (a.dataThrough) lines.push(`Data runs through ${a.dataThrough}.`);
    if (a.askedBeyondData?.partial) {
      lines.push(`THE ASKED PERIOD (${a.askedBeyondData.asked}) IS COVERED ONLY UP TO ${a.askedBeyondData.dataThrough}, the last loaded day. `
        + `Say in your first sentence that the figures run up to ${a.askedBeyondData.dataThrough}. `
        + `Do NOT say there is no data for the period — there is, up to that day.`);
    } else if (a.askedBeyondData) {
      lines.push(`THE ASKED PERIOD (${a.askedBeyondData.asked}) ENDS AFTER THE DATA DOES (${a.askedBeyondData.dataThrough}). `
        + `Your FIRST sentence must state plainly that there is no data for the asked period and that data ends ${a.askedBeyondData.dataThrough}. `
        + `Do not present older figures as if they answered the asked period.`);
    }
    if (a.suggestedRequests && a.suggestedRequests.length) {
      lines.push('Offer the user ONLY these follow-ups (they are guaranteed to have data — do NOT invent other suggestions): '
        + a.suggestedRequests.map(s => s.hint).join('; ') + '.');
    }
    if (a.partialLastDay) {
      lines.push(`The last day (${a.partialLastDay.date}) appears PARTIAL — ${a.partialLastDay.pctOfNormal}% of its normal volume `
        + `(${a.partialLastDay.volume} vs a typical ${a.partialLastDay.medianVolume}). Say this wherever you quote that day, `
        + `and NEVER use it silently in a trend or day-vs-day comparison — exclude it or label it partial.`);
    }
    if (a.entityMismatch) {
      lines.push(`ENTITY CHECK FAILED: the user asked about "${a.entityMismatch.asked}" but this result groups by `
        + `${a.entityMismatch.delivered}. Either re-fetch grouped by the asked entity, or state explicitly that the `
        + `breakdown shown is NOT the one requested.`);
    }
    if (a.scopeAdded) {
      lines.push(`SCOPE WAS NARROWED: the user did not name a period, but this result is filtered to ${a.scopeAdded.detail}. `
        + `State the period explicitly in your reply.`);
    }
    if (a.unresolvedTerms) {
      for (const t of a.unresolvedTerms) {
        lines.push(`The user's term "${t.terms[0]}" has NO counterpart in this data: ${t.detail}`);
      }
    }
    if (lines.length) {
      summary += '\n\nDATA CONTRACT — you MUST convey each point below in your reply, in the user\'s language '
        + '(rephrase freely, omit nothing):\n- ' + lines.join('\n- ');
    }
  }

  // Stage 3, A4a (manifest-gated): direct answers first. Applies to every
  // manifest dataset's fetch results — presentation, not semantics.
  if (result.manifestActive) {
    summary += '\n\nPRESENTATION: begin your reply with ONE direct sentence answering the question '
      + '(the key figure or fact) BEFORE any table, breakdown, or caveat detail.';
  }

  // Decided from the user's own message, so it cannot drift with the data:
  // the real-estate chat answered an English question in Hebrew (2026-12-28).
  // It only mirrors the message — naming a language as "the clients' main
  // one" made English questions come back in Hebrew (see CLAUDE.md).
  if (userMessage) {
    const language = hebrew ? 'Hebrew' : 'the language of the user\'s message (not Hebrew)';
    summary += `\n\nREPLY LANGUAGE: write every sentence of your reply in ${language} — mirror the user's message. `
      + 'Hebrew in the data (names, statuses, sources) says nothing about the reply language; data values and ₪ stay as they are.';
  }

  return {
    success: true,
    question,
    tableTitle: tableTitle || null,
    schema,
    sql: result.sql,
    explanation: result.explanation,
    confidence: result.confidence,
    rowCount,
    annotations: result.annotations || null,
    // IMPORTANT: this object is JSON.stringified verbatim into the talker
    // model's context (see llm.openai.js — the tool handler's full return
    // value becomes the tool_result content, with no cap of its own).
    // `summary` above already contains the preview table AND the numeric
    // totals computed from the COMPLETE `data`, so the model doesn't need the
    // raw rows at all — only a small slice is kept here as a safety net.
    //
    // The COMPLETE set is NOT carried on this object at all (unlike an
    // earlier version of this code) — it is sent to the client live over SSE
    // when the step is created (see server.js), but never written to the
    // thinking_steps DB row. Popups opened later (after a page reload) re-run
    // `sql` against `schema` via POST /api/data-query/rerun instead. This
    // keeps a data_table step's persisted footprint tiny regardless of
    // whether the underlying result was 25 rows or 500,000.
    data: data.slice(0, PREVIEW_ROW_LIMIT),
    columns: result.columns,
    displayColumns,
    hasViewer,
    summary,
    _fullData: data,
  };
}

module.exports = {
  PREVIEW_ROW_LIMIT,
  isHebrewText,
  prettifyLabel,
  buildDisplayColumns,
  formatCellValue,
  buildMarkdownTable,
  buildNumericTotalsText,
  buildFetchResult,
};
