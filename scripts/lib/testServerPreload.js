/**
 * Loaded (`node -r`) before the REAL server.js by a battery. It makes the
 * process safe to run on a developer's machine and observable:
 *
 *   - no env file is read (dotenv does nothing): the battery's own settings
 *     are the only ones;
 *   - no connection leaves this machine (127.0.0.1 only) — no model call, no
 *     storage, no other database, whatever keys the machine holds;
 *   - Google's token check is played by the battery: an id token here is
 *     base64url JSON of the payload Google would have returned, so the real
 *     services/google-auth.service.js code runs on it;
 *   - every route the server mounts is written to TEST_ROUTES_FILE when it
 *     starts listening.
 */

const Module = require('module');
const fs = require('fs');
const net = require('net');
const path = require('path');
const express = require('express');

// ── No env files ───────────────────────────────────────────────────
const dotenvPath = require.resolve('dotenv');
require.cache[dotenvPath] = Object.assign(new Module(dotenvPath), {
  filename: dotenvPath, loaded: true,
  exports: { config: () => ({ parsed: {} }), parse: () => ({}), configDotenv: () => ({ parsed: {} }) },
});

// ── No network but this machine ────────────────────────────────────
const LOCAL = new Set(['127.0.0.1', 'localhost', '::1', '']);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const list = Array.isArray(args[0]) ? args[0] : args;
  const o = typeof list[0] === 'object' && list[0] !== null ? list[0] : { port: list[0], host: typeof list[1] === 'string' ? list[1] : '' };
  if (!o.path && !LOCAL.has(String(o.host || ''))) {
    process.nextTick(() => this.destroy(Object.assign(new Error(`blocked by the test: ${o.host}`), { code: 'ECONNREFUSED' })));
    return this;
  }
  return connect.apply(this, args);
};

// ── Google ─────────────────────────────────────────────────────────
const { OAuth2Client } = require('google-auth-library');
OAuth2Client.prototype.verifyIdToken = async ({ idToken, audience }) => {
  let payload;
  try { payload = JSON.parse(Buffer.from(String(idToken), 'base64url').toString('utf8')); } catch { throw new Error('not a token'); }
  if (payload.aud !== audience) throw new Error('wrong audience');
  return { getPayload: () => payload };
};

// ── Every mounted route ────────────────────────────────────────────
const { Router } = express;
const mounts = new WeakMap(); // router → [{ path, router } | { path, route }]
const listOf = r => { if (!mounts.has(r)) mounts.set(r, []); return mounts.get(r); };
const paths = p => (Array.isArray(p) ? p : [p]);

const use = Router.prototype.use;
Router.prototype.use = function recorded(...args) {
  const first = args.flat(Infinity)[0];
  const at = typeof first === 'function' ? '/' : args[0];
  for (const fn of args.flat(Infinity)) {
    // An app mounted in an app is wrapped by application.use; ours mounts routers only.
    if (typeof fn === 'function' && fn.stack) for (const p of paths(at)) listOf(this).push({ path: p, router: fn });
  }
  return use.apply(this, args);
};
const route = Router.prototype.route;
Router.prototype.route = function recorded(p) {
  const r = route.call(this, p);
  listOf(this).push({ path: p, route: r });
  return r;
};

const join = (a, b) => `${a}${b}`.replace(/\/{2,}/g, '/');
/** A concrete path: `:x` → 1, optional parts dropped, a pattern → what it matches. */
function sample(p) {
  if (p instanceof RegExp) return String(p.source).replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(/\([^)]*\)/g, 'x');
  return String(p).replace(/\{[^}]*\}/g, '').replace(/[:*]\w+/g, '1');
}
function walk(router, base, out) {
  for (const m of mounts.get(router) || []) {
    for (const p of paths(m.path)) {
      const at = join(base, sample(p));
      if (m.router) walk(m.router, at, out);
      else for (const method of Object.keys(m.route.methods)) out.push({ method: method.replace(/^_all$/, 'all').toUpperCase(), path: at });
    }
  }
  return out;
}

const listen = express.application.listen;
express.application.listen = function recorded(...args) {
  if (process.env.TEST_ROUTES_FILE) {
    fs.writeFileSync(process.env.TEST_ROUTES_FILE, JSON.stringify(walk(this.router, '', []), null, 1));
  }
  return listen.apply(this, args);
};

// The server reads files by its own folder, never by the working directory.
process.chdir(path.dirname(process.env.TEST_ROUTES_FILE || process.cwd() + '/x'));
