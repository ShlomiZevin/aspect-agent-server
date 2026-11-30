/**
 * The service key a script uses on an environment whose access lock is on
 * (docs/guides/BUILDER_ACCESS.md). It lives in the git-ignored file
 * `.env.access.<env>` in the main server folder, written by
 * scripts/access-admin.js and never printed. No file = no key, which is what
 * an environment without the lock expects.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ENVIRONMENTS } = require('../../builder/environments');

const ROOT = path.join(__dirname, '..', '..');

/** The main folder holds the key files; a worktree has none of its own. */
function keyDir() {
  try {
    const main = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')[0].replace(/^worktree /, '').trim();
    return main || ROOT;
  } catch { return ROOT; }
}

const keyFile = envId => path.join(keyDir(), `.env.access.${envId}`);

function keyFor(env) {
  try {
    const m = /^LYBI_SERVICE_KEY=(\S+)/m.exec(fs.readFileSync(keyFile(env.id), 'utf8'));
    return m ? m[1] : null;
  } catch { return null; }
}

/** Headers for a call to `address` — {} for anything but a known environment's own server. */
function authHeaders(address) {
  const origin = (() => { try { return new URL(address).origin; } catch { return null; } })();
  const env = origin && ENVIRONMENTS.find(e => e.server === origin);
  const key = env && keyFor(env);
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/** Let the copy engine (access/outgoing.js) find the same keys. */
function exportEnvKeys() {
  for (const env of ENVIRONMENTS) {
    const name = `LYBI_ENV_KEY_${env.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
    const key = keyFor(env);
    if (key && !process.env[name]) process.env[name] = key;
  }
}

module.exports = { authHeaders, exportEnvKeys, keyFile };
