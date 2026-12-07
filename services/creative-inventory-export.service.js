/**
 * ZolStock creative store inventory - nightly refresh + Reut's link (#106 / #107)
 *
 * refresh(): reads Reut's two creative files straight from Drive, runs the
 * calculation in creative-inventory.service.js and writes the daily table to
 * GCS. It is skipped when neither input changed since the last run (md5s are
 * kept on the output object), so calling it every night is cheap. It runs
 * after zolstock's nightly Drive sync (scheduler-tick.service.js).
 *
 * The files sit in their own Drive folder today; Reut was asked to move them
 * into the main ZolStock folder. Both folders are searched and the newest copy
 * of each file wins, so the move needs no code change.
 *
 * The link: https://aspect-agents.web.app/zolstock/creative-stock/<token>/<file>.csv
 * Hosting proxies it to Cloud Run, which checks the token and answers with a
 * 302 to a short-lived signed GCS URL. A redirect rather than streaming the
 * body: the table is ~1 GB and Hosting cuts a proxied Cloud Run response at
 * 60s. The backend address never appears - only the storage URL, which expires.
 *
 * The token is a random secret kept as a private object in the bucket, not in
 * env or the admin config list: one link, for one consumer (Reut's Qlik).
 * Replacing that object revokes the link.
 *
 * The same table is also served at a plain keyless address,
 * /zolstock/intelligence/data/creative-stock (routes/intelligence-data.routes.js).
 */

const crypto = require('crypto');
const { Transform } = require('stream');
const { google } = require('googleapis');
const { Storage } = require('@google-cloud/storage');
const gcsService = require('./gcs.service');
const providerConfigService = require('./provider-config.service');
const driveToGcs = require('./drive-to-gcs.service');
const { writeDailyStock } = require('./creative-inventory.service');

const CREATIVE_FOLDER_ID = '1OHvMrdGc7ziRvdjylMso5RIJACOPjYAw';
// Renamed by Reut 2026-12-06 (were CustomerOrdersCreativeMaterials.csv /
// SalesCreativeMaterials.csv, creative items only).
const ENTRIES_FILE = 'InStock.csv';
const EXITS_FILE = 'Sales.csv';

const BUCKET = 'aspect-clients-data';
// Outside zolstock/ on purpose: the loader and the Drive sync own that prefix.
const OUTPUT_PATH = 'exports/zolstock/creative_daily_stock.csv';
const TOKEN_PATH = 'exports/zolstock/.creative_stock_token';
const DOWNLOAD_NAME = 'ZolStock_Creative_Daily_Stock.csv';
const SIGNED_URL_MINUTES = 60;
// Public mirror: https://storage.googleapis.com/aspect-public-exports/zolstock/creative_daily_stock.csv
const PUBLIC_BUCKET = 'aspect-public-exports';
const PUBLIC_PATH = 'zolstock/creative_daily_stock.csv';
// Bump when the output columns change, so the table rebuilds even though
// Reut's input files did not. 2 = added מק"ט + Priority customer (2026-10-13).
const FORMAT_VERSION = '2';

// Auth mirrors Drive sync exactly, so it works wherever that works. On Cloud
// Run there is no key: Drive is read by impersonating the Drive-shared service
// account and the bucket is written with the runtime identity - both already
// proven nightly by Drive sync. A local key (DRIVE_SYNC_SA_KEY, only in the
// local env file) is used when present, for running the script by hand.
function localKey() {
  return process.env.DRIVE_SYNC_SA_KEY ? JSON.parse(process.env.DRIVE_SYNC_SA_KEY) : null;
}

function bucket() {
  const key = localKey();
  const storage = key ? new Storage({ credentials: key }) : gcsService.storage;
  return storage.bucket(BUCKET);
}

function driveClient() {
  return driveToGcs.getDriveClient();
}

/**
 * A signed URL needs a service account to sign it. The runtime identity
 * cannot sign by itself, so we sign as the same Drive-shared account Drive
 * sync impersonates (the runtime may already mint tokens for it; signBlob is
 * the same grant). Storage only calls sign() and getCredentials() on the
 * client it is given, so a two-method adapter is enough.
 */
