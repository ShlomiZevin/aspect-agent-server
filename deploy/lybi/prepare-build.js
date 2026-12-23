#!/usr/bin/env node
/**
 * The source a Lybi environment is built from: the last commit, and nothing else.
 *
 *   node deploy/lybi/prepare-build.js --env-file .env.production.staging --project lybi-staging [--out <dir>] [--dry-run]
 *
 * `./deploy.sh staging` runs it and uploads the directory it prints (stdout;
 * everything else goes to stderr). `deploy.sh aspect` / `freeda` do not.
 *
 * Any failure stops the deploy:
 *   1. git      — no modified or untracked file, and HEAD is origin/master's tip.
 *   2. settings — the env file signs in as the server itself and names this
 *                 project's own buckets.
 *   3. lockfile — deploy/lybi/package-lock.json matches package.json.
 *   4. export   — HEAD minus EXCLUDE, plus that lockfile. Git-ignored files
 *                 (env files, key files, customer data) cannot get in.
 *   5. secrets  — no exported file contains a secret value from any env or key
 *                 file in the working folder, a key-shaped string, or is a
 *                 key/env file. Names are reported, never values.
 *
 * --dry-run runs everything, reports check 1 instead of stopping on it, lists
 * what would be uploaded and removes the export.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

// Tracked, but not for a Lybi server.
const EXCLUDE = [
  '.claude', '.vscode',
  'deploy',                                   // this folder; the lockfile is placed separately
  'verification',                             // test results
  '_livebrain_backup.json',
  'docs/guides/_noa-agents-deck.html',
  'agents/aspect/data-spec',                  // Aspect customers' documents
  'scripts/cloud-sql', 'scripts/check-db-status.js',   // other environments' database scripts
];

const LOCK = 'deploy/lybi/package-lock.json';

const PATTERNS = [
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----(?:\\n|\s)+[A-Za-z0-9+/=]{40}/],
  ['OpenAI key', /\bsk-(?:proj-|svcacct-|admin-)[A-Za-z0-9_-]{40,}/],
  ['Anthropic key', /\bsk-ant-[a-z0-9]+-[A-Za-z0-9_-]{60,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Google OAuth secret', /\bGOCSPX-[A-Za-z0-9_-]{20,}/],
  ['Pinecone key', /\bpcsk_[A-Za-z0-9_]{40,}/],
  ['GitHub token', /\b(?:ghp|gho|ghs)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{50,}/],
  ['Lybi key', /\blybi_(?:svc|mcp)_[0-9a-f]{12}_[0-9a-f]{40,48}\b/],
  ['Notion token', /\b(?:ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{43}\b)/],
];
// A key-shaped string that is a made-up one. Env-file values are never excused.
const PATTERN_OK = new Set(['scripts/test-error-center.js', 'scripts/test-builder-mcp.js']);

const BAD_NAME = /(?:^|\/)(?:\.env(?:\..*)?|[^/]*service-account[^/]*\.json|credentials\.json|[^/]*\.(?:pem|p12|pfx|key))$/i;
const SECRET_NAME = /KEY|PASS|SECRET|TOKEN|CREDENTIAL|DATABASE_URL|PRIVATE/i;
const isTemplate = name => /\.(?:template|example)$/.test(name);

class Refused extends Error {}
const say = (...a) => console.error(...a);
const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });

// ── 1. git ─────────────────────────────────────────────────────────

function checkGit(root) {
  const dirty = git(root, 'status', '--porcelain', '--untracked-files=normal').split('\n').filter(Boolean);
  if (dirty.length) {
    const shown = dirty.slice(0, 10).map(l => `     ${l}`).join('\n');
    throw new Refused(`the working folder has ${dirty.length} uncommitted change(s) — commit and push them first:\n${shown}`);
  }
  try {
    execFileSync('git', ['fetch', '--quiet', 'origin', 'master'], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 60000 });
  } catch { throw new Refused('could not read origin/master from GitHub, so it is unknown whether this commit is pushed'); }
  const head = git(root, 'rev-parse', 'HEAD').trim();
  const tip = git(root, 'rev-parse', 'FETCH_HEAD').trim();
  if (head !== tip) {
    const pushed = spawnSync('git', ['merge-base', '--is-ancestor', head, tip], { cwd: root }).status === 0;
    throw new Refused(pushed
      ? `this commit is behind origin/master (${tip.slice(0, 7)}); deploying it would roll back newer work — pull first`
      : `this commit is not on origin/master (${tip.slice(0, 7)}) — merge and push it first`);
  }
}

// ── 2. settings ────────────────────────────────────────────────────

function readEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i < 1 || /^\s*#/.test(line)) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
  }
  return out;
}

function checkSettings(env, project) {
  const bad = [];
  if (env.STORAGE_AUTH !== 'adc') bad.push('STORAGE_AUTH must be "adc"');
  if (env.BI_DATA !== 'off') bad.push('BI_DATA must be "off" — otherwise the BI tools run SQL on the platform database of this environment');
  for (const k of ['GCS_BUCKET_NAME', 'HQ_MEDIA_BUCKET']) {
    if (!env[k] || !env[k].startsWith(`${project}-`)) bad.push(`${k} must name one of this project's own buckets (${project}-…)`);
  }
  for (const k of ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_PRIVATE_KEY', 'HQ_DRIVE_SA_KEY', 'DRIVE_SYNC_SA_KEY']) {
    if (env[k]) bad.push(`${k} must not be set — this environment uses no key file`);
  }
  if (bad.length) throw new Refused(`the env file is not set for its own storage:\n${bad.map(b => `     ${b}`).join('\n')}`);
}

// ── 3. lockfile ────────────────────────────────────────────────────

function checkLock(root) {
  // Both as committed: the export is built from the commit, not from the disk.
  const show = f => { try { return JSON.parse(git(root, 'show', `HEAD:${f}`)); } catch { return null; } };
  const pkg = show('package.json');
  const lock = show(LOCK);
  if (!lock) throw new Refused(`${LOCK} is missing from the commit or unreadable`);
  const top = (lock.packages && lock.packages['']) || {};
  const drift = [];
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const a = pkg[group] || {};
    const b = top[group] || {};
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[name] !== b[name]) drift.push(`${name}: package.json ${a[name] || '(none)'}, lockfile ${b[name] || '(none)'}`);
      else if (!(lock.packages || {})[`node_modules/${name}`]) drift.push(`${name}: not resolved in the lockfile`);
    }
  }
  if (drift.length) {
    throw new Refused(`${LOCK} does not match package.json. Run npm install, copy package-lock.json over it and commit:\n${drift.map(d => `     ${d}`).join('\n')}`);
  }
}

// ── 4. export ──────────────────────────────────────────────────────

function exportHead(root, out) {
  const tar = path.join(os.tmpdir(), `lybi-build-${process.pid}-${Date.now()}.tar`);
  try {
    // autocrlf off: the same bytes whichever machine deploys. No `core.attributesFile` surprises either.
    git(root, '-c', 'core.autocrlf=false', 'archive', '--format=tar', '-o', tar, 'HEAD', '--', '.', ...EXCLUDE.map(p => `:(exclude,top)${p}`));
    // Relative paths: GNU tar reads "C:" as a remote host.
    execFileSync('tar', ['-xf', path.basename(tar), '-C', path.relative(path.dirname(tar), out).replace(/\\/g, '/') || '.'],
      { cwd: path.dirname(tar), stdio: ['ignore', 'ignore', 'pipe'] });
  } finally {
    fs.rmSync(tar, { force: true });
  }
  fs.writeFileSync(path.join(out, 'package-lock.json'), git(root, 'show', `HEAD:${LOCK}`));
}

function walk(dir, base = '') {
  const files = [];
  for (const e of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) files.push(...walk(dir, rel)); else files.push(rel);
  }
  return files.sort();
}

function checkExport(root, out, files) {
  const leaked = files.filter(f => EXCLUDE.some(x => f === x || f.startsWith(`${x}/`)));
  if (leaked.length) throw new Refused(`excluded files reached the export: ${leaked.slice(0, 10).join(', ')}`);
  const tracked = new Set(git(root, 'ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0'));
  const extra = files.filter(f => f !== 'package-lock.json' && !tracked.has(f));
  if (extra.length) throw new Refused(`files outside the commit reached the export: ${extra.slice(0, 10).join(', ')}`);
  for (const must of ['server.js', 'package.json', 'package-lock.json', 'Dockerfile', '.gcloudignore', '.dockerignore']) {
    // Without .gcloudignore gcloud falls back to .gitignore, which drops the lockfile.
    if (!files.includes(must)) throw new Refused(`${must} is missing from the export`);
  }
}

// ── 5. secrets ─────────────────────────────────────────────────────

/** Every env and key file lying around the working folder: value → where it is from. */
function knownSecrets(root, envFile) {
  const sources = new Set([path.resolve(root, envFile)]);
  // The main folder holds the env files; a worktree usually has none of its own.
  const main = git(root, 'worktree', 'list', '--porcelain').split('\n')[0].replace(/^worktree /, '').trim();
  const roots = [...new Set([root, main].map(p => path.resolve(p)))];
  for (const abs of roots.flatMap(r => ['', 'scripts', 'scripts/cloud-sql'].map(d => path.join(r, d)))) {
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs)) {
      if (isTemplate(name)) continue;
      if (/^\.env(\.|$)/.test(name) || /\.env$/.test(name) || /service-account.*\.json$/.test(name) || name === 'credentials.json') sources.add(path.join(abs, name));
    }
  }
  const secrets = new Map();
  const add = (value, label) => { if (typeof value === 'string' && value.length >= 8 && !secrets.has(value)) secrets.set(value, label); };
  for (const file of sources) {
    const label = path.relative(roots.find(r => file.startsWith(r + path.sep)) || root, file).replace(/\\/g, '/');
    if (file.endsWith('.json')) {
      let json = {};
      try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Refused(`could not read ${label} to check the build against it`); }
      if (json.private_key) { add(json.private_key, `${label}:private_key`); add(json.private_key.replace(/\n/g, '\\n'), `${label}:private_key`); }
      add(json.private_key_id, `${label}:private_key_id`);
      continue;
    }
    for (const [k, v] of Object.entries(readEnv(file))) {
      if (!SECRET_NAME.test(k)) continue;
      if ((/PRIVATE_KEY$/.test(k) && v.length < 200) || /^your[_-]/i.test(v)) continue;   // a placeholder, not a key
      add(v, `${label}:${k}`);
      const inUrl = /^[a-z]+:\/\/[^:/@]+:([^@]+)@/i.exec(v);
      if (inUrl) { add(inUrl[1], `${label}:${k}`); try { add(decodeURIComponent(inUrl[1]), `${label}:${k}`); } catch { /* not encoded */ } }
    }
  }
  return { secrets, sources: sources.size };
}

