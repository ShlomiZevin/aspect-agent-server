/**
 * Flood protection for the PUBLIC customer chat (board #1039) — per visitor
 * IP: how often, and how big. Basics only: no cost caps, no captcha.
 * How to run and verify it: docs/guides/BUILDER_ACCESS.md, "Public chat limits".
 *
 *   LYBI_PUBLIC_LIMITS  unset / off → this file does nothing: no limit, no
 *                       body change, no `trust proxy` (Aspect, and every
 *                       environment that does not ask for it).
 *                       on → active, but only where the lock refuses
 *                       (LYBI_ACCESS=on): only then is "no staff credential"
 *                       the same as "a visitor". Anywhere else it stays
 *                       inert and says so once at boot, so turning the lock
 *                       off in an emergency never stops the server.
 *   LYBI_PUBLIC_LIMITS_<NUMBER>  overrides one of NUMBERS below.
 *
 * A value that is not one of those stops the server from starting, like the
 * lock's own settings (Cloud Run keeps the previous revision serving).
 *
 * Who is limited: a request to one of ROUTES with no staff credential. A
 * signed-in Builder session, a service key, a personal MCP link and our own
 * server's calls (simulations, load tests, the MCP's conversations — they
 * carry access/internal.js) are never counted. Who that is, is what the gate
 * already decided (req.access.principal); nothing is checked twice here.
 *
 * Where the visitor is: Cloud Run's front end appends the caller's address
 * to X-Forwarded-For, so the LAST entry is the real one and anything before
 * it is whatever the caller wrote. `trust proxy` = PROXY_HOPS (1) makes
 * req.ip exactly that entry — a made-up X-Forwarded-For changes nothing.
 * An IPv6 caller is counted by its /64 (one household / phone).
 *
 * In memory, per instance: each Cloud Run instance counts on its own, and a
 * new instance (a deploy, scaling up) starts from zero. With N instances a
 * visitor can get up to N × the numbers before being stopped.
 */

const crypto = require('crypto');
const net = require('net');
const bodyParser = require('body-parser');
const settings = require('./settings');
const { RULES } = require('./manifest');

/** Every number of this feature, in one place. */
const NUMBERS = {
  MESSAGES_PER_MINUTE: 20,       // a message to an agent (V2 and V1)
  CONVERSATIONS_PER_HOUR: 20,    // a new V2 conversation
  UPLOADS_PER_MINUTE: 20,        // a voice clip to transcribe, a file attached to a V1 chat
  COOLDOWN_SECONDS: 120,         // once over, nothing for at least this long
  JSON_BODY_KB: 1024,            // a public chat call's body (a message is a few KB)
  UPLOAD_MB: 25,                 // a voice clip: OpenAI's own limit for one transcription
  PROXY_HOPS: 1,                 // proxies in front of us that append to X-Forwarded-For
};

const BUCKETS = {
  messages: { limit: 'MESSAGES_PER_MINUTE', windowMs: 60_000 },
  conversations: { limit: 'CONVERSATIONS_PER_HOUR', windowMs: 3_600_000 },
  uploads: { limit: 'UPLOADS_PER_MINUTE', windowMs: 60_000 },
};

/**
 * The public routes, by their line in access/manifest.js (checked when this
 * file loads: a renamed manifest line fails at boot, it never silently drops
 * a limit). body: 'json' = this file reads it with the small limit;
 * 'upload' = refused by Content-Length above UPLOAD_MB; null = the route's
 * own limit stays (chat attachments: 15 MB in multer).
 */
const ROUTES = {
  'POST /api/agents/:slug/conversations': { bucket: 'conversations', body: 'json' },
  'POST /api/agents/:slug/conversations/:id/messages': { bucket: 'messages', body: 'json' },
  'POST /api/finance-assistant/stream': { bucket: 'messages', body: 'json' },
  'POST /api/voice/transcribe': { bucket: 'uploads', body: 'upload' },
  'POST /api/agents/:slug/voice/transcribe': { bucket: 'uploads', body: 'upload' },
  'POST /api/agents/:slug/conversations/:id/messages/:messageId/speech': { bucket: 'messages', body: 'json' },
  'POST /api/chat-attachments': { bucket: 'uploads', body: null },
};

for (const id of Object.keys(ROUTES)) {
  if (!RULES.some(([m, p]) => `${m} ${p}` === id)) throw new Error(`access/publicLimits.js: "${id}" is not a line of access/manifest.js`);
}

const STAFF = new Set(['builder', 'service', 'internal', 'mcp']);
const MAX_KEYS = 100_000;

// ─── Settings ──────────────────────────────────────────────────────

function mode() {
  const raw = String(process.env.LYBI_PUBLIC_LIMITS ?? '').trim().toLowerCase();
  if (!raw) return 'off';
  if (!['off', 'on'].includes(raw)) throw new Error(`LYBI_PUBLIC_LIMITS="${raw}" is not one of: off, on`);
  return raw;
}

/** NUMBERS with this environment's overrides. */
function numbers() {
  const out = {};
  for (const [name, fallback] of Object.entries(NUMBERS)) {
    const raw = String(process.env[`LYBI_PUBLIC_LIMITS_${name}`] ?? '').trim();
    if (!raw) { out[name] = fallback; continue; }
    if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`LYBI_PUBLIC_LIMITS_${name}="${raw}" is not a whole number above 0`);
    out[name] = Number(raw);
  }
  return out;
}

/** Asked for, and the lock refuses — the only place it can tell a visitor. */
const active = () => mode() === 'on' && settings.enforcing();

// ─── The visitor's key ─────────────────────────────────────────────

