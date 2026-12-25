/**
 * Voice in an agent's chats (board #1072) — not live: a recorded message and
 * an answer read aloud, turn by turn. A wrapper around the agent's
 * conversations; the engine is not involved (the recorded message is sent by
 * the chat as an ordinary message, and an answer is read from the database).
 * Mounted on /api/agents (server.js), after access.runtimeGuard.
 *
 *   POST /:slug/voice/transcribe            multipart { audio }  → { text }
 *        The microphone in the message box. Speech to text is the one WhatsApp
 *        voice notes and the voice pages use (transcriptionService). Someone
 *        from outside (the customer chat) only when the agent's PUBLISHED voice
 *        has recording on; 403 { code: 'voice_off' } otherwise.
 *
 *   POST /:slug/conversations/:convId/messages/:messageId/speech
 *        JSON { ownerUserId, version?, voice? }  → SSE
 *        "Listen" on an answer: the text is READ from the conversation (an
 *        assistant message of THIS conversation, as the customer sees it) —
 *        a chat never sends text to be spoken. The guard in front
 *        (access/runtimeGuard.js) has already checked the conversation is the
 *        asker's. The voice: the agent's published one for an outsider (and
 *        by default); our own staff may send `voice` — the Builder chat sends
 *        the screen's setting, so what is heard there is what is set there.
 *        → { type:'audio', seq, mime, data(base64 mp3) } … { type:'done', pieces }
 *        → { type:'error', message } if nothing could be spoken
 *        Before the stream: 404 no such answer · 403 voice_off · 503 no_key.
 *
 *   POST /:slug/voice/try   JSON { voice, text }  → SSE (as above)
 *        The Builder's "Try the voice" in the voice settings — any text, so
 *        staff only (an unlisted address: access/manifest.js closes it).
 *
 * Failures go to the Error Center (area voice, code chat_voice_failed).
 */
const express = require('express');
const multer = require('multer');
const access = require('../../access');
const db = require('../../services/db.pg');
const speech = require('../../services/speech.service');
const voiceSettings = require('./index');

const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // OpenAI's own limit for one transcription
const MAX_TRY_TEXT = 600;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_AUDIO_BYTES, files: 1 } });

let errorCenter = null;
try { errorCenter = require('../services/errorCenter'); } catch { /* optional in tests */ }
const record = (err, ctx) => {
  try { if (errorCenter) errorCenter.record(err, { area: 'voice', code: 'chat_voice_failed', ...ctx }); } catch { /* never breaks a call */ }
};

/** Test seams: the speech-to-text call, the answer lookup, the synth. */
const deps = {
  transcribe: async (buffer, name, mime) => {
    const stt = require('../../services/transcription.service');
    return stt.transcribeWithOpenAI(buffer, name, mime);
  },
  answerText: async (convId, messageId) => {
    const messageHandling = require('../runtime/messageHandling');
    const { rows: [m] } = await db.query(
      `SELECT id, content, metadata FROM messages WHERE id = $1 AND conversation_id = $2 AND role = 'assistant' LIMIT 1`,
      [messageId, convId],
    );
    return m && m.content ? messageHandling.textForCustomer(m) : null;
  },
  synth: undefined, // undefined = speech.tts
};

const router = express.Router();

const slugOf = req => { try { return decodeURIComponent(req.params.slug); } catch { return req.params.slug; } };
const positive = v => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null; };

/** The voice a request runs with: staff may send the screen's setting; everyone else gets the published one. */
async function voiceFor(req, slug) {
  const m = await voiceSettings.load();
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!access.isOutsider(req) && body.voice !== undefined) {
    const problems = m.voiceProblems(body.voice);
    if (problems.length) return { bad: problems.join('; ') };
    return { resolved: m.resolveVoice(body.voice), speech: m.speechOf(body.voice) };
  }
  const which = !access.isOutsider(req) && body.version === 'active' ? 'active' : 'published';
  const stored = await voiceSettings.storedVoice(slug, which);
  if (stored === null) return { missing: true };
  return { resolved: m.resolveVoice(stored), speech: m.speechOf(stored) };
}

/** Speak `text` as SSE pieces, in order. */
async function stream(res, speechConf, text, ctx) {
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = ev => { if (!gone.signal.aborted) { res.write(`data: ${JSON.stringify(ev)}\n\n`); if (res.flush) res.flush(); } };
  res.write(':ok\n\n');

  let played = 0;
  let stopped = null; // a refused key / no credit: the rest is not tried
  let firstError = null;
  const voice = speech.speaker({
    speech: speechConf,
    signal: gone.signal,
    ...(deps.synth ? { synth: deps.synth } : {}),
    onAudio: a => { played++; send({ type: 'audio', seq: a.seq, mime: a.mime, data: a.data.toString('base64') }); },
    onError: err => {
      if (!firstError) firstError = err;
      if (err && [401, 402, 403, 429].includes(err.status)) stopped = err;
    },
  });
  const splitter = new speech.Splitter();
  for (const piece of [...splitter.push(text), ...splitter.end()]) {
    if (stopped || gone.signal.aborted) break;
    voice.say(piece);
  }
  await voice.done();
  if (firstError) {
    console.error('[voice] read aloud failed:', firstError.message);
    record(firstError, ctx);
  }
  if (!played && !gone.signal.aborted) send({ type: 'error', message: 'The answer could not be read aloud right now.' });
  send({ type: 'done', pieces: played });
  res.end();
}

