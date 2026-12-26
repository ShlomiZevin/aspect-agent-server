#!/usr/bin/env node
// WhatsApp phones ↔ agents + sent rows → messages (#1092 #1100 #1101): see 085_whatsapp_phone_agents.sql. Needs 082 + 083 first.
//
//   node db/migrations/run-085-whatsapp-phone-agents.js --env staging
//
// Safe to run twice. The environment is named explicitly and resolved from
// builder/environments.js — never the local .env, which points at Origin.
// Frozen environments (Origin) are refused. Run it BEFORE deploying the server
// that writes whatsapp_events.message_id (every WhatsApp reply does).
const path = require('path');
const fs = require('fs');

/** @param query (text, values) → { rows } */
async function apply(query, { log = console.log } = {}) {
  await query(fs.readFileSync(path.join(__dirname, '085_whatsapp_phone_agents.sql'), 'utf8'));
  log('  whatsapp_phone_agents, whatsapp_events.message_id (+ what was sent before, linked)');
}

async function main() {
  const { Pool } = require('pg');
  const { ENVIRONMENTS } = require('../../builder/environments');
  const fail = msg => { console.error(`FAILED: ${msg}`); process.exit(1); };
  const args = process.argv.slice(2);
  const env = args.includes('--env') ? ENVIRONMENTS.find(e => e.id === args[args.indexOf('--env') + 1]) : null;
  if (!env) fail(`usage: run-085-whatsapp-phone-agents.js --env <${ENVIRONMENTS.map(e => e.id).join('|')}>`);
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
    console.log(`Migration 085 applied on ${env.name}.`);
  } catch (err) {
    fail(`Migration failed: ${err.message}`);
  } finally {
    await pool.end();
  }
}

module.exports = { apply };
if (require.main === module) main();
