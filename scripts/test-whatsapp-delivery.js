#!/usr/bin/env node
/**
 * WhatsApp in the management center's conversation screen — offline battery.
 * No database, no Meta, no env file.
 *
 *   node scripts/test-whatsapp-delivery.js
 *
 *   A. delivery.js (#1100) — a sent row + Meta's statuses → sent / delivered /
 *      read / failed (Meta's reason); a message in several parts; a trigger
 *      message that never reached Meta; joined by wamid, per conversation message.
 *   B. manageConversations.readerOf — the reader's messages carry `whatsapp`
 *      on a WhatsApp conversation, and only there.
 *   C. meta.listTemplates (#1101) — each template's variables (header, body,
 *      URL button; numbered or named, with Meta's examples) and whether it
 *      can be filled here.
 *   D. templates.js — checking the values, Meta's components, the words sent.
 *   E. sendTemplate.js — the window's options; sending one: Meta's call, the
 *      conversation message, the 'sent' row joined to it; every refusal, and
 *      nothing written when Meta refuses.
 *   F. manageRoute.js — the two doors, every-agent grant only.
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
async function expectError(fn, code) {
  try { await fn(); return { ok: false, got: 'no error' }; } catch (err) { return { ok: err.code === code, err, got: err.code }; }
}

// ── In-memory tables ─────────────────────────────────────────────────
const LYBI = '1439147602626178';
const IDO = '972523230068';
const agents = [
  { id: 'agent_13wtiva', slug: 'lybi-for-ido-ongoing', name: 'Lybi for Ido ongoing', archived_at: null },
  { id: 'agent_other', slug: 'lybi', name: 'Lybi', archived_at: null },
];
const conversations = [
  { id: 965, user_id: 40, channel: 'whatsapp', metadata: { agentSlug: 'lybi-for-ido-ongoing', whatsapp: { phone: IDO, phoneNumberId: LYBI } }, url_slug: 'lybi-for-ido-ongoing' },
  { id: 970, user_id: 41, channel: 'web', metadata: { agentSlug: 'lybi-for-ido-ongoing' }, url_slug: 'lybi-for-ido-ongoing' },
];
let numberAgent = 'agent_13wtiva';
let phoneAgents = {};
let messages = [];
let waEvents = [];
let deliveryRows = [];        // what the delivery query returns (A)
let deliveryMissing = false;
let failMessageInsert = false;

function query(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
  if (/^SELECT pg_advisory_(un)?lock/.test(s)) return { rows: [] };
  if (s.startsWith('SELECT p.agent_id FROM whatsapp_phone_agents p JOIN builder_agents a')) {
    const a = phoneAgents[`${params[0]}:${params[1]}`];
    return { rows: a ? [{ agent_id: a }] : [] };
  }
  if (s.startsWith('SELECT n.agent_id FROM whatsapp_numbers n JOIN builder_agents')) return { rows: numberAgent ? [{ agent_id: numberAgent }] : [] };
  if (s.startsWith('SELECT a.id, a.slug, a.archived_at')) {
    const ids = /ANY/.test(s) ? params[0] : [params[0]];
    return { rows: agents.filter(a => ids.includes(a.id) || a.slug === params[0]) };
  }
  if (s.startsWith('SELECT c.id, c.user_id, c.channel, c.metadata, a.url_slug FROM conversations c JOIN agents a')) {
    return { rows: conversations.filter(c => c.id === params[0]).map(c => ({ ...c })) };
  }
  if (s.startsWith("SELECT id FROM conversations WHERE user_id = $1 AND channel = 'whatsapp'")) {
    const list = conversations.filter(c => c.user_id === params[0] && c.channel === 'whatsapp' && c.metadata.agentSlug === params[1] && c.metadata.whatsapp.phoneNumberId === params[2]);
    return { rows: list.sort((a, b) => b.id - a.id).slice(0, 1).map(c => ({ id: c.id })) };
  }
  if (s.startsWith("INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1, 'assistant'")) {
    if (failMessageInsert) throw new Error('connection lost');
    const id = 7000 + messages.length;
    messages.push({ id, conversation_id: params[0], role: 'assistant', content: params[1], metadata: JSON.parse(params[2]) });
    return { rows: [{ id }] };
  }
  if (s.startsWith('INSERT INTO whatsapp_events (id, kind, wamid, phone_number_id, display_phone, to_phone, msg_type, text, occurred_at, payload, reply_to, handled_by, agent_id, conversation_id, message_id)')) {
    const [id, wamid, pnid, display, to, msgType, text, payload, replyTo, handledBy, agentId, convId, messageId] = params;
    waEvents.push({ id, kind: 'sent', wamid, phone_number_id: pnid, display_phone: display, to_phone: to, msg_type: msgType, text, payload: JSON.parse(payload), reply_to: replyTo, handled_by: handledBy, agent_id: agentId, conversation_id: convId, message_id: messageId });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('SELECT s.message_id, s.wamid, s.occurred_at, s.handle_error')) {
    if (deliveryMissing) { const e = new Error('column s.message_id does not exist'); e.code = '42703'; throw e; }
    return { rows: deliveryRows.filter(r => r.conversation_id === params[0]) };
  }
  throw new Error(`unexpected query: ${s.slice(0, 100)}`);
}
// A transaction sees the same tables; a failed one leaves nothing (the rows written in it are dropped).
const fakeDb = {
  query: async (sql, params) => query(sql, params),
  getClient: async () => {
    let mark = null;
    return {
      async query(sql, params) {
        const s = sql.trim();
        if (s === 'BEGIN') mark = { m: messages.length, w: waEvents.length };
        if (s === 'ROLLBACK' && mark) { messages = messages.slice(0, mark.m); waEvents = waEvents.slice(0, mark.w); }
        return query(sql, params);
      },
      release() {},
    };
  },
};
stub('services/db.pg.js', fakeDb);
stub('builder/services/errorCenter.js', { record: () => {} });

// ── Meta, through a fake fetch ───────────────────────────────────────
const sentToMeta = [];
let metaRefuses = false;
const TEMPLATES = [
  { id: '1', name: 'ido_miss_you', language: 'he', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'BODY', text: 'הי עדו, מה נשמע?' }] },
  { id: '2', name: 'meeting_reminder', language: 'he', status: 'APPROVED', category: 'UTILITY', components: [
    { type: 'HEADER', format: 'TEXT', text: 'תזכורת ל{{1}}', example: { header_text: ['פגישה'] } },
    { type: 'BODY', text: 'שלום {{1}}, נתראה ב{{2}}. {{1}}, אם משהו משתנה, כתוב לנו.', example: { body_text: [['עדו', 'יום רביעי']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'מגיע' }, { type: 'URL', text: 'פרטים', url: 'https://lybi.ai/m/{{1}}', example: ['https://lybi.ai/m/abc'] }] },
  ] },
  { id: '3', name: 'named_hello', language: 'en', status: 'APPROVED', category: 'UTILITY', parameter_format: 'NAMED', components: [
    { type: 'BODY', text: 'Hi {{first_name}}, your code is {{order}}.', example: { body_text_named_params: [{ param_name: 'first_name', example: 'Ido' }, { param_name: 'order', example: 'A12' }] } },
  ] },
  { id: '4', name: 'with_image', language: 'he', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'תמונה' }] },
  { id: '5', name: 'otp', language: 'en', status: 'APPROVED', category: 'AUTHENTICATION', components: [{ type: 'BODY', text: '{{1}} is your code' }, { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] }] },
  { id: '6', name: 'pending_one', language: 'he', status: 'PENDING', category: 'MARKETING', components: [{ type: 'BODY', text: 'בקרוב' }] },
];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (/^http:\/\/127\.0\.0\.1:/.test(String(url))) return realFetch(url, init);
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  if (/\/message_templates\?/.test(url)) return json(200, { data: TEMPLATES.map(t => ({ ...t })) });
  if (/\/phone_numbers\?/.test(url)) return json(200, { data: [{ id: LYBI, display_phone_number: '+972 55-988-0607', verified_name: 'Lybi' }] });
  if (/\/messages$/.test(url) && init.method === 'POST') {
    if (metaRefuses) return json(400, { error: { message: '(#132000) Number of parameters does not match the expected number of params', code: 132000 } });
    sentToMeta.push({ url, body: JSON.parse(init.body) });
    return json(200, { messages: [{ id: `wamid.TPL${sentToMeta.length}` }] });
  }
  return json(404, { error: { message: 'unknown' } });
};
process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
process.env.WHATSAPP_WABA_ID = 'waba_test';

const delivery = require(path.join(ROOT, 'whatsappWebhook/delivery.js'));
const meta = require(path.join(ROOT, 'whatsappWebhook/meta.js'));
const templates = require(path.join(ROOT, 'whatsappWebhook/templates.js'));
const sendTemplate = require(path.join(ROOT, 'whatsappWebhook/sendTemplate.js'));

(async () => {
  // ── A. delivery.js ────────────────────────────────────────────────
  console.log('\n── A. where each message got to (#1100)');
  const { stateOfPart, combine } = delivery._internals;
  const at = '2026-12-26T08:00:00.000Z';
  const st = (status, extra = {}) => ({ status, at, ...extra });
  check('a wamid and no status yet → sent (it left Lybi)', stateOfPart({ wamid: 'w1', occurred_at: at, statuses: null }).state === 'sent');
  check('sent → delivered → read: the furthest one wins', stateOfPart({ wamid: 'w1', statuses: [st('sent'), st('delivered'), st('read')] }).state === 'read');
  check('statuses arriving out of order still read right', stateOfPart({ wamid: 'w1', statuses: [st('read'), st('sent')] }).state === 'read');
  const f = stateOfPart({ wamid: 'w1', statuses: [st('sent'), st('failed', { errors: [{ code: 131026, title: 'Message undeliverable', error_data: { details: 'Receiver is incapable of receiving this message' } }] })] });
  check('failed → failed, with Meta\'s reason and code', f.state === 'failed' && f.reason === 'Message undeliverable — Receiver is incapable of receiving this message (131026)', f.reason);
  const ns = stateOfPart({ wamid: null, occurred_at: at, handle_error: 'Not sent to WhatsApp: the person has not written in the last 24 hours' });
  check('no wamid (never reached Meta) → failed, notSent, our own reason', ns.state === 'failed' && ns.notSent && /24 hours/.test(ns.reason));
  check('parts: as far as the least advanced part', combine([{ wamid: 'a', statuses: [st('read')] }, { wamid: 'b', statuses: [st('delivered')] }]).state === 'delivered');
  check('parts: one failed part → failed', combine([{ wamid: 'a', statuses: [st('read')] }, { wamid: 'b', statuses: [st('failed')] }]).state === 'failed');

  deliveryRows = [
    { conversation_id: 965, message_id: 11, wamid: 'w11', occurred_at: at, handle_error: null, template: null, statuses: [st('sent'), st('delivered'), st('read')] },
    { conversation_id: 965, message_id: 12, wamid: 'w12a', occurred_at: at, handle_error: null, template: null, statuses: [st('delivered')] },
    { conversation_id: 965, message_id: 12, wamid: 'w12b', occurred_at: at, handle_error: null, template: null, statuses: null },
    { conversation_id: 965, message_id: 13, wamid: 'w13', occurred_at: at, handle_error: null, template: { name: 'ido_miss_you', language: 'he' }, statuses: [st('delivered')] },
    { conversation_id: 900, message_id: 99, wamid: 'w99', occurred_at: at, handle_error: null, template: null, statuses: [st('read')] },
  ];
  let map = await delivery.forConversation(965);
  check('per conversation message: read / the parts\' least / a template', map.get(11).state === 'read' && map.get(12).state === 'sent' && map.get(12).parts === 2
    && map.get(13).state === 'delivered' && map.get(13).template.name === 'ido_miss_you' && !map.has(99));
  check('the time is the state\'s own (Meta\'s timestamp)', map.get(11).at === at);
  deliveryMissing = true;
  map = await delivery.forConversation(965);
  check('before migration 085 → nothing (never throws)', map.size === 0);
  deliveryMissing = false;
  check('a bad conversation id → nothing', (await delivery.forConversation('x')).size === 0);

  // ── B. the reader ─────────────────────────────────────────────────
  console.log('\n── B. the management center\'s reader carries it');
  const overviews = {
    965: { conversation: { id: 965, channel: 'whatsapp', source: 'live', createdAt: at }, messages: [{ id: 10, role: 'user', content: 'היי', createdAt: at }, { id: 11, role: 'assistant', content: 'שלום', createdAt: at }], runs: [], profile: { fields: [], panels: [] } },
    970: { conversation: { id: 970, channel: 'web', source: 'live', createdAt: at }, messages: [{ id: 21, role: 'assistant', content: 'שלום', createdAt: at }], runs: [], profile: { fields: [], panels: [] } },
  };
  stub('builder/services/conversationReader.js', { overview: async ({ conversationId }) => JSON.parse(JSON.stringify(overviews[conversationId] || null)) });
  stub('builder/services/customerProblems.js', { problemsOfConversation: async () => [] });
  stub('builder/services/manageConversation.js', { _internal: { anchorOf: () => null } });
  const manageConversations = require(path.join(ROOT, 'builder/services/manageConversations.js'));
  let rd = await manageConversations.readerOf({ slug: 'lybi-for-ido-ongoing', conversationId: 965 });
  check('WhatsApp conversation: each reply that went out carries whatsapp, the customer\'s message none', rd.messages[1].whatsapp && rd.messages[1].whatsapp.state === 'read' && rd.messages[0].whatsapp === null);
  rd = await manageConversations.readerOf({ slug: 'lybi-for-ido-ongoing', conversationId: 970 });
  check('a site conversation: unchanged (no whatsapp key)', !('whatsapp' in rd.messages[0]));

  // ── C. a template's variables ─────────────────────────────────────
  console.log('\n── C. templates and their blanks (#1101)');
  const list = await meta.listTemplates();
  const byName = n => list.find(t => t.name === n);
  const mr = byName('meeting_reminder');
  check('no variables → none, fillable', byName('ido_miss_you').variables.length === 0 && byName('ido_miss_you').fillable);
  check('header, body (each name once, numbered order) and the URL button\'s blank',
    JSON.stringify(mr.variables.map(v => v.key)) === JSON.stringify(['header:1', 'body:1', 'body:2', 'button:1:1']), JSON.stringify(mr.variables.map(v => v.key)));
  check('…with Meta\'s examples', mr.variables[0].example === 'פגישה' && mr.variables[1].example === 'עדו' && mr.variables[2].example === 'יום רביעי' && mr.variables[3].example === 'https://lybi.ai/m/abc');
  check('…and its header text', mr.header === 'תזכורת ל{{1}}' && mr.fillable);
  const nh = byName('named_hello');
  check('named variables → by name, NAMED, with examples', nh.parameterFormat === 'NAMED' && nh.variables.map(v => v.key).join() === 'body:first_name,body:order' && nh.variables[0].example === 'Ido');
  check('an image header → can\'t be filled here', byName('with_image').fillable === false);
  check('an authentication (code) template → can\'t be filled here', byName('otp').fillable === false);
  check('the away templates\' rule is unchanged (needsParams)', mr.needsParams && !byName('ido_miss_you').needsParams);

  // ── D. filling ────────────────────────────────────────────────────
  console.log('\n── D. checking values, Meta\'s components, the words');
  let e = await expectError(async () => templates.checkValues(mr, { 'header:1': 'פגישה', 'body:1': 'עדו' }), 'template_value_missing');
  check('a blank left empty → template_value_missing', e.ok, e.got);
  e = await expectError(async () => templates.checkValues(mr, { 'header:1': 'פגישה', 'body:1': 'עדו\nשורה', 'body:2': 'x', 'button:1:1': 'abc' }), 'template_value_bad');
  check('a line break in a value → template_value_bad (Meta\'s rule)', e.ok, e.got);
  const vals = templates.checkValues(mr, { 'header:1': ' פגישה ', 'body:1': 'עדו', 'body:2': 'יום רביעי', 'button:1:1': 'abc', extra: 'ignored' });
  check('values are trimmed; unknown keys dropped', vals['header:1'] === 'פגישה' && !('extra' in vals));
  const comps = templates.componentsFor(mr, vals);
  check('components: header, body (in order), the URL button by its index',
    JSON.stringify(comps) === JSON.stringify([
      { type: 'header', parameters: [{ type: 'text', text: 'פגישה' }] },
      { type: 'body', parameters: [{ type: 'text', text: 'עדו' }, { type: 'text', text: 'יום רביעי' }] },
      { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'abc' }] },
    ]), JSON.stringify(comps));
  const ncomps = templates.componentsFor(nh, { 'body:first_name': 'Ido', 'body:order': 'A12' });
  check('named: each parameter carries its name', ncomps[0].parameters[0].parameter_name === 'first_name' && ncomps[0].parameters[1].parameter_name === 'order');
  check('the words: header + body with the values (a repeated blank filled everywhere)', templates.render(mr, vals) === 'תזכורת לפגישה\n\nשלום עדו, נתראה ביום רביעי. עדו, אם משהו משתנה, כתוב לנו.');

  // ── E. sending from a conversation ────────────────────────────────
  console.log('\n── E. sending a template from a conversation');
  templates._resetCache();
  let opt = await sendTemplate.options({ slug: 'lybi-for-ido-ongoing', conversationId: 965 });
  check('options: the phone, our number, nothing blocking', opt.phone === IDO && opt.phoneNumberId === LYBI && opt.displayPhone === '+972 55-988-0607' && opt.blocked === null);
  check('options: only APPROVED templates that can be filled here; the others named apart',
    opt.templates.map(t => t.name).join() === 'ido_miss_you,meeting_reminder,named_hello' && opt.notFillable.map(t => t.name).join() === 'with_image,otp');
  e = await expectError(() => sendTemplate.options({ slug: 'lybi-for-ido-ongoing', conversationId: 970 }), 'not_whatsapp');
  check('a site conversation → not_whatsapp', e.ok && e.err.status === 400, e.got);
  e = await expectError(() => sendTemplate.options({ slug: 'lybi', conversationId: 965 }), 'not_found');
  check('another agent\'s conversation → not_found', e.ok && e.err.status === 404, e.got);

  let r = await sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'meeting_reminder', language: 'he' },
    values: { 'header:1': 'פגישה', 'body:1': 'עדו', 'body:2': 'יום רביעי', 'button:1:1': 'abc' }, actor: 'noa@lybi.ai' });
  const call0 = sentToMeta[0];
  check('sent through Meta: from the conversation\'s number, to its phone, the template, its language, the filled components',
    call0 && call0.url.endsWith(`/${LYBI}/messages`) && call0.body.to === IDO && call0.body.type === 'template' && call0.body.template.name === 'meeting_reminder'
    && call0.body.template.language.code === 'he' && call0.body.template.components.length === 3);
  check('the conversation gets the message: the words with the values, marked as a template, by whom',
    messages.length === 1 && messages[0].conversation_id === 965 && messages[0].role === 'assistant' && messages[0].content === templates.render(mr, vals)
    && messages[0].metadata.whatsappTemplate.name === 'meeting_reminder' && messages[0].metadata.whatsappTemplate.by === 'noa@lybi.ai');
  const row = waEvents[0];
  check('the sent row: its wamid, joined to that message, a template, from the management center',
    row && row.wamid === 'wamid.TPL1' && row.message_id === messages[0].id && row.msg_type === 'template' && row.handled_by === 'manage'
    && row.conversation_id === 965 && row.to_phone === IDO && row.payload.template.name === 'meeting_reminder' && row.agent_id === 'agent_13wtiva');
  check('the answer says what went', r.messageId === messages[0].id && r.wamid === 'wamid.TPL1' && r.template.name === 'meeting_reminder');
  r = await sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'ido_miss_you', language: 'he' }, values: {} });
  check('a template with no blanks goes as it is (no components)', !('components' in sentToMeta[1].body.template) && messages[1].content === 'הי עדו, מה נשמע?');

  const before = { meta: sentToMeta.length, msgs: messages.length, rows: waEvents.length };
  const nothingWritten = () => sentToMeta.length === before.meta && messages.length === before.msgs && waEvents.length === before.rows;
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'pending_one', language: 'he' } }), 'template_not_approved');
  check('a template Meta has not approved → refused, nothing sent', e.ok && nothingWritten(), e.got);
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'with_image', language: 'he' } }), 'template_not_fillable');
  check('an image template → refused', e.ok && nothingWritten(), e.got);
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'nope', language: 'he' } }), 'template_not_found');
  check('a template that is not in the account → template_not_found', e.ok && nothingWritten(), e.got);
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'meeting_reminder', language: 'he' }, values: {} }), 'template_value_missing');
  check('a blank not filled → refused before Meta', e.ok && nothingWritten(), e.got);

  phoneAgents[`${LYBI}:${IDO}`] = 'agent_other';
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'ido_miss_you', language: 'he' } }), 'phone_elsewhere');
  check('the phone is matched to another agent now → 409 phone_elsewhere naming it, nothing sent', e.ok && e.err.status === 409 && e.err.detail.agent.name === 'Lybi' && nothingWritten(), e.got);
  opt = await sendTemplate.options({ slug: 'lybi-for-ido-ongoing', conversationId: 965 });
  check('…and the window knows it before sending', opt.blocked && opt.blocked.code === 'phone_elsewhere');
  phoneAgents = {};
  numberAgent = null;
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'ido_miss_you', language: 'he' } }), 'phone_elsewhere');
  check('no agent answers the phone on the number (default reply) → refused', e.ok && nothingWritten(), e.got);
  numberAgent = 'agent_13wtiva';
  conversations.push({ id: 980, user_id: 40, channel: 'whatsapp', metadata: { agentSlug: 'lybi-for-ido-ongoing', whatsapp: { phone: IDO, phoneNumberId: LYBI } }, url_slug: 'lybi-for-ido-ongoing' });
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'ido_miss_you', language: 'he' } }), 'newer_conversation');
  check('the person has a newer conversation (#reset) → 409 newer_conversation, nothing sent', e.ok && e.err.detail.conversationId === 980 && nothingWritten(), e.got);
  conversations.pop();

  metaRefuses = true;
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'ido_miss_you', language: 'he' } }), 'meta_refused');
  check('Meta refuses → its reason, nothing written in the conversation', e.ok && /132000/.test(e.err.message) && nothingWritten(), e.got);
  metaRefuses = false;

  failMessageInsert = true;
  e = await expectError(() => sendTemplate.send({ slug: 'lybi-for-ido-ongoing', conversationId: 965, template: { name: 'ido_miss_you', language: 'he' } }), 'sent_not_recorded');
  check('sent but the conversation can\'t be written → says it went out (never send again), no half rows', e.ok && e.err.wamid && messages.length === before.msgs && waEvents.length === before.rows, e.got);
  failMessageInsert = false;

  // ── F. the doors ──────────────────────────────────────────────────
  console.log('\n── F. the management center\'s doors');
  await manageDoors();

  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

async function manageDoors() {
  stub('builder/services/manageSession.js', {
    fromRequest: req => req.headers.authorization || null,
    verify: async t => (t === 'all' ? { email: 'noa@lybi.ai' } : t === 'one' ? { email: 'one@x' } : null),
    issue: async () => ({}),
  });
  stub('builder/services/manageAccess.js', {
    grantsFor: async email => (email === 'noa@lybi.ai' ? { all: true, agentIds: [] } : { all: false, agentIds: ['agent_13wtiva'] }),
    agentsFor: async () => agents.map(a => ({ id: a.id, slug: a.slug, name: a.name, archived: false })),
    canOpen: async () => ({ exists: true, allowed: true }),
  });
  const router = require(path.join(ROOT, 'builder/routes/manageRoute.js'));
  const app = express();
  app.use(express.json());
  app.use('/api/manage', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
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
  const base = '/api/manage/agents/lybi-for-ido-ongoing/conversations/965/whatsapp-templates';
  try {
    let r = await call('GET', base, 'one');
    check('doors: a one-agent grant can\'t open the templates window', r.status === 403);
    r = await call('GET', base, 'all');
    check('doors: GET → the window\'s options', r.status === 200 && r.body.templates.length === 3 && r.body.phone === IDO);
    r = await call('POST', base, 'one', { name: 'ido_miss_you', language: 'he' });
    check('doors: a one-agent grant can\'t send', r.status === 403);
    const n = messages.length;
    r = await call('POST', base, 'all', { name: 'ido_miss_you', language: 'he', values: {} });
    check('doors: POST sends it, by the signed-in person', r.status === 200 && r.body.wamid && messages.length === n + 1 && messages[n].metadata.whatsappTemplate.by === 'noa@lybi.ai');
    r = await call('POST', base, 'all', { name: 'meeting_reminder', language: 'he', values: {} });
    check('doors: a refusal → 400 with its code', r.status === 400 && r.body.code === 'template_value_missing');
    metaRefuses = true;
    r = await call('POST', base, 'all', { name: 'ido_miss_you', language: 'he' });
    metaRefuses = false;
    check('doors: Meta refusing → 502 with Meta\'s reason', r.status === 502 && r.body.code === 'meta_refused' && /132000/.test(r.body.error));
    r = await call('GET', '/api/manage/agents/lybi-for-ido-ongoing/conversations/970/whatsapp-templates', 'all');
    check('doors: a site conversation → 400 not_whatsapp', r.status === 400 && r.body.code === 'not_whatsapp');
  } finally {
    server.close();
  }
}