// ── the microphone ─────────────────────────────────────────────────────
router.post('/:slug/voice/transcribe', (req, res, next) => {
  upload.single('audio')(req, res, err => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'The recording is too long.', code: 'too_large' });
    return res.status(400).json({ error: 'Send the recording as multipart field "audio".' });
  });
}, async (req, res) => {
  const slug = slugOf(req);
  try {
    if (access.isOutsider(req)) {
      const m = await voiceSettings.load();
      const stored = await voiceSettings.storedVoice(slug, 'published');
      if (stored === null) return res.status(404).json({ error: `No agent "${slug}"`, code: 'no_agent' });
      if (!m.resolveVoice(stored).record) return res.status(403).json({ error: 'Recording is off for this agent.', code: 'voice_off' });
    }
    if (!req.file || !req.file.buffer || !req.file.buffer.length) return res.status(400).json({ error: 'No recording.', code: 'no_audio' });
    const mime = String(req.file.mimetype || 'audio/webm');
    const ext = /mp4|m4a|aac/.test(mime) ? '.mp4' : /ogg/.test(mime) ? '.ogg' : /wav/.test(mime) ? '.wav' : /mpeg|mp3/.test(mime) ? '.mp3' : '.webm';
    const text = String(await deps.transcribe(req.file.buffer, `recording${ext}`, mime) || '').trim();
    res.json({ text });
  } catch (err) {
    console.error('[voice] transcription failed:', err.message);
    record(err, { agentSlug: slug, detail: { step: 'transcribe' } });
    res.status(502).json({ error: 'The recording could not be written out. Try again, or type.', code: 'transcribe_failed' });
  }
});

// ── "Listen" on an answer ──────────────────────────────────────────────
router.post('/:slug/conversations/:convId/messages/:messageId/speech', async (req, res) => {
  const slug = slugOf(req);
  const convId = positive(req.params.convId);
  const messageId = positive(req.params.messageId);
  if (!convId || !messageId) return res.status(400).json({ error: 'conversation and message are numbers' });
  try {
    const v = await voiceFor(req, slug);
    if (v.bad) return res.status(400).json({ error: `voice: ${v.bad}` });
    if (v.missing) return res.status(404).json({ error: `No agent "${slug}"`, code: 'no_agent' });
    if (!v.resolved.readAloud) return res.status(403).json({ error: 'Reading aloud is off for this agent.', code: 'voice_off' });
    if (!speech.hasKey()) return res.status(503).json({ error: 'There is no voice on this server.', code: 'no_key' });
    const text = await deps.answerText(convId, messageId);
    if (!text || !speech.sayable(speech.forSpeech(text))) return res.status(404).json({ error: 'No such answer.' });
    await stream(res, v.speech, text, { agentSlug: slug, conversationId: convId, detail: { step: 'read aloud', messageId } });
  } catch (err) {
    console.error('[voice] read aloud failed:', err.message);
    record(err, { agentSlug: slug, conversationId: convId, detail: { step: 'read aloud', messageId } });
    if (!res.headersSent) res.status(500).json({ error: 'Could not read the answer aloud.' });
    else res.end();
  }
});

// ── "Try the voice" (Builder, staff only) ──────────────────────────────
router.post('/:slug/voice/try', async (req, res) => {
  const slug = slugOf(req);
  const text = req.body && typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > MAX_TRY_TEXT) return res.status(400).json({ error: `text: 1–${MAX_TRY_TEXT} characters` });
  try {
    const v = await voiceFor(req, slug);
    if (v.bad) return res.status(400).json({ error: `voice: ${v.bad}` });
    if (v.missing) return res.status(404).json({ error: `No agent "${slug}"`, code: 'no_agent' });
    if (!speech.hasKey()) return res.status(503).json({ error: 'There is no voice on this server.', code: 'no_key' });
    if (!speech.sayable(speech.forSpeech(text))) return res.status(400).json({ error: 'Nothing in that text can be said.' });
    await stream(res, v.speech, text, { agentSlug: slug, detail: { step: 'try the voice' } });
  } catch (err) {
    console.error('[voice] try failed:', err.message);
    record(err, { agentSlug: slug, detail: { step: 'try the voice' } });
    if (!res.headersSent) res.status(500).json({ error: 'Could not try the voice.' });
    else res.end();
  }
});

module.exports = router;
module.exports.deps = deps;
module.exports.MAX_AUDIO_BYTES = MAX_AUDIO_BYTES;
