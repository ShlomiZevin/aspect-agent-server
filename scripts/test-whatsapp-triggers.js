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
    const [id, pnid, to, text, payload, agentId, convId] = params;
    waEvents.push({ id, kind: 'sent', wamid: null, phone_number_id: pnid, to_phone: to, text, payload: JSON.parse(payload), handled_by: 'trigger', agent_id: agentId, conversation_id: convId, handled_at: null, handle_error: null });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE whatsapp_events SET wamid = COALESCE($2, wamid)')) {
    const [id, wamid, text, payload, error] = params;
    const e = waEvents.find(x => x.id === id);
    if (e) Object.assign(e, { wamid: wamid || e.wamid, text: text || e.text, payload: { ...e.payload, ...JSON.parse(payload) }, handled_at: new Date(), handle_error: error });
    return { rows: [], rowCount: e ? 1 : 0 };
  }
  if (s.startsWith('INSERT INTO whatsapp_events (id, kind, wamid, phone_number_id, display_phone, to_phone, msg_type, text, occurred_at, payload, reply_to')) {
    const [id, wamid, pnid, display, to, text, payload, replyTo, handledBy, agentId, convId] = params;
    waEvents.push({ id, kind: 'sent', wamid, phone_number_id: pnid, to_phone: to, text, payload: JSON.parse(payload), reply_to: replyTo, handled_by: handledBy, agent_id: agentId, conversation_id: convId });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE whatsapp_events SET handled_at = now()')) {
    const [id, by, agentId, convId, error] = params;
    const e = waEvents.find(x => x.id === id);
    if (e) Object.assign(e, { handled_at: new Date(), handled_by: by, agent_id: agentId, conversation_id: convId, handle_error: error });
    return { rows: [], rowCount: e ? 1 : 0 };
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
globalThis.fetch = async (url, init = {}) => {
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  if (/\/messages$/.test(url) && init.method === 'POST') {
    const body = JSON.parse(init.body);
    if (body.status === 'read') return json(200, { success: true });
    if (sendFails) return json(400, { error: { message: 'Re-engagement message', code: 131047 } });
    sent.push({ url, to: body.to, text: body.text.body });
    return json(200, { messages: [{ id: `wamid.T${sent.length}` }] });
  }
  return json(404, { error: { message: 'unknown' } });
};
process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';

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
  check('the number is now another agent\'s: not sent, says so', r.notSent === 1 && /no longer connected/.test(rowFor('tev_moved').handle_error) && sent.length === 1);

  spoke('tev_stale', { conv: 904, minutesAgo: 45 });
  r = await outbox.deliver();
  check('an event older than the cutoff is never sent (no backfill)', r.sent === 0 && !rowFor('tev_stale'));

  const long = `${'א'.repeat(3990)} ${'ב'.repeat(500)}`;
  spoke('tev_long', { conv: 905, text: long });
  r = await outbox.deliver();
  const parts = waEvents.filter(w => w.kind === 'sent' && w.payload.triggerEventId === 'tev_long');
  check('a long message goes in parts, each row tied to the trigger event', r.sent === 1 && sent.length === 3 && parts.length === 2 && parts.every(p => p.wamid));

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
