/**
 * ביגוד (Bigud) reload — two-phase zero-downtime reload.
 * Mirrors reload-superhist.js / reload-hypertoy.js exactly.
 *
 * Phase 1 — loadBigud(targetSchema, emitLog):
 *   Scan GCS → read CSV headers → create tables → COPY data
 * Phase 2 — indexBigud(targetSchema, emitLog):
 *   Drop the customer-name columns → indexes → materialized views.
 *   DataReloadService handles the atomic schema swap.
 *
 * THE CLIENT. A clothing retail chain (task #118 calls it ביגוד, "clothing"):
 * ~55 stores, underwear / kids / school / women / men / accessories. The data
 * comes from Reut's Qlik model ראשי ("main"), the first of three models; the
 * club (מועדון) and finance (פיננסי) models are separate agents, later.
 *
 * WHAT THE DELIVERY CONTAINS (profiled 2026-12-08, Facts 10.9 GB):
 *   28.8M Facts rows, 2024-01-01 to 2026-12-07, one wide Qlik fact that mixes
 *   record kinds like hypertoy / thestock (Reut builds all three). Only sales
 *   and inventory carry record_type; the rest are told apart by which columns
 *   are set (services/schema-rules/bigud.rules.js RULE 1):
 *     28.0M sales lines (record_type 'מכירות', dated)
 *     321K  inventory snapshot (record_type 'מלאי', undated)
 *     204K  item orders, retail channel (sales_channel set, undated)
 *     153K  main-warehouse stock, each item's rows repeated on every store code
 *           (the rules send stock questions to products.main_warehouse_balance)
 *     112K  min / max stock levels per store x item (undated)
 *     7.8K  purchase orders (purchase_order set, dated)
 *     2.2K  store targets (line_type 'יעדים', 1st of the month)
 *     352   Qlik link rows (item_code '0_0'), no measures
 *   48.5K items, 56 selling store codes.
 *
 * IMPORT WINDOW. Reut (2026-12-08): load the last two years only. That is the
 * standard per-schema window — bigud_import_months = 24 in the Data Loader
 * Configuration tab, counted back from the latest date in the file. Rows with
 * no date (inventory snapshots, purchase orders) are always kept by the loader.
 * Only facts.transaction_date and calendar.date are typed DATE: the window
 * drops a row when ANY of its DATE columns is older than the cutoff, so every
 * other date column (item entry dates from 1988, warehouse opening dates,
 * club start/end) stays TEXT or whole dimension rows would vanish.
 *
 * PRIVACY. Reut agreed (2026-12-08) that no personal details are loaded. The
 * club-member and birthday files are not in FILE_TO_TABLE, and the two
 * customer-NAME columns of Facts are dropped at Phase 2 (create-bigud-indexes.js),
 * the same way superhist drops columns it must not keep. The customer CODE
 * stays, so "how many customers / members bought" is answerable; "who" is not.
 *
 * Files delivered but NOT loaded, by omission from FILE_TO_TABLE:
 *   Havrei_Moadon (club members — names, phones, ID numbers, addresses),
 *   BirthDay and Shnat_I_Mimush (birthday-coupon history per customer) —
 *     personal data, and they belong to the club model anyway.
 *   _Expressions, Facts1, Facts2, INLFED, joinTytle, MadadMoadon, Meafyen*,
 *   Medad*, Mefyen*, Memad_Zman, Parit_Kashur, Sal_Mechira, Show_As —
 *     QlikSense's own dashboard metadata (field pickers and formula strings).
 *   Doch_Yomi, Tkufot, Taarichim_Hashvaa, SameStore — Qlik date helpers
 *     ("today / yesterday", comparison calendars); SameStore is empty.
 *   Hazmanot_Lakoach, Hazmanot_On_Line — item-code lists for a Qlik filter.
 *   Yemei_Mlay_Makor_Parit, Yemei_Mlay_Yaad_Parit — the inputs of a Qlik
 *     stock-transfer screen (daily sales rate and stock days per item x store);
 *     the same stock is in the Facts inventory lines.
 */

require('dotenv').config();
const gcsService = require('../services/gcs.service');
const { getPool } = require('../services/db.zer4u');
const { buildColumnLookup } = require('./column-aliases-bigud');
const { createSchema } = require('./create-bigud-schema');
const { loadAllCSVFiles } = require('./load-csv-to-db-copy');
const { createIndexes } = require('./create-bigud-indexes');
const { createMVs } = require('./create-bigud-mvs');
const { getGcsFolder } = require('../services/gcs-folder.service');

const GCS_FOLDER_DEFAULT = 'bigud/';

/**
 * The delivered basenames carry the client prefix "ביגוד-" exactly as Qlik
 * exported them. Written verbatim; an upload whose name differs by so much as
 * a space is silently skipped.
 */
