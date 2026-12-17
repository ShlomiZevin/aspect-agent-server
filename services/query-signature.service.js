/**
 * Signatures for the queries the chat ran, so they can be re-run safely.
 *
 * The full-table viewer, its Excel export and "fill my spreadsheet" re-run a
 * chat query on demand (rows are never stored — see thinking.service.js). They
 * used to take any {schema, sql} the browser sent and run it, with no login —
 * and every client's schema lives in the same database behind one pool, so any
 * SELECT over any client's data was one POST away (found 2026-12-17). Now the
 * server signs every {schema, sql} it generated when it hands a data table
 * out, and runs only a pair that carries its own signature.
 *
 * The secret is a provider_config row, made on first use and cached; a new
 * secret voids every outstanding signature (old tables are re-signed when a
 * conversation is reopened — conversation.service signs on the way out).
 */

const crypto = require('crypto');
const db = require('./db.pg');
const { providerConfig } = require('../db/schema');
const { eq } = require('drizzle-orm');

const SECRET_ROW = 'data_query_signing_secret';
let secretPromise = null;

function loadSecret() {
  const drizzle = db.getDrizzle();
  const read = async () => (await drizzle.select().from(providerConfig).where(eq(providerConfig.key, SECRET_ROW)).limit(1))[0]?.value || null;
  return (async () => {
    const found = await read();
    if (found) return found;
    await drizzle.insert(providerConfig).values({ key: SECRET_ROW, value: crypto.randomBytes(32).toString('base64url') })
      .onConflictDoNothing().returning({ key: providerConfig.key });
    return read(); // two first uses racing: only the row that landed is real
  })();
}

function secret() {
  if (!secretPromise) secretPromise = loadSecret().catch(err => { secretPromise = null; throw err; });
  return secretPromise;
}

const mac = (key, schema, sql) => crypto.createHmac('sha256', key).update(`${schema}\n${sql}`).digest('base64url');

/** @returns {Promise<string>} the signature of exactly this schema + SQL. */
async function sign(schema, sql) {
  return mac(await secret(), String(schema), String(sql));
}

/** @returns {Promise<boolean>} true only for a pair this server signed. */
async function verify(schema, sql, sig) {
  if (typeof sig !== 'string' || !sig || typeof schema !== 'string' || typeof sql !== 'string') return false;
  const expected = Buffer.from(mac(await secret(), schema, sql));
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** A data_table step's metadata, signed when it holds a database query. */
async function signStep(metadata) {
  if (!metadata || typeof metadata.sql !== 'string' || typeof metadata.schema !== 'string') return metadata;
  return { ...metadata, sig: await sign(metadata.schema, metadata.sql) };
}

module.exports = { sign, verify, signStep };
