#!/usr/bin/env node
/**
 * The access lock in a real browser (#1027, P2 + P3): a built client against
 * the lock's real code (gate, sign-in, links, conversation guard) over
 * in-memory stand-ins. No database, no Google, no model, no network.
 *
 *   VITE_API_URL=http://127.0.0.1:45871 npx vite build --outDir <dist>      (the client)
 *   node scripts/test-access-client.js --dist <dist> [--old-dist <dist of the client before the lock>]
 *                                      [--src <the client's src folder>] [--playwright <folder of the playwright package>] [--shots <folder>]
 *
 * It switches LYBI_ACCESS under the open pages, the way a deploy would:
 * what is on screen must survive, saves must arrive once, in order and in the
 * name of whoever signed in, and a /go tab of a customer that was open before
 * must go on.
 */

const path = require('path');
const fs = require('fs');
const express = require('express');
const { T, USERS, CONVS, install, conv } = require('./lib/accessStandIns');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const DIST = arg('dist');
const OLD = arg('old-dist');
const SHOTS = arg('shots');
const SRC = arg('src'); // the client's src folder: apiFetch on its own
const { chromium } = require(arg('playwright', 'C:/workspace/xplace-auto-bidder/node_modules/playwright'));
const API_PORT = 45871;
if (!DIST || !fs.existsSync(path.join(DIST, 'index.html'))) { console.error('--dist: a built client'); process.exit(1); }

