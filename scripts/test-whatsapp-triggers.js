/**
 * WhatsApp around the agent's triggers and our team (#1086 · #1087 · #1077) —
 * offline: a fake database, a fake Meta (fetch), no server, no model.
 *
 *   A  outbox.js — a trigger message on a WhatsApp conversation goes to the
 *      phone inside Meta's 24 h window; outside it (or when the number left
 *      the agent) it is not sent, the row says why and the error center gets
 *      one whatsapp_trigger_not_sent; Meta refusing → whatsapp_trigger_failed;
 *      every trigger event is handled once; long messages are split.
 *   B  team.js — phones normalized; the command is exact; a team check that
 *      can't read the DB says "not ours".
 *   C  replier.js — "#reset" from a team phone starts a fresh conversation
 *      (no agent turn); from any other phone it is an ordinary message.
 *   D  agentTurn.js — a new WhatsApp conversation is born REAL; reset makes a
 *      new one even when one exists.
 *   E  templates.js + outbox.js (#1094) — outside 24 h one of the number's
 *      picked APPROVED templates goes in place of the trigger text: picking is
 *      checked against Meta's live list; pending ones are never sent (error);
 *      one per customer until they write again; rotation per conversation;
 *      Meta refusing → whatsapp_trigger_failed; the team phones survive.
 *
 *   node scripts/test-whatsapp-triggers.js
 */
const path = require('path');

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

// ── Fake database ────────────────────────────────────────────────────
const LYBI = '1439147602626178';
const IDO = '972501112222';
const NOW = Date.now();
let triggerEvents = [];       // what the engine recorded (already joined: conversation + message)
let waEvents = [];            // whatsapp_events
let connected = { [LYBI]: 'agent21' };
let phoneRoutes = {};        // whatsapp_phone_agents: '<number>:<phone>' → agent (#1092)
const config = new Map();
let configFails = false;
let tablesMissing = false;
let locks = [];

