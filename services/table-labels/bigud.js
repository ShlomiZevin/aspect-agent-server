/**
 * Hebrew column headers that belong to ביגוד (schema bigud) and to no other agent.
 *
 * Keys are the columns of mv_inventory_current and mv_club_customer_monthly
 * (scripts/create-bigud-mvs.js) and the aliases the rules' reference queries
 * use for them (services/schema-rules/bigud.rules.js). Without them a stock
 * table came out as "stock כמות" / "תאריך last מכירה" / "data as מתוך".
 */
module.exports = {
  words: {
    stock: 'מלאי', last: 'אחרון', zero: 'אפס', negative: 'שלילי', or: 'או', low: 'נמוך',
    weeks: 'שבועות', cover: 'כיסוי', velocity: 'קצב מכירה', ytd: 'מתחילת השנה',
    '7d': '7 ימים', '30d': '30 ימים', '90d': '90 ימים',
    ordered: 'שהוזמנה', arrived: 'שהגיעה', open: 'פתוחה', outstanding: 'פתוחה', expected: 'צפוי',
    delivery: 'אספקה', arrival: 'הגעה', requested: 'מבוקש', po: 'הזמנת רכש', lines: 'שורות',
    received: 'שהתקבלה', currency: 'מטבע',
  },

  columns: {
    stock_qty: 'כמות במלאי',
    stock_value: 'שווי מלאי',
    stock_qty_all_channels: 'כמות במלאי כל הערוצים',
    qty_sold_7d: 'נמכרו 7 ימים',
    qty_sold_30d: 'נמכרו 30 ימים',
    qty_sold_90d: 'נמכרו 90 ימים',
    revenue_ex_vat_30d: 'הכנסות 30 ימים',
    revenue_ex_vat_90d: 'הכנסות 90 ימים',
    last_sale_date: 'תאריך מכירה אחרונה',
    data_as_of: 'נכון לתאריך',
    location_kind: 'סוג מיקום',
    weeks_of_cover: 'שבועות כיסוי',
    days_of_cover: 'ימי מלאי',
    days_of_supply: 'ימי מלאי',
    invoice_count: 'מספר קבלות',
    visit_days: 'ימי ביקור',
    store_count: 'מספר חנויות',
    main_warehouse_code: 'חנות עיקרית',
    first_purchase_date: 'רכישה ראשונה',
    last_purchase_date: 'רכישה אחרונה',
    purchase_order: 'הזמנת רכש',
    open_qty: 'כמות פתוחה',
    open_value: 'שווי פתוח',
    expected_arrival_date: 'תאריך הגעה צפוי',
    po_qty: 'כמות שהוזמנה',
    po_balance: 'יתרה פתוחה',
    po_balance_value: 'שווי יתרה פתוחה',
    po_total_price: 'שווי הזמנה',
    po_unit_price: 'מחיר יחידה',
    requested_arrival_date: 'תאריך הגעה מבוקש',
    requested_supply_date: 'תאריך אספקה מבוקש',
    order_status: 'סטטוס הזמנה',
    order_season: 'עונת הזמנה',
    order_year: 'שנת הזמנה',
    po_currency: 'מטבע הזמנה',
    qty_arrived: 'כמות שהגיעה',
    open_order_value: 'שווי פתוח',
    open_po_count: 'הזמנות רכש פתוחות',
    open_lines: 'שורות פתוחות',
    open_line_count: 'שורות פתוחות',
    item_count: 'מספר פריטים',
    distinct_item_count: 'מספר פריטים',
    distinct_po_count: 'הזמנות רכש פתוחות',
    expected_delivery_date: 'תאריך אספקה צפוי',
    total_open_qty: 'סה"כ כמות פתוחה',
    total_open_value: 'סה"כ שווי פתוח',
    inv_min: 'מלאי מינימום',
    inv_max: 'מלאי מקסימום',
  },
};
