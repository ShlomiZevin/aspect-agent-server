const { google } = require('googleapis');
const path = require('path');
const fs = require('fs');
const gcsService = require('./gcs.service');
const storageAuth = require('./storageAuth');
const providerConfigService = require('./provider-config.service');

/**
 * Drive -> GCS sync service
 *
 * Mirrors each client's Google Drive source folder into the GCS bucket
 * (`aspect-clients-data`) that the data loaders read from. This closes the
 * previously-MANUAL "BI exports to Drive -> someone uploads to GCS" gap.
 *
 * Auth: a service account (storage-admin@aspect-agents) that is BOTH shared
 * (Viewer) on the client's Drive folder AND has write access to the bucket.
 * Drive scopes via gcloud ADC are blocked by Google ("App Blocked"), so we
 * authenticate with the same service-account key file that gcs.service uses.
 *
 * Only files whose content changed (md5) are re-uploaded, so a daily run is
 * cheap even with multi-GB files. Files stream Drive -> GCS directly (no local
 * disk), which matters on Cloud Run for the ~4 GB zer4u sales file.
 */

const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.readonly'];

/**
 * Per-client sync configuration.
 *  - mode 'passthrough'    : upload each Drive .csv under its own name (loader
 *                            keys on the exact *_CSV.csv Drive names).
 *  - mode 'canonical-match': rename each Drive file to the matching canonical
 *                            name already present in GCS (loader needs clean
 *                            Hebrew/English names, e.g. מכירות.csv not מכירות_CSV.csv).
 */
const CLIENTS = {
  zer4u: {
    folderId: '1nvWho7jR0uKtATwKCG2hvXIAC_kxCkgA',
    gcsPrefix: 'zer4u/',
    mode: 'canonical-match',
    // Pure Qlik-export dead weight the loader ignores (SKIP_TABLES in
    // reload-zer4u-zero-downtime.js). ~2.3 GB we never want to transfer.
    skipStems: new Set(['linktable', 'shorot kbla']),
  },
  hypertoy: {
    folderId: '19PCeLwdNJv2VYsb6iUOriNa8PEJmUoVO',
    gcsPrefix: 'hyper-toy/',
    mode: 'passthrough',
    skipStems: new Set(),
  },
  superhist: {
    // Set from the Data Loader → Configuration tab (superhist_drive_folder_id),
    // NOT hardcoded: the value that used to sit here ('1CDG5hJ…') was stale and
    // pointed at a folder holding ZolStock files, so a sync that fell back to it
    // (the DB key was briefly unregistered — see provider-config.service.js)
    // mirrored ZolStock CSVs into superhist/. With no code default, a missing
    // DB value fails the sync loudly instead of pulling the wrong folder.
    folderId: null,
    gcsPrefix: 'superhist/',
    // Passthrough: reload-superhist.js keys FILE_TO_TABLE on the exact Drive
    // names, Hebrew and all ("OrderLineהסופר החברתי_CSV.csv").
    mode: 'passthrough',
    // Nothing skipped on purpose. Qlik's own metadata files (Dim, Dim1,
    // Measure, Measures) and the 7-day helper are not loaded — they are left
    // out of FILE_TO_TABLE — but they are a kilobyte each, so mirroring them
    // costs nothing and keeps the raw delivery intact for audit. skipStems is
    // for bulk the transfer should not carry, like zer4u's 2.3 GB linktable.
    skipStems: new Set(),
  },
  bigud: {
    // Set from the Data Loader → Configuration tab (bigud_drive_folder_id),
    // like superhist: no code default, so a missing DB value fails the sync
    // loudly instead of pulling some other client's folder.
    folderId: null,
    gcsPrefix: 'bigud/',
    // Passthrough: reload-bigud.js keys FILE_TO_TABLE on the exact Drive names
    // ("ביגוד-Facts_CSV.csv"). The club and birthday files carry personal
    // data and are never loaded, so they are not transferred either; the
    // Qlik metadata files are a kilobyte each and stay, like superhist.
    mode: 'passthrough',
    skipStems: new Set([
      'ביגוד-havrei moadon',
      'ביגוד-birthday',
      'ביגוד-shnat i mimush',
    ]),
  },
  idan2000: {
    // Set from the Data Loader → Configuration tab (idan2000_drive_folder_id), like
    // bigud: no code default, so a missing DB value fails the sync loudly instead
    // of pulling some other client's folder. It is the SUB-folder
    // "עידן 2000 - מודל ראשי - קבצי CSV" — the parent also holds two Google Sheets.
    folderId: null,
    gcsPrefix: 'idan2000/',
    // Passthrough: reload-idan2000.js keys FILE_TO_TABLE on the exact Drive names
    // ("Mechirot_CSV.csv"). Nothing is skipped: the Qlik metadata files are a
    // kilobyte each and stay, like superhist.
    mode: 'passthrough',
    skipStems: new Set(),
  },
  tevanaot: {
    folderId: '1AVS2i7P2DSPWEWtKRAQhA08nkDiYGJe5',
    gcsPrefix: 'tevanaot/',
    // Passthrough: reload-tevanaot.js keys FILE_TO_TABLE on the exact QlikSense
    // export names ("Teva_Naot_Israel_SALES.csv", two Hebrew).
    mode: 'passthrough',
    // The Qlik export ships a 1.2GB LINK_TABLE bridge and ~1.8GB of Calendar
    // files that FILE_TO_TABLE deliberately ignores (keys self-resolve via
    // regexp — see reload-tevanaot.js). ~3GB we never want to transfer. The
    // tiny Dynamic_Report_* metadata files are left in (a KB each, like
    // superhist). Stems are normalizeStem()'d filenames, not table names.
    skipStems: new Set([
      'teva naot israel link table',
      'teva naot israel calendar',
      'teva naot israel calendargroupa',
      'teva naot israel calendargroupb',
    ]),
  },
  zolstock: {
    // Folder and GCS prefix come from the Data Loader Configuration tab.
    folderId: null,
    gcsPrefix: null,
    mode: 'passthrough',
    skipStems: new Set(),
    // Our own creative stock table (#106/#107, ~1.5 GB) - Reut keeps copies of
    // it in the import folder, and Drive names re-uploads "... (1).csv", so
    // match the name as a prefix rather than one exact stem.
    skipStemPattern: /^zolstock creative daily stock\b/,
  },
};

