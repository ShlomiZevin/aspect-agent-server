#!/usr/bin/env node
/**
 * The battery for the chat welcome screen editor (task #127): the MCP tools,
 * every rule, the gate, the two web editors' saves, and concurrent writes.
 *
 *   node scripts/test-chat-editor.js
 *       OFFLINE. The real routes and services on a local port, with the
 *       database and the module switches replaced by in-memory fakes — so it
 *       can exercise destructive paths and races without touching any client.
 *
 *   node scripts/test-chat-editor.js --live <personal link>
 *       LIVE smoke on a real link (e.g. https://aspect-agents.web.app/intelligence/bigud/chat-mcp/...).
 *       Reads the screen, makes one reversible change per kind (add a category,
 *       add/edit/move/reorder/delete a question, rename, reorder, delete), then
 *       restores the version it started from and checks the screen is back
 *       exactly. Run it only when nobody is editing that screen.
 *
 * Exits 1 on any failure.
 */

const path = require('path');
const Module = require('module');

let failures = 0;
function ok(cond, msg, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${!cond && detail !== undefined ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}` : ''}`);
  if (!cond) failures++;
}

// ── MCP client helpers ──────────────────────────────────────────────────────

async function connect(url) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'chat-editor-battery', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text || '';
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: r.isError ? (body?.error || text) : null, body };
}

const L = (en, he) => ({ en, he });

/** Every category id with its question ids, in order — the screen's whole shape. */
const shape = s => s.categories.map(c => `${c.id}:${c.title.en}/${c.title.he}[${c.questions.map(q => `${q.id}|${q.icon}|${q.label.en}|${q.label.he}|${q.question.en}|${q.question.he}`).join(',')}]`).join(' ');

// ── the shared scenario (offline and live) ──────────────────────────────────

