#!/usr/bin/env node
/**
 * WhatsApp webhook (#1037) — offline battery. No database, no Meta, no env file.
 *
 *   node scripts/test-whatsapp-webhook.js
 *
 * The real router (whatsappWebhook/route.js) on a local express app, mounted
 * like server.js does (before a JSON body parser), over an in-memory stand-in
 * for whatsapp_events. Checks Meta's verify call, the signature lock, what is
 * stored from a real-shaped delivery, re-sends, failures, and the doors in
 * access/manifest.js.
 */
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const express = require('express');

const ROOT = path.join(__dirname, '..');
let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra ? ` — ${extra}` : ''}`);
}

// ── In-memory whatsapp_events + error center ─────────────────────────
const table = [];
let dbDown = false;
const recorded = [];
function stub(rel, exports) {
  const p = require.resolve(path.join(ROOT, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub('services/db.pg.js', {
  async query(sql, params) {
    if (dbDown) { const e = new Error('relation "whatsapp_events" does not exist'); e.code = '42P01'; throw e; }
    if (/^\s*INSERT INTO whatsapp_events/.test(sql)) {
      const [id, kind, wamid, status, pnid, disp, waba, from, to, name, type, text, occurred, payload] = params;
      if (wamid && table.some(r => r.kind === kind && r.wamid === wamid && (r.status || '') === (status || ''))) return { rowCount: 0, rows: [] };
      table.push({
        id, kind, wamid, status, phone_number_id: pnid, display_phone: disp, waba_id: waba, from_phone: from,
        to_phone: to, contact_name: name, msg_type: type, text, occurred_at: occurred === null ? null : new Date(occurred * 1000),
        received_at: new Date(Date.now() + table.length), payload: JSON.parse(payload),
        agent_id: null, conversation_id: null, handled_at: null, handle_error: null,
      });
      return { rowCount: 1, rows: [] };
    }
    if (/^\s*SELECT \* FROM whatsapp_events/.test(sql)) {
      let rows = [...table];
      if (/kind = \$1/.test(sql)) rows = rows.filter(r => r.kind === params[0]);
      rows.sort((a, b) => b.received_at - a.received_at);
      return { rows: rows.slice(0, params[params.length - 1]) };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  },
});
stub('builder/services/errorCenter.js', { record: (err, ctx) => recorded.push({ err, ctx }) });
// The answering is its own battery (test-whatsapp-numbers.js); here: what it is handed, and when.
const handed = [];
stub('whatsappWebhook/replier.js', { handleNew: async rows => { handed.push(rows); return []; } });
const settle = () => new Promise(r => setTimeout(r, 20));

const SECRET = 'test-app-secret';
const TOKEN = 'test-verify-token';
process.env.WHATSAPP_APP_SECRET = SECRET;
process.env.WHATSAPP_VERIFY_TOKEN = TOKEN;

const app = express();
app.use('/api/whatsapp', require(path.join(ROOT, 'whatsappWebhook/route.js')));
app.use(express.json());
app.post('/other', (req, res) => res.json({ got: req.body }));

function call(server, method, url, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: data }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}
const sign = (raw, secret = SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
const post = (server, raw, sig = sign(raw)) => call(server, 'POST', '/api/whatsapp/webhook', {
  body: raw, headers: { 'content-type': 'application/json', ...(sig ? { 'x-hub-signature-256': sig } : {}) },
});

// A delivery shaped like Meta's: a text, a button reply, an image with caption,
// a delivered status for a message we sent.
const ts = Math.floor(Date.UTC(2026, 11, 16, 9, 30) / 1000);
const delivery = {
  object: 'whatsapp_business_account',
  entry: [{
    id: '111222333',
    changes: [{
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '972500000000', phone_number_id: '555666' },
        contacts: [{ profile: { name: 'Dana' }, wa_id: '972541112222' }],
        messages: [
          { from: '972541112222', id: 'wamid.TEXT1', timestamp: String(ts), type: 'text', text: { body: 'שלום, יש לי שאלה' } },
          { from: '972541112222', id: 'wamid.BTN1', timestamp: String(ts + 5), type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'כן' } } },
          { from: '972541112222', id: 'wamid.IMG1', timestamp: String(ts + 9), type: 'image', image: { id: 'm1', mime_type: 'image/jpeg', caption: 'צילום מסך' } },
        ],
      },
    }, {
      field: 'messages',
      value: {
        metadata: { display_phone_number: '972500000000', phone_number_id: '555666' },
        statuses: [{ id: 'wamid.OUT1', status: 'delivered', timestamp: String(ts + 20), recipient_id: '972541112222' }],
      },
    }],
  }],
};

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try {
    // ── Meta's verify call ──────────────────────────────────────────
    let r = await call(server, 'GET', `/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${TOKEN}&hub.challenge=12345`);
    check('verify: right token → 200 with the challenge', r.status === 200 && r.text === '12345', `${r.status} ${r.text}`);
    r = await call(server, 'GET', '/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=12345');
    check('verify: wrong token → 403', r.status === 403);
    r = await call(server, 'GET', `/api/whatsapp/webhook?hub.mode=unsubscribe&hub.verify_token=${TOKEN}&hub.challenge=1`);
    check('verify: mode other than subscribe → 403', r.status === 403);
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    r = await call(server, 'GET', '/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=&hub.challenge=1');
    check('verify: no token set on the server → 403 (fails closed)', r.status === 403);
    process.env.WHATSAPP_VERIFY_TOKEN = TOKEN;

    // ── The signature lock ──────────────────────────────────────────
    const raw = JSON.stringify(delivery);
    r = await post(server, raw, null);
    check('POST without a signature → 401, nothing stored', r.status === 401 && table.length === 0);
    r = await post(server, raw, sign(raw, 'someone-else'));
    check('POST signed with another secret → 401, nothing stored', r.status === 401 && table.length === 0);
    r = await post(server, raw.replace('שלום', 'שלוםX'), sign(raw));
    check('POST whose body changed after signing → 401', r.status === 401 && table.length === 0);
    delete process.env.WHATSAPP_APP_SECRET;
    r = await post(server, raw);
    check('POST with no app secret on the server → 503 (fails closed)', r.status === 503 && table.length === 0);
    process.env.WHATSAPP_APP_SECRET = SECRET;

    // ── A real-shaped delivery ──────────────────────────────────────
    r = await post(server, raw);
    check('signed delivery → 200', r.status === 200, `${r.status}`);
    check('4 events stored (3 messages + 1 status)', table.length === 4, `${table.length}`);
    const text = table.find(e => e.wamid === 'wamid.TEXT1');
    check('text message: sender, name, type, words, wamid, our number', text && text.from_phone === '972541112222' && text.contact_name === 'Dana'
      && text.msg_type === 'text' && text.text === 'שלום, יש לי שאלה' && text.phone_number_id === '555666' && text.waba_id === '111222333');
    check('text message: Meta\'s time kept', text && text.occurred_at.toISOString() === '2026-12-16T09:30:00.000Z');
    check('text message: payload kept as Meta sent it (+ the contact)', text && text.payload.text.body === 'שלום, יש לי שאלה' && text.payload._contact.profile.name === 'Dana');
    check('button reply: its title is the text', table.find(e => e.wamid === 'wamid.BTN1').text === 'כן');
    check('image: its caption is the text', table.find(e => e.wamid === 'wamid.IMG1').text === 'צילום מסך');
    const st = table.find(e => e.kind === 'status');
    check('status: wamid, status, recipient', st && st.wamid === 'wamid.OUT1' && st.status === 'delivered' && st.to_phone === '972541112222' && st.from_phone === null);
    check('nobody answered yet: answering columns empty', table.every(e => e.agent_id === null && e.handled_at === null));
    await settle();
    check('after the 200: the 4 new rows are handed to the replier, with their ids', handed.length === 1 && handed[0].length === 4 && handed[0].every(r => r.id && table.some(t => t.id === r.id)));

    r = await post(server, raw);
    check('Meta re-sends the same delivery → 200, nothing doubled', r.status === 200 && table.length === 4);
    await settle();
    check('a re-send hands nothing to the replier (never answered twice)', handed.length === 1);

    const read = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '111222333', changes: [{ field: 'messages', value: { statuses: [{ id: 'wamid.OUT1', status: 'read', timestamp: String(ts + 60), recipient_id: '972541112222' }] } }] }] });
    r = await post(server, read);
    check('a later status of the same message (read) is a new row', r.status === 200 && table.length === 5);

    r = await post(server, JSON.stringify({ object: 'page', entry: [] }));
    check('a signed body that is not WhatsApp\'s → 200, nothing stored', r.status === 200 && table.length === 5);
    r = await post(server, 'not json');
    check('a signed body that is not JSON → 400', r.status === 400);

    // ── Failure: not stored → not 200, so Meta re-sends ─────────────
    dbDown = true;
    const fresh = JSON.stringify({ ...delivery, entry: [{ ...delivery.entry[0], changes: [{ field: 'messages', value: { messages: [{ from: '1', id: 'wamid.NEW', timestamp: String(ts), type: 'text', text: { body: 'x' } }] } }] }] });
    r = await post(server, fresh);
    check('storing fails → 500 (Meta re-sends)', r.status === 500);
    await settle();
    check('storing fails → nothing handed to the replier', handed.length === 2);
    check('storing fails → recorded in the error center (whatsapp / whatsapp_webhook_failed)',
      recorded.length === 1 && recorded[0].ctx.area === 'whatsapp' && recorded[0].ctx.code === 'whatsapp_webhook_failed');
    r = await call(server, 'GET', '/api/whatsapp/events');
    check('events before migration 082 → 503 with a clear message', r.status === 503 && /082/.test(r.text));
    dbDown = false;

    // ── Reading them back ───────────────────────────────────────────
    r = await call(server, 'GET', '/api/whatsapp/events?kind=message');
    const list = JSON.parse(r.text).events;
    check('GET /events?kind=message → the 3 messages, newest first', r.status === 200 && list.length === 3 && list[0].id === table[2].id);
    check('an event reads back with its fields', list.some(e => e.from === '972541112222' && e.contactName === 'Dana' && e.type === 'text' && e.occurredAt === '2026-12-16T09:30:00.000Z'));
    r = await call(server, 'GET', '/api/whatsapp/events?kind=bogus');
    check('GET /events with an unknown kind → 400', r.status === 400);

    // ── The rest of the server is untouched ─────────────────────────
    r = await call(server, 'POST', '/other', { body: JSON.stringify({ a: 1 }), headers: { 'content-type': 'application/json' } });
    check('other JSON routes still get their parsed body', r.status === 200 && JSON.parse(r.text).got.a === 1);

    // ── Doors (access/manifest.js) ──────────────────────────────────
    const { ruleFor } = require(path.join(ROOT, 'access/manifest.js'));
    check('door: GET /api/whatsapp/webhook is public', ruleFor('GET', '/api/whatsapp/webhook').access === 'public');
    check('door: POST /api/whatsapp/webhook is public', ruleFor('POST', '/api/whatsapp/webhook').access === 'public');
    check('door: GET /api/whatsapp/events is staff', ruleFor('GET', '/api/whatsapp/events').access === 'staff');
    check('door: the old /webhook stays hidden', ruleFor('POST', '/webhook').access === 'hidden');
  } finally {
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
