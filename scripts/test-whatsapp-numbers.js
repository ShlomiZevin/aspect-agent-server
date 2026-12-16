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
let tablesMissing = false;

function query(sql, params = []) {
  if (tablesMissing && /whatsapp_numbers|whatsapp_number_changes/.test(sql)) {
    const e = new Error('relation does not exist'); e.code = '42P01'; throw e;
  }
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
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
    const [id, wamid, pnid, display, to, text, payload, replyTo, handledBy, agentId, convId] = params;
    events.push({ id, kind: 'sent', wamid, phone_number_id: pnid, display_phone: display, to_phone: to, text, payload: JSON.parse(payload), reply_to: replyTo, handled_by: handledBy, agent_id: agentId, conversation_id: convId });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE whatsapp_events SET handled_at = now()')) {
    const [id, by, agentId, convId, error] = params;
    const e = events.find(x => x.id === id);
    if (e) Object.assign(e, { handled_at: new Date(), handled_by: by, agent_id: agentId, conversation_id: convId, handle_error: error });
    return { rows: [], rowCount: e ? 1 : 0 };
  }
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
const META_NUMBERS = [
  { id: '1439147602626178', display_phone_number: '+972 55-988-0607', verified_name: 'Lybi', quality_rating: 'GREEN', messaging_limit_tier: 'TIER_250', status: 'CONNECTED' },
  { id: '2000', display_phone_number: '+972 55-401-7623', verified_name: 'Lybi Service', quality_rating: 'UNKNOWN', status: 'CONNECTED' },
];
globalThis.fetch = async (url, init = {}) => {
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  if (metaDown) throw new TypeError('fetch failed');
  if (/\/phone_numbers\?/.test(url)) return json(200, { data: META_NUMBERS });
  if (/\/messages$/.test(url) && init.method === 'POST') {
    if (sendFails) return json(400, { error: { message: 'Recipient not in allowed list', code: 131030 } });
    const body = JSON.parse(init.body);
    sentToMeta.push({ url, body, auth: init.headers.Authorization });
    return json(200, { messages: [{ id: `wamid.OUT${sentToMeta.length}` }] });
  }
  return json(404, { error: { message: 'unknown' } });
};
process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
process.env.WHATSAPP_WABA_ID = '1177688877535155';

const numbers = require(path.join(ROOT, 'whatsappWebhook/numbers.js'));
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

  await numbers.connect(LYBI, { agentSlug: 'advisor' }, { via: 'manage' });
  events.push(msg('in3', 'text'));
  res = await replier.handleNew([events[events.length - 1]]);
  check('a number with an agent: no default reply is sent', sentToMeta.length === 1 && res[0].handledBy === 'agent');
  check('…and the message says which agent has it', events.find(x => x.id === 'in3').agent_id === 'ag1');
  await numbers.disconnect(LYBI, { via: 'manage', confirm: true });

  sendFails = true;
  events.push(msg('in4', 'text'));
  const before = recorded.length;
  res = await replier.handleNew([events[events.length - 1]]);
  check('Meta refuses the reply: never throws, error on the message', res[0].failed && /Recipient not in allowed list/.test(events.find(x => x.id === 'in4').handle_error));
  check('Meta refuses the reply: recorded in the error center (whatsapp_reply_failed)', recorded.length === before + 1 && recorded[recorded.length - 1].ctx.code === 'whatsapp_reply_failed');
  sendFails = false;

  // ── C. the management center's doors ──────────────────────────────
  // manageRoute.js needs its session; mount only the WhatsApp handlers by
  // stubbing what it requires before the WhatsApp section.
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
  } finally {
    server.close();
  }
}