const FILE_TO_TABLE = {
  'ביגוד-Facts_CSV.csv': 'facts',
  'ביגוד-Pritim_CSV.csv': 'products',
  'ביגוד-Snifim_CSV.csv': 'stores',
  'ביגוד-Machsanim_CSV.csv': 'warehouses',
  'ביגוד-Taarichim_CSV.csv': 'calendar',
  'ביגוד-Mivtzaim_Pritim_CSV.csv': 'item_promotions',
  // Deliberately NOT loaded: see the header comment.
};

function formatBytes(bytes) {
  const size = parseInt(bytes);
  if (!size || isNaN(size)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(size) / Math.log(k));
  return (size / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i];
}

async function buildSchemasFromHeaders(gcsFiles, emitLog) {
  const schemas = [];
  for (let i = 0; i < gcsFiles.length; i++) {
    const file = gcsFiles[i];
    const tableName = FILE_TO_TABLE[file.basename];
    if (!tableName) continue;

    try {
      const headers = await gcsService.getCSVHeaders(file.name);
      const lookup = buildColumnLookup(tableName);

      // Two CSV headers must never claim one column: the CREATE TABLE would
      // name it twice and the import would die on a syntax error. The first
      // wins and the second keeps its raw header.
      const claimed = new Set();
      const columns = headers.map(h => {
        const csvName = h.replace(/^﻿/, '').trim();
        const def = lookup.get(csvName);
        if (def && !claimed.has(def.dbName)) {
          claimed.add(def.dbName);
          return { csvName, name: def.dbName, type: def.type, format: def.format };
        }
        if (def) {
          emitLog('scanning', `${file.basename}: '${csvName}' also maps to ${def.dbName}, which is already taken — keeping the raw header`);
        }
        return { csvName, name: csvName, type: def ? def.type : 'TEXT' };
      });

      // An unmapped header is not fatal — it lands as TEXT under its own name —
      // but it is how a renamed column goes unnoticed until a query fails, so
      // it is said out loud at load time.
      const unmapped = columns.filter(c => !lookup.get(c.csvName)).map(c => c.csvName);
      if (unmapped.length) {
        emitLog('scanning', `${file.basename}: ${unmapped.length} unmapped header(s) — ${unmapped.slice(0, 6).join(', ')}${unmapped.length > 6 ? '…' : ''}`);
      }

      schemas.push({ fileName: file.basename, filePath: file.name, fileSize: file.size, tableName, columns });
      emitLog('scanning', `[${i + 1}/${gcsFiles.length}] ${file.basename}: ${headers.length} columns`, {
        filesCompleted: i + 1,
        totalFiles: gcsFiles.length,
      });
    } catch (err) {
      emitLog('scanning', `[${i + 1}/${gcsFiles.length}] ${file.basename}: header read failed — ${err.message}`);
      schemas.push({ fileName: file.basename, filePath: file.name, fileSize: file.size, tableName, error: err.message });
    }
  }
  return schemas;
}

// ── Phase 1: Import ───────────────────────────────────────────────────────────

