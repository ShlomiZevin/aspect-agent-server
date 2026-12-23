/**
 * An error, described for a log line — without the customer's values.
 *
 * Postgres puts row values in `detail` ("Key (phone)=(05…) already exists"),
 * `where`, `internalQuery`, and for data errors in the message itself
 * ('invalid input syntax for type integer: "…"'). Node's JSON.parse quotes
 * the text it failed on. `console.error(label, err)` prints all of it.
 *
 * Kept, because it is what debugging needs: name, code, constraint, table,
 * column, type, routine, the message when its class cannot hold a value, and
 * the stack frames (never the stack's own first lines, which repeat the message).
 */

// SQLSTATE classes whose message names only schema objects or server state.
const VALUE_FREE = new Set(['08', '23', '25', '28', '40', '53', '54', '55', '57', '58']);
// Class 42 messages name schema objects, except the syntax error, which quotes the statement.
const isValueFree = code => VALUE_FREE.has(code.slice(0, 2)) || (code.startsWith('42') && code !== '42601');

const isPg = err => typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)
  && (err.severity !== undefined || err.routine !== undefined);

function safeMessage(err) {
  const message = String(err.message || '');
  if (isPg(err)) return isValueFree(err.code) ? message : '(message hidden: it can hold a value)';
  if (err instanceof SyntaxError || err.name === 'SyntaxError') return '(message hidden: it quotes the text it failed on)';
  return message;
}

function frames(err, n) {
  return String(err.stack || '').split('\n')
    .filter(l => /^\s+at /.test(l)).slice(0, n).map(l => l.trim());
}

/** One object for `console.error(label, safeError(err))`. */
function safeError(err, { stack = 8 } = {}) {
  if (!err || typeof err !== 'object') return { error: typeof err };
  const out = { name: err.name || 'Error', message: safeMessage(err) };
  for (const k of ['code', 'status', 'severity', 'schema', 'table', 'column', 'dataType', 'constraint', 'routine', 'position']) {
    if (err[k] !== undefined && err[k] !== null && typeof err[k] !== 'object') out[k] = err[k];
  }
  const at = frames(err, stack);
  if (at.length) out.at = at;
  return out;
}

/** Query parameters by count and type, e.g. "3 (string, number, null)". */
function paramShape(params) {
  if (!Array.isArray(params) || params.length === 0) return '0';
  const type = v => v === null || v === undefined ? 'null'
    : v instanceof Date ? 'date' : Buffer.isBuffer(v) ? 'buffer' : Array.isArray(v) ? 'array' : typeof v;
  const shown = params.slice(0, 20).map(type).join(', ');
  return `${params.length} (${shown}${params.length > 20 ? ', …' : ''})`;
}

/** The names of a params object, never what they hold. */
function keysOf(obj) {
  return obj && typeof obj === 'object' ? Object.keys(obj).join(', ') || '(none)' : '(none)';
}

module.exports = { safeError, safeMessage, paramShape, keysOf };
