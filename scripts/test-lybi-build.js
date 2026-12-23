#!/usr/bin/env node
/**
 * Battery for "a Lybi environment runs on its own keys" — OFFLINE: no network,
 * no database, no real env file, no gcloud (a stub records its arguments).
 * Everything happens in throwaway folders with made-up secrets.
 *
 *   node scripts/test-lybi-build.js
 *
 *   A. prepare-build.js — every reason it must refuse, and the clean case
 *   B. deploy.sh — aspect / freeda unchanged; staging's options
 *   C. storageAuth — key file without STORAGE_AUTH, never with adc; fail closed
 *   D. HQ + server log page — a clean "not connected", before any spend
 *   E. safeError / logs — no customer value, the debugging facts stay
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let passes = 0; let fails = 0;
function check(name, ok, extra = '') {
  if (ok) { passes++; console.log(`  ok   ${name}`); } else { fails++; console.log(`  FAIL ${name} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lybi-build-test-'));
const write = (dir, f, text) => { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

// ── A ──────────────────────────────────────────────────────────────
console.log('\nA. prepare-build.js');
const { prepare } = require('../deploy/lybi/prepare-build.js');
const FAKE = 'fake-database-pass-4711';
const ENV = extra => `STORAGE_AUTH=adc\nBI_DATA=off\nGCS_BUCKET_NAME=lybi-staging-files\nHQ_MEDIA_BUCKET=lybi-staging-files\nDB_PASSWORD=${FAKE}\n${extra || ''}`;
const PKG = { name: 'x', dependencies: { a: '^1.0.0' }, devDependencies: { b: '2.0.0' } };
const LOCK = { lockfileVersion: 3, packages: { '': PKG, 'node_modules/a': { version: '1.0.1' }, 'node_modules/b': { version: '2.0.0' } } };
let n = 0;
function repo(mutate) {
  const dir = path.join(tmp, `repo${++n}`); const bare = path.join(tmp, `bare${n}.git`);
  fs.mkdirSync(dir);
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '--bare', bare]);
  g('init', '-q', '-b', 'master'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'core.autocrlf', 'false');
  g('remote', 'add', 'origin', bare);
  write(dir, '.gitignore', 'package-lock.json\n.env*\n*service-account*.json\ndata/\n');
  write(dir, 'package.json', JSON.stringify(PKG)); write(dir, 'deploy/lybi/package-lock.json', JSON.stringify(LOCK));
  for (const f of ['server.js', 'Dockerfile', '.gcloudignore', '.dockerignore']) write(dir, f, '// ok\n');
  write(dir, 'scripts/check-db-status.js', `const p='${FAKE}'`); write(dir, 'scripts/cloud-sql/x.js', `'${FAKE}'`);
  write(dir, 'scripts/reload.js', '1'); write(dir, 'verification/r.md', 'x');
  write(dir, '.env.production.staging', ENV()); write(dir, 'data/customer.pdf', 'x'); write(dir, 'storage-service-account-x.json', JSON.stringify({ private_key: 'FAKEKEYBODY'.repeat(9), private_key_id: 'feedfacefeedface' }));
  const commit = () => { g('add', '-A'); g('add', '-f', 'deploy/lybi/package-lock.json'); g('commit', '-qm', 'c', '--allow-empty'); };
  const push = () => g('push', '-q', 'origin', 'master');
  if (mutate) mutate({ dir, g, commit, push, write: (f, t) => write(dir, f, t) });
  if (!mutate || !mutate.manual) { commit(); push(); }
  return { dir, g };
}
const run = (dir, opts = {}) => { try { const r = prepare({ root: dir, envFile: '.env.production.staging', project: 'lybi-staging', log: () => {}, ...opts }); return { ok: true, ...r }; } catch (e) { return { ok: false, msg: e.message }; } };
const manual = fn => { fn.manual = true; return fn; };
function refuses(name, re, mutate, opts) {
  const r = run(repo(mutate).dir, opts);
  check(`refuses: ${name}`, !r.ok && re.test(r.msg), r.ok ? 'it passed' : r.msg);
  if (!r.ok) check(`  …without printing the secret`, !r.msg.includes(FAKE) && !r.msg.includes('FAKEKEYBODY'));
}

const good = run(repo().dir);
check('a clean pushed commit passes', good.ok, good.msg);
if (good.ok) {
  check('export = tracked files minus the excluded, plus the lockfile',
    JSON.stringify(good.files) === JSON.stringify(['.dockerignore', '.gcloudignore', '.gitignore', 'Dockerfile', 'package-lock.json', 'package.json', 'scripts/reload.js', 'server.js'].sort()), good.files.join());
  check('lockfile is the committed one', fs.readFileSync(path.join(good.dir, 'package-lock.json'), 'utf8') === JSON.stringify(LOCK));
  fs.rmSync(good.dir, { recursive: true, force: true });
}
refuses('a modified file', /uncommitted/, manual(({ commit, push, write: w }) => { commit(); push(); w('server.js', '// changed'); }));
refuses('an untracked file', /uncommitted/, manual(({ commit, push, write: w }) => { commit(); push(); w('new.js', '1'); }));
refuses('an unpushed commit', /not on origin/, manual(({ commit, push, write: w }) => { commit(); push(); w('server.js', '// 2'); commit(); }));
refuses('a commit behind origin/master', /behind origin/, manual(({ commit, push, write: w, g }) => { commit(); push(); w('server.js', '// 2'); commit(); push(); g('reset', '-q', '--hard', 'HEAD~1'); }));
refuses('no BI_DATA=off', /BI_DATA/, ({ write: w }) => w('.env.production.staging', ENV().replace('BI_DATA=off\n', '')));
refuses('no STORAGE_AUTH', /STORAGE_AUTH/, ({ write: w }) => w('.env.production.staging', ENV().replace('STORAGE_AUTH=adc\n', '')));
refuses("another project's bucket", /GCS_BUCKET_NAME/, ({ write: w }) => w('.env.production.staging', ENV().replace('GCS_BUCKET_NAME=lybi-staging-files', 'GCS_BUCKET_NAME=aspect-kb-files')));
refuses('a key file setting', /GOOGLE_APPLICATION_CREDENTIALS/, ({ write: w }) => w('.env.production.staging', ENV('GOOGLE_APPLICATION_CREDENTIALS=/x.json\n')));
refuses('lockfile missing or unreadable', /package-lock.json is missing/, ({ write: w }) => w('deploy/lybi/package-lock.json', 'not json'));
refuses('lockfile version drift', /does not match package\.json[\s\S]*a: package\.json \^1\.1\.0/, ({ write: w }) => w('package.json', JSON.stringify({ ...PKG, dependencies: { a: '^1.1.0' } })));
refuses('dependency missing from lockfile', /c: package\.json/, ({ write: w }) => w('package.json', JSON.stringify({ ...PKG, dependencies: { a: '^1.0.0', c: '1' } })));
refuses('an env-file secret in a tracked file', /server\.js: contains \.env\.production\.staging:DB_PASSWORD/, ({ write: w }) => w('server.js', `x='${FAKE}'`));
refuses("another env file's secret", /server\.js: contains \.env\.production\.aspect:API_TOKEN/, ({ write: w }) => { w('.env.production.aspect', 'API_TOKEN=other-env-secret-1\n'); w('server.js', "x='other-env-secret-1'"); });
refuses('a password inside a database URL', /contains \.env:DATABASE_URL/, ({ write: w }) => { w('.env', 'DATABASE_URL=postgres://u:pw-in-url-99@h/db\n'); w('server.js', "'pw-in-url-99'"); });
// The access lock's service keys (#1027): .env.access.<env> is read like any env file, and the shape alone stops a build.
const SVC = `lybi_svc_${'a1b2c3d4e5f6'}_${'0123456789abcdef'.repeat(3)}`;
refuses('a service key of .env.access.<env> in a tracked file', /server\.js: contains \.env\.access\.staging:LYBI_SERVICE_KEY/, ({ write: w }) => { w('.env.access.staging', `LYBI_SERVICE_KEY=${SVC}\n`); w('.env.access.staging.curl', `header = "Authorization: Bearer ${SVC}"\n`); w('server.js', `x='${SVC}'`); });
refuses('a service key nobody knows here', /server\.js: looks like it holds a Lybi key/, ({ write: w }) => w('server.js', `x='${SVC}'`));
refuses('a personal MCP link', /readme\.js: looks like it holds a Lybi key/, ({ write: w }) => w('readme.js', `// https://x/builder/mcp/k/lybi_mcp_${'0f1e2d3c4b5a'}_${'0123456789'.repeat(4)}/agents`));
refuses('a tracked .env.access file', /\.env\.access\.staging: a key or env file/, manual(({ dir, g, write: w, push }) => { w('.env.access.staging', 'X=1\n'); g('add', '-A'); g('add', '-f', 'deploy/lybi/package-lock.json', '.env.access.staging'); g('commit', '-qm', 'c'); push(); }));
refuses('a key file id', /private_key_id/, ({ write: w }) => w('server.js', "'feedfacefeedface'"));
refuses('a key-shaped string', /looks like it holds a Google API key/, ({ write: w }) => w('server.js', `'AIza${'a'.repeat(35)}'`));
refuses('a private key block', /holds a private key/, ({ write: w }) => w('server.js', `-----BEGIN PRIVATE ${'KEY'}-----\n${'A'.repeat(64)}`));
refuses('a tracked key file', /creds\.pem: a key or env file/, ({ write: w }) => w('creds.pem', 'x'));
{
  const { dir } = repo(manual(({ commit, push, write: w }) => { commit(); push(); w('new.js', '1'); }));
  const r = run(dir, { dryRun: true });
  check('dry-run reports the git check and goes on', r.ok && !r.files.includes('new.js'), r.msg);
  if (r.ok) fs.rmSync(r.dir, { recursive: true, force: true });
}

{
  // A new environment's settings file passes the settings check as it comes out of make-env-file.js.
  const dir = path.join(tmp, 'mkenv');
  write(dir, 'scripts/make-env-file.js', fs.readFileSync(path.join(ROOT, 'scripts/make-env-file.js'), 'utf8'));
  write(dir, '.env.production.aspect', 'NODE_ENV=production\nGCS_BUCKET_NAME=someone-elses-bucket\n');
  const mk = () => spawnSync(process.execPath, ['scripts/make-env-file.js', 'acme', '--project', 'lybi-acme', '--instance', 'lybi-acme-db', '--site', 'https://lybi-acme.web.app'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  const { readEnv, checkSettings } = require('../deploy/lybi/prepare-build.js');
  const r = mk(); const file = path.join(dir, '.env.production.acme');
  const e = r.status === 0 ? readEnv(file) : {};
  check('make-env-file: a new environment gets its own storage settings', e.STORAGE_AUTH === 'adc' && e.GCS_BUCKET_NAME === 'lybi-acme-files' && e.HQ_MEDIA_BUCKET === 'lybi-acme-files', r.stderr);
  let ok = true; try { checkSettings(e, 'lybi-acme'); } catch { ok = false; }
  check('make-env-file: and the deploy gate accepts them', ok);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('GCS_BUCKET_NAME=lybi-acme-files', 'GCS_BUCKET_NAME=lybi-acme-files-2')); mk();
  check('make-env-file: a re-run keeps the bucket', readEnv(file).GCS_BUCKET_NAME === 'lybi-acme-files-2');
}

// ── B ──────────────────────────────────────────────────────────────
console.log('\nB. deploy.sh');
const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
function deploy(args) {
  const dir = path.join(tmp, `deploy${++n}`); const bin = path.join(dir, 'bin');
  write(dir, 'deploy.sh', fs.readFileSync(path.join(ROOT, 'deploy.sh'), 'utf8').replace(/\r\n/g, '\n'));
  for (const t of ['aspect', 'freeda', 'staging']) write(dir, `.env.production.${t}`, 'A=1\n');
  write(dir, 'bin/gcloud', '#!/bin/bash\nprintf "%s|" "$@" >> "$LOG"; echo >> "$LOG"\n');
  write(dir, 'bin/node', '#!/bin/bash\nprintf "node %s|" "$@" >> "$LOG"; echo >> "$LOG"\n[ -n "$NODE_FAIL" ] && exit 1\nmkdir -p "$EXPORT_DIR"; touch "$EXPORT_DIR/server.js"; echo "$EXPORT_DIR"\n');
  for (const f of ['gcloud', 'node']) fs.chmodSync(path.join(bin, f), 0o755);
  const p = x => x.replace(/\\/g, '/');
  const log = path.join(dir, 'log');
  const r = spawnSync(BASH, ['-c', 'export PATH="$(cd bin && pwd):$PATH"; ./deploy.sh "$@"', 'x', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, LOG: p(log), EXPORT_DIR: p(path.join(dir, 'export')), ...(args.fail ? { NODE_FAIL: '1' } : {}) } });
  return { code: r.status, out: r.stdout + r.stderr, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [], exportDir: path.join(dir, 'export') };
}
const noYaml = s => s.replace(/\/tmp\/env-vars-\w+\.yaml/, 'YAML');
const COMMON = (svc, region, cpu, mem, sql) => `run|deploy|${svc}|--source|.|--platform|managed|--region|${region}|--allow-unauthenticated|--min-instances|1|--max-instances|3|--cpu|${cpu}|--memory|${mem}|--timeout|3600|--no-cpu-throttling|--set-cloudsql-instances|${sql}|--env-vars-file|YAML|`;
for (const [t, project, want] of [
  ['aspect', 'aspect-agents', COMMON('aspect-server', 'europe-west1', 1, '2Gi', 'aspect-agents:europe-west1:aspect-agents-db,aspect-agents:europe-west1:aspect-data-db')],
  ['freeda', 'menopause-bot', COMMON('freeda-agent-server', 'europe-west1', 2, '4Gi', 'menopause-bot:me-west1:lybi-db,aspect-agents:europe-west1:aspect-agents-db')],
]) {
  const r = deploy([t]);
  check(`${t}: exactly the old commands, folder upload, no build step`, r.code === 0 && r.log.length === 2 && r.log[0] === `config|set|project|${project}|` && noYaml(r.log[1]) === want, `\n${r.log.join('\n')}\n${r.out}`);
}
{
  const r = deploy(['staging']);
  check('staging: builds the export, not the folder', r.code === 0 && /^node .*prepare-build\.js/.test(r.log[0]) && /--source\|[^|]*\/export\|/.test(r.log[1]) && !/--source\|\.\|/.test(r.log[1]), r.log.join('\n') + r.out);
  check('staging: traffic as usual by default', !/no-traffic/.test(r.log[1] || ''));
  check('staging: never touches gcloud config', !r.log.some(l => l.startsWith('config|')));
  check('staging: export removed afterwards', !fs.existsSync(r.exportDir));
  const c = deploy(['staging', '--no-traffic', '--tag', 'keys1']);
  check('staging --no-traffic --tag', /\|--no-traffic\|--tag=keys1\|$/.test(c.log[1] || '') && /update-traffic lybi-server .*--to-latest/.test(c.out), c.log.join('\n') + c.out);
  const d = deploy(['staging', '--dry-run']);
  check('staging --dry-run deploys nothing', d.code === 0 && d.log.length === 1 && /--dry-run/.test(d.log[0]), d.log.join('\n'));
  const bad = Object.assign(['staging'], { fail: true });
  const f = deploy(bad);
  check('staging: a refused build stops before gcloud', f.code !== 0 && !f.log.some(l => l.startsWith('run|')), f.log.join('\n'));
  check('staging: unknown option stops', deploy(['staging', '--no-trafic']).code !== 0);
}

// ── C ──────────────────────────────────────────────────────────────
console.log('\nC. storageAuth');
const fresh = p => { delete require.cache[require.resolve(p)]; return require(p); };
const withEnv = (vars, fn) => {
  const keep = {};
  for (const k of ['STORAGE_AUTH', 'GCS_BUCKET_NAME', 'HQ_MEDIA_BUCKET', 'GOOGLE_APPLICATION_CREDENTIALS', 'HQ_DRIVE_SA_KEY']) { keep[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, vars);
  const back = () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
  let r; try { r = fn(); } catch (e) { back(); throw e; }
  return r && r.then ? r.finally(back) : (back(), r);
};
const throws = fn => { try { fn(); return null; } catch (e) { return e; } };
const storageAuth = require('../services/storageAuth');
const keyFile = path.join(tmp, 'some-key.json'); fs.writeFileSync(keyFile, '{}');
check('unset: the key file is used', withEnv({ GOOGLE_APPLICATION_CREDENTIALS: keyFile }, () => storageAuth.keyFile()) === keyFile);
check('unset: no key file → own identity', withEnv({ GOOGLE_APPLICATION_CREDENTIALS: path.join(tmp, 'nope') }, () => storageAuth.keyFile()) === null);
check('adc: a present key file is ignored', withEnv({ STORAGE_AUTH: 'adc', GOOGLE_APPLICATION_CREDENTIALS: keyFile }, () => storageAuth.keyFile()) === null);
{
  // BI_DATA (services/biData.js): no BI pool, so nothing runs SQL on the platform's own tables.
  const bi = () => fresh('../services/biData');
  const withBi = (v, fn) => { const was = process.env.BI_DATA; if (v === undefined) delete process.env.BI_DATA; else process.env.BI_DATA = v; try { return fn(); } finally { if (was === undefined) delete process.env.BI_DATA; else process.env.BI_DATA = was; } };
  check('BI_DATA unset: as always', withBi(undefined, () => bi().off()) === false);
  check('BI_DATA=off is off', withBi('off', () => bi().off()) === true);
  check('BI_DATA typo is refused', !!throws(() => withBi('of', () => bi().off())));
  const codes = [];
  const pool = bi().refusingPool();
  pool.query('select 1').catch(e => codes.push(e.code));
  pool.connect().catch(e => codes.push(e.code));
  pool.query('x', [], e => codes.push(e.code));
  setImmediate(() => { if (codes.join() !== 'no_bi_data,no_bi_data,no_bi_data') { console.log('FAIL  refusing pool: ' + codes.join()); process.exitCode = 1; } });
  const src = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const z = src('services/db.zer4u.js');
  check('the BI pool checks BI_DATA before it looks at DB_*', z.indexOf('biData.off()') > 0 && z.indexOf('biData.off()') < z.indexOf('process.env.DB_HOST'));
  const server = src('server.js');
  for (const route of ['/api/data-query/rerun', '/api/data-query/export-excel', '/api/admin/optimization-jobs']) {
    check(`${route}: guarded`, server.includes(`app.post('${route}', require('./services/biData').only`));
  }
  check('runBiSql itself refuses (the spreadsheet fill)', /async function runBiSql\(schema, sql\) \{\s+if \(require\('\.\/services\/biData'\)\.off\(\)\) throw/.test(server));
}
check('a typo is refused, not ignored', !!throws(() => withEnv({ STORAGE_AUTH: 'ADC' }, () => storageAuth.keyFile())));
check('unset: the old default bucket', withEnv({}, () => fresh('../services/storage.service').bucketName) === 'aspect-kb-files');
check('adc: own bucket', withEnv({ STORAGE_AUTH: 'adc', GCS_BUCKET_NAME: 'lybi-staging-files' }, () => fresh('../services/storage.service').getBucket().name) === 'lybi-staging-files');
check('adc without a bucket: every call fails, no default', /GCS_BUCKET_NAME is missing/.test((withEnv({ STORAGE_AUTH: 'adc' }, () => throws(() => fresh('../services/storage.service').getBucket())) || {}).message));
check('adc: BI file client carries no key file', withEnv({ STORAGE_AUTH: 'adc', GOOGLE_APPLICATION_CREDENTIALS: keyFile }, () => !fresh('../services/gcs.service').storage.authClient.jsonContent && !fresh('../services/gcs.service').storage.authClient.keyFilename));
check('unset: BI file client keeps its key file', withEnv({ GOOGLE_APPLICATION_CREDENTIALS: keyFile }, () => fresh('../services/gcs.service').storage.authClient.keyFilename) === keyFile);

// ── D ──────────────────────────────────────────────────────────────
console.log('\nD. Not connected, cleanly');
// HQ's modules want a database: a stub, so nothing can reach a real one.
const stub = new Module(require.resolve('../services/db.pg')); stub.loaded = true;
const queries = []; stub.exports = { query: async (q, p) => { queries.push(q); return { rows: [{ gcs_path: 'hq/x' }] }; } };
(async () => {
  const realDb = require.resolve('../services/db.pg');
  const dbModule = fresh('../services/db.pg');       // E uses the real query() with a fake pool
  require.cache[realDb] = stub;
  await withEnv({ STORAGE_AUTH: 'adc', HQ_MEDIA_BUCKET: 'lybi-staging-files' }, async () => {
    const media = fresh('../hq/services/media.service');
    const e = await media.store(Buffer.from('x'), {}).then(() => null, x => x);
    check('HQ media: clear message, 503', e && e.status === 503 && /HQ file storage is not connected/.test(e.message), e && e.message);
    check('HQ media: nothing written to the database', !queries.some(q => /INSERT/.test(q)));
    check('HQ media: deleting a row does not crash', await media.remove(1).then(() => true, () => false));
    const drive = fresh('../hq/connectors/drive.connector');
    check('HQ Drive: shown as not connected even with a key file beside it', drive.isConfigured() === false);
    const d = await drive.list().then(() => null, x => x);
    check('HQ Drive: clear message, 503', d && d.status === 503 && /not connected/.test(d.message), d && d.message);
    const sync = await fresh('../services/drive-to-gcs.service').getDriveClient?.().then(() => null, x => x);
    check('BI Drive sync: no impersonation', sync && /Drive sync is not connected/.test(sync.message), sync && sync.message);
    const { google } = require('googleapis');
    const real = google.logging; let calls = 0;
    google.logging = () => ({ entries: { list: async () => { calls++; throw Object.assign(new Error('PERMISSION_DENIED secret-detail'), { code: 403 }); } } });
    const l = await fresh('../services/cloud-run-logs.service').fetchLogs({}).then(() => null, x => x);
    check('server log page: clear message, one call, no retry', l && l.status === 503 && /server log page is not connected/i.test(l.message) && calls === 1, l && l.message);
    google.logging = real;
  });

  // ── E ────────────────────────────────────────────────────────────
  console.log('\nE. Logs without customer values');
  const { safeError, paramShape, keysOf } = require('../services/safeError');
  const V = '0501234567';
  const pg = o => Object.assign(new Error(o.message), { severity: 'ERROR', routine: 'r', ...o });
  const text = o => JSON.stringify(o);
  const dup = safeError(pg({ message: 'duplicate key value violates unique constraint "u_phone"', code: '23505', detail: `Key (phone)=(${V}) already exists.`, table: 'users', constraint: 'u_phone', where: V }));
  check('unique violation: value gone, constraint/table/code stay', !text(dup).includes(V) && dup.constraint === 'u_phone' && dup.table === 'users' && dup.code === '23505');
  const inv = safeError(pg({ message: `invalid input syntax for type integer: "${V}"`, code: '22P02' }));
  check('bad value: message hidden, code stays', !text(inv).includes(V) && inv.code === '22P02');
  check('missing column: message kept', /column "x" does not exist/.test(safeError(pg({ message: 'column "x" does not exist', code: '42703' })).message));
  check('syntax error: message hidden', !text(safeError(pg({ message: `syntax error at or near "${V}"`, code: '42601' }))).includes(V));
  let j; try { JSON.parse(`{"phone":${V}x}`); } catch (e) { j = e; }
  check('JSON.parse error: text hidden', !text(safeError(j)).includes(V) && safeError(j).at.length > 0);
  check('connection error: message kept', safeError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })).message === 'connect ECONNREFUSED');
  check('a non-error value is not printed', !text(safeError(V)).includes(V));
  check('params by count and type', paramShape([V, 1, null, new Date()]) === '4 (string, number, null, date)');
  check('object by key names', keysOf({ phone: V }) === 'phone');

  const lines = []; const real = { log: console.log, warn: console.warn, error: console.error };
  const capture = async fn => { lines.length = 0; for (const k of Object.keys(real)) console[k] = (...a) => lines.push(a.map(x => typeof x === 'string' ? x : require('util').inspect(x, { depth: 5 })).join(' ')); try { await fn(); } finally { Object.assign(console, real); } return lines.join('\n'); };
  dbModule.pool = { query: async () => { throw pg({ message: `invalid input syntax for type integer: "${V}"`, code: '22P02', detail: V }); } };
  const q = await capture(() => dbModule.query('SELECT * FROM t WHERE phone = $1', [V]).catch(() => {}));
  check('db.pg query(): statement and code logged, value not', q.includes('WHERE phone = $1') && q.includes('22P02') && !q.includes(V), q);
  const reg = fresh('../services/function-registry'); reg.register('f', async () => ({}));
  const fr = await capture(() => reg.executeByName('f', { phone: V }));
  check('function-registry: names only', fr.includes('phone') && !fr.includes(V), fr);
  const { commonTools } = (m => ({ commonTools: m.commonTools || m }))(fresh('../crew/utils/common-tools'));
  if (commonTools.updateField) {
    const ct = await capture(() => commonTools.updateField.handler({ fieldName: 'phone', fieldValue: V }));
    check('common-tools: field name only', ct.includes('phone') && !ct.includes(V), ct);
  }
  const src = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  check('addonRunner: rejected values never in a log call', !/console\.\w+\([^\n]*JSON\.stringify\((?:wrong|w\.value)\)/.test(src('builder/runtime/addonRunner.js')));
  check('triggerDispatcher: the condition\'s why never in a log call', !/console\.\w+\([^\n]*failed\.why/.test(src('builder/runtime/triggerDispatcher.js')));
  const df = /function describeFailed[\s\S]*?\n}/.exec(src('builder/runtime/triggerDispatcher.js').replace(/\r\n/g, '\n'))[0];
  const describeFailed = new Function(`${df}; return describeFailed;`)();
  check('triggerDispatcher: says which condition and field', describeFailed([{ type: 'field', field: 'city' }], [{ ok: false, type: 'field', why: `city=${V}` }]) === 'condition 1 of 1, field on city');
  check('runtimeRoute: no raw error object in a log', !/console\.error\([^\n]*, err\);/.test(src('builder/routes/runtimeRoute.js')));
  check('whatsapp bridge: no phone or text', !/console\.\w+\([^\n]*(\$\{phone\}|text\.substring)/.test(src('whatsapp/bridge.service.js')));
  check('FieldsExtractor: no messages or values', !/console\.\w+\([^\n]*(messagesText|collectedSummary|\$\{responseText\}|JSON\.stringify)/.test(src('crew/micro-agents/FieldsExtractorAgent.js')));
})().catch(e => { fails++; console.log('  FAIL crashed:', e.stack); }).finally(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
});
