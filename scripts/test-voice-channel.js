#!/usr/bin/env node
/**
 * Battery for the voice channel (voiceChannel/) — fully offline:
 * no database, no model, no ElevenLabs / LiveAvatar. A fake runtime (a local
 * HTTP server speaking the runtime's SSE) stands in for our own turn, and the
 * providers' HTTP is a stubbed fetch.
 *
 *   node scripts/test-voice-channel.js
 *
 * A  the signed voice session (sign / verify / tamper / expiry / find in text)
 * B  page config (valid pages, problems named)
 * C  the Custom LLM: OpenAI-compatible SSE, the lock, what reaches the runtime
 * D  the reply: talker tokens only, the assistant.message fallback, a protection
 *    block, a failed turn, an interruption stops the runtime turn
 * E  providers: ElevenLabs token, LiveAvatar token+start+stop — request shapes,
 *    keys never in what the page gets
 * F  /session and /pages, end to end with a stubbed conversation
 * G  the doors (access/manifest.js) and the mount line
 * H  the page chat: /chat streams the reply, /chat/history creates nothing
 * I  spoken answers: what may be read aloud, the pronunciation table, cutting the
 *    stream into pieces, audio in order, the daily cap, /chat with a recording end
 *    to end (stubbed speech-to-text + ElevenLabs), the key never reaches the page
 * J  "play this answer" (/speak): only a saved reply of THIS visitor, by id — never
 *    arbitrary text; the same voice and cleaning; the same daily cap; /chat tells the id
 * K  the live face (avatar.js, LiveAvatar LITE): /face/start (token+start shapes, the ticket
 *    hides the control address, bound to page+visitor), our PCM to the face over its control
 *    socket (fake WebSocket) from /chat and /speak, interrupt, stop (JSON and beacon), the
 *    daily cap on new sessions, a dead ticket falls back to audio for the page
 * L  the opening (/opening): the agent speaks first through the runtime's proactive turn (default
 *    crew, published, no brief, no user message), written + spoken; later presses replay the saved
 *    one with no new model turn; the daily cap; a silent crew; never text from the page
 * M  notes (/note): what the visitor wrote, emailed to the page's notify.to only — config, refusals,
 *    the per-visitor and per-page daily caps, a failed email
 */
const path = require('path');
const http = require('http');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`); } };
const section = t => console.log(`\n${t}`);

// ── stubs: nothing here may reach a database ───────────────────────────
function stub(rel, exports) {
  const file = require.resolve(path.join(ROOT, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('services/db.pg.js', new Proxy({}, { get: () => { throw new Error('the battery must not touch the database'); } }));
stub('access/internal.js', { headersFor: async () => ({}), verify: async () => null, ours: () => true });
stub('builder/services/errorCenter.js', { record: () => {}, wasRecorded: () => false, withContext: (facts, fn) => { proactive.contexts.push(facts); return fn(); } });
// the runtime's proactive turn (the opening): a fake that streams like a talker and saves message 555
const proactive = { calls: [], resolved: [], contexts: [], tokens: ['היי עידו, ', 'אני ליבי. ', 'מה מעניין אותך?'], outcome: 'spoke' };
stub('builder/runtime/BuilderRunner.js', {
  resolveTurnRunnable: async a => { proactive.resolved.push(a); return { agent: { body: { defaultCrewId: 'crew-default' } }, crew: { id: 'crew-default' } }; },
  runProactive: async a => {
    proactive.calls.push(a);
    if (proactive.outcome !== 'spoke') return { outcome: 'silent', assistantMessageId: null };
    a.emit('addon.start', { instanceId: 't1', pluginId: 'talker' });
    for (const t of proactive.tokens) a.emit('addon.token', { instanceId: 't1', token: t });
    a.emit('addon.output', { instanceId: 't1' });
    a.emit('assistant.message', { messageId: 555, text: proactive.tokens.join('') });
    proactive.saved.set(a.conversationId, { id: 555, text: proactive.tokens.join('') });
    return { outcome: 'spoke', assistantMessageId: 555 };
  },
});
proactive.saved = new Map();
proactive.lookups = [];
stub('whatsappWebhook/agentTurn.js', { _internals: { oneAtATime: (k, fn) => fn() } });
const opened = [];
stub('voiceChannel/conversation.js', {
  BY: 'voice',
  selfUrl: p => `http://127.0.0.1:${process.env.PORT}${p}`,
  cleanVisitorId: v => (/^[A-Za-z0-9_-]{8,64}$/.test(String(v || '')) ? String(v) : null),
  open: async a => { opened.push(a); return { user: { id: 7, externalId: `voice_${a.page}_${a.visitorId}` }, conversationId: 4242, created: true }; },
  history: async a => (a.visitorId === 'visitor-abc-123' ? [{ role: 'user', text: 'היי', at: 't1' }, { role: 'assistant', text: 'היי עידו', at: 't2' }] : []),
  // the saved replies (/speak): message 77 is a reply in each of these visitors' own conversation
  answer: async a => { answers.calls.push(a); return a.messageId === 77 && answers.owners.has(a.visitorId) ? answers.text : (a.messageId === 78 ? '[בחיוך] 😉' : null); },
  // the saved opening (/opening): whatever the fake proactive turn saved, found by its reason
  savedOpening: async a => { proactive.lookups.push(a); return proactive.saved.get(a.conversationId) || null; },
});
const answers = { calls: [], owners: new Set(['visitor-abc-123', 'visitor-cap-0003', 'visitor-cap-0004']), text: '[בחיוך, טון חם]\nהיי עידו, זו התשובה שלי. 😉 [קישור](https://x.y)\n\n- עוד שורה אחת חשובה.' };
const mails = { calls: [], fail: false };
stub('services/email.service.js', { sendPageNoteEmail: async a => { if (mails.fail) throw new Error('smtp down'); mails.calls.push(a); } });
const stt = { calls: [], answer: () => 'מה חדש בשוק?' };
stub('services/transcription.service.js', { transcribeWithOpenAI: async (buf, name, mime) => { stt.calls.push({ size: buf.length, name, mime }); return stt.answer(); } });

const SECRET = 'test-secret-0123456789-abcdefghij';
process.env.VOICE_LLM_SECRET = SECRET;
process.env.ELEVENLABS_API_KEY = 'xi-TEST-KEY-never-in-output';
process.env.LIVEAVATAR_API_KEY = 'la-TEST-KEY-never-in-output';
const SPEECH = { voiceId: 's0T0DT6EAPeX57MQpn3I', model: 'eleven_v4_turbo', language: 'he', dailyAnswers: 5, say: { 'עידו': 'אידו' } };
process.env.VOICE_PAGES = JSON.stringify({
  badbrief: { slug: 'x', openingBrief: 42 },
  ido: { slug: 'lybi-for-ido-welcome', openingBrief: '  עידו פתח עכשיו את דף המתנה שלו.  ', provider: 'liveavatar', elevenAgentId: 'agent_test', liveAvatar: { avatarId: 'av-1', secretId: 'sec-1', sandbox: true, maxSeconds: 300 }, speech: SPEECH },
  capped: { slug: 'capped-agent', speech: { ...SPEECH, dailyAnswers: 2 } },
  badspeech: { slug: 'x', speech: { voiceId: 'no spaces allowed', model: 'eleven_v4_turbo' } },
  plain: { slug: 'some-agent', provider: 'elevenlabs', elevenAgentId: 'agent_plain' },
  textonly: { slug: 'text-agent', notify: { to: [' noa@lybi.ai ', 'hila@freeda.ai'], subject: '  עידו כתב  ', dailyNotes: 2 } },
  badnotify: { slug: 'x', notify: { to: ['not an address'] } },
  'Bad Name': { slug: 'x', elevenAgentId: 'y' },
  noslug: { elevenAgentId: 'y' },
  noavatar: { slug: 'x', provider: 'liveavatar', elevenAgentId: 'y' },
  faced: { slug: 'faced-agent', speech: SPEECH, face: { avatarId: '0b3c2d1e-1111-4222-8333-944455556666', sandbox: true, maxSeconds: 120, dailyStarts: 3 } },
  facenospeech: { slug: 'x', face: { avatarId: '0b3c2d1e-1111-4222-8333-944455556666' } },
  facebadid: { slug: 'x', speech: SPEECH, face: { avatarId: 'not-a-uuid' } },
});

const sessionToken = require(path.join(ROOT, 'voiceChannel/sessionToken'));
const config = require(path.join(ROOT, 'voiceChannel/config'));
const express = require('express');

// ── the fake runtime ───────────────────────────────────────────────────
const runtime = { script: null, posts: [], stops: [], delayMs: 0 };
const fakeRuntime = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', async () => {
    if (/\/stop$/.test(req.url)) { runtime.stops.push(req.url); res.end('{"ok":true}'); return; }
    if (/\/messages$/.test(req.url)) {
      runtime.posts.push({ url: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(':ok\n\n');
      for (const ev of runtime.script) {
        if (runtime.delayMs) await new Promise(r => setTimeout(r, runtime.delayMs));
        if (res.destroyed) return;
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
      res.end();
      return;
    }
    res.statusCode = 404; res.end();
  });
});

// ── our router on its own app ──────────────────────────────────────────
const app = express();
app.use(express.json());
app.use('/api/voice', require(path.join(ROOT, 'voiceChannel/route')));
const ours = http.createServer(app);

