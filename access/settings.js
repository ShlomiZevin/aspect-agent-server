/**
 * The access lock's settings (board #1027) — read from the environment of
 * the server, on purpose nowhere else:
 *
 *   LYBI_ACCESS                unset / off → the lock does not exist: the
 *                              gate is not mounted and every request runs
 *                              exactly as before it was written (Aspect).
 *                              report → nobody is refused; what WOULD be
 *                              refused is logged, and the Builder offers
 *                              sign-in.
 *                              on → default-deny (access/manifest.js).
 *   LYBI_ACCESS_MCP_OPEN_UNTIL ISO time. While `on` and before it, the old
 *                              address /builder/mcp (no personal key) still
 *                              answers reads, and says how to switch.
 *   LYBI_ACCESS_CUSTOMER       on → a customer's conversation is served only
 *                              to its owner (customer.js). Its own switch,
 *                              turned on last.
 *   LYBI_ACCESS_CUSTOMER_TABS_UNTIL  ISO time. Until then, a /go tab that has
 *                              been open since before pages had tokens goes
 *                              on writing in its conversation.
 *   LYBI_ENV_KEY_<ENV>         this server's read key for another environment
 *                              (copying an agent from it) — access/outgoing.js.
 *
 * The switch back is the same variable: LYBI_ACCESS=off. A value that is
 * none of the three stops the server from starting — a typo must never
 * silently open the lock or silently close it (Cloud Run keeps the previous
 * revision serving when a new one does not start).
 */

const MODES = ['off', 'report', 'on'];

function read(name, allowed, fallback) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (!allowed.includes(raw)) throw new Error(`${name}="${raw}" is not one of: ${allowed.join(', ')}`);
  return raw;
}

const mode = () => read('LYBI_ACCESS', MODES, 'off');
/** The lock exists here (report or on). */
const enabled = () => mode() !== 'off';
/** The lock refuses (on). */
const enforcing = () => mode() === 'on';
/** Customer conversations are checked against their owner. */
const customerEnforcing = () => enforcing() && read('LYBI_ACCESS_CUSTOMER', ['off', 'on'], 'off') === 'on';

function readDate(name) {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return null;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) throw new Error(`${name}="${raw}" is not a date`);
  return at;
}

/** The moment the old MCP address closes, or null. Only meaningful while `on`. */
const mcpOpenUntil = () => readDate('LYBI_ACCESS_MCP_OPEN_UNTIL');
/** Until when a /go tab from before tokens goes on working, or null. */
const customerTabsUntil = () => readDate('LYBI_ACCESS_CUSTOMER_TABS_UNTIL');

/** Called once at boot: a bad value must fail here, not on a request. */
function check() {
  mode();
  mcpOpenUntil();
  customerTabsUntil();
  read('LYBI_ACCESS_CUSTOMER', ['off', 'on'], 'off');
}

module.exports = { mode, enabled, enforcing, customerEnforcing, mcpOpenUntil, customerTabsUntil, check };