async function loadBigud(targetSchema, emitLog, options = {}) {
  let filesLoaded = 0;
  let totalRows = 0;
  const fileResults = [];

  // Import window: keep only the last N months of dated data. 0 = load all.
  // Comes from DataReloadService (DB override `bigud_import_months` / UI);
  // env fallback (BIGUD_IMPORT_MONTHS) is for direct CLI runs.
  const importMonths = options.importMonths != null
    ? options.importMonths
    : (parseInt(process.env.BIGUD_IMPORT_MONTHS || '0', 10) || 0);
  if (importMonths > 0) {
    emitLog('scanning', `Import window: keeping last ${importMonths} month(s) of data (relative to latest date)`);
  } else {
    emitLog('scanning', 'Import window: loading all available data (no date filter)');
  }

  emitLog('scanning', 'Listing CSV files from GCS...');
  const gcsFiles = await gcsService.listCSVFiles(await getGcsFolder('bigud', GCS_FOLDER_DEFAULT));
  const validFiles = gcsFiles.filter(f => FILE_TO_TABLE[f.basename]);
  emitLog('scanning', `Found ${validFiles.length} of ${Object.keys(FILE_TO_TABLE).length} expected CSV files — reading headers...`);

  if (validFiles.length === 0) {
    emitLog('scanning', 'No mapped CSV files found — check the folder and the exact basenames in FILE_TO_TABLE.');
    return { totalFiles: 0, filesLoaded: 0, totalRows: 0, fileResults: [], qualityReport: {} };
  }

  const missing = Object.keys(FILE_TO_TABLE).filter(b => !validFiles.some(f => f.basename === b));
  if (missing.length) {
    emitLog('scanning', `Expected but not delivered: ${missing.join(', ')}`);
  }

  const schemas = await buildSchemasFromHeaders(validFiles, emitLog);
  const totalFiles = schemas.length;
  const totalSize = schemas.reduce((sum, s) => sum + parseInt(s.fileSize || 0), 0);
  emitLog('scanning', `Schema ready: ${totalFiles} tables (${formatBytes(totalSize)})`, { totalFiles });

  emitLog('creating_schema', `Creating tables in ${targetSchema}...`);
  await createSchema(targetSchema, schemas);
  emitLog('creating_schema', `Tables created in ${targetSchema}`);

  emitLog('loading_data', `Starting data load into ${targetSchema}...`);

  const onProgress = (event) => {
    if (event.type === 'file_scan') {
      emitLog('loading_data', `Scanning ${event.file} for latest date (import window)...`, {
        file: event.file, totalFiles, filesCompleted: filesLoaded,
      });
    } else if (event.type === 'file_start') {
      emitLog('loading_data', `Loading ${event.file}...`, {
        file: event.file, totalFiles, filesCompleted: filesLoaded,
      });
    } else if (event.type === 'file_progress') {
      const msg = event.finalizing
        ? `${event.file}: ${event.rowsLoaded.toLocaleString()} rows — waiting for PostgreSQL commit${event.finalizingSec > 0 ? ` (${event.finalizingSec}s)` : ''}...`
        : `${event.file}: ${event.rowsLoaded.toLocaleString()} rows so far...`;
      emitLog('loading_data', msg, {
        file: event.file, rowsLoaded: event.rowsLoaded, totalFiles, filesCompleted: filesLoaded, progressOnly: true,
      });
    } else if (event.type === 'file_complete') {
      filesLoaded++;
      totalRows += event.rows;
      fileResults.push({ file: event.file, status: 'loaded', rows: event.rows, durationMs: event.durationMs });
      emitLog('loading_data', `Loaded ${event.file}: ${event.rows.toLocaleString()} rows`, {
        file: event.file, rows: event.rows, totalFiles, filesCompleted: filesLoaded,
      });
    } else if (event.type === 'file_error') {
      if (!event.retrying) {
        filesLoaded++;
        fileResults.push({ file: event.file, status: 'error', error: event.error });
      }
      emitLog('loading_data', `Error loading ${event.file}: ${event.error}`, {
        file: event.file, totalFiles, filesCompleted: filesLoaded,
      });
    }
  };

  const { qualityReport, skippedReport } = await loadAllCSVFiles(targetSchema, onProgress, schemas, { importMonths }) || {};

  if (importMonths > 0) {
    const totalSkipped = Object.values(skippedReport || {}).reduce((s, n) => s + n, 0);
    if (totalSkipped > 0) {
      const detail = Object.entries(skippedReport)
        .map(([file, n]) => `${file}: ${n.toLocaleString()}`).join(', ');
      emitLog('loading_data', `Date filter: skipped ${totalSkipped.toLocaleString()} rows older than the ${importMonths}-month window (${detail})`);
    } else {
      emitLog('loading_data', `Date filter active (${importMonths} months) but no rows fell outside the window`);
    }
  }

  const tablesWithIssues = Object.keys(qualityReport || {}).length;
  if (tablesWithIssues > 0) {
    const totalNullified = Object.values(qualityReport).reduce((sum, cols) =>
      sum + Object.values(cols).reduce((s, c) => s + c.nullified, 0), 0);
    emitLog('data_quality', `Type conversion: ${totalNullified} values nullified across ${tablesWithIssues} table(s)`, { qualityReport });
  } else {
    emitLog('data_quality', 'Type conversion: all values loaded cleanly');
  }

  emitLog('loading_data', `Data load complete: ${filesLoaded}/${totalFiles} files, ${totalRows.toLocaleString()} rows`);
  return { totalFiles, filesLoaded, totalRows, fileResults, qualityReport: qualityReport || {} };
}

// ── Phase 2: Indexing ─────────────────────────────────────────────────────────

async function indexBigud(targetSchema, emitLog) {
  emitLog('creating_indexes', `Creating indexes on ${targetSchema}...`);
  await createIndexes(targetSchema, emitLog);
  emitLog('creating_indexes', 'Indexes created');

  emitLog('creating_views', `Creating materialized views on ${targetSchema}...`);
  await createMVs(targetSchema, emitLog);
  emitLog('creating_views', 'Materialized views ready');
}

// ── Data info ─────────────────────────────────────────────────────────────────

async function getBigudDataInfo() {
  const pool = getPool();
  try {
    // DAY precision, not month: a bare 'YYYY-MM' is read by Insights as that
    // month's LAST day and makes every "recent window" question include empty
    // days. Sales lines only — targets are dated to the first of the month.
    const result = await pool.query(
      `SELECT TO_CHAR(MAX("transaction_date"), 'YYYY-MM-DD') AS last_date
         FROM bigud.facts
        WHERE "record_type" = 'מכירות' AND "transaction_date" IS NOT NULL`
    );
    return result.rows[0]?.last_date || null;
  } catch {
    return null;
  }
}

module.exports = { loadBigud, indexBigud, getBigudDataInfo, FILE_TO_TABLE };
