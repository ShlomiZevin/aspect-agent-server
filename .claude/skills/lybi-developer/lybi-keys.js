#!/usr/bin/env node
/**
 * Lybi runs only on Lybi's own model keys (Shlomi, 2026-12-01). The local aspect-agent-server/.env
 * holds another company's keys, so anything local for Lybi goes through here.
 *
 *   node lybi-keys.js ask --in brief.txt --out answer.md     wording / second opinion: GPT-6.1 Terra, medium thinking
 *   node lybi-keys.js run node scripts/test-builder-mcp.js   any command, with Lybi's model keys (cwd = where you are)
 *   node lybi-keys.js check                                  which OpenAI organization the key belongs to (no key shown)
 *
 * Only the model keys come from .env.production.staging. The database and the rest stay as the command has them.
 * A missing key stops here; it never falls back to another file.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const FILE = path.join(__dirname, '..', '..', '..', '.env.production.staging');
const KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'];
// The local .env names the other company's OpenAI organization. Set to empty so dotenv doesn't bring it back.
const BLANK = ['OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT_ID'];

function lybiEnv() {
  const env = { ...process.env };
  const text = fs.readFileSync(FILE, 'utf8');
  for (const k of KEYS) {
    const m = text.match(new RegExp(`^${k}=(.+)$`, 'm'));
    const v = m && m[1].trim().replace(/^(["'])(.*)\1$/, '$2');
    if (!v) throw new Error(`${k} is missing in .env.production.staging. Stopping: no other key may be used for Lybi.`);
    env[k] = v;
  }
  for (const k of BLANK) env[k] = '';
  return env;
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const env = lybiEnv();
  if (mode === 'ask') {
    if (rest.some(a => a === '--model' || a === '--env' || a === '--effort')) throw new Error('ask always runs GPT-6.1 Terra with medium thinking on Lybi\'s key.');
    const helper = path.join(os.homedir(), '.claude', 'skills', 'openai-leonardo', 'scripts', 'openai.js');
    const files = rest.map((a, i) => (['--in', '--out', '--system', '--image', '--schema'].includes(rest[i - 1]) ? path.resolve(a) : a));
    // cwd is fixed: the helper picks another project's key when it runs inside that project's folder
    const r = spawnSync(process.execPath, [helper, ...files, '--model', 'gpt-6.1-terra', '--effort', 'medium'], { env, cwd: __dirname, stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  if (mode === 'run' && rest.length) {
    const win = process.platform === 'win32' && /^(npm|npx)$/.test(rest[0]);
    const r = spawnSync(win ? `${rest[0]}.cmd` : rest[0], rest.slice(1), { env, stdio: 'inherit', shell: win });
    if (r.error) throw r.error;
    process.exit(r.status ?? 1);
  }
  if (mode === 'check') {
    const r = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` } });
    return console.log(r.status, 'OpenAI organization:', r.headers.get('openai-organization'));
  }
  throw new Error('Use: ask | run <command> | check');
}
main().catch(e => { console.error(e.message); process.exit(1); });
