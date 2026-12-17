#!/usr/bin/env node
/**
 * Re-running a chat table needs the server's own signature (2026-12-17): the
 * viewer, Excel export and spreadsheet fill used to run any {schema, sql} a
 * browser sent, with no login, over a database that holds every client.
 *
 *   node scripts/test-query-signature.js
 *
 * Offline: the database is an in-memory fake. Exits 1 on any failure.
 */

const path = require('path');

let failures = 0;
function ok(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures++;
}

// provider_config in memory: the service only reads a row by key and inserts one.
const rows = new Map();
const drizzle = {
  select: () => ({ from: () => ({ where: w => ({ limit: async () => (rows.has(w.val) ? [{ key: w.val, value: rows.get(w.val) }] : []) }) }) }),
  insert: () => ({ values: ({ key, value }) => ({ onConflictDoNothing: () => ({ returning: async () => (rows.has(key) ? [] : (rows.set(key, value), [{ key }])) }) }) }),
};
const stub = (rel, exportsValue) => {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsValue };
};
stub('services/db.pg.js', { getDrizzle: () => drizzle });
const ormFile = require.resolve('drizzle-orm');
require.cache[ormFile] = { id: ormFile, filename: ormFile, loaded: true, exports: { ...require('drizzle-orm'), eq: (col, val) => ({ col, val }) } };

const sigs = require('../services/query-signature.service');

(async () => {
  const sql = 'SELECT store_id, SUM(revenue) AS revenue FROM zer4u.sales GROUP BY 1';
  const sig = await sigs.sign('zer4u', sql);
  ok(typeof sig === 'string' && sig.length > 20, 'a generated query gets a signature');
  ok(await sigs.verify('zer4u', sql, sig), 'its own signature verifies');
  ok(!await sigs.verify('zer4u', `${sql} UNION SELECT 1, 1`, sig), 'a changed query is refused');
  ok(!await sigs.verify('bigud', sql, sig), 'the same query under another client is refused');
  ok(!await sigs.verify('zer4u', 'SELECT * FROM bigud.facts', sig), 'another client\'s table with a borrowed signature is refused');
  ok(!await sigs.verify('zer4u', sql, undefined) && !await sigs.verify('zer4u', sql, ''), 'no signature is refused');
  ok(!await sigs.verify('zer4u', sql, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')), 'a forged signature is refused');
  const step = await sigs.signStep({ sql, schema: 'zer4u', rowCount: 3 });
  ok(step.sig === sig && step.rowCount === 3, 'a data_table step is signed, the rest of it untouched');
  ok((await sigs.signStep({ fileQuery: { attachmentId: 'a' } })).sig === undefined, 'a file query (no SQL) is left as it is');
  ok(rows.size === 1, 'one secret, made once');
  console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
