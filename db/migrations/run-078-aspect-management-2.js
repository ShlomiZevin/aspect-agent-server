#!/usr/bin/env node
// Aspect Management 2: schema am2 and its tables — see 078_aspect_management_2.sql.
//
//   node db/migrations/run-078-aspect-management-2.js
//
// Aspect's platform DB, from the .env (like 066). Safe to run twice: it skips when am2 exists.
// Run it before deploying the server that serves /api/management-2.
const path = require('path');
const envFile = process.env.NODE_ENV === 'production' ? '.env.production' : '.env';
require('dotenv').config({ path: path.join(__dirname, '../../', envFile) });

const { Pool } = require('pg');
const fs = require('fs');

async function run() {
  const pool = new Pool({
    host: process.env.DB_HOST_PROXY || process.env.DB_HOST,
    port: process.env.DB_PORT_PROXY || process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
  });

  try {
    const { rows } = await pool.query(`SELECT 1 FROM information_schema.schemata WHERE schema_name = 'am2'`);
    if (rows.length) {
      console.log('✓ Migration 078 already applied (schema am2 exists)');
      return;
    }
    await pool.query(fs.readFileSync(path.join(__dirname, '078_aspect_management_2.sql'), 'utf8'));
    const { rows: tables } = await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'am2'`);
    console.log(`✅ Migration 078 applied: schema am2, ${tables[0].n} tables (Aspect Management 2)`);
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

run();