function query(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (tablesMissing && /whatsapp_events/.test(s)) { const e = new Error('relation "whatsapp_events" does not exist'); e.code = '42P01'; throw e; }
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
  if (s.startsWith('SELECT pg_advisory_xact_lock')) { locks.push(params[0]); return { rows: [] }; }
  if (s.startsWith('SELECT te.id AS trigger_event_id')) {
    const claimed = new Set(waEvents.filter(w => w.kind === 'sent' && w.handled_by === 'trigger').map(w => w.payload.triggerEventId));
    const rows = triggerEvents
      .filter(t => t.outcome === 'spoke' && t.message_id && NOW - t.matchedAt < params[0] * 60000 && !claimed.has(t.trigger_event_id))
      .slice(0, params[1]);
    return { rows: rows.map(r => ({ ...r })) };
  }
  if (s.startsWith('SELECT max(occurred_at) > (now() AT TIME ZONE')) {
    const last = waEvents.filter(w => w.kind === 'message' && w.from_phone === params[0] && w.phone_number_id === params[1]).map(w => w.occurredAt);
    return { rows: [{ open: last.length ? NOW - Math.max(...last) < 24 * 3600 * 1000 : null }] };
  }
  if (s.startsWith("SELECT 1 FROM whatsapp_events WHERE kind = 'sent' AND handled_by = 'trigger'")) {
    const hit = waEvents.some(w => w.kind === 'sent' && w.handled_by === 'trigger' && w.payload.triggerEventId === params[0]);
    return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
  }
  if (s.startsWith("INSERT INTO whatsapp_events (id, kind, phone_number_id, to_phone, msg_type, text, occurred_at, payload, handled_by")) {
    const [id, pnid, to, text, payload, agentId, convId, messageId] = params;
    waEvents.push({ id, kind: 'sent', wamid: null, phone_number_id: pnid, to_phone: to, text, payload: JSON.parse(payload), handled_by: 'trigger', agent_id: agentId, conversation_id: convId, message_id: messageId, handled_at: null, handle_error: null, occurredAt: Date.now() });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE whatsapp_events SET wamid = COALESCE($2, wamid)')) {
    const [id, wamid, text, payload, error] = params;
    const e = waEvents.find(x => x.id === id);
    if (e) Object.assign(e, { wamid: wamid || e.wamid, text: text || e.text, payload: { ...e.payload, ...JSON.parse(payload) }, handled_at: new Date(), handle_error: error });
    return { rows: [], rowCount: e ? 1 : 0 };
  }
  if (s.startsWith('INSERT INTO whatsapp_events (id, kind, wamid, phone_number_id, display_phone, to_phone, msg_type, text, occurred_at, payload, reply_to')) {
    const [id, wamid, pnid, display, to, msgType, text, payload, replyTo, handledBy, agentId, convId, messageId] = params;
    waEvents.push({ id, kind: 'sent', wamid, phone_number_id: pnid, to_phone: to, msg_type: msgType, text, payload: JSON.parse(payload), reply_to: replyTo, handled_by: handledBy, agent_id: agentId, conversation_id: convId, message_id: messageId });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE whatsapp_events SET handled_at = now()')) {
    const [id, by, agentId, convId, error, messageId] = params;
    const e = waEvents.find(x => x.id === id);
    if (e) Object.assign(e, { handled_at: new Date(), handled_by: by, agent_id: agentId, conversation_id: convId, handle_error: error, message_id: messageId });
    return { rows: [], rowCount: e ? 1 : 0 };
  }
  if (s.startsWith("SELECT max(occurred_at) AS at FROM whatsapp_events WHERE kind = 'sent' AND handled_by = 'trigger' AND wamid IS NOT NULL AND payload ? 'template' AND to_phone = $1 AND phone_number_id = $2")) {
    const lastIn = Math.max(-Infinity, ...waEvents.filter(w => w.kind === 'message' && w.from_phone === params[0] && w.phone_number_id === params[1]).map(w => w.occurredAt));
    const outs = waEvents.filter(w => w.kind === 'sent' && w.handled_by === 'trigger' && w.wamid && w.payload.template && w.to_phone === params[0] && w.phone_number_id === params[1] && w.occurredAt > lastIn);
    return { rows: [{ at: outs.length ? new Date(Math.max(...outs.map(w => w.occurredAt))) : null }] };
  }
  if (s.startsWith("SELECT count(*)::int AS n FROM whatsapp_events WHERE kind = 'sent' AND handled_by = 'trigger' AND wamid IS NOT NULL AND payload ? 'template' AND conversation_id = $1")) {
    return { rows: [{ n: waEvents.filter(w => w.kind === 'sent' && w.handled_by === 'trigger' && w.wamid && w.payload.template && w.conversation_id === params[0]).length }] };
  }
  if (s.startsWith('SELECT p.agent_id FROM whatsapp_phone_agents p JOIN builder_agents a')) {
    const a = phoneRoutes[`${params[0]}:${params[1]}`];
    return { rows: a ? [{ agent_id: a }] : [] };
  }
  if (s.startsWith('SELECT n.agent_id FROM whatsapp_numbers n JOIN builder_agents')) {
    return { rows: connected[params[0]] ? [{ agent_id: connected[params[0]] }] : [] };
  }
  if (s.startsWith('SELECT value FROM provider_config WHERE key = $1')) {
    if (configFails) throw new Error('connection refused');
    return { rows: config.has(params[0]) ? [{ value: config.get(params[0]) }] : [] };
  }
  if (s.startsWith('INSERT INTO provider_config')) { config.set(params[0], params[1]); return { rows: [], rowCount: 1 }; }
  throw new Error(`unexpected query: ${s.slice(0, 100)}`);
}
const fakeDb = {
  query: async (sql, params) => query(sql, params),
  getClient: async () => ({ query: async (sql, params) => query(sql, params), release() {} }),
};
stub('services/db.pg.js', fakeDb);
const recorded = [];
stub('builder/services/errorCenter.js', { record: (err, ctx) => recorded.push({ err, ctx }) });

