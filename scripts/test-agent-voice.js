#!/usr/bin/env node
/**
 * Battery for voice in an agent's chats (board #1072) — fully offline: no
 * database (db.pg is a stub), no OpenAI, no ElevenLabs (the speech-to-text
 * call and the synth are fakes).
 *
 *   node scripts/test-agent-voice.js
 *
 * A  the setting (builder/voice/voiceSettings.mjs): defaults, checks, the stored form
 * B  the microphone: POST /api/agents/:slug/voice/transcribe — outsiders only
 *    when the published voice records; the recording reaches speech to text
 * C  "Listen": POST …/messages/:messageId/speech — only a saved answer, the
 *    published voice for outsiders, the screen's voice for staff, SSE in order,
 *    a refused key stops and reports, no key / off / missing answer refused
 * D  "Try the voice" (staff)
 * E  the doors (access/manifest.js), the public limits, the mount line, the
 *    hydration line, the error registry code
 * F  the Builder MCP: GET/POST /agents/:slug/voice, the keep-rule on a whole
 *    body save (mcpRoute mounted alone over a fake project store)
 * G  the chat info a customer page reads: which voice buttons to show
 */
const path = require('path');
const fs = require('fs');
const express = require('express');

const SERVER = path.join(__dirname, '..');
process.env.DB_HOST = '127.0.0.255';
process.env.ELEVENLABS_API_KEY = 'xi-TEST-KEY-never-in-output';

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${String(extra).slice(0, 300)}` : ''}`); }
}
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// ── stubs ──────────────────────────────────────────────────────────────
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(SERVER, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const db = { rows: { voice: undefined, agentMissing: false, chat: null }, queries: [] };
stub('services/db.pg.js', new Proxy({}, {
  get(_, prop) {
    if (prop === 'then' || typeof prop === 'symbol') return undefined;
    if (prop === 'query') {
      return async (sql, params) => {
        db.queries.push({ sql, params });
        if (/v\.body->'voice' AS voice/.test(sql)) return { rows: db.rows.agentMissing ? [] : [{ voice: db.rows.voice ?? null }] };
        if (/FROM builder_agents a/.test(sql) && /AS protection/.test(sql)) return { rows: db.rows.chat ? [db.rows.chat] : [] };
        if (/FROM builder_crews c/.test(sql)) return { rows: [] };
        throw new Error(`DB stub: unexpected query ${sql.slice(0, 60)}`);
      };
    }
    return () => { throw new Error(`DB stub: ${String(prop)} called`); };
  },
}));
const outsider = req => req.headers['x-outsider'] === '1';
stub('access/index.js', { isOutsider: outsider, settings: { enabled: () => false, enforcing: () => false } });
const recorded = [];
stub('builder/services/errorCenter.js', { record: (err, ctx) => recorded.push({ message: err.message, ctx }), swallowed: () => {} });

// builderProjects for the MCP part
const mcp = { body: null, saved: [], activated: [] };
function mcpAgentDoc() {
  const body = mcp.body;
  return {
    id: 'agent_bank', slug: 'bank', name: 'Bank', ...body,
    crews: [{ id: 'crew_main', name: 'Main', addons: [], fields: [] }],
    versions: [{ id: 'v1', number: 1, body }],
    activeVersionId: 'v1', viewingVersionId: 'v1', publishedVersionId: null,
  };
}
stub('builder/services/builderProjects.js', {
  hydrateProject: async ({ agentSlug }) => (agentSlug === 'bank' ? { agents: [mcpAgentDoc()] } : null),
  saveAgentVersionAs: async args => { mcp.saved.push(clone(args)); mcp.body = clone(args.body); },
  setAgentActive: async args => { mcp.activated.push(args.versionId); },
  nextAgentWideNumber: async () => 2,
});

async function listen(app) {
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}
function sseEvents(text) {
  return text.split('\n\n').map(b => b.trim()).filter(b => b.startsWith('data: ')).map(b => JSON.parse(b.slice(6)));
}

(async () => {
  const m = await import(path.join(SERVER, 'builder/voice/voiceSettings.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'));

  // ── A ────────────────────────────────────────────────────────────────
  console.log('\nA  the setting');
  const off = m.resolveVoice(undefined);
  check('absent = off: no microphone, no Listen', !off.enabled && !off.record && !off.readAloud);
  const on = m.resolveVoice({ enabled: true });
  check('on with nothing else = both parts, Danit, he, eleven_v4_turbo',
    on.record && on.readAloud && on.voiceId === m.DEFAULT_VOICE_ID && m.DEFAULT_VOICE_ID === 's0T0DT6EAPeX57MQpn3I' && on.language === 'he' && on.model === 'eleven_v4_turbo');
  check('each part switches off on its own', !m.resolveVoice({ enabled: true, record: false }).record && m.resolveVoice({ enabled: true, record: false }).readAloud);
  check('off keeps the parts off even when set true', !m.resolveVoice({ enabled: false, record: true }).record);
  check('problems: fine setting → none', m.voiceProblems({ enabled: true, voiceId: 'abcdEFGH1234', language: 'en', say: { 'עידו': 'אידו' } }).length === 0);
  check('problems: bad id, language, unknown key, bad table entry', m.voiceProblems({ enabled: 'y', voiceId: 'x!', language: 'fr', speed: 1, say: { a: 5 } }).length === 5,
    JSON.stringify(m.voiceProblems({ enabled: 'y', voiceId: 'x!', language: 'fr', speed: 1, say: { a: 5 } })));
  check('problems: null / absent = nothing to say', m.voiceProblems(null).length === 0 && m.voiceProblems(undefined).length === 0);
  check('tidy: defaults left out', JSON.stringify(m.tidyVoice({ enabled: true, record: true, readAloud: true, voiceId: m.DEFAULT_VOICE_ID, language: 'he', say: {} })) === '{"enabled":true}');
  check('tidy: off with nothing else = absent', m.tidyVoice({ enabled: false }) === undefined);
  check('tidy: off keeps the voice and table for next time', JSON.stringify(m.tidyVoice({ enabled: false, voiceId: 'abcdEFGH1234', say: { a: 'b' } })) === '{"enabled":false,"voiceId":"abcdEFGH1234","say":{"a":"b"}}');
  check('speechOf: what the speech service gets', JSON.stringify(m.speechOf({ enabled: true, say: { a: 'b' } })) === JSON.stringify({ voiceId: m.DEFAULT_VOICE_ID, model: 'eleven_v4_turbo', language: 'he', say: { a: 'b' } }));

  // ── B/C/D: the routes ────────────────────────────────────────────────
  const route = require(path.join(SERVER, 'builder/voice/route.js'));
  const stt = [];
  route.deps.transcribe = async (buffer, name, mime) => { stt.push({ size: buffer.length, name, mime }); return '  שלום, אני רוצה לפתוח חשבון  '; };
  const answers = { 'c7:m70': 'היי עידו! [בחיוך] זה התשובה הראשונה שלי. והנה עוד משפט אחד, ארוך מספיק כדי להיות חתיכה. https://lybi.ai', 'c7:m71': '[רק הוראת במה]' };
  route.deps.answerText = async (c, mm) => answers[`c${c}:m${mm}`] ?? null;
  const synthCalls = [];
  let synthFail = null;
  route.deps.synth = async (speech, text) => {
    synthCalls.push({ speech: clone(speech), text });
    if (synthFail) { const e = new Error('ElevenLabs refused (402): quota'); e.status = synthFail; throw e; }
    await new Promise(r => setTimeout(r, text.length % 3 ? 5 : 1));
    return Buffer.from(`mp3:${text.slice(0, 10)}`);
  };

  const app = express();
  app.use(express.json());
  app.use('/api/agents', route);
  const { server, base } = await listen(app);
  const postJson = async (u, body, outsiderReq = false) => {
    const r = await fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json', ...(outsiderReq ? { 'x-outsider': '1' } : {}) }, body: JSON.stringify(body || {}) });
    return { status: r.status, text: await r.text() };
  };
  const postAudio = async (u, outsiderReq, withFile = true) => {
    const form = new FormData();
    if (withFile) form.append('audio', new Blob([Buffer.alloc(2048, 1)], { type: 'audio/webm;codecs=opus' }), 'r.webm');
    else form.append('nothing', 'x');
    const r = await fetch(base + u, { method: 'POST', body: form, headers: outsiderReq ? { 'x-outsider': '1' } : {} });
    return { status: r.status, text: await r.text() };
  };

  console.log('\nB  the microphone');
  db.rows.voice = { enabled: true, record: false };
  let r = await postAudio('/api/agents/bank/voice/transcribe', true);
  check('outsider, published voice without recording → 403 voice_off, nothing transcribed', r.status === 403 && /voice_off/.test(r.text) && stt.length === 0, r.text);
  db.rows.voice = undefined;
  r = await postAudio('/api/agents/bank/voice/transcribe', true);
  check('outsider, agent with no voice setting → 403', r.status === 403 && stt.length === 0);
  db.rows.agentMissing = true;
  r = await postAudio('/api/agents/nobody/voice/transcribe', true);
  check('outsider, no such agent → 404', r.status === 404);
  db.rows.agentMissing = false;
  db.rows.voice = { enabled: true };
  r = await postAudio('/api/agents/bank/voice/transcribe', true);
  check('outsider, recording on → the text, trimmed', r.status === 200 && JSON.parse(r.text).text === 'שלום, אני רוצה לפתוח חשבון', r.text);
  check('the recording reached speech to text whole, as webm', stt.length === 1 && stt[0].size === 2048 && stt[0].name === 'recording.webm' && /webm/.test(stt[0].mime));
  check('the published version was asked (never the working copy)', /COALESCE\(a\.published_version_id/.test(db.queries[db.queries.length - 1].sql));
  db.rows.voice = undefined;
  r = await postAudio('/api/agents/bank/voice/transcribe', false);
  check('staff (the Builder chat) may record whatever is published', r.status === 200 && stt.length === 2);
  r = await postAudio('/api/agents/bank/voice/transcribe', false, false);
  check('no recording → 400', r.status === 400);
  const keepT = route.deps.transcribe;
  route.deps.transcribe = async () => { throw new Error('whisper down'); };
  recorded.length = 0;
  r = await postAudio('/api/agents/bank/voice/transcribe', false);
  check('speech to text fails → 502 and an Error Center entry (voice / chat_voice_failed)', r.status === 502
    && recorded.length === 1 && recorded[0].ctx.area === 'voice' && recorded[0].ctx.code === 'chat_voice_failed' && recorded[0].ctx.agentSlug === 'bank');
  route.deps.transcribe = keepT;

  console.log('\nC  "Listen" on an answer');
  db.rows.voice = { enabled: true, readAloud: false };
  r = await postJson('/api/agents/bank/conversations/7/messages/70/speech', { ownerUserId: 'u1' }, true);
  check('outsider, published voice without Listen → 403, nothing synthesized', r.status === 403 && synthCalls.length === 0);
  db.rows.voice = { enabled: true, voiceId: 'PublishedVoice01', say: { 'עידו': 'אידו' } };
  r = await postJson('/api/agents/bank/conversations/7/messages/70/speech', { ownerUserId: 'u1', voice: { enabled: true, voiceId: 'SneakyVoice0001' } }, true);
  const evs = sseEvents(r.text);
  const audio = evs.filter(e => e.type === 'audio');
  check('outsider → SSE audio pieces, then done', r.status === 200 && audio.length >= 2 && evs[evs.length - 1].type === 'done' && evs[evs.length - 1].pieces === audio.length, r.text.slice(0, 200));
  check('pieces in order (seq 0,1,…), mp3, base64', audio.every((a, i) => a.seq === i && a.mime === 'audio/mpeg' && Buffer.from(a.data, 'base64').toString().startsWith('mp3:')));
  check('an outsider\'s voice in the body is ignored: the published voice speaks', synthCalls.every(c => c.speech.voiceId === 'PublishedVoice01'));
  check('the published table goes along; stage directions and links are not read',
    synthCalls[0].speech.say['עידו'] === 'אידו' && synthCalls.every(c => !c.text.includes('[') && !c.text.includes('http')));
  check('the key never reaches the chat', !r.text.includes('TEST-KEY'));
  synthCalls.length = 0;
  r = await postJson('/api/agents/bank/conversations/7/messages/70/speech', { ownerUserId: 'u1', voice: { enabled: true, voiceId: 'ScreenVoice00001' } }, false);
  check('staff (the Builder chat) → the screen\'s voice, not the published one', r.status === 200 && synthCalls.length > 0 && synthCalls.every(c => c.speech.voiceId === 'ScreenVoice00001'));
  r = await postJson('/api/agents/bank/conversations/7/messages/70/speech', { voice: { enabled: true, readAloud: false } }, false);
  check('staff with Listen off on the screen → 403', r.status === 403);
  r = await postJson('/api/agents/bank/conversations/7/messages/70/speech', { voice: { enabled: 'yes' } }, false);
  check('staff with a broken voice → 400', r.status === 400);
  synthCalls.length = 0;
  r = await postJson('/api/agents/bank/conversations/7/messages/99/speech', { ownerUserId: 'u1' }, true);
  check('an id that is not an answer of this conversation → 404, nothing synthesized', r.status === 404 && synthCalls.length === 0);
  r = await postJson('/api/agents/bank/conversations/7/messages/71/speech', { ownerUserId: 'u1' }, true);
  check('an answer with nothing sayable → 404', r.status === 404 && synthCalls.length === 0);
  r = await postJson('/api/agents/bank/conversations/x/messages/70/speech', {}, true);
  check('not numbers → 400', r.status === 400);
  const keepKey = process.env.ELEVENLABS_API_KEY; delete process.env.ELEVENLABS_API_KEY;
  r = await postJson('/api/agents/bank/conversations/7/messages/70/speech', { ownerUserId: 'u1' }, true);
  check('no ElevenLabs key on the server → 503 no_key', r.status === 503 && /no_key/.test(r.text));
  process.env.ELEVENLABS_API_KEY = keepKey;
  synthFail = 402; synthCalls.length = 0; recorded.length = 0;
  r = await postJson('/api/agents/bank/conversations/7/messages/70/speech', { ownerUserId: 'u1' }, true);
  const fe = sseEvents(r.text);
  check('no credit → an error event, done with 0 pieces, reported once', fe.some(e => e.type === 'error') && fe[fe.length - 1].pieces === 0
    && recorded.length === 1 && recorded[0].ctx.code === 'chat_voice_failed' && recorded[0].ctx.conversationId === 7, r.text.slice(0, 200));
  synthFail = null;

  console.log('\nD  "Try the voice"');
  synthCalls.length = 0;
  r = await postJson('/api/agents/bank/voice/try', { text: 'שלום עידו', voice: { enabled: true, say: { 'עידו': 'אידו' } } }, false);
  check('staff → SSE audio with the screen\'s table', r.status === 200 && sseEvents(r.text).some(e => e.type === 'audio') && synthCalls[0].speech.say['עידו'] === 'אידו');
  r = await postJson('/api/agents/bank/voice/try', { text: '' }, false);
  check('no text → 400', r.status === 400);
  server.close();

  // ── E ────────────────────────────────────────────────────────────────
  console.log('\nE  doors, limits, mount, hydration, registry');
  const manifest = require(path.join(SERVER, 'access/manifest.js'));
  check('door: transcribe is customer — anyone; the route checks the published voice itself', manifest.ruleFor('POST', '/api/agents/a/voice/transcribe').access === 'customer');
  check('door: speech is customer (runtimeGuard: own live conversation, published)', manifest.ruleFor('POST', '/api/agents/a/conversations/3/messages/9/speech').access === 'customer');
  check('door: try is staff (unlisted)', manifest.ruleFor('POST', '/api/agents/a/voice/try').access === 'staff');
  const limits = require(path.join(SERVER, 'access/publicLimits.js'));
  check('public limits: transcribe counts as an upload, speech as a message',
    limits.ROUTES['POST /api/agents/:slug/voice/transcribe']?.bucket === 'uploads' && limits.ROUTES['POST /api/agents/:slug/conversations/:id/messages/:messageId/speech']?.bucket === 'messages');
  const serverJs = fs.readFileSync(path.join(SERVER, 'server.js'), 'utf8');
  const guardAt = serverJs.indexOf("app.use('/api/agents', access.runtimeGuard)");
  const mountAt = serverJs.indexOf("app.use('/api/agents', require('./builder/voice/route'))");
  check('mounted once, after the conversation guard', mountAt > guardAt && guardAt > 0 && serverJs.split("require('./builder/voice/route')").length === 2);
  check('hydration carries `voice` (else it saves and vanishes on reload)', /voice:\s+agentBody\.voice/.test(fs.readFileSync(path.join(SERVER, 'builder/services/builderProjects.js'), 'utf8')));
  check('error code registered', /chat_voice_failed:/.test(fs.readFileSync(path.join(SERVER, 'builder/services/errorRegistry.js'), 'utf8')));
  const vc = require(path.join(SERVER, 'voiceChannel/speech.js'));
  const shared = require(path.join(SERVER, 'services/speech.service.js'));
  check('the voice pages use the SAME speech code (not a copy)', vc.tts === shared.tts && vc.Splitter === shared.Splitter && vc.pronounce === shared.pronounce && typeof vc.allowance.take === 'function');

  // ── F: the Builder MCP ───────────────────────────────────────────────
  console.log('\nF  the Builder MCP');
  const mapp = express();
  mapp.use(express.json());
  mapp.use('/builder/mcp', require(path.join(SERVER, 'builder/routes/mcpRoute.js')));
  const ms = await listen(mapp);
  const mget = async u => { const x = await fetch(`${ms.base}/builder/mcp${u}`); return { status: x.status, text: await x.text() }; };
  const mpost = async (u, b) => { const x = await fetch(`${ms.base}/builder/mcp${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); return { status: x.status, text: await x.text() }; };
  const BODY = { name: 'Bank', slug: 'bank', spec: '', persona: '', fields: [], personas: [], domains: [], parameters: [], enums: [], cortex: [], snippets: [] };
  try {
    const entry = await mget('/');
    check('entry page teaches the voice (endpoint, keys, the pronunciation table)', entry.status === 200 && entry.text.includes('/agents/<slug>/voice')
      && /`voice` in the agent body/.test(entry.text) && entry.text.includes('readAloud') && entry.text.includes('pronunciation table'));
    mcp.body = { ...BODY };
    let x = await mget('/agents/bank/voice');
    check('GET voice on an agent without one → says Off, and what customers get', x.status === 200 && /Off — no microphone/.test(x.text) && /not published yet/.test(x.text), x.text);
    check('GET voice on an unknown agent → 404', (await mget('/agents/nope/voice')).status === 404);
    x = await mpost('/agents/bank/voice', { enabled: true, voiceId: 'bad id' });
    check('POST a bad voice id → 400, nothing saved', x.status === 400 && mcp.saved.length === 0);
    x = await mpost('/agents/bank/voice', { enabled: true, loud: true });
    check('POST an unknown key → 400', x.status === 400 && mcp.saved.length === 0);
    x = await mpost('/agents/bank/voice', { enabled: true, record: false, say: { 'עידו': 'אידו', Lybi: 'ליבי' } });
    let sv = mcp.saved[mcp.saved.length - 1];
    check('POST → a new active version with the tidy setting (defaults left out)', x.status === 200 && sv
      && JSON.stringify(sv.body.voice) === JSON.stringify({ enabled: true, record: false, say: { 'עידו': 'אידו', Lybi: 'ליבי' } }) && mcp.activated.includes(sv.versionId), x.text);
    check('the answer says what is on, and that customers get it once published', /microphone off, Listen on/.test(x.text) && /once it is published/.test(x.text), x.text);
    x = await mpost('/agents/bank/voice', { say: { Lybi: null }, readAloud: false });
    sv = mcp.saved[mcp.saved.length - 1];
    check('POST merges: only what is sent changes; null removes a word', sv.body.voice.enabled === true && sv.body.voice.record === false
      && sv.body.voice.readAloud === false && sv.body.voice.say['עידו'] === 'אידו' && !('Lybi' in sv.body.voice.say));
    const n = mcp.saved.length;
    x = await mpost('/agents/bank/voice', { readAloud: false });
    check('the same again → Nothing to change, no version', /Nothing to change/.test(x.text) && mcp.saved.length === n);
    x = await mget('/agents/bank/voice');
    check('GET shows the parts and the table', /Microphone \(record a message\): off/.test(x.text) && /Listen \(read an answer aloud\): off/.test(x.text) && x.text.includes('עידו → אידו'), x.text);
    // whole-body save keep-rule
    const keepBody = clone(mcp.body); delete keepBody.voice; keepBody.spec = 'changed';
    x = await mpost('/agents/bank', { body: keepBody, description: 'spec only' });
    sv = mcp.saved[mcp.saved.length - 1];
    check('a body save without `voice` KEEPS it', x.status === 200 && sv.body.voice && sv.body.voice.enabled === true && sv.body.spec === 'changed', x.text.slice(0, 200));
    x = await mpost('/agents/bank', { body: { ...keepBody, voice: { enabled: true, language: 'fr' } } });
    check('a body save with a broken `voice` → 400, nothing saved', x.status === 400 && /voice has problems/.test(x.text));
    x = await mpost('/agents/bank', { body: { ...keepBody, voice: { enabled: true, voiceId: m.DEFAULT_VOICE_ID, record: true } } });
    sv = mcp.saved[mcp.saved.length - 1];
    check('a body save stores the tidy form', JSON.stringify(sv.body.voice) === '{"enabled":true}', JSON.stringify(sv.body.voice));
    x = await mpost('/agents/bank', { body: { ...keepBody, voice: null } });
    sv = mcp.saved[mcp.saved.length - 1];
    check('a body save with voice: null removes it', !('voice' in sv.body));
    mcp.body = { ...BODY, voice: { enabled: true } };
    x = await mpost('/agents/bank/voice', { clear: true });
    sv = mcp.saved[mcp.saved.length - 1];
    check('clear → the key is gone', x.status === 200 && !('voice' in sv.body));
  } finally { ms.server.close(); }

  // ── G: chat info ─────────────────────────────────────────────────────
  console.log('\nG  what a customer page reads');
  const capp = express();
  capp.use('/api/agents', require(path.join(SERVER, 'builder/routes/chatInfoRoute.js')));
  const cs = await listen(capp);
  try {
    db.rows.chat = { id: 'a1', active_version_id: 'v1', name: 'Bank', default_crew_id: null, protection: null, published_default_crew_id: null, voice: { enabled: true, record: false, voiceId: 'Secret0Voice01' } };
    const info = await (await fetch(`${cs.base}/api/agents/bank/chat`)).json();
    check('voice: which buttons to show, from the published body', JSON.stringify(info.voice) === '{"record":false,"readAloud":true}', JSON.stringify(info.voice));
    check('the voice id / table are not handed out', !JSON.stringify(info).includes('Secret0Voice01'));
    db.rows.chat = { ...db.rows.chat, voice: null };
    const info2 = await (await fetch(`${cs.base}/api/agents/bank/chat`)).json();
    check('no voice setting → both off', info2.voice.record === false && info2.voice.readAloud === false);
  } finally { cs.server.close(); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error('CRASH', err); process.exit(2); });
