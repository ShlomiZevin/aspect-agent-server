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
 *   GET  /pages/:page        public: chat / voice / speech on for this page, and through what
 *   POST /chat               public: { page, visitorId, text } → the agent's reply (SSE), same conversation as the voice;
 *                            or multipart { page, visitorId, audio } → transcribed, answered, and SPOKEN (speech.js)
 *   POST /speak              public: { page, visitorId, messageId } → one of the agent's saved replies to this
 *                            visitor, SPOKEN (audio events) — never any other text; counts in the daily cap
 *   POST /opening            public: { page, visitorId, face? } → the agent opens the conversation (it speaks first,
 *                            once per visitor; later presses replay that saved opening), written + SPOKEN
 *   POST /note               public: { page, visitorId, text } → what the visitor wrote, emailed to the page's
 *                            notify.to (no agent, no reply); per visitor and per page daily caps
 *   GET  /chat/history       public: ?page=&visitorId= → the conversation so far
 *   POST /face/start         public: { page, visitorId } → a live face (avatar.js): the room to watch + a ticket;
 *                            /chat and /speak given { face: ticket } send the spoken answer to the face instead
 *   POST /face/interrupt     public: { page, visitorId, face } → the face stops talking now
 *   POST /face/stop          public: { page, visitorId, face } → ends the face's session (JSON or a text/plain beacon)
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
const speech = require('./speech');
const avatar = require('./avatar');
const multer = require('multer');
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
  const page = config.enabled() ? config.page(req.params.page) : null;
  res.json({ chat: !!page, voice: !!(page && page.provider), provider: page ? page.provider : null, speech: !!config.speechOf(page), face: !!config.faceOf(page) });
});

const MAX_TEXT = 2000;

// ── a note: what the visitor wrote, emailed to the page's notify.to (no agent) ──
// Per visitor: notify.dailyNotes a day; per page: PAGE_NOTES a day (an open door must not flood a mailbox).
const PAGE_NOTES = 200;
const notes = {
  used: new Map(),
  day: null,
  take(page, visitor, limit) {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.day) { this.used.clear(); this.day = day; }
    const mine = `${page}:${visitor}`, all = `${page}:*`;
    const n = this.used.get(mine) || 0, total = this.used.get(all) || 0;
    if (n >= limit || total >= PAGE_NOTES) return false;
    this.used.set(mine, n + 1); this.used.set(all, total + 1);
    return true;
  },
  reset() { this.used.clear(); this.day = null; },
};
router.post('/note', async (req, res) => {
  const { page: pageName, visitorId, text } = req.body || {};
  const page = config.page(pageName);
  if (!page || !page.notify) return res.status(404).json({ error: 'No notes on this page.' });
  const visitor = conversation.cleanVisitorId(visitorId);
  if (!visitor) return res.status(400).json({ error: 'visitorId: 8–64 letters, digits, - or _' });
  const words = typeof text === 'string' ? text.trim() : '';
  if (!words) return res.status(400).json({ error: 'text is empty' });
  if (words.length > MAX_TEXT) return res.status(400).json({ error: `text is longer than ${MAX_TEXT} characters` });
  if (!notes.take(page.name, visitor, page.notify.dailyNotes)) return res.status(429).json({ error: 'Too many notes today.', reason: 'limit' });
  try {
    await require('../services/email.service').sendPageNoteEmail({ to: page.notify.to, subject: page.notify.subject, page: page.name, text: words, visitor });
    res.json({ ok: true });
  } catch (err) {
    console.error('[voice] note email failed:', err.message);
    record(err, `note email (${page.name})`);
    res.status(502).json({ error: 'Could not send the note.' });
  }
});

const MAX_AUDIO = 8 * 1024 * 1024;          // a spoken message of a few minutes
const NOT_HEARD = 'לא הצלחתי להבין את ההקלטה. אפשר לנסות שוב או לכתוב הודעה.';

// A spoken message comes as multipart (field "audio"); a written one as JSON.
const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_AUDIO, files: 1 } }).single('audio');
function readAudio(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  audioUpload(req, res, err => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The recording is too long.' : 'Could not read the recording.' });
    next();
  });
}

// The recording's type → the file name Whisper reads it by.
const AUDIO_EXT = {
  'audio/webm': '.webm', 'video/webm': '.webm', 'audio/ogg': '.ogg', 'audio/opus': '.ogg',
  'audio/mp4': '.mp4', 'video/mp4': '.mp4', 'audio/m4a': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.m4a',
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
};

