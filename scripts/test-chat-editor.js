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

// ── offline: the corners (review of 2026-12-17) ─────────────────────────────

async function edgeCases(client, { config, chatWelcome, link }) {
  const tick = () => new Promise(res => setImmediate(res));
  // A known screen: two tabs, and one tile typed on the Settings page in English only.
  const seed = chatWelcome.normalize([
    { id: 'q-a1', icon: '💰', text: 'Sales this year', question: 'What are total sales this year?', category: 'ca', i18n: { he: { text: 'מכירות השנה', question: 'מה סך המכירות השנה?' } } },
    { id: 'q-a2', icon: '🧾', text: 'Legacy tile', question: 'How many receipts this year?', category: 'ca' },
    { id: 'q-b1', icon: '👥', text: 'Club', question: 'What share of sales this year came from club members?', category: 'cb', i18n: { he: { text: 'מועדון', question: 'איזה חלק מהמכירות השנה הגיע מחברי מועדון?' } } },
  ], [
    { id: 'ca', title: 'Sales', i18n: { he: { title: 'מכירות' } } },
    { id: 'cb', title: 'Customers', i18n: { he: { title: 'לקוחות' } } },
  ]);
  await config.setConfig('bigud', seed, { by: 'battery', note: 'edge-case seed' });
  let v = (await call(client, 'get_welcome_screen')).body.version;
  let r;
  // Each step reads the version afresh, so one failing step cannot cascade into the next.
  const cur = async () => (await call(client, 'get_welcome_screen')).body.version;

  // An English-only tile cannot silently lose the Hebrew it is given.
  r = await call(client, 'update_question', { id: 'q-a2', label: L('Receipts', 'קבלות'), version: await cur() });
  ok(r.error && /no Hebrew question/.test(r.error), 'a Hebrew label on a tile with no Hebrew question is refused, not dropped', r.error || r.body);
  r = await call(client, 'update_question', { id: 'q-a2', label: L('Receipts', 'קבלות'), question: L('How many receipts this year?', 'כמה קבלות היו השנה?'), version: await cur() });
  const a2 = r.body?.categories?.[0]?.questions?.find(q => q.id === 'q-a2');
  ok(!r.error && a2?.label.he === 'קבלות' && a2?.question.he === 'כמה קבלות היו השנה?', 'label and question together give it Hebrew', r.error);
  v = r.body.version;

  // Labels are one line on a tile.
  r = await call(client, 'create_question', { category: 'ca', icon: '🛒', label: L('  Average \n basket  ', ' סל \n ממוצע '), question: L('What was the average\n  basket this month?', 'מה היה הסל\n הממוצע החודש?'), version: await cur() });
  const created = r.body?.categories?.[0]?.questions?.find(q => q.id === r.body.createdId);
  ok(!r.error && created?.label.en === 'Average basket' && created?.label.he === 'סל ממוצע' && created?.question.en === 'What was the average basket this month?', 'line breaks and runs of spaces are folded to one space', r.error || created);
  const basket = r.body.createdId; v = r.body.version;

  // The tile order in storage follows the tabs (the Settings page lists it as stored).
  const stored = (await config.getConfig('bigud')).quickQuestions.map(q => q.category);
  ok(stored.join() === [...stored].sort((x, y) => ['ca', 'cb'].indexOf(x) - ['ca', 'cb'].indexOf(y)).join(), 'stored tiles stay grouped in tab order after an MCP edit', stored);

  // Icons: one emoji, whatever its length in code units; never words.
  for (const [icon, good] of [['abc', false], ['💰💰', false], ['7', false], ['👨‍👩‍👧‍👦', true], ['↩', true], ['🇮🇱', true], ['✦', true]]) {
    r = await call(client, 'update_question', { id: basket, icon, version: await cur() });
    ok(good ? !r.error : /one emoji/.test(r.error || ''), `icon ${JSON.stringify(icon)} is ${good ? 'accepted' : 'refused'}`, r.error);
    if (!r.error) v = r.body.version;
  }
  ok(chatWelcome.normalize([{ icon: '👨‍👩‍👧‍👦', text: 'x', question: 'y' }], []).quickQuestions[0].icon === '👨‍👩‍👧‍👦', 'a page save never cuts an emoji in half');

  // The languages in the right fields.
  r = await call(client, 'create_category', { title: L('מבצעים', 'מבצעים'), version: await cur() });
  ok(r.error && /English/.test(r.error), 'Hebrew in the English field is refused', r.error);
  r = await call(client, 'create_question', { category: 'cb', label: L('Churn', 'נטישה'), question: L('How many club members left this year?', 'How many club members left this year?'), version: await cur() });
  ok(r.error && /Hebrew/.test(r.error), 'an untranslated Hebrew question is refused', r.error);

  // The same tile twice in one tab.
  r = await call(client, 'create_question', { category: 'ca', label: L('sales THIS year', 'משהו'), question: L('Sales?', 'מכירות?'), version: await cur() });
  ok(r.error && /already has a tile/.test(r.error), 'a second tile with the same label in a tab is refused', r.error);
  r = await call(client, 'create_question', { category: 'cb', label: L('Sales this year', 'מכירות השנה'), question: L('What are total sales of club members this year?', 'מה סך המכירות לחברי מועדון השנה?'), version: await cur() });
  ok(!r.error, 'the same label in another tab is fine', r.error);
  v = r.body.version;
  const dupInB = r.body.createdId;

  // A change that changes nothing says so and makes no version.
  r = await call(client, 'rename_category', { id: 'ca', title: L('Sales', 'מכירות'), version: await cur() });
  ok(!r.error && r.body.version === v && /Nothing changed/.test(r.body.done), 'a rename to the same title: "nothing changed", same version', r.error || r.body.done);
  r = await call(client, 'restore_version', { restore: v, version: await cur() });
  ok(r.error && /as it is now/.test(r.error), 'restoring the current version says it is the screen as it is now', r.error);

  // A save on a version the screen has not reached yet.
  r = await call(client, 'rename_category', { id: 'ca', title: L('Sales 2', 'מכירות 2'), version: v + 5 });
  ok(r.error && new RegExp(`now version ${v}`).test(r.error) && !/changed by someone else/.test(r.error), 'a version from the future is named as such, with the real one', r.error);

  // Another field of the config saved at the same moment is not "someone changed the questions".
  let spurious = 0;
  for (let k = 0; k < 6; k++) {
    const op = chatWelcome.ops.renameCategory('bigud', 'battery', { id: 'cb', title: L(`Customers ${k}`, `לקוחות ${k}`), version: await cur() });
    for (let i = 0; i < k; i++) await tick();
    await config.setConfig('bigud', { brandLabel: `brand ${k}` });
    try { v = (await op).version; } catch (e) { if (e.status === 409) spurious++; else throw e; v = (await config.getConfig('bigud')).quickQuestionsMeta.rev; }
  }
  ok(spurious === 0, 'a pinned save racing an unrelated config save is retried, not refused', `${spurious} refused`);

  // The last tile on the screen: with none, the chat would show the agent's built-in tiles instead.
  for (const id of ['q-a2', basket, dupInB, 'q-b1']) {
    r = await call(client, 'delete_question', { id, version: await cur() });
    ok(!r.error, `delete ${id}`, r.error); v = r.body.version;
  }
  r = await call(client, 'delete_question', { id: 'q-a1', version: await cur() });
  ok(r.error && /last question/.test(r.error), 'the last question on the screen cannot be deleted', r.error);

  // ... nor brought back by restoring an empty screen (the Settings page can save one).
  await config.setConfig('bigud', { quickQuestions: [] }, { by: 'Settings page' });
  const emptyRev = (await config.getConfig('bigud')).quickQuestionsMeta.rev;
  await config.setConfig('bigud', seed, { by: 'battery' });
  r = await call(client, 'list_versions');
  ok(r.body.earlier.find(e => e.version === emptyRev)?.restorable === false, 'an empty screen is listed as not restorable');
  v = r.body.current.version;
  r = await call(client, 'restore_version', { restore: emptyRev, version: await cur() });
  ok(r.error && /no questions/.test(r.error), 'restoring an empty screen is refused', r.error);

  // Malformed MCP traffic is a 4xx, never a crash.
  const raw = await fetch(link, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"foo":1}' });
  ok(raw.status >= 400 && raw.status < 500, `a body that is not JSON-RPC: ${raw.status}`);
}