// ── Fake Meta ────────────────────────────────────────────────────────
const sent = [];
let sendFails = false;
let templateFails = false;
let templatesDown = false;
const metaGets = [];
const TEMPLATES = [
  { id: '1097999049918817', name: 'ido_miss_you', language: 'he', status: 'PENDING', category: 'MARKETING', components: [{ type: 'BODY', text: 'היי, מתגעגעים! יש לי סקירה חדשה בשבילך.' }] },
  { id: '2215611532662704', name: 'ido_long_time', language: 'he', status: 'PENDING', category: 'MARKETING', components: [{ type: 'BODY', text: 'הרבה זמן לא דיברנו. רוצה לשמוע מה חדש?' }] },
  { id: '3', name: 'promo_var', language: 'he', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'BODY', text: 'שלום {{1}}' }] },
  { id: '4', name: 'hello', language: 'he', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'שלום' }] },
  { id: '5', name: 'hello', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hello' }] },
];
globalThis.fetch = async (url, init = {}) => {
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  if (/\/messages$/.test(url) && init.method === 'POST') {
    const body = JSON.parse(init.body);
    if (body.status === 'read') return json(200, { success: true });
    if (sendFails) return json(400, { error: { message: 'Re-engagement message', code: 131047 } });
    if (body.type === 'template' && templateFails) return json(400, { error: { message: 'Template name does not exist in the translation', code: 132001 } });
    sent.push({ url, to: body.to, text: body.text ? body.text.body : null, template: body.template || null });
    return json(200, { messages: [{ id: `wamid.T${sent.length}` }] });
  }
  if (/\/message_templates\?/.test(url)) {
    metaGets.push(url);
    if (templatesDown) return json(500, { error: { message: 'Service temporarily unavailable', code: 2 } });
    return json(200, { data: TEMPLATES.map(t => ({ ...t })) });
  }
  if (/\/phone_numbers\?/.test(url)) return json(200, { data: [{ id: LYBI, display_phone_number: '+972 55-988-0607', verified_name: 'Lybi' }] });
  return json(404, { error: { message: 'unknown' } });
};
process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
process.env.WHATSAPP_WABA_ID = 'waba_test';

function spoke(id, { conv = 900, phone = IDO, pnid = LYBI, agent = 'agent21', text = 'בוקר טוב! הסקירה שלך מוכנה.', minutesAgo = 1 } = {}) {
  triggerEvents.push({
    trigger_event_id: id, agent_id: agent, trigger_id: 'trg_morning', trigger_type: 'schedule', message_id: 5000 + triggerEvents.length,
    conversation_id: conv, agent_slug: 'lybi-for-ido-ongoing', phone, phone_number_id: pnid, text, outcome: 'spoke', matchedAt: NOW - minutesAgo * 60000,
  });
}
function wrote(phone, hoursAgo, pnid = LYBI) {
  waEvents.push({ id: `in_${waEvents.length}`, kind: 'message', from_phone: phone, phone_number_id: pnid, occurredAt: NOW - hoursAgo * 3600 * 1000 });
}
const rowFor = id => waEvents.find(w => w.kind === 'sent' && w.handled_by === 'trigger' && w.payload.triggerEventId === id);

const outbox = require(path.join(ROOT, 'whatsappWebhook/outbox.js'));
const team = require(path.join(ROOT, 'whatsappWebhook/team.js'));