/** The visitor's recording → words, through our speech-to-text (the one behind WhatsApp voice notes). */
async function hear(file) {
  const mime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  const ext = AUDIO_EXT[mime] || '.webm';
  const stt = require('../services/transcription.service');
  return String(await stt.transcribeWithOpenAI(file.buffer, `voice${ext}`, mime || 'audio/webm') || '').trim();
}

/**
 * The spoken side of one answer: text pieces in → audio events out, in order.
 * A refused key / no credit stops the voice for the rest of the answer (the
 * text goes on); any other failed piece is skipped.
 * With a live face (avatar.js): the audio goes to the face, and the page gets
 * only { type:'face', seq, ms } per piece (it hears her through the face's room).
 * The face lost mid-answer → { type:'face', lost:true } and the rest is written only.
 */
function startVoice(voiceConf, { page, send, signal, timing, started, face = null }) {
  const splitter = new speech.Splitter();
  let broken = false;
  if (face && signal) signal.addEventListener('abort', () => face.interrupt(), { once: true });
  const voice = speech.speaker({
    speech: voiceConf,
    signal,
    format: face ? 'pcm' : 'mp3',
    onAudio: a => {
      if (broken) return;
      if (face) {
        if (!face.speak(a.data)) { broken = true; send({ type: 'face', lost: true }); return; }
      }
      if (timing.firstAudioMs === undefined) timing.firstAudioMs = Date.now() - started;
      timing.played = (timing.played || 0) + 1;
      if (face) send({ type: 'face', seq: a.seq, ms: avatar.msOf(a.data) });
      else send({ type: 'audio', seq: a.seq, mime: a.mime, data: a.data.toString('base64') });
    },
    onError: err => {
      if (!broken) record(err, { page: page.name, step: 'speech', status: err.status });
      if ([401, 402, 403, 429].includes(err.status)) broken = true;
    },
  });
  const say = pieces => { for (const p of pieces) if (!broken) voice.say(p); };
  return {
    push: piece => say(splitter.push(piece)),
    end: async () => { say(splitter.end()); await voice.done(); timing.pieces = voice.count(); if (face && !broken) face.end(); },
  };
}

/**
 * POST /chat — the page's message, answered by the page's agent in the
 * visitor's same conversation as the voice.
 *   written: JSON { page, visitorId, text }
 *   spoken:  multipart { page, visitorId, audio } — transcribed here first,
 *            and the answer is also SPOKEN when the page has `speech` (speech.js).
 * SSE:
 *   { type:'heard', text }                  (spoken) the words we heard
 *   { type:'speech', on, reason?, face? }   (spoken) will audio follow? reason: 'off' | 'limit';
 *                                           face: true = through the live face, false = its ticket is dead (audio here)
 *   { type:'text', text }                   the answer, as it is written
 *   { type:'audio', seq, mime, data }       (spoken) the answer's next piece, base64 mp3, in order
 *   { type:'face', seq, ms }                (spoken, with { face: ticket }) the next piece went to the live face
 *                                           (instead of 'audio'); { type:'face', lost:true } the face is gone
 *   { type:'saved', messageId }             the answer is saved: its id (for /speak — "play it again")
 *   { type:'done', conversationId, messageId, timing } after the last text AND audio
 *   { type:'error', message }
 * The turn runs as our own call (the customer chat's endpoint, published),
 * so the visitor never needs to sign in.
 */