let passed = 0; let failed = 0;
const check = (name, ok, extra = '') => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== '' ? ` — ${extra}` : ''}`);
};
const section = t => console.log(`\n── ${t} ──`);

process.env.PORT = String(API_PORT);
process.env.LYBI_ACCESS = 'on';
install();
const access = require('../access');
const customer = require('../access/customer');
const people = require('../access/people');
const v1Find = require('../access/v1Guard').find;
Object.assign(v1Find, {
  conversation: async x => { const c = v1Convs.get(x); return c ? { id: c.id, userId: 1, externalId: x, kind: 'user', metadata: c.metadata || null } : null; },
  conversationOfMessage: async id => { const e = [...v1Convs].find(([, c]) => c.messages.some(m => m.id === id)); return e ? v1Find.conversation(e[0]) : null; },
  conversationOfFeedback: async () => null,
  hasBuilderConversation: async () => false,
});

// ─── The server ────────────────────────────────────────────────────

const folders = [];
const log = []; // every API call that reached a handler
let failNext = null; // 'down' = the database goes away for the next check
let convId = 100;
const messages = new Map();
const pushes = new Map();
const v1Convs = new Map(); // external id → { id, owner, agent, title, messages }
let v1Id = 5000;

const body = { name: 'Demo', slug: 'helper', spec: '', persona: 'You are kind.', personas: [], defaultCrewId: 'crew_1', fields: [], domains: [], parameters: [], enums: [], snippets: [], cortex: [], tags: [] };
const crewBody = { name: 'Main', description: '', spec: '', addons: [], fields: [] };
const version = (id, b, number = 1) => ({ id, number, createdAt: new Date().toISOString(), body: b });
const project = () => ({
  id: 'project_1', name: 'Demo', spec: '',
  agents: [{
    id: 'agent_1', ...body, versions: [version('ver_a1', body)], activeVersionId: 'ver_a1', viewingVersionId: 'ver_a1', publishedVersionId: null,
    crews: [{ id: 'crew_1', ...crewBody, versions: [version('ver_c1', crewBody)], activeVersionId: 'ver_c1', viewingVersionId: 'ver_c1', publishedVersionId: null }],
  }],
});

function api() {
  const app = express();
  app.use((req, res, next) => {
    res.set({ 'access-control-allow-origin': req.get('origin') || '*', 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': 'Content-Type,X-Super-Admin-Key,Authorization' });
    return req.method === 'OPTIONS' ? res.sendStatus(204) : next();
  });
  const when = mw => (req, res, next) => (access.settings.enabled() ? mw(req, res, next) : next());
  app.use((req, _res, next) => { T.down = failNext === 'down'; if (T.down) people._resetForTests(); next(); });
  app.use(when(access.gate));
  app.use((_req, _res, next) => { T.down = false; next(); });
  app.use('/api/access', access.router);
  app.use(express.json({ limit: '5mb' }));
  app.use(when(access.v1Guard));
  app.use('/api/agents', when(access.runtimeGuard));
  app.use((req, _res, next) => { log.push({ m: req.method, p: req.path, who: req.builderUser ? req.builderUser.email : null, body: req.body, owner: req.ownerRowId }); next(); });

  app.get('/api/models', (_q, r) => r.json({ models: [], providers: [] }));
  app.get('/api/builder/workspaces', (_q, r) => r.json({ workspaces: folders }));
  app.post('/api/builder/workspaces', (q, r) => {
    const w = { id: q.body.id, name: q.body.name, parentId: null, kind: q.body.kind, createdAt: new Date().toISOString() };
    folders.push(w);
    r.json({ workspace: w });
  });
  app.get('/api/builder/projects/list', (_q, r) => r.json({ projects: [{ projectId: 'project_1', projectName: 'Demo', agentId: 'agent_1', agentSlug: 'helper', agentName: 'Demo', workspaceId: null, archivedAt: null, updatedAt: new Date().toISOString() }] }));
  app.get('/api/builder/projects/head', (_q, r) => r.json({ agentId: 'agent_1', activeVersionId: 'ver_a1', number: 1, description: null, crews: [{ id: 'crew_1', activeVersionId: 'ver_c1' }] }));
  app.get('/api/builder/projects', (_q, r) => r.json(project()));
  app.get('/api/builder/environment', (_q, r) => r.json({ id: 'staging', retiredAddons: [] }));
  app.get('/api/builder/spec-files/:id/download', (_q, r) => r.type('text/plain').send('file'));
  app.post('/api/auth/login', async (q, r) => {
    const u = [...USERS.values()].find(x => x.name === q.body.name && x.phone === q.body.phone);
    if (!u) return r.status(401).json({ error: 'invalid_credentials' });
    r.json({ userId: u.externalId, name: u.name, phone: u.phone, ...(access.settings.enabled() ? { token: await customer.issue(u.externalId) } : {}) });
  });
  const chat = { slug: 'acme', name: 'Acme', ready: true, defaultCrewId: 'crew_1', crews: [{ id: 'crew_1', name: 'Main' }], protection: { agentBody: {}, crewBodies: {} } };
  app.get('/api/agents/:slug/chat', (_q, r) => (access.settings.enabled() ? r.json(chat) : r.status(404).type('html').send('Cannot GET')));
  app.post('/api/agents/:slug/conversations', (q, r) => {
    const owner = USERS.get(q.body.ownerUserId) || { id: q.ownerRowId || 999, externalId: q.body.ownerUserId };
    USERS.set(owner.externalId, owner);
    const id = ++convId;
    conv(id, q.body.source === 'live' ? 'live' : 'builder-preview', owner.id);
    messages.set(id, []);
    r.json({ conversationId: id });
  });
  app.get('/api/agents/:slug/conversations', (q, r) => r.json({ conversations: [...CONVS.entries()].filter(([, c]) => c.owner.externalId === q.query.ownerUserId).map(([id]) => ({ id, name: `chat ${id}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), metadata: {} })) }));
  app.get('/api/agents/:slug/conversations/:id/messages', (q, r) => r.json({ messages: messages.get(Number(q.params.id)) || [] }));
  app.post('/api/agents/:slug/conversations/:id/messages', (q, r) => {
    const list = messages.get(Number(q.params.id)) || [];
    messages.set(Number(q.params.id), list);
    const at = new Date().toISOString();
    const uid = 1000 + list.length * 2;
    list.push({ id: uid, role: 'user', content: q.body.userMessage, createdAt: at }, { id: uid + 1, role: 'assistant', content: `You said: ${q.body.userMessage}`, createdAt: at });
    CONVS.get(Number(q.params.id)).conversation.lastMessageAt = new Date();
    r.set('content-type', 'text/event-stream');
    const send = (type, p) => r.write(`data: ${JSON.stringify({ type, ...p })}\n\n`);
    send('conversation', { conversationId: Number(q.params.id), messageId: uid, currentCrewId: null });
    send('addon.token', { instanceId: 't', token: 'You said' });
    send('assistant.message', { messageId: uid + 1, text: `You said: ${q.body.userMessage}` });
    send('done', { totalMs: 1 });
    r.end();
  });
  app.get('/api/agents/:slug/conversations/:id/live', (q, r) => {
    r.set('content-type', 'text/event-stream'); r.write(':ok\n\n'); r.write('data: {"type":"subscribed"}\n\n');
    pushes.set(Number(q.params.id), r);
  });
  // ── The V1 chats ──
  app.post('/api/user/create', (_q, r) => r.json({ userId: `anon_${++v1Id}`, createdAt: new Date().toISOString() }));
  app.get('/api/user/:userId/conversations', (q, r) => r.json({ conversations: [...v1Convs].filter(([, c]) => c.owner === q.params.userId).map(([externalId, c]) => ({ id: c.id, externalId, title: c.title || c.messages[0]?.content || 'New', messageCount: c.messages.length, createdAt: c.at, updatedAt: c.at, channel: 'web', metadata: {} })) }));
  app.delete('/api/user/:userId/conversations', (q, r) => { const mine = [...v1Convs].filter(([, c]) => c.owner === q.params.userId).map(([k]) => k); mine.forEach(k => v1Convs.delete(k)); r.json({ success: true, deletedCount: mine.length, conversationIds: mine }); });
  app.post('/api/user/link-phone', (_q, r) => r.status(404).json({ error: 'phone_not_found' }));
  app.post('/api/finance-assistant/stream', (q, r) => {
    const { conversationId, userId, agentName, message } = q.body;
    if (!v1Convs.has(conversationId)) v1Convs.set(conversationId, { id: ++v1Id, owner: userId, agent: agentName, messages: [], at: new Date().toISOString() });
    const c = v1Convs.get(conversationId);
    const at = new Date().toISOString();
    const mine = { id: ++v1Id, role: 'user', content: message, createdAt: at };
    const reply = { id: ++v1Id, role: 'assistant', content: `V1 says: ${message}`, createdAt: at };
    c.messages.push(mine, reply);
    r.set('content-type', 'text/event-stream');
    const send = x => r.write(`data: ${JSON.stringify(x)}\n\n`);
    send({ type: 'user_message_saved', messageId: mine.id });
    send({ chunk: reply.content });
    send({ type: 'message_saved', messageId: reply.id });
    r.write('data: [DONE]\n\n'); r.write('data: [STREAM_END]\n\n'); r.end();
  });
  app.get('/api/conversation/:id/history', (q, r) => r.json({ conversationId: q.params.id, messages: (v1Convs.get(q.params.id) || { messages: [] }).messages, currentCrewMember: null, metadata: null }));
  app.patch('/api/conversation/:id', (q, r) => { v1Convs.get(q.params.id).title = q.body.title; r.json({}); });
  app.delete('/api/conversation/:id', (q, r) => { v1Convs.delete(q.params.id); r.json({ success: true }); });
  app.post('/api/conversation/:id/duplicate', (q, r) => { const c = v1Convs.get(q.params.id); const externalId = `conv_copy_${++v1Id}`; v1Convs.set(externalId, { ...c, id: ++v1Id, title: q.body.title || 'Copy', messages: c.messages.map(m => ({ ...m, id: ++v1Id })) }); r.json({ success: true, conversation: { id: v1Id, externalId } }); });
  app.delete('/api/conversation/:id/message/:mid', (q, r) => { const c = v1Convs.get(q.params.id); c.messages = c.messages.filter(m => m.id !== Number(q.params.mid)); r.json({ success: true }); });
  app.delete('/api/conversation/:id/messages-from/:mid', (q, r) => { const c = v1Convs.get(q.params.id); c.messages = c.messages.filter(m => m.id < Number(q.params.mid)); r.json({ success: true, deletedCount: 1 }); });
  app.get('/api/conversation/:id/fields', (q, r) => r.json({ conversationId: q.params.id, collectedFields: {}, currentCrewMember: null, fieldDefinitions: [], totalFieldsToCurrentCrew: 0 }));
  app.get('/api/conversation/:id/context', (q, r) => r.json({ conversationId: q.params.id, userLevel: {}, conversationLevel: {} }));
  app.get('/api/agents/:slug/crew', (q, r) => r.json({ agentName: q.params.slug, crew: [] }));
  app.post('/api/agents/:slug/profiler/ask', (_q, r) => r.json({ answer: 'The profiler says so.' }));
  app.get('/api/agents/:slug/prompts', (_q, r) => r.json({ prompts: [], crews: [] }));
  app.get('/api/agents/:slug/feedback/tags/search', (_q, r) => r.json({ tags: [] }));
  app.post('/api/messages/:id/feedback', (_q, r) => r.json({ success: true, feedback: { id: 1 } }));
  app.get('/api/messages/:id/feedback', (_q, r) => r.json({ feedback: null }));
  app.get('/api/auth/signin/config', (_q, r) => r.json({ enabled: false, purpose: 'gate', google: true, password: true, clientId: '' }));
  app.post('/api/chat-attachments', (_q, r) => r.json({ id: 'att1', filename: 'a.csv', kind: 'spreadsheet', sizeBytes: 3, summary: 's' }));
  app.get('/api/admin/data-loader/:schema/status', (_q, r) => r.json({ status: null }));
  // Everything else a page reads: empty, in every shape the Builder knows.
  app.use((req, r) => r.json(/^\/api\/(tasks|assignees|notifications)/.test(req.path) ? [] : { chats: [], messages: [], files: [], steps: [], entries: [], types: [], triggers: [], runs: [], groups: [], conversations: [], panels: [], count: 0, delisted: false }));
  return new Promise(res => { const s = app.listen(API_PORT, '127.0.0.1', () => res(s)); });
}