async function scenario(client, { offline }) {
  const tools = (await client.listTools()).tools.map(t => t.name).sort();
  ok(['create_category', 'create_question', 'delete_category', 'delete_question', 'get_guide', 'get_welcome_screen', 'list_versions',
    'move_question', 'rename_category', 'reorder_categories', 'reorder_questions', 'restore_version', 'update_question'].every(t => tools.includes(t)),
  `all 13 tools listed (${tools.length})`);

  let s = (await call(client, 'get_welcome_screen')).body;
  ok(Number.isInteger(s.version) && s.categories.length > 0, `read the screen: version ${s.version}, ${s.categories.length} categories`);
  const start = s;
  const startShape = shape(s);
  let v = s.version;
  const firstCat = s.categories[0].id;

  // create_category, then it is hidden while empty
  let r = await call(client, 'create_category', { title: L('ZZ Test tab', 'בדיקה זמנית'), position: 2, version: v });
  ok(!r.error && r.body.categories[1]?.title.en === 'ZZ Test tab', 'create_category at position 2', r.error);
  ok(!r.body.shownInChat?.includes(r.body.createdId) && /empty/.test(r.body.notice || ''), 'an empty category is not shown in the chat, and the reply says so');
  const cat = r.body.createdId; v = r.body.version;

  // stale version refused
  r = await call(client, 'rename_category', { id: cat, title: L('ZZ x', 'ז x'), version: v - 1 });
  ok(r.error && /changed by someone else/.test(r.error), 'a change on an old version is refused', r.error);

  // validation sentences
  r = await call(client, 'create_category', { title: L('Only English', ''), version: v });
  ok(r.error && /both English \(en\) and Hebrew \(he\)/.test(r.error), 'a title without Hebrew is refused', r.error);
  r = await call(client, 'create_category', { title: L('x'.repeat(41), 'ע'), version: v });
  ok(r.error && /at most|the most is 40/.test(r.error), 'a 41-character title is refused', r.error);
  r = await call(client, 'create_category', { title: L('zz TEST tab', 'אחר'), version: v });
  ok(r.error && /already exists/.test(r.error), 'a duplicate title (any case) is refused', r.error);
  r = await call(client, 'create_question', { category: 'c-nope', label: L('a', 'א'), question: L('b?', 'ב?'), version: v });
  ok(r.error && /no category 'c-nope'/.test(r.error), 'an unknown category id is refused, listing the real ones', r.error);
  r = await call(client, 'create_question', { category: cat, label: L('a', 'א'), question: L('b?', 'ב?'), icon: 'abcdefghijk', version: v });
  ok(r.error && /one emoji/.test(r.error), 'a long icon is refused', r.error);

  // create_question x2, update, reorder, move
  r = await call(client, 'create_question', { category: cat, label: L('ZZ one', 'זז אחת'), question: L('ZZ question one?', 'שאלה אחת?'), icon: '🧪', version: v });
  ok(!r.error && r.body.categories.find(c => c.id === cat).questions.length === 1, 'create_question', r.error);
  const q1 = r.body.createdId; v = r.body.version;
  ok(r.body.shownInChat.includes(cat), 'the category shows in the chat once it has a question');
  r = await call(client, 'create_question', { category: cat, label: L('ZZ two', 'זז שתיים'), question: L('ZZ question two?', 'שאלה שתיים?'), position: 1, version: v });
  const q2 = r.body.createdId; v = r.body.version;
  ok(!r.error && r.body.categories.find(c => c.id === cat).questions.map(q => q.id).join() === [q2, q1].join(), 'create_question at position 1 goes first', r.error);

  r = await call(client, 'update_question', { id: q1, label: L('ZZ one edited', 'זז אחת ערוכה'), version: v });
  ok(!r.error && r.body.categories.find(c => c.id === cat).questions.find(q => q.id === q1).label.he === 'זז אחת ערוכה', 'update_question changes the label in both languages', r.error);
  v = r.body.version;
  r = await call(client, 'update_question', { id: q1, version: v });
  ok(r.error && /Nothing to change/.test(r.error), 'update_question with nothing to change is refused', r.error);

  r = await call(client, 'reorder_questions', { category: cat, order: [q1], version: v });
  ok(r.error && /every question id/.test(r.error), 'reorder_questions with a missing id is refused', r.error);
  r = await call(client, 'reorder_questions', { category: cat, order: [q1, q2], version: v });
  ok(!r.error && r.body.categories.find(c => c.id === cat).questions.map(q => q.id).join() === [q1, q2].join(), 'reorder_questions', r.error);
  v = r.body.version;

  r = await call(client, 'delete_category', { id: cat, version: v });
  ok(r.error && /still has 2 question/.test(r.error) && r.error.includes(q1), 'deleting a category with questions is refused, naming them', r.error);

  r = await call(client, 'move_question', { id: q2, category: firstCat, position: 1, version: v });
  ok(!r.error && r.body.categories.find(c => c.id === firstCat).questions[0].id === q2, 'move_question to another category, first place', r.error);
  v = r.body.version;
  r = await call(client, 'rename_category', { id: cat, title: L('ZZ Renamed', 'זז שונה'), version: v });
  ok(!r.error && r.body.categories.find(c => c.id === cat).title.he === 'זז שונה', 'rename_category', r.error);
  v = r.body.version;

  const ids = r.body.categories.map(c => c.id);
  r = await call(client, 'reorder_categories', { order: [ids[0]], version: v });
  ok(r.error && /every category id/.test(r.error), 'reorder_categories with a missing id is refused', r.error);
  r = await call(client, 'reorder_categories', { order: [...ids].reverse(), version: v });
  ok(!r.error && r.body.categories.map(c => c.id).join() === [...ids].reverse().join(), 'reorder_categories', r.error);
  v = r.body.version;

  // q2 now sits in the first tab, so q1 is the test tab's last question.
  r = await call(client, 'delete_question', { id: q1, version: v });
  ok(!r.error && /"ZZ Renamed" is now empty/.test(r.body.notice || ''), 'deleting the last question of a category says the chat no longer shows it', r.error || r.body.notice); v = r.body.version;
  r = await call(client, 'delete_question', { id: q2, version: v });
  ok(!r.error && !r.body.notice, 'delete_question (its category keeps other questions, no notice)', r.error); v = r.body.version;
  r = await call(client, 'delete_category', { id: cat, version: v });
  ok(!r.error && !r.body.categories.some(c => c.id === cat), 'delete_category on an empty category', r.error);
  v = r.body.version;

  r = await call(client, 'list_versions');
  ok(!r.error && r.body.current.version === v && r.body.earlier.length >= 10, `list_versions: current ${r.body.current?.version}, ${r.body.earlier?.length} earlier`, r.error);
  ok(r.body.earlier.some(e => e.what === 'Added category "ZZ Test tab"' && e.by), 'every version says who and what', r.body.earlier?.[0]);

  r = await call(client, 'restore_version', { restore: start.version, version: v });
  ok(!r.error, `restore_version ${start.version}`, r.error);
  ok(!r.error && shape(r.body) === startShape, 'the restored screen is exactly the starting one', !r.error && { before: startShape.slice(0, 200), after: shape(r.body).slice(0, 200) });
  v = r.body?.version;
  return { v, start };
}

