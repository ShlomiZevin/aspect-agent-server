/**
 * Column type and name definitions for עידן 2000 (Idan 2000) tables.
 * Same interface as column-aliases-bigud.js — exports buildColumnLookup(tableName).
 *
 * NOTE: gcsService.getCSVHeaders strips ALL `"` chars from headers, so
 * `ח"פ ספק` arrives as `חפ ספק`. Keys below match the parser's output.
 *
 * Only sales.sale_date and calendar.date are DATE (DD/MM/YYYY in the export).
 */

const COLUMN_MAP = {
  // ── sales (Mechirot) — one row per receipt line ─────────────────────────────
  sales: [
    { csvName: 'קוד זכיין סניף',           dbName: 'store_key',                   type: 'TEXT'    },
    { csvName: 'מזהה חשבונית',             dbName: 'invoice_id',                  type: 'TEXT'    },
    { csvName: 'מספר חשבונית',             dbName: 'invoice_number',              type: 'TEXT'    },
    { csvName: 'תאריך',                     dbName: 'sale_date',                   type: 'DATE'    },
    { csvName: 'שעה',                       dbName: 'hour',                        type: 'TEXT'    },
    { csvName: 'מוכרן',                     dbName: 'seller',                      type: 'TEXT'    },
    { csvName: 'לקוח',                      dbName: 'customer',                    type: 'TEXT'    },
    { csvName: 'קוד פריט',                 dbName: 'item_code',                   type: 'TEXT'    },
    { csvName: 'חפ ספק',                    dbName: 'supplier_id',                 type: 'TEXT'    },
    { csvName: 'ח"פ ספק',                    dbName: 'supplier_id',                 type: 'TEXT'    },
    { csvName: 'מבצע',                      dbName: 'promo',                       type: 'TEXT'    },
    { csvName: 'כמות שנמכרה',              dbName: 'qty_sold',                    type: 'NUMERIC' },
    { csvName: 'עלות המכר',                dbName: 'cogs',                        type: 'NUMERIC' },
    { csvName: 'רווח',                      dbName: 'profit',                      type: 'NUMERIC' },
    { csvName: 'מכירות ללא מעמ',           dbName: 'sales_ex_vat',                type: 'NUMERIC' },
    { csvName: 'מכירות כולל מעמ',          dbName: 'sales_inc_vat',               type: 'NUMERIC' },
    { csvName: '(ללא)',                     dbName: 'qlik_placeholder',            type: 'TEXT'    },
    { csvName: 'מספר קופה',                dbName: 'register_number',             type: 'TEXT'    },
  ],

  // ── products (Pritim) ───────────────────────────────────────────────────────
  products: [
    { csvName: 'קוד פריט',                 dbName: 'item_code',                   type: 'TEXT'    },
    { csvName: 'שם פריט',                  dbName: 'item_name',                   type: 'TEXT'    },
    { csvName: 'פריט',                      dbName: 'item_label',                  type: 'TEXT'    },
  ],

  // ── suppliers (Sapakim) ─────────────────────────────────────────────────────
  suppliers: [
    { csvName: 'חפ ספק',                    dbName: 'supplier_id',                 type: 'TEXT'    },
    { csvName: 'ח"פ ספק',                    dbName: 'supplier_id',                 type: 'TEXT'    },
    { csvName: 'שם ספק',                   dbName: 'supplier_name',               type: 'TEXT'    },
    { csvName: 'ספק',                       dbName: 'supplier_label',              type: 'TEXT'    },
  ],

  // ── stores (Zachyanim) ──────────────────────────────────────────────────────
  stores: [
    { csvName: 'קוד זכיין סניף',           dbName: 'store_key',                   type: 'TEXT'    },
    { csvName: 'קוד זכיין',                dbName: 'franchise_code',              type: 'TEXT'    },
    { csvName: 'סניף',                      dbName: 'store_name',                  type: 'TEXT'    },
    { csvName: 'קבוצה',                     dbName: 'store_group',                 type: 'TEXT'    },
    { csvName: 'קוד קופה',                 dbName: 'register_codes',              type: 'TEXT'    },
  ],

  // ── calendar (Dates) ────────────────────────────────────────────────────────
  calendar: [
    { csvName: 'תאריך',                     dbName: 'date',                        type: 'DATE'    },
    { csvName: 'שנה',                       dbName: 'year',                        type: 'TEXT'    },
    { csvName: 'חודש',                      dbName: 'month',                       type: 'TEXT'    },
    { csvName: 'שנה וחודש',                dbName: 'year_month',                  type: 'TEXT'    },
    { csvName: 'רבעון',                     dbName: 'quarter',                     type: 'TEXT'    },
    { csvName: 'שנה ורבעון',               dbName: 'year_quarter',                type: 'TEXT'    },
    { csvName: 'יום',                       dbName: 'day',                         type: 'TEXT'    },
    { csvName: 'יום בשבוע',                dbName: 'day_of_week',                 type: 'TEXT'    },
  ],
};

function buildColumnLookup(tableName) {
  const map = new Map();
  for (const col of COLUMN_MAP[tableName] || []) {
    map.set(col.csvName, { type: col.type, dbName: col.dbName, format: col.format });
  }
  return map;
}

module.exports = { buildColumnLookup, COLUMN_MAP };
