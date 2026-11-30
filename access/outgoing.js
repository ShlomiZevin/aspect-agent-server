/**
 * This server reading ANOTHER environment (copying an agent from it): the
 * read key that environment issued for us, from `LYBI_ENV_KEY_<ID>`
 * (LYBI_ENV_KEY_STAGING, …). No key = a call without one, which is what an
 * environment without the lock expects. Never sent anywhere but that
 * environment's own server.
 */
function headersFor(env) {
  const key = env && process.env[`LYBI_ENV_KEY_${String(env.id).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/** The same, for a caller that holds the server's address only. */
function headersForServer(address) {
  const { ENVIRONMENTS } = require('../builder/environments');
  const clean = String(address || '').replace(/\/+$/, '');
  return headersFor(ENVIRONMENTS.find(e => e.server === clean));
}

module.exports = { headersFor, headersForServer };