// ── offline: real routes, fake storage ──────────────────────────────────────

function stub(rel, exportsValue) {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsValue };
}

function fakeDb() {
  const rows = new Map(); // key -> value
  const evalWhere = (w, key, value) => {
    if (!w) return true;
    if (w.op === 'and') return w.c.every(x => evalWhere(x, key, value));
    if (w.op === 'eq') return (w.col === 'key' ? key : value) === w.val;
    throw new Error('fake where');
  };
  // Every call yields to the event loop, like a real round trip, so concurrent writes interleave.
  const later = v => new Promise(res => setImmediate(() => res(v)));
  const drizzle = {
    select: () => ({ from: () => ({ where: w => ({ limit: () => later([...rows].filter(([k, v]) => evalWhere(w, k, v)).map(([key, value]) => ({ key, value }))) }) }) }),
    insert: () => ({
      values: ({ key, value }) => ({
        onConflictDoNothing: () => ({ returning: () => later(rows.has(key) ? [] : (rows.set(key, value), [{ key }])) }),
        onConflictDoUpdate: () => later(rows.set(key, value) && undefined),
      }),
    }),
    update: () => ({ set: ({ value }) => ({ where: w => ({ returning: () => later([...rows.keys()].filter(k => evalWhere(w, k, rows.get(k))).map(k => (rows.set(k, value), { key: k }))) }) }) }),
  };
  return { rows, db: { getDrizzle: () => drizzle } };
}

