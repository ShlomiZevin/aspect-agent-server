/**
 * The live face: HeyGen LiveAvatar, LITE mode, "no agent / broadcast".
 * LiveAvatar only draws: it lip-syncs audio WE send. Everything else stays ours —
 * the visitor's recording → our agent → our ElevenLabs voice (speech.js) — and
 * that same audio, as PCM 16-bit 24 kHz mono, goes to the avatar over the
 * session's control WebSocket. The browser joins the session's LiveKit room only
 * to watch and listen (the avatar publishes `avatar` video + `avatar-audio`).
 * No ElevenLabs agent, no LiveAvatar secret.
 *
 *   start({ page, visitor })   token + start → { face, livekitUrl, livekitClientToken, maxSeconds }
 *                              `face` is an opaque ticket (AES-GCM, VOICE_LLM_SECRET): the session id
 *                              and its control address, bound to the page + visitor. The control
 *                              address never reaches the browser in the clear.
 *   open(face, { page, visitor })  → a speaker for one answer: { speak(pcm), end(), interrupt() },
 *                              or null (bad ticket / the session is gone). Any server instance can
 *                              open it (LiveAvatar keeps one control socket per session: a new one
 *                              replaces the old).
 *   interrupt(face, …)         barge-in: the avatar stops talking now.
 *   stop(face, …)              ends the session (LiveAvatar bills by the minute).
 *   starts.take(page, visitor) per-visitor daily cap on new sessions (a looping page can't burn minutes).
 *
 * Page config (config.js): page.face = { avatarId, sandbox, maxSeconds, quality, dailyStarts }.
 * Docs (2026-12-17): docs.liveavatar.com/docs/lite-mode/{lifecycle,events}.md,
 * docs.liveavatar.com/api-reference/sessions/{create-session-token,start-session,stop-session}.md
 */
const crypto = require('crypto');
const config = require('./config');

const API = 'https://api.liveavatar.com';
const SAMPLE_RATE = 24000;                    // PCM 16-bit mono → 48,000 bytes a second
const CHUNK_BYTES = SAMPLE_RATE * 2;          // ~1 s per agent.speak (the docs' recommendation; < 1 MB)
const CONNECT_MS = 6000;
const CALL_MS = 15000;
const DEFAULT_DAILY_STARTS = 20;

class FaceError extends Error {
  constructor(message, status) { super(message); this.name = 'FaceError'; this.status = status; }
}

// ── the ticket ─────────────────────────────────────────────────────────
function keyOf() {
  const s = config.secret();
  return s ? crypto.createHash('sha256').update(`lybi-face:${s}`).digest() : null;
}

function seal(data) {
  const key = keyOf();
  if (!key) throw new FaceError('VOICE_LLM_SECRET is not set', 503);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

/** The ticket's contents, if it is ours, unexpired, and for this page + visitor. */
function unseal(ticket, { page, visitor }) {
  const key = keyOf();
  if (!key || typeof ticket !== 'string' || ticket.length < 40 || ticket.length > 4000) return null;
  try {
    const raw = Buffer.from(ticket, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
    if (!data || data.p !== page || data.v !== visitor || !(data.e > Date.now())) return null;
    return data;
  } catch { return null; }
}

// ── LiveAvatar's REST API ──────────────────────────────────────────────
async function call(path, { method = 'POST', headers = {}, body } = {}) {
  let res;
  try {
    res = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(CALL_MS) });
  } catch (err) { throw new FaceError(`liveavatar did not answer: ${err.message}`, 502); }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const why = json && (json.message || json.detail) || text.slice(0, 200);
    throw new FaceError(`liveavatar refused (${res.status}): ${typeof why === 'string' ? why : JSON.stringify(why).slice(0, 200)}`, res.status === 402 ? 402 : 502);
  }
  return (json && json.data) || {};
}

/** A new session for this visitor → what the browser needs to join, and the ticket. */
async function start({ page, visitor }) {
  const face = page.face;
  if (!face) throw new FaceError('no face on this page', 409);
  const key = config.keyOf('liveavatar');
  if (!key) throw new FaceError('LIVEAVATAR_API_KEY is not set', 503);
  const t = await call('/v1/sessions/token', {
    headers: { 'X-API-KEY': key },
    body: {
      mode: 'LITE',
      avatar_id: face.avatarId,
      is_sandbox: face.sandbox,
      max_session_duration: face.maxSeconds,
      video_settings: { quality: face.quality, encoding: 'H264' },
    },
  });
  if (!t.session_token) throw new FaceError('liveavatar gave no session token', 502);
  const s = await call('/v1/sessions/start', { headers: { Authorization: `Bearer ${t.session_token}` } });
  const sessionId = s.session_id || t.session_id;
  if (!s.livekit_url || !s.livekit_client_token || !s.ws_url || !sessionId) {
    if (sessionId) stopSession(sessionId).catch(() => {});
    throw new FaceError('liveavatar gave no room or control address', 502);
  }
  const maxSeconds = Number(s.max_session_duration) > 0 ? Number(s.max_session_duration) : face.maxSeconds;
  const ticket = seal({ s: sessionId, w: s.ws_url, p: page.name, v: visitor, e: Date.now() + (maxSeconds + 60) * 1000 });
  return { face: ticket, livekitUrl: s.livekit_url, livekitClientToken: s.livekit_client_token, maxSeconds };
}

