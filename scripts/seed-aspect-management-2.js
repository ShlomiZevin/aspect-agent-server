#!/usr/bin/env node
/**
 * Aspect Management 2: loads Itzik's demo dataset (aspect-management-2/db/demo-data.json) into schema am2.
 *
 *   node scripts/seed-aspect-management-2.js
 *
 * REPLACES everything in am2 (only am2 — every table name is schema-qualified). Needs migration 078.
 * Demo people get placeholder emails <id>@aspect.example; an Aspect admin who signs in gets their own user.
 */
require('dotenv').config();
const db = require('../services/db.pg');
const { seed } = require('../aspect-management-2/db/seed');

(async () => {
  await db.initialize();
  try {
    await seed();
  } finally {
    await db.close();
  }
})().catch(err => { console.error('❌', err.message); process.exit(1); });
