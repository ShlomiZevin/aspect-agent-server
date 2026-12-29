/**
 * Hebrew column headers that belong to the real-estate demo (schema
 * realestate, Ofek Development) and to no other agent.
 *
 * table-format.service applies an agent's own labels on top of the shared,
 * domain-neutral ones, and only to that agent's tables. They used to sit in
 * the shared map, so a flower chain's `total_units` read "סה"כ דירות"
 * (total apartments) — Shlomi, 2026-12-17: domain specifics stay per agent.
 */
module.exports = {
  // Word by word, for aliases the generator invents ("pct_of_all_deals").
  words: {
    lead: 'ליד', leads: 'לידים', project: 'פרויקט', rep: 'נציג', deal: 'עסקה', deals: 'עסקאות', budget: 'תקציב',
    rooms: 'חדרים', buyer: 'רוכש', buyers: 'רוכשים', office: 'במשרד', signed: 'שנחתמו', sqm: 'מ"ר',
    floor: 'קומה', building: 'בניין', direction: 'כיוון', premium: 'פרמיה', purpose: 'מטרת', benefit: 'הטבה',
    negotiations: 'משא ומתן', profession: 'מקצוע', professions: 'מקצועות', income: 'הכנסה', decile: 'עשירון',
    available: 'פנויות', reserved: 'שמורות', children: 'ילדים', grandchildren: 'נכדים', index: 'מדד',
    linkage: 'הצמדה', linked: 'צמוד', home: 'דירה', homes: 'דירות', investors: 'משקיעים',
    upgraders: 'משפרי דיור', plan: 'תנאי', terms: 'תנאים', apartments: 'דירות', apartment: 'דירה',
    unsold: 'לא נמכרו', stuck: 'תקועות', free: 'פנויות', close: 'סגירה', closed: 'נסגרו', owned: 'בבעלות',
    main: 'עיקרית',
  },

  // Whole-column headers, for names word order can't fix ("purchase_purpose"
  // is "מטרת רכישה", not "רכישה מטרת") — every column of its tables and views.
  columns: {
    activity_id: 'מזהה פעילות', activity_ts: 'מועד פעילות', activity_type: 'סוג פעילות',
    age: 'גיל', available_units: 'דירות פנויות', avg_discount_pct: 'הנחה ממוצעת %',
    avg_sold_price_per_sqm_same_rooms: 'מחיר ממוצע למ"ר (נמכרו, אותו מס׳ חדרים)',
    benefit: 'הטבה', benefit_cost_ils: 'עלות ההטבה ₪', budget: 'תקציב', budget_fits: 'מתאים לתקציב', budget_ils: 'תקציב ₪',
    building: 'בניין', buildings: 'בניינים', buyer_name: 'שם הרוכש',
    campaign_id: 'מזהה קמפיין', campaign_name: 'שם קמפיין', cheapest_free_price: 'המחיר הפנוי הזול ביותר',
    children: 'ילדים', city: 'עיר', city_of_residence: 'עיר מגורים', close_rate_pct: 'שיעור סגירה %',
    company_avg_discount_pct: 'הנחה ממוצעת בחברה %', conversion_pct: 'שיעור המרה %',
    cost_per_deal: 'עלות לעסקה', cost_per_lead: 'עלות לליד',
    days_lead_to_deal: 'ימים מליד לעסקה', days_on_market: 'ימים על המדף', days_without_contact: 'ימים ללא קשר',
    deal_id: 'מזהה עסקה', deals: 'עסקאות', deals_signed: 'עסקאות שנחתמו', signed_deals: 'עסקאות שנחתמו',
    closed_deals: 'עסקאות שנסגרו', deals_closed: 'עסקאות שנסגרו', direction: 'כיוון',
    discount_above_company_avg_ils: 'הנחה מעל ממוצע החברה ₪', discount_ils: 'הנחה ₪', discount_pct: 'הנחה %',
    end_date: 'תאריך סיום', expected_delivery: 'מסירה צפויה',
    family_status: 'מצב משפחתי', final_price: 'מחיר סופי', final_price_per_sqm: 'מחיר סופי למ"ר',
    first_name: 'שם פרטי', first_response_minutes: 'זמן תגובה ראשונה (דקות)', floor: 'קומה', floors: 'קומות',
    forecast_sell_out_date: 'תאריך סיום מכירות צפוי', free_units_of_wanted_size: 'דירות פנויות בגודל המבוקש',
    full_name: 'שם מלא', gender: 'מגדר', has_storage: 'מחסן', income_decile: 'עשירון הכנסה',
    last_name: 'שם משפחה', lead_date: 'תאריך ליד', lead_id: 'מזהה ליד', lead_month: 'חודש ליד',
    lead_score: 'ציון ליד', lead_ts: 'מועד ליד', leads: 'לידים',
    leads_wanting_this_size_last_90_days: 'לידים שמחפשים גודל זה (90 יום)',
    list_price: 'מחיר מחירון', listed_date: 'תאריך עלייה לשיווק', lost_reason: 'סיבת אובדן',
    marketing_spend: 'הוצאות שיווק', marketing_start: 'תחילת שיווק',
    median_first_response_minutes: 'חציון זמן תגובה ראשונה (דקות)', monthly_sales_pace: 'קצב מכירות חודשי',
    months_to_sell_out: 'חודשים עד סיום המכירות', mortgage_preapproved: 'אישור עקרוני למשכנתא',
    negotiation_date: 'תאריך משא ומתן', negotiations: 'משא ומתן',
    offered_benefit: 'הטבה שהוצעה', office_visits: 'ביקורים במשרד', outcome: 'תוצאה',
    outdoor_sqm: 'שטח חוץ (מ"ר)', owned_apartments: 'דירות בבעלות',
    parking_spots: 'חניות', payment_plan: 'תנאי תשלום', pct_answered_within_hour: '% שנענו תוך שעה',
    pct_sold: '% נמכר', phone: 'טלפון', phone_masked: 'טלפון', position: 'מיקום',
    price_per_sqm: 'מחיר למ"ר', price_premium_pct: 'פרמיית מחיר %', profession: 'מקצוע',
    project_id: 'מזהה פרויקט', project_ids: 'פרויקטים', project_name: 'פרויקט', purchase_purpose: 'מטרת רכישה',
    reason: 'סיבה', region: 'אזור', rep_id: 'מזהה נציג', rep_name: 'נציג', reps: 'נציגים',
    reserved_units: 'דירות שמורות', rooms: 'חדרים', rooms_wanted: 'חדרים מבוקשים',
    signed: 'נחתמו', signed_date: 'תאריך חתימה', signed_revenue: 'הכנסות מעסקאות שנחתמו',
    sold_date: 'תאריך מכירה', sold_last_90_days: 'נמכרו ב־90 יום', sold_units: 'דירות שנמכרו',
    source: 'מקור', sqm: 'מ"ר', start_date: 'תאריך התחלה', status: 'סטטוס',
    total_discount_ils: 'סה"כ הנחות ₪', total_units: 'סה"כ דירות',
    unit_id: 'מזהה דירה', unit_number: 'מספר דירה', unit_type: 'סוג דירה',
    unsold_inventory_value: 'שווי מלאי לא מכור', view: 'נוף', visit_date: 'תאריך ביקור',
    visit_rate_pct: 'שיעור ביקור %', with_mortgage: 'עם משכנתא',
    index_linkage: 'הצמדה למדד', signed_month: 'חודש חתימה', days_since_last_step: 'ימים מהצעד האחרון',
    pct_of_all_deals: '% מכל העסקאות', pct_of_deals: '% מהעסקאות', pct_of_leads: '% מהלידים', share_pct: 'נתח %',
    rank_within_segment: 'דירוג בסגמנט', age_group: 'קבוצת גיל', age_band: 'קבוצת גיל', decile_band: 'טווח עשירון',
    avg_age: 'גיל ממוצע', avg_income_decile: 'עשירון ממוצע', first_home_pct: '% דירה ראשונה', children_deals: 'עסקאות עבור הילדים',
},
};
