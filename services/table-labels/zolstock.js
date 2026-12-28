/**
 * Hebrew column headers that belong to Zol Stock (schema zolstock) and to no
 * other agent.
 *
 * The warehouse order recommendation (task #128) must read like the client's
 * own report המלצה להזמנה למחסן, so its columns carry the report's exact
 * column titles. Keys are the aliases of the query shape in
 * services/schema-rules/zolstock.rules.js.
 */
module.exports = {
  // revenue_list_ex_vat is revenue at catalogue list price ("הכנסות list לפני מע"מ" before).
  words: { list: 'לפי מחירון' },

  columns: {
    warehouse_cartons: 'מלאי נוכחי במחסן בקרטונים',
    warehouse_cartons_all_locations: 'מלאי נוכחי במחסן בקרטונים כל האיתורים',
    purchase_order_cartons: 'כמות הזמנת רכש בקרטונים',
    customer_order_cartons: 'כמות הזמנות לקוח בקרטונים',
    expected_warehouse_cartons: 'מלאי צפוי במחסן בקרטונים',
    sold_to_branches: 'כמות שנמכרה',
    days_in_stock: 'מספר ימים שהפריט היה במלאי',
    daily_units: 'מכר יומי במחסן',
    stock_days: 'ימי מלאי במחסן',
    missing_days: 'ימי מלאי חסרים במחסן',
    recommended_units: 'המלצה להזמנה למחסן - ביחידות',
    recommended_cartons: 'המלצה להזמנה למחסן - בקרטונים',
    date_from: 'מתאריך',
    date_to: 'עד תאריך',
  },
};
