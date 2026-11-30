#!/usr/bin/env node
// Builder sign-in tables (#1027) — see 076_builder_access.sql and access/.
//
//   node db/migrations/run-076-builder-access.js --env staging
//
// Safe to run twice. The environment is named explicitly and resolved from
// builder/environments.js — never the local .env, which points at Origin.
// Frozen environments (Origin) are refused. Run it per environment BEFORE
// setting LYBI_ACCESS there; with LYBI_ACCESS unset nothing reads it.
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const { ENVIRONMENTS } = require('../../builder/environments');

const ROOT = path.join(__dirname, '../..');
const args = process.argv.slice(2);
const envId = args[args.indexOf('--env') + 1];
const env = args.includes('--env') ? ENVIRONMENTS.find(e => e.id === envId) : null;

function fail(msg) { console.error(`❌ ${msg}`); process.exit(1); }
if (!env) fail(`usage: run-076-builder-access.js --env <${ENVIRONMENTS.map(e => e.id).join('|')}>`);
if (env.frozen) fail(`${env.name} is frozen — it does not get new migrations`);
if (!env.db) fail(`no database entry for ${env.id} in builder/environments.js`);

const file = path.join(ROOT, env.db.credentialsFrom);
if (!fs.existsSync(file)) fail(`missing ${env.db.credentialsFrom} (credentials for ${env.name})`);
const e = Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
  .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const TABLES = ['builder_access', 'builder_people', 'access_keys', 'builder_write_log'];

async function run() {
  const pool = new Pool({
    host: env.db.host, port: 5432, database: e.DB_NAME, user: e.DB_USER, password: e.DB_PASSWORD,
    ssl: { rejectUnauthorized: false }, max: 1, connectionTimeoutMillis: 15000,
  });
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, '076_builder_access.sql'), 'utf8'));
    const counts = [];
    for (const t of TABLES) {
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${t}`);
      counts.push(`${t} (${rows[0].n})`);
    }
    console.log(`✅ Migration 076 applied on ${env.name}: ${counts.join(', ')}`);
  } catch (err) {
    fail(`Migration failed: ${err.message}`);
  } finally {
    await pool.end();
  }
}

run();