(async () => {
  // ── A. The trigger outbox ──────────────────────────────────────────
  console.log('\n── A. trigger messages to WhatsApp (#1087)');
  wrote(IDO, 3);
  spoke('tev_in');
  let r = await outbox.deliver();
  check('inside 24 h: sent as normal text to the conversation\'s phone', r.sent === 1 && sent.length === 1 && sent[0].to === IDO && sent[0].text.includes('הסקירה'), JSON.stringify(r));
  check('…from the conversation\'s number', sent[0] && sent[0].url.includes(`/${LYBI}/messages`));
  const row = rowFor('tev_in');
  check('…its row: kind sent, handled by trigger, the wamid, the message id, no error', row && row.wamid === 'wamid.T1' && row.payload.messageId === 5000 && row.handled_at && !row.handle_error && row.conversation_id === 900);
  check('…claimed under the event\'s own advisory lock', locks.includes('wa:trigger:tev_in'));
  check('…the row carries the conversation message it is (#1100)', row && row.message_id === 5000);
  check('…no error recorded', recorded.length === 0);

  r = await outbox.deliver();
  check('the next tick sends nothing again (once per trigger event)', r.sent === 0 && sent.length === 1);

  const OLD = '972503334444';
  wrote(OLD, 30);
  spoke('tev_out', { conv: 901, phone: OLD });
  r = await outbox.deliver();
  check('outside 24 h: not sent', r.notSent === 1 && sent.length === 1, JSON.stringify(r));
  check('…the row says why', /24 hours/.test((rowFor('tev_out') || {}).handle_error || ''));
  const err1 = recorded.find(x => x.ctx.code === 'whatsapp_trigger_not_sent');
  check('…one whatsapp_trigger_not_sent with the agent and the conversation', recorded.length === 1 && err1 && err1.ctx.conversationId === 901 && err1.ctx.agentSlug === 'lybi-for-ido-ongoing' && err1.ctx.area === 'whatsapp');
  r = await outbox.deliver();
  check('…and not again on the next tick (no spam)', r.notSent === 0 && recorded.length === 1);

  const NEVER = '972505556666';
  spoke('tev_never', { conv: 902, phone: NEVER });
  r = await outbox.deliver();
  check('never wrote to us at all: not sent', r.notSent === 1 && sent.length === 1);

  wrote(IDO, 1);
  spoke('tev_moved', { conv: 903, agent: 'agent_other' });
  r = await outbox.deliver();
  check('the number is now another agent\'s: not sent, says so', r.notSent === 1 && /no longer answered by this agent/.test(rowFor('tev_moved').handle_error) && sent.length === 1);

  // #1092: the phone matched to another agent on the number.
  phoneRoutes[`${LYBI}:${IDO}`] = 'agent_other';
  spoke('tev_phone_moved', { conv: 907 });
  r = await outbox.deliver();
  check('the phone is matched to another agent on the number: the number\'s agent\'s trigger is not sent', r.notSent === 1 && /no longer answered by this agent/.test(rowFor('tev_phone_moved').handle_error) && sent.length === 1, JSON.stringify(r));
  spoke('tev_phone_agent', { conv: 908, agent: 'agent_other' });
  r = await outbox.deliver();
  check('…and the matched agent\'s trigger on that phone is sent', r.sent === 1 && sent.length === 2 && sent[1].to === IDO, JSON.stringify(r));
  phoneRoutes = {};
  sent.splice(1);

  spoke('tev_stale', { conv: 904, minutesAgo: 45 });
  r = await outbox.deliver();
  check('an event older than the cutoff is never sent (no backfill)', r.sent === 0 && !rowFor('tev_stale'));

  const long = `${'א'.repeat(3990)} ${'ב'.repeat(500)}`;
  spoke('tev_long', { conv: 905, text: long });
  r = await outbox.deliver();
  const parts = waEvents.filter(w => w.kind === 'sent' && w.payload.triggerEventId === 'tev_long');
  check('a long message goes in parts, each row tied to the trigger event', r.sent === 1 && sent.length === 3 && parts.length === 2 && parts.every(p => p.wamid));
  check('…and every part to the same conversation message (#1100)', parts.every(p => p.message_id === parts[0].message_id && p.message_id));

  sendFails = true;
  spoke('tev_meta', { conv: 906 });
  r = await outbox.deliver();
  sendFails = false;
  check('Meta refuses: counted failed, the row says why', r.failed === 1 && /Re-engagement/.test(rowFor('tev_meta').handle_error || ''));
  check('…whatsapp_trigger_failed recorded with the conversation', recorded.some(x => x.ctx.code === 'whatsapp_trigger_failed' && x.ctx.conversationId === 906));

  tablesMissing = true;
  r = await outbox.deliver();
  tablesMissing = false;
  check('an environment without WhatsApp: skipped quietly', !!r.skipped);

  // ── B. Team phones ─────────────────────────────────────────────────
  console.log('\n── B. team phones (#1077)');
  check('"+972 50-111-2222" → 972501112222', team.normalizePhone('+972 50-111-2222') === IDO);
  check('"050-1112222" (Israeli local) → 972501112222', team.normalizePhone('050-1112222') === IDO);
  check('"00972501112222" → 972501112222', team.normalizePhone('00972501112222') === IDO);
  check('words, too short, too long → refused', !team.normalizePhone('call me') && !team.normalizePhone('12345') && !team.normalizePhone('1234567890123456'));
  check('the command is exact (case and spaces ignored)', team.isResetCommand('#reset') && team.isResetCommand('  #RESET ') && !team.isResetCommand('#reset please') && !team.isResetCommand('reset') && !team.isResetCommand(''));
  const saved = await team.setTeam(['+972 50-111-2222', '0501112222'], { actor: 'shlomi@lybi.ai' });
  check('setTeam saves the list normalized and once', JSON.stringify(saved.phones) === JSON.stringify([IDO]) && saved.updatedBy === 'shlomi@lybi.ai' && saved.command === '#reset');
  check('isTeam: ours / not ours', (await team.isTeam(IDO)) && !(await team.isTeam('972509999999')));
  let threw = null;
  try { await team.setTeam(['0501112222', 'nope']); } catch (e) { threw = e; }
  check('a bad line refuses the whole list (bad_phone), nothing saved', threw && threw.code === 'bad_phone' && JSON.parse(config.get('whatsapp')).teamPhones.length === 1);
  team._resetCache();
  configFails = true;
  check('the DB can\'t be read → not ours (never a reset by accident)', (await team.isTeam(IDO)) === false);
  configFails = false;
  team._resetCache();

  // ── E. Templates outside the 24 hours (#1094) ──────────────────────
  console.log('\n── E. templates when the customer hasn\'t written for over a day (#1094)');
  const templates = require(path.join(ROOT, 'whatsappWebhook/templates.js'));
  const SILENT = '972507770000';
  let refused = null;
  const tryPick = async (items, pnid = LYBI) => { refused = null; try { return await templates.setChoices(pnid, items, { actor: 'noa@lybi.ai' }); } catch (e) { refused = e; return null; } };
  const savedAway = () => (JSON.parse(config.get('whatsapp') || '{}').awayTemplates || {});

  await tryPick(['nope']);
  check('picking a template Meta doesn\'t have: refused (template_not_found), nothing saved', refused && refused.code === 'template_not_found' && !savedAway()[LYBI]);
  await tryPick(['promo_var']);
  check('one with variables: refused (template_needs_params)', refused && refused.code === 'template_needs_params');
  await tryPick(['hello']);
  check('a name in two languages without a language: refused (template_ambiguous)', refused && refused.code === 'template_ambiguous');
  await tryPick(['ido_miss_you'], '999');
  check('a number not in the account: refused (number_not_found)', refused && refused.code === 'number_not_found');
  await tryPick('ido_miss_you');
  check('not a list: refused (templates_required)', refused && refused.code === 'templates_required');

  const picked = await tryPick(['ido_miss_you', { name: 'ido_long_time', language: 'he' }, 'ido_miss_you']);
  check('picking two PENDING templates is allowed (kept in order, once each)', picked && picked.templates.map(t => t.name).join(',') === 'ido_miss_you,ido_long_time' && picked.templates.every(t => t.status === 'PENDING' && t.language === 'he'), JSON.stringify(picked || refused));
  check('…stored next to the team phones, which are kept', JSON.parse(config.get('whatsapp')).teamPhones.length === 1 && savedAway()[LYBI].templates.length === 2 && savedAway()[LYBI].updatedBy === 'noa@lybi.ai');
  await team.setTeam(['0501112222'], { actor: 'shlomi@lybi.ai' });
  check('…and saving the team phones keeps the templates', savedAway()[LYBI] && savedAway()[LYBI].templates.length === 2);
  const v = await templates.view();
  check('the view: every template with Meta\'s status, and the number\'s picks with theirs', v.list.length === 5 && v.list.find(t => t.name === 'promo_var').needsParams && v.choices[LYBI].templates.every(t => t.status === 'PENDING') && !v.metaError);

  // Pending at Meta: nothing goes out, the error center says why.
  wrote(SILENT, 30);
  spoke('tev_t_pending', { conv: 950, phone: SILENT });
  const sentBefore = sent.length;
  const errBefore = recorded.length;
  r = await outbox.deliver();
  check('outside 24 h, picked templates still PENDING: nothing sent to Meta', r.failed === 1 && sent.length === sentBefore, JSON.stringify(r));
  const pendErr = recorded.slice(errBefore).find(x => x.ctx.code === 'whatsapp_trigger_failed');
  check('…whatsapp_trigger_failed names the templates and their status', pendErr && pendErr.ctx.conversationId === 950 && /PENDING/.test(pendErr.err.message) && pendErr.ctx.detail.templates.length === 2);
  check('…the row says why', /none of the number's templates is approved/.test(rowFor('tev_t_pending').handle_error || ''));

  // Meta approves both.
  TEMPLATES[0].status = 'APPROVED';
  TEMPLATES[1].status = 'APPROVED';
  templates._resetCache();
  spoke('tev_t1', { conv: 950, phone: SILENT });
  r = await outbox.deliver();
  const out1 = sent[sent.length - 1];
  check('approved: a template goes instead of the trigger text', r.template === 1 && sent.length === sentBefore + 1 && out1.to === SILENT && out1.template && !out1.text, JSON.stringify(r));
  check('…the first picked one, in its language, from the number', out1.template.name === 'ido_miss_you' && out1.template.language.code === 'he' && out1.url.includes(`/${LYBI}/messages`));
  const row1 = rowFor('tev_t1');
  check('…its row: the wamid, which template, the template\'s words, no error', row1.wamid && row1.payload.template.name === 'ido_miss_you' && row1.text === TEMPLATES[0].components[0].text && !row1.handle_error);

  const errAfterSend = recorded.length;
  spoke('tev_t2', { conv: 950, phone: SILENT });
  r = await outbox.deliver();
  check('the next review while still silent: waiting — nothing sent', r.waiting === 1 && sent.length === sentBefore + 1, JSON.stringify(r));
  check('…the row says a template already went out', /already went out/.test(rowFor('tev_t2').handle_error || ''));
  check('…and it is not an error', recorded.length === errAfterSend);

  // They wrote after the template, then went silent again for over a day → the NEXT template.
  row1.occurredAt = NOW - 40 * 3600 * 1000;
  wrote(SILENT, 30);
  spoke('tev_t3', { conv: 950, phone: SILENT });
  r = await outbox.deliver();
  check('silent again after replying: the next picked template (rotation)', r.template === 1 && sent[sent.length - 1].template.name === 'ido_long_time', JSON.stringify(r));
  rowFor('tev_t3').occurredAt = NOW - 39 * 3600 * 1000;
  wrote(SILENT, 29);
  spoke('tev_t4', { conv: 950, phone: SILENT });
  r = await outbox.deliver();
  check('…and round again to the first', r.template === 1 && sent[sent.length - 1].template.name === 'ido_miss_you');

  wrote(SILENT, 0.5);
  spoke('tev_t5', { conv: 950, phone: SILENT, text: 'הסקירה של הבוקר' });
  r = await outbox.deliver();
  check('they wrote within the day: the review goes as text, as before', r.sent === 1 && sent[sent.length - 1].text.includes('הסקירה של הבוקר') && !sent[sent.length - 1].template);

  // Meta refuses the template: failed, recorded, and the next trigger may try again.
  const OTHER = '972507771111';
  wrote(OTHER, 50);
  templateFails = true;
  spoke('tev_t6', { conv: 951, phone: OTHER });
  const sentAtRefusal = sent.length;
  r = await outbox.deliver();
  templateFails = false;
  check('Meta refuses the template: failed, whatsapp_trigger_failed with the template', r.failed === 1 && sent.length === sentAtRefusal && recorded.some(x => x.ctx.code === 'whatsapp_trigger_failed' && x.ctx.conversationId === 951 && x.ctx.detail.template && x.ctx.detail.template.name === 'ido_miss_you'));
  check('…the row keeps Meta\'s words', /does not exist in the translation/.test(rowFor('tev_t6').handle_error || ''));
  spoke('tev_t7', { conv: 951, phone: OTHER });
  r = await outbox.deliver();
  check('…nothing went out, so the next trigger sends one (not "waiting")', r.template === 1 && sent[sent.length - 1].to === OTHER);

  // Meta's template list can't be read.
  const THIRD = '972507772222';
  wrote(THIRD, 26);
  templates._resetCache();
  templatesDown = true;
  spoke('tev_t8', { conv: 952, phone: THIRD });
  r = await outbox.deliver();
  templatesDown = false;
  check('Meta\'s template list unreachable: failed and recorded, nothing sent', r.failed === 1 && /could not read the templates/.test(rowFor('tev_t8').handle_error || '') && recorded.some(x => x.ctx.code === 'whatsapp_trigger_failed' && x.ctx.conversationId === 952));

  // A template deleted at Meta, and clearing the picks.
  TEMPLATES.splice(0, 2);
  templates._resetCache();
  const gone = await templates.view();
  check('a picked template deleted at Meta shows as MISSING', gone.choices[LYBI].templates.every(t => t.status === 'MISSING'));
  const cleared = await tryPick([]);
  check('an empty list clears the number\'s picks', cleared && cleared.templates.length === 0 && savedAway()[LYBI].templates.length === 0);
  const FOURTH = '972507773333';
  wrote(FOURTH, 30);
  spoke('tev_t9', { conv: 953, phone: FOURTH });
  r = await outbox.deliver();
  check('none picked: not sent and whatsapp_trigger_not_sent, as before #1094', r.notSent === 1 && recorded.some(x => x.ctx.code === 'whatsapp_trigger_not_sent' && x.ctx.conversationId === 953) && /no template is picked/.test(rowFor('tev_t9').handle_error || ''));

  // ── C. "#reset" in the replier ─────────────────────────────────────
  console.log('\n── C. the reset command on WhatsApp (#1077)');
  const turns = [];
  const resets = [];
  stub('whatsappWebhook/agentTurn.js', {
    answer: async a => { turns.push(a); await a.onReply('תשובה רגילה', 77); return { conversationId: 77, replies: ['תשובה רגילה'], blocked: false }; },
    reset: async a => { resets.push(a); return { conversationId: 1234 }; },
  });
  stub('whatsappWebhook/numbers.js', { agentFor: async pnid => connected[pnid] || null });
  const replier = require(path.join(ROOT, 'whatsappWebhook/replier.js'));
  const msg = (id, from, text) => ({ id, kind: 'message', wamid: `wamid.${id}`, from_phone: from, phone_number_id: LYBI, display_phone: '+972 55-988-0607', msg_type: 'text', text, occurred: Math.floor(NOW / 1000) });
  waEvents.push({ id: 'r1', kind: 'message' });
  const before = sent.length;
  let res = await replier.handleNew([msg('r1', IDO, '#reset')]);
  check('from a team phone: a fresh conversation, no agent turn', resets.length === 1 && resets[0].phone === IDO && resets[0].agentId === 'agent21' && turns.length === 0);
  check('…a short confirmation goes back (only to the team)', sent.length === before + 1 && sent[sent.length - 1].text === replier.RESET_REPLY && res[0].handledBy === 'team-reset');
  check('…the message is marked handled by team-reset on the new conversation', (() => { const e = waEvents.find(x => x.id === 'r1'); return e.handled_by === 'team-reset' && e.conversation_id === 1234; })());
  waEvents.push({ id: 'r2', kind: 'message' });
  res = await replier.handleNew([msg('r2', '972507778888', '#reset')]);
  check('from anyone else: an ordinary message to the agent, no reset', resets.length === 1 && turns.length === 1 && turns[0].text === '#reset' && res[0].handledBy === 'agent');
  waEvents.push({ id: 'r3', kind: 'message' });
  await replier.handleNew([msg('r3', IDO, 'מה שלומך? #reset')]);
  check('a team phone writing the word inside a sentence: an ordinary message', resets.length === 1 && turns.length === 2);
  check('the agent never sees the command in its prompt (the reply text is fixed, not the model\'s)', !/#reset/.test(replier.RESET_REPLY));

  // ── D. agentTurn: born real; reset = a new conversation ────────────
  console.log('\n── D. WhatsApp conversations are REAL (#1086); reset makes a new one');
  delete require.cache[require.resolve(path.join(ROOT, 'whatsappWebhook/agentTurn.js'))];
  const merges = [];
  stub('builder/runtime/conversationMeta.js', { mergeMetadata: patch => { merges.push(patch); return { merged: patch }; } });
  stub('access/internal.js', { headersFor: async () => ({}) });
  let existing = [{ id: 700 }];
  const updates = [];
  const chain = result => { const c = { from: () => c, where: () => c, orderBy: () => c, limit: async () => result() }; return c; };
  fakeDb.getDrizzle = () => ({
    select: () => chain(() => existing),
    update: () => ({ set: v => ({ where: async () => { updates.push(v); } }) }),
  });
  let made = 800;
  const posts = [];
  globalThis.fetch = async (url, init = {}) => {
    posts.push({ url: String(url), body: JSON.parse(init.body || '{}') });
    return { ok: true, status: 200, json: async () => ({ conversationId: ++made }) };
  };
  const agentTurn = require(path.join(ROOT, 'whatsappWebhook/agentTurn.js'));
  const { conversationFor } = agentTurn._internals;
  const user = { id: 5, externalId: `wa_${IDO}` };
  let c = await conversationFor({ user, phone: IDO, phoneNumberId: LYBI, slug: 'lybi-for-ido-ongoing' });
  check('an ongoing conversation is reused (nothing created)', c.id === 700 && !c.created && posts.length === 0);
  existing = [];
  c = await conversationFor({ user, phone: IDO, phoneNumberId: LYBI, slug: 'lybi-for-ido-ongoing' });
  const m = merges[merges.length - 1];
  check('a new one is started through the customer chat (source live)', c.created && c.id === 801 && posts[0].body.source === 'live' && posts[0].body.ownerUserId === `wa_${IDO}`);
  check('…and born REAL, with its channel and phone', m && m.audience === 'real' && m.whatsapp.phone === IDO && m.whatsapp.phoneNumberId === LYBI && updates[updates.length - 1].channel === 'whatsapp');
  existing = [{ id: 700 }];
  c = await conversationFor({ user, phone: IDO, phoneNumberId: LYBI, slug: 'lybi-for-ido-ongoing', fresh: true });
  check('fresh (the reset): a new conversation even though one exists — also real', c.created && c.id === 802 && merges[merges.length - 1].audience === 'real');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