async function stopSession(sessionId) {
  const key = config.keyOf('liveavatar');
  if (!key) throw new FaceError('LIVEAVATAR_API_KEY is not set', 503);
  await call('/v1/sessions/stop', { headers: { 'X-API-KEY': key }, body: { session_id: String(sessionId), reason: 'USER_CLOSED' } });
}

// ── the control socket (one per session, kept on this instance) ───────
const sockets = new Map();   // sessionId → { ws, ready: Promise<boolean>, open: boolean }

function socketClass() {
  if (module.exports._WebSocket) return module.exports._WebSocket;    // tests
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  return require('ws');
}

function connect(data) {
  const known = sockets.get(data.s);
  if (known && known.open) return known.ready;
  if (known && !known.closed) return known.ready;
  const WS = socketClass();
  let ws;
  try { ws = new WS(data.w); } catch { return Promise.resolve(false); }
  const entry = { ws, open: false, closed: false, ready: null };
  entry.ready = new Promise(resolve => {
    const timer = setTimeout(() => { resolve(false); try { ws.close(); } catch { /* gone */ } }, CONNECT_MS);
    ws.addEventListener('message', ev => {
      let e; try { e = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (e.type === 'session.state_updated' && e.state === 'connected') { entry.open = true; clearTimeout(timer); resolve(true); }
      else if (e.type === 'session.state_updated' && e.state === 'disconnected') entry.open = false;
      else if (e.type === 'error') console.warn('[voice] face:', (e.error && (e.error.type + ' ' + (e.error.message || ''))) || 'error');
    });
    const gone = () => { entry.open = false; entry.closed = true; clearTimeout(timer); resolve(false); if (sockets.get(data.s) === entry) sockets.delete(data.s); };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  });
  sockets.set(data.s, entry);
  return entry.ready;
}

function sendTo(entry, ev) {
  if (!entry || !entry.open) return false;
  try { entry.ws.send(JSON.stringify(ev)); return true; } catch { return false; }
}

/** A speaker for one answer: PCM in, the avatar says it. null = no live face. */
async function open(ticket, who) {
  const data = unseal(ticket, who);
  if (!data) return null;
  if (!(await connect(data))) return null;
  const entry = () => sockets.get(data.s);
  let utterance = null;   // the id of this answer's first chunk
  return {
    /** One piece of audio (PCM 16-bit 24 kHz mono). false = the face is gone. */
    speak(pcm) {
      for (let at = 0; at < pcm.length; at += CHUNK_BYTES) {
        const ev = { type: 'agent.speak', audio: pcm.subarray(at, Math.min(pcm.length, at + CHUNK_BYTES)).toString('base64') };
        if (!utterance) { utterance = crypto.randomUUID(); ev.event_id = utterance; }
        if (!sendTo(entry(), ev)) return false;
      }
      return true;
    },
    /** All of this answer has been sent. */
    end() { if (utterance) sendTo(entry(), { type: 'agent.speak_end' }); },
    interrupt() { sendTo(entry(), { type: 'agent.interrupt' }); },
  };
}

async function interrupt(ticket, who) {
  const data = unseal(ticket, who);
  if (!data) return false;
  if (!(await connect(data))) return false;
  return sendTo(sockets.get(data.s), { type: 'agent.interrupt' });
}

async function stop(ticket, who) {
  const data = unseal(ticket, who);
  if (!data) return false;
  const entry = sockets.get(data.s);
  sockets.delete(data.s);
  if (entry) { try { entry.ws.close(); } catch { /* gone */ } }
  await stopSession(data.s);
  return true;
}

/** PCM bytes → milliseconds of speech. */
function msOf(pcm) { return Math.round(pcm.length / (SAMPLE_RATE * 2) * 1000); }

// Per server instance, in memory, like speech.allowance: new sessions per page + visitor per UTC day.
const starts = {
  used: new Map(),
  day: null,
  take(page, visitorId, limit = DEFAULT_DAILY_STARTS) {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.day) { this.used.clear(); this.day = day; }
    const key = `${page}:${visitorId}`;
    const n = this.used.get(key) || 0;
    if (n >= limit) return false;
    this.used.set(key, n + 1);
    return true;
  },
  reset() { this.used.clear(); this.day = null; },
};

module.exports = { start, open, interrupt, stop, msOf, starts, FaceError, SAMPLE_RATE, CHUNK_BYTES, DEFAULT_DAILY_STARTS, API, _sockets: sockets, _seal: seal, _unseal: unseal, _WebSocket: null };
