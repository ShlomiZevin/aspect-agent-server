/**
 * ZolStock store inventory from Reut's entries/exits files (tasks #106 / #107)
 *
 * Reut delivers two CSVs (renamed 2026-12-06, before that they were
 * CustomerOrdersCreativeMaterials.csv / SalesCreativeMaterials.csv and held
 * only items of family type "יצירה"; the new ones hold ~11K items):
 *   - InStock.csv - closed customer orders, i.e. the ENTRIES into a store's
 *     stock. Headers:
 *       מספר לקוח פריוריטי, מק"ט, LINE_KEY, תאריך, כמות כניסה למלאי, מספר פריט, מספר חנות
 *   - Sales.csv - sales, i.e. the EXITS (negative quantity = a return).
 *     Headers:
 *       מספר לקוח פריוריטי, מק"ט, מספר חנות, מספר פריט, כמות שנמכרה, תאריך,
 *       תאריך כניסה ראשונה למלאי חנות, תאריך כניסה ראשונה למחסן
 * Dates are dd/mm/yyyy. Columns are looked up by header name, so their order
 * does not matter; the first-entry dates in Sales.csv are not used.
 *
 * Stock per (store, item) is plain running math: entries minus exits.
 * Decisions agreed with Shlomi (2026-10-12/13):
 *   - There is no opening stock. Every (store, item) starts at 0 on
 *     COUNT_FROM (Itzik: count from 2024). Rows dated earlier are ignored.
 *   - Negative stock is kept as-is, never clamped to 0 - it shows where
 *     entries are missing from the source.
 *   - Lines with no store or no item number cannot be attributed and are
 *     skipped (counted in the stats).
 *   - Output: one row per day per store per item, from OUTPUT_FROM to the last
 *     date found in either file. Only pairs that ever moved are emitted; a pair
 *     starts on its first movement if that is after OUTPUT_FROM.
 *   - Reut also asked (2026-10-13) for the item's מק"ט and the store's
 *     Priority customer number. Both files carry them; each item has exactly
 *     one מק"ט and each store exactly one customer (checked 2026-12-07).
 *     Appended at the end so the first four columns keep their order.
 *
 * Size: Sales.csv is ~15M lines / ~740 MB and the nightly run shares a 2 GiB
 * instance with live chat, so both files are read as streams, line by line,
 * and every movement is kept in typed arrays (~14 bytes each) rather than
 * per-pair Maps.
 */

const readline = require('readline');

const COUNT_FROM = '2024-01-01';
const OUTPUT_FROM = '2025-01-01';

const SHARED_COLS = {
  date: 'תאריך', item: 'מספר פריט', store: 'מספר חנות',
  sku: 'מק"ט', customer: 'מספר לקוח פריוריטי',
};
const ENTRY_COLS = { ...SHARED_COLS, qty: 'כמות כניסה למלאי' };
const EXIT_COLS = { ...SHARED_COLS, qty: 'כמות שנמכרה' };

// Output headers mirror the names Reut already uses in her own files
// (מק"ט quoted the way her export quotes it).
const OUTPUT_HEADER = 'מספר פריט,תאריך,מספר חנות,כמות במלאי,"מק""ט",מספר לקוח פריוריטי';