function isSkipped(cfg, stem) {
  return cfg.skipStems.has(stem) || !!cfg.skipStemPattern?.test(stem);
}

/**
 * Normalize a filename to a comparison stem:
 *   - drop the .csv extension
 *   - drop a trailing _CSV token (Reut's Drive naming convention)
 *   - lowercase, collapse runs of _/whitespace to a single space
 * Hyphens are preserved (INLFED.csv vs INLFED-1.csv stay distinct).
 */
function normalizeStem(basename) {
  return basename
    .replace(/\.csv$/i, '')
    .replace(/_csv$/i, '')
    .toLowerCase()
    .replace(/[_\s]+/g, ' ')
    .trim();
}

/** Drive md5Checksum is hex; GCS md5Hash is base64 — convert to compare. */
function hexToBase64(hex) {
  return Buffer.from(hex, 'hex').toString('base64');
}

// SA that is shared (Viewer) on the client Drive folders. On Cloud Run the
// runtime (compute) SA cannot mint a drive.readonly token via the metadata
// server — drive.readonly is a restricted scope — so we impersonate this SA,
// which yields a JWT-based token that can carry the Drive scope.
const DRIVE_IMPERSONATE_SA = process.env.DRIVE_SYNC_SA
  || 'storage-admin@aspect-agents.iam.gserviceaccount.com';