// ── offline: one link for every client (Shlomi, 2026-12-17) ─────────────────

async function allClients({ base, config, chatWelcome, tokens, urlFor }) {
  const builtin = require('../insights/services/chat-welcome-builtin.json');

  // The server's copy of the tab-from-words rule agrees with the screen's, tile for tile.
  const disagree = Object.entries(builtin).filter(([k]) => !k.startsWith('_'))
    .flatMap(([slug, b]) => b.quickQuestions.map((q, i) => [slug, q.text, chatWelcome.worldOf(q), b.worlds[i]]).filter(x => x[2] !== x[3]));
  ok(disagree.length === 0, `the server picks the same tab as the screen for every built-in tile (${Object.keys(builtin).length - 1} clients)`, disagree.slice(0, 3));

  // issuing
  const token = await tokens.issueForAll('Itzik');
  ok(/^[A-Za-z0-9]{10}$/.test(token), `a short plain link: /chat-mcp/<10 letters> (${`/chat-mcp/${token}`.length} characters of path)`, token);
  ok(token === await tokens.issueForAll(' Itzik '), 'the same person always gets the same link');
  const other = await tokens.issueForAll('Shlomi');
  ok(other !== token && await tokens.verifyForAll(other) === 'Shlomi' && await tokens.verifyForAll(token) === 'Itzik', 'another person gets another key; each key knows its person');
  for (const bad of ['', '   ']) {
    let threw = false; try { await tokens.issueForAll(bad); } catch (e) { threw = e.status === 400; }
    ok(threw, `no all-clients link for the name ${JSON.stringify(bad)}`);
  }

  // the gate
  const link = `${base}/chat-mcp/${token}`;
  ok((await fetch(`${base}/chat-mcp`)).status === 401, 'all-clients path without a key: 401');
  ok((await fetch(`${base}/chat-mcp/AAAAAAAAAA`)).status === 401, 'all-clients unknown key: 401');
  ok((await fetch(`${base}/chat-mcp/${token.slice(0, 9)}`)).status === 401 && (await fetch(`${base}/chat-mcp/${token}x`)).status === 401, 'a key one letter short or long: 401');
  const oneClient = (await urlFor('bigud', 'Itzik')).split('/chat-mcp/')[1];
  ok((await fetch(`${base}/chat-mcp/${oneClient}`)).status === 401, 'a one-client key on the all-clients path: 401');
  ok((await fetch(`${base}/intelligence/bigud/chat-mcp/${token}`)).status === 401, 'the all-clients key on a one-client path: 401');
  ok((await fetch(link, { method: 'DELETE' })).status === 405 && (await fetch(`${link}/x`)).status === 404, 'DELETE 405, a path under it 404');
  const g = await fetch(link).then(r => r.text());
  ok(/every Aspect client/.test(g) && /list_clients/.test(g) && /never guess/.test(g) && g.includes(`/chat-mcp/${token}`), 'its guide: every client, ask which one, never guess');

  const client = await connect(link);
  const names = (await client.listTools()).tools.map(t => t.name);
  ok(names.includes('list_clients') && names.length === 14, `14 tools, list_clients among them (${names.length})`);
  const schema = (await client.listTools()).tools.find(t => t.name === 'create_question').inputSchema;
  ok(schema.required.includes('client'), 'every client tool requires `client`');

  let r = await call(client, 'list_clients');
  const ids = (r.body.clients || []).map(c => c.client);
  ok(ids.length === 10 && ids.includes('bigud') && r.body.clients.find(c => c.client === 'thestock').nameHe === 'הסטוק', `list_clients: ${ids.length} clients with English and Hebrew names`, r.error);

  r = await call(client, 'get_welcome_screen', { client: 'Atlantis' });
  ok(r.error && /There is no client 'Atlantis'/.test(r.error) && /zolstock/.test(r.error), 'an unknown client: refused, listing the real ones', r.error);
  r = await call(client, 'get_welcome_screen', {});
  ok(r.error, 'no client: refused', r.error);

  // ZolStock, never edited (module off for it — the all-clients link does not need it): its built-in screen, by its name
  r = await call(client, 'get_welcome_screen', { client: 'Zol Stock' });
  ok(!r.error && r.body.client === 'zolstock' && r.body.version === 0 && r.body.categories.map(c => `${c.id}:${c.questions.length}`).join() === 'sales:8,inventory:4',
    'by name ("Zol Stock"): ZolStock as it shows today, 8 + 4, version 0', r.error || r.body.categories?.map(c => c.id));
  const before = r.body;
  const bigudBefore = JSON.stringify(await config.getConfig('bigud'));
  r = await call(client, 'create_question', { client: 'zolstock', category: 'inventory', icon: '📦', label: L('Dead stock', 'מלאי מת'), question: L('Which items had stock but no sales in the last 90 days?', 'אילו פריטים היו במלאי ולא נמכרו ב-90 הימים האחרונים?'), version: 0 });
  ok(!r.error && r.body.version === 1 && r.body.lastChange.by === 'Itzik' && r.body.clientName === 'Zol Stock', 'the first change saves the screen with it, recorded as Itzik', r.error);
  const after = r.body;
  const keep = s => s.categories.map(c => ({ id: c.id, title: c.title, q: c.questions.filter(q => q.id !== after.createdId) }));
  ok(JSON.stringify(keep(after)) === JSON.stringify(keep(before)), 'every tile that was there keeps its tab, place, text and id');
  ok(JSON.stringify(await config.getConfig('bigud')) === bigudBefore, 'Bigud untouched by a ZolStock change');
  r = await call(client, 'restore_version', { client: 'zolstock', restore: 0, version: 1 });
  ok(r.error && /before this screen had editable categories/.test(r.error), 'the never-edited state is not a restorable version (undo = delete the tile)', r.error);

  // TheStock-like: tiles saved on the Settings page, no tabs yet — the tabs come from their words, as on screen
  await config.setConfig('thestock', { quickQuestions: [
    { id: 'q-s1', icon: '📦', text: 'Stock value', question: 'What is the total stock value today?', i18n: { he: { text: 'שווי מלאי', question: 'מה שווי המלאי היום?' } } },
    { id: 'q-s2', icon: '👥', text: 'Club', question: 'How many club members bought this month?', i18n: { he: { text: 'מועדון', question: 'כמה חברי מועדון קנו החודש?' } } },
    { id: 'q-s3', icon: '📊', text: 'P&L', question: 'Show the profit and loss for this year', i18n: { he: { text: 'רווח והפסד', question: 'הצג רווח והפסד לשנה' } } },
  ] }, { by: 'Settings page' });
  r = await call(client, 'get_welcome_screen', { client: 'הסטוק' });
  ok(!r.error && r.body.categories.map(c => `${c.id}:${c.questions.map(q => q.id).join('+')}`).join() === 'inventory:q-s1,customers:q-s2,general:q-s3',
    'saved tiles without tabs: grouped by their words, ids kept (found by the Hebrew name)', r.error || JSON.stringify(r.body.categories?.map(c => c.id)));
  r = await call(client, 'rename_category', { client: 'thestock', id: 'general', title: L('Finance', 'כספים'), version: r.body.version });
  ok(!r.error && r.body.categories.find(c => c.id === 'general').title.he === 'כספים' && r.body.categories.length === 3, 'and the first change there saves them under those tabs', r.error);
  await client.close();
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
  app.use('/chat-mcp', require('../insights/routes/chat-editor-mcp.routes').allClients);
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

    // ── a screen nobody edited yet: shown as it is today, with ids that hold between reads
    let client = await connect(link);
    let r = await call(client, 'get_welcome_screen');
    ok(!r.error && r.body.version === 0 && /Nobody has edited/.test(r.body.notice || '') && r.body.categories.map(c => `${c.id}:${c.questions.length}`).join() === 'sales:6,customers:1,general:1',
      'a screen nobody edited shows as it is today (Bigud: 6/1/1), version 0, and says so', r.error || r.body.notice);
    const again = await call(client, 'get_welcome_screen');
    ok(JSON.stringify(again.body.categories) === JSON.stringify(r.body.categories), 'its ids are the same on every read');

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

    await edgeCases(client, { config, chatWelcome, link });
    await allClients({ base, config, chatWelcome, tokens, urlFor });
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
