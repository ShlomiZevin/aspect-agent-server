#!/usr/bin/env node
// Customer deletion: evidence table, addon_runs foreign key (NOT VALID) and the
// indexes a delete needs — see 077_customer_deletion.sql.
//
//   node db/migrations/run-077-customer-deletion.js --env staging
//
// Safe to run twice. The environment is named explicitly and resolved from
// builder/environments.js — never the local .env, which points at Origin.
// Frozen environments (Origin, also Aspect's database) are refused.
// The server works before and after it; run it before the deploy.
const path = require('path');
const fs = require('fs');

// Each delete looks these up; built CONCURRENTLY, and only where no existing
// index already leads with the column.
const INDEXES = [
  ['error_events', 'conversation_id'],
  ['error_events', 'message_id'],
  ['llm_usage', 'conversation_id'],
  ['llm_usage', 'user_id'],
  ['message_feedback', 'assistant_message_id'],
  ['message_feedback', 'user_message_id'],
  ['message_feedback', 'created_by'],
  ['thinking_steps', 'message_id'],
  ['trigger_events', 'message_id'],
  ['messages', 'conversation_id'],
  ['conversations', 'user_id'],
  ['users', 'whatsapp_conversation_id'],
  ['user_symptoms', 'conversation_id'],
];

const HAS_LEADING = `
  SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
   WHERE i.indrelid = to_regclass($1) AND a.attname = $2 AND i.indpred IS NULL AND i.indisvalid`;

/** @param query (text, values) → { rows }; @param concurrently false only in tests (one connection). */
async function apply(query, { concurrently = true, log = console.log } = {}) {
  await query(fs.readFileSync(path.join(__dirname, '077_customer_deletion.sql'), 'utf8'));
  for (const [table, column] of INDEXES) {
    const { rows: col } = await query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`, [table, column]);
    if (!col.length) { log(`  skipped ${table}(${column}): not in this database`); continue; }
    if ((await query(HAS_LEADING, [table, column])).rows.length) { log(`  ${table}(${column}): already indexed`); continue; }
    const name = `${table}_${column}_del_idx`;
    // A CONCURRENTLY build that failed leaves an invalid index of this name.
    await query(`DROP INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF EXISTS ${name}`);
    await query(`CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}${name} ON ${table} (${column})`);
    log(`  ${table}(${column}): created ${name}`);
  }
}

async function main() {
  const { Pool } = require('pg');
  const { ENVIRONMENTS } = require('../../builder/environments');
  const fail = msg => { console.error(`FAILED: ${msg}`); process.exit(1); };
  const args = process.argv.slice(2);
  const env = args.includes('--env') ? ENVIRONMENTS.find(e => e.id === args[args.indexOf('--env') + 1]) : null;
  if (!env) fail(`usage: run-077-customer-deletion.js --env <${ENVIRONMENTS.map(e => e.id).join('|')}>`);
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
    console.log(`Migration 077 applied on ${env.name}.`);
  } catch (err) {
    fail(`Migration failed: ${err.message}`);
  } finally {
    await pool.end();
  }
}

module.exports = { apply, INDEXES };
if (require.main === module) main();
