#!/usr/bin/env node
/**
 * Table headers stay inside their agent (2026-12-17): a Zer4U table — a flower
 * chain — showed "סה"כ דירות" (total apartments), a header from the real-estate
 * demo's vocabulary, which then sat in the shared map. An agent's own words and
 * headers (services/table-labels/<schema>.js) apply to that agent's tables only.
 *
 *   node scripts/test-table-labels.js
 *
 * Offline, no database. Exits 1 on any failure.
 */

const tf = require('../services/table-format.service');
const realestate = require('../services/table-labels/realestate');

let failures = 0;
function ok(cond, msg, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${!cond && detail !== undefined ? `\n      ${detail}` : ''}`);
  if (!cond) failures++;
}

const OTHER_AGENTS = ['zer4u', 'hypertoy', 'thestock', 'newdeli', 'superhist', 'zolstock', 'tevanaot', 'bigud', 'aspect', null];
const label = (key, schema) => tf.buildDisplayColumns([key], [{ [key]: 1 }], true, schema)[0].label;

// Every real-estate header and word, as a column of its own and inside a retail-looking alias.
const keys = [
  ...Object.keys(realestate.columns),
  ...Object.keys(realestate.words).flatMap(w => [w, `${w}_items`, `total_${w}`]),
];
// Real-estate words no retail table may ever show — written out here, not read
// from the label files, so a leak back into the shared map cannot hide itself.
const REAL_ESTATE_HEBREW = /דיר(ה|ות)|פנויות|שמורות|נוף|תקועות|לידים|(^| )ליד( |$)|פרויקט|נציג|רוכש|במשרד|מ"ר|משכנתא|נחתמו|שנחתמו|עשירון|משקיעים|משפרי דיור|הצמדה|צמוד|עיקרית|בבעלות|קומה|בניין|חדרים|כיוון|פרמיה|משא ומתן|נסגרו|לא נמכרו/;

for (const schema of OTHER_AGENTS) {
  const leaks = [];
  for (const key of keys) {
    const got = label(key, schema);
    if (REAL_ESTATE_HEBREW.test(got)) leaks.push(`${key} -> ${got}`);
  }
  ok(leaks.length === 0, `${schema || '(no schema)'}: no real-estate header or word in its tables (${keys.length} column names)`, leaks.slice(0, 5).join(' | '));
}

// The case Shlomi saw, by name.
ok(label('total_units', 'zer4u') === 'סה"כ יחידות', `zer4u total_units reads "סה"כ יחידות" (got "${label('total_units', 'zer4u')}")`);
ok(label('total_units', 'realestate') === 'סה"כ דירות', 'realestate total_units still reads "סה"כ דירות"');

// The real-estate demo keeps every header it had.
const lost = Object.entries(realestate.columns).filter(([k, he]) => label(k, 'realestate') !== he);
ok(lost.length === 0, `realestate keeps all ${Object.keys(realestate.columns).length} of its own headers`, lost.slice(0, 5).map(([k]) => k).join(', '));
ok(label('pct_of_all_deals', 'realestate') === '% מכל העסקאות' && label('days_on_market', 'realestate') === 'ימים על המדף', 'realestate word-by-word and whole headers unchanged');

// English UI: no translation at all, any agent.
ok(tf.buildDisplayColumns(['total_units'], [{ total_units: 1 }], false, 'realestate')[0].label === 'Total Units', 'an English question gets English headers');

console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}`);
process.exit(failures ? 1 : 0);
