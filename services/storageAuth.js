/**
 * How this environment signs in to Google — the one switch.
 *
 * STORAGE_AUTH unset (Aspect, Freeda, a local run): as always. A service
 * account key file in the server folder is used when there is one, and the
 * buckets have their old defaults.
 *
 * STORAGE_AUTH=adc (a Lybi environment): the server works as its own Cloud
 * Run identity and NEVER as a key file, even if one is lying in the folder.
 * Every bucket must be named by the environment — no default, so a missing
 * setting fails instead of landing in another company's bucket. What has no
 * identity of its own there (HQ's Drive and media, the BI Drive sync) says so
 * with `notConnected`.
 */
const path = require('path');
const fs = require('fs');

const STORAGE_KEY_FILE = path.join(__dirname, '..', 'storage-service-account-api-key.json');

function adcOnly() {
  const mode = process.env.STORAGE_AUTH || '';
  if (mode && mode !== 'adc') {
    // A typo must not quietly fall back to a key file.
    throw new Error('STORAGE_AUTH must be "adc" or not set at all');
  }
  return mode === 'adc';
}

/** The key file to sign in with, or null = the server's own identity (ADC). */
function keyFile() {
  if (adcOnly()) return null;
  const file = process.env.GOOGLE_APPLICATION_CREDENTIALS || STORAGE_KEY_FILE;
  return fs.existsSync(file) ? file : null;
}

/** The bucket named by `envName`; `fallback` applies only outside adc mode. */
function bucketName(envName, fallback) {
  const name = process.env[envName];
  if (name) return name;
  if (adcOnly()) throw new Error(`File storage is not set up in this environment (${envName} is missing).`);
  return fallback;
}

/** A clean "not in this environment" error; routes answer it with 503. */
function notConnected(what) {
  const err = new Error(`${what} is not connected in this environment.`);
  err.status = 503;
  err.code = 'not_connected';
  return err;
}

module.exports = { adcOnly, keyFile, bucketName, notConnected };