function signingBucket() {
  const key = localKey();
  let signer;
  if (key) {
    signer = {
      getCredentials: async () => ({ client_email: key.client_email }),
      sign: async blob => crypto.createSign('RSA-SHA256').update(blob).sign(key.private_key, 'base64'),
    };
  } else {
    const { Impersonated } = require('google-auth-library');
    let impersonated = null;
    const client = async () => {
      if (!impersonated) {
        const sourceClient = await new google.auth.GoogleAuth({
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        }).getClient();
        impersonated = new Impersonated({
          sourceClient,
          targetPrincipal: driveToGcs.DRIVE_IMPERSONATE_SA,
          targetScopes: ['https://www.googleapis.com/auth/cloud-platform'],
          lifetime: 3600,
        });
      }
      return impersonated;
    };
    signer = {
      getCredentials: async () => ({ client_email: driveToGcs.DRIVE_IMPERSONATE_SA }),
      sign: async blob => (await (await client()).sign(blob)).signedBlob,
    };
  }
  const storage = new Storage({ projectId: process.env.GCP_PROJECT_ID || 'aspect-agents' });
  storage.authClient = signer;
  return storage.bucket(BUCKET);
}

/** Newest copy of each input file across the creative and main ZolStock folders. */
async function findInputs(drive) {
  // The main folder is a bonus (where Reut may move the files); if the config
  // DB is unreachable - e.g. the script run by hand - the creative folder alone
  // still works.
  const mainFolder = await providerConfigService.get('zolstock_drive_folder_id').catch(() => null);
  const folders = [CREATIVE_FOLDER_ID, mainFolder].filter(Boolean);
  const found = {};
  for (const folderId of folders) {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false and (name = '${ENTRIES_FILE}' or name = '${EXITS_FILE}')`,
      fields: 'files(id, name, md5Checksum, modifiedTime, size)',
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    for (const f of res.data.files) {
      if (!found[f.name] || f.modifiedTime > found[f.name].modifiedTime) found[f.name] = f;
    }
  }
  for (const name of [ENTRIES_FILE, EXITS_FILE]) {
    if (!found[name]) throw new Error(`${name} not found in Drive folders ${folders.join(', ')}`);
  }
  return { entries: found[ENTRIES_FILE], exits: found[EXITS_FILE] };
}

/**
 * Streams a Drive file. Sales.csv is ~740 MB, too big to hold as one string.
 * The bytes are checked against Drive's md5 before the stream ends, so a cut
 * download fails the run instead of building the table from half a file.
 */
async function openDriveFile(drive, file) {
  const res = await drive.files.get({ fileId: file.id, alt: 'media', supportsAllDrives: true }, { responseType: 'stream' });
  const md5 = crypto.createHash('md5');
  const checked = new Transform({
    transform(chunk, _enc, cb) { md5.update(chunk); cb(null, chunk); },
    flush(cb) {
      const got = md5.digest('hex');
      cb(file.md5Checksum && got !== file.md5Checksum
        ? new Error(`${file.name}: download md5 ${got} does not match Drive's ${file.md5Checksum}`)
        : null);
    },
  });
  res.data.on('error', err => checked.destroy(err));
  return res.data.pipe(checked);
}

let running = null;

/**
 * Rebuilds the daily stock table in GCS when an input changed.
 * @param {Object} [opts]
 * @param {boolean} [opts.force] - rebuild even if the inputs are unchanged
 * @param {(line:string)=>void} [opts.log]
 */
function refresh(opts = {}) {
  // One run per instance at a time - the tick re-fires every minute of the
  // Drive sync window and a rebuild takes longer than that.
  if (!running) running = doRefresh(opts).finally(() => { running = null; });
  return running;
}

async function doRefresh({ force = false, log = console.log } = {}) {
  const result = await buildTable({ force, log });
  // Checked on every run, not only after a rebuild, so a copy that failed
  // once catches up the next night.
  result.publicCopy = await syncPublicCopy(log).catch(err => {
    log(`[creative-stock] public copy failed: ${err.message}`);
    return 'failed';
  });
  return result;
}

/**
 * Shlomi asked for a plain public storage link Reut can use with no tooling
 * (2026-10-15). The main bucket holds every client's raw data and has public
 * access prevention enforced, so the table is mirrored into a bucket that
 * holds only public exports. no-cache, so nobody gets yesterday's file from
 * Google's edge cache after the nightly rebuild.
 */
