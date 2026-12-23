#!/usr/bin/env node
// Aspect Management 2: access requests ("בקשות גישה") — see 090_am2_access_requests.sql.
//
//   node db/migrations/run-090-am2-access-requests.js
//
// Aspect's platform DB, from the .env (like 078 and 080). Only adds, and is safe to run twice.
// Run it BEFORE deploying the server that has these screens; the server before it is not affected.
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
    await pool.query(fs.readFileSync(path.join(__dirname, '090_am2_access_requests.sql'), 'utf8'));
    const { rows } = await pool.query(`SELECT count(*)::int AS requests FROM am2.access_requests`);
    console.log(`✅ Migration 090 applied: am2.access_requests ready, ${rows[0].requests} requests (Aspect Management 2)`);
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

run();
