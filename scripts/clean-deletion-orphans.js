#!/usr/bin/env node
/**
 * One-off: rows that outlived a customer / conversation deleted BEFORE
 * board #1029. Separate from the feature; run by a person, once per env.
 *
 *   node scripts/clean-deletion-orphans.js --env staging            counts only (read-only session)
 *   node scripts/clean-deletion-orphans.js --env staging --apply    clean, in one transaction
 *   node scripts/clean-deletion-orphans.js --env staging --validate validate addon_runs_conversation_fk
 *
 * Prints counts, never content. Take a database backup before --apply.
 *
 * Not orphans, left alone: add-on runs of a living conversation whose reply
 * row is gone. A turn that ended without text looks exactly the same, and its
 * runs are wanted.
 */
const path = require('path');
const fs = require('fs');

const GONE = 'NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = x.conversation_id)';
// [table, what it means, where, set?] — no `set` = delete.
const ORPHANS = [
  // The WhatsApp log (#1118): first what is found through a linked row, then the linked rows.
  ['whatsapp_events', 'status of a message of a gone conversation',
    `x.kind = 'status' AND x.wamid IN (SELECT x2.wamid FROM whatsapp_events x2 WHERE x2.kind = 'sent' AND x2.conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = x2.conversation_id))`],
  ['whatsapp_events', 'conversation and person gone (rest of the phone\'s rows)',
    `x.conversation_id IS NULL AND COALESCE(x.from_phone, x.to_phone) IN (
       SELECT COALESCE(x2.from_phone, x2.to_phone) FROM whatsapp_events x2 WHERE x2.conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = x2.conversation_id))
     AND NOT EXISTS (SELECT 1 FROM users u WHERE u.external_id = 'wa_' || COALESCE(x.from_phone, x.to_phone))`],
  ['whatsapp_events', 'conversation gone', `x.conversation_id IS NOT NULL AND ${GONE}`],
  ['addon_runs', 'conversation gone', GONE],
  ['context_data', 'conversation gone', `x.conversation_id IS NOT NULL AND ${GONE}`],
  ['context_data', 'user gone', 'NOT EXISTS (SELECT 1 FROM users u WHERE u.id = x.user_id)'],
  ['user_symptoms', 'conversation gone', `x.conversation_id IS NOT NULL AND ${GONE}`],
  ['trigger_events', 'conversation gone', GONE],
  ['error_events', 'conversation gone', `x.conversation_id IS NOT NULL AND ${GONE}`],
  ['protection_events', 'conversation gone (unlink)', `x.conversation_id IS NOT NULL AND ${GONE}`, 'conversation_id = NULL'],
  ['thinking_steps', 'conversation gone', GONE],
  ['messages', 'conversation gone', GONE],
  ['llm_usage', 'conversation gone (unlink)',
    `x.agent_name IS DISTINCT FROM 'hq' AND x.conversation_id ~ '^[0-9]{1,9}$' AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id::text = x.conversation_id)`,
    'conversation_id = NULL, user_id = NULL'],
  ['test_runs', 'simulation of a gone conversation (unlink)',
    `x.type = 'simulation' AND x.input->>'conversationId' ~ '^[0-9]{1,9}$' AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id::text = x.input->>'conversationId')`,
    `input = input - 'conversationId'`],
];

async function scan(query, { apply = false, log = console.log } = {}) {
  const out = {};
  for (const [table, what, where, set] of ORPHANS) {
    const cols = (await query(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [table])).rows.map(r => r.c);
    if (!cols.length || (/x\.conversation_id/.test(where) && !cols.includes('conversation_id'))) { log(`${table} — ${what}: not in this database`); continue; }
    const { rows: [{ n }] } = await query(`SELECT count(*)::int AS n FROM ${table} x WHERE ${where}`);
    if (apply && n) await query(set ? `UPDATE ${table} x SET ${set} WHERE ${where}` : `DELETE FROM ${table} x WHERE ${where}`);
    out[`${table}: ${what}`] = n;
    log(`${table} — ${what}: ${n}${apply && n ? (set ? ' unlinked' : ' deleted') : ''}`);
  }
  return out;
}

async function main() {
  const { Client } = require('pg');
  const { ENVIRONMENTS } = require('../builder/environments');
  const fail = msg => { console.error(`FAILED: ${msg}`); process.exit(1); };
  const args = process.argv.slice(2);
  const env = args.includes('--env') ? ENVIRONMENTS.find(e => e.id === args[args.indexOf('--env') + 1]) : null;
  if (!env) fail('usage: clean-deletion-orphans.js --env <id> [--apply | --validate]');
  if (env.frozen) fail(`${env.name} is frozen`);
  const file = path.join(__dirname, '..', env.db.credentialsFrom);
  if (!fs.existsSync(file)) fail(`missing ${env.db.credentialsFrom}`);
  const e = Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const write = args.includes('--apply') || args.includes('--validate');
  const client = new Client({
    host: env.db.host, port: 5432, database: e.DB_NAME, user: e.DB_USER, password: e.DB_PASSWORD,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000,
    options: write ? undefined : '-c default_transaction_read_only=on',
  });
  await client.connect();
  try {
    if (args.includes('--validate')) {
      await client.query('ALTER TABLE addon_runs VALIDATE CONSTRAINT addon_runs_conversation_fk');
      console.log('addon_runs_conversation_fk validated.');
      return;
    }
    console.log(`${env.name} — ${write ? 'CLEANING' : 'dry run, nothing is changed'}`);
    await client.query('BEGIN');
    await scan((t, v) => client.query(t, v), { apply: write });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(err.message);
  } finally {
    await client.end();
  }
}

module.exports = { scan, ORPHANS };
if (require.main === module) main();
