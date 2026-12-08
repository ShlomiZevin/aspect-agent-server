/**
 * Column type and name definitions for ביגוד (Bigud) tables.
 * Same interface as column-aliases-superhist.js — exports buildColumnLookup(tableName).
 *
 * NOTE: gcsService.getCSVHeaders strips ALL `"` chars from headers, so
 * `"סה""כ מחיר"` arrives as `סהכ מחיר`. Keys below match the parser's output.
 *
 * DATE typing is deliberate and narrow: only facts.transaction_date and
 * calendar.date are DATE. The import window (reload-bigud.js) drops a row when
 * ANY of its DATE columns is older than the cutoff, so a DATE-typed item entry
 * date (many are 01/01/1988) would delete those items from the catalogue, and a
 * DATE-typed warehouse opening date would delete the warehouse. They stay TEXT.
 */

const COLUMN_MAP = {
  // ── facts — one wide Qlik fact, four record kinds (see reload-bigud.js) ────
  facts: [
    // identifiers
    { csvName: 'קוד פריט',                 dbName: 'item_code',                   type: 'TEXT'    },
    { csvName: 'קוד מחסן',                 dbName: 'warehouse_code',              type: 'TEXT'    },
    { csvName: 'חנות',                      dbName: 'store_name',                  type: 'TEXT'    },
    { csvName: 'LineFact',                  dbName: 'line_id',                     type: 'TEXT'    },
    { csvName: 'סוג רשומה',                dbName: 'record_type',                 type: 'TEXT'    },
    { csvName: 'LineType',                  dbName: 'line_type',                   type: 'TEXT'    },
    { csvName: 'מקור נתונים',              dbName: 'data_source',                 type: 'TEXT'    },
    { csvName: 'מחסן/חנות',                dbName: 'location_kind',               type: 'TEXT'    },
    { csvName: 'ClassTemp',                 dbName: 'category',                    type: 'TEXT'    },

    // time
    { csvName: 'תאריך',                     dbName: 'transaction_date',            type: 'DATE'    },
    { csvName: 'שעה',                       dbName: 'hour',                        type: 'TEXT'    },
    { csvName: 'PeriodF',                   dbName: 'period',                      type: 'TEXT'    },

    // the receipt
    { csvName: 'מספר חשבונית',             dbName: 'invoice_number',              type: 'TEXT'    },
    { csvName: 'סוג חשבונית',              dbName: 'invoice_type',                type: 'TEXT'    },
    { csvName: 'שורת החזרה',               dbName: 'is_return_line',              type: 'TEXT'    },
    { csvName: 'החזרה מאונליין',           dbName: 'online_return',               type: 'TEXT'    },
    { csvName: 'מוכרן',                     dbName: 'seller',                      type: 'TEXT'    },
    { csvName: 'סוכן',                      dbName: 'agent',                       type: 'TEXT'    },
    { csvName: 'מטבע',                      dbName: 'currency',                    type: 'TEXT'    },

    // the customer. customer_name / customer_label are DROPPED at Phase 2
    // (create-bigud-indexes.js) — no personal details, agreed with Reut.
    { csvName: 'קוד לקוח',                 dbName: 'customer_code',               type: 'TEXT'    },
    { csvName: 'שם לקוח',                  dbName: 'customer_name',               type: 'TEXT'    },
    { csvName: 'לקוח',                      dbName: 'customer_label',              type: 'TEXT'    },
    { csvName: 'מזהה עסקה',                dbName: 'member_status',               type: 'TEXT'    },
    { csvName: 'Birthday_Key',              dbName: 'birthday_key',                type: 'TEXT'    },
    { csvName: 'סוג פריט מועדון',          dbName: 'club_item_type',              type: 'TEXT'    },
    { csvName: 'ClubStartDate',             dbName: 'club_start_date',             type: 'TEXT'    },
    { csvName: 'ClubEndDate',               dbName: 'club_end_date',               type: 'TEXT'    },
    { csvName: 'SameStore',                 dbName: 'same_store',                  type: 'TEXT'    },

    // sales measures (record_type = 'מכירות')
    { csvName: 'כמות שנמכרה',              dbName: 'qty_sold',                    type: 'NUMERIC' },
    { csvName: 'החזרות',                    dbName: 'qty_returned',                type: 'NUMERIC' },
    { csvName: 'מכירות ללא מעמ',           dbName: 'sales_ex_vat',                type: 'NUMERIC' },
    { csvName: 'מכירות כולל מעמ',          dbName: 'sales_inc_vat',               type: 'NUMERIC' },
    { csvName: 'עלות המכר',                dbName: 'cogs',                        type: 'NUMERIC' },
    { csvName: 'רווח',                      dbName: 'profit',                      type: 'NUMERIC' },

    // promotions and vouchers
    { csvName: 'קוד מבצע',                 dbName: 'promo_code',                  type: 'TEXT'    },
    { csvName: 'שם מבצע',                  dbName: 'promo_name',                  type: 'TEXT'    },
    { csvName: 'תאור סוג מבצע',            dbName: 'promo_type',                  type: 'TEXT'    },
    { csvName: 'קוד שובר',                 dbName: 'voucher_code',                type: 'TEXT'    },
    { csvName: 'שם שובר',                  dbName: 'voucher_name',                type: 'TEXT'    },

    // targets (line_type = 'יעדים')
    { csvName: 'סכום יעד',                 dbName: 'sales_target',                type: 'NUMERIC' },
    { csvName: 'כמות יעד',                 dbName: 'qty_target',                  type: 'NUMERIC' },
    { csvName: 'שעות תקן ליעד',            dbName: 'target_standard_hours',       type: 'NUMERIC' },
    { csvName: 'יעד גיוס חברי מועדון',     dbName: 'club_signup_target',          type: 'NUMERIC' },

    // inventory snapshots (record_type = 'מלאי')
    { csvName: 'InvMin',                    dbName: 'inv_min',                     type: 'NUMERIC' },
    { csvName: 'InvMax',                    dbName: 'inv_max',                     type: 'NUMERIC' },
    { csvName: 'איתור מחסן',               dbName: 'warehouse_location',          type: 'TEXT'    },
    { csvName: 'יתרת מלאי כל הערוצים',     dbName: 'inventory_balance_all_channels', type: 'NUMERIC' },
    { csvName: 'יתרת מלאי',                dbName: 'inventory_balance',           type: 'NUMERIC' },
    { csvName: 'ערך מלאי',                 dbName: 'inventory_value',             type: 'NUMERIC' },
    { csvName: 'מלאי במחסן ראשי',          dbName: 'main_warehouse_stock',        type: 'NUMERIC' },

    // customer orders (ערוץ מכר / הוזמן / הגיע / יתרה לאספקה)
    { csvName: 'ערוץ מכר',                 dbName: 'sales_channel',               type: 'TEXT'    },
    { csvName: 'כמות שהוזמנה',             dbName: 'qty_ordered',                 type: 'NUMERIC' },
    { csvName: 'הגיע בפועל',               dbName: 'qty_arrived',                 type: 'NUMERIC' },
    { csvName: 'יתרה לאספקה',              dbName: 'qty_outstanding',             type: 'NUMERIC' },

    // purchase orders (purchase_order set)
    { csvName: 'הזמנת רכש',                dbName: 'purchase_order',              type: 'TEXT'    },
    { csvName: 'סטטוס הזמנה',              dbName: 'order_status',                type: 'TEXT'    },
    { csvName: 'תאריך אספקה מבוקש',        dbName: 'requested_supply_date',       type: 'TEXT'    },
    { csvName: 'תאריך כניסה למלאי',        dbName: 'stock_entry_date',            type: 'TEXT'    },
    { csvName: 'תאריך הזמנה מבוקש',        dbName: 'requested_order_date',        type: 'TEXT'    },
    { csvName: 'תאריך הגעה מבוקש',         dbName: 'requested_arrival_date',      type: 'TEXT'    },
    { csvName: 'כמות',                      dbName: 'po_qty',                      type: 'NUMERIC' },
    { csvName: 'יתרה',                      dbName: 'po_balance',                  type: 'NUMERIC' },
    { csvName: 'מחיר ליחידה',              dbName: 'po_unit_price',               type: 'NUMERIC' },
    { csvName: 'מטבע המרה',                dbName: 'po_currency',                 type: 'TEXT'    },
    { csvName: 'יתרה - ערך',               dbName: 'po_balance_value',            type: 'NUMERIC' },
    { csvName: 'סהכ מחיר',                 dbName: 'po_total_price',              type: 'NUMERIC' },
    { csvName: 'פרטים',                     dbName: 'po_details',                  type: 'TEXT'    },
    { csvName: 'שנה מההזמנה',              dbName: 'order_year',                  type: 'TEXT'    },
    { csvName: 'עונה מההזמנה',             dbName: 'order_season',                type: 'TEXT'    },
    { csvName: 'שנה ועונה מההזמנה',        dbName: 'order_year_season',           type: 'TEXT'    },
    { csvName: 'עונה-קיץ/חורף',            dbName: 'order_season_summer_winter',  type: 'TEXT'    },

    // Qlik's "(none)" placeholder column — empty on every row; dropped at Phase 2.
    { csvName: '(ללא)',                     dbName: 'qlik_placeholder',            type: 'TEXT'    },
  ],

  // ── products (Pritim) ───────────────────────────────────────────────────────
  products: [
    { csvName: 'קוד פריט',                 dbName: 'item_code',                   type: 'TEXT'    },
    { csvName: 'שם פריט',                  dbName: 'item_name',                   type: 'TEXT'    },
    { csvName: 'SHEM_PARIT',                dbName: 'item_name_short',             type: 'TEXT'    },
    { csvName: 'קוד ושם פריט',             dbName: 'item_code_and_name',          type: 'TEXT'    },
    { csvName: 'שם פריט מרכז',             dbName: 'central_item_name',           type: 'TEXT'    },
    { csvName: 'פריט מרכז',                dbName: 'central_item',                type: 'TEXT'    },
    { csvName: 'ברקוד',                     dbName: 'barcode',                     type: 'TEXT'    },
    { csvName: 'דגם',                       dbName: 'model',                       type: 'TEXT'    },
    { csvName: 'קבוצת דגם',                dbName: 'model_group',                 type: 'TEXT'    },
    { csvName: 'דגם צבע ספק',              dbName: 'model_color_supplier',        type: 'TEXT'    },
    { csvName: 'סוג פריט',                 dbName: 'item_type',                   type: 'TEXT'    },
    { csvName: 'סוג מוצר',                 dbName: 'product_type',                type: 'TEXT'    },
    { csvName: 'קבוצת מוצר',               dbName: 'product_group',               type: 'TEXT'    },
    { csvName: 'קוד משפחה',                dbName: 'family_code',                 type: 'TEXT'    },
    { csvName: 'מחלקה',                     dbName: 'department',                  type: 'TEXT'    },
    { csvName: 'שטח מחלקה',                dbName: 'department_area',             type: 'TEXT'    },
    { csvName: 'חטיבה',                     dbName: 'division',                    type: 'TEXT'    },
    { csvName: 'מגדר',                      dbName: 'gender',                      type: 'TEXT'    },
    { csvName: 'צבע',                       dbName: 'color',                       type: 'TEXT'    },
    { csvName: 'מידה',                      dbName: 'size',                        type: 'TEXT'    },
    { csvName: 'קבוצת מידות',              dbName: 'size_group',                  type: 'TEXT'    },
    { csvName: 'סוג בד',                    dbName: 'fabric_type',                 type: 'TEXT'    },
    { csvName: 'עונת דגם',                 dbName: 'model_season',                type: 'TEXT'    },
    { csvName: 'עונת דגם-קיץ/חורף',        dbName: 'model_season_summer_winter',  type: 'TEXT'    },
    { csvName: 'שנת דגם',                  dbName: 'model_year',                  type: 'TEXT'    },
    { csvName: 'שנה ועונה',                dbName: 'year_season',                 type: 'TEXT'    },
    { csvName: 'מותג',                      dbName: 'brand',                       type: 'TEXT'    },
    { csvName: 'MUTAG_new',                 dbName: 'brand_new',                   type: 'TEXT'    },
    { csvName: 'קוד מותג',                 dbName: 'brand_code',                  type: 'TEXT'    },
    { csvName: 'ספק',                       dbName: 'supplier_name',               type: 'TEXT'    },
    { csvName: 'קוד ספק',                  dbName: 'supplier_code',               type: 'TEXT'    },
    { csvName: 'ארץ מוצא',                 dbName: 'country_of_origin',           type: 'TEXT'    },
    { csvName: 'NOOS',                      dbName: 'noos',                        type: 'TEXT'    },
    { csvName: 'עודפים',                    dbName: 'surplus',                     type: 'TEXT'    },
    { csvName: 'קונסיגנציה',               dbName: 'consignment',                 type: 'TEXT'    },
    { csvName: 'פריט מתוקשר',              dbName: 'promoted_item',               type: 'TEXT'    },
    { csvName: 'משתתף באתר אינטרנט',       dbName: 'on_website',                  type: 'TEXT'    },
    { csvName: 'שם הזמנה',                 dbName: 'order_name',                  type: 'TEXT'    },
    { csvName: 'PACK',                      dbName: 'pack',                        type: 'TEXT'    },
    { csvName: 'PackName',                  dbName: 'pack_name',                   type: 'TEXT'    },
    { csvName: 'PackCode',                  dbName: 'pack_code',                   type: 'TEXT'    },
    { csvName: 'PackName_Code',             dbName: 'pack_name_code',              type: 'TEXT'    },
    { csvName: 'PackQty',                   dbName: 'pack_qty',                    type: 'NUMERIC' },
    // prices and cost — the CURRENT catalogue values, not what a past sale paid
    { csvName: 'עלות פריט',                dbName: 'item_cost',                   type: 'NUMERIC' },
    { csvName: 'מחיר צרכן',                dbName: 'consumer_price',              type: 'NUMERIC' },
    { csvName: 'מחיר בסיס כולל מעמ',       dbName: 'base_price_inc_vat',          type: 'NUMERIC' },
    { csvName: 'מחיר סיטונאי',             dbName: 'wholesale_price',             type: 'NUMERIC' },
    { csvName: 'מחיר מחירון',              dbName: 'list_price',                  type: 'NUMERIC' },
    { csvName: 'אחוז הנחה',                dbName: 'discount_pct',                type: 'NUMERIC' },
    // dates stay TEXT (see the file header)
    { csvName: 'תאריך כניסה לחנויות',      dbName: 'store_entry_date',            type: 'TEXT'    },
    { csvName: 'תאריך כניסה אחרונה',       dbName: 'last_entry_date',             type: 'TEXT'    },
    { csvName: 'שנה חודש תאריך כניסה אחרונה', dbName: 'last_entry_year_month',    type: 'TEXT'    },
    // main-warehouse stock as of the export
    { csvName: 'יתרה במחסן ראשי',          dbName: 'main_warehouse_balance',      type: 'NUMERIC' },
    { csvName: 'קיים במלאי במחסן ראשי',    dbName: 'in_main_warehouse_stock',     type: 'TEXT'    },
  ],

  // ── stores (Snifim) ─────────────────────────────────────────────────────────
  stores: [
    { csvName: 'סניף',                      dbName: 'store_name',                  type: 'TEXT'    },
    { csvName: 'שטח מכירה נטו (מר)',       dbName: 'net_sales_area_sqm',          type: 'NUMERIC' },
    { csvName: 'קוד מחסן',                 dbName: 'warehouse_code',              type: 'TEXT'    },
    { csvName: 'חתך אזורי',                dbName: 'region',                      type: 'TEXT'    },
    { csvName: 'קוד סניף',                 dbName: 'store_code',                  type: 'TEXT'    },
    // A second, Qlik-quoted copy of the warehouse code (header `'קוד מחסן'`).
    { csvName: "'קוד מחסן'",               dbName: 'warehouse_code_copy',         type: 'TEXT'    },
  ],

  // ── warehouses (Machsanim) ──────────────────────────────────────────────────
  warehouses: [
    { csvName: 'קוד מחסן',                 dbName: 'warehouse_code',              type: 'TEXT'    },
    { csvName: 'שם מחסן',                  dbName: 'warehouse_name',              type: 'TEXT'    },
    { csvName: 'מחסן',                      dbName: 'warehouse_label',             type: 'TEXT'    },
    { csvName: 'גודל מחסן',                dbName: 'warehouse_size',              type: 'NUMERIC' },
    { csvName: 'MachSanIsSnif',             dbName: 'is_store',                    type: 'TEXT'    },
    { csvName: 'מספר מחסן',                dbName: 'warehouse_number',            type: 'TEXT'    },
    { csvName: 'תאריך פתיחת מחסן',         dbName: 'opened_date',                 type: 'TEXT'    },
    { csvName: 'תאריך סגירת מחסן',         dbName: 'closed_date',                 type: 'TEXT'    },
  ],

  // ── calendar (Taarichim) ────────────────────────────────────────────────────
  calendar: [
    { csvName: 'תאריך',                     dbName: 'date',                        type: 'DATE'    },
    { csvName: 'שנה',                       dbName: 'year',                        type: 'TEXT'    },
    { csvName: 'חודש',                      dbName: 'month',                       type: 'TEXT'    },
    { csvName: 'שנה וחודש',                dbName: 'year_month',                  type: 'TEXT'    },
    { csvName: 'רבעון',                     dbName: 'quarter',                     type: 'TEXT'    },
    { csvName: 'שנה ורבעון',               dbName: 'year_quarter',                type: 'TEXT'    },
    { csvName: 'שבוע',                      dbName: 'week',                        type: 'TEXT'    },
    { csvName: 'יום',                       dbName: 'day',                         type: 'TEXT'    },
    { csvName: 'Period',                    dbName: 'period',                      type: 'TEXT'    },
    { csvName: 'יום בשבוע',                dbName: 'day_of_week',                 type: 'TEXT'    },
    { csvName: 'חג עברי',                  dbName: 'hebrew_holiday',              type: 'TEXT'    },
  ],

  // ── item promotions (Mivtzaim_Pritim) — the promotion active on each item NOW
  item_promotions: [
    { csvName: 'קוד פריט',                 dbName: 'item_code',                   type: 'TEXT'    },
    { csvName: 'קוד מבצע פעיל לפריט',      dbName: 'active_promo_code',           type: 'TEXT'    },
    { csvName: 'הנחת מבצע פעיל לפריט',     dbName: 'active_promo_discount',       type: 'NUMERIC' },
    { csvName: 'שם מבצע פעיל לפריט',       dbName: 'active_promo_name',           type: 'TEXT'    },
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