function checkSecrets(out, files, secrets) {
  const hits = [];
  for (const f of files) {
    if (BAD_NAME.test(f) && !isTemplate(f)) { hits.push(`${f}: a key or env file`); continue; }
    const text = fs.readFileSync(path.join(out, f)).toString('utf8');
    for (const [value, label] of secrets) if (text.includes(value)) hits.push(`${f}: contains ${label}`);
    if (!PATTERN_OK.has(f)) for (const [name, re] of PATTERNS) if (re.test(text)) hits.push(`${f}: looks like it holds a ${name}`);
  }
  if (hits.length) throw new Refused(`secrets in the build:\n${hits.map(h => `     ${h}`).join('\n')}`);
}

// ── run ────────────────────────────────────────────────────────────

function prepare({ root, envFile, project, out, dryRun = false, log = say }) {
  const dir = out || fs.mkdtempSync(path.join(os.tmpdir(), 'lybi-build-'));
  try {
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      if (fs.readdirSync(out).length) throw new Refused('the output folder is not empty');
    }
    try { checkGit(root); log('   git        ok'); }
    catch (e) { if (!dryRun || !(e instanceof Refused)) throw e; log(`   git        WOULD REFUSE: ${e.message}`); }
    checkSettings(readEnv(path.resolve(root, envFile)), project);
    log('   settings   ok');
    checkLock(root);
    log('   lockfile   ok');
    exportHead(root, dir);
    const files = walk(dir);
    checkExport(root, dir, files);
    log(`   export     ok — ${files.length} files from ${git(root, 'rev-parse', '--short', 'HEAD').trim()}`);
    const known = knownSecrets(root, envFile);
    checkSecrets(dir, files, known.secrets);
    log(`   secrets    ok — checked against ${known.secrets.size} values from ${known.sources} env/key files`);
    return { dir, files };
  } catch (err) {
    if (!out) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw err;
  }
}

function main(argv) {
  const arg = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const dryRun = argv.includes('--dry-run');
  const envFile = arg('env-file');
  const project = arg('project');
  if (!envFile || !project) { say('usage: prepare-build.js --env-file <file> --project <id> [--out <dir>] [--dry-run]'); return 2; }
  try {
    const { dir, files } = prepare({ root: path.join(__dirname, '..', '..'), envFile, project, out: arg('out'), dryRun });
    if (dryRun) {
      process.stdout.write(`${files.join('\n')}\n`);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } else {
      process.stdout.write(`${dir.replace(/\\/g, '/')}\n`);
    }
    return 0;
  } catch (err) {
    say(`\nDeploy stopped: ${err instanceof Refused ? err.message : (err.stderr ? String(err.stderr).trim() : err.message)}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { prepare, Refused, EXCLUDE, checkGit, checkLock, checkSettings, checkSecrets, knownSecrets, exportHead, readEnv };
