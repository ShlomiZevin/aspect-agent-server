#!/usr/bin/env node
/**
 * The access lock's administration (docs/guides/BUILDER_ACCESS.md), until
 * there are screens for it. The environment is named explicitly and resolved
 * from builder/environments.js — never the local .env. Never prints a key.
 *
 *   node scripts/access-admin.js list    --env staging
 *   node scripts/access-admin.js key     --env staging --label "team scripts" [--scope full|read]
 *        a new service key, written into .env.access.<env> (git-ignored) with
 *        a curl config beside it: curl -K .env.access.<env>.curl <url>
 *   node scripts/access-admin.js key     --env staging --label "copy to acme" --scope read --into .env.production.acme
 *        a read key for ANOTHER environment's server, written into its env
 *        file as LYBI_ENV_KEY_<ENV>
 *   node scripts/access-admin.js revoke  --env staging --id <key id>
 *   node scripts/access-admin.js block   --env staging --email x@lybi.ai
 *   node scripts/access-admin.js unblock --env staging --email x@lybi.ai
 *   node scripts/access-admin.js roster  --env staging --email x@lybi.ai --name "Their name on the board"
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { Pool } = require('pg');
const { ENVIRONMENTS } = require('../builder/environments');
const { createServiceKey } = require('../access/keys');
const { keyFile } = require('./lib/envKey');

const [cmd, ...args] = process.argv.slice(2);
const opt = k => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
const fail = msg => { console.error(`❌ ${msg}`); process.exit(1); };

const env = ENVIRONMENTS.find(e => e.id === opt('env'));
if (!['list', 'key', 'revoke', 'block', 'unblock', 'roster'].includes(cmd) || !env) {
  fail(`usage: access-admin.js list|key|revoke|block|unblock|roster --env <${ENVIRONMENTS.map(e => e.id).join('|')}> …`);
}
if (env.frozen) fail(`${env.name} is frozen — the lock is not there`);
if (!env.db) fail(`no database entry for ${env.id} in builder/environments.js`);

const dir = path.dirname(keyFile(env.id));
const inDir = f => path.join(dir, f);
if (!fs.existsSync(inDir(env.db.credentialsFrom))) fail(`missing ${env.db.credentialsFrom} (credentials for ${env.name})`);
const read = f => Object.fromEntries(fs.readFileSync(f, 'utf8').split(/\r?\n/)
  .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

/** Set one line of an env file, keeping everything else as it is. */
function setLine(file, name, value) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  fs.writeFileSync(file, re.test(text) ? text.replace(re, () => line) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
}

const when = d => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : 'never');

async function main(q) {
  const email = String(opt('email') || '').trim().toLowerCase();
  if (['block', 'unblock', 'roster'].includes(cmd) && !email) fail('--email is needed');

  if (cmd === 'list') {
    console.log(`Who may open the Builder on ${env.name}:`);
    for (const r of (await q('SELECT kind, value, note FROM builder_access ORDER BY kind, value')).rows) console.log(`  ${r.kind} ${r.value}${r.note ? ` — ${r.note}` : ''}`);
    console.log('People who signed in:');
    for (const r of (await q('SELECT * FROM builder_people ORDER BY email')).rows) console.log(`  ${r.email} — last ${when(r.last_signed_in_at)}${r.roster_name ? ` — board: ${r.roster_name}` : ''}${r.blocked_at ? ' — BLOCKED' : ''}`);
    console.log('Keys:');
    for (const r of (await q('SELECT * FROM access_keys ORDER BY created_at')).rows) console.log(`  ${r.id} ${r.kind}/${r.scope} ${r.email || r.label} — made ${when(r.created_at)}, last used ${when(r.last_used_at)}${r.revoked_at ? ' — OFF' : ''}`);
  } else if (cmd === 'key') {
    const scope = opt('scope') || 'full';
    const into = opt('into');
    if (into && scope !== 'read') fail('a key for another server is --scope read');
    if (into && !/^\.env\.production\.[a-z0-9-]+$/.test(into)) fail('--into is another environment\'s env file: .env.production.<env>');
    if (into && !fs.existsSync(inDir(into))) fail(`missing ${into}`);
    const { id, key } = await createServiceKey({ label: opt('label'), scope, by: os.userInfo().username }, q);
    if (into) {
      setLine(inDir(into), `LYBI_ENV_KEY_${env.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`, key);
      console.log(`✅ key ${id} (${scope}) written into ${into}; deploy that environment for it to take effect`);
    } else {
      setLine(keyFile(env.id), 'LYBI_SERVICE_KEY', key);
      fs.writeFileSync(`${keyFile(env.id)}.curl`, `header = "Authorization: Bearer ${key}"\n`);
      console.log(`✅ key ${id} (${scope}) written into ${path.basename(keyFile(env.id))} (git-ignored)`);
    }
  } else if (cmd === 'revoke') {
    const { rowCount } = await q('UPDATE access_keys SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL', [opt('id'), os.userInfo().username]);
    console.log(rowCount ? '✅ off' : 'No live key with that id.');
  } else if (cmd === 'roster') {
    const { rowCount } = await q('UPDATE builder_people SET roster_name = $2 WHERE email = $1', [email, opt('name') || null]);
    console.log(rowCount ? '✅ saved' : 'They have not signed in yet.');
  } else {
    const { rowCount } = cmd === 'block'
      ? await q('INSERT INTO builder_people (email, blocked_at, blocked_by) VALUES ($1, now(), $2) ON CONFLICT (email) DO UPDATE SET blocked_at = now(), blocked_by = EXCLUDED.blocked_by', [email, os.userInfo().username])
      : await q('UPDATE builder_people SET blocked_at = NULL, blocked_by = NULL WHERE email = $1', [email]);
    console.log(rowCount ? `✅ ${cmd}ed ${email} (within 30 seconds everywhere)` : 'No such person.');
  }
}

(async () => {
  const e = read(inDir(env.db.credentialsFrom));
  const pool = new Pool({
    host: env.db.host, port: 5432, database: e.DB_NAME, user: e.DB_USER, password: e.DB_PASSWORD,
    ssl: { rejectUnauthorized: false }, max: 1, connectionTimeoutMillis: 15000,
  });
  try { await main((sql, params) => pool.query(sql, params)); } catch (err) { fail(err.message); } finally { await pool.end(); }
})();
