#!/usr/bin/env node
/**
 * WhatsApp numbers ↔ agents + the default reply (#1037) — offline battery.
 * No database, no Meta, no env file.
 *
 *   node scripts/test-whatsapp-numbers.js
 *
 *   A. numbers.js — the list (Meta's numbers + who answers), connect, switch
 *      (409 confirm_needed + the same warning in Hebrew and English),
 *      disconnect, the history rows, the refusals.
 *   B. replier.js — what is answered (every customer message type, never
 *      reactions / system / statuses / old ones), the default reply through
 *      Meta, the 'sent' row linked to the message, a connected number, a
 *      failure.
 *   C. manageRoute.js's WhatsApp doors — mounted alone over the same stand-ins.
 *   E. a customer's phone matched to an agent on a number (#1092): phones.js,
 *      numbers.agentFor(number, phone), the replier answering by phone, and
 *      each sent part linked to its conversation message (#1100).
 */
const path = require('path');
const http = require('http');
const express = require('express');

const ROOT = path.join(__dirname, '..');
let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra ? ` — ${extra}` : ''}`);
}
function stub(rel, exports) {
  const p = require.resolve(path.join(ROOT, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

// ── In-memory tables ─────────────────────────────────────────────────
const agents = [
  { id: 'ag1', slug: 'advisor', name: 'סוכן ייעוץ', archived_at: null },
  { id: 'ag2', slug: 'onboarding', name: 'סוכן הצטרפות', archived_at: null },
  { id: 'ag3', slug: 'old', name: 'Old agent', archived_at: new Date() },
  { id: 'ag4', slug: 'twin', name: 'Twin A', archived_at: null },
  { id: 'ag5', slug: 'twin', name: 'Twin B', archived_at: null },
];
let numbersTable = [];
let changes = [];
let events = [];
let phonesTable = [];      // whatsapp_phone_agents (#1092)
let phonesMissing = false;
let tablesMissing = false;
const config = new Map();   // provider_config (team phones, #1077)

function query(sql, params = []) {
  if (tablesMissing && /whatsapp_numbers|whatsapp_number_changes/.test(sql)) {
    const e = new Error('relation does not exist'); e.code = '42P01'; throw e;
  }
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
  if (/whatsapp_phone_agents/.test(s)) {
    if (phonesMissing) { const e = new Error('relation "whatsapp_phone_agents" does not exist'); e.code = '42P01'; throw e; }
    const agentOf = id => agents.find(a => a.id === id);
    if (s.startsWith('SELECT p.agent_id FROM whatsapp_phone_agents p JOIN builder_agents a')) {
      const p = phonesTable.find(x => x.phone_number_id === params[0] && x.phone === params[1]);
      return { rows: p && !agentOf(p.agent_id).archived_at ? [{ agent_id: p.agent_id }] : [] };
    }
    if (s.startsWith('SELECT p.phone_number_id, p.phone, p.updated_by')) {
      return { rows: [...phonesTable].reverse().map(p => ({ ...p, ...agentOf(p.agent_id), contact_name: p.phone === '972541112222' ? 'Dana' : null })) };
    }
    if (s.startsWith('SELECT p.agent_id, a.slug, a.archived_at')) {
      const p = phonesTable.find(x => x.phone_number_id === params[0] && x.phone === params[1]);
      return { rows: p ? [{ agent_id: p.agent_id, ...agentOf(p.agent_id) }] : [] };
    }
    if (s.startsWith('SELECT count(*)::int AS n FROM whatsapp_phone_agents')) return { rows: [{ n: phonesTable.filter(p => p.phone_number_id === params[0]).length }] };
    if (s.startsWith('INSERT INTO whatsapp_phone_agents')) {
      const [pnid, phone, agentId, by] = params;
      const cur = phonesTable.find(x => x.phone_number_id === pnid && x.phone === phone);
      if (cur) Object.assign(cur, { agent_id: agentId, updated_by: by, updated_at: new Date() });
      else phonesTable.push({ phone_number_id: pnid, phone, agent_id: agentId, created_by: by, updated_by: by, updated_at: new Date() });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('DELETE FROM whatsapp_phone_agents')) {
      const hit = phonesTable.find(x => x.phone_number_id === params[0] && x.phone === params[1]);
      phonesTable = phonesTable.filter(x => x !== hit);
      return { rows: hit ? [{ ...agentOf(hit.agent_id) }] : [], rowCount: hit ? 1 : 0 };
    }
  }
  if (s.startsWith('SELECT a.id, a.slug, a.archived_at')) {
    let rows = agents;
    if (/WHERE a\.id = \$1/.test(s)) rows = agents.filter(a => a.id === params[0]);
    else if (/WHERE a\.slug = \$1/.test(s)) rows = agents.filter(a => a.slug === params[0]);
    else if (/WHERE a\.id = ANY/.test(s)) rows = agents.filter(a => params[0].includes(a.id));
    return { rows: rows.map(a => ({ ...a })) };
  }
  if (s.startsWith('SELECT n.agent_id FROM whatsapp_numbers n JOIN builder_agents')) {
    const n = numbersTable.find(x => x.phone_number_id === params[0]);
    const a = n && agents.find(x => x.id === n.agent_id);
    return { rows: a && !a.archived_at ? [{ agent_id: a.id }] : [] };
  }
  if (s === 'SELECT * FROM whatsapp_numbers') return { rows: numbersTable.map(n => ({ ...n })) };
  if (s.startsWith('SELECT * FROM whatsapp_numbers WHERE phone_number_id = $1 FOR UPDATE')) {
    return { rows: numbersTable.filter(n => n.phone_number_id === params[0]).map(n => ({ ...n })) };
  }
  if (s.startsWith('SELECT * FROM whatsapp_number_changes')) {
    return { rows: [...changes].reverse().slice(0, params[0]) };
  }
  if (s.startsWith('INSERT INTO whatsapp_numbers')) {
    const [id, agentId, display, by] = params;
    const row = { phone_number_id: id, agent_id: agentId, display_phone: display, connected_by: by, connected_at: agentId ? new Date() : null, updated_at: new Date() };
    numbersTable = numbersTable.filter(n => n.phone_number_id !== id).concat(row);
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('INSERT INTO whatsapp_number_changes')) {
    const [id, pnid, display, from, to, by, via] = params;
    changes.push({ id, phone_number_id: pnid, display_phone: display, from_agent_id: from, to_agent_id: to, changed_by: by, via, changed_at: new Date(Date.now() + changes.length) });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("INSERT INTO whatsapp_events (id, kind, wamid, phone_number_id, display_phone, to_phone, msg_type, text, occurred_at, payload, reply_to")) {
    const [id, wamid, pnid, display, to, msgType, text, payload, replyTo, handledBy, agentId, convId, messageId] = params;
    events.push({ id, kind: 'sent', wamid, phone_number_id: pnid, display_phone: display, to_phone: to, msg_type: msgType, text, payload: JSON.parse(payload), reply_to: replyTo, handled_by: handledBy, agent_id: agentId, conversation_id: convId, message_id: messageId });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE whatsapp_events SET handled_at = now()')) {
    const [id, by, agentId, convId, error, messageId] = params;
    const e = events.find(x => x.id === id);
    if (e) Object.assign(e, { handled_at: new Date(), handled_by: by, agent_id: agentId, conversation_id: convId, handle_error: error, message_id: messageId });
    return { rows: [], rowCount: e ? 1 : 0 };
  }
  if (s.startsWith("UPDATE whatsapp_events SET text = $2, payload = payload || jsonb_build_object('_voice'")) {
    const [id, text, voiceJson] = params;
    const e = events.find(x => x.id === id);
    if (e) Object.assign(e, { text, payload: { ...(e.payload || {}), _voice: JSON.parse(voiceJson) } });
    return { rows: [], rowCount: e ? 1 : 0 };
  }
  if (s.startsWith("SELECT text FROM whatsapp_events WHERE kind = 'message' AND from_phone = $1")) {
    const hit = [...events].reverse().find(x => x.kind === 'message' && x.from_phone === params[0] && x.phone_number_id === params[1] && x.text);
    return { rows: hit ? [{ text: hit.text }] : [] };
  }
  if (s.startsWith('SELECT value FROM provider_config WHERE key = $1')) return { rows: config.has(params[0]) ? [{ value: config.get(params[0]) }] : [] };
  if (s.startsWith('INSERT INTO provider_config')) { config.set(params[0], params[1]); return { rows: [], rowCount: 1 }; }
  throw new Error(`unexpected query: ${s.slice(0, 90)}`);
}
const fakeDb = {
  query: async (sql, params) => query(sql, params),
  getClient: async () => ({ query: async (sql, params) => query(sql, params), release() {} }),
};
stub('services/db.pg.js', fakeDb);
const recorded = [];
stub('builder/services/errorCenter.js', { record: (err, ctx) => recorded.push({ err, ctx }) });

// ── Meta, through a fake fetch ───────────────────────────────────────
const sentToMeta = [];
let metaDown = false;
let sendFails = false;
// Mark-read / "typing…" calls (#1037): kept apart from the sent texts.
const readByMeta = [];
const sentSeq = [];
let metaSeq = 0;
let readFails = false;
const readsOf = id => readByMeta.filter(r => r.body.message_id === `wamid.${id}`);
// A minimal Ogg/Opus file of a given length (OpusHead pre-skip 312, last page's granule = the end).
function makeOgg(seconds, pad = 4000) {
  const first = Buffer.alloc(27 + 19);
  first.write('OggS', 0, 'latin1');
  first.write('OpusHead', 27, 'latin1');
  first.writeUInt8(1, 35); first.writeUInt8(1, 36); first.writeUInt16LE(312, 37);
  const last = Buffer.alloc(27);
  last.write('OggS', 0, 'latin1');
  last.writeBigInt64LE(BigInt(Math.round(seconds * 48000) + 312), 6);
  return Buffer.concat([first, Buffer.alloc(pad, 7), last]);
}
const mediaLog = [];
const media = { mime: 'audio/ogg; codecs=opus', bytes: makeOgg(12), size: null, infoFails: false, downloadFails: false };
const META_NUMBERS = [
  { id: '1439147602626178', display_phone_number: '+972 55-988-0607', verified_name: 'Lybi', quality_rating: 'GREEN', messaging_limit_tier: 'TIER_250', status: 'CONNECTED' },
  { id: '2000', display_phone_number: '+972 55-401-7623', verified_name: 'Lybi Service', quality_rating: 'UNKNOWN', status: 'CONNECTED' },
];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (/^http:\/\/127\.0\.0\.1:/.test(String(url))) return realFetch(url, init); // our own server (D)
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  if (metaDown) throw new TypeError('fetch failed');
  if (/\/phone_numbers\?/.test(url)) return json(200, { data: META_NUMBERS });
  // Media (voice notes): GET /{media-id} → the address, then the file itself.
  const mediaHit = String(url).match(/\/v22\.0\/(media-[\w-]+)$/);
  if (mediaHit && (init.method || 'GET') === 'GET') {
    metaSeq++;
    mediaLog.push({ step: 'info', id: mediaHit[1], seq: metaSeq });
    if (media.infoFails) return json(404, { error: { message: 'Media not found', code: 100 } });
    return json(200, { url: `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${mediaHit[1]}`, mime_type: media.mime, file_size: media.size || media.bytes.length, id: mediaHit[1] });
  }
  if (/^https:\/\/lookaside\.fbsbx\.com\//.test(String(url))) {
    metaSeq++;
    mediaLog.push({ step: 'download', auth: init.headers && init.headers.Authorization, seq: metaSeq });
    if (media.downloadFails) return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, arrayBuffer: async () => media.bytes.buffer.slice(media.bytes.byteOffset, media.bytes.byteOffset + media.bytes.length) };
  }
  if (/\/messages$/.test(url) && init.method === 'POST' && JSON.parse(init.body).status === 'read') {
    metaSeq++;
    if (readFails) return json(400, { error: { message: 'Invalid parameter', code: 100 } });
    readByMeta.push({ url, body: JSON.parse(init.body), seq: metaSeq, at: Date.now() });
    return json(200, { success: true });
  }
  if (/\/messages$/.test(url) && init.method === 'POST') {
    metaSeq++;
    if (sendFails) return json(400, { error: { message: 'Recipient not in allowed list', code: 131030 } });
    const body = JSON.parse(init.body);
    sentSeq.push({ to: body.to, text: body.text && body.text.body, seq: metaSeq, at: Date.now() });
    sentToMeta.push({ url, body, auth: init.headers.Authorization });
    return json(200, { messages: [{ id: `wamid.OUT${sentToMeta.length}` }] });
  }
  return json(404, { error: { message: 'unknown' } });
};
process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
process.env.WHATSAPP_WABA_ID = '1177688877535155';

const numbers = require(path.join(ROOT, 'whatsappWebhook/numbers.js'));
// The agent's turn: stubbed for B (what the replier does with it); the real
// agentTurn.js is tested in D over a fake runtime endpoint.
const replying = (...texts) => async a => { for (const [i, t] of texts.entries()) await a.onReply(t, 77, 501 + i); return { conversationId: 77, replies: texts, blocked: false, created: true }; };
let agentAnswer = replying('שלום! איך אפשר לעזור?');
const agentCalls = [];
// Like the real answer(): a words-producer (a voice note) runs first; null → no turn.
stub('whatsappWebhook/agentTurn.js', { answer: async a => {
  if (typeof a.text === 'function') {
    const words = await a.text();
    if (words == null) return { skipped: true, conversationId: null, replies: [], blocked: false };
    a = { ...a, text: words };
  }
  agentCalls.push(a);
  return agentAnswer(a);
} });
// Speech-to-text: a fake behind the real voice.js.
let sttCalls = [];
let sttAnswer = async () => 'מה שעות הפתיחה מחר?';
stub('services/transcription.service.js', { transcribeWithOpenAI: async (buf, name, mime) => { sttCalls.push({ size: buf.length, name, mime }); return sttAnswer(); } });
const replier = require(path.join(ROOT, 'whatsappWebhook/replier.js'));
const LYBI = '1439147602626178';

async function expectError(fn, code) {
  try { await fn(); return { ok: false, got: 'no error' }; } catch (err) { return { ok: err.code === code, err, got: err.code }; }
}

(async () => {
  // ── A. numbers.js ─────────────────────────────────────────────────
  let view = await numbers.listNumbers();
  check('list: Meta\'s 2 numbers, both on the default reply', view.numbers.length === 2 && view.numbers.every(n => n.answeredBy === 'default-reply' && n.agent === null));
  check('list: number fields from Meta (name, phone, quality, limit, status)', view.numbers[0].name === 'Lybi' && view.numbers[0].displayPhone === '+972 55-988-0607'
    && view.numbers[0].quality === 'GREEN' && view.numbers[0].limit === 'TIER_250' && view.numbers[0].status === 'CONNECTED');

  let r = await numbers.connect(LYBI, { agentSlug: 'advisor' }, { actor: 'noa@lybi.ai', via: 'manage' });
  check('connect a free number: no confirm needed, changed', r.changed && r.to.slug === 'advisor' && r.from === null);
  check('connect: a history row (default reply → advisor, by, via)', changes.length === 1 && changes[0].from_agent_id === null && changes[0].to_agent_id === 'ag1' && changes[0].changed_by === 'noa@lybi.ai' && changes[0].via === 'manage');
  check('agentFor: the number now answers through the agent', await numbers.agentFor(LYBI) === 'ag1');

  r = await numbers.connect(LYBI, { agentId: 'ag1' }, { actor: 'x', via: 'manage' });
  check('connect to the same agent again: no change, no history row', !r.changed && changes.length === 1);

  let e = await expectError(() => numbers.connect(LYBI, { agentSlug: 'onboarding' }, { actor: 'hila@lybi.ai', via: 'mcp' }), 'confirm_needed');
  check('switch without confirm → 409 confirm_needed', e.ok && e.err.status === 409, e.got);
  check('switch warning (he) names the number and both agents', e.ok && e.err.warning.he.includes('\u2066+972 55-988-0607\u2069') && e.err.warning.he.includes('סוכן ייעוץ') && e.err.warning.he.includes('סוכן הצטרפות') && e.err.warning.he.includes('יפסיק לענות בוואטסאפ'));
  check('switch warning (en) says the same', e.ok && /moves every new message/.test(e.err.warning.en) && /stops answering on WhatsApp/.test(e.err.warning.en));
  check('switch without confirm changes nothing', numbersTable.find(n => n.phone_number_id === LYBI).agent_id === 'ag1' && changes.length === 1);

  r = await numbers.connect(LYBI, { agentSlug: 'onboarding' }, { actor: 'hila@lybi.ai', via: 'mcp', confirm: true });
  check('switch with confirm → changed, from advisor to onboarding', r.changed && r.from.id === 'ag1' && r.to.id === 'ag2');
  check('switch: history row advisor → onboarding via mcp', changes.length === 2 && changes[1].from_agent_id === 'ag1' && changes[1].to_agent_id === 'ag2' && changes[1].via === 'mcp');

  e = await expectError(() => numbers.disconnect(LYBI, { actor: 'noa@lybi.ai', via: 'manage' }), 'confirm_needed');
  check('disconnect without confirm → 409 with the disconnect warning', e.ok && e.err.warning.he.includes('התשובה האוטומטית'), e.got);
  r = await numbers.disconnect(LYBI, { actor: 'noa@lybi.ai', via: 'manage', confirm: true });
  check('disconnect with confirm → back to the default reply, history row', r.changed && r.to === null && changes.length === 3 && changes[2].to_agent_id === null);
  check('agentFor: none after disconnect', await numbers.agentFor(LYBI) === null);

  e = await expectError(() => numbers.connect('999', { agentSlug: 'advisor' }, { via: 'manage' }), 'number_not_found');
  check('a number that is not in the Meta account → 404 listing the real ones', e.ok && /\+972 55-988-0607/.test(e.err.message), e.got);
  e = await expectError(() => numbers.connect(LYBI, { agentSlug: 'nobody' }, { via: 'manage' }), 'agent_not_found');
  check('an unknown agent → agent_not_found', e.ok, e.got);
  e = await expectError(() => numbers.connect(LYBI, { agentSlug: 'twin' }, { via: 'mcp' }), 'agent_ambiguous');
  check('a slug that names two agents → agent_ambiguous (pass agentId)', e.ok, e.got);
  e = await expectError(() => numbers.connect(LYBI, { agentSlug: 'old' }, { via: 'manage' }), 'agent_archived');
  check('an archived agent → refused', e.ok, e.got);

  view = await numbers.listNumbers();
  check('list: the history, newest first, with agent names', view.changes.length === 3 && view.changes[0].to === null && view.changes[0].from.name === 'סוכן הצטרפות');

  metaDown = true;
  numbers._resetCache();
  view = await numbers.listNumbers();
  check('Meta unreachable: the list still shows the numbers we know (from our table), with metaError + its code', !!view.metaError && view.metaErrorCode === 'meta_failed' && view.numbers.length === 1 && view.numbers[0].phoneNumberId === LYBI && view.numbers[0].displayPhone === '+972 55-988-0607');
  e = await expectError(() => numbers.connect(LYBI, { agentSlug: 'advisor' }, { via: 'manage' }), 'meta_unreachable');
  check('Meta unreachable: connecting is refused (the number can\'t be checked)', e.ok, e.got);
  metaDown = false;

  tablesMissing = true;
  e = await expectError(() => numbers.listNumbers(), 'whatsapp_numbers_missing');
  check('before migration 083 → 503 whatsapp_numbers_missing', e.ok && e.err.status === 503, e.got);
  check('before migration 083 → agentFor says nobody (default reply)', await numbers.agentFor(LYBI) === null);
  tablesMissing = false;

  // ── B. replier.js ─────────────────────────────────────────────────
  const now = Math.floor(Date.now() / 1000);
  const msg = (id, type, extra = {}) => ({ id, kind: 'message', wamid: `wamid.${id}`, msg_type: type, from_phone: '972541112222', phone_number_id: LYBI, display_phone: '+972 55-988-0607', occurred: now, ...extra });
  for (const t of ['text', 'image', 'audio', 'document', 'video', 'location', 'button', 'interactive', 'sticker', 'contacts']) {
    check(`answers a ${t} message`, replier.skipReason(msg('x', t)) === null);
  }
  for (const t of ['reaction', 'system', 'unsupported']) {
    check(`never answers a ${t}`, replier.skipReason(msg('x', t)) !== null);
  }
  check('never answers a status', replier.skipReason({ ...msg('x', null), kind: 'status' }) !== null);
  check('never answers a message older than 24 hours', replier.skipReason(msg('x', 'text', { occurred: now - 25 * 3600 })) !== null);
  check('never answers our own number', replier.skipReason(msg('x', 'text', { from_phone: '972559880607' })) !== null);

  events = [msg('in1', 'audio'), msg('in2', 'reaction'), { id: 'st1', kind: 'status', wamid: 'wamid.OUT0', status: 'read' }];
  let res = await replier.handleNew(events.slice());
  check('a voice note gets the default reply; the reaction and the status get nothing', res.length === 1 && sentToMeta.length === 1);
  check('sent through Meta: from our number, to the sender, the exact text, with the token',
    sentToMeta[0].url.endsWith(`/v22.0/${LYBI}/messages`) && sentToMeta[0].body.to === '972541112222'
    && sentToMeta[0].body.text.body === 'Hi, this is Lybi 👋 We got your message and will get back to you soon.' && sentToMeta[0].auth === 'Bearer test-token');
  const sent = events.find(x => x.kind === 'sent');
  check('the reply is recorded: kind sent, its wamid, reply_to the message, default-reply', sent && sent.wamid === 'wamid.OUT1' && sent.reply_to === 'in1' && sent.handled_by === 'default-reply' && sent.to_phone === '972541112222');
  const in1 = events.find(x => x.id === 'in1');
  check('the message is marked handled by the default reply', in1.handled_at && in1.handled_by === 'default-reply' && !in1.handle_error);
  check('default reply: the message is marked read (no "typing…"); the reaction is not', readsOf('in1').length === 1 && !readsOf('in1')[0].body.typing_indicator && readsOf('in2').length === 0);

  // ── B2. a connected agent answers ─────────────────────────────────
  await numbers.connect(LYBI, { agentSlug: 'advisor' }, { via: 'manage' });
  events.push(msg('in3', 'text', { text: 'מה שעות הפתיחה?', contact_name: 'Dana' }));
  res = await replier.handleNew([events[events.length - 1]]);
  check('agent: the turn gets the agent, the phone, our number, the name and the words',
    agentCalls.length === 1 && agentCalls[0].agentId === 'ag1' && agentCalls[0].phone === '972541112222' && agentCalls[0].phoneNumberId === LYBI
    && agentCalls[0].contactName === 'Dana' && agentCalls[0].text === 'מה שעות הפתיחה?');
  check('agent: its reply goes back through Meta (no default reply)', sentToMeta.length === 2 && sentToMeta[1].body.text.body === '\u200Fשלום! איך אפשר לעזור?');
  const agentSent = events.filter(x => x.kind === 'sent' && x.reply_to === 'in3');
  check('agent: the reply is recorded as sent by the agent, in its conversation', agentSent.length === 1 && agentSent[0].handled_by === 'agent' && agentSent[0].agent_id === 'ag1' && agentSent[0].conversation_id === 77);
  check('agent: the sent row carries the conversation message it is (#1100)', agentSent[0].message_id === 501);
  const in3 = events.find(x => x.id === 'in3');
  check('agent: the message is handled by the agent, with the conversation', in3.handled_by === 'agent' && in3.agent_id === 'ag1' && in3.conversation_id === 77 && !in3.handle_error);

  const long = Array.from({ length: 60 }, (_, i) => `פסקה ${i + 1}: ${'מילה '.repeat(30)}`).join('\n\n');
  agentAnswer = replying(long);
  events.push(msg('in5', 'text', { text: 'ספר לי הכל' }));
  res = await replier.handleNew([events[events.length - 1]]);
  const longParts = events.filter(x => x.kind === 'sent' && x.reply_to === 'in5');
  check('agent: every part of a split reply carries the same conversation message (#1100)', longParts.length >= 2 && longParts.every(x => x.message_id === 501));
  check('agent: a reply longer than WhatsApp allows is split, each part ≤ 4000 and sent in order',
    longParts.length >= 2 && longParts.every(x => x.text.length <= 4000) && longParts.map(x => x.text).join(' ').replace(/\s+/g, ' ').trim() === long.replace(/\s+/g, ' ').trim(), `${longParts.length} parts, sizes ${longParts.map(x => x.text.length)}`);

  const callsBefore = agentCalls.length;
  events.push(msg('in6', 'sticker', { text: null }));
  res = await replier.handleNew([events[events.length - 1]]);
  check('agent: a sticker (no words) → no turn, the default reply, the error says why',
    agentCalls.length === callsBefore && sentToMeta[sentToMeta.length - 1].body.text.body === replier.DEFAULT_REPLY && /No words/.test(events.find(x => x.id === 'in6').handle_error));

  agentAnswer = async () => { throw new Error('the agent\'s turn failed: model down'); };
  const rec0 = recorded.length;
  events.push(msg('in7', 'text', { text: 'היי' }));
  res = await replier.handleNew([events[events.length - 1]]);
  check('agent: a failed turn → the default reply goes out, the message says why', sentToMeta[sentToMeta.length - 1].body.text.body === replier.DEFAULT_REPLY && /model down/.test(events.find(x => x.id === 'in7').handle_error));
  check('agent: a failed turn → whatsapp_agent_failed in the error center', recorded.length === rec0 + 1 && recorded[recorded.length - 1].ctx.code === 'whatsapp_agent_failed');

  agentAnswer = async () => { throw Object.assign(new Error('the agent\'s turn failed: after the words were saved'), { conversationId: 77, userMessageId: 400 }); };
  events.push(msg('in7b', 'text', { text: 'היי' }));
  await replier.handleNew([events[events.length - 1]]);
  const in7b = events.find(x => x.id === 'in7b');
  check('agent: a failed turn whose words were already saved → the message is linked to its conversation and message, the default reply to the conversation (#1118)',
    in7b.handled_by === 'default-reply' && in7b.conversation_id === 77 && in7b.message_id === 400 && events.some(x => x.kind === 'sent' && x.reply_to === 'in7b' && x.conversation_id === 77 && x.message_id === null));

  agentAnswer = async a => { await a.onReply('כן', 77, 501); return { conversationId: 77, userMessageId: 401, replies: ['כן'], blocked: false }; };
  events.push(msg('in7c', 'text', { text: 'רגיל' }));
  await replier.handleNew([events[events.length - 1]]);
  check('agent: the message is linked to its message in the conversation (#1118)', events.find(x => x.id === 'in7c').message_id === 401);

  agentAnswer = replying();
  const sent0 = sentToMeta.length;
  events.push(msg('in8', 'text', { text: 'שקט' }));
  res = await replier.handleNew([events[events.length - 1]]);
  check('agent: an empty reply → nothing sent, the message says so', sentToMeta.length === sent0 && /wrote nothing/.test(events.find(x => x.id === 'in8').handle_error));

  agentAnswer = replying('תשובה ראשונה', 'תשובה שנייה');
  events.push(msg('in9', 'text', { text: 'שתיים' }));
  res = await replier.handleNew([events[events.length - 1]]);
  check('agent: two replies in one turn go out as two WhatsApp messages, in order', events.filter(x => x.kind === 'sent' && x.reply_to === 'in9').map(x => x.text).join('|') === 'תשובה ראשונה|תשובה שנייה');

  agentAnswer = async a => { await a.onReply('חצי תשובה', 77); throw Object.assign(new Error('the agent\'s turn failed: late'), { conversationId: 77 }); };
  const sentHalf = sentToMeta.length;
  events.push(msg('in10', 'text', { text: 'חצי' }));
  res = await replier.handleNew([events[events.length - 1]]);
  check('agent: a turn that fails after replying → no default reply on top, error on the message', sentToMeta.length === sentHalf + 1 && sentToMeta[sentToMeta.length - 1].body.text.body === '\u200Fחצי תשובה' && /late/.test(events.find(x => x.id === 'in10').handle_error));

  // ── B3. blue ticks + "typing…" ────────────────────────────────────
  const t3 = readsOf('in3');
  check('typing: an agent message is marked read with "typing…" BEFORE the turn, then the reply',
    t3.length === 1 && t3[0].url.endsWith(`/v22.0/${LYBI}/messages`) && t3[0].body.messaging_product === 'whatsapp'
    && t3[0].body.typing_indicator && t3[0].body.typing_indicator.type === 'text'
    && t3[0].seq < sentSeq.find(s => s.text && s.text.includes('איך אפשר לעזור')).seq);
  check('typing: a no-words message on an agent number → marked read, no "typing…"', readsOf('in6').length === 1 && !readsOf('in6')[0].body.typing_indicator);

  replier._typing.refreshMs = 30;
  agentAnswer = async a => {
    await new Promise(r => setTimeout(r, 110));
    await a.onReply('סוף סוף', 77);
    await new Promise(r => setTimeout(r, 110));   // the stream's tail
    return { conversationId: 77, replies: ['סוף סוף'], blocked: false, created: false };
  };
  events.push(msg('in11', 'text', { text: 'ארוך' }));
  await replier.handleNew([events[events.length - 1]]);
  const replyAt = sentSeq[sentSeq.length - 1].seq;
  check('typing: a long turn refreshes "typing…" until the reply, never after it (tail)',
    readsOf('in11').length >= 3 && readsOf('in11').every(r => r.seq < replyAt && r.body.typing_indicator), `${readsOf('in11').length} typing calls`);
  const afterTurn = readsOf('in11').length;
  await new Promise(r => setTimeout(r, 100));
  check('typing: the refresh stops when the turn ends', readsOf('in11').length === afterTurn);
  replier._typing.refreshMs = 20000;

  readFails = true;
  agentAnswer = replying('עדיין עונה');
  const recRead = recorded.length;
  events.push(msg('in12', 'text', { text: 'שוב' }));
  await replier.handleNew([events[events.length - 1]]);
  await new Promise(r => setImmediate(r));
  check('typing: Meta refusing the read/typing call never blocks the reply or records an error',
    sentToMeta[sentToMeta.length - 1].body.text.body.includes('עדיין עונה') && recorded.length === recRead && !events.find(x => x.id === 'in12').handle_error);
  readFails = false;

  // ── B4. Hebrew lines go out right-to-left ─────────────────────────
  const { rtl } = require(path.join(ROOT, 'whatsappWebhook/meta.js'));
  const RLM = '‏';
  check('rtl: Hebrew that starts with a Latin word gets the RLM', rtl('Lybi היא פלטפורמה') === `${RLM}Lybi היא פלטפורמה`);
  check('rtl: mixed paragraphs — only the lines with Hebrew get it, blank lines untouched',
    rtl('Hello there\n\nכאן Lybi 👋\nאנחנו כאן\n\nEnglish only') === `Hello there\n\n${RLM}כאן Lybi 👋\n${RLM}אנחנו כאן\n\nEnglish only`);
  check('rtl: English only stays exactly as it is', rtl(replier.DEFAULT_REPLY) === replier.DEFAULT_REPLY && sentToMeta[0].body.text.body === replier.DEFAULT_REPLY);
  check('rtl: a line already marked is not marked twice', rtl(`${RLM}שלום`) === `${RLM}שלום`);

  agentAnswer = replying('Lybi עונה כאן\n\nAnd a line in English');
  events.push(msg('in13', 'text', { text: 'בדיקה' }));
  await replier.handleNew([events[events.length - 1]]);
  const in13 = events.filter(x => x.kind === 'sent' && x.reply_to === 'in13');
  check('rtl: an agent reply goes to Meta with the RLM on its Hebrew line only',
    sentToMeta[sentToMeta.length - 1].body.text.body === `${RLM}Lybi עונה כאן\n\nAnd a line in English`);
  check('rtl: the stored text is the agent\'s words without the mark; the payload keeps what Meta got',
    in13.length === 1 && in13[0].text === 'Lybi עונה כאן\n\nAnd a line in English' && in13[0].payload.request.text.body.startsWith(RLM));
  check('rtl: every part of a split reply gets it (marked after splitting)',
    longParts.length >= 2 && longParts.every(x => x.payload.request.text.body.startsWith(RLM)));

  // ── B5. Markdown → WhatsApp formatting ────────────────────────────
  const { toWhatsApp } = require(path.join(ROOT, 'whatsappWebhook/format.js'));
  const fmt = (label, input, want) => { const got = toWhatsApp(input); check(`format: ${label}`, got === want, JSON.stringify(got)); };
  fmt('**bold** → *bold*, *italic* → _italic_ (no clash)', '**Lybi** is *great*', '*Lybi* is _great_');
  fmt('__bold__ → *bold*, _italic_ stays', '__bold__ and _italic_', '*bold* and _italic_');
  fmt('***both*** → *_both_*', '***both***', '*_both_*');
  fmt('~~strike~~ → ~strike~', '~~old~~ price', '~old~ price');
  fmt('a lone * in arithmetic is left alone', '2 * 3 * 4 = 24', '2 * 3 * 4 = 24');
  fmt('snake_case is left alone', 'file_name_here', 'file_name_here');
  fmt('bullets - * + • → •', '- a\n* b\n+ c\n• d\n  - nested', '• a\n• b\n• c\n• d\n  • nested');
  fmt('a bullet with a bold name', '- **Hila Carmel** – co-founder', '• *Hila Carmel* – co-founder');
  fmt('numbered lists stay', '1. one\n2. two', '1. one\n2. two');
  fmt('[text](url) → text: url', 'See [our site](https://lybi.ai) now', 'See our site: https://lybi.ai now');
  fmt('a link whose text is the url → just the url', '[https://lybi.ai](https://lybi.ai)', 'https://lybi.ai');
  fmt('# headings → a bold line', '## הצוות שלנו\n# **Team**', '*הצוות שלנו*\n*Team*');
  fmt('`code` and ``` blocks ``` are untouched', 'run `**x**` and\n```\n- a **b**\n```', 'run `**x**` and\n```\n- a **b**\n```');
  fmt('tables → one plain line per row', '| Name | Role |\n|---|:---:|\n| Hila | Co-founder |', 'Name · Role\nHila · Co-founder');
  fmt('--- rules dropped, <br> → a new line, <b> → bold', 'one\n---\ntwo<br>three <b>four</b>', 'one\ntwo\nthree *four*');
  fmt('> quotes stay (WhatsApp shows them)', '> quoted', '> quoted');
  fmt('Markdown\'s trailing "  " line breaks are trimmed', '- **הילה כרמל** — מייסדת  \n- **נועה אסולין** — מייסדת  ', '• *הילה כרמל* — מייסדת\n• *נועה אסולין* — מייסדת');
  fmt('plain text is unchanged', replier.DEFAULT_REPLY, replier.DEFAULT_REPLY);

  agentAnswer = replying('**הילה כרמל** - מייסדת\n- **Noa Assouline** – co-founder\n- **שלומי זווין** – CTO');
  events.push(msg('in14', 'text', { text: 'מי הצוות?' }));
  await replier.handleNew([events[events.length - 1]]);
  check('format + rtl: converted first, then the RLM at the very start of each Hebrew line (before • and *)',
    sentToMeta[sentToMeta.length - 1].body.text.body === `${RLM}*הילה כרמל* - מייסדת\n• *Noa Assouline* – co-founder\n${RLM}• *שלומי זווין* – CTO`,
    JSON.stringify(sentToMeta[sentToMeta.length - 1].body.text.body));
  check('format: the stored text keeps the agent\'s own words (Markdown); the payload has what Meta got',
    events.find(x => x.kind === 'sent' && x.reply_to === 'in14').text.startsWith('**הילה כרמל**'));

  // ── B6. voice notes go to the agent ───────────────────────────────
  const VOICE = (id, audio = {}, extra = {}) => msg(id, 'audio', { text: null, payload: { id: `wamid.${id}`, type: 'audio', audio: { id: `media-${id}`, mime_type: 'audio/ogg; codecs=opus', voice: true, ...audio } }, ...extra });
  const lastSent = () => sentToMeta[sentToMeta.length - 1].body.text.body.replace(/‏/g, '');
  const voiceText = 'מה שעות הפתיחה מחר?';
  agentAnswer = replying('פתוחים מ-9 עד 18');
  sttCalls = [];
  events.push(VOICE('in20'));
  await replier.handleNew([events[events.length - 1]]);
  const in20 = events.find(x => x.id === 'in20');
  check('voice: downloaded from Meta (media id → address → file, with the token)',
    mediaLog.slice(-2).map(m => m.step).join() === 'info,download' && mediaLog[mediaLog.length - 2].id === 'media-in20' && mediaLog[mediaLog.length - 1].auth === 'Bearer test-token');
  check('voice: transcribed by our speech-to-text as voice.ogg / audio/ogg (Opus parameters dropped)',
    sttCalls.length === 1 && sttCalls[0].name === 'voice.ogg' && sttCalls[0].mime === 'audio/ogg' && sttCalls[0].size === media.bytes.length);
  check('voice: the words go to the agent as if typed', agentCalls[agentCalls.length - 1].text === voiceText);
  check('voice: the agent\'s answer goes back as usual', lastSent() === 'פתוחים מ-9 עד 18' && in20.handled_by === 'agent' && !in20.handle_error);
  check('voice: the transcription is stored as the message text, marked as voice (length from the Ogg file)',
    in20.text === voiceText && in20.payload._voice && in20.payload._voice.transcribed === true && in20.payload._voice.seconds === 12);
  check('voice: "typing…" shows from the moment it arrives — before the download and the transcription',
    readsOf('in20').length >= 1 && readsOf('in20')[0].body.typing_indicator && readsOf('in20')[0].seq < mediaLog[mediaLog.length - 2].seq);

  // Too long: by the Ogg file's own length.
  media.bytes = makeOgg(6 * 60 + 5);
  sttCalls = [];
  const callsV = agentCalls.length;
  const recV = recorded.length;
  events.push(VOICE('in21'));
  await replier.handleNew([events[events.length - 1]]);
  const in21 = events.find(x => x.id === 'in21');
  check('voice too long (Ogg 6:05): no transcription, no turn, a short reply in Hebrew (the person\'s last words)',
    sttCalls.length === 0 && agentCalls.length === callsV && lastSent() === 'ההודעה ארוכה מדי, אפשר לשלוח קצרה יותר או לכתוב?');
  check('voice too long: handled as voice-reply, the message says why, nothing in the error center',
    in21.handled_by === 'voice-reply' && /too long \(365 s\)/.test(in21.handle_error) && recorded.length === recV);
  // Too long: Meta's duration says so — not even downloaded.
  media.bytes = makeOgg(10);
  const dl0 = mediaLog.filter(m => m.step === 'download').length;
  events.push(VOICE('in22', { duration: 400 }));
  await replier.handleNew([events[events.length - 1]]);
  check('voice too long by Meta\'s duration: not downloaded at all', mediaLog.filter(m => m.step === 'download').length === dl0 && /too long/.test(events.find(x => x.id === 'in22').handle_error));
  // Too long: no length to read (MP3) → by size.
  Object.assign(media, { mime: 'audio/mpeg', bytes: Buffer.alloc(6 * 1024 * 1024, 1) });
  events.push(VOICE('in23', { mime_type: 'audio/mpeg', voice: false }));
  await replier.handleNew([events[events.length - 1]]);
  check('voice too long by size (6 MB MP3, no length to read)', sttCalls.length === 0 && /too long \(6144 KB\)/.test(events.find(x => x.id === 'in23').handle_error));
  Object.assign(media, { mime: 'audio/ogg; codecs=opus', bytes: makeOgg(8) });

  // Download fails.
  media.downloadFails = true;
  const recD = recorded.length;
  events.push(VOICE('in24'));
  await replier.handleNew([events[events.length - 1]]);
  const in24 = events.find(x => x.id === 'in24');
  check('voice download fails: "couldn\'t hear" in Hebrew, whatsapp_voice_failed (step download), no turn',
    lastSent() === 'לא הצלחתי לשמוע את ההודעה, אפשר לכתוב?' && recorded.length === recD + 1 && recorded[recorded.length - 1].ctx.code === 'whatsapp_voice_failed'
    && recorded[recorded.length - 1].ctx.detail.step === 'download' && in24.handled_by === 'voice-reply' && /download/.test(in24.handle_error));
  media.downloadFails = false;

  // Transcription fails — and the person last wrote in English → the reply is in English.
  const EN = '972500000001';
  events.push(msg('in25', 'text', { from_phone: EN, text: 'Hello, are you open on Friday?', handled_by: 'agent' }));
  sttAnswer = async () => { throw new Error('Whisper is down'); };
  const recT = recorded.length;
  events.push(VOICE('in26', {}, { from_phone: EN }));
  await replier.handleNew([events[events.length - 1]]);
  check('voice transcription fails: "couldn\'t hear" in the person\'s language (English), whatsapp_voice_failed (step transcribe)',
    lastSent() === "I couldn't hear that voice message. Could you write it?" && recorded.length === recT + 1
    && recorded[recorded.length - 1].ctx.code === 'whatsapp_voice_failed' && recorded[recorded.length - 1].ctx.detail.step === 'transcribe'
    && /Whisper is down/.test(events.find(x => x.id === 'in26').handle_error));
  sttAnswer = async () => '   ';
  events.push(VOICE('in27'));
  await replier.handleNew([events[events.length - 1]]);
  check('voice with no words heard → "couldn\'t hear", not an empty turn', lastSent() === 'לא הצלחתי לשמוע את ההודעה, אפשר לכתוב?' && /no words/.test(events.find(x => x.id === 'in27').handle_error));
  sttAnswer = async () => voiceText;
  const { languageOf } = require(path.join(ROOT, 'whatsappWebhook/voice.js'));
  check('voice: reply language — Hebrew, English, Hebrew when unknown', languageOf('שלום') === 'he' && languageOf('hi there') === 'en' && languageOf(null) === 'he' && languageOf('👍') === 'he');

  await numbers.disconnect(LYBI, { via: 'manage', confirm: true });

  sttCalls = [];
  const dlNo = mediaLog.length;
  events.push(VOICE('in28'));
  await replier.handleNew([events[events.length - 1]]);
  check('voice on a number with no agent: the default reply, nothing downloaded or transcribed',
    sentToMeta[sentToMeta.length - 1].body.text.body === replier.DEFAULT_REPLY && mediaLog.length === dlNo && sttCalls.length === 0 && events.find(x => x.id === 'in28').handled_by === 'default-reply');

  sendFails = true;
  events.push(msg('in4', 'text'));
  const before = recorded.length;
  res = await replier.handleNew([events[events.length - 1]]);
  check('Meta refuses the reply: never throws, error on the message', res[0].failed && /Recipient not in allowed list/.test(events.find(x => x.id === 'in4').handle_error));
  check('Meta refuses the reply: recorded in the error center (whatsapp_reply_failed)', recorded.length === before + 1 && recorded[recorded.length - 1].ctx.code === 'whatsapp_reply_failed');
  sendFails = false;

  // ── E. phones matched to agents (#1092) ───────────────────────────
  await phonesSection();

  // ── D. agentTurn.js itself ────────────────────────────────────────
  await agentTurnItself();

  // ── C. the management center's doors ──────────────────────────────
  // manageRoute.js needs its session; mount only the WhatsApp handlers by
  // stubbing what it requires before the WhatsApp section.
  await manageDoors();

  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

async function agentTurnItself() {
  // The real module, over a fake drizzle and a fake runtime endpoint on PORT.
  const real = require.resolve(path.join(ROOT, 'whatsappWebhook/agentTurn.js'));
  delete require.cache[real];
  const usersRows = [];
  const convs = [];
  const turnsSeen = [];
  let inTurn = 0;
  let maxInTurn = 0;
  const chain = (table, op, payload) => {
    const st = { table, op, payload };
    const api = {
      from(t) { st.table = t; return api; }, where() { return api; }, orderBy() { return api; }, limit() { return api; },
      set(v) { st.set = v; return api; }, values(v) { st.values = v; return api; }, onConflictDoNothing() { return api; },
      returning() { return api; },
      then(ok, bad) {
        try {
          const name = st.table && st.table[Symbol.for('drizzle:Name')];
          if (st.op === 'select' && name === 'users') return Promise.resolve(usersRows.slice(-1)).then(ok, bad);
          if (st.op === 'insert' && name === 'users') {
            const u = { id: 500 + usersRows.length, ...st.values };
            usersRows.push(u);
            return Promise.resolve([u]).then(ok, bad);
          }
          if (st.op === 'select' && name === 'conversations') return Promise.resolve(convs.slice(-1).map(c => ({ id: c.id }))).then(ok, bad);
          if (st.op === 'update' && name === 'conversations') { convs[convs.length - 1].channel = st.set.channel; return Promise.resolve([]).then(ok, bad); }
          if (st.op === 'update') return Promise.resolve([]).then(ok, bad);
          return Promise.reject(new Error(`fake drizzle: ${st.op} ${name}`)).then(ok, bad);
        } catch (e) { return Promise.reject(e).then(ok, bad); }
      },
    };
    return api;
  };
  fakeDb.getDrizzle = () => ({
    select: () => chain(null, 'select'),
    insert: t => chain(t, 'insert'),
    update: t => chain(t, 'update'),
  });
  const origQuery = fakeDb.query;
  const origClient = fakeDb.getClient;
  fakeDb.query = async (q, params) => {
    if (/SELECT slug FROM builder_agents WHERE id/.test(q)) return { rows: [{ slug: agents.find(a => a.id === params[0]).slug }] };
    return origQuery(q, params);
  };
  fakeDb.getClient = async () => ({ query: async () => ({ rows: [] }), release() {} });

  const app = express();
  app.use(express.json());
  app.post('/api/agents/:slug/conversations', (req, res) => {
    const id = 900 + convs.length;
    convs.push({ id, slug: req.params.slug, owner: req.body.ownerUserId, source: req.body.source });
    res.json({ conversationId: id });
  });
  app.post('/api/agents/:slug/conversations/:id/messages', async (req, res) => {
    inTurn++; maxInTurn = Math.max(maxInTurn, inTurn);
    turnsSeen.push({ slug: req.params.slug, id: Number(req.params.id), ...req.body });
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(':ok\n\n');
    await new Promise(r2 => setTimeout(r2, 60));
    res.write(`data: ${JSON.stringify({ type: 'conversation', conversationId: Number(req.params.id), messageId: 300 + turnsSeen.length, currentCrewId: null })}\n\n`);
    if (req.body.userMessage === 'fail') {
      res.write(`data: ${JSON.stringify({ type: 'addon.error', instanceId: null, error: { code: 'x', message: 'model down' } })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'assistant.message', messageId: 1, text: `echo: ${req.body.userMessage}` })}\n\n`);
    }
    await new Promise(r2 => setTimeout(r2, 40)); // the background add-ons' tail
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    inTurn--;
    res.end();
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r2 => server.once('listening', r2));
  process.env.PORT = String(server.address().port);
  const agentTurn = require(real);
  try {
    const handed = [];
    const a = await agentTurn.answer({ agentId: 'ag2', phone: '972541112222', phoneNumberId: LYBI, contactName: 'Dana', text: 'שלום', onReply: async (t, cid, mid) => { handed.push({ t, cid, mid, inTurn }); } });
    check('turn: the reply is handed over as it arrives (the stream still open), with the conversation', handed.length === 1 && handed[0].t === 'echo: שלום' && handed[0].cid === a.conversationId && handed[0].inTurn === 1);
    check('turn: …and with its message id from the runtime\'s assistant.message (#1100)', handed[0].mid === 1);
    check('turn: …and the id of the person\'s own message (#1118)', a.userMessageId === 301, a.userMessageId);
    check('turn: the replies come back too', a.replies.join() === 'echo: שלום' && !a.blocked);
    check('turn: one end user per phone — wa_<phone>, source whatsapp, phone, name', usersRows.length === 1 && usersRows[0].externalId === 'wa_972541112222' && usersRows[0].source === 'whatsapp' && usersRows[0].phone === '972541112222' && usersRows[0].name === 'Dana');
    check('turn: a customer conversation is started (source live), marked channel whatsapp', convs.length === 1 && convs[0].source === 'live' && convs[0].owner === 'wa_972541112222' && convs[0].channel === 'whatsapp' && a.created);
    check('turn: the published version runs, in that conversation, as that person', turnsSeen[0].version === 'published' && turnsSeen[0].id === convs[0].id && turnsSeen[0].ownerUserId === 'wa_972541112222' && turnsSeen[0].slug === 'onboarding');
    const b = await agentTurn.answer({ agentId: 'ag2', phone: '972541112222', phoneNumberId: LYBI, text: 'עוד שאלה' });
    check('turn: the next message continues the same conversation (no new user, no new conversation)', usersRows.length === 1 && convs.length === 1 && b.conversationId === convs[0].id && !b.created);
    await Promise.all([1, 2, 3].map(i => agentTurn.answer({ agentId: 'ag2', phone: '972541112222', phoneNumberId: LYBI, text: `מהר ${i}` })));
    check('turn: quick messages from one phone run one at a time, in order', maxInTurn === 1 && turnsSeen.slice(-3).map(t => t.userMessage).join() === 'מהר 1,מהר 2,מהר 3');
    // A voice note being transcribed keeps its place: a text sent right after it waits.
    const slowVoice = agentTurn.answer({ agentId: 'ag2', phone: '972541112222', phoneNumberId: LYBI, text: async () => { await new Promise(r2 => setTimeout(r2, 80)); return 'מההקלטה'; } });
    const quickText = agentTurn.answer({ agentId: 'ag2', phone: '972541112222', phoneNumberId: LYBI, text: 'הודעה אחרי ההקלטה' });
    await Promise.all([slowVoice, quickText]);
    check('turn: a voice note is transcribed inside its turn — the text sent after it is answered after it', turnsSeen.slice(-2).map(t => t.userMessage).join('|') === 'מההקלטה|הודעה אחרי ההקלטה');
    const turnsBefore = turnsSeen.length;
    const skipped = await agentTurn.answer({ agentId: 'ag2', phone: '972541112222', phoneNumberId: LYBI, text: async () => null });
    check('turn: no words from the voice note (too long / failed) → no turn at all', skipped.skipped === true && turnsSeen.length === turnsBefore);
    let failed = null;
    try { await agentTurn.answer({ agentId: 'ag2', phone: '972541112222', phoneNumberId: LYBI, text: 'fail' }); } catch (err) { failed = err; }
    check('turn: a failed turn says which message it was (#1118)', failed && failed.userMessageId === 300 + turnsSeen.length && !!failed.conversationId);
    check('turn: a failed turn throws with the reason and its conversation', failed && /model down/.test(failed.message) && failed.conversationId === convs[0].id && failed.repliesSent === 0);
  } finally {
    server.close();
    fakeDb.query = origQuery;
    fakeDb.getClient = origClient;
  }
}

async function manageDoors() {
  stub('builder/services/manageSession.js', {
    fromRequest: req => req.headers.authorization || null,
    verify: async t => (t === 'all' ? { email: 'noa@lybi.ai' } : t === 'one' ? { email: 'one@x' } : null),
    issue: async () => ({}),
  });
  stub('builder/services/manageAccess.js', {
    grantsFor: async email => (email === 'noa@lybi.ai' ? { all: true, agentIds: [] } : { all: false, agentIds: ['ag1'] }),
    agentsFor: async () => agents.map(a => ({ id: a.id, slug: a.slug, name: a.name, archived: !!a.archived_at })),
    canOpen: async () => ({ exists: true, allowed: true }),
  });
  let router;
  try {
    router = require(path.join(ROOT, 'builder/routes/manageRoute.js'));
  } catch (err) {
    check('manageRoute.js loads offline', false, err.message);
    return;
  }
  const app = express();
  app.use(express.json());
  app.use('/api/manage', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r2 => server.once('listening', r2));
  const call = (method, url, token, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url,
      headers: { ...(token ? { authorization: token } : {}), ...(data ? { 'content-type': 'application/json' } : {}) } }, res => {
      let t = ''; res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, body: t ? JSON.parse(t) : null }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  try {
    let r = await call('GET', '/api/manage/whatsapp', 'one');
    check('manage: a one-agent grant can\'t open WhatsApp (every-agent only)', r.status === 403);
    r = await call('GET', '/api/manage/whatsapp', 'all');
    check('manage: GET lists numbers, history and the live agents to pick from', r.status === 200 && r.body.numbers.length === 2 && Array.isArray(r.body.changes) && r.body.agents.every(a => a.slug !== 'old'));
    r = await call('POST', `/api/manage/whatsapp/numbers/${LYBI}/connect`, 'all', { agentId: 'ag1' });
    check('manage: connect a free number → 200, by the signed-in person', r.status === 200 && r.body.changed && changes[changes.length - 1].changed_by === 'noa@lybi.ai' && changes[changes.length - 1].via === 'manage');
    r = await call('POST', `/api/manage/whatsapp/numbers/${LYBI}/connect`, 'all', { agentId: 'ag2' });
    check('manage: switch without confirm → 409 confirm_needed with warning.he + current/next', r.status === 409 && r.body.code === 'confirm_needed' && r.body.warning.he && r.body.current.id === 'ag1' && r.body.next.id === 'ag2');
    r = await call('POST', `/api/manage/whatsapp/numbers/${LYBI}/connect`, 'all', { agentId: 'ag2', confirm: true });
    check('manage: switch with confirm → 200', r.status === 200 && r.body.to.id === 'ag2');
    r = await call('POST', `/api/manage/whatsapp/numbers/${LYBI}/disconnect`, 'all', { confirm: true });
    check('manage: disconnect with confirm → 200, default reply', r.status === 200 && r.body.to === null);
    r = await call('POST', '/api/manage/whatsapp/numbers/999/connect', 'all', { agentId: 'ag1' });
    check('manage: an unknown number → 404 number_not_found', r.status === 404 && r.body.code === 'number_not_found');
    r = await call('GET', '/api/manage/whatsapp', 'all');
    check('manage: GET carries the team phones (none yet) and the command', r.status === 200 && Array.isArray(r.body.team.phones) && r.body.team.phones.length === 0 && r.body.team.command === '#reset');
    r = await call('PUT', '/api/manage/whatsapp/team', 'all', { phones: ['+972 50-123-4567', '0521234567', '972501234567'] });
    check('manage: PUT team phones → normalized, deduped, by the signed-in person', r.status === 200 && JSON.stringify(r.body.phones) === JSON.stringify(['972501234567', '972521234567']) && r.body.updatedBy === 'noa@lybi.ai');
    r = await call('PUT', '/api/manage/whatsapp/team', 'all', { phones: ['972501234567', 'call me'] });
    check('manage: a line that can\'t be a phone → 400 bad_phone, nothing saved', r.status === 400 && r.body.code === 'bad_phone' && JSON.parse(config.get('whatsapp')).teamPhones.length === 2);
    r = await call('PUT', '/api/manage/whatsapp/team', 'one', { phones: [] });
    check('manage: a one-agent grant can\'t set team phones', r.status === 403);

    // A customer's phone matched to an agent (#1092)
    r = await call('PUT', `/api/manage/whatsapp/numbers/${LYBI}/phones`, 'one', { phone: '0541112222', agentId: 'ag2' });
    check('manage: a one-agent grant can\'t match phones', r.status === 403);
    r = await call('PUT', `/api/manage/whatsapp/numbers/${LYBI}/phones`, 'all', { phone: '0541112222', agentId: 'ag2' });
    check('manage: PUT a phone match → 200, normalized, to the agent', r.status === 200 && r.body.changed && r.body.phone === '972541112222' && r.body.to.id === 'ag2' && phonesTable[0].created_by === 'noa@lybi.ai');
    r = await call('GET', '/api/manage/whatsapp', 'all');
    check('manage: GET carries each number\'s matched phones', r.status === 200 && r.body.phones[LYBI].length === 1 && r.body.phones[LYBI][0].agent.id === 'ag2');
    r = await call('PUT', `/api/manage/whatsapp/numbers/${LYBI}/phones`, 'all', { phone: 'abc', agentId: 'ag2' });
    check('manage: a phone that can\'t be one → 400 bad_phone', r.status === 400 && r.body.code === 'bad_phone');
    r = await call('DELETE', `/api/manage/whatsapp/numbers/${LYBI}/phones/972541112222`, 'all');
    check('manage: DELETE the match → removed', r.status === 200 && r.body.removed && phonesTable.length === 0);
  } finally {
    server.close();
  }
}

async function phonesSection() {
  const phones = require(path.join(ROOT, 'whatsappWebhook/phones.js'));
  await numbers.connect(LYBI, { agentId: 'ag1' }, { via: 'manage', confirm: true });
  const DANA = '972541112222';
  const OTHER = '972549998888';
  let r = await phones.setPhone(LYBI, '054-111-2222', { agentSlug: 'onboarding' }, { actor: 'noa@lybi.ai' });
  check('phones: match a phone → stored as Meta writes it, to the agent, by who', r.changed && r.phone === DANA && r.to.id === 'ag2' && r.from === null
    && phonesTable.length === 1 && phonesTable[0].created_by === 'noa@lybi.ai');
  check('phones: agentFor(number, the matched phone) → the phone\'s agent', await numbers.agentFor(LYBI, DANA) === 'ag2');
  check('phones: agentFor(number, any other phone) → the number\'s own agent', await numbers.agentFor(LYBI, OTHER) === 'ag1');
  check('phones: agentFor(number) with no phone → the number\'s own agent', await numbers.agentFor(LYBI) === 'ag1');
  check('phones: a match is per number — the same phone on another number goes to that number\'s agent', await numbers.agentFor('2000', DANA) === null);
  r = await phones.setPhone(LYBI, '+972 54-111-2222', { agentId: 'ag2' });
  check('phones: the same match again → no change', !r.changed && phonesTable.length === 1);
  r = await phones.setPhone(LYBI, DANA, { agentId: 'ag1' }, { actor: 'hila@lybi.ai' });
  check('phones: move it to another agent → still one row (one agent per phone per number), from → to', r.changed && r.from.id === 'ag2' && r.to.id === 'ag1'
    && phonesTable.length === 1 && phonesTable[0].agent_id === 'ag1' && phonesTable[0].updated_by === 'hila@lybi.ai');
  await phones.setPhone(LYBI, DANA, { agentId: 'ag2' });

  let e = await expectError(() => phones.setPhone(LYBI, 'call me', { agentId: 'ag2' }), 'bad_phone');
  check('phones: something that can\'t be a phone → bad_phone', e.ok && e.err.status === 400, e.got);
  e = await expectError(() => phones.setPhone('999', DANA, { agentId: 'ag2' }), 'number_not_found');
  check('phones: a number that is not in the Meta account → number_not_found', e.ok, e.got);
  e = await expectError(() => phones.setPhone(LYBI, OTHER, { agentSlug: 'old' }), 'agent_archived');
  check('phones: an archived agent → refused', e.ok, e.got);
  e = await expectError(() => phones.setPhone(LYBI, OTHER, { agentSlug: 'twin' }), 'agent_ambiguous');
  check('phones: a slug that names two agents → agent_ambiguous', e.ok, e.got);
  e = await expectError(() => phones.setPhone(LYBI, OTHER, {}), 'agent_required');
  check('phones: no agent said → agent_required', e.ok, e.got);
  check('phones: refusals change nothing', phonesTable.length === 1);

  phonesTable[0].agent_id = 'ag3';
  check('phones: a match whose agent was archived falls back to the number\'s agent', await numbers.agentFor(LYBI, DANA) === 'ag1');
  phonesTable[0].agent_id = 'ag2';

  const list = await phones.list();
  check('phones: the list, per number, with the agent and the person\'s WhatsApp name', list[LYBI] && list[LYBI].length === 1 && list[LYBI][0].phone === DANA
    && list[LYBI][0].agent.name === 'סוכן הצטרפות' && list[LYBI][0].contactName === 'Dana' && !list['2000']);

  // The replier answers by phone.
  const now = Math.floor(Date.now() / 1000);
  const inbound = (id, from) => ({ id, kind: 'message', wamid: `wamid.${id}`, msg_type: 'text', text: 'שלום', from_phone: from, phone_number_id: LYBI, display_phone: '+972 55-988-0607', occurred: now });
  agentAnswer = replying('היי');
  let before = agentCalls.length;
  events.push(inbound('ph1', DANA), inbound('ph2', OTHER));
  await replier.handleNew(events.slice(-2));
  check('replier: the matched phone is answered by its agent, any other phone by the number\'s agent',
    agentCalls.length === before + 2 && agentCalls[before].agentId === 'ag2' && agentCalls[before].phone === DANA && agentCalls[before + 1].agentId === 'ag1');
  check('replier: each answer is recorded with the agent that gave it', events.find(x => x.reply_to === 'ph1').agent_id === 'ag2' && events.find(x => x.reply_to === 'ph2').agent_id === 'ag1');

  await numbers.disconnect(LYBI, { via: 'manage', confirm: true });
  before = agentCalls.length;
  const sentBefore = sentToMeta.length;
  events.push(inbound('ph3', DANA), inbound('ph4', OTHER));
  await replier.handleNew(events.slice(-2));
  check('replier: a number on the default reply — its matched phone still gets its agent, the others the default reply',
    agentCalls.length === before + 1 && agentCalls[before].agentId === 'ag2' && sentToMeta.slice(sentBefore).some(m => m.body.to === OTHER && m.body.text.body === replier.DEFAULT_REPLY));

  r = await phones.removePhone(LYBI, '0541112222');
  check('phones: remove the match → removed, says from which agent', r.removed && r.phone === DANA && r.from.id === 'ag2' && phonesTable.length === 0);
  check('phones: after removing, the phone goes to the number\'s own agent (here: the default reply)', await numbers.agentFor(LYBI, DANA) === null);
  r = await phones.removePhone(LYBI, DANA);
  check('phones: removing a phone that is not matched → removed: false', !r.removed);

  phonesMissing = true;
  check('phones: before migration 085 → agentFor still answers by the number (never throws)', await numbers.agentFor(LYBI, DANA) === null);
  check('phones: before migration 085 → the list is empty', JSON.stringify(await phones.list()) === '{}');
  e = await expectError(() => phones.setPhone(LYBI, DANA, { agentId: 'ag2' }), 'whatsapp_phones_missing');
  check('phones: before migration 085 → matching is refused (503)', e.ok && e.err.status === 503, e.got);
  phonesMissing = false;
  phonesTable = [];
}