function site(dir) {
  const app = express();
  app.get('/x/builder', (_q, r) => r.type('html').send('<!doctype html><body></body>'));
  app.use(express.static(dir, { index: false }));
  app.use((_q, r) => r.sendFile(path.join(path.resolve(dir), 'index.html')));
  return new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res({ s, url: `http://127.0.0.1:${s.address().port}` })); });
}

// ─── The browser ───────────────────────────────────────────────────

const ID = {
  noa: JSON.stringify({ email: 'noa@lybi.ai', hd: 'lybi.ai', name: 'Noa', sub: 'n' }),
  hila: JSON.stringify({ email: 'hila@lybi.ai', hd: 'lybi.ai', name: 'Hila', sub: 'h' }),
  wrong: JSON.stringify({ email: 'noa.private@gmail.com', name: 'Noa', sub: 'p' }),
  bank: JSON.stringify({ email: 'manager@bank.co.il', name: 'Manager', sub: 'm' }),
};
const GSI = `window.google={accounts:{id:{initialize(o){this.o=o},renderButton(el){const o=this.o;const b=document.createElement('button');b.type='button';b.className='g';b.textContent='G   Continue with Google';b.style.cssText='width:100%;height:40px;border:1px solid #dadce0;border-radius:20px;background:#fff;color:#3c4043;font:500 14px sans-serif;cursor:pointer';b.onclick=()=>o.callback({credential:window.__gid});el.appendChild(b)}}}};`;

async function context(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.route('**/*', r => {
    const u = r.request().url();
    if (u.startsWith('https://accounts.google.com/gsi/client')) return r.fulfill({ contentType: 'text/javascript', body: GSI });
    if (/^http:\/\/127\.0\.0\.1:/.test(u) || u.startsWith('data:') || u.startsWith('blob:')) return r.continue();
    return r.abort();
  });
  // The board's "what's new" window is not what is tested.
  await ctx.addInitScript(() => { try { localStorage.setItem('aspect_commenter_identity', 'Noa'); } catch { /* */ } });
  return ctx;
}
const as = (page, who) => page.evaluate(id => { window.__gid = id; }, ID[who]);
const overlay = page => page.locator('[data-testid="sign-in-overlay"]');
const shown = (loc, ms = 6000) => loc.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const gone = (loc, ms = 6000) => loc.waitFor({ state: 'hidden', timeout: ms }).then(() => true, () => false);
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
const mode = m => { process.env.LYBI_ACCESS = m; people._resetForTests(); };
async function googleIn(page, who, root = overlay(page)) { await as(page, who); await root.locator('button.g').first().click(); }
const until = async (fn, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise(r => setTimeout(r, 60)); } return false; };