router.post('/chat', readAudio, async (req, res) => {
  if (!config.enabled()) return off(res);
  const { page: pageName, visitorId, text, face: faceTicket } = req.body || {};
  const page = config.page(pageName);
  if (!page) return res.status(404).json({ error: 'No chat on this page.' });
  const visitor = conversation.cleanVisitorId(visitorId);
  if (!visitor) return res.status(400).json({ error: 'visitorId: 8–64 letters, digits, - or _' });
  const spoken = !!req.file;
  let words = '';
  if (spoken) {
    if (!req.file.buffer || !req.file.buffer.length) return res.status(400).json({ error: 'The recording is empty.' });
  } else {
    words = typeof text === 'string' ? text.trim() : '';
    if (!words) return res.status(400).json({ error: 'text is empty' });
    if (words.length > MAX_TEXT) return res.status(400).json({ error: `text is longer than ${MAX_TEXT} characters` });
  }

  const started = Date.now();
  const timing = {};
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = ev => { if (!gone.signal.aborted) { res.write(`data: ${JSON.stringify(ev)}\n\n`); if (res.flush) res.flush(); } };
  res.write(':ok\n\n');

  let conversationId = null;
  let messageId = null;
  try {
    if (spoken) {
      try {
        words = await hear(req.file);
      } catch (err) {
        console.error('[voice] transcription failed:', err.message);
        record(err, { page: page.name, step: 'transcribe' });
        words = '';
      }
      if (gone.signal.aborted) return;
      if (!words) { send({ type: 'error', message: NOT_HEARD, code: 'not_heard' }); return res.end(); }
      if (words.length > MAX_TEXT) words = words.slice(0, MAX_TEXT);
      timing.heardMs = Date.now() - started;
      send({ type: 'heard', text: words });
    }

    // Spoken answers: only for a spoken message, on a page with a voice, within the daily cap.
    const voiceConf = spoken ? config.speechOf(page) : null;
    let voice = null;
    if (spoken) {
      const on = !!voiceConf && speech.allowance.take(page.name, visitor, voiceConf.dailyAnswers);
      const face = on ? await openFace(page, visitor, faceTicket) : undefined;
      if (gone.signal.aborted) return;
      send({ type: 'speech', on, ...(on ? {} : { reason: voiceConf ? 'limit' : 'off' }), ...(face === undefined ? {} : { face: !!face }) });
      if (on) voice = startVoice(voiceConf, { page, send, signal: gone.signal, timing, started, face });
    }

    const opened = await conversation.open({ page: page.name, slug: page.slug, visitorId: visitor });
    conversationId = opened.conversationId;
    await oneAtATime(`voice:${conversationId}`, () => turn.run({
      slug: page.slug,
      conversationId,
      ownerUserId: opened.user.externalId,
      text: words,
      signal: gone.signal,
      onText: piece => {
        if (timing.firstTextMs === undefined) timing.firstTextMs = Date.now() - started;
        send({ type: 'text', text: piece });
        if (voice) voice.push(piece);
      },
      onSaved: id => { messageId = id; send({ type: 'saved', messageId: id }); },
    }));
    if (voice) await voice.end();
    timing.doneMs = Date.now() - started;
    send({ type: 'done', conversationId, messageId, timing });
  } catch (err) {
    console.error('[voice] chat failed:', err.message);
    record(err, { page: page.name, conversationId });
    send({ type: 'error', message: 'משהו השתבש. אפשר לנסות שוב בעוד רגע.' });
  }
  if (!gone.signal.aborted) res.end();
});

/**
 * POST /speak — "play this answer": { page, visitorId, messageId }.
 * Speaks ONE of the agent's saved replies in this visitor's own conversation
 * (read from the conversation, never text from the page), in the page's voice.
 * Counts in the same daily cap as spoken answers.
 *   400 bad input · 404 no such reply for this visitor · 409 no voice on this page
 *   429 { reason:'limit' } the visitor's spoken answers for today are used up
 * Otherwise SSE: { type:'audio', seq, mime, data } … { type:'done', pieces }.
 * With { face: ticket }: { type:'speech', on:true, face }, then 'face' events instead of 'audio' (see /chat).
 */