function expand6(ip) {
  const [head, tail = null] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail === null ? [] : (tail ? tail.split(':') : []);
  const fill = tail === null ? [] : Array(8 - a.length - b.length).fill('0');
  return [...a, ...fill, ...b].map(g => g.padStart(4, '0').toLowerCase());
}

/** The address we count by: IPv4 as is, IPv6 by its /64. */
function keyOf(ip) {
  let s = String(ip || '').trim().split('%')[0];
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (mapped) s = mapped[1];
  if (net.isIPv4(s)) return s;
  if (net.isIPv6(s) && !s.includes('.')) return `${expand6(s).slice(0, 4).join(':')}::/64`;
  return s || 'unknown';
}

const SALT = crypto.randomBytes(16);
/** For the log: enough to tell two callers apart and recognise your own, never the whole address. */
function shown(key) {
  const tag = crypto.createHmac('sha256', SALT).update(key).digest('hex').slice(0, 8);
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(key);
  return `${v4 ? `${v4[1]}.x` : key} #${tag}`;
}

const forwardedCount = req => String(req.get('x-forwarded-for') || '').split(',').filter(s => s.trim()).length;

// ─── Counting ──────────────────────────────────────────────────────

const seen = new Map(); // `${bucket}|${key}` → { hits: number[], blockedUntil: number }

/** One request of `key` in `bucket`: null = go on, or the seconds to wait. */
function take(bucket, key, n, now = Date.now()) {
  const { limit, windowMs } = BUCKETS[bucket];
  const max = n[limit];
  const id = `${bucket}|${key}`;
  let e = seen.get(id);
  if (!e) {
    if (seen.size >= MAX_KEYS) sweep(now, true);
    e = { hits: [], blockedUntil: 0 };
    seen.set(id, e);
  }
  while (e.hits.length && e.hits[0] <= now - windowMs) e.hits.shift();
  if (e.blockedUntil > now) return { wait: Math.ceil((e.blockedUntil - now) / 1000), started: false };
  if (e.hits.length >= max) {
    // A short cooldown — and never before a place in the window is free again.
    e.blockedUntil = Math.max(now + n.COOLDOWN_SECONDS * 1000, e.hits[0] + windowMs);
    return { wait: Math.ceil((e.blockedUntil - now) / 1000), started: true };
  }
  e.hits.push(now);
  return null;
}

function sweep(now = Date.now(), full = false) {
  for (const [id, e] of seen) {
    const { windowMs } = BUCKETS[id.slice(0, id.indexOf('|'))];
    if (e.blockedUntil <= now && (!e.hits.length || e.hits[e.hits.length - 1] <= now - windowMs)) seen.delete(id);
  }
  // Still full (a flood of new addresses): forget the oldest.
  if (full) for (const id of seen.keys()) { if (seen.size < MAX_KEYS * 0.9) break; seen.delete(id); }
}

// ─── The middleware ────────────────────────────────────────────────

const TOO_MANY = 'Too many requests. Please try again in a few minutes.';
const TOO_BIG = 'This is too large to send.';

function tooBig(res) {
  return res.status(413).json({ error: TOO_BIG, code: 'too_large' });
}

function build(n) {
  const limit = n.JSON_BODY_KB * 1024;
  const json = bodyParser.json({ limit });
  const form = bodyParser.urlencoded({ limit, extended: true });
  let firstLogged = false;

  return function publicLimits(req, res, next) {
    if (req.method === 'OPTIONS') return next();
    const rule = req.access && req.access.rule;
    const route = rule && ROUTES[rule.id];
    if (!route) return next();
    const p = req.access.principal;
    if (p && STAFF.has(p.kind)) return next();

    const key = keyOf(req.ip);
    if (!firstLogged) {
      // Verifies the address on a live instance without being refused: it must
      // be the caller's own, never Google's.
      firstLogged = true;
      console.log('[public-limits] first visitor on this instance', JSON.stringify({ key: shown(key), forwarded: forwardedCount(req) }));
    }
    const over = take(route.bucket, key, n);
    if (over) {
      if (over.started) {
        console.log('[public-limits] 429', JSON.stringify({
          bucket: route.bucket, route: rule.id, key: shown(key), forwarded: forwardedCount(req), retryAfter: over.wait,
        }));
      }
      res.set('Retry-After', String(over.wait));
      return res.status(429).json({ error: TOO_MANY, code: 'rate_limited', retryAfter: over.wait });
    }

    const length = Number(req.get('content-length'));
    if (route.body === 'upload') return length > n.UPLOAD_MB * 1024 * 1024 ? tooBig(res) : next();
    if (route.body !== 'json') return next();
    if (length > limit) return tooBig(res);
    // Read here, small; the server's own 50 MB parsers then skip it (body-parser
    // never reads a body twice). A body sent without a length is cut the same way.
    const done = err => {
      if (!err) return next();
      if (err.type === 'entity.too.large') return tooBig(res);
      return next(err); // a broken body: the same answer as before
    };
    json(req, res, err => (err ? done(err) : form(req, res, done)));
  };
}

/**
 * Mounted once, in server.js, right after the gate and before any body is
 * read. Does nothing unless active().
 */
function mount(app) {
  const m = mode();
  const n = numbers();
  if (m === 'off') return;
  if (!active()) {
    console.log('[public-limits] LYBI_PUBLIC_LIMITS=on, inactive: it works only with LYBI_ACCESS=on');
    return;
  }
  app.set('trust proxy', n.PROXY_HOPS);
  app.use(build(n));
  setInterval(sweep, 60_000).unref();
  console.log('[public-limits] on', JSON.stringify(n));
}

module.exports = { mount, active, numbers, keyOf, shown, NUMBERS, ROUTES, _take: take, _seen: seen };