async function offline() {
  // The config service filters by key and by the whole stored value; the fake
  // evaluates exactly those two comparisons. drizzle-orm's exports are
  // read-only getters, so the module itself is swapped in the require cache.
  const ormFile = require.resolve('drizzle-orm');
  const orm = require('drizzle-orm');
  require.cache[ormFile] = {
    id: ormFile, filename: ormFile, loaded: true,
    exports: { ...orm, eq: (col, val) => ({ op: 'eq', col: col.name, val }), and: (...c) => ({ op: 'and', c }) },
  };

  const { rows, db } = fakeDb();
  stub('services/db.pg.js', db);
  const moduleState = new Map();
  const live = new Set(['bigud']);
  stub('modules/services/module.service.js', {
    getState: async (ds, m) => moduleState.get(`${ds}/${m}`) || null,
    setBinding: async (ds, m, binding) => { moduleState.set(`${ds}/${m}`, { binding }); },
    isLive: async (ds, m) => m === 'chat-editor' && live.has(ds),
  });

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/intelligence', require('../insights/routes/chat-editor-mcp.routes'));
  const config = require('../insights/services/intelligence-config.service');
  const chatWelcome = require('../insights/services/chat-welcome.service');
  const tokens = require('../insights/services/chat-editor-token.service');
  const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const urlFor = async (slug, person) => `${base}/intelligence/${slug}/chat-mcp/${await tokens.issue(slug, person)}`;

  try {
    // ── the gate
    const link = await urlFor('bigud', 'Itzik');
    ok((await fetch(`${base}/intelligence/bigud/chat-mcp`)).status === 401, 'a link without its key: 401 with a sentence');
    ok((await fetch(`${base}/intelligence/bigud/chat-mcp/abc.def`)).status === 401, 'a forged key: 401');
    ok((await fetch(`${base}/intelligence/nosuch/chat-mcp/abc.def`)).status === 404, 'an unknown client: 404');
    live.add('zolstock');
    const foreign = (await urlFor('zolstock', 'Itzik')).replace('/zolstock/', '/bigud/');
    ok((await fetch(foreign)).status === 401, 'a ZolStock link used on Bigud: 401 (the client is signed into the key)');
    live.delete('zolstock');
    ok((await fetch(await urlFor('bigud', 'Itzik').then(u => u.replace('/bigud/', '/zolstock/')))).status === 403, 'module off for the client: 403');
    let threw = false; try { await tokens.issue('bigud', '   '); } catch { threw = true; }
    ok(threw, 'a link cannot be issued without a name');

    // ── the guide never shows the backend's address
    // fetch() will not send a custom Host, so the request arrives "as Cloud Run sees it" through http.request.
    const g = await new Promise((resolve, reject) => {
      const u = new URL(link);
      require('http').get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { host: 'aspect-server-1018338671074.europe-west1.run.app' } }, res => {
        let body = ''; res.setEncoding('utf8'); res.on('data', d => { body += d; }); res.on('end', () => resolve(body));
      }).on('error', reject);
    });
    ok(g.includes('https://aspect-agents.web.app/intelligence/bigud/chat-mcp/') && !/run\.app/.test(g), 'the guide hands out the public site only, never the backend host');
    ok(/The one rule about questions/.test(g) && /Itzik/.test(g), 'the guide names the person and states that the chat never sees the category');
    ok((await fetch(link, { headers: { accept: 'text/event-stream' } })).status === 405, 'an SSE GET gets 405 (stateless server)');

    // ── before the screen is started, nothing can change
    let client = await connect(link);
    let r = await call(client, 'get_welcome_screen');
    ok(r.error && /not been moved to editable categories/.test(r.error), 'a client without categories cannot be edited, with a sentence', r.error);

    // ── start it the way the admin page does: today's screen, saved with tabs
    const seed = {
      chatCategories: [
        { id: 'sales', title: 'Sales & profitability', i18n: { he: { title: 'מכירות ורווחיות' } } },
        { id: 'customers', title: 'Customers & loyalty clubs', i18n: { he: { title: 'לקוחות ומועדוני לקוחות' } } },
        { id: 'general', title: 'General', i18n: { he: { title: 'כללי' } } },
      ],
      quickQuestions: [
        ...['Revenue', 'Top items', 'Top stores', 'Categories', 'Monthly', 'Basket'].map((t, i) => ({ icon: '💰', text: t, question: `${t}?`, category: 'sales', i18n: { he: { text: `ע${i}`, question: `ש${i}?` } } })),
        { icon: '👥', text: 'Club', question: 'Club?', category: 'customers', i18n: { he: { text: 'מועדון', question: 'מועדון?' } } },
        { icon: '↩️', text: 'Returns', question: 'Returns?', category: 'general', i18n: { he: { text: 'החזרות', question: 'החזרות?' } } },
      ],
    };
    const n = chatWelcome.normalize(seed.quickQuestions, seed.chatCategories);
    await config.setConfig('bigud', n, { by: 'Admin page', note: 'Started editable categories from the current screen' });
    r = await call(client, 'get_welcome_screen');
    ok(!r.error && r.body.categories.map(c => `${c.id}:${c.questions.length}`).join() === 'sales:6,customers:1,general:1', 'started: 3 tabs with 6/1/1 questions, every tile has an id', r.error || r.body);

    // ── the full scenario
    await scenario(client, { offline: true });

    // ── limits
    let s = (await call(client, 'get_welcome_screen')).body; let v = s.version;
    const added = [];
    for (let i = 0; i < 3; i++) {
      r = await call(client, 'create_category', { title: L(`ZZ L${i}`, `ל${i}`), version: v }); v = r.body.version; added.push(r.body.createdId);
    }
    r = await call(client, 'create_category', { title: L('ZZ L7', 'ל7'), version: v });
    ok(r.error && /already has 6 categories/.test(r.error), 'a 7th category is refused', r.error);
    for (let i = 0; i < 6; i++) { r = await call(client, 'create_question', { category: 'sales', label: L(`ZZ${i}`, `זז${i}`), question: L(`ZZ${i}?`, `זז${i}?`), version: v }); v = r.body.version; }
    r = await call(client, 'create_question', { category: 'sales', label: L('ZZ13', 'זז13'), question: L('ZZ13?', 'זז13?'), version: v });
    ok(r.error && /already has 12 questions/.test(r.error), 'a 13th question in a category is refused', r.error);
    r = await call(client, 'move_question', { id: s.categories[1].questions[0].id, category: 'sales', version: v });
    ok(r.error && /already has 12 questions/.test(r.error), 'moving into a full category is refused', r.error);

    // ── a race: two changes on the same version, at once
    s = (await call(client, 'get_welcome_screen')).body; v = s.version;
    const [a, b] = await Promise.all([
      call(client, 'rename_category', { id: added[0], title: L('ZZ race A', 'מרוץ א'), version: v }),
      call(client, 'rename_category', { id: added[1], title: L('ZZ race B', 'מרוץ ב'), version: v }),
    ]);
    ok([a, b].filter(x => !x.error).length === 1 && [a, b].some(x => /changed by someone else/.test(x.error || '')), 'two writes on the same version at once: exactly one lands, the other is refused', [a.error, b.error]);

    // ── the web editors keep the tabs
    const insightsCfg = await config.getConfig('bigud');
    const rows = insightsCfg.quickQuestions.map(q => ({ ...q })); // what the Settings page sends back
    rows[0].text = 'Revenue (edited on the page)';
    const webSaved = chatWelcome.normalize(rows, insightsCfg.chatCategories);
    ok(webSaved.quickQuestions.every((q, i) => q.category === insightsCfg.quickQuestions[i].category && q.id === insightsCfg.quickQuestions[i].id), 'a page save keeps every tile\'s tab and id');
    const stripped = chatWelcome.normalize(rows.map(({ category, ...q }) => q), insightsCfg.chatCategories);
    ok(stripped.quickQuestions.every(q => q.category === insightsCfg.chatCategories[0].id), 'a tile arriving without a tab lands in the first tab, never off the screen');
    const noTabs = chatWelcome.normalize(rows, []);
    ok(noTabs.quickQuestions.every(q => !('category' in q)), 'a client without tabs stores no tab field (its screen is unchanged)');
    let refused = false;
    try { await config.setConfig('bigud', webSaved, { by: 'Settings page', expectedRev: insightsCfg.quickQuestionsMeta.rev - 1 }); } catch (e) { refused = e.status === 409; }
    ok(refused, 'a page save on an old version is refused (409)');
    const saved = await config.setConfig('bigud', webSaved, { by: 'Settings page', expectedRev: insightsCfg.quickQuestionsMeta.rev });
    ok(saved.quickQuestionsMeta.rev === insightsCfg.quickQuestionsMeta.rev + 1 && saved.quickQuestionsMeta.by === 'Settings page', 'a page save on the current version lands, recorded as "Settings page"');
    const legacy = await config.setConfig('bigud', webSaved, {});
    ok(legacy, 'an unchanged save without a version (an old page) still works');

    // ── restore of a version from before the tabs is refused
    r = await call(client, 'list_versions');
    const preTabs = r.body.earlier.find(e => e.version === 0);
    ok(preTabs && !preTabs.restorable, 'the version from before the tabs is listed as not restorable');
    s = (await call(client, 'get_welcome_screen')).body;
    r = await call(client, 'restore_version', { restore: 0, version: s.version });
    ok(r.error && /before this screen had editable categories/.test(r.error), 'restoring a version from before the tabs is refused', r.error);

    // ── other clients: untouched
    const other = await config.getConfig('zolstock');
    ok(other.chatCategories.length === 0 && other.quickQuestionsMeta.rev === 0, 'a client nobody edited has no tabs stored (its screen works as before)');
    await client.close();
  } finally {
    server.close();
  }
}

// ── live ────────────────────────────────────────────────────────────────────

async function live(link) {
  ok(/^https:\/\/aspect-agents\.web\.app\/intelligence\/[^/]+\/chat-mcp\/[^/]+$/.test(link), 'the link is on the public site');
  const g = await fetch(link).then(r => r.text());
  ok(/chat welcome screen editor/.test(g) && !/run\.app/.test(g), 'the guide comes back through the public site, with no backend address in it');
  const client = await connect(link);
  await scenario(client, { offline: false });
  await client.close();
}

(async () => {
  const i = process.argv.indexOf('--live');
  if (i > -1) await live(process.argv[i + 1]);
  else await offline();
  console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}`);
  process.exit(failures ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
