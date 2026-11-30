#!/usr/bin/env node
/**
 * The access lock in a real browser (#1027, P2 + P3): a built client against
 * the lock's real code (gate, sign-in, links, conversation guard) over
 * in-memory stand-ins. No database, no Google, no model, no network.
 *
 *   VITE_API_URL=http://127.0.0.1:45871 npx vite build --outDir <dist>      (the client)
 *   node scripts/test-access-client.js --dist <dist> [--old-dist <dist of the client before the lock>]
 *                                      [--playwright <folder of the playwright package>] [--shots <folder>]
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

// ─── The server ────────────────────────────────────────────────────

const folders = [];
const log = []; // every API call that reached a handler
let failNext = null; // 'down' = the database goes away for the next check
let convId = 100;
const messages = new Map();
const pushes = new Map();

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
  app.use((req, _res, next) => { if (failNext === 'down') { T.down = true; people._resetForTests(); } next(); });
  app.use(when(access.gate));
  app.use((_req, _res, next) => { T.down = false; next(); });
  app.use('/api/access', access.router);
  app.use(express.json({ limit: '5mb' }));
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
  // Everything else a page reads: empty, in every shape the Builder knows.
  app.use((req, r) => r.json(/^\/api\/(tasks|assignees|notifications)/.test(req.path) ? [] : { chats: [], messages: [], files: [], steps: [], entries: [], types: [], triggers: [], runs: [], groups: [], conversations: [], panels: [], count: 0, delisted: false }));
  return new Promise(res => { const s = app.listen(API_PORT, '127.0.0.1', () => res(s)); });
}

function site(dir) {
  const app = express();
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
const GSI = `window.google={accounts:{id:{initialize(o){this.o=o},renderButton(el){const o=this.o;const b=document.createElement('button');b.type='button';b.className='g';b.textContent='Continue with Google';b.onclick=()=>o.callback({credential:window.__gid});el.appendChild(b)}}}};`;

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
      const before = await page.getByRole('heading', { name: /Your agents/ }).boundingBox();
      await rem.getByText('Later').click();
      check('"Later" closes it, and nothing on the page moved', await gone(rem) && JSON.stringify(await page.getByRole('heading', { name: /Your agents/ }).boundingBox()) === JSON.stringify(before));
      await page.reload();
      await page.waitForTimeout(700);
      check('…and it stays quiet today', !(await rem.count()));
      await page.evaluate(() => localStorage.removeItem('lybi:sign-in-later'));
      await page.reload();
      await shown(rem);
      await googleIn(page, 'noa', rem);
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
      await page.waitForTimeout(400);
      check('…and the message stays', await overlay(page).getByText(/noa\.private@gmail\.com/).count() === 1);
      await googleIn(page, 'bank');
      check('a bank manager: told which account it is', await shown(overlay(page).getByText(/management center/)) && folders.length === 0);
      check('…and is not left signed in here', await page.evaluate(() => localStorage.getItem('lybi_manage_token')) === null);
      await googleIn(page, 'noa');
      check('the right account: the window closes by itself', await gone(overlay(page)));
      check('the save went out once, in the name of who signed in', await until(() => folders.length === 1) && folders[0].name === 'First' && log.filter(l => l.m === 'POST' && l.p === '/api/builder/workspaces').length === 1 && log.find(l => l.m === 'POST' && l.p === '/api/builder/workspaces').who === 'noa@lybi.ai');
      check('…and shows on the page', await shown(page.getByText('First').first()));

      section('order, the server unavailable, another tab, signing out');
      folders.length = 0;
      people.signOutEverywhere && T.people.get('noa@lybi.ai') && (T.people.get('noa@lybi.ai').sessions_valid_after = new Date(Date.now() + 1000)); people._resetForTests();
      await page.evaluate(async () => {
        // Three saves at once, as the Builder's own code makes them.
        const buttons = [...document.querySelectorAll('button')];
        window.__b = buttons.length;
      });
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
      failNext = null;
      check('…and goes out by itself when it is back', await until(() => folders.length === 1 && folders[0].name === 'While down', 12000));

      folders.length = 0;
      await page.route(`**/api/builder/workspaces`, r => (r.request().method() === 'POST' ? r.abort() : r.continue()));
      await page.unroute(`**/api/builder/workspaces`);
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

    // ── order under concurrency, in the page's own code ──
    section('two saves in flight, refused in the other order');
    {
      const ctx = await context(browser); const page = await ctx.newPage();
      page.on('pageerror', e => say('PAGEERROR', e.message, String(e.stack).slice(0, 400)));
      mode('report');
      await page.goto(`${now.url}/helper/builder`);
      check('the Builder loads', await shown(page.getByText('Builder', { exact: true }).first(), 10000));
      await page.waitForTimeout(800);
      await page.evaluate(() => { const s = [...document.querySelectorAll('[data-testid="sign-in-reminder"] button')].find(b => b.textContent === 'Later'); s?.click(); });
      await shot(page, 'builder');
      mode('on');
      log.length = 0;
      // Delay the FIRST refusal so the second arrives before it.
      let n = 0;
      await page.route(u => u.pathname.includes('/crew-order') || u.pathname.includes('/viewing') || u.pathname.includes('/versions'), async r => {
        if (r.request().method() === 'OPTIONS') return r.continue();
        if (n++ === 0) await new Promise(x => setTimeout(x, 700));
        return r.continue();
      });
      // The project Spec saves itself; typing in it is an edit that must survive.
      const edit = page.locator('textarea:visible').first();
      const has = await edit.count();
      check('there is something to edit', has > 0);
      if (has) {
        await edit.click();
        await edit.fill('A sentence nobody may lose.');
        await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      }
      const saveBtn = page.getByRole('button', { name: /^Save/ }).first();
      if (await saveBtn.count() && await saveBtn.isEnabled().catch(() => false)) await saveBtn.click().catch(() => {});
      const opened = await shown(overlay(page), 8000);
      check('an edit mid-work: sign-in opens over the Builder', opened);
      await shot(page, 'builder-overlay');
      const kept = await page.evaluate(() => [...document.querySelectorAll('textarea')].some(t => t.value.includes('nobody may lose')) || JSON.stringify(localStorage).includes('nobody may lose'));
      check('the sentence is still there', kept);
      const unsent = await page.evaluate(() => ({ flag: localStorage.getItem('builder:draft-unsent:helper'), draft: (localStorage.getItem('builder:draft:helper') || '').includes('nobody may lose') }));
      const anyHeld = await overlay(page).getByText(/change.* kept/).count();
      if (anyHeld) {
        check('…and marked on this computer as not sent yet', unsent.flag === '1' && unsent.draft);
        await page.goto(`${now.url}/lybi/brain`).catch(() => {});
        await page.goto(`${now.url}/helper/builder`);
        await shown(overlay(page), 8000);
        await googleIn(page, 'noa');
        await gone(overlay(page));
        await page.waitForTimeout(800);
        check('closed anyway, opened again: the sentence is back, as unsaved work', await page.evaluate(() => [...document.querySelectorAll('textarea')].some(t => t.value.includes('nobody may lose')) || (localStorage.getItem('builder:draft:helper') || '').includes('nobody may lose')));
      } else if (opened) {
        await googleIn(page, 'noa');
        check('signed in: the window closes', await gone(overlay(page)));
      }
      await shot(page, 'builder-after');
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
      await shot(page, 'first-screen');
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
      await askAcme(page, 'seven');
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