async function getDriveClient() {
  // A Lybi environment has no business in the BI customers' Drive, and must
  // not impersonate the account that has.
  if (storageAuth.adcOnly()) throw storageAuth.notConnected('Drive sync');

  // Preferred (Cloud Run): a service-account key JSON in DRIVE_SYNC_SA_KEY.
  // GoogleAuth signs a JWT locally and exchanges it at oauth2.googleapis.com/token
  // — the same path billing/DynamicKB use — so it does NOT depend on the
  // iamcredentials endpoint (which impersonation needs). The SA must be shared
  // (Viewer) on the client Drive folders.
  const inlineKey = process.env.DRIVE_SYNC_SA_KEY;
  if (inlineKey) {
    const credentials = JSON.parse(inlineKey);
    const auth = new google.auth.GoogleAuth({ credentials, scopes: DRIVE_SCOPES });
    return google.drive({ version: 'v3', auth });
  }

  // Local dev: a service-account key file mints the Drive scope directly.
  const keyFilePath = process.env.GOOGLE_APPLICATION_CREDENTIALS
    || path.join(__dirname, '..', 'storage-service-account-api-key.json');
  if (fs.existsSync(keyFilePath)) {
    const auth = new google.auth.GoogleAuth({ keyFile: keyFilePath, scopes: DRIVE_SCOPES });
    return google.drive({ version: 'v3', auth });
  }

  // Last resort: impersonate the Drive-shared SA via iamcredentials (requires the
  // runtime SA to have roles/iam.serviceAccountTokenCreator on DRIVE_IMPERSONATE_SA).
  const { Impersonated } = require('google-auth-library');
  const sourceClient = await new google.auth.GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  }).getClient();
  const authClient = new Impersonated({
    sourceClient,
    targetPrincipal: DRIVE_IMPERSONATE_SA,
    targetScopes: DRIVE_SCOPES,
    lifetime: 3600,
  });
  return google.drive({ version: 'v3', auth: authClient });
}

/** List all non-folder files in a Drive folder (handles pagination + shared drives). */
async function listDriveFiles(drive, folderId) {
  const files = [];
  let pageToken = null;
  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
      fields: 'nextPageToken, files(id, name, mimeType, md5Checksum, size, modifiedTime)',
      pageSize: 1000,
      pageToken,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    files.push(...res.data.files);
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return files;
}

/**
 * Build normalizedStem -> canonical GCS basename map from files already in the
 * bucket. These are the proven-correct names the loader expects, so we rename
 * Drive files to match them rather than guessing.
 */
async function buildCanonicalMap(gcsPrefix) {
  const gcsFiles = await gcsService.listCSVFiles(gcsPrefix);
  const map = new Map();
  const collisions = [];
  for (const f of gcsFiles) {
    const stem = normalizeStem(f.basename);
    if (map.has(stem) && map.get(stem) !== f.basename) {
      collisions.push(`${stem}: ${map.get(stem)} / ${f.basename}`);
    }
    map.set(stem, f.basename);
  }
  return { map, collisions };
}

/**
 * Resolves the effective sync config for a client: the coded CLIENTS entry
 * if one exists (folderId/gcsPrefix DB-overridable, mode/skipStems fixed),
 * or - for any other schema that's had a Drive folder ID set from the Data
 * Loader Configuration tab - a generic passthrough config. Returns null if
 * the client is unknown AND has no configured folder ID (Drive sync simply
 * isn't turned on for it).
 */
async function resolveClientConfig(client) {
  const base = CLIENTS[client];
  const [folderIdOverride, gcsPrefixOverride] = await Promise.all([
    providerConfigService.get(`${client}_drive_folder_id`),
    providerConfigService.get(`${client}_gcs_folder`),
  ]);

  if (!base && !folderIdOverride) return null;

  const effective = base || { mode: 'passthrough', skipStems: new Set(), folderId: null, gcsPrefix: null };
  return {
    ...effective,
    folderId: folderIdOverride || effective.folderId,
    gcsPrefix: gcsPrefixOverride || effective.gcsPrefix,
  };
}

/**
 * Sync one client's Drive folder into GCS.
 * @param {string} client - schema name
 * @param {Object} [opts]
 * @param {boolean} [opts.dryRun] - plan only, upload nothing
 * @param {(line:string)=>void} [opts.log] - progress sink (default console.log)
 * @returns {Promise<Object>} report
 */
