/**
 * The server calling itself (simulated turns, load tests, the dedicated
 * simulation service): a short-lived signed statement "this is us, on behalf
 * of <who>". Nothing to configure — every instance of an environment shares
 * the secret through its database.
 *
 * It is attached only to an address that is OURS. A load test sends its turns
 * to the address its release came in on, and that comes from request headers
 * (or the release's own body), so without this check anyone releasing a test
 * could have our credential sent to a server of their choosing.
 */

const { sign, open } = require('./secret');
const settings = require('./settings');
const environments = require('../builder/environments');

const MINUTES = 10;

function ours(address) {
  let u;
  try { u = new URL(address); } catch { return false; }
  const port = String(process.env.PORT || 3000);
  if (['127.0.0.1', 'localhost'].includes(u.hostname) && u.port === port) return true;
  if (u.protocol !== 'https:') return false;
  const here = environments.currentEnvironment(null);
  if (here && here.hosts.includes(u.host)) return true;
  try { return new URL(process.env.SIMULATION_SERVICE_URL).host === u.host; } catch { return false; }
}

/**
 * Headers for a call of ours to `address` (full URL). `{}` when the lock is
 * off (the call is exactly the old one) or the address is not ours.
 */
async function headersFor(address, by) {
  if (!settings.enabled() || !ours(address)) return {};
  const exp = Math.floor(Date.now() / 1000) + MINUTES * 60;
  return { Authorization: `Bearer ${await sign('int', { by: by ? String(by).slice(0, 120) : null, exp })}` };
}

/** { by } or null. */
async function verify(token) {
  const p = await open('int', token);
  return p && typeof p.exp === 'number' ? { by: p.by || null } : null;
}

module.exports = { headersFor, verify, ours };
