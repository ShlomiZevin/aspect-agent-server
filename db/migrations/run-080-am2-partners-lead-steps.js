#!/usr/bin/env node
// Aspect Management 2: partners (sales channels) + lead next steps — see 080_am2_partners_lead_steps.sql.
//
//   node db/migrations/run-080-am2-partners-lead-steps.js
//
// Aspect's platform DB, from the .env (like 078). Only adds, and is safe to run twice.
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
    await pool.query(fs.readFileSync(path.join(__dirname, '080_am2_partners_lead_steps.sql'), 'utf8'));
    const { rows } = await pool.query(`SELECT count(*)::int AS partners, (SELECT count(*)::int FROM am2.customers) AS customers FROM am2.partners`);
    console.log(`✅ Migration 080 applied: ${rows[0].partners} partners, ${rows[0].customers} customers (Aspect Management 2)`);
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

run();
