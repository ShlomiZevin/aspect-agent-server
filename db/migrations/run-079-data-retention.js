#!/usr/bin/env node
// Data retention: lets customer_deletions hold the automatic deletion's record
// — see 079_data_retention.sql.
//
//   node db/migrations/run-079-data-retention.js --env staging
//
// Safe to run twice. Needs 077 (it refuses without it). The environment is named
// explicitly and resolved from builder/environments.js — never the local .env,
// which points at Origin. Frozen environments (Origin) are refused. The server
// works before and after it: before it, retention can be set but the sweep does
// not run, and the page and the MCP say so.
const path = require('path');
const fs = require('fs');

/** @param query (text, values) → { rows } */
async function apply(query, { log = console.log } = {}) {
  const { rows } = await query(`SELECT to_regclass('customer_deletions') AS t`);
  if (!rows[0].t) throw new Error('customer_deletions is missing — run migration 077 first');
  await query(fs.readFileSync(path.join(__dirname, '079_data_retention.sql'), 'utf8'));
  log('  customer_deletions: accepts what = retention; index customer_deletions_retention_idx');
}

async function main() {
  const { Pool } = require('pg');
  const { ENVIRONMENTS } = require('../../builder/environments');
  const fail = msg => { console.error(`FAILED: ${msg}`); process.exit(1); };
  const args = process.argv.slice(2);
  const env = args.includes('--env') ? ENVIRONMENTS.find(e => e.id === args[args.indexOf('--env') + 1]) : null;
  if (!env) fail(`usage: run-079-data-retention.js --env <${ENVIRONMENTS.map(e => e.id).join('|')}>`);
  if (env.frozen) fail(`${env.name} is frozen — it does not get new migrations`);
  if (!env.db) fail(`no database entry for ${env.id} in builder/environments.js`);
  const file = path.join(__dirname, '../..', env.db.credentialsFrom);
  if (!fs.existsSync(file)) fail(`missing ${env.db.credentialsFrom} (credentials for ${env.name})`);
  const e = Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const pool = new Pool({
    host: env.db.host, port: 5432, database: e.DB_NAME, user: e.DB_USER, password: e.DB_PASSWORD,
    ssl: { rejectUnauthorized: false }, max: 1, connectionTimeoutMillis: 15000,
  });
  try {
    await apply((text, values) => pool.query(text, values));
    console.log(`Migration 079 applied on ${env.name}.`);
  } catch (err) {
    fail(`Migration failed: ${err.message}`);
  } finally {
    await pool.end();
  }
}

module.exports = { apply };
if (require.main === module) main();
