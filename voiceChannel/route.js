/**
 * /api/voice — talking to a Lybi agent by voice, live, on a web page.
 *
 *   POST /llm/v1/chat/completions          ElevenLabs Agent's "Custom LLM" calls this
 *   POST /llm/k/:key/v1/chat/completions   the same, with the secret in the address
 *        (for a Custom LLM setup that can't send a header)
 *        OpenAI-compatible, SSE. Locked by VOICE_LLM_SECRET (Bearer / x-api-key /
 *        the address). The voice session (sessionToken.js) says which agent and
 *        which conversation; only the LAST user message is used — the history
 *        and memory are Lybi's own.
 *   GET  /pages/:page        public: is voice on for this page, and through what
 *   POST /session            public: { page, visitorId } → credentials for the browser
 *   POST /session/stop       public: { page, sessionId } → ends a LiveAvatar session
 *
 * Channel 'voice' (conversation.js). Off unless VOICE_LLM_SECRET is set.
 * Doors: access/manifest.js (all public; the lock is in here).
 */
const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const sessionToken = require('./sessionToken');
const conversation = require('./conversation');
const turn = require('./turn');
const providers = require('./providers');
const { _internals: { oneAtATime } } = require('../whatsappWebhook/agentTurn');

let errorCenter = null;
try { errorCenter = require('../builder/services/errorCenter'); } catch { /* optional in tests */ }
const record = (err, detail) => { try { if (errorCenter) errorCenter.record(err, { area: 'voice', code: 'voice_failed', detail }); } catch { /* never breaks a call */ } };

const router = express.Router();

// ── helpers ────────────────────────────────────────────────────────────
function sameSecret(given) {
  const want = config.secret();
  if (!want || typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

function secretFrom(req) {
  if (req.params && req.params.key) return req.params.key;
  const auth = req.get('authorization') || '';
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  return req.get('x-api-key') || '';
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (p && (p.text || (typeof p === 'string' ? p : ''))) || '').join(' ');
  return '';
}

/** The last thing the visitor said. */
function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return textOf(m.content).trim();
  }
  return '';
}

/** The voice session token: extra body → system prompt → `user`. */
function sessionFrom(body) {
  const extra = body && body.elevenlabs_extra_body;
  if (extra && typeof extra.voice_session === 'string') return extra.voice_session;
  for (const m of (body && Array.isArray(body.messages) ? body.messages : [])) {
    if (m && m.role === 'system') { const t = sessionToken.findIn(textOf(m.content)); if (t) return t; }
  }
  if (body && typeof body.user === 'string' && body.user.startsWith(sessionToken.PREFIX)) return body.user;
  if (body && typeof body.user_id === 'string' && body.user_id.startsWith(sessionToken.PREFIX)) return body.user_id;
  return null;
}

function chunk(id, model, delta, finish = null) {
  return `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function off(res) {
  return res.status(503).json({ error: 'Voice is not set up on this server (VOICE_LLM_SECRET).' });
}

// ── the Custom LLM ─────────────────────────────────────────────────────
async function completions(req, res) {
  if (!config.enabled()) return off(res);
  if (!sameSecret(secretFrom(req))) return res.status(401).json({ error: { message: 'wrong or missing key', type: 'invalid_request_error' } });
  const body = req.body || {};
  const session = sessionToken.verify(config.secret(), sessionFrom(body));
  if (!session) {
    return res.status(400).json({ error: { message: 'no valid voice_session (put "voice_session: {{voice_session}}" in the ElevenLabs agent\'s system prompt)', type: 'invalid_request_error' } });
  }
  const text = lastUserText(body.messages);
  const model = typeof body.model === 'string' && body.model ? body.model : 'lybi-voice';
  const id = `chatcmpl-voice-${crypto.randomBytes(8).toString('hex')}`;
  const stream = body.stream !== false;

  const gone = new AbortController();
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });

  if (stream) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.write(chunk(id, model, { role: 'assistant', content: '' }));
    if (res.flush) res.flush();
  }

  // Nothing said yet (ElevenLabs may call before the first words): stay quiet.
  if (!text) {
    if (stream) { res.write(chunk(id, model, {}, 'stop')); res.write('data: [DONE]\n\n'); return res.end(); }
    return res.json({ id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] });
  }

  try {
    const result = await oneAtATime(`voice:${session.conversationId}`, () => turn.run({
      slug: session.slug,
      conversationId: session.conversationId,
      ownerUserId: session.owner,
      text,
      signal: gone.signal,
      onText: piece => {
        if (!stream || gone.signal.aborted) return;
        res.write(chunk(id, model, { content: piece }));
        if (res.flush) res.flush();
      },
    }));
    if (gone.signal.aborted) return;
    if (stream) {
      res.write(chunk(id, model, {}, 'stop'));
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return res.json({ id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }] });
  } catch (err) {
    console.error('[voice] turn failed:', err.message);
    record(err, { slug: session.slug, conversationId: session.conversationId });
    if (gone.signal.aborted) return;
    if (stream) {
      // ElevenLabs speaks whatever comes; an honest short line beats silence.
      res.write(chunk(id, model, { content: 'סליחה, משהו השתבש אצלי. אפשר לנסות שוב?' }));
      res.write(chunk(id, model, {}, 'stop'));
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return res.status(502).json({ error: { message: err.message, type: 'server_error' } });
  }
}

router.post('/llm/v1/chat/completions', completions);
router.post('/llm/k/:key/v1/chat/completions', completions);

// ── the page ───────────────────────────────────────────────────────────
router.get('/pages/:page', (req, res) => {
  const page = config.page(req.params.page);
  res.json({ voice: !!(config.enabled() && page), provider: page && config.enabled() ? page.provider : null });
});

router.post('/session', async (req, res) => {
  if (!config.enabled()) return off(res);
  const { page: pageName, visitorId } = req.body || {};
  const page = config.page(pageName);
  if (!page) return res.status(404).json({ error: 'No voice on this page.' });
  const visitor = conversation.cleanVisitorId(visitorId);
  if (!visitor) return res.status(400).json({ error: 'visitorId: 8–64 letters, digits, - or _' });
  try {
    const opened = await conversation.open({ page: page.name, slug: page.slug, visitorId: visitor });
    const voiceSession = sessionToken.sign(config.secret(), {
      page: page.name, slug: page.slug, conversationId: opened.conversationId, owner: opened.user.externalId,
    });
    const join = await providers.start(page, voiceSession);
    res.json({ ok: true, conversationId: opened.conversationId, ...join });
  } catch (err) {
    console.error('[voice] session failed:', err.message);
    record(err, { page: page.name });
    res.status(err.status || 500).json({ error: err.provider ? `The voice service is not available right now (${err.provider}).` : 'Could not start the voice session.' });
  }
});

router.post('/session/stop', async (req, res) => {
  if (!config.enabled()) return off(res);
  const { page: pageName, sessionId } = req.body || {};
  const page = config.page(pageName);
  if (!page) return res.status(404).json({ error: 'No voice on this page.' });
  try {
    res.json(await providers.stop(page, sessionId));
  } catch (err) {
    res.status(err.status || 500).json({ error: 'Could not stop the session.' });
  }
});

module.exports = router;
module.exports._internals = { lastUserText, sessionFrom, sameSecret, secretFrom };