(async () => {
  const say = console.log; console.log = (...a) => { if (!/^\[(mcp|access-report)\]/.test(String(a[0]))) say(...a); };
  const error = console.error; console.error = () => {}; console.warn = () => {};
  T.access.push({ kind: 'domain', value: 'lybi.ai' });
  const server = await api();
  const now = await site(DIST);
  const browser = await chromium.launch();
  try {
    // ── off ──
    section('off: nothing');
    mode('off');
    {
      const ctx = await context(browser); const page = await ctx.newPage();
      const calls = [];
      page.on('request', r => { if (r.url().includes(`:${API_PORT}/`) && r.method() !== 'OPTIONS') calls.push(r); });
      await page.goto(`${now.url}/builder`);
      check('the agents page loads', await shown(page.getByRole('heading', { name: /Your agents/ })));
      await page.waitForTimeout(800);
      const cfg = calls.filter(r => r.url().includes('/api/access/'));
      check('one question to the server, nothing more of the lock', cfg.length === 1 && cfg[0].url().endsWith('/api/access/config'), cfg.map(r => r.url()).join());
      check('no call carries a credential', calls.every(r => !r.headers().authorization));
      check('no "My AI link", no person, no reminder', !(await page.getByText('My AI link').count()) && !(await page.locator('[data-testid="person-menu"],[data-testid="sign-in-reminder"]').count()));
      check('this browser remembers nothing of a lock', await page.evaluate(() => localStorage.getItem('lybi:access-mode')) === null);
      await ctx.close();
    }

    // ── report ──
    section('report: asked nicely');
    mode('report');
    {
      const ctx = await context(browser); const page = await ctx.newPage();
      await page.goto(`${now.url}/builder`);
      const rem = page.locator('[data-testid="sign-in-reminder"]');
      check('everything works without signing in', await shown(page.getByText('Demo').first()));
      check('the reminder shows', await shown(rem));
      await shot(page, 'reminder');
      const before = await page.getByRole('heading', { name: /Your agents/ }).boundingBox();
      const barBox = await rem.boundingBox();
      check('it floats over the bottom, clear of the top bar', barBox.y > 700 && barBox.y + barBox.height <= 900);
      await googleIn(page, 'wrong', rem);
      await page.waitForTimeout(300);
      check('a wrong account in it opens the card, work goes on under it', await shown(overlay(page).getByText(/noa\.private@gmail\.com/)));
      await page.reload(); await shown(rem);
      await rem.getByText('Later').click();
      check('"Later" closes it, and nothing on the page moved', await gone(rem) && JSON.stringify(await page.getByRole('heading', { name: /Your agents/ }).boundingBox()) === JSON.stringify(before));
      await page.reload();
      await page.waitForTimeout(700);
      check('…and it stays quiet today', !(await rem.count()));
      await page.evaluate(() => localStorage.removeItem('lybi:sign-in-later'));
      await page.reload();
      await shown(rem);
      const linkBox = JSON.stringify(await page.getByRole('button', { name: /My AI link/ }).boundingBox());
      await googleIn(page, 'noa', rem);
      await shown(page.locator('[data-testid="person-menu"]'));
      check('signing in moved nothing in the header', JSON.stringify(await page.getByRole('button', { name: /My AI link/ }).boundingBox()) === linkBox, linkBox);
      check('signing in from it: who I am shows, the reminder goes', await gone(rem) && await shown(page.locator('[data-testid="person-menu"]')));
      log.length = 0;
      await page.reload();
      await shown(page.getByText('Demo').first());
      check('from then on every call says who', await until(() => log.some(l => l.p === '/api/builder/workspaces' && l.who === 'noa@lybi.ai')));
      await ctx.close();
    }

    // ── the switch ──
    section('on, under an open page: nothing is lost');
    mode('off');
    {
      const ctx = await context(browser); const page = await ctx.newPage();
      await page.goto(`${now.url}/builder`);
      await shown(page.getByText('Demo').first());
      folders.length = 0; log.length = 0;
      mode('on');
      const create = async name => {
        await page.getByRole('button', { name: /New domain/i }).click();
        await page.locator('input:visible').last().fill(name);
        await page.keyboard.press('Enter');
      };
      await create('First');
      check('the save was not failed: sign-in opens over the page', await shown(overlay(page)));
      await shot(page, 'overlay-signed-out');
      check('a card over the page, not the first screen', await page.locator('[data-first]').count() === 0);
      const card = () => page.locator('[data-testid="sign-in-overlay"] [role=dialog]').boundingBox().then(b => JSON.stringify(b));
      const cardBox = await card();
      check('it has nothing to close it with', await overlay(page).locator('button:not(.g)').count() === 0);
      check('the page is still there behind it', await page.getByRole('heading', { name: /Your agents/ }).count() === 1);
      check('it says the change is kept', await overlay(page).getByText(/Your change is kept/).count() === 1);
      check('nothing reached the server', folders.length === 0);
      const focusInside = await page.evaluate(() => !!document.activeElement?.closest('[data-testid="sign-in-overlay"]'));
      await page.keyboard.type('zzz');
      await page.keyboard.press('Escape');
      check('the keyboard stays in it, and Esc does not close it', focusInside && await overlay(page).count() === 1);
      const asked = page.waitForEvent('dialog', { timeout: 3000 }).then(d => { const t = d.type(); void d.dismiss(); return t; }, () => null);
      void page.close({ runBeforeUnload: true }).catch(() => {});
      check('closing the tab now asks first', await asked === 'beforeunload');

      await googleIn(page, 'wrong');
      check('a wrong account: named, the change still waits', await shown(overlay(page).getByText(/noa\.private@gmail\.com/)) && folders.length === 0);
      await shot(page, 'overlay-wrong-account');
      check('…the card is the same size and place', await card() === cardBox, `${cardBox} → ${await card()}`);
      await page.waitForTimeout(400);
      check('…and the message stays', await overlay(page).getByText(/noa\.private@gmail\.com/).count() === 1);
      await googleIn(page, 'bank');
      check('a bank manager: told which account it is', await shown(overlay(page).getByText(/management center/)) && folders.length === 0);
      check('…and is not left signed in here', await page.evaluate(() => localStorage.getItem('lybi_manage_token')) === null);
      await shot(page, 'overlay-manage-only');
      await googleIn(page, 'noa');
      check('the right account: the window closes by itself', await gone(overlay(page)));
      check('the save went out once, in the name of who signed in', await until(() => folders.length === 1) && folders[0].name === 'First' && log.filter(l => l.m === 'POST' && l.p === '/api/builder/workspaces').length === 1 && log.find(l => l.m === 'POST' && l.p === '/api/builder/workspaces').who === 'noa@lybi.ai');
      check('…and shows on the page', await shown(page.getByText('First').first()));

      section('order, the server unavailable, another tab, signing out');
      folders.length = 0;
      T.people.get('noa@lybi.ai').sessions_valid_after = new Date(Date.now() + 1000); people._resetForTests();
      await create('One');
      check('a session ended elsewhere: sign-in opens', await shown(overlay(page)));
      T.people.get('noa@lybi.ai').sessions_valid_after = null; people._resetForTests();
      const tab = await ctx.newPage();
      await tab.goto(`${now.url}/builder`);
      await shown(tab.getByText('Demo').first());
      await tab.evaluate(() => { const t = localStorage.getItem('lybi_manage_token'); localStorage.removeItem('lybi_manage_token'); localStorage.setItem('lybi_manage_token', t); });
      check('signed in in another tab: this one goes on by itself', await gone(overlay(page)) && await until(() => folders.length === 1 && folders[0].name === 'One'));
      await tab.close();

      folders.length = 0;
      failNext = 'down';
      await create('While down');
      await page.waitForTimeout(900);
      check('the database is down: no sign-in is asked for, the save waits', await overlay(page).count() === 0 && folders.length === 0);
      const same = JSON.parse(cardBox);
      check('it lasts: the same card says so, and that the change is kept', await shown(overlay(page).getByText(/isn.t answering/), 8000) && await overlay(page).getByText(/Your change is kept and will be saved/).count() === 1 && await overlay(page).locator('button').count() === 0);
      { const b = JSON.parse(await card()); check('…in the same size and place', b.width === same.width && Math.abs(b.height - same.height) <= 2 && Math.abs(b.y - same.y) <= 1, `${cardBox} → ${JSON.stringify(b)}`); }
      await shot(page, 'overlay-not-answering');
      failNext = null;
      check('…and goes out by itself when it is back', await until(() => folders.length === 1 && folders[0].name === 'While down', 20000) && await gone(overlay(page)));

      folders.length = 0;
      await page.locator('[data-testid="person-menu"]').click();
      await shot(page, 'person-menu');
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      check('signing out: the page stays, sign-in over it', await shown(overlay(page)) && await page.getByRole('heading', { name: /Your agents/ }).count() === 1);
      check('…and the token is gone', await page.evaluate(() => localStorage.getItem('lybi_manage_token')) === null);
      await googleIn(page, 'hila');
      check('someone else signs in: their name from now on', await gone(overlay(page)));
      log.length = 0;
      await create('Hers');
      check('…on the next save', await until(() => log.some(l => l.m === 'POST' && l.p === '/api/builder/workspaces' && l.who === 'hila@lybi.ai')));
      await ctx.close();
    }

    // ── an unsaved edit in the Builder itself ──
    section('a save in the Builder, the lock turned on under it, the page closed anyway');
    {
      const ctx = await context(browser); const page = await ctx.newPage();
      page.on('pageerror', e => say('PAGEERROR', e.message));
      mode('report');
      await page.goto(`${now.url}/helper/builder`);
      check('the Builder loads', await shown(page.getByText('Setup').first(), 10000));
      await page.evaluate(() => [...document.querySelectorAll('[data-testid="sign-in-reminder"] button')].find(b => b.textContent === 'Later')?.click());
      await shot(page, 'builder');
      await page.getByText('On', { exact: true }).first().click();
      const save = page.getByRole('button', { name: /^Save all$/ }).first();
      check('an edit is waiting to be saved', await until(() => save.isEnabled()));
      log.length = 0;
      mode('on');
      await save.click();
      check('sign-in opens over the Builder', await shown(overlay(page), 8000));
      check('the save is waiting, and it says so', await until(async () => (await overlay(page).getByText(/change.* kept/).count()) === 1));
      check('nothing was written', !log.some(l => l.m === 'PUT' && /\/versions\//.test(l.p)));
      check('the edit is still on the screen', await page.getByText('On', { exact: true }).first().isVisible());
      await shot(page, 'builder-overlay');
      const draft = await page.evaluate(() => ({ unsent: localStorage.getItem('builder:draft-unsent:helper'), has: (localStorage.getItem('builder:draft:helper') || '').includes('"dataProtection":{"enabled":true') }));
      check('and marked on this computer as not sent yet', draft.unsent === '1' && draft.has, JSON.stringify(draft));

      page.on('dialog', d => void d.accept().catch(() => {}));
      await page.goto(`${now.url}/lybi/brain`);
      await page.goto(`${now.url}/helper/builder`);
      check('opened again: sign-in first', await shown(overlay(page), 8000));
      await shot(page, 'first-screen-builder');
      await googleIn(page, 'noa');
      check('signed in: the Builder loads by itself', await gone(overlay(page)) && await shown(page.getByText('Setup').first(), 10000));
      check('the edit is back, as unsaved work', await until(() => page.getByRole('button', { name: /^Save all$/ }).first().isEnabled()) && await page.evaluate(() => (localStorage.getItem('builder:draft:helper') || '').includes('"dataProtection":{"enabled":true')));
      await page.getByRole('button', { name: /^Save all$/ }).first().click();
      check('saving it now: one write, in her name', await until(() => log.filter(l => l.m === 'PUT' && /\/agents\/agent_1\/versions\//.test(l.p)).length === 1) && log.find(l => l.m === 'PUT').who === 'noa@lybi.ai' && log.find(l => l.m === 'PUT').body.body.dataProtection?.enabled === true);
      check('…and the mark is gone', await page.evaluate(() => localStorage.getItem('builder:draft-unsent:helper')) === null);
      await page.getByRole('button', { name: /My AI link/ }).first().click();
      check('"My AI link" is the first thing in "Work with your AI"', await shown(page.locator('[data-testid="my-ai-link"]')));
      await shot(page, 'builder-my-ai-link');
      await ctx.close();
    }

    if (SRC) {
      section('apiFetch itself: order, one call for one read, giving up');
      const esbuild = require(path.join(SRC, '../node_modules/esbuild'));
      const { outputFiles } = await esbuild.build({
        stdin: { contents: "export * from './access/apiFetch'; export * from './access/store'; export { openEventStream } from './access/eventStream';", resolveDir: SRC, loader: 'ts' },
        bundle: true, write: false, format: 'iife', globalName: 'A', define: { 'import.meta.env': JSON.stringify({ VITE_API_URL: `http://127.0.0.1:${API_PORT}` }) }, logLevel: 'silent',
      });
      const ctx = await context(browser); const page = await ctx.newPage();
      await page.goto(`${now.url}/x/builder`);
      await page.addScriptTag({ content: outputFiles[0].text });
      mode('on');
      log.length = 0;
      // The first write's refusal comes back last.
      await page.route(`**/api/builder/w/1`, async r => { if (r.request().method() !== 'OPTIONS' && !r.request().headers().authorization) await new Promise(x => setTimeout(x, 800)); await r.continue(); });
      await page.evaluate(port => {
        const base = `http://127.0.0.1:${port}`;
        window.done = [];
        const go = (n, m) => A.apiFetch(`${base}/api/builder/w/${n}`, { method: m, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ n }) }).then(r => window.done.push(`${n}:${r.status}`));
        go(1, 'PUT'); go(2, 'POST'); go(3, 'DELETE');
        for (let i = 0; i < 5; i++) A.apiFetch(`${base}/api/builder/same`).then(r => r.json()).then(() => window.done.push('same'));
        const ctl = new AbortController();
        A.apiFetch(`${base}/api/builder/aborted`, { signal: ctl.signal }).catch(e => window.done.push(e.name));
        setTimeout(() => ctl.abort(), 300);
      }, API_PORT);
      await page.waitForTimeout(1500);
      const held = await page.evaluate(() => ({ ...A.getAccess() }));
      check('three writes and the reads wait', held.need === 'sign-in' && held.heldWrites === 3, JSON.stringify(held));
      check('a cancelled call stops waiting', await page.evaluate(() => window.done.join()) === 'AbortError');
      await page.evaluate(id => A.signIn(id), ID.noa);
      await until(() => page.evaluate(() => window.done.length >= 9));
      const writes = log.filter(l => /^\/api\/builder\/w\//.test(l.p)).map(l => `${l.m} ${l.p.split('/').pop()}`);
      check('they arrive in the order they were made, once each', writes.join() === 'PUT 1,POST 2,DELETE 3', writes.join());
      check('five identical reads were one call, and all five got the answer', log.filter(l => l.p === '/api/builder/same').length === 1 && await page.evaluate(() => window.done.filter(x => x === 'same').length) === 5);
      check('nothing waits any more', await page.evaluate(() => A.getAccess().heldWrites + A.getAccess().heldReads) === 0);
      // A network that drops while a change waits.
      log.length = 0;
      failNext = 'down';
      await page.evaluate(port => { window.late = null; A.apiFetch(`http://127.0.0.1:${port}/api/builder/w/9`, { method: 'PUT', body: '{}' }).then(r => { window.late = r.status; }); }, API_PORT);
      await page.waitForTimeout(500);
      await page.route(`**/api/builder/w/9`, r => r.abort());
      failNext = null;
      await page.waitForTimeout(2600);
      check('the network drops while a change waits: it is not failed', await page.evaluate(() => window.late) === null && await page.evaluate(() => A.getAccess().heldWrites) === 1);
      await page.unroute(`**/api/builder/w/9`);
      check('…and goes out when the network is back', await until(() => page.evaluate(() => window.late === 200), 12000) && log.filter(l => l.p === '/api/builder/w/9').length === 1);
      check('an ordinary error is an ordinary error', await page.evaluate(async port => { const r = await A.apiFetch(`http://127.0.0.1:${port}/api/agents/acme/conversations/999999/messages`); return r.status; }, API_PORT) === 404);
      await ctx.close();
    }

    // ── my link ──
    section('My AI link');
    {
      mode('on');
      const ctx = await context(browser); const page = await ctx.newPage();
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
      await page.goto(`${now.url}/builder`);
      await shown(overlay(page));
      check('nothing has loaded: the first screen', await page.locator('[data-first="1"]').count() === 1);
      await shot(page, 'first-screen');
      await googleIn(page, 'wrong');
      check('a wrong account there: named, on the same screen', await shown(page.locator('[data-first="1"]').getByText(/noa\.private@gmail\.com/)));
      await shot(page, 'first-screen-wrong');
      await googleIn(page, 'noa');
      await shown(page.getByText('Demo').first());
      await page.getByRole('button', { name: /My AI link/ }).click();
      const box = page.locator('[data-testid="my-ai-link"]');
      const link = async () => ((await box.locator('code').textContent()) || '').trim();
      check('the link is there', await until(async () => /\/builder\/mcp\/k\/lybi_mcp_/.test(await link())));
      await shot(page, 'my-ai-link');
      const first = await link();
      const copyOf = async i => { await box.locator('button', { hasText: 'Copy' }).nth(i).click(); return page.evaluate(() => navigator.clipboard.readText()); };
      check('Copy link copies exactly it', await copyOf(0) === first);
      check('the message for a new chat carries it', (await copyOf(1)).includes(first));
      const open = await copyOf(2);
      check('the message for an open chat says to switch and read again', open.includes(first) && /replaced/.test(open) && /Read it again/.test(open));
      check('it says it is personal', await box.getByText(/Don.t share it/).count() === 1);
      const sizeOf = async () => JSON.stringify(await box.boundingBox());
      const size = await sizeOf();
      await box.getByText(/Get a new link/).click();
      check('asking for a new one first asks, and nothing moves', await box.getByText('Yes, new link').count() === 1 && await sizeOf() === size);
      await box.getByText('Yes, new link').click();
      check('a new link', await until(async () => { const l = await link(); return /lybi_mcp_/.test(l) && l !== first; }));
      check('still nothing moved', await sizeOf() === size);
      await ctx.close();
    }

    // ── customers ──
    const NAMED = 'manual_acme_0501234567_1';
    USERS.set(NAMED, { id: 1, externalId: NAMED, name: 'Ronit', phone: '0501234567' });
    const askAcme = async (page, text) => {
      const box = page.locator('textarea:visible').last();
      await box.fill(text);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(150);
      if ((await box.inputValue().catch(() => '')) === text) await page.keyboard.press('Control+Enter');
      return shown(page.getByText(`You said: ${text}`).last(), 5000);
    };
    const loginGo = async page => {
      const inputs = page.locator('.login-card input');
      await inputs.nth(0).fill('Ronit');
      await inputs.nth(1).fill('0501234567');
      await page.locator('.login-btn').click();
      return shown(page.locator('textarea:visible').first(), 8000);
    };
    const sessionOf = page => page.evaluate(() => JSON.parse(localStorage.getItem('acme_auth_session') || 'null'));

    section('/go, the new page: through every switch');
    {
      mode('off'); delete process.env.LYBI_ACCESS_CUSTOMER;
      const ctx = await context(browser); const page = await ctx.newPage();
      await page.goto(`${now.url}/acme/go`);
      check('off: signs in and chats', await loginGo(page) && await askAcme(page, 'one'));
      check('off: no token is kept', !(await sessionOf(page)).token);
      const url = page.url();
      mode('report');
      check('report, page still open: goes on', await askAcme(page, 'two'));
      mode('on');
      check('on, page still open: goes on', await askAcme(page, 'three'));
      process.env.LYBI_ACCESS_CUSTOMER = 'on';
      check('customer check on, page still open: goes on, nobody typed anything', await askAcme(page, 'four'));
      check('…in the same conversation', page.url() === url);
      check('…and it now holds a token', !!(await sessionOf(page)).token);
      check('…no staff sign-in ever showed', await overlay(page).count() === 0);
      await page.reload();
      check('a reload: the conversation is back', await shown(page.getByText('You said: four').last(), 8000));
      check('…and goes on', await askAcme(page, 'five'));
      await page.evaluate(() => { const s = JSON.parse(localStorage.getItem('acme_auth_session')); s.token = `${s.token.slice(0, -3)}xyz`; localStorage.setItem('acme_auth_session', JSON.stringify(s)); });
      check('a token gone bad mid-chat: renewed by itself', await askAcme(page, 'six'));
      const id = Number(/\/c\/(\d+)/.exec(page.url())[1]);
      messages.get(id).push({ id: 9001, role: 'assistant', content: 'A thought of mine, unasked.', createdAt: new Date().toISOString() });
      await until(() => pushes.has(id));
      pushes.get(id)?.write('data: {"type":"proactive.message","messageId":9001}\n\n');
      check('a message the agent sends by itself still arrives', await shown(page.getByText('A thought of mine, unasked.'), 6000));
      USERS.delete(NAMED); CONVS.delete(id);
      await askAcme(page, 'seven').catch(() => false);
      check('the account is deleted: sign-in, and told why', await shown(page.locator('.login-error'), 6000));
      check('…and the details are gone from this browser', (await sessionOf(page)) === null);
      USERS.set(NAMED, { id: 1, externalId: NAMED, name: 'Ronit', phone: '0501234567' });
      await ctx.close();
    }

    section('/live, a visitor');
    {
      mode('on'); process.env.LYBI_ACCESS_CUSTOMER = 'on';
      const ctx = await context(browser); const page = await ctx.newPage();
      log.length = 0;
      await page.goto(`${now.url}/acme/live`);
      check('opens without signing in, and chats', await shown(page.locator('textarea:visible').first(), 8000) && await askAcme(page, 'hello'));
      check('never asked for the project document', !log.some(l => l.p === '/api/builder/projects'));
      const url = page.url();
      await page.reload();
      check('a reload brings the conversation back', await shown(page.getByText('You said: hello').last(), 8000));
      check('no staff sign-in', await overlay(page).count() === 0);
      const ctx2 = await context(browser); const other = await ctx2.newPage();
      await other.goto(url);
      await shown(other.locator('textarea:visible').first(), 8000);
      await other.waitForTimeout(600);
      check("someone else with the link: not the conversation, a usable empty chat", !(await other.getByText('You said: hello').count()) && await askAcme(other, 'mine'));
      await other.goto(`${now.url}/acme/live?embed=1`);
      check('the embed works', await shown(other.locator('textarea:visible').first(), 8000) && await askAcme(other, 'embedded'));
      await ctx2.close(); await ctx.close();
    }

    section('the V1 chats, with the lock on: what a visitor sees and calls is what it was');
    {
      const V1 = [['/freeda', 'freeda_'], ['/banking', 'banking_onboarder_'], ['/banking-v2', 'banking_onboarder_v2_'], ['/byline', 'byline_'], ['/compass', 'compass_'], ['/foreman', 'foreman_'], ['/tiktok', 'tiktok_'], ['/aspect/onezero/chat', 'onezero_'], ['/freeda?embed=true', 'freeda_']];
      const NAME = { freeda: 'freeda', banking: 'banking', 'banking-v2': 'banking-v2', byline: 'byline', compass: 'compass', foreman: 'foreman', tiktok: 'tiktok' };
      delete process.env.LYBI_ACCESS_CUSTOMER;
      const id1 = 'manual_freeda_0501234567_1';
      USERS.set(id1, { id: 2, externalId: id1, name: 'Ronit', phone: '0501234567' });
      USERS.delete(NAMED);
      // What a page asked for, as shapes, with the answer it got.
      const watch = page => {
        const seen = new Map();
        page.on('response', r => {
          const u = new URL(r.url());
          if (u.port !== String(API_PORT) || r.request().method() === 'OPTIONS' || u.pathname.startsWith('/api/access')) return;
          const shape = `${r.request().method()} ${u.pathname.replace(/(conv_|anon_|manual_)[^/]+/g, ':id').replace(/[0-9a-f]{8}-[0-9a-f-]{20,}/g, ':id').replace(/\/\d+/g, '/:n')}`;
          seen.set(shape, r.status());
        });
        return seen;
      };
      const say1 = async (page, text) => {
        const box = page.locator('textarea:visible').first();
        if (!await shown(box, 8000)) return false;
        await box.fill(text); await box.press('Enter');
        return shown(page.getByText(`V1 says: ${text}`).last(), 8000);
      };
      const visit = async (m, url, prefix) => {
        mode(m);
        const ctx = await context(browser); const page = await ctx.newPage();
        await page.addInitScript(p => { try { localStorage.setItem(`${p}language`, 'en'); } catch { /* */ } }, prefix);
        const seen = watch(page);
        await page.goto(`${now.url}${url}`);
        const first = await say1(page, 'hello');
        const second = first && await say1(page, 'again');
        await page.reload();
        const back = await shown(page.getByText('V1 says: again').last(), 8000);
        await page.waitForTimeout(400);
        const signIn = await overlay(page).count() + await page.locator('[data-testid="sign-in-reminder"]').count();
        await ctx.close();
        return { ok: first && second && back, seen, signIn };
      };
      for (const [url, prefix] of V1) {
        const off = await visit('off', url, prefix);
        const on = await visit('on', url, prefix);
        check(`${url}: chats, and is there after a reload`, off.ok && on.ok, `${off.ok} ${on.ok}`);
        const text = s => [...s].map(([k, v]) => `${v} ${k}`).sort().join('\n');
        check(`${url}: the same calls with the same answers as with no lock (${on.seen.size})`, text(on.seen) === text(off.seen) && on.seen.size >= 4, `\noff:\n${text(off.seen)}\non:\n${text(on.seen)}`);
        check(`${url}: no sign-in anywhere`, on.signIn === 0);
      }
      for (const a of Object.keys(NAME)) {
        mode('on');
        const ctx = await context(browser); const page = await ctx.newPage();
        const seen = watch(page);
        await page.goto(`${now.url}/${a}/login`);
        await page.locator('input[type="text"]').first().fill('Ronit');
        await page.locator('input[type="tel"]').first().fill('0501234567');
        await page.locator('button[type="submit"]').click();
        check(`/${a}/login → /${a}/chat: signs in and chats`, await say1(page, 'hi') && new URL(page.url()).pathname.startsWith(`/${a}/chat`), page.url());
        await page.reload();
        check('…and is there after a reload', await shown(page.getByText('V1 says: hi').last(), 8000));
        check('…nothing it calls is refused', [...seen.values()].every(s => s < 400) && await overlay(page).count() === 0, JSON.stringify([...seen].filter(([, s]) => s >= 400)));
        await ctx.close();
      }
      {
        mode('on');
        const ctx = await context(browser); const page = await ctx.newPage();
        await page.addInitScript(() => { try { localStorage.setItem('freeda_language', 'en'); } catch { /* */ } });
        const seen = watch(page);
        await page.goto(`${now.url}/freeda`);
        await say1(page, 'one'); await say1(page, 'two');
        const menu = page.getByRole('button', { name: /toggle menu/i }).first();
        await menu.click();
        await page.locator('button[aria-label="Duplicate"],button[aria-label*="uplicate"]').first().click();
        await page.getByRole('button', { name: /duplicate/i }).last().click().catch(() => {});
        check('history: duplicate', await until(() => [...v1Convs.keys()].some(k => k.startsWith('conv_copy_'))));
        await page.reload(); await shown(page.getByText('V1 says: two').last(), 8000);
        await menu.click();
        await page.locator('button[aria-label*="dit"]').first().click();
        await page.locator('input[type="text"]:visible').first().fill('Renamed chat'); await page.keyboard.press('Enter');
        check('history: rename', await until(() => [...v1Convs.values()].some(c => c.title === 'Renamed chat')));
        await page.keyboard.press('Control+Shift+D');
        await shown(page.getByText('DEBUG').first(), 4000);
        await page.waitForTimeout(800);
        const tools = [...seen].filter(([, s]) => s >= 400);
        check('the debug tools of a V1 page are ours: refused to a visitor, and no sign-in pops up', tools.length > 0 && tools.every(([k, s]) => s === 401 && /\/(prompts|context|kb|profiler|crew-members|knowledge-bases)/.test(k)) && await overlay(page).count() === 0, JSON.stringify(tools));
        // The same page for someone signed in at the Builder.
        const tok = await (await fetch(`http://127.0.0.1:${API_PORT}/api/access/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: ID.noa }) })).json();
        const b = await ctx.newPage();
        await b.goto(`${now.url}/builder`);
        await shown(overlay(b)); await googleIn(b, 'noa'); await gone(overlay(b)); await b.close();
        check('signed in (sanity)', !!tok.token);
        seen.clear();
        await page.reload(); await shown(page.getByText('V1 says: two').last(), 8000);
        await page.keyboard.press('Control+Shift+D');
        await shown(page.getByText('DEBUG').first(), 4000);
        await page.waitForTimeout(800);
        check('…and open to a person of ours who is signed in to the Builder', [...seen].some(([k]) => /\/prompts/.test(k)) && [...seen.values()].every(s => s < 400), JSON.stringify([...seen].filter(([, s]) => s >= 400)));
        await ctx.close();
      }
      {
        // A data agent runs SQL on this server's database: not for a visitor.
        const ctx = await context(browser); const page = await ctx.newPage();
        const seen = watch(page);
        await page.goto(`${now.url}/thestock`);
        const said = await say1(page, 'hello');
        check('a data agent does not answer a visitor', !said && [...seen].some(([k, s]) => k === 'POST /api/finance-assistant/stream' && s === 401), JSON.stringify([...seen]));
        await ctx.close();
      }
      if (SRC) {
        const dir = path.join(SRC, 'agents');
        const agents = fs.readdirSync(dir).filter(f => f.endsWith('.config.ts')).map(f => fs.readFileSync(path.join(dir, f), 'utf8'))
          .map(t => ({ name: (/agentName: '([^']+)'/.exec(t) || [])[1], data: /^ {2}database:/m.test(t) })).filter(a => a.name);
        const want = agents.filter(a => !a.data).map(a => a.name).sort().join();
        check('the policy lists exactly the pages\' agents that are not data agents', [...require('../access/policy').V1_AGENTS].sort().join() === want, want);
      }
      USERS.delete(id1);
      USERS.set(NAMED, { id: 1, externalId: NAMED, name: 'Ronit', phone: '0501234567' });
    }

    if (OLD) {
      section('a /go tab that was open BEFORE any of this (the client before the lock)');
      const was = await site(OLD);
      mode('off'); delete process.env.LYBI_ACCESS_CUSTOMER;
      const ctx = await context(browser); const page = await ctx.newPage();
      await page.goto(`${was.url}/acme/go`);
      check('it is open, signed in and mid-conversation', await loginGo(page) && await askAcme(page, 'alpha'));
      mode('report'); check('report: goes on', await askAcme(page, 'beta'));
      mode('on'); check('on: goes on', await askAcme(page, 'gamma'));
      process.env.LYBI_ACCESS_CUSTOMER = 'on';
      process.env.LYBI_ACCESS_CUSTOMER_TABS_UNTIL = new Date(Date.now() + 86400000).toISOString();
      check('customer check on: goes on', await askAcme(page, 'delta'));
      delete process.env.LYBI_ACCESS_CUSTOMER_TABS_UNTIL;
      await askAcme(page, 'epsilon').catch(() => false);
      await page.waitForTimeout(300);
      const err = await page.locator('.err-chip').textContent().catch(() => '');
      check('after the date: told to refresh, in Hebrew, not "check your internet"', /[\u0590-\u05FF]{3}/.test(err) && err.includes('\u05DC\u05E8\u05E2\u05E0\u05DF'), err);
      await shot(page, 'go-old-tab-after-date');
      // Refreshing loads the new client on the same address and the same browser storage.
      const conversation = new URL(page.url()).pathname;
      const stored = await page.evaluate(() => ({ ...localStorage }));
      await page.close();
      const fresh = await ctx.newPage();
      await fresh.addInitScript(s => { for (const [k, v] of Object.entries(s)) if (localStorage.getItem(k) === null) localStorage.setItem(k, v); }, stored);
      await fresh.goto(`${now.url}${conversation}`);
      check('refreshed: the same conversation, no sign-in', await shown(fresh.getByText('You said: delta').last(), 8000));
      check('…and goes on', await askAcme(fresh, 'zeta'));
      await ctx.close();
      was.s.close();

      section('a Builder tab from before: what it does when the lock is on (why report comes first)');
      mode('off');
      const was2 = await site(OLD);
      const c3 = await context(browser); const p3 = await c3.newPage();
      await p3.goto(`${was2.url}/builder`);
      await shown(p3.getByText('Demo').first());
      mode('on');
      folders.length = 0;
      await p3.getByRole('button', { name: /New domain/i }).click();
      await p3.locator('input:visible').last().fill('Lost');
      await p3.keyboard.press('Enter');
      await p3.waitForTimeout(800);
      check('it is refused and cannot wait (expected)', folders.length === 0);
      await c3.close(); was2.s.close();
    }
  } catch (err) {
    failed++;
    error(err);
  } finally {
    await browser.close();
    server.closeAllConnections?.(); server.close(); now.s.close();
  }
  console.log(`\n${failed ? 'FAILED' : 'OK'} — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