const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

async function sse(port, pathname, { body, headers = {}, abortAfterChunks = 0 } = {}) {
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctrl.signal,
  });
  if (!(res.headers.get('content-type') || '').includes('event-stream')) return { status: res.status, json: await res.json().catch(() => null) };
  const chunks = []; let done = false; let buffer = '';
  const dec = new TextDecoder();
  try {
    for await (const part of res.body) {
      buffer += dec.decode(part, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) !== -1) {
        const line = buffer.slice(0, cut).trim(); buffer = buffer.slice(cut + 2);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { done = true; continue; }
        chunks.push(JSON.parse(data));
        if (abortAfterChunks && chunks.length >= abortAfterChunks) { ctrl.abort(); throw new Error('aborted'); }
      }
    }
  } catch (err) { if (err.message !== 'aborted' && err.name !== 'AbortError') throw err; }
  const text = chunks.map(c => (c.choices[0].delta.content || '')).join('');
  return { status: res.status, chunks, done, text };
}

const talkerTurn = tokens => [
  { type: 'conversation', conversationId: 4242 },
  { type: 'addon.start', instanceId: 'a1', pluginId: 'talker', label: 'Talker' },
  ...tokens.map(t => ({ type: 'addon.token', instanceId: 'a1', token: t })),
  { type: 'addon.output', instanceId: 'a1', label: 'Talker' },
  { type: 'addon.start', instanceId: 'r1', pluginId: 'rules', label: 'rules' },
  { type: 'addon.token', instanceId: 'r1', token: 'NOT-SPOKEN' },
  { type: 'addon.output', instanceId: 'r1', label: 'rules' },
  { type: 'assistant.message', messageId: 1, text: tokens.join('') },
  { type: 'done', totalMs: 10 },
];

