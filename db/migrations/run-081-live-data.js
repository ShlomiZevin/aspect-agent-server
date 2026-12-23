#!/usr/bin/env node
// Live data (#1058): live_sources + live_source_runs — see 081_live_data.sql.
//
//   node db/migrations/run-081-live-data.js --env staging
//
// Safe to run twice. The environment is named explicitly and resolved from
// builder/environments.js — never the local .env, which points at Origin.
// Frozen environments (Origin) are refused. The server works before and
// after it: before it, the Live data screens and the MCP say the tables are
// missing, the tick does nothing and {{live:KEY}} renders "No live data yet".
const path = require('path');
const fs = require('fs');

/** @param query (text, values) → { rows } */
async function apply(query, { log = console.log } = {}) {
  await query(fs.readFileSync(path.join(__dirname, '081_live_data.sql'), 'utf8'));
  log('  live_sources, live_source_runs (+ indexes)');
}

async function main() {
  const { Pool } = require('pg');
  const { ENVIRONMENTS } = require('../../builder/environments');
  const fail = msg => { console.error(`FAILED: ${msg}`); process.exit(1); };
  const args = process.argv.slice(2);
  const env = args.includes('--env') ? ENVIRONMENTS.find(e => e.id === args[args.indexOf('--env') + 1]) : null;
  if (!env) fail(`usage: run-081-live-data.js --env <${ENVIRONMENTS.map(e => e.id).join('|')}>`);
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
    console.log(`Migration 081 applied on ${env.name}.`);
  } catch (err) {
    fail(`Migration failed: ${err.message}`);
  } finally {
    await pool.end();
  }
}

module.exports = { apply };
if (require.main === module) main();
