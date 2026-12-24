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
  },
};