(async () => {
  const runtimePort = await listen(fakeRuntime);
  process.env.PORT = String(runtimePort);
  const port = await listen(ours);
  const good = sessionToken.sign(SECRET, { page: 'ido', slug: 'lybi-for-ido-welcome', conversationId: 4242, owner: 'voice_ido_visitor123' });
  const auth = { Authorization: `Bearer ${SECRET}` };
  const llmBody = (extra = {}) => ({
    model: 'lybi', stream: true,
    messages: [
      { role: 'system', content: `את ליבי.\nvoice_session: ${good}` },
      { role: 'user', content: 'מה נשמע?' },
      { role: 'assistant', content: 'טוב' },
      { role: 'user', content: [{ type: 'text', text: 'ספרי לי חדשות' }] },
    ],
    ...extra,
  });

  try {
    section('A  the signed voice session');
    const p = sessionToken.verify(SECRET, good);
    ok(p && p.slug === 'lybi-for-ido-welcome' && p.conversationId === 4242 && p.owner === 'voice_ido_visitor123', 'sign → verify gives back the binding');
    ok(sessionToken.verify('another-secret-0123456789-xyz', good) === null, 'another secret refuses it');
    const [pre, b, s] = [good.slice(0, 4), ...good.slice(4).split('.')];
    const forged = Buffer.from(JSON.stringify({ v: 1, page: 'ido', slug: 'other-agent', conversationId: 1, owner: 'x', exp: 9e9 })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    ok(sessionToken.verify(SECRET, `${pre}${forged}.${s}`) === null, 'a changed body with the old signature is refused');
    ok(sessionToken.verify(SECRET, sessionToken.sign(SECRET, { page: 'ido', slug: 's', conversationId: 1, owner: 'o', ttlSeconds: -10 })) === null, 'an expired session is refused');
    ok(sessionToken.verify(SECRET, 'nonsense') === null && sessionToken.verify(SECRET, null) === null, 'garbage is refused');
    ok(sessionToken.findIn(`hello voice_session: ${good} bye`) === good, 'found inside a system prompt');
    ok(b && b.length > 10, 'token has a body');

    section('B  page config');
    const { pages, problems } = config.pages();
    ok(Object.keys(pages).sort().join(',') === 'capped,faced,ido,plain,textonly', 'only the valid pages load', Object.keys(pages).join(','));
    ok(pages.textonly.provider === null && pages.textonly.elevenAgentId === null, 'a page without a provider is text chat only');
    ok(problems.length === 8 && problems.some(p => /speech\.voiceId/.test(p)), 'each bad page is named (a bad speech voice too)', problems.join(' | '));
    ok(problems.some(p => /badbrief.*openingBrief/.test(p)) && pages.ido.openingBrief === 'עידו פתח עכשיו את דף המתנה שלו.' && pages.capped.openingBrief === null, 'openingBrief: read (trimmed); none = null; not text = named');
    ok(problems.some(p => /facenospeech.*needs speech/.test(p)) && problems.some(p => /facebadid.*face\.avatarId/.test(p)), 'a face without speech, or with a bad avatar id, is named');
    ok(pages.faced.face && pages.faced.face.sandbox === true && pages.faced.face.maxSeconds === 120 && pages.faced.face.quality === 'high' && pages.faced.face.dailyStarts === 3 && pages.ido.face === null, 'face settings read (defaults: quality high); no face = null');
    ok(config.faceOf(pages.faced) && config.faceOf(pages.ido) === null, 'faceOf: on with a face, speech and the key');
    { const k = process.env.LIVEAVATAR_API_KEY; delete process.env.LIVEAVATAR_API_KEY; ok(config.faceOf(config.page('faced')) === null, 'faceOf: off without LIVEAVATAR_API_KEY'); process.env.LIVEAVATAR_API_KEY = k; }
    ok(pages.ido.speech && pages.ido.speech.model === 'eleven_v4_turbo' && pages.ido.speech.dailyAnswers === 5 && pages.ido.speech.say['עידו'] === 'אידו', 'speech settings read (voice, model, cap, pronunciation)');
    ok(pages.textonly.speech === null && pages.capped.speech.language === 'he', 'no speech = written answers only; language defaults to he');
    ok(config.speechOf(pages.ido) && config.speechOf(pages.textonly) === null, 'speechOf: on with a voice and the key');
    const keepKey = process.env.ELEVENLABS_API_KEY; delete process.env.ELEVENLABS_API_KEY;
    ok(config.speechOf(config.page('ido')) === null, 'speechOf: off without ELEVENLABS_API_KEY');
    process.env.ELEVENLABS_API_KEY = keepKey;
    ok(pages.plain.provider === 'elevenlabs' && pages.ido.liveAvatar.sandbox === true && pages.ido.liveAvatar.maxSeconds === 300, 'provider and LiveAvatar settings read');

    section('C  the Custom LLM (OpenAI-compatible)');
    runtime.script = talkerTurn(['שלום ', 'עדו', ', הנה ', 'החדשות.']);
    let r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: auth });
    ok(r.status === 200 && r.done, 'streams and ends with [DONE]', `status ${r.status}`);
    ok(r.chunks[0] && r.chunks[0].object === 'chat.completion.chunk' && r.chunks[0].choices[0].delta.role === 'assistant', 'first chunk opens the assistant role');
    ok(r.chunks[r.chunks.length - 1].choices[0].finish_reason === 'stop', 'last chunk says stop');
    ok(r.text.trim() === 'שלום עדו, הנה החדשות.', 'the talker\'s words, in order', JSON.stringify(r.text));
    ok(!r.text.includes('NOT-SPOKEN'), 'other add-ons\' tokens are not spoken');
    const sent = runtime.posts[runtime.posts.length - 1];
    ok(sent.url === '/api/agents/lybi-for-ido-welcome/conversations/4242/messages', 'the turn goes to the session\'s agent and conversation', sent.url);
    ok(sent.body.userMessage === 'ספרי לי חדשות', 'only the LAST user message is sent (array content read)', sent.body.userMessage);
    ok(sent.body.version === 'published' && sent.body.surface === 'go' && sent.body.ownerUserId === 'voice_ido_visitor123', 'published version, customer surface, the session\'s owner');

    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: { Authorization: 'Bearer wrong' } });
    ok(r.status === 401, 'a wrong key is refused (401)');
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody() });
    ok(r.status === 401, 'no key is refused (401)');
    r = await sse(port, `/api/voice/llm/k/${SECRET}/v1/chat/completions`, { body: llmBody() });
    ok(r.status === 200 && r.text.trim() === 'שלום עדו, הנה החדשות.', 'the key in the address works too');
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: { 'x-api-key': SECRET } });
    ok(r.status === 200, 'x-api-key works too');
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: { ...llmBody(), messages: [{ role: 'user', content: 'hi' }] }, headers: auth });
    ok(r.status === 400, 'no voice session → 400');
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: { ...llmBody(), messages: [{ role: 'user', content: 'hi' }], elevenlabs_extra_body: { voice_session: good } }, headers: auth });
    ok(r.status === 200, 'the session in elevenlabs_extra_body works');
    const before = runtime.posts.length;
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: { ...llmBody(), messages: [{ role: 'system', content: `voice_session: ${good}` }] }, headers: auth });
    ok(r.status === 200 && r.done && r.text === '' && runtime.posts.length === before, 'nothing said yet → an empty reply, no turn');
    const nonStream = await fetch(`http://127.0.0.1:${port}/api/voice/llm/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(llmBody({ stream: false })) });
    const nj = await nonStream.json();
    ok(nj.object === 'chat.completion' && nj.choices[0].message.content === 'שלום עדו, הנה החדשות.', 'stream:false gives one completion');

    section('D  the reply');
    runtime.script = [
      { type: 'addon.start', instanceId: 'a1', pluginId: 'talker' },
      { type: 'addon.output', instanceId: 'a1' },
      { type: 'assistant.message', text: 'תשובה שלמה בלי זרימה' },
      { type: 'done' },
    ];
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: auth });
    ok(r.text === 'תשובה שלמה בלי זרימה', 'no tokens → the whole reply is spoken', JSON.stringify(r.text));
    runtime.script = [{ type: 'protection.blocked', message: 'את זה אני לא יכולה לשמור.' }, { type: 'done' }];
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: auth });
    ok(r.text === 'את זה אני לא יכולה לשמור.', 'a protection block\'s message is spoken');
    runtime.script = [{ type: 'addon.error', instanceId: null, error: { code: 'x', message: 'boom' } }, { type: 'done' }];
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: auth });
    ok(r.done && r.text.startsWith('סליחה'), 'a failed turn says sorry instead of silence');
    runtime.script = [
      { type: 'addon.start', instanceId: 't1', pluginId: 'talker' }, { type: 'addon.token', instanceId: 't1', token: 'ראשון.' }, { type: 'addon.output', instanceId: 't1' },
      { type: 'addon.start', instanceId: 't2', pluginId: 'talker' }, { type: 'addon.token', instanceId: 't2', token: 'שני.' }, { type: 'addon.output', instanceId: 't2' },
      { type: 'done' },
    ];
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: auth });
    ok(r.text.trim() === 'ראשון. שני.', 'two talkers (after a transition) are kept apart', JSON.stringify(r.text));
    runtime.script = talkerTurn(Array.from({ length: 40 }, (_, i) => `מילה${i} `));
    runtime.delayMs = 25;
    const stopsBefore = runtime.stops.length;
    r = await sse(port, '/api/voice/llm/v1/chat/completions', { body: llmBody(), headers: auth, abortAfterChunks: 4 });
    await new Promise(res => setTimeout(res, 400));
    runtime.delayMs = 0;
    ok(runtime.stops.length === stopsBefore + 1 && /\/conversations\/4242\/stop$/.test(runtime.stops[runtime.stops.length - 1] || ''), 'an interruption stops the runtime turn', `stops ${runtime.stops.length - stopsBefore}`);

    section('E  providers');
    const providers = require(path.join(ROOT, 'voiceChannel/providers'));
    const realFetch = global.fetch;
    const calls = [];
    const fakeFetch = answers => async (url, init = {}) => {
      if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
      calls.push({ url: String(url), init });
      const a = answers.shift();
      return new Response(JSON.stringify(a.body), { status: a.status || 200, headers: { 'content-type': 'application/json' } });
    };
    global.fetch = fakeFetch([{ body: { token: 'webrtc-token-1', conversation_id: 'c1' } }]);
    const el = await providers.start(config.page('plain'), good);
    ok(calls[0].url === 'https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=agent_plain' && calls[0].init.headers['xi-api-key'] === process.env.ELEVENLABS_API_KEY, 'ElevenLabs: token for the page\'s agent, key in the header');
    ok(el.provider === 'elevenlabs' && el.conversationToken === 'webrtc-token-1' && el.dynamicVariables.voice_session === good, 'ElevenLabs: the page gets the token + voice_session');
    ok(!JSON.stringify(el).includes('TEST-KEY'), 'ElevenLabs: no key in what the page gets');

    calls.length = 0;
    global.fetch = fakeFetch([
      { body: { code: 1000, data: { session_id: 's-1', session_token: 'st-1' } } },
      { status: 201, body: { code: 1000, data: { session_id: 's-1', livekit_url: 'wss://lk.example', livekit_client_token: 'lk-client' } } },
    ]);
    const la = await providers.start(config.page('ido'), good);
    const tokenReq = JSON.parse(calls[0].init.body);
    ok(calls[0].url === 'https://api.liveavatar.com/v1/sessions/token' && calls[0].init.headers['X-API-KEY'] === process.env.LIVEAVATAR_API_KEY, 'LiveAvatar: token call with X-API-KEY');
    ok(tokenReq.mode === 'LITE' && tokenReq.avatar_id === 'av-1' && tokenReq.is_sandbox === true && tokenReq.max_session_duration === 300, 'LiveAvatar: LITE, the avatar, sandbox, duration');
    ok(tokenReq.elevenlabs_agent_config.secret_id === 'sec-1' && tokenReq.elevenlabs_agent_config.agent_id === 'agent_test' && tokenReq.elevenlabs_agent_config.dynamic_variables.voice_session === good, 'LiveAvatar: the ElevenLabs connector gets the agent + voice_session');
    ok(calls[1].url === 'https://api.liveavatar.com/v1/sessions/start' && calls[1].init.headers.Authorization === 'Bearer st-1', 'LiveAvatar: start with the session token');
    ok(la.provider === 'liveavatar' && la.livekitUrl === 'wss://lk.example' && la.livekitClientToken === 'lk-client' && la.sessionId === 's-1', 'LiveAvatar: the page gets the room');
    ok(!JSON.stringify(la).includes('TEST-KEY') && !JSON.stringify(la).includes('st-1'), 'LiveAvatar: no key or session token in what the page gets');

    calls.length = 0;
    global.fetch = fakeFetch([{ status: 401, body: { detail: { message: 'missing permission convai_read' } } }]);
    let refused = null;
    try { await providers.start(config.page('plain'), good); } catch (err) { refused = err; }
    ok(refused && refused.provider === 'elevenlabs' && /convai_read/.test(refused.message), 'a provider refusal is named');
    const keep = process.env.LIVEAVATAR_API_KEY; delete process.env.LIVEAVATAR_API_KEY;
    refused = null;
    try { await providers.start(config.page('ido'), good); } catch (err) { refused = err; }
    ok(refused && refused.status === 503, 'a missing key is a 503, not a crash');
    process.env.LIVEAVATAR_API_KEY = keep;

    section('F  /session and /pages');
    let resp0; let j = await (await realFetch(`http://127.0.0.1:${port}/api/voice/pages/ido`)).json();
    ok(j.chat === true && j.voice === true && j.provider === 'liveavatar', '/pages/ido says chat and voice are on, through LiveAvatar');
    j = await (await realFetch(`http://127.0.0.1:${port}/api/voice/pages/textonly`)).json();
    ok(j.chat === true && j.voice === false && j.provider === null, '/pages for a text-only page: chat on, voice off');
    resp0 = await realFetch(`http://127.0.0.1:${port}/api/voice/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'textonly', visitorId: 'visitor-abc-123' }) });
    ok(resp0.status === 409, '/session on a text-only page is refused (409)');
    j = await (await realFetch(`http://127.0.0.1:${port}/api/voice/pages/nope`)).json();
    ok(j.voice === false && j.chat === false, '/pages for an unknown page says off');
    calls.length = 0;
    global.fetch = fakeFetch([
      { body: { code: 1000, data: { session_id: 's-2', session_token: 'st-2' } } },
      { status: 201, body: { code: 1000, data: { session_id: 's-2', livekit_url: 'wss://lk2', livekit_client_token: 'lk2' } } },
    ]);
    let resp = await realFetch(`http://127.0.0.1:${port}/api/voice/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'visitor-abc-123' }) });
    j = await resp.json();
    ok(resp.status === 200 && j.provider === 'liveavatar' && j.livekitUrl === 'wss://lk2' && j.conversationId === 4242, '/session returns the room and the conversation');
    const vs = JSON.parse(calls[0].init.body).elevenlabs_agent_config.dynamic_variables.voice_session;
    const bound = sessionToken.verify(SECRET, vs);
    ok(bound && bound.conversationId === 4242 && bound.slug === 'lybi-for-ido-welcome' && bound.owner === 'voice_ido_visitor-abc-123', 'the voice session handed to the provider is bound to that visitor\'s conversation');
    ok(opened[opened.length - 1].page === 'ido' && opened[opened.length - 1].slug === 'lybi-for-ido-welcome', 'the conversation opened for the page\'s agent');
    resp = await realFetch(`http://127.0.0.1:${port}/api/voice/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'x' }) });
    ok(resp.status === 400, 'a bad visitorId is refused');
    resp = await realFetch(`http://127.0.0.1:${port}/api/voice/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'nope', visitorId: 'visitor-abc-123' }) });
    ok(resp.status === 404, 'an unknown page is 404');
    global.fetch = fakeFetch([{ body: { code: 1000, data: null } }]);
    calls.length = 0;
    resp = await realFetch(`http://127.0.0.1:${port}/api/voice/session/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', sessionId: 's-2' }) });
    ok(resp.status === 200 && calls[0] && calls[0].url === 'https://api.liveavatar.com/v1/sessions/stop' && JSON.parse(calls[0].init.body).session_id === 's-2', '/session/stop ends the LiveAvatar session');
    global.fetch = realFetch;
    const keepSecret = process.env.VOICE_LLM_SECRET; delete process.env.VOICE_LLM_SECRET;
    resp = await realFetch(`http://127.0.0.1:${port}/api/voice/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'visitor-abc-123' }) });
    ok(resp.status === 503, 'no VOICE_LLM_SECRET → the channel is off (503)');
    process.env.VOICE_LLM_SECRET = keepSecret;

    section('H  the page chat (/chat, /chat/history)');
    runtime.script = talkerTurn(['בוקר ', 'טוב ', 'עידו.']);
    opened.length = 0;
    const chatRes = await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'visitor-abc-123', text: '  מה חדש?  ' }) });
    const chatText = await chatRes.text();
    const evs = chatText.split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5)));
    ok(chatRes.status === 200 && evs.filter(e => e.type === 'text').map(e => e.text).join('').trim() === 'בוקר טוב עידו.', 'the reply streams as text pieces');
    ok(evs[evs.length - 1].type === 'done' && evs[evs.length - 1].conversationId === 4242, 'ends with done + the conversation');
    const chatSent = runtime.posts[runtime.posts.length - 1];
    ok(chatSent.body.userMessage === 'מה חדש?' && chatSent.url === '/api/agents/lybi-for-ido-welcome/conversations/4242/messages' && chatSent.body.ownerUserId === 'voice_ido_visitor-abc-123', 'the visitor\'s words go to the page\'s agent, in the visitor\'s conversation');
    ok(opened[0] && opened[0].page === 'ido' && opened[0].visitorId === 'visitor-abc-123', 'the same conversation door as the voice (conversation.open)');
    let bad = await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'visitor-abc-123', text: '   ' }) });
    ok(bad.status === 400, 'empty text is refused');
    bad = await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'visitor-abc-123', text: 'א'.repeat(2001) }) });
    ok(bad.status === 400, 'over 2,000 characters is refused');
    bad = await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'nope', visitorId: 'visitor-abc-123', text: 'hi' }) });
    ok(bad.status === 404, 'an unknown page is 404');
    runtime.script = [{ type: 'addon.error', instanceId: null, error: { message: 'boom' } }, { type: 'done' }];
    const failRes = await (await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'textonly', visitorId: 'visitor-abc-123', text: 'hi' }) })).text();
    ok(/"type":"error"/.test(failRes) && !/boom/.test(failRes), 'a failed turn is an error event, without internals');
    let hist = await (await realFetch(`http://127.0.0.1:${port}/api/voice/chat/history?page=ido&visitorId=visitor-abc-123`)).json();
    ok(hist.messages.length === 2 && hist.messages[1].text === 'היי עידו', 'history returns the conversation so far');
    hist = await (await realFetch(`http://127.0.0.1:${port}/api/voice/chat/history?page=ido&visitorId=new-visitor-999`)).json();
    ok(Array.isArray(hist.messages) && hist.messages.length === 0, 'a new visitor has no history (nothing created)');

    section('I  spoken answers (speech.js + /chat with a recording)');
    const speech = require(path.join(ROOT, 'voiceChannel/speech'));
    // what may be read aloud
    const said = speech.forSpeech('[בחיוך, טון חם]  \nהיי **עידו** — תראה https://lybi.ai/x?a=1 או www.ynet.co.il 😉🎉\n- ראשון\n2. שני\n## כותרת\n> ציטוט\n[קישור](https://a.b) ו-`קוד` [נקטע');
    ok(!/[[\]*`#>]/.test(said) && !/https?:|www\./.test(said), 'stage directions, markdown, links are gone', JSON.stringify(said));
    ok(!/\p{Extended_Pictographic}/u.test(said), 'emoji are gone');
    ok(/^היי עידו — תראה/.test(said) && /\nראשון\nשני\nכותרת\nציטוט\nקישור ו-קוד/.test(said), 'the words stay, bullets / numbers / headings dropped', JSON.stringify(said));
    ok(speech.pronounce('היי עידו, לעידו ועידוד', { 'עידו': 'אידו' }) === 'היי אידו, לאידו ועידוד', 'pronunciation: whole word and behind a prefix letter, never inside another word');
    ok(speech.voiceText('עידו, בקצרה.', SPEECH) === '... אידו, בקצרה.', 'the voice gets the "..." lead and the table');
    const TABLE = { 'עידו': 'אידו', 'פיד חדשות': 'feed חדשות' };
    ok(speech.pronounce('אין לי גישה לפיד חדשות חי, ויאיר לפיד לא קשור.', TABLE) === 'אין לי גישה ל-feed חדשות חי, ויאיר לפיד לא קשור.', 'a phrase entry: "לפיד חדשות" → "ל-feed חדשות", while "יאיר לפיד" stays');
    ok(speech.pronounce('פיד  חדשות', TABLE) === 'feed חדשות', 'a phrase matches across extra spaces; no dash without a prefix');

    // cutting the stream
    const streamed = (text, n = 7) => { const s = new speech.Splitter(); const out = []; for (let i = 0; i < text.length; i += n) out.push(...s.push(text.slice(i, i + n))); out.push(...s.end()); return out; };
    const ANSWER = '[בחיוך, טון חם]  \nהיי עידו, נעים מאוד. אני ליבי.\n\nמה אני יודעת לעשות?\n- להביא לך סקירה (בשבע בבוקר). ועוד דבר!\n- לבדוק לך דברים 😉\n\n[מצביעה למטה]\nיאללה, מחכה לך.';
    let parts = streamed(ANSWER);
    ok(parts[0] === 'היי עידו, נעים מאוד.', 'first piece = the first sentence, the stage-direction line dropped', JSON.stringify(parts[0]));
    ok(parts.every(p => !/[[\]]/.test(p) && p.trim()), 'no piece carries a stage direction or is empty');
    ok(parts.join(' ').replace(/\s+/g, ' ') === speech.forSpeech(ANSWER).replace(/\s+/g, ' '), 'all the words, in order, nothing doubled', JSON.stringify(parts));
    for (const n of [1, 3, 50]) { const again = streamed(ANSWER, n); ok(again.join(' ').replace(/\s+/g, ' ') === parts.join(' ').replace(/\s+/g, ' '), `same words whatever the chunk size (${n})`); }
    parts = streamed('[בחיוך. טון חם] היי. זה הכל.');
    ok(parts[0] === 'היי. זה הכל.' || parts[0] === 'היי. זה הכל', 'never cut inside a [stage direction]', JSON.stringify(parts));
    parts = streamed('אוקיי. ' + 'מילה, '.repeat(200));
    ok(parts.length > 2 && parts.slice(1).every(p => p.length <= speech.MAX_PIECE + 10), 'a long run without sentence ends is cut (≤ MAX_PIECE)', parts.map(p => p.length).join(','));
    parts = streamed('😉');
    ok(parts.length === 0, 'nothing sayable → nothing to speak');

    // the speaker: order, concurrency, a failed piece
    const synthLog = []; let live = 0, peak = 0;
    const synth = async (conf, text) => { live++; peak = Math.max(peak, live); synthLog.push(text); await new Promise(r => setTimeout(r, text.includes('איטי') ? 60 : 5)); live--; if (text.includes('נכשל')) { const e = new Error('nope'); e.status = 500; throw e; } return Buffer.from(text); };
    const heardOrder = []; const errs = [];
    const sp = speech.speaker({ speech: SPEECH, synth, onAudio: a => heardOrder.push([a.seq, a.data.toString()]), onError: (e, seq) => errs.push(seq) });
    for (const t of ['איטי ראשון', 'שני', 'נכשל שלישי', 'רביעי', 'חמישי']) sp.say(t);
    await sp.done();
    ok(heardOrder.map(x => x[0]).join(',') === '0,1,3,4' && heardOrder[0][1] === 'איטי ראשון', 'audio comes out in order even when a later piece is ready first', JSON.stringify(heardOrder));
    ok(errs.join(',') === '2', 'a failed piece is skipped and named; the rest still play');
    ok(peak <= 2, 'at most 2 voice calls at once', `peak ${peak}`);
    const sp0 = speech.speaker({ speech: SPEECH, synth, onAudio: () => {} });
    await sp0.done();
    ok(true, 'done() with nothing said returns at once');

    // the daily cap
    speech.allowance.reset();
    ok(speech.allowance.take('p', 'v1', 2) && speech.allowance.take('p', 'v1', 2) && !speech.allowance.take('p', 'v1', 2), 'the cap: 2 a day, the third is refused');
    ok(speech.allowance.take('p', 'v2', 2) && speech.allowance.take('other', 'v1', 2), 'per visitor and per page');
    speech.allowance.day = '2000-01-01';
    ok(speech.allowance.take('p', 'v1', 2), 'a new day starts again');
    speech.allowance.reset();

    // ElevenLabs request shape + /chat with a recording, end to end
    const tts = [];
    global.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
      const body = JSON.parse(init.body);
      tts.push({ url: String(url), headers: init.headers, body });
      if (tts.failWith) return new Response(JSON.stringify({ detail: { message: 'quota_exceeded' } }), { status: tts.failWith });
      return new Response(Buffer.from(`MP3:${body.text}`), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    };
    const spokenChat = async (pageName, visitorId, audio = 'fake-webm-bytes', mime = 'audio/webm;codecs=opus') => {
      const form = new FormData();
      form.append('page', pageName); form.append('visitorId', visitorId);
      form.append('audio', new Blob([audio], { type: mime }), 'rec.webm');
      const res = await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', body: form });
      const raw = await res.text();
      return { status: res.status, raw, evs: raw.split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5))) };
    };
    j = await (await realFetch(`http://127.0.0.1:${port}/api/voice/pages/ido`)).json();
    ok(j.speech === true, '/pages/ido says speech is on');
    j = await (await realFetch(`http://127.0.0.1:${port}/api/voice/pages/textonly`)).json();
    ok(j.speech === false, '/pages for a page without a voice: speech off');

    runtime.script = talkerTurn(['[בחיוך]\n', 'היי עידו, ', 'הנה הסקירה. ', 'יש ', 'שלושה דברים.\n\n', 'ראשון 😉 ', 'https://x.y ', 'וזהו.']);
    stt.calls.length = 0; tts.length = 0;
    let sc = await spokenChat('ido', 'visitor-abc-123');
    const types = sc.evs.map(e => e.type);
    ok(sc.status === 200 && stt.calls.length === 1 && stt.calls[0].name === 'voice.webm' && stt.calls[0].mime === 'audio/webm', 'the recording goes through our speech-to-text (transcribeWithOpenAI)', JSON.stringify(stt.calls));
    ok(types[0] === 'heard' && sc.evs[0].text === 'מה חדש בשוק?', 'first event: the words we heard');
    ok(sc.evs[1].type === 'speech' && sc.evs[1].on === true, 'then: speech is on');
    ok(runtime.posts[runtime.posts.length - 1].body.userMessage === 'מה חדש בשוק?', 'the heard words run the same turn as typed text');
    ok(sc.evs.filter(e => e.type === 'text').map(e => e.text).join('').includes('היי עידו, הנה הסקירה.'), 'the written answer streams exactly as for typed text');
    const audios = sc.evs.filter(e => e.type === 'audio');
    const spokenTexts = audios.map(a => Buffer.from(a.data, 'base64').toString());
    ok(audios.length >= 2 && audios.every((a, i) => a.seq === i && a.mime === 'audio/mpeg'), 'audio pieces arrive in order, base64 mp3', audios.map(a => a.seq).join(','));
    ok(spokenTexts[0] === 'MP3:... היי אידו, הנה הסקירה.', 'the first piece is the first sentence, with the lead and the pronunciation', JSON.stringify(spokenTexts[0]));
    ok(!spokenTexts.join(' ').match(/בחיוך|😉|https?:/), 'nothing that shouldn\'t be read reaches the voice', JSON.stringify(spokenTexts));
    ok(types.lastIndexOf('audio') < types.indexOf('done') && sc.evs[sc.evs.length - 1].type === 'done', 'done comes after the last audio');
    const doneEv = sc.evs[sc.evs.length - 1];
    ok(doneEv.timing && doneEv.timing.firstAudioMs >= doneEv.timing.firstTextMs && doneEv.timing.heardMs >= 0 && doneEv.timing.pieces === audios.length, 'done carries the timing (heard, first text, first audio, pieces)', JSON.stringify(doneEv.timing));
    ok(tts[0].url === 'https://api.elevenlabs.io/v1/text-to-speech/s0T0DT6EAPeX57MQpn3I?output_format=mp3_44100_96' && tts[0].body.model_id === 'eleven_v4_turbo' && tts[0].body.language_code === 'he', 'ElevenLabs: the page\'s voice, model and language');
    ok(tts[0].headers['xi-api-key'] === process.env.ELEVENLABS_API_KEY && !sc.raw.includes('TEST-KEY'), 'the key goes only to ElevenLabs, never to the page');

    tts.length = 0;
    runtime.script = talkerTurn(['תשובה ', 'בכתב.']);
    const typed = await (await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'visitor-abc-123', text: 'שאלה בכתב' }) })).text();
    ok(!/"type":"(audio|speech|heard)"/.test(typed) && tts.length === 0 && /"type":"done"/.test(typed), 'a typed message is answered in writing only (no voice calls)');

    runtime.script = talkerTurn(['היי. ', 'עוד משפט.']);
    sc = await spokenChat('textonly', 'visitor-abc-123');
    ok(sc.evs[1].type === 'speech' && sc.evs[1].on === false && sc.evs[1].reason === 'off' && !sc.evs.some(e => e.type === 'audio') && sc.evs.some(e => e.type === 'text'), 'a page without a voice: heard + written answer, speech off');

    speech.allowance.reset();
    const capped = [];
    for (let i = 0; i < 3; i++) capped.push(await spokenChat('capped', 'visitor-cap-0001'));
    ok(capped[0].evs[1].on && capped[1].evs[1].on && capped[2].evs[1].on === false && capped[2].evs[1].reason === 'limit', 'the daily cap: the third spoken answer that day is not spoken');
    ok(!capped[2].evs.some(e => e.type === 'audio') && capped[2].evs.some(e => e.type === 'text') && capped[2].evs[capped[2].evs.length - 1].type === 'done', 'over the cap the answer is still written');
    ok((await spokenChat('capped', 'visitor-cap-0002')).evs[1].on === true, 'another visitor still gets spoken answers');

    runtime.script = talkerTurn(['משפט ראשון כאן. ', 'משפט שני כאן.\n', 'משפט שלישי.']);
    tts.length = 0; tts.failWith = 402;
    sc = await spokenChat('ido', 'visitor-abc-123');
    delete tts.failWith;
    ok(!sc.evs.some(e => e.type === 'audio') && sc.evs.some(e => e.type === 'text') && sc.evs[sc.evs.length - 1].type === 'done', 'no credit at ElevenLabs: the answer is still written and the stream ends');
    ok(tts.length <= 2, 'after a refused key / no credit the voice stops trying', `calls ${tts.length}`);

    stt.answer = () => '   ';
    sc = await spokenChat('ido', 'visitor-abc-123');
    ok(sc.evs.length === 1 && sc.evs[0].type === 'error' && sc.evs[0].code === 'not_heard', 'nothing heard → one clear error, no turn');
    stt.answer = () => { throw new Error('whisper down'); };
    sc = await spokenChat('ido', 'visitor-abc-123');
    ok(sc.evs[0].type === 'error' && !/whisper/.test(sc.raw), 'speech-to-text failing → the same error, no internals');
    stt.answer = () => 'מה חדש בשוק?';
    sc = await spokenChat('ido', 'visitor-abc-123', 'x', 'audio/mp4');
    ok(stt.calls[stt.calls.length - 1].name === 'voice.mp4', 'Safari\'s audio/mp4 is read as .mp4');
    const empty = await spokenChat('ido', 'visitor-abc-123', '');
    ok(empty.status === 400, 'an empty recording is refused');
    const big = await spokenChat('ido', 'visitor-abc-123', Buffer.alloc(8 * 1024 * 1024 + 10));
    ok(big.status === 413, 'a recording over 8 MB is refused (413)');

    section('J  "play this answer" (/speak)');
    const speak = async body => {
      const res = await realFetch(`http://127.0.0.1:${port}/api/voice/speak`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const raw = await res.text();
      let json = null; try { json = JSON.parse(raw); } catch { /* SSE */ }
      return { status: res.status, raw, json, evs: raw.split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5))) };
    };
    runtime.script = talkerTurn(['תשובה ', 'בכתב.']);
    const typedEvs = (await (await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'ido', visitorId: 'visitor-abc-123', text: 'שאלה' }) })).text())
      .split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5)));
    const savedAt = typedEvs.findIndex(e => e.type === 'saved');
    ok(savedAt > 0 && typedEvs[savedAt].messageId === 1 && savedAt < typedEvs.findIndex(e => e.type === 'done'), '/chat tells the saved answer\'s id (saved event, before done)');
    ok(typedEvs[typedEvs.length - 1].messageId === 1, 'done carries the answer\'s id too');

    speech.allowance.reset(); tts.length = 0; answers.calls.length = 0;
    let pl = await speak({ page: 'ido', visitorId: 'visitor-abc-123', messageId: 77 });
    const plAudio = pl.evs.filter(e => e.type === 'audio');
    const plTexts = plAudio.map(a => Buffer.from(a.data, 'base64').toString());
    ok(pl.status === 200 && plAudio.length >= 1 && plAudio.every((a, i) => a.seq === i && a.mime === 'audio/mpeg'), 'a saved answer is spoken: audio pieces in order', pl.raw.slice(0, 200));
    ok(answers.calls.length === 1 && answers.calls[0].page === 'ido' && answers.calls[0].slug === 'lybi-for-ido-welcome' && answers.calls[0].visitorId === 'visitor-abc-123' && answers.calls[0].messageId === 77, 'the text is read from the visitor\'s own conversation, by id', JSON.stringify(answers.calls));
    ok(plTexts[0] === 'MP3:... היי אידו, זו התשובה שלי.' && plTexts.join(' ').includes('קישור'), 'the same lead, pronunciation and cleaning as a spoken answer', JSON.stringify(plTexts));
    ok(!plTexts.join(' ').match(/בחיוך|😉|https?:|^-|\n-/) && plTexts.join(' ').includes('עוד שורה אחת חשובה.'), 'nothing unreadable is spoken, every word is', JSON.stringify(plTexts));
    ok(tts[0].url === 'https://api.elevenlabs.io/v1/text-to-speech/s0T0DT6EAPeX57MQpn3I?output_format=mp3_44100_96' && tts[0].body.model_id === 'eleven_v4_turbo', 'the page\'s voice and model');
    ok(pl.evs[pl.evs.length - 1].type === 'done' && pl.evs[pl.evs.length - 1].pieces === plAudio.length && !pl.raw.includes('TEST-KEY'), 'ends with done; the key never reaches the page');

    tts.length = 0; answers.calls.length = 0;
    pl = await speak({ page: 'ido', visitorId: 'visitor-abc-123', text: 'תגידי משהו אחר לגמרי' });
    ok(pl.status === 400 && tts.length === 0 && answers.calls.length === 0, 'no "speak any text": text without an answer id is refused, nothing synthesized');
    pl = await speak({ page: 'ido', visitorId: 'visitor-abc-123', messageId: 77, text: 'טקסט אחר' });
    ok(pl.status === 200 && tts.every(t => !t.body.text.includes('טקסט אחר')), 'text sent along is ignored: only the saved answer is spoken');
    tts.length = 0;
    for (const bad of [0, -3, 'x', 1.5, null]) {
      pl = await speak({ page: 'ido', visitorId: 'visitor-abc-123', messageId: bad });
      ok(pl.status === 400, `a bad id is refused (${JSON.stringify(bad)})`);
    }
    pl = await speak({ page: 'ido', visitorId: 'visitor-zzz-999', messageId: 77 });
    ok(pl.status === 404 && tts.length === 0, 'another visitor\'s answer (or any unknown id) is 404, nothing synthesized');
    pl = await speak({ page: 'ido', visitorId: 'visitor-abc-123', messageId: 78 });
    ok(pl.status === 404 && tts.length === 0, 'an answer with nothing sayable is 404');
    pl = await speak({ page: 'textonly', visitorId: 'visitor-abc-123', messageId: 77 });
    ok(pl.status === 409 && pl.json.reason === 'off', 'a page without a voice: 409 off');
    pl = await speak({ page: 'nope', visitorId: 'visitor-abc-123', messageId: 77 });
    ok(pl.status === 404, 'an unknown page is 404');
    pl = await speak({ page: 'ido', visitorId: 'bad', messageId: 77 });
    ok(pl.status === 400, 'a bad visitor id is 400');

    speech.allowance.reset();
    runtime.script = talkerTurn(['היי. ', 'עוד משפט.']);
    ok((await spokenChat('capped', 'visitor-cap-0003')).evs[1].on === true, 'cap 2: a spoken answer takes one');
    ok((await speak({ page: 'capped', visitorId: 'visitor-cap-0003', messageId: 77 })).status === 200, 'cap 2: playing an answer takes the second');
    pl = await speak({ page: 'capped', visitorId: 'visitor-cap-0003', messageId: 77 });
    ok(pl.status === 429 && pl.json.reason === 'limit', 'the same daily cap: the third is refused (429 limit)');
    ok((await spokenChat('capped', 'visitor-cap-0003')).evs[1].reason === 'limit', 'and spoken answers see the same count');
    ok((await speak({ page: 'capped', visitorId: 'visitor-cap-0004', messageId: 77 })).status === 200, 'another visitor still can');
    speech.allowance.reset();
    tts.length = 0;
    await speak({ page: 'capped', visitorId: 'visitor-zzz-999', messageId: 77 });
    ok(speech.allowance.take('capped', 'visitor-zzz-999', 1), 'a refused id does not use the allowance');
    speech.allowance.reset();

    tts.failWith = 402;
    pl = await speak({ page: 'ido', visitorId: 'visitor-abc-123', messageId: 77 });
    delete tts.failWith;
    ok(pl.status === 200 && !pl.evs.some(e => e.type === 'audio') && pl.evs[pl.evs.length - 1].type === 'done' && pl.evs[pl.evs.length - 1].pieces === 0, 'no credit at ElevenLabs: the stream ends with done, 0 pieces');
    global.fetch = realFetch;

    section('K  the live face (avatar.js + /face/*)');
    const avatar = require(path.join(ROOT, 'voiceChannel/avatar'));
    class FakeWS {
      constructor(url) { this.url = url; this.sent = []; this.l = {}; FakeWS.all.push(this);
        setTimeout(() => (FakeWS.refuse ? this.emit('close', {}) : this.emit('message', { data: JSON.stringify({ type: 'session.state_updated', state: 'connected' }) })), 3); }
      addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
      send(x) { if (FakeWS.failSend) throw new Error('socket gone'); this.sent.push(JSON.parse(x)); }
      close() { this.closed = true; this.emit('close', {}); }
      emit(t, e) { (this.l[t] || []).forEach(f => f(e)); }
    }
    FakeWS.all = [];
    avatar._WebSocket = FakeWS;
    const CTRL = 'wss://webrtc-signaling.heygen.io/v2/live?control_token=CTRL-SECRET-123';
    const laK = []; const ttsK = [];
    const PCM_BYTES = 72000;   // 1.5 s of 24 kHz 16-bit mono per piece
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1')) return realFetch(url, init);
      if (u.startsWith('https://api.liveavatar.com')) {
        laK.push({ url: u, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
        if (laK.refuse) return new Response(JSON.stringify({ code: 4002, message: 'Insufficient credits' }), { status: 402 });
        if (u.endsWith('/v1/sessions/token')) return new Response(JSON.stringify({ code: 1000, data: { session_id: 'sess-9', session_token: 'st-9' } }), { status: 200 });
        if (u.endsWith('/v1/sessions/start')) return new Response(JSON.stringify({ code: 1000, data: { session_id: 'sess-9', livekit_url: 'wss://room.livekit.cloud', livekit_client_token: 'lk-client-9', livekit_agent_token: 'lk-agent-9', max_session_duration: 120, ws_url: CTRL } }), { status: 201 });
        return new Response(JSON.stringify({ code: 1000, data: null }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      ttsK.push({ url: u, body });
      return new Response(Buffer.alloc(u.includes('pcm_24000') ? PCM_BYTES : 10, 1), { status: 200 });
    };
    const post = async (route, body, headers = { 'Content-Type': 'application/json' }) => {
      const res = await realFetch(`http://127.0.0.1:${port}/api/voice${route}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
      const raw = await res.text();
      let json = null; try { json = JSON.parse(raw); } catch { /* SSE */ }
      return { status: res.status, raw, json, evs: raw.split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5))) };
    };
    const spokenWithFace = async (visitorId, face, pageName = 'faced') => {
      const form = new FormData();
      form.append('page', pageName); form.append('visitorId', visitorId); if (face) form.append('face', face);
      form.append('audio', new Blob(['fake-webm'], { type: 'audio/webm' }), 'rec.webm');
      const res = await realFetch(`http://127.0.0.1:${port}/api/voice/chat`, { method: 'POST', body: form });
      const raw = await res.text();
      return { status: res.status, raw, evs: raw.split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5))) };
    };
    const V = 'visitor-face-0001';

    j = await (await realFetch(`http://127.0.0.1:${port}/api/voice/pages/faced`)).json();
    ok(j.face === true && j.speech === true, '/pages/faced: the face is on');
    j = await (await realFetch(`http://127.0.0.1:${port}/api/voice/pages/ido`)).json();
    ok(j.face === false, '/pages/ido (no face block): the face is off');

    avatar.starts.reset();
    let fs1 = await post('/face/start', { page: 'faced', visitorId: V });
    const ticket = fs1.json && fs1.json.face;
    ok(fs1.status === 200 && ticket && fs1.json.livekitUrl === 'wss://room.livekit.cloud' && fs1.json.livekitClientToken === 'lk-client-9' && fs1.json.maxSeconds === 120, '/face/start → the room to watch, a ticket, the session length', fs1.raw.slice(0, 200));
    ok(laK[0].url === 'https://api.liveavatar.com/v1/sessions/token' && laK[0].headers['X-API-KEY'] === process.env.LIVEAVATAR_API_KEY, 'token: LiveAvatar key on the server call');
    ok(laK[0].body.mode === 'LITE' && laK[0].body.avatar_id === '0b3c2d1e-1111-4222-8333-944455556666' && laK[0].body.is_sandbox === true && laK[0].body.max_session_duration === 120 && laK[0].body.video_settings.quality === 'high', 'token: LITE, the page\'s avatar, sandbox, length, quality', JSON.stringify(laK[0].body));
    ok(!laK[0].body.elevenlabs_agent_config && !laK[0].body.livekit_config, 'no ElevenLabs agent, no connector: LiveAvatar only draws');
    ok(laK[1].url === 'https://api.liveavatar.com/v1/sessions/start' && laK[1].headers.Authorization === 'Bearer st-9', 'start: with the session token');
    ok(!/CTRL-SECRET|control_token|lk-agent|TEST-KEY|sess-9/.test(fs1.raw), 'the page never gets the control address, the agent token, the session id or a key', fs1.raw);
    ok(avatar._unseal(ticket, { page: 'faced', visitor: V }).s === 'sess-9', 'the ticket opens for its own page + visitor');
    ok(avatar._unseal(ticket, { page: 'faced', visitor: 'visitor-face-0002' }) === null && avatar._unseal(ticket, { page: 'ido', visitor: V }) === null, '… and for no other visitor or page');
    ok(avatar._unseal(ticket.slice(0, -3) + (ticket.endsWith('A') ? 'BBB' : 'AAA'), { page: 'faced', visitor: V }) === null && avatar._unseal('x'.repeat(60), { page: 'faced', visitor: V }) === null, 'a tampered or made-up ticket is refused');
    fs1 = await post('/face/start', { page: 'ido', visitorId: V });
    ok(fs1.status === 409 && fs1.json.reason === 'off', 'a page without a face: 409 off');
    ok((await post('/face/start', { page: 'faced', visitorId: 'x' })).status === 400, 'a bad visitor id is 400');

    // a spoken answer goes to the face
    speech.allowance.reset(); ttsK.length = 0; FakeWS.all.length = 0;
    runtime.script = talkerTurn(['היי עידו, ', 'הנה התשובה. ', 'ועוד משפט קצר.']);
    let fc = await spokenWithFace(V, ticket);
    const sp1 = fc.evs.find(e => e.type === 'speech');
    const faceEvs = fc.evs.filter(e => e.type === 'face');
    ok(sp1 && sp1.on === true && sp1.face === true, '/chat with the ticket: speech on, through the face', JSON.stringify(sp1));
    ok(faceEvs.length >= 1 && faceEvs.every((e, i) => e.seq === i && e.ms === 1500) && !fc.evs.some(e => e.type === 'audio'), 'the page gets face events (seq, ms) and no audio', JSON.stringify(faceEvs));
    ok(ttsK.length === faceEvs.length && ttsK.every(t => t.url.endsWith('?output_format=pcm_24000') && t.body.model_id === 'eleven_v4_turbo' && t.body.text.startsWith('...')), 'our voice, as PCM 24 kHz, with the same lead + table', JSON.stringify(ttsK.map(t => t.url)));
    const ws1 = FakeWS.all[0];
    const speaks = ws1 ? ws1.sent.filter(e => e.type === 'agent.speak') : [];
    ok(ws1 && ws1.url === CTRL && FakeWS.all.length === 1, 'the server opened the session\'s control socket (once)');
    ok(speaks.length === faceEvs.length * 2 && speaks.every(e => Buffer.from(e.audio, 'base64').length <= avatar.CHUNK_BYTES), 'audio goes in ≤1 s chunks (agent.speak)', speaks.map(e => Buffer.from(e.audio, 'base64').length).join(','));
    ok(speaks.reduce((n, e) => n + Buffer.from(e.audio, 'base64').length, 0) === PCM_BYTES * faceEvs.length, 'every byte of the answer reaches the face');
    ok(typeof speaks[0].event_id === 'string' && speaks.slice(1).every(e => !e.event_id), 'one utterance per answer (its first chunk names it)');
    ok(ws1.sent[ws1.sent.length - 1].type === 'agent.speak_end', 'the answer ends with agent.speak_end');
    ok(fc.evs[fc.evs.length - 1].type === 'done' && fc.evs[fc.evs.length - 1].timing.played === faceEvs.length, 'done counts the pieces said');

    // /speak through the face (the socket is reused)
    ws1.sent.length = 0; ttsK.length = 0;
    let ps = await post('/speak', { page: 'faced', visitorId: 'visitor-abc-123', messageId: 77, face: ticket });
    ok(ps.status === 200 && ps.evs.some(e => e.type === 'speech' && e.face === false) && ps.evs.some(e => e.type === 'audio'), '/speak with someone else\'s ticket: no face (speech face:false), the page gets audio');
    const t2 = (await post('/face/start', { page: 'faced', visitorId: 'visitor-abc-123' })).json.face;
    ttsK.length = 0;
    ps = await post('/speak', { page: 'faced', visitorId: 'visitor-abc-123', messageId: 77, face: t2 });
    ok(ps.status === 200 && ps.evs[0].type === 'speech' && ps.evs[0].face === true && ps.evs.some(e => e.type === 'face') && !ps.evs.some(e => e.type === 'audio'), '/speak with the visitor\'s own ticket: the saved answer goes to the face', ps.raw.slice(0, 200));
    ok(ttsK.length && ttsK.every(t => t.url.includes('pcm_24000')), '… as PCM');
    ps = await post('/speak', { page: 'faced', visitorId: 'visitor-abc-123', text: 'תגידי משהו אחר', face: t2 });
    ok(ps.status === 400, 'still no "speak any text" with a face');

    // interrupt, a dead ticket, a lost socket
    speech.allowance.reset();
    const socketsBefore = FakeWS.all.length;
    let rk = await post('/face/interrupt', { page: 'faced', visitorId: V, face: ticket });
    ok(rk.status === 200 && rk.json.ok === true && FakeWS.all[0].sent.some(e => e.type === 'agent.interrupt') && FakeWS.all.length === socketsBefore, '/face/interrupt: agent.interrupt on the open socket');
    ok((await post('/face/interrupt', { page: 'faced', visitorId: V })).status === 400, '/face/interrupt without a ticket is 400');
    ttsK.length = 0;
    fc = await spokenWithFace(V, 'garbage-ticket-'.repeat(4));
    ok(fc.evs.find(e => e.type === 'speech').face === false && fc.evs.some(e => e.type === 'audio') && ttsK.every(t => t.url.includes('mp3')), 'a dead ticket: speech face:false, and the answer plays on the page (mp3)');
    fc = await spokenWithFace(V, null);
    ok(!('face' in fc.evs.find(e => e.type === 'speech')) && fc.evs.some(e => e.type === 'audio'), 'no ticket: exactly as before (no face field, audio)');
    FakeWS.failSend = true;
    fc = await spokenWithFace(V, ticket);
    FakeWS.failSend = false;
    ok(fc.evs.filter(e => e.type === 'face' && e.lost).length === 1 && !fc.evs.some(e => e.type === 'face' && e.seq !== undefined) && fc.evs[fc.evs.length - 1].type === 'done', 'the face lost mid-answer: one "lost" event, the text still ends with done', fc.raw.slice(0, 300));
    FakeWS.all.forEach(w => w.close()); FakeWS.all.length = 0;
    FakeWS.refuse = true;
    fc = await spokenWithFace(V, ticket);
    FakeWS.refuse = false;
    ok(fc.evs.find(e => e.type === 'speech').face === false && fc.evs.some(e => e.type === 'audio'), 'the session ended at LiveAvatar (socket closes): face:false, audio on the page');

    // stop: JSON and a text/plain beacon
    laK.length = 0;
    rk = await post('/face/stop', { page: 'faced', visitorId: V, face: ticket });
    ok(rk.status === 200 && rk.json.ok === true && laK[0].url === 'https://api.liveavatar.com/v1/sessions/stop' && laK[0].body.session_id === 'sess-9' && laK[0].headers['X-API-KEY'] === process.env.LIVEAVATAR_API_KEY, '/face/stop ends the session at LiveAvatar');
    laK.length = 0;
    rk = await post('/face/stop', JSON.stringify({ page: 'faced', visitorId: V, face: ticket }), { 'Content-Type': 'text/plain;charset=UTF-8' });
    ok(rk.status === 200 && laK.length === 1 && laK[0].url.endsWith('/v1/sessions/stop'), '/face/stop as a text/plain beacon (page hide) works too');
    laK.length = 0;
    rk = await post('/face/stop', { page: 'faced', visitorId: 'visitor-face-0002', face: ticket });
    ok(rk.status === 200 && rk.json.ok === false && laK.length === 0, 'another visitor cannot stop this face');

    // the daily cap on new sessions, and a refusal at LiveAvatar
    avatar.starts.reset();
    const S = 'visitor-face-cap1';
    for (let i = 0; i < 3; i++) await post('/face/start', { page: 'faced', visitorId: S });
    rk = await post('/face/start', { page: 'faced', visitorId: S });
    ok(rk.status === 429 && rk.json.reason === 'limit', 'dailyStarts 3: the fourth session today is refused (429 limit)');
    ok((await post('/face/start', { page: 'faced', visitorId: 'visitor-face-cap2' })).status === 200, '… per visitor');
    laK.refuse = true;
    rk = await post('/face/start', { page: 'faced', visitorId: 'visitor-face-cap3' });
    delete laK.refuse;
    ok(rk.status === 502 && !/TEST-KEY|Insufficient/.test(rk.raw), 'LiveAvatar refuses (no credits): 502, nothing of theirs reaches the page');
    avatar.starts.reset(); speech.allowance.reset();
    avatar._WebSocket = null;
    global.fetch = realFetch;

    section('L  the opening (/opening: the agent speaks first, then replays it)');
    const ttsL = [];
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1')) return realFetch(url, init);
      const body = JSON.parse(init.body);
      ttsL.push({ url: u, body });
      return new Response(Buffer.from('MP3:' + body.text), { status: 200 });
    };
    const opening = async body => {
      const res = await realFetch(`http://127.0.0.1:${port}/api/voice/opening`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const raw = await res.text();
      let json = null; try { json = JSON.parse(raw); } catch { /* SSE */ }
      return { status: res.status, raw, json, evs: raw.split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5))) };
    };
    speech.allowance.reset(); proactive.saved.clear(); proactive.calls.length = 0; opened.length = 0; runtime.posts.length = 0;
    let op = await opening({ page: 'ido', visitorId: 'visitor-open-0001' });
    const opText = op.evs.filter(e => e.type === 'text').map(e => e.text).join('').trim();
    const opDone = op.evs[op.evs.length - 1];
    ok(op.status === 200 && opText === proactive.tokens.join(''), 'first press: the agent\'s opening streams as it is written', op.raw.slice(0, 200));
    ok(proactive.calls.length === 1 && runtime.posts.length === 0, 'it is a proactive turn: nothing is posted as a user message');
    const pc = proactive.calls[0] || {};
    ok(pc.agentSlug === 'lybi-for-ido-welcome' && pc.crewId === 'crew-default' && pc.version === 'published' && pc.brief === 'עידו פתח עכשיו את דף המתנה שלו.' && pc.reason === 'Page opening' && pc.conversationId === 4242 && pc.userId === 7 && pc.ownerUserId === 'voice_ido_visitor-open-0001', 'the page\'s agent, its DEFAULT crew, published, the page\'s openingBrief as the brief, the visitor\'s own conversation', JSON.stringify({ ...pc, emit: undefined }));
    ok(proactive.resolved[0] && proactive.resolved[0].version === 'published' && proactive.resolved[0].currentCrewId === null, 'the crew comes from the published agent\'s default (not the conversation\'s current crew)');
    ok(proactive.contexts.some(c => c.agentSlug === 'lybi-for-ido-welcome' && c.conversationId === 4242), 'its errors are filed under the agent and conversation');
    ok(op.evs[0].type === 'speech' && op.evs[0].on === true, 'speech on (the page has a voice)');
    const opAudio = op.evs.filter(e => e.type === 'audio');
    ok(opAudio.length >= 1 && opAudio.every((a, i) => a.seq === i) && ttsL.length === opAudio.length && ttsL[0].body.text === '... היי אידו, אני ליבי.', 'it is spoken in pieces, in order, with the lead + pronunciation table', JSON.stringify(ttsL.map(t => t.body.text)));
    ok(op.evs.some(e => e.type === 'saved' && e.messageId === 555) && opDone.type === 'done' && opDone.messageId === 555 && opDone.replay === false, 'saved (its id, for the small play) and done: replay false');

    ttsL.length = 0;
    op = await opening({ page: 'ido', visitorId: 'visitor-open-0001' });
    ok(proactive.calls.length === 1, 'second press: NO new model turn');
    ok(op.evs.filter(e => e.type === 'text').map(e => e.text).join('') === proactive.tokens.join('') && op.evs[op.evs.length - 1].replay === true && op.evs[op.evs.length - 1].messageId === 555, 'the saved opening is shown and replayed (replay true, the same id)');
    ok(op.evs.some(e => e.type === 'audio') && ttsL.length >= 1, '… and spoken again');
    ok(proactive.lookups.every(l => l.reason === 'Page opening' && l.conversationId === 4242), 'found by its reason, in the visitor\'s own conversation');

    // the cap, silence, bad input
    speech.allowance.reset(); proactive.saved.clear(); proactive.calls.length = 0;
    op = await opening({ page: 'capped', visitorId: 'visitor-open-cap1' });
    op = await opening({ page: 'capped', visitorId: 'visitor-open-cap1' });
    op = await opening({ page: 'capped', visitorId: 'visitor-open-cap1' });
    ok(op.evs[0].type === 'speech' && op.evs[0].on === false && op.evs[0].reason === 'limit' && !op.evs.some(e => e.type === 'audio') && op.evs.some(e => e.type === 'text'), 'over the daily cap: written only (speech off, limit)');
    ok(proactive.calls.length === 1, '… and still one opening only');
    ok(proactive.calls[0].brief === '', 'a page without an openingBrief: no brief');
    op = await opening({ page: 'textonly', visitorId: 'visitor-open-0002' });
    ok(op.evs[0].on === false && op.evs[0].reason === 'off' && op.evs.some(e => e.type === 'text') && !op.evs.some(e => e.type === 'audio'), 'a page without a voice: the opening is written only');
    proactive.saved.clear(); proactive.outcome = 'silent';
    op = await opening({ page: 'ido', visitorId: 'visitor-open-0003' });
    proactive.outcome = 'spoke';
    ok(op.evs[op.evs.length - 1].type === 'error' && !op.evs.some(e => e.type === 'saved'), 'the crew stays silent: an error, nothing saved');
    ok((await opening({ page: 'ido', visitorId: 'bad' })).status === 400, 'a bad visitor id is 400');
    ok((await opening({ page: 'nope', visitorId: 'visitor-open-0004' })).status === 404, 'an unknown page is 404');
    ok((await opening({ page: 'ido', visitorId: 'visitor-open-0005', text: 'תגידי משהו אחר' })).evs.filter(e => e.type === 'text').map(e => e.text).join('').trim() === proactive.tokens.join(''), 'text sent along is ignored: only the agent\'s own words');
    speech.allowance.reset(); proactive.saved.clear();
    global.fetch = realFetch;

    section('M  notes (/note)');
    const tp = config.page('textonly');
    ok(tp.notify && tp.notify.to.join(',') === 'noa@lybi.ai,hila@freeda.ai' && tp.notify.subject === 'עידו כתב' && tp.notify.dailyNotes === 2, 'notify: addresses and subject trimmed, dailyNotes read');
    ok(config.page('ido').notify === null && config.pages().problems.some(p => /badnotify.*notify\.to/.test(p)), 'no notify = null; a bad address is named');
    const note = async body => { const r = await fetch(`http://127.0.0.1:${port}/api/voice/note`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };
    mails.calls.length = 0;
    ok((await note({ page: 'ido', visitorId: 'visitor-note-0001', text: 'היי' })).status === 404 && (await note({ page: 'nope', visitorId: 'visitor-note-0001', text: 'היי' })).status === 404, 'a page without notify, or no page: 404');
    ok((await note({ page: 'textonly', visitorId: 'bad id', text: 'היי' })).status === 400, 'a bad visitor id: 400');
    ok((await note({ page: 'textonly', visitorId: 'visitor-note-0001', text: '   ' })).status === 400 && (await note({ page: 'textonly', visitorId: 'visitor-note-0001', text: 'x'.repeat(2001) })).status === 400, 'empty or too long text: 400');
    ok(mails.calls.length === 0, 'nothing refused was emailed');
    const noted = await note({ page: 'textonly', visitorId: 'visitor-note-0001', text: '  תודה ליבי!  ', to: 'evil@x.com', subject: 'spam' });
    const m = mails.calls[0] || {};
    ok(noted.status === 200 && noted.json && noted.json.ok === true && mails.calls.length === 1, 'a note: 200, one email');
    ok(m.to && m.to.join(',') === 'noa@lybi.ai,hila@freeda.ai' && m.subject === 'עידו כתב' && m.text === 'תודה ליבי!' && m.page === 'textonly' && m.visitor === 'visitor-note-0001', 'emailed as written (trimmed) to the config\'s addresses and subject only — never ones from the page');
    await note({ page: 'textonly', visitorId: 'visitor-note-0001', text: 'שנייה' });
    const over = await note({ page: 'textonly', visitorId: 'visitor-note-0001', text: 'שלישית' });
    ok(over.status === 429 && over.json.reason === 'limit' && mails.calls.length === 2, 'over the visitor\'s daily cap: 429, not emailed');
    ok((await note({ page: 'textonly', visitorId: 'visitor-note-0002', text: 'אחר' })).status === 200, 'another visitor has his own cap');
    const notes = require(path.join(ROOT, 'voiceChannel/route'))._internals.notes; // the cap's counter
    notes.reset();
    let pageCap = 0;
    for (let i = 0; i < 201; i++) if ((await note({ page: 'textonly', visitorId: `visitor-flood-${String(i).padStart(4, '0')}`, text: 'x' })).status === 200) pageCap++;
    ok(pageCap === 200, 'the page\'s daily cap holds across visitors (200)', String(pageCap));
    notes.reset(); mails.fail = true;
    const failed = await note({ page: 'textonly', visitorId: 'visitor-note-0003', text: 'היי' });
    ok(failed.status === 502 && !JSON.stringify(failed.json).includes('smtp'), 'a failed email: 502, no detail to the page');
    mails.fail = false; notes.reset();

    section('G  doors and mount');
    const manifest = fs.readFileSync(path.join(ROOT, 'access/manifest.js'), 'utf8');
    for (const rule of ["['POST', '/api/voice/chat', 'public']", "['POST', '/api/voice/note', 'public']", "['GET', '/api/voice/chat/history', 'public']", "['POST', '/api/voice/speak', 'public']", "['POST', '/api/voice/opening', 'public']", "['POST', '/api/voice/llm/**', 'public']", "['GET', '/api/voice/pages/:x', 'public']", "['POST', '/api/voice/session', 'public']", "['POST', '/api/voice/session/stop', 'public']", "['POST', '/api/voice/face/start', 'public']", "['POST', '/api/voice/face/interrupt', 'public']", "['POST', '/api/voice/face/stop', 'public']"]) {
      ok(manifest.includes(rule), `door: ${rule}`);
    }
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const mount = server.indexOf("app.use('/api/voice', require('./voiceChannel/route'))");
    ok(mount > 0 && mount > server.indexOf('app.use(bodyParser.json('), 'mounted once, after the JSON body parser');
  } catch (err) {
    fail++; console.log(`  ✗ crashed: ${err.stack}`);
  } finally {
    fakeRuntime.close(); ours.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
