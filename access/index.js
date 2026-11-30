/**
 * The access lock of the Builder, Admin and the Builder MCP (board #1027,
 * #1028). What it is and how to run it: docs/guides/BUILDER_ACCESS.md.
 *
 * Off unless the environment sets LYBI_ACCESS (settings.js). server.js mounts
 * `gate` and `runtimeGuard` only then, so with the lock off no request passes
 * through this folder except GET /api/access/config.
 */

const settings = require('./settings');

const STAFF = ['builder', 'service', 'internal'];

/**
 * An outsider: the lock refuses (on) and this request carries no Builder
 * session, full service key or call of our own. Off / report → nobody is.
 */
function isOutsider(req) {
  if (!settings.enforcing()) return false;
  const p = req.access && req.access.principal;
  if (!p || !STAFF.includes(p.kind)) return true;
  return p.kind === 'service' && p.scope !== 'full';
}

module.exports = {
  settings,
  isOutsider,
  get gate() { return require('./gate').gate; },
  get router() { return require('./routes'); },
  get v1Guard() { return require('./v1Guard'); },
  get runtimeGuard() { return require('./runtimeGuard'); },
};