/** Quotes a CSV cell only when it needs it. */
function csvCell(v) {
  if (!v) return '';
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

const DAY_MS = 86400000;

/** dd/mm/yyyy -> day number (UTC days since epoch), or null. */
function parseDay(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (!m) return null;
  return Date.UTC(+m[3], +m[2] - 1, +m[1]) / DAY_MS;
}

function isoToDay(iso) {
  return Date.parse(iso + 'T00:00:00Z') / DAY_MS;
}

/** day number -> dd/mm/yyyy, the format of the source files. */
function formatDay(day) {
  const d = new Date(day * DAY_MS);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${d.getUTCFullYear()}`;
}

/**
 * Calls onRow({date, qty, item, store, sku, customer}) per data line of a
 * readable stream. Both files are simple CSVs except one quoted header
 * (מק"ט), so a comma split is safe for the data rows; header cells are
 * unquoted for lookup.
 */
async function forEachCsvRow(input, cols, label, onRow) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  // readline does not reject on a source error - catch it here, or a broken
  // download would look like a short file.
  let failed = null;
  input.on('error', err => { failed = err; rl.close(); });

  let idx = null;
  try {
    for await (const raw of rl) {
      if (!idx) {
        const header = raw.replace(/^﻿/, '').split(',')
          .map(h => h.replace(/^"|"$/g, '').replace(/""/g, '"').trim());
        idx = {};
        for (const [key, name] of Object.entries(cols)) {
          idx[key] = header.indexOf(name);
          if (idx[key] < 0) throw new Error(`${label}: column "${name}" not found in header: ${header.join(' | ')}`);
        }
        continue;
      }
      if (!raw) continue;
      const c = raw.split(',');
      const row = {};
      for (const key in idx) row[key] = c[idx[key]];
      onRow(row);
    }
  } finally {
    input.destroy();
  }
  if (failed) throw failed;
  if (!idx) throw new Error(`${label}: empty file`);
}

const CHUNK_BITS = 20;
const CHUNK = 1 << CHUNK_BITS;
const CHUNK_MASK = CHUNK - 1;

/**
 * Append-only movement list: pair id, day (offset from COUNT_FROM) and qty,
 * in fixed-size typed-array chunks so growing never copies.
 */
class Movements {
  constructor() { this.pairs = []; this.days = []; this.qtys = []; this.length = 0; }

  push(pair, day, qty) {
    const c = this.length >>> CHUNK_BITS;
    const i = this.length & CHUNK_MASK;
    if (i === 0) {
      this.pairs.push(new Uint32Array(CHUNK));
      this.days.push(new Uint16Array(CHUNK));
      this.qtys.push(new Float64Array(CHUNK));
    }
    this.pairs[c][i] = pair;
    this.days[c][i] = day;
    this.qtys[c][i] = qty;
    this.length++;
  }

  pair(n) { return this.pairs[n >>> CHUNK_BITS][n & CHUNK_MASK]; }
  day(n) { return this.days[n >>> CHUNK_BITS][n & CHUNK_MASK]; }
  qty(n) { return this.qtys[n >>> CHUNK_BITS][n & CHUNK_MASK]; }
}

/**
 * Reads both files into one movement list.
 * @param {() => import('stream').Readable|Promise<import('stream').Readable>} openEntries - InStock.csv
 * @param {() => import('stream').Readable|Promise<import('stream').Readable>} openExits   - Sales.csv
 * Opened one after the other, so the second download does not sit buffered
 * while the first is parsed.
 */
async function buildMovements(openEntries, openExits) {
  const countFrom = isoToDay(COUNT_FROM);
  const keys = [];               // pair id -> "store|item"
  const pairIds = new Map();     // "store|item" -> pair id
  const moves = new Movements();
  const stats = {
    entryRows: 0, exitRows: 0,
    skippedNoStore: 0, skippedNoItem: 0, skippedBadRow: 0, skippedBeforeCountFrom: 0,
    lastDay: -Infinity,
  };
  // Descriptive columns, taken from every line that carries them - they
  // describe the item / store, so a line skipped as a movement still counts.
  const skuByItem = new Map();
  const customerByStore = new Map();

  const add = (row, sign, kind) => {
    stats[kind]++;
    if (row.item && row.sku && !skuByItem.has(row.item)) skuByItem.set(row.item, row.sku);
    if (row.store && row.customer && !customerByStore.has(row.store)) customerByStore.set(row.store, row.customer);
    if (!row.store) { stats.skippedNoStore++; return; }
    if (!row.item) { stats.skippedNoItem++; return; }
    const day = parseDay(row.date);
    const qty = Number(row.qty);
    if (day === null || row.qty === '' || !Number.isFinite(qty)) { stats.skippedBadRow++; return; }
    if (day > stats.lastDay) stats.lastDay = day;
    if (day < countFrom) { stats.skippedBeforeCountFrom++; return; }
    const key = `${row.store}|${row.item}`;
    let id = pairIds.get(key);
    if (id === undefined) { id = keys.length; keys.push(key); pairIds.set(key, id); }
    moves.push(id, day - countFrom, sign * qty);
  };

  await forEachCsvRow(await openEntries(), ENTRY_COLS, 'entries file', r => add(r, +1, 'entryRows'));
  await forEachCsvRow(await openExits(), EXIT_COLS, 'exits file', r => add(r, -1, 'exitRows'));

  return { keys, moves, stats, skuByItem, customerByStore };
}

/**
 * Streams the daily stock table as CSV lines through `write(chunk)`.
 * `write` may return a Promise (e.g. waiting for 'drain'); it is awaited.
 * Takes the same two openers as buildMovements.
 * @returns {Promise<Object>} stats incl. rows written and negative-stock counts
 */
async function writeDailyStock(openEntries, openExits, write) {
  const { keys, moves, stats, skuByItem, customerByStore } = await buildMovements(openEntries, openExits);
  const countFrom = isoToDay(COUNT_FROM);
  const outputFrom = isoToDay(OUTPUT_FROM) - countFrom;
  const lastDay = stats.lastDay - countFrom;
  const pairCount = keys.length;

  // Group movement indexes by pair (counting sort), so each pair's movements
  // are read together without sorting 15M+ entries.
  const groupStart = new Uint32Array(pairCount + 1);
  for (let n = 0; n < moves.length; n++) groupStart[moves.pair(n) + 1]++;
  for (let p = 0; p < pairCount; p++) groupStart[p + 1] += groupStart[p];
  const cursor = groupStart.slice(0, pairCount);
  const byPair = new Uint32Array(moves.length);
  for (let n = 0; n < moves.length; n++) byPair[cursor[moves.pair(n)]++] = n;

  const storeNum = new Float64Array(pairCount);
  const itemNum = new Float64Array(pairCount);
  keys.forEach((k, p) => { const [s, i] = k.split('|'); storeNum[p] = +s; itemNum[p] = +i; });
  const order = Array.from({ length: pairCount }, (_, p) => p)
    .sort((a, b) => storeNum[a] - storeNum[b] || itemNum[a] - itemNum[b]);

  // Per-day net movement of the current pair; reset after each pair.
  const delta = new Float64Array(Math.max(0, lastDay + 1));
  const dayLabel = Array.from({ length: delta.length }, (_, d) => formatDay(countFrom + d));

  let rowsWritten = 0, pairsEndingNegative = 0, pairsWithoutSku = 0, pairsWithoutCustomer = 0;
  await write(OUTPUT_HEADER + '\n');
  let buf = [];
  for (const p of order) {
    const [store, item] = keys[p].split('|');
    let first = Infinity;
    for (let k = groupStart[p]; k < groupStart[p + 1]; k++) {
      const n = byPair[k];
      const d = moves.day(n);
      delta[d] += moves.qty(n);
      if (d < first) first = d;
    }

    // Balance carried into the output window from earlier movements.
    let balance = 0;
    const start = Math.max(outputFrom, first);
    for (let d = first; d < start; d++) balance += delta[d];
    const sku = csvCell(skuByItem.get(item));
    const customer = csvCell(customerByStore.get(store));
    if (!sku) pairsWithoutSku++;
    if (!customer) pairsWithoutCustomer++;

    for (let d = start; d <= lastDay; d++) {
      balance += delta[d];
      buf.push(`${item},${dayLabel[d]},${store},${balance},${sku},${customer}`);
      if (buf.length >= 50000) {
        rowsWritten += buf.length;
        await write(buf.join('\n') + '\n');
        buf = [];
        // Let chat requests on the same instance run between chunks.
        await new Promise(r => setImmediate(r));
      }
    }
    if (balance < 0) pairsEndingNegative++;
    for (let k = groupStart[p]; k < groupStart[p + 1]; k++) delta[moves.day(byPair[k])] = 0;
  }
  if (buf.length) { rowsWritten += buf.length; await write(buf.join('\n') + '\n'); }

  return {
    ...stats,
    lastDate: formatDay(stats.lastDay),
    countFrom: COUNT_FROM,
    outputFrom: OUTPUT_FROM,
    movements: moves.length,
    pairs: pairCount,
    pairsEndingNegative,
    pairsWithoutSku,
    pairsWithoutCustomer,
    rowsWritten,
  };
}

module.exports = { writeDailyStock, buildMovements, COUNT_FROM, OUTPUT_FROM, OUTPUT_HEADER };