router.post('/speak', async (req, res) => {
  if (!config.enabled()) return off(res);
  const { page: pageName, visitorId, messageId, face: faceTicket } = req.body || {};
  const page = config.page(pageName);
  if (!page) return res.status(404).json({ error: 'No chat on this page.' });
  const voiceConf = config.speechOf(page);
  if (!voiceConf) return res.status(409).json({ error: 'There is no voice on this page.', reason: 'off' });
  const visitor = conversation.cleanVisitorId(visitorId);
  if (!visitor) return res.status(400).json({ error: 'visitorId: 8–64 letters, digits, - or _' });
  const id = Number(messageId);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'messageId: the id of one of the answers' });

  let text;
  try {
    text = await conversation.answer({ page: page.name, slug: page.slug, visitorId: visitor, messageId: id });
  } catch (err) {
    console.error('[voice] speak lookup failed:', err.message);
    record(err, { page: page.name, step: 'speak' });
    return res.status(500).json({ error: 'Could not read the answer.' });
  }
  if (!text || !speech.sayable(speech.forSpeech(text))) return res.status(404).json({ error: 'No such answer.' });
  if (!speech.allowance.take(page.name, visitor, voiceConf.dailyAnswers)) return res.status(429).json({ error: 'Spoken answers for today are used up.', reason: 'limit' });

  const started = Date.now();
  const timing = {};
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = ev => { if (!gone.signal.aborted) { res.write(`data: ${JSON.stringify(ev)}\n\n`); if (res.flush) res.flush(); } };
  res.write(':ok\n\n');
  try {
    const face = await openFace(page, visitor, faceTicket);
    if (face !== undefined) send({ type: 'speech', on: true, face: !!face });
    const voice = startVoice(voiceConf, { page, send, signal: gone.signal, timing, started, face });
    voice.push(text);
    await voice.end();
    send({ type: 'done', pieces: timing.played || 0, firstAudioMs: timing.firstAudioMs });
  } catch (err) {
    console.error('[voice] speak failed:', err.message);
    record(err, { page: page.name, step: 'speak' });
    send({ type: 'error', message: 'לא הצלחתי להשמיע את התשובה כרגע.' });
  }
  if (!gone.signal.aborted) res.end();
});

/**
 * POST /opening — the page's big play: { page, visitorId, face? }. The agent opens the conversation.
 *   First time for this visitor: the agent speaks FIRST (turn.opening — the runtime's proactive turn on
 *   its default crew, published, no brief), written and spoken as it is written, and saved.
 *   Every later time: that SAVED opening is spoken again (no new model call), so the visitor always
 *   hears the same opening and the conversation doesn't fill up with openings.
 * Spoken within the same daily cap as /speak (over it: written only, speech on:false reason 'limit').
 * SSE, as /chat: { type:'speech', on, reason?, face? } · { type:'text', text } · 'audio' | 'face' ·
 * { type:'saved', messageId } · { type:'done', conversationId, messageId, replay, timing } · { type:'error', message }
 */
const OPENING_REASON = 'Page opening';
router.post('/opening', async (req, res) => {
  if (!config.enabled()) return off(res);
  const { page: pageName, visitorId, face: faceTicket } = req.body || {};
  const page = config.page(pageName);
  if (!page) return res.status(404).json({ error: 'No chat on this page.' });
  const visitor = conversation.cleanVisitorId(visitorId);
  if (!visitor) return res.status(400).json({ error: 'visitorId: 8–64 letters, digits, - or _' });

  const started = Date.now();
  const timing = {};
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = ev => { if (!gone.signal.aborted) { res.write(`data: ${JSON.stringify(ev)}\n\n`); if (res.flush) res.flush(); } };
  res.write(':ok\n\n');

  let conversationId = null;
  try {
    const voiceConf = config.speechOf(page);
    const on = !!voiceConf && speech.allowance.take(page.name, visitor, voiceConf.dailyAnswers);
    const face = on ? await openFace(page, visitor, faceTicket) : undefined;
    if (gone.signal.aborted) return;
    send({ type: 'speech', on, ...(on ? {} : { reason: voiceConf ? 'limit' : 'off' }), ...(face === undefined ? {} : { face: !!face }) });
    const voice = on ? startVoice(voiceConf, { page, send, signal: gone.signal, timing, started, face }) : null;

    const opened = await conversation.open({ page: page.name, slug: page.slug, visitorId: visitor });
    conversationId = opened.conversationId;
    // One at a time per conversation (as /chat): two quick presses make ONE opening, the second replays it.
    const result = await oneAtATime(`voice:${conversationId}`, async () => {
      const saved = await conversation.savedOpening({ conversationId, reason: OPENING_REASON });
      if (saved) {
        send({ type: 'text', text: saved.text });
        send({ type: 'saved', messageId: saved.id });
        if (voice) voice.push(saved.text);
        return { messageId: saved.id, replay: true };
      }
      const said = await turn.opening({
        slug: page.slug,
        conversationId,
        user: opened.user,
        reason: OPENING_REASON,
        brief: page.openingBrief || '',
        onText: piece => {
          if (timing.firstTextMs === undefined) timing.firstTextMs = Date.now() - started;
          send({ type: 'text', text: piece });
          if (voice) voice.push(piece);
        },
        onSaved: id => send({ type: 'saved', messageId: id }),
      });
      return { messageId: said.messageId, replay: false };
    });
    if (voice) await voice.end();
    timing.doneMs = Date.now() - started;
    send({ type: 'done', conversationId, messageId: result.messageId, replay: result.replay, timing });
  } catch (err) {
    console.error('[voice] opening failed:', err.message);
    record(err, { page: page.name, conversationId, step: 'opening' });
    send({ type: 'error', message: 'משהו השתבש. אפשר לנסות שוב בעוד רגע.' });
  }
  if (!gone.signal.aborted) res.end();
});