async function syncPublicCopy(log) {
  const src = bucket().file(OUTPUT_PATH);
  const dest = bucket().storage.bucket(PUBLIC_BUCKET).file(PUBLIC_PATH);
  const [[srcMeta], [destExists]] = await Promise.all([src.getMetadata(), dest.exists()]);
  if (destExists) {
    const [destMeta] = await dest.getMetadata();
    if (destMeta.md5Hash === srcMeta.md5Hash) return 'unchanged';
  }
  log(`[creative-stock] copying table to gs://${PUBLIC_BUCKET}/${PUBLIC_PATH}`);
  await src.copy(dest, { metadata: { cacheControl: 'no-cache', contentType: 'text/csv; charset=utf-8' } });
  return 'copied';
}

/** Rebuilds the GCS table when an input or the format changed. */
async function buildTable({ force, log }) {
  const drive = await driveClient();
  const inputs = await findInputs(drive);
  const out = bucket().file(OUTPUT_PATH);

  if (!force) {
    const [exists] = await out.exists();
    if (exists) {
      const [meta] = await out.getMetadata();
      const m = meta.metadata || {};
      if (m.entriesMd5 === inputs.entries.md5Checksum && m.exitsMd5 === inputs.exits.md5Checksum
          && m.formatVersion === FORMAT_VERSION) {
        return { action: 'unchanged' };
      }
    }
  }

  log(`[creative-stock] rebuilding from ${ENTRIES_FILE} (${inputs.entries.modifiedTime}) + ${EXITS_FILE} (${inputs.exits.modifiedTime})`);
  const upload = out.createWriteStream({
    resumable: true,
    contentType: 'text/csv; charset=utf-8',
    metadata: {
      metadata: {
        formatVersion: FORMAT_VERSION,
        entriesMd5: inputs.entries.md5Checksum,
        exitsMd5: inputs.exits.md5Checksum,
        entriesModified: inputs.entries.modifiedTime,
        exitsModified: inputs.exits.modifiedTime,
      },
    },
  });
  const done = new Promise((resolve, reject) => upload.on('finish', resolve).on('error', reject));
  const write = chunk => (upload.write(chunk) ? undefined : new Promise(r => upload.once('drain', r)));

  // BOM so Excel opens the Hebrew header correctly; Qlik ignores it.
  await write('﻿');
  let stats;
  try {
    stats = await writeDailyStock(
      () => openDriveFile(drive, inputs.entries),
      () => openDriveFile(drive, inputs.exits),
      write,
    );
  } catch (err) {
    // An unfinished resumable upload never replaces the object, so the
    // previous table stays live.
    upload.destroy(err);
    await done.catch(() => {});
    throw err;
  }
  upload.end();
  await done;

  log(`[creative-stock] wrote ${stats.rowsWritten} rows, ${stats.pairs} store x item pairs, last date ${stats.lastDate}`);
  return { action: 'rebuilt', ...stats };
}

/** The link secret, created on first use. */
async function getToken() {
  const f = bucket().file(TOKEN_PATH);
  const [exists] = await f.exists();
  if (exists) {
    const [buf] = await f.download();
    return buf.toString('utf8').trim();
  }
  const token = crypto.randomBytes(24).toString('base64url');
  await f.save(token, { contentType: 'text/plain', resumable: false, preconditionOpts: { ifGenerationMatch: 0 } })
    .catch(async err => {
      // Lost a create race: someone else's token is the real one.
      if (err.code !== 412) throw err;
    });
  const [buf] = await f.download();
  return buf.toString('utf8').trim();
}

let cachedToken = null;

async function verifyToken(given) {
  if (!cachedToken) cachedToken = await getToken();
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(cachedToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Short-lived signed URL for the current table, or null when not built yet. */
async function signedDownloadUrl() {
  const [exists] = await bucket().file(OUTPUT_PATH).exists();
  if (!exists) return null;
  const [url] = await signingBucket().file(OUTPUT_PATH).getSignedUrl({
    version: 'v4',
    action: 'read',
    expires: Date.now() + SIGNED_URL_MINUTES * 60 * 1000,
    responseDisposition: `attachment; filename="${DOWNLOAD_NAME}"`,
  });
  return url;
}

function publicLink(token, origin = 'https://aspect-agents.web.app') {
  return `${origin}/zolstock/creative-stock/${token}/${DOWNLOAD_NAME}`;
}

module.exports = { refresh, getToken, verifyToken, signedDownloadUrl, publicLink, OUTPUT_PATH };
