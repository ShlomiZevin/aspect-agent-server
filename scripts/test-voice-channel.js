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
stub('builder/services/errorCenter.js', { record: () => {}, wasRecorded: () => false });
stub('whatsappWebhook/agentTurn.js', { _internals: { oneAtATime: (k, fn) => fn() } });
const opened = [];
stub('voiceChannel/conversation.js', {
  BY: 'voice',
  selfUrl: p => `http://127.0.0.1:${process.env.PORT}${p}`,
  cleanVisitorId: v => (/^[A-Za-z0-9_-]{8,64}$/.test(String(v || '')) ? String(v) : null),
  open: async a => { opened.push(a); return { user: { id: 7, externalId: `voice_${a.page}_${a.visitorId}` }, conversationId: 4242, created: true }; },
  history: async a => (a.visitorId === 'visitor-abc-123' ? [{ role: 'user', text: 'היי', at: 't1' }, { role: 'assistant', text: 'היי עידו', at: 't2' }] : []),
});

const SECRET = 'test-secret-0123456789-abcdefghij';
process.env.VOICE_LLM_SECRET = SECRET;
process.env.ELEVENLABS_API_KEY = 'xi-TEST-KEY-never-in-output';
process.env.LIVEAVATAR_API_KEY = 'la-TEST-KEY-never-in-output';
process.env.VOICE_PAGES = JSON.stringify({
  ido: { slug: 'lybi-for-ido-welcome', provider: 'liveavatar', elevenAgentId: 'agent_test', liveAvatar: { avatarId: 'av-1', secretId: 'sec-1', sandbox: true, maxSeconds: 300 } },
  plain: { slug: 'some-agent', provider: 'elevenlabs', elevenAgentId: 'agent_plain' },
  textonly: { slug: 'text-agent' },
  'Bad Name': { slug: 'x', elevenAgentId: 'y' },
  noslug: { elevenAgentId: 'y' },
  noavatar: { slug: 'x', provider: 'liveavatar', elevenAgentId: 'y' },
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
    ok(Object.keys(pages).sort().join(',') === 'ido,plain,textonly', 'only the valid pages load', Object.keys(pages).join(','));
    ok(pages.textonly.provider === null && pages.textonly.elevenAgentId === null, 'a page without a provider is text chat only');
    ok(problems.length === 3, 'each bad page is named', problems.join(' | '));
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

    section('G  doors and mount');
    const manifest = fs.readFileSync(path.join(ROOT, 'access/manifest.js'), 'utf8');
    for (const rule of ["['POST', '/api/voice/chat', 'public']", "['GET', '/api/voice/chat/history', 'public']", "['POST', '/api/voice/llm/**', 'public']", "['GET', '/api/voice/pages/:x', 'public']", "['POST', '/api/voice/session', 'public']", "['POST', '/api/voice/session/stop', 'public']"]) {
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