/** GET /chat/history?page=&visitorId= — the visitor's conversation so far (nothing is created). */
router.get('/chat/history', async (req, res) => {
  if (!config.enabled()) return off(res);
  const page = config.page(req.query.page);
  if (!page) return res.status(404).json({ error: 'No chat on this page.' });
  const visitor = conversation.cleanVisitorId(req.query.visitorId);
  if (!visitor) return res.status(400).json({ error: 'visitorId: 8–64 letters, digits, - or _' });
  try {
    res.json({ messages: await conversation.history({ page: page.name, slug: page.slug, visitorId: visitor }) });
  } catch (err) {
    console.error('[voice] history failed:', err.message);
    res.status(500).json({ error: 'Could not read the conversation.' });
  }
});

// ── the live face (avatar.js) ──────────────────────────────────────────
/** A speaker into the visitor's live face, null if the ticket is dead, undefined if none was given / no face here. */
async function openFace(page, visitor, ticket) {
  if (!ticket || !config.faceOf(page)) return undefined;
  try { return await avatar.open(String(ticket), { page: page.name, visitor }); } catch (err) {
    record(err, { page: page.name, step: 'face' });
    return null;
  }
}

/** The face routes' common checks → { page, visitor } or an answer already sent. */
function faceRequest(req, res) {
  if (!config.enabled()) { off(res); return null; }
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }   // a text/plain beacon
  const page = config.page(body.page);
  if (!page) { res.status(404).json({ error: 'No chat on this page.' }); return null; }
  if (!config.faceOf(page)) { res.status(409).json({ error: 'There is no face on this page.', reason: 'off' }); return null; }
  const visitor = conversation.cleanVisitorId(body.visitorId);
  if (!visitor) { res.status(400).json({ error: 'visitorId: 8–64 letters, digits, - or _' }); return null; }
  return { page, visitor, ticket: typeof body.face === 'string' ? body.face : null };
}

router.post('/face/start', async (req, res) => {
  const r = faceRequest(req, res);
  if (!r) return;
  if (!avatar.starts.take(r.page.name, r.visitor, r.page.face.dailyStarts)) return res.status(429).json({ error: 'The face is resting for today.', reason: 'limit' });
  try {
    res.json({ ok: true, ...(await avatar.start({ page: r.page, visitor: r.visitor })) });
  } catch (err) {
    console.error('[voice] face start failed:', err.message);
    record(err, { page: r.page.name, step: 'face' });
    res.status(err.status === 409 ? 409 : 502).json({ error: 'The face is not available right now.' });
  }
});

router.post('/face/interrupt', async (req, res) => {
  const r = faceRequest(req, res);
  if (!r) return;
  if (!r.ticket) return res.status(400).json({ error: 'face: the ticket from /face/start' });
  res.json({ ok: await avatar.interrupt(r.ticket, { page: r.page.name, visitor: r.visitor }).catch(() => false) });
});

router.post('/face/stop', express.text({ type: 'text/plain', limit: '16kb' }), async (req, res) => {
  const r = faceRequest(req, res);
  if (!r) return;
  if (!r.ticket) return res.status(400).json({ error: 'face: the ticket from /face/start' });
  try {
    res.json({ ok: await avatar.stop(r.ticket, { page: r.page.name, visitor: r.visitor }) });
  } catch (err) {
    console.error('[voice] face stop failed:', err.message);
    res.status(502).json({ error: 'Could not stop the face.' });
  }
});

router.post('/session', async (req, res) => {
  if (!config.enabled()) return off(res);
  const { page: pageName, visitorId } = req.body || {};
  const page = config.page(pageName);
  if (!page) return res.status(404).json({ error: 'No voice on this page.' });
  if (!page.provider) return res.status(409).json({ error: 'Voice is not on for this page yet.' });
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
module.exports._internals = { lastUserText, sessionFrom, sameSecret, secretFrom, notes };