async function syncClient(client, opts = {}) {
  const cfg = await resolveClientConfig(client);
  if (!cfg) throw new Error(`No Drive sync configured for '${client}' - set a Drive folder ID first.`);
  if (!cfg.folderId) throw new Error(`No Drive folder ID set for '${client}' yet.`);
  // Fail loudly rather than silently concatenating `null` into the GCS path below
  // (targetPath = cfg.gcsPrefix + targetBasename) — this actually happened for
  // zolstock on 2026-08-16 (gcsPrefix unset before the DB config was saved) and
  // wrote 5 files as e.g. "nullInventory_ZolStock_CSV.csv" in the bucket ROOT,
  // outside any client's folder, silently.
  if (!cfg.gcsPrefix) throw new Error(`No GCS folder configured for '${client}' yet - set it in Data Loader → Configuration → Import Folder first.`);

  const dryRun = !!opts.dryRun;
  const log = opts.log || console.log;
  const startedAt = Date.now();

  log(`[drive-sync] ${client}: starting (${dryRun ? 'DRY RUN' : 'LIVE'}) folder=${cfg.folderId} -> ${cfg.gcsPrefix}`);

  const drive = await getDriveClient();
  const driveFiles = (await listDriveFiles(drive, cfg.folderId))
    .filter(f => /\.csv$/i.test(f.name));
  log(`[drive-sync] ${client}: ${driveFiles.length} CSV file(s) in Drive`);

  let canonicalMap = null;
  let canonicalCollisions = [];
  if (cfg.mode === 'canonical-match') {
    const built = await buildCanonicalMap(cfg.gcsPrefix);
    canonicalMap = built.map;
    canonicalCollisions = built.collisions;
    if (canonicalCollisions.length) {
      log(`[drive-sync] ${client}: WARNING canonical-name collisions: ${canonicalCollisions.join('; ')}`);
    }
  }

  const report = {
    client, dryRun,
    uploaded: [], unchanged: [], skipped: [], unmapped: [], failed: [], missingCanonical: [],
  };
  const matchedStems = new Set();

  for (const file of driveFiles) {
    const stem = normalizeStem(file.name);

    if (isSkipped(cfg, stem)) {
      report.skipped.push({ name: file.name, reason: 'skip-table' });
      continue;
    }

    // Resolve destination basename
    let targetBasename;
    if (cfg.mode === 'passthrough') {
      targetBasename = file.name;
    } else {
      targetBasename = canonicalMap.get(stem);
      if (!targetBasename) {
        report.unmapped.push({ name: file.name, stem });
        continue;
      }
      matchedStems.add(stem);
    }

    const targetPath = cfg.gcsPrefix + targetBasename;

    // Skip unchanged files (md5 match)
    try {
      const gcsMeta = await gcsService.getFileMetadata(targetPath);
      if (gcsMeta && file.md5Checksum && gcsMeta.md5Hash === hexToBase64(file.md5Checksum)) {
        report.unchanged.push({ name: file.name, target: targetBasename });
        continue;
      }

      if (dryRun) {
        report.uploaded.push({ name: file.name, target: targetBasename, bytes: file.size, planned: true });
        log(`[drive-sync] ${client}: WOULD upload ${file.name} -> ${targetBasename} (${file.size} bytes)`);
        continue;
      }

      const res = await drive.files.get(
        { fileId: file.id, alt: 'media', supportsAllDrives: true },
        { responseType: 'stream' }
      );
      const up = await gcsService.uploadStream(res.data, targetPath, { contentType: 'text/csv' });
      report.uploaded.push({ name: file.name, target: targetBasename, bytes: up.size });
      log(`[drive-sync] ${client}: uploaded ${file.name} -> ${targetBasename} (${up.size} bytes)`);
    } catch (err) {
      report.failed.push({ name: file.name, target: targetBasename, error: err.message });
      log(`[drive-sync] ${client}: FAILED ${file.name} -> ${targetBasename}: ${err.message}`);
    }
  }

  // Validation: canonical GCS files that NO Drive file mapped to (skip-tables excluded)
  if (cfg.mode === 'canonical-match') {
    for (const [stem, basename] of canonicalMap.entries()) {
      if (isSkipped(cfg, stem)) continue;
      if (!matchedStems.has(stem)) report.missingCanonical.push(basename);
    }
  }

  report.durationMs = Date.now() - startedAt;
  log(`[drive-sync] ${client}: done in ${(report.durationMs / 1000).toFixed(1)}s — `
    + `uploaded=${report.uploaded.length} unchanged=${report.unchanged.length} `
    + `skipped=${report.skipped.length} unmapped=${report.unmapped.length} `
    + `missingCanonical=${report.missingCanonical.length} failed=${report.failed.length}`);

  return report;
}

module.exports = { syncClient, resolveClientConfig, getDriveClient, CLIENTS, normalizeStem, DRIVE_IMPERSONATE_SA };
