#!/usr/bin/env node
/**
 * Aspect Management 2: loads the data Itzik exported from his prototype
 * ("הגדרות → ייצוא כל הנתונים (JSON)") into schema am2.
 *
 *   node scripts/import-aspect-management-2.js ./aspect-ai-export-YYYY-MM-DD.json
 *
 * WARNING: REPLACES everything in am2 (only am2). Run once, before he starts using it.
 * Then give each person a real email + login in his users screen (/aspect/management-2/admin).
 */
require('dotenv').config();
const path = require('path');
const db = require('../services/db.pg');
const { seed } = require('../aspect-management-2/db/seed');

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/import-aspect-management-2.js <export.json>');
  process.exit(1);
}

(async () => {
  await db.initialize();
  try {
    await seed(path.resolve(file));
    console.log('import done. Next: real emails and logins in the users screen (/admin).');
  } finally {
    await db.close();
  }
})().catch(err => { console.error('❌', err.message); process.exit(1); });
