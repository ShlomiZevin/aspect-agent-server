#!/usr/bin/env node
/**
 * Battery for `/builder/mcp` — the AI front door (builder/routes/mcpRoute.js).
 *
 *   node scripts/test-builder-mcp.js
 *
 * Exits 1 on any failure. See docs/guides/BUILDER_MCP_MAINTENANCE.md §6.
 *
 * Talks to the REAL platform database (.env). Writes only to Claude's own
 * test agent `zz-mcp-test` (created if absent, kept afterwards) and to a
 * throwaway `zz-mcp-born-clean` that it deletes again. It never writes to
 * any other agent.
 *
 * The write checks assert what the Builder would SHOW, not merely that a
 * call returned 200 — because the one serious bug this door has had
 * returned 200 and was invisible.
 */

require('dotenv').config({ quiet: true });
const express = require('express');
const db = require('../services/db.pg');
const bp = require('../builder/services/builderProjects');
const errorCenter = require('../builder/services/errorCenter');

const TEST_SLUG = 'zz-mcp-test';
const BORN_CLEAN_SLUG = 'zz-mcp-born-clean';
const TEST_KB = 'zz-mcp-battery-kb'; // made and wiped by the #949 checks
const TREE_CREWS = ['crew_zzmcptree1', 'crew_zzmcptree2']; // made and deleted by the #855 checks

let fails = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
}
function section(title) {
  console.log(`\n── ${title} ──`);
}

// ─── Replicas of the client's "unsaved changes" definition ─────────
//
// Mirrors bodyOfAgent / bodyOfCrew in
// aspect-react-client/src/builder/state/entityBody.ts. If those change,
// change these — otherwise the checks below test the wrong thing and pass
// anyway. Stricter than the client on purpose: the client canonicalises
// BOTH sides (BUILDER_V2.md #69); this compares against the RAW saved
// body, i.e. asserts the door stores exactly what a Builder Save would.

function bodyOfAgent(a) {
  return {
    name: a.name,
    slug: a.slug,
    spec: a.spec,
    persona: a.persona,
    personas: a.personas ?? [],
    defaultCrewId: a.defaultCrewId,
    fields: a.fields,
    domains: a.domains ?? [],
    ...((a.tags?.length) ? { tags: a.tags } : {}),
    parameters: a.parameters ?? [],
    enums: a.enums ?? [],
    cortex: a.cortex ?? [],
    snippets: a.snippets ?? [],
    ...((a.liveBrain?.panels?.length || a.liveBrain?.frame || a.liveBrain?.enabled === false)
      ? { liveBrain: a.liveBrain } : {}),
    ...((a.profiler?.panels?.length || a.profiler?.frame || a.profiler?.ask || a.profiler?.enabled === false)
      ? { profiler: a.profiler } : {}),
    ...((a.triggers?.triggers?.length || a.triggers?.enabled === false)
      ? { triggers: a.triggers } : {}),
    ...(Object.keys(a.crewTree?.parents ?? {}).length ? { crewTree: a.crewTree } : {}),
    // Model route (#984): Direct == absent.
    ...(a.modelRoute === 'vertex' ? { modelRoute: 'vertex' } : {}),
    // Data protection (#986): absent = off.
    ...(a.dataProtection ? { dataProtection: a.dataProtection } : {}),
    // Voice in the chats (#1072): absent = off.
    ...(a.voice ? { voice: a.voice } : {}),
  };
}

function bodyOfCrew(c) {
  return {
    name: c.name,
    description: c.description,
    spec: c.spec,
    persona: c.persona,
    addons: c.addons,
    fields: c.fields,
    // Data protection exception (#986): empty == absent.
    ...(c.dataProtection ? { dataProtection: c.dataProtection } : {}),
  };
}

/** Key-order-independent; drops undefined like JSON.stringify does. */
function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v).sort().filter(k => v[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
}

/** Would the Builder show "unsaved changes"? And on which keys? */
function agentDirty(agent) {
  const saved = agent.versions.find(v => v.id === agent.viewingVersionId);
  const wc = bodyOfAgent(agent);
  const sv = saved ? saved.body : {};
  const keys = [...new Set([...Object.keys(wc), ...Object.keys(sv)])].sort();
  return keys.filter(k => stable(wc[k]) !== stable(sv[k]));
}

function crewDirty(crew) {
  const saved = crew.versions.find(v => v.id === crew.viewingVersionId);
  return stable(bodyOfCrew(crew)) !== stable(saved ? saved.body : {});
}

// ─── Fixtures ──────────────────────────────────────────────────────

async function ensureTestAgent() {
  const existing = await bp.hydrateProject({ agentSlug: TEST_SLUG });
  if (existing) return;
  await bp.createProject({
    ownerUserId: 'claude-selftest',
    projectName: 'ZZ MCP test (Claude)',
    projectId: 'project_zzmcptest',
    agentId: 'agent_zzmcptest',
    agentSlug: TEST_SLUG,
    agentVersionId: 'ver_zzmcptesta',
    crewId: 'crew_zzmcptest',
    crewVersionId: 'ver_zzmcptestc',
    agentBody: {
      name: 'ZZ MCP test',
      slug: TEST_SLUG,
      spec: 'Claude\'s test agent for /builder/mcp. Safe to delete.',
      persona: '',
      defaultCrewId: 'crew_zzmcptest',
      fields: [
        { id: 'customer_name', name: 'Customer name', type: 'string', description: 'Who we are talking to' },
      ],
    },
    crewBody: { name: 'Main', description: 'Only crew', spec: 'Say hello.', persona: '', addons: [] },
  });
  console.log(`(created ${TEST_SLUG})`);
}

async function removeIfPresent(slug) {
  const p = await bp.hydrateProject({ agentSlug: slug });
  if (p) await bp.deleteProject({ projectId: p.id });
}

// ─── Run ───────────────────────────────────────────────────────────

(async () => {
  await db.initialize();
  await ensureTestAgent();

  const app = express();
  app.use('/builder/mcp', require('../builder/routes/mcpRoute'));
  // The "talk to an agent" routes call the runtime's own endpoints over
  // loopback (a simulated turn must BE a real turn), so the harness
  // mounts them too and tells the service which port it is on.
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/agents', require('../builder/routes/runtimeRoute'));
  const srv = app.listen(0);
  await new Promise(r => srv.once('listening', r));
  process.env.PORT = String(srv.address().port);
  const base = `http://127.0.0.1:${srv.address().port}/builder/mcp`;
  const simConvIds = [];

  const get = async (p, headers) => {
    const r = await fetch(base + p, { headers });
    return { status: r.status, type: r.headers.get('content-type') || '', text: await r.text() };
  };
  const post = async (p, obj) => {
    const r = await fetch(base + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(obj),
    });
    return { status: r.status, text: await r.text() };
  };
  const hydrate = slug => bp.hydrateProject({ agentSlug: slug });
  const patch = async (p, obj) => {
    const r = await fetch(base + p, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(obj),
    });
    return { status: r.status, text: await r.text() };
  };
  const taskService = require('../services/task.service');
  let testTaskId = null;
  const agentCopy = require('../builder/services/agentCopy');
  let copiedProbe = null; // a source agent the copy checks brought here — removed in finally
  /** Remove a copy the battery made: its project (when it holds nothing else), links, history. */
  const removeCopy = async slug => {
    const p = await hydrate(slug);
    if (!p) return;
    const agentId = p.agents[0].id;
    await db.query('delete from kb_links where agent_id = $1', [agentId]);
    await db.query('delete from agent_log where agent_id = $1', [agentId]);
    const others = (await db.query('select 1 from builder_agents where project_id = $1 and id <> $2', [p.id, agentId])).rows.length;
    if (others) throw new Error(`project ${p.id} holds other agents — not removing ${slug} automatically`);
    await bp.deleteProject({ projectId: p.id });
  };

  try {
    // ── surface ──
    section('entry page');
    const doc = await get('');
    check('200', doc.status === 200, `status ${doc.status}`);
    check('text/plain (readers refuse text/markdown)', /text\/plain/.test(doc.type), doc.type);
    check('starts with the title', doc.text.startsWith('# Lybi'));
    check('no unresolved template', !doc.text.includes('${'));
    check('own URLs are absolute', doc.text.includes(`${base}/agents`));
    check('points at /addons', doc.text.includes(`${base}/addons`));
    check('teaches the folder check', doc.text.includes('drafts/<agent-slug>.json'));
    check('teaches create', doc.text.includes(`POST ${base}/agents`));

    const proxied = await get('', { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'lybi.ai' });
    check('behind a proxy, URLs use the public host', proxied.text.includes('https://lybi.ai/builder/mcp/agents'));
    // Where the access lock is on, the bundle is served behind the MCP door itself
    // (mcpRoute.js entryDoc, #1027); without it, at the old public /api address.
    const bundleUrl = require('../access/settings').enabled()
      ? 'https://lybi.ai/builder/mcp/ai-bundle'
      : 'https://lybi.ai/api/builder/ai-bundle';
    check('…including the bundle URL', proxied.text.includes(bundleUrl), bundleUrl);

    section('code + addons');
    const ts = await get('/code/builder/types/index.ts');
    check('real file served', ts.status === 200 && ts.text.length > 500, `${ts.text.length} chars`);
    check('directory lists', (await get('/code/builder/addons/')).status === 200);
    check('bare /code works', (await get('/code')).status === 200);
    check('outside the allowlist → 404', (await get('/code/services/db.pg.js')).status === 404);
    check('.. traversal → 404', (await get('/code/builder/../../.env')).status === 404);
    check('missing file → 404', (await get('/code/builder/nope.js')).status === 404);

    const fs = require('fs');
    const path = require('path');
    const addonCount = fs.readdirSync(path.join(__dirname, '..', 'builder', 'addons'))
      .filter(f => f.endsWith('.addon.json')).length;
    const addons = await get('/addons');
    const served = (addons.text.match(/## builder\/addons\//g) || []).length;
    check('/addons serves every descriptor', addons.status === 200 && served === addonCount,
      `${served}/${addonCount}`);

    // ── reads ──
    section('reads');
    const list = await get('/agents');
    check('agent list', list.status === 200 && list.text.includes(TEST_SLUG));
    const one = await get(`/agents/${TEST_SLUG}`);
    let parsed = null;
    try { parsed = JSON.parse(one.text); } catch { /* checked below */ }
    check('one agent is JSON with nested crews',
      one.status === 200 && Array.isArray(parsed?.agents?.[0]?.crews));
    check('versions carry bodies', !!parsed?.agents?.[0]?.versions?.[0]?.body);
    check('conversations', (await get(`/agents/${TEST_SLUG}/conversations`)).status === 200);
    check('change log', (await get(`/agents/${TEST_SLUG}/log`)).status === 200);
    check('unknown agent → 404', (await get('/agents/definitely-not-real-xyz')).status === 404);

    // ── conversation export (task #861) — read-only, on the newest real
    // conversation that has addon runs, so every level has something to show.
    section('conversation export');
    check('entry page teaches the export', doc.text.includes(`${base}/conversations/<id>/export`));
    const { sql } = require('drizzle-orm');
    const pick = await db.getDrizzle().execute(sql`
      select conversation_id from addon_runs
      where message_id is not null and status = 'success'
      order by started_at desc limit 1`);
    const expId = (pick.rows || pick)[0]?.conversation_id;
    if (!expId) {
      check('a conversation with addon runs exists to test on', false);
    } else {
      const getJson = async p => {
        const r = await get(p);
        let body = null;
        try { body = JSON.parse(r.text); } catch { /* checked by caller */ }
        return { ...r, body };
      };
      const allRuns = b => (b?.messages || []).flatMap(m => m.addonRuns || []);
      const def = await getJson(`/conversations/${expId}/export`);
      check('default → 200 JSON', def.status === 200 && /json/.test(def.type), `status ${def.status}`);
      check('default level is outputs', def.body?.export?.include === 'outputs');
      check('header says what the format is', typeof def.body?.export?.format === 'string'
        && def.body.export.conversation?.id === Number(expId) && !!def.body.export.agent?.slug);
      check('runs nested under assistant messages, with outputs',
        allRuns(def.body).some(r => 'output' in r)
        && def.body.messages.every(m => !m.addonRuns || m.role === 'assistant'));
      check('outputs level carries no prompts', allRuns(def.body).every(r => !('prompt' in r)));
      const msgOnly = await getJson(`/conversations/${expId}/export?include=messages`);
      check('messages level: same messages, no runs',
        msgOnly.body?.messages?.length === def.body?.messages?.length
        && msgOnly.body.messages.every(m => !m.addonRuns));
      const full = await getJson(`/conversations/${expId}/export?include=full`);
      check('full level adds prompts', allRuns(full.body).some(r => typeof r.prompt === 'string' && r.prompt.length > 0));
      const direct = await require('../builder/services/conversationExport')
        .exportConversation({ conversationId: expId, include: 'outputs' });
      check('same function as the Builder button (identical runs)',
        JSON.stringify(allRuns(direct)) === JSON.stringify(allRuns(def.body)));
      check('unknown include falls back to outputs',
        (await getJson(`/conversations/${expId}/export?include=bogus`)).body?.export?.include === 'outputs');
    }
    const missing = await get('/conversations/999999999/export');
    check('unknown conversation → 404 that says where ids come from',
      missing.status === 404 && missing.text.includes('/conversations'));

    // ── knowledge bases (task #868) — reads, and the add-only connect ──
    section('knowledge bases');
    check('entry page lists the KB reads', doc.text.includes('/kbs') && doc.text.includes('config.kbNamespaces'));
    const kbsPage = await get('/kbs');
    check('every KB', kbsPage.status === 200 && kbsPage.text.includes('Knowledge bases in this environment'));
    check('hq is not offered as an agent KB', !/^- hq /m.test(kbsPage.text));
    const firstKb = (kbsPage.text.match(/^- ([a-z0-9-]+) · \d+ chunks/m) || [])[1];
    check('at least one KB to read', !!firstKb, kbsPage.text.slice(0, 200));
    check("an agent's KBs", (await get(`/agents/${TEST_SLUG}/kbs`)).status === 200);
    check('unknown agent → 404', (await get('/agents/zz-no-such-agent/kbs')).status === 404);
    if (firstKb) {
      const files = await get(`/kbs/${firstKb}/files`);
      check('files in a KB', files.status === 200 && /file \d+/.test(files.text));
      const fileId = (files.text.match(/file (\d+)/) || [])[1];
      const text = await get(`/kbs/${firstKb}/files/${fileId}`);
      check("a file's text, chunk by chunk", text.status === 200 && text.text.includes('--- chunk 0 ---'));
    }
    check('hq files refused', (await get('/kbs/hq/files')).status === 404);
    check('unknown file → 404', (await get(`/kbs/${firstKb || 'x'}/files/999`)).status === 404);
    const kbTestAgent = (await hydrate(TEST_SLUG)).agents[0];
    const linkCount = async () => (await db.query(
      'select count(*)::int n from kb_links where agent_id = $1', [kbTestAgent.id])).rows[0].n;
    const before = await linkCount();
    const bogus = await post(`/agents/${TEST_SLUG}/kbs`, { namespace: 'zz-no-such-kb' });
    check('connect a KB that does not exist → refused, nothing changed',
      bogus.status === 404 && (await linkCount()) === before, bogus.text.slice(0, 80));
    check('connect hq → refused', (await post(`/agents/${TEST_SLUG}/kbs`, { namespace: 'hq' })).status === 404);
    check('connect with no name → 400', (await post(`/agents/${TEST_SLUG}/kbs`, {})).status === 400);
    if (firstKb) {
      const c1 = await post(`/agents/${TEST_SLUG}/kbs`, { namespace: firstKb });
      const c2 = await post(`/agents/${TEST_SLUG}/kbs`, { namespace: firstKb });
      check('connect a real KB', c1.status === 200 && (await linkCount()) === before + 1, c1.text.slice(0, 80));
      check('…again is a no-op', c2.status === 200 && c2.text.includes('already') && (await linkCount()) === before + 1);
      // Leave the test agent as it was.
      await db.query('delete from kb_links where agent_id = $1 and namespace = $2', [kbTestAgent.id, firstKb]);
    }

    // #949: filling a KB and searching it, without the admin screen.
    section('knowledge-base files + search (#949)');
    check('entry page teaches upload and search', doc.text.includes('/kbs/<name>/files') && doc.text.includes('/kbs/search'));
    const kbLibrary = require('../services/kbLibrary.service');
    const vectorStore = require('../services/kb.vectorStore.service');
    const fileIds = async () => (await kbLibrary.listFiles(TEST_KB)).map(f => f.fileId);
    const chunksOf = async fileId => (await vectorStore.listVectors(TEST_KB, { fileId, limit: 1000 })).length;
    const up1 = await post(`/kbs/${TEST_KB}/files`, { fileName: 'zz-fruit.md', text: 'The zebra fruit is purple and grows only on Tuesdays in the battery orchard.' });
    check('first file creates the KB', up1.status === 200 && up1.text.includes('Created knowledge base'), up1.text.slice(0, 120));
    const firstIds = await fileIds();
    check('…recorded like an admin upload', firstIds.length === 1);
    check('…and its chunks are in this environment\'s store', firstIds.length === 1 && (await chunksOf(firstIds[0])) > 0);
    const s1 = await post('/kbs/search', { namespaces: [TEST_KB], query: 'what colour is the zebra fruit?' });
    check('search finds it, and shows what the prompt gets', s1.status === 200 && s1.text.includes('purple') && s1.text.includes('Relevant Knowledge Base Content'), s1.text.slice(0, 160));
    const up2 = await post(`/kbs/${TEST_KB}/files`, { fileName: 'zz-fruit.md', text: 'The zebra fruit is orange now.', replace: true });
    const afterReplace = await fileIds();
    check('replace swaps the file of that name', up2.status === 200 && up2.text.includes('Replaced') && afterReplace.length === 1 && afterReplace[0] !== firstIds[0], up2.text.slice(0, 120));
    check('…and the replaced file\'s chunks are gone', (await chunksOf(firstIds[0])) === 0 && (await chunksOf(afterReplace[0])) > 0);
    check('base64 upload', (await post(`/kbs/${TEST_KB}/files`, { fileName: 'zz-b.txt', base64: Buffer.from('Battery base64 file.').toString('base64') })).status === 200);
    check('upload with no content → 400', (await post(`/kbs/${TEST_KB}/files`, { fileName: 'x.txt' })).status === 400);
    check('upload with no extension → 400', (await post(`/kbs/${TEST_KB}/files`, { fileName: 'x', text: 'a' })).status === 400);
    check('upload to hq → refused', (await post('/kbs/hq/files', { fileName: 'x.txt', text: 'a' })).status === 400);
    check('search with no query → 400', (await post('/kbs/search', { namespaces: [TEST_KB] })).status === 400);
    check('search as an agent with no such retriever → 400 listing them', (await post('/kbs/search', { query: 'x', agent: TEST_SLUG, retriever: 'zz-none' })).status === 400);
    const delOne = await fetch(`${base}/kbs/${TEST_KB}/files/${afterReplace[0]}`, { method: 'DELETE' });
    check('delete a file', delOne.status === 200 && (await fileIds()).length === 1);
    check('…its chunks are gone too', (await chunksOf(afterReplace[0])) === 0);
    check('delete an unknown file → 404', (await fetch(`${base}/kbs/${TEST_KB}/files/1`, { method: 'DELETE' })).status === 404);

    // ── the Spec (task #870) ──
    section('spec');
    check('entry page offers the spec', doc.text.includes('/spec'));
    await db.query("insert into builder_spec_files (agent_id, file_name, extracted_text) values ($1, 'zz-spec.md', 'zz spec file text')", [kbTestAgent.id]);
    const specPage = await get(`/agents/${TEST_SLUG}/spec`);
    await db.query("delete from builder_spec_files where agent_id = $1 and file_name = 'zz-spec.md'", [kbTestAgent.id]);
    check('spec with attached file text', specPage.status === 200
      && specPage.text.includes('## Project spec') && specPage.text.includes('zz spec file text'), specPage.text.slice(0, 120));
    check('unknown agent spec → 404', (await get('/agents/zz-no-such-agent/spec')).status === 404);

    // ── agent write ──
    section('agent write');
    const a0 = (await hydrate(TEST_SLUG)).agents[0];
    const stamp = new Date().toISOString();
    const edited = JSON.parse(JSON.stringify(a0.versions.find(v => v.id === a0.viewingVersionId).body));
    edited.spec = `Edited by the battery at ${stamp}`;

    const w = await post(`/agents/${TEST_SLUG}`, { body: edited, description: 'battery' });
    check('200', w.status === 200, `status ${w.status}`);
    check('reply says it is not live', /NOT live/.test(w.text));

    const a1 = (await hydrate(TEST_SLUG)).agents[0];
    check('one new version', a1.versions.length === a0.versions.length + 1,
      `${a0.versions.length} → ${a1.versions.length}`);
    check('ACTIVE moved', a1.activeVersionId !== a0.activeVersionId);
    check('PUBLISHED did not move', (a1.publishedVersionId ?? null) === (a0.publishedVersionId ?? null));
    check('THE BUILDER SHOWS THE EDIT (working copy)', a1.spec === edited.spec, a1.spec);
    check('previous version intact',
      a1.versions.find(v => v.id === a0.activeVersionId).body.spec !== edited.spec);
    const dirty1 = agentDirty(a1);
    check('no phantom "unsaved changes"', dirty1.length === 0, dirty1.join(', '));

    // ── crew write ──
    section('crew write');
    const c0 = a1.crews[0];
    const crewEdited = JSON.parse(JSON.stringify(c0.versions.find(v => v.id === c0.viewingVersionId).body));
    crewEdited.spec = `Crew edited by the battery at ${stamp}`;
    const wc = await post(`/agents/${TEST_SLUG}/crews/${c0.id}`, { body: crewEdited, description: 'battery' });
    check('200', wc.status === 200, `status ${wc.status}`);

    const a2 = (await hydrate(TEST_SLUG)).agents[0];
    const c1 = a2.crews.find(c => c.id === c0.id);
    check('one new version', c1.versions.length === c0.versions.length + 1);
    check('ACTIVE moved', c1.activeVersionId !== c0.activeVersionId);
    check('PUBLISHED did not move', (c1.publishedVersionId ?? null) === (c0.publishedVersionId ?? null));
    check('THE BUILDER SHOWS THE EDIT', c1.spec === crewEdited.spec);
    check('no phantom "unsaved changes"', !crewDirty(c1));
    // #923: one version number per agent — the crew's new version and the
    // agent's share the next number, past anything either had.
    const num = (e, id) => e.versions.find(v => v.id === id)?.number;
    const agentNum = num(a2, a2.activeVersionId);
    const crewNum = num(c1, c1.activeVersionId);
    const priorMax = Math.max(...a1.versions.map(v => v.number), ...a1.crews.flatMap(c => c.versions.map(v => v.number)));
    check('agent and crew share one new version number', agentNum === crewNum && crewNum === priorMax + 1,
      `agent v${agentNum}, crew v${crewNum}, previous highest v${priorMax}`);
    check('…and the agent kept its setup', a2.spec === edited.spec);

    // #952: an open Builder spots a save made here by the head's version ids
    // — ids it has never held. So the head must name exactly the new ones.
    section('outside-save head (#952)');
    const head = await bp.agentHead({ agentSlug: TEST_SLUG });
    const seenBefore = new Set([...a1.versions.map(v => v.id), ...a1.crews.flatMap(c => [c.id, ...c.versions.map(v => v.id)])]);
    check('head names the active versions', head.activeVersionId === a2.activeVersionId
      && head.crews.find(c => c.id === c0.id)?.activeVersionId === c1.activeVersionId);
    const unseen = [head.activeVersionId, ...head.crews.flatMap(c => [c.id, c.activeVersionId])].filter(id => id && !seenBefore.has(id));
    check('a screen opened before the save sees exactly the new ids', unseen.length === 2
      && unseen.includes(a2.activeVersionId) && unseen.includes(c1.activeVersionId), unseen.join(', '));
    check('…with its number', head.number === agentNum, `v${head.number}`);
    check('head of an unknown agent is null', (await bp.agentHead({ agentSlug: 'zz-no-such-agent' })) === null);

    section('thinking domains (#1073)');
    const thinkingRead = await get(`/agents/${TEST_SLUG}/thinking`);
    check('GET /thinking lists the domains', thinkingRead.status === 200 && thinkingRead.text.startsWith('# Thinking domains of'), thinkingRead.text.slice(0, 80));
    check('entry page teaches /thinking', doc.text.includes(`${base}/agents/<slug>/thinking`));

    // ── crew tree (#855) — the CREWS sidebar's display-only hierarchy ──
    // Two extra crews on the test agent (deleted again in `finally`).
    section('crew tree (#855)');
    check('entry page teaches the crew tree', doc.text.includes(`${base}/agents/<slug>/crew-tree`) && doc.text.includes('display only'));
    const t0 = (await hydrate(TEST_SLUG)).agents[0];
    const parentId = t0.crews[0].id;
    for (const id of TREE_CREWS) {
      await bp.createCrew({ agentId: t0.id, crewId: id, versionId: `ver_${id.slice(5)}`, body: { name: id, description: '', spec: '', addons: [], fields: [] } });
    }
    const [kidA, kidB] = TREE_CREWS;
    const tv0 = (await hydrate(TEST_SLUG)).agents[0];
    const nested = await post(`/agents/${TEST_SLUG}/crew-tree`, { parents: { [kidA]: parentId, [kidB]: kidA } });
    const tv1 = (await hydrate(TEST_SLUG)).agents[0];
    check('write → 200, shows the tree', nested.status === 200 && nested.text.includes(`  - ${kidA}`) && nested.text.includes(`    - ${kidB}`), nested.text.slice(0, 200));
    check('stored as crewTree.parents', tv1.crewTree?.parents?.[kidA] === parentId && tv1.crewTree?.parents?.[kidB] === kidA, JSON.stringify(tv1.crewTree));
    check('in place — no new version', tv1.versions.length === tv0.versions.length && tv1.activeVersionId === tv0.activeVersionId);
    check('no phantom "unsaved changes" after a tree write', agentDirty(tv1).length === 0, agentDirty(tv1).join(', '));
    const treeRead = await get(`/agents/${TEST_SLUG}/crew-tree`);
    check('read → indented tree', treeRead.status === 200 && treeRead.text.includes(`    - ${kidB}`));
    const loop = await post(`/agents/${TEST_SLUG}/crew-tree`, { parents: { [parentId]: kidB } });
    check('a loop is refused, nothing changed', loop.status === 400 && /loop/.test(loop.text)
      && !(await hydrate(TEST_SLUG)).agents[0].crewTree.parents[parentId], loop.text.slice(0, 120));
    check('an unknown crew is refused', (await post(`/agents/${TEST_SLUG}/crew-tree`, { parents: { crew_nope: parentId } })).status === 400);
    // A whole-body save that does not mention crewTree must keep it (#965-style wipe).
    const keepBody = JSON.parse(JSON.stringify(tv1.versions.find(v => v.id === tv1.activeVersionId).body));
    delete keepBody.crewTree;
    keepBody.spec = `Tree battery at ${stamp}`;
    const kept = await post(`/agents/${TEST_SLUG}`, { body: keepBody, description: 'battery (tree kept)' });
    const tv2 = (await hydrate(TEST_SLUG)).agents[0];
    check('a body save without crewTree KEEPS the tree', kept.status === 200 && tv2.crewTree?.parents?.[kidB] === kidA, JSON.stringify(tv2.crewTree));
    const badBody = { ...keepBody, crewTree: { parents: { [kidA]: kidA } } };
    check('a body save with a bad crewTree is refused', (await post(`/agents/${TEST_SLUG}`, { body: badBody })).status === 400);
    const moved = await post(`/agents/${TEST_SLUG}/crew-tree`, { parents: { [kidB]: null }, order: [kidB, parentId, kidA] });
    const tv3 = (await hydrate(TEST_SLUG)).agents[0];
    check('null = back to top level; order reorders', moved.status === 200 && !tv3.crewTree.parents[kidB]
      && tv3.crews.map(c => c.id).filter(id => [kidB, parentId, kidA].includes(id)).join() === [kidB, parentId, kidA].join(), tv3.crews.map(c => c.id).join());
    const cleared = await post(`/agents/${TEST_SLUG}/crew-tree`, { parents: {}, replace: true });
    const tv4 = (await hydrate(TEST_SLUG)).agents[0];
    check('replace with {} clears it (empty == absent)', cleared.status === 200 && tv4.crewTree === undefined
      && !('crewTree' in tv4.versions.find(v => v.id === tv4.activeVersionId).body));
    const runtimeDir = require('path').join(__dirname, '..', 'builder', 'runtime');
    check('the runtime never reads it', !require('fs').readdirSync(runtimeDir).filter(f => f.endsWith('.js'))
      .some(f => /crewTree/.test(require('fs').readFileSync(require('path').join(runtimeDir, f), 'utf8'))));

    // ── model route (#984) — Direct / Vertex. Versioned writes; the offline
    // request-level proof is scripts/test-vertex-route.js. ──
    section('model route (#984)');
    check('entry page teaches the model route', doc.text.includes(`${base}/agents/<slug>/model-route`) && doc.text.includes('modelRoute'));
    const mr0 = await get(`/agents/${TEST_SLUG}/model-route`);
    check('read → 200, says the route', mr0.status === 200 && /Model route: (DIRECT|VERTEX)/.test(mr0.text), mr0.text.slice(0, 160));
    check('a bad route is refused', (await post(`/agents/${TEST_SLUG}/model-route`, { route: 'sometimes' })).status === 400);
    const mrV = await post(`/agents/${TEST_SLUG}/model-route`, { route: 'vertex', description: 'battery (vertex)' });
    const mv1 = (await hydrate(TEST_SLUG)).agents[0];
    check('set vertex → new active version with modelRoute "vertex"', mrV.status === 200 && mv1.modelRoute === 'vertex'
      && mv1.versions.find(v => v.id === mv1.activeVersionId).body.modelRoute === 'vertex', mrV.text.slice(0, 200));
    check('no phantom "unsaved changes" on a Vertex agent', agentDirty(mv1).length === 0, agentDirty(mv1).join(', '));
    const mvBody = JSON.parse(JSON.stringify(mv1.versions.find(v => v.id === mv1.activeVersionId).body));
    delete mvBody.modelRoute;
    mvBody.spec = `Route battery at ${stamp}`;
    await post(`/agents/${TEST_SLUG}`, { body: mvBody, description: 'battery (route kept)' });
    check('a body save without modelRoute KEEPS Vertex', (await hydrate(TEST_SLUG)).agents[0].modelRoute === 'vertex');
    const mrD = await post(`/agents/${TEST_SLUG}/model-route`, { route: 'direct', description: 'battery (direct)' });
    const mv2 = (await hydrate(TEST_SLUG)).agents[0];
    check('set direct → the key is removed (Direct == absent)', mrD.status === 200 && mv2.modelRoute === undefined
      && !('modelRoute' in mv2.versions.find(v => v.id === mv2.activeVersionId).body));

    // ── data protection (#986) — agent settings + crew exception, versioned
    // writes on the test agent only; ends cleared. Offline proof of the gate
    // itself: scripts/test-data-protection.js. ──
    section('data protection (#986)');
    check('entry page teaches data protection', doc.text.includes(`${base}/agents/<slug>/data-protection`) && doc.text.includes('dataProtection'));
    const dp0 = await get(`/agents/${TEST_SLUG}/data-protection`);
    check('read → 200, says the status', dp0.status === 200 && /Status: (ON|OFF)/.test(dp0.text), dp0.text.slice(0, 160));
    check('an unknown detector is refused', (await post(`/agents/${TEST_SLUG}/data-protection`, { detectors: { ssn: true } })).status === 400);
    const dpOn = await post(`/agents/${TEST_SLUG}/data-protection`, { enabled: true, detectors: { phone: true }, description: 'battery (protection on)' });
    const dv1 = (await hydrate(TEST_SLUG)).agents[0];
    check('set → new active version with dataProtection', dpOn.status === 200 && dv1.dataProtection?.enabled === true
      && dv1.versions.find(v => v.id === dv1.activeVersionId).body.dataProtection?.detectors?.phone === true, dpOn.text.slice(0, 200));
    check('no phantom "unsaved changes" with protection on', agentDirty(dv1).length === 0, agentDirty(dv1).join(', '));
    const dpCrew = dv1.crews[0];
    const dpEx = await post(`/agents/${TEST_SLUG}/crews/${dpCrew.id}/data-protection`, { detectors: { il_id: false }, description: 'battery (crew exception)' });
    const dv2 = (await hydrate(TEST_SLUG)).agents[0];
    const dc2 = dv2.crews.find(c => c.id === dpCrew.id);
    check('crew exception saved on that crew', dpEx.status === 200 && dc2.dataProtection?.detectors?.il_id === false, dpEx.text.slice(0, 200));
    check('no phantom "unsaved changes" on the crew', !crewDirty(dc2));
    const dpBody = JSON.parse(JSON.stringify(dv2.versions.find(v => v.id === dv2.activeVersionId).body));
    delete dpBody.dataProtection;
    await post(`/agents/${TEST_SLUG}`, { body: dpBody, description: 'battery (protection kept)' });
    check('a body save without dataProtection KEEPS it', (await hydrate(TEST_SLUG)).agents[0].dataProtection?.enabled === true);
    const dpTest = await post('/protection/test', { text: 'my id is 123456782', agent: TEST_SLUG, crewId: dpCrew.id });
    check('test in the crew with the ID exception passes', /^PASSES/.test(dpTest.text), dpTest.text.slice(0, 120));
    const dpEv = await get(`/agents/${TEST_SLUG}/protection-events?days=7`);
    check('the block report reads (table exists)', dpEv.status === 200 && /blocked message/.test(dpEv.text), dpEv.text.slice(0, 160));
    await post(`/agents/${TEST_SLUG}/crews/${dpCrew.id}/data-protection`, { clear: true, description: 'battery (crew exception cleared)' });
    await post(`/agents/${TEST_SLUG}/data-protection`, { clear: true, description: 'battery (protection cleared)' });
    const dv3 = (await hydrate(TEST_SLUG)).agents[0];
    check('cleared → both keys gone', dv3.dataProtection === undefined && dv3.crews.find(c => c.id === dpCrew.id).dataProtection === undefined);

    // ── voice in the chats (#1072) — versioned writes on the test agent
    // only; ends cleared. The routes themselves: scripts/test-agent-voice.js. ──
    section('voice in the chats (#1072)');
    check('entry page teaches the voice', doc.text.includes(`${base}/agents/<slug>/voice`) && doc.text.includes('readAloud') && doc.text.includes('pronunciation table'));
    const vo0 = await get(`/agents/${TEST_SLUG}/voice`);
    check('read → 200, says what customers get', vo0.status === 200 && /Customers \(the PUBLISHED version\)/.test(vo0.text), vo0.text.slice(0, 160));
    check('a bad voice id is refused', (await post(`/agents/${TEST_SLUG}/voice`, { enabled: true, voiceId: 'no!' })).status === 400);
    check('an unknown key is refused', (await post(`/agents/${TEST_SLUG}/voice`, { enabled: true, speed: 2 })).status === 400);
    const voOn = await post(`/agents/${TEST_SLUG}/voice`, { enabled: true, record: false, say: { Lybi: 'Libi', Aspect: 'Aspekt' }, description: 'battery (voice on)' });
    const vv1 = (await hydrate(TEST_SLUG)).agents[0];
    check('set → new active version with voice (defaults left out)', voOn.status === 200 && vv1.voice?.enabled === true && vv1.voice?.record === false
      && !('readAloud' in vv1.voice) && !('voiceId' in vv1.voice) && vv1.voice?.say?.Lybi === 'Libi', voOn.text.slice(0, 200));
    check('no phantom "unsaved changes" with the voice on', agentDirty(vv1).length === 0, agentDirty(vv1).join(', '));
    await post(`/agents/${TEST_SLUG}/voice`, { say: { Aspect: null }, description: 'battery (say merge)' });
    const vv2 = (await hydrate(TEST_SLUG)).agents[0];
    check('say merges; null removes one word', vv2.voice?.say?.Lybi === 'Libi' && !('Aspect' in (vv2.voice?.say || {})) && vv2.voice?.record === false);
    const voBody = JSON.parse(JSON.stringify(vv2.versions.find(v => v.id === vv2.activeVersionId).body));
    delete voBody.voice;
    await post(`/agents/${TEST_SLUG}`, { body: voBody, description: 'battery (voice kept)' });
    check('a body save without voice KEEPS it', (await hydrate(TEST_SLUG)).agents[0].voice?.enabled === true);
    check('a body save with a bad voice is refused', (await post(`/agents/${TEST_SLUG}`, { body: { ...voBody, voice: { enabled: 'yes' } } })).status === 400);
    await post(`/agents/${TEST_SLUG}/voice`, { clear: true, description: 'battery (voice cleared)' });
    check('cleared → the key is gone', (await hydrate(TEST_SLUG)).agents[0].voice === undefined);

    // ── Guardrail add-on (#963) — discoverable and documented. The runtime
    // itself is proven offline by scripts/test-guardrail.js. ──
    section('guardrail add-on (#963)');
    check('entry page teaches the Guardrail', doc.text.includes('Guardrail add-on') && doc.text.includes('holdReply'));
    const grAddons = await get('/addons');
    check('/addons lists the guardrail with its config', grAddons.status === 200 && grAddons.text.includes('guardrail')
      && grAddons.text.includes('holdReply') && grAddons.text.includes('escalateTo'));
    const tokens = await get('/code/builder/promptPlaceholders.json');
    check('{{reply}} is in the prompt tokens', tokens.status === 200 && tokens.text.includes('{{reply}}'));

    // ── Several values (#947) — documented, round-trips, no phantom dirty.
    // The runtime (writes, {{dc:…}} injection, conditions, run record) is
    // proven offline by scripts/test-multi-value-fields.js. ──
    section('several values (#947)');
    check('entry page teaches several values', doc.text.includes('multiple: true') && doc.text.includes('targetedKb')
      && doc.text.includes('replaces the old one'));
    check('types say FieldDef.multiple', (await get('/code/builder/types/index.ts')).text.includes('multiple?: boolean'));
    check('{{dc:…}} tokens document the multi-value rendering', tokens.text.includes('MULTI-VALUE field'));
    const svA = (await hydrate(TEST_SLUG)).agents[0];
    const svBody = JSON.parse(JSON.stringify(svA.versions.find(v => v.id === svA.activeVersionId).body));
    const svEnum = { id: 'enum_zzmv', name: 'zz_mv_motives', sections: [{ name: 'path' }], values: [
      { id: 'zzmv1', value: 'business', sectionTexts: { path: 'P-b' } }, { id: 'zzmv2', value: 'savings', sectionTexts: { path: 'P-s' } }] };
    svBody.enums = [...(svBody.enums || []).filter(e => e.id !== svEnum.id), svEnum];
    svBody.fields = [...(svBody.fields || []).filter(f => f.id !== 'f_zzmv'),
      { id: 'f_zzmv', name: 'zz_motives', type: 'enum', enumType: svEnum.id, source: 'explicit', howToExtract: 'every motive', multiple: true }];
    const svW = await post(`/agents/${TEST_SLUG}`, { body: svBody, description: 'battery (several values)' });
    const svB = (await hydrate(TEST_SLUG)).agents[0];
    check('a field with multiple: true saves and the Builder shows it', svW.status === 200
      && svB.fields.some(f => f.id === 'f_zzmv' && f.multiple === true), svW.text.slice(0, 160));
    check('no phantom "unsaved changes" with a multi-value field', agentDirty(svB).length === 0, agentDirty(svB).join(', '));
    const svClean = JSON.parse(JSON.stringify(svB.versions.find(v => v.id === svB.activeVersionId).body));
    svClean.fields = (svClean.fields || []).filter(f => f.id !== 'f_zzmv');
    svClean.enums = (svClean.enums || []).filter(e => e.id !== svEnum.id);
    await post(`/agents/${TEST_SLUG}`, { body: svClean, description: 'battery (several values removed)' });
    check('…and is removed again', !(await hydrate(TEST_SLUG)).agents[0].fields.some(f => f.id === 'f_zzmv'));

    // ── create ──
    section('create');
    await removeIfPresent(BORN_CLEAN_SLUG);
    const cr = await post('/agents', { name: 'ZZ MCP born clean' });
    check('200', cr.status === 200, `status ${cr.status}`);
    const born = await hydrate(BORN_CLEAN_SLUG);
    check('exists under the derived slug', !!born, BORN_CLEAN_SLUG);
    if (born) {
      const d = agentDirty(born.agents[0]);
      check('clean at birth — no phantom notice', d.length === 0, d.join(', '));
      check('its crew is clean too', !crewDirty(born.agents[0].crews[0]));
    }
    check('duplicate name → 409', (await post('/agents', { name: 'ZZ MCP born clean' })).status === 409);
    check('no name → 400', (await post('/agents', {})).status === 400);
    await removeIfPresent(BORN_CLEAN_SLUG);
    check('throwaway removed', !(await hydrate(BORN_CLEAN_SLUG)));

    // ── task board ──
    // Opened AS Claude and assigned TO Claude: the board only notifies
    // (and emails) when assignee ≠ opener, so this reaches nobody.
    // Deleted in `finally`.
    section('task board');
    const people = await get('/people');
    check('roster lists Shlomi and Claude',
      people.status === 200 && people.text.includes('- Shlomi') && people.text.includes('- Claude'));
    check('task list', (await get('/tasks')).status === 200);
    check('attention for a real name', (await get('/tasks/attention?name=Claude')).status === 200);
    const nobody = await get('/tasks/attention?name=Nobody');
    check('attention for an unknown name → 400 listing the roster',
      nobody.status === 400 && nobody.text.includes('Shlomi'));

    check('open: unknown opener → 400', (await post('/tasks', { opener: 'Nobody', title: 'x' })).status === 400);
    check('open: no title → 400', (await post('/tasks', { opener: 'Claude' })).status === 400);
    check('open: assignee not Shlomi/opener → 400',
      (await post('/tasks', { opener: 'Claude', assignee: 'Kosta', title: 'x' })).status === 400);
    check('open: bad type → 400',
      (await post('/tasks', { opener: 'Claude', assignee: 'Claude', title: 'x', type: 'goal' })).status === 400);

    const opened = await post('/tasks', {
      opener: 'claude',            // lower-case on purpose: must resolve to the roster spelling
      assignee: 'Claude',
      title: 'ZZ battery task — safe to delete',
      description: 'First paragraph.\n\nSecond paragraph.',
      type: 'test',
      priority: 'low',
    });
    check('open → 200', opened.status === 200, opened.text.slice(0, 80));
    testTaskId = Number((opened.text.match(/#(\d+)/) || [])[1]) || null;
    const stored = testTaskId ? await taskService.getTask(testTaskId) : null;
    check('stored with the roster spelling of the opener', stored?.opener === 'Claude', stored?.opener);
    check('starts in todo', stored?.status === 'todo');
    check('description stored as board HTML',
      stored?.description === '<p>First paragraph.</p><p>Second paragraph.</p>', stored?.description);
    check('readable back', testTaskId && (await get(`/tasks/${testTaskId}`)).text.includes('Second paragraph.'));

    // #954: files on a task — attached here, listed on the task, gone with it.
    if (testTaskId) {
      check('entry page teaches attaching a file', doc.text.includes('/tasks/<id>/files'));
      check('attach: unknown person → 400', (await post(`/tasks/${testTaskId}/files`, { by: 'Nobody', fileName: 'a.txt', text: 'x' })).status === 400);
      check('attach: no content → 400', (await post(`/tasks/${testTaskId}/files`, { by: 'Claude', fileName: 'a.txt' })).status === 400);
      check('attach to an unknown task → 404', (await post('/tasks/999999999/files', { by: 'Claude', fileName: 'a.txt', text: 'x' })).status === 404);
      const att = await post(`/tasks/${testTaskId}/files`, { by: 'claude', fileName: 'zz-export.json', text: '{"battery":true}' });
      check('attach a text file', att.status === 200 && att.text.includes('Attached "zz-export.json"'), att.text.slice(0, 100));
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
      check('attach a base64 image', (await post(`/tasks/${testTaskId}/files`, { by: 'Claude', fileName: 'zz-dot.png', base64: png.toString('base64') })).status === 200);
      const withFiles = await get(`/tasks/${testTaskId}`);
      check('the task lists its files with an address', withFiles.text.includes('## Files (2)') && withFiles.text.includes(`/api/tasks/${testTaskId}/attachments/`), withFiles.text.slice(0, 200));
      const attList = await require('../services/taskAttachments.service').list(testTaskId);
      check('…stored with the roster spelling and the right type', attList[0]?.uploadedBy === 'Claude' && attList[1]?.mimeType === 'image/png');
      const rm = await fetch(`${base}/tasks/${testTaskId}/files/${attList[0].id}`, { method: 'DELETE' });
      check('remove a file', rm.status === 200 && (await require('../services/taskAttachments.service').list(testTaskId)).length === 1);
      check('remove an unknown file → 404', (await fetch(`${base}/tasks/${testTaskId}/files/1`, { method: 'DELETE' })).status === 404);
    }

    if (testTaskId) {
      check('edit by someone else → 403',
        (await patch(`/tasks/${testTaskId}`, { name: 'Shlomi', priority: 'high' })).status === 403);
      check('edit status → 400 (not the opener\'s to change)',
        (await patch(`/tasks/${testTaskId}`, { name: 'Claude', status: 'done' })).status === 400);
      const ed = await patch(`/tasks/${testTaskId}`, { name: 'Claude', priority: 'high' });
      check('edit by the opener → 200', ed.status === 200, ed.text.slice(0, 80));
      check('…and it stuck', (await taskService.getTask(testTaskId))?.priority === 'high');

      // #931: Codex writes Markdown, and once wrote a <messageId> placeholder
      // that made the whole text pass for HTML and land as one block.
      const md = '## Steps\n1. Open the run\n2. Read <messageId> and the **raw** output\n\n- uses `overrideCrewBody`';
      const mdEd = await patch(`/tasks/${testTaskId}`, { name: 'Claude', description: md });
      const mdStored = (await taskService.getTask(testTaskId))?.description;
      check('Markdown description → board HTML (heading, numbered list, bold, code, bullets)',
        mdEd.status === 200 && mdStored === '<h3>Steps</h3><ol><li>Open the run</li><li>Read &lt;messageId&gt; and the <b>raw</b> output</li></ol><ul><li>uses <code>overrideCrewBody</code></li></ul>',
        mdStored);
      check('…reads back as Markdown-shaped text',
        (await get(`/tasks/${testTaskId}`)).text.includes('- Read <messageId> and the **raw** output'));
    }
    check('unknown task → 404', (await get('/tasks/999999999')).status === 404);

    // ── partner domains (guard only — the CORS effect itself is proven by
    //    scripts/test-partner-cors.js) ──
    section('partner domains');
    const prevSecret = process.env.PARTNER_DOMAIN_SECRET;
    delete process.env.PARTNER_DOMAIN_SECRET;
    check('no secret configured → 503 (switched off)',
      (await post('/domains', { origin: 'https://zz.example', secret: 'x' })).status === 503);
    process.env.PARTNER_DOMAIN_SECRET = 'battery-secret-value';
    check('wrong secret → 403',
      (await post('/domains', { origin: 'https://zz.example', secret: 'nope' })).status === 403);
    check('bad origin → 400',
      (await post('/domains', { origin: 'https://zz.example/path', secret: 'battery-secret-value' })).status === 400);
    check('entry page teaches the chat API', doc.text.includes('Building your own chat'));
    if (prevSecret === undefined) delete process.env.PARTNER_DOMAIN_SECRET;
    else process.env.PARTNER_DOMAIN_SECRET = prevSecret;

    // ── talking to an agent (task #894) — no model turn is run here ──
    section('talking to an agent');
    check('entry page teaches testing', doc.text.includes('## Testing an agent') && doc.text.includes(`POST ${base}/agents/<slug>/conversations`));
    check('entry page names the default model', doc.text.includes(require('../services/models.service').EVERYDAY_MODEL));
    // #975: model taglines + legacy models
    check('entry page explains model notes and legacy models', doc.text.includes('strength —') && doc.text.includes('`legacy: true`'));
    {
      const ms = require('../services/models.service');
      const listed = ms.listForApi().models;
      check('every listed model has a tagline ending in a cost tier', listed.every(m => / · \${1,5}$/.test(m.notes || '')),
        listed.filter(m => !/ · \${1,5}$/.test(m.notes || '')).map(m => m.id).join(', '));
      check('legacy models are still listed (selectable)', listed.some(m => m.legacy));
      check('every provider with a current model offers it first', ms.listForApi().providers.every(p => !p.models.some(m => !m.legacy) || !p.models[0].legacy));
      check('defaults are current models, not legacy', ['gpt-5.6-terra', 'gpt-4o-mini', 'claude-sonnet-4-6', ms.EVERYDAY_MODEL].every(id => ms.getModel(id) && !ms.getModel(id).legacy));
    }
    check('entry page teaches the shared knowledge', doc.text.includes('## The shared knowledge') && doc.text.includes('lybi-knowledge'));
    check('agent list ends with the knowledge reminder', (await get('/agents')).text.includes('lybi-knowledge'));

    check('unknown person → 400 listing the roster',
      (await post(`/agents/${TEST_SLUG}/conversations`, { name: 'zz-nobody' })).status === 400);
    check('unsaved "viewing" version → 400',
      (await post(`/agents/${TEST_SLUG}/conversations`, { name: 'Claude', version: 'viewing' })).status === 400);
    const noCrew = await post(`/agents/${TEST_SLUG}/conversations`, { name: 'Claude', startCrew: 'zz-nope' });
    check('unknown crew → 404 naming the real crews',
      noCrew.status === 404 && noCrew.text.includes('crew_zzmcptest'), noCrew.text.slice(0, 80));
    check('unknown agent → 404',
      (await post('/agents/definitely-not-real-xyz/conversations', { name: 'Claude' })).status === 404);

    const started = await post(`/agents/${TEST_SLUG}/conversations`,
      { name: 'claude', version: 'published', label: 'battery', startCrew: 'crew_zzmcptest' });
    const sim = started.status === 201 ? JSON.parse(started.text) : {};
    check('start → 201 with an id', started.status === 201 && Number.isInteger(sim.conversationId), started.text.slice(0, 80));
    if (sim.conversationId) {
      simConvIds.push(sim.conversationId);
      const { conversations } = require('../db/schema');
      const { eq } = require('drizzle-orm');
      const [row] = await db.getDrizzle().select().from(conversations).where(eq(conversations.id, sim.conversationId));
      const meta = row?.metadata || {};
      check('stamped as a simulation', meta.kind === 'simulation');
      check('records who ran it, in the roster spelling', meta.simulation?.by === 'Claude', meta.simulation?.by);
      check('records the version', meta.simulation?.version === 'published' && sim.version === 'published');
      check('label is the conversation name', meta.name === 'battery');
      check('starts in the requested crew', meta.currentCrewId === 'crew_zzmcptest');
      check('empty message → 400', (await post(`/conversations/${sim.conversationId}/messages`, { text: '  ' })).status === 400);
      const st = await get(`/conversations/${sim.conversationId}/state`);
      const state = st.status === 200 ? JSON.parse(st.text) : {};
      check('state readable', st.status === 200 && state.kind === 'simulation' && state.crew?.id === 'crew_zzmcptest', st.text.slice(0, 80));
      const adminList = await fetch(`http://127.0.0.1:${process.env.PORT}/api/agents/${TEST_SLUG}/admin/conversations?limit=20`).then(r => r.json());
      check('admin list reports source "simulation"',
        adminList.conversations?.find(c => c.id === sim.conversationId)?.source === 'simulation');
    }

    // A conversation NOT born here must be read-only through this door.
    const realRes = await fetch(`http://127.0.0.1:${process.env.PORT}/api/agents/${TEST_SLUG}/conversations`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerUserId: 'zz-mcp-battery-user' }),
    }).then(r => r.json());
    if (realRes.conversationId) {
      simConvIds.push(realRes.conversationId);
      const w = await post(`/conversations/${realRes.conversationId}/messages`, { text: 'hello' });
      check('writing into a non-simulated conversation → 403', w.status === 403, w.text.slice(0, 80));
      check('…but its state can be read', (await get(`/conversations/${realRes.conversationId}/state`)).status === 200);
    }
    check('message to unknown conversation → 404', (await post('/conversations/999999999/messages', { text: 'hi' })).status === 404);
    check('user-reply without a persona → 400', (await post('/simulate/user-reply', { goal: 'x' })).status === 400);
    check('user-reply with an unknown model → 400',
      (await post('/simulate/user-reply', { persona: 'x', model: 'zz-not-a-model' })).status === 400);

    // ── simulation jobs (task #897) — refusals and reads only; a released
    //    job would run a model. Job logic: scripts/test-simulation-jobs.js ──
    section('simulation jobs');
    check('entry page teaches releasing a simulation', doc.text.includes(`POST ${base}/simulations`) && doc.text.includes('Admin →\nSimulations'));
    check('release without a person → 400', (await post('/simulations', { agent: TEST_SLUG, persona: 'x' })).status === 400);
    check('release without an agent → 400', (await post('/simulations', { name: 'Claude', persona: 'x' })).status === 400);
    check('release without a scenario → 400', (await post('/simulations', { name: 'Claude', agent: TEST_SLUG })).status === 400);
    check('persona AND lines → 400', (await post('/simulations', { name: 'Claude', agent: TEST_SLUG, persona: 'x', lines: ['hi'] })).status === 400);
    check('unknown model → 400', (await post('/simulations', { name: 'Claude', agent: TEST_SLUG, persona: 'x', model: 'zz-not-a-model' })).status === 400);
    check('unknown simulation → 404', (await get('/simulations/999999999')).status === 404);
    check('an agent\'s simulations list reads', (await get(`/agents/${TEST_SLUG}/simulations`)).status === 200);

    // ── load tests (task #902) — estimate, refusals and reads only; a released
    //    run would spend tokens. Run logic: scripts/test-load-tests.js ──
    section('load tests');
    check('entry page teaches load tests and asks to check with the person first',
      doc.text.includes(`POST ${base}/load-tests`) && doc.text.includes(`${base}/load-tests/estimate`) && /Ask the person before\s+starting one/.test(doc.text));
    const est = await post('/load-tests/estimate', { agent: TEST_SLUG, conversations: 3 });
    const estJson = JSON.parse(est.text || '{}');
    check('estimate answers with a cost, the cap and its basis', est.status === 200 && typeof estJson.usd === 'number' && estJson.capUsd === 20 && !!estJson.basis, est.text.slice(0, 120));
    check('estimate without an agent → 400', (await post('/load-tests/estimate', { conversations: 3 })).status === 400);
    check('release without a person → 400', (await post('/load-tests', { agent: TEST_SLUG, conversations: 2 })).status === 400);
    check('release without an agent → 400', (await post('/load-tests', { name: 'Claude', conversations: 2 })).status === 400);
    const tooMany = await post('/load-tests', { name: 'Claude', agent: TEST_SLUG, conversations: 21 });
    check('21 conversations → 400 with a sentence', tooMany.status === 400 && /1 to 20/.test(tooMany.text), tooMany.text.slice(0, 80));
    check('unknown load test → 404', (await get('/load-tests/999999999')).status === 404);
    check('an agent\'s load tests list reads', (await get(`/agents/${TEST_SLUG}/load-tests`)).status === 200);

    // ── output limit (#889/#920) + environments — read only ──
    section('output limit + environments');
    check('entry page teaches Max output and the cut-off failure',
      doc.text.includes('maxOutputTokens') && doc.text.includes('output_cut_off'));
    // Web search switch (#967) — the config shape, where it works, the live event.
    check('entry page teaches the Web search switch',
      doc.text.includes('config.webSearch') && doc.text.includes('allowedDomains')
      && doc.text.includes('maxSearches') && doc.text.includes('addon.websearch'));
    // #967 (Noa's review): the switch is not enough — the prompt must allow it.
    check('entry page teaches that web search needs permission in the prompt',
      /searches ONLY\s+where that add-on's prompt allows it/.test(doc.text)
      && doc.text.includes('Search the web for current'));
    const addonsPage = await get('/addons');
    check('/addons describes webSearch on the Talker and the Thinker',
      addonsPage.status === 200 && (addonsPage.text.match(/config\.webSearch/g) || []).length >= 2);
    check('/addons says the Talker and the Thinker search only where the prompt allows it',
      (addonsPage.text.match(/searches ONLY where this prompt allows it/g) || []).length >= 2);
    // #1080: the Summarizer has a Domain line (the slot) apart from its Name (the label).
    check('/addons teaches the Summarizer domain (slot) apart from its name, and the old-agent fallback',
      addonsPage.text.includes('{{summary:DOMAIN}}') && addonsPage.text.includes('"domain": "main"')
      && addonsPage.text.includes('summarizerName: DOMAIN') && addonsPage.text.includes('made before #1080'));
    check('entry page says a slot is the domain, not the label (Summarizer included)',
      doc.text.includes('{{summary:DOMAIN}}') && doc.text.includes('Renaming a label never moves a slot'));
    check('entry page opens with which environment this is', doc.text.includes('## Environments'));
    const envRes = await get('/environments');
    const envs = envRes.status === 200 ? JSON.parse(envRes.text) : null;
    check('/environments lists Origin (frozen) and Lybi Staging',
      !!envs && envs.environments.some(e => e.id === 'origin' && e.frozen) && envs.environments.some(e => e.id === 'staging'),
      envs ? `current: ${envs.current}` : `status ${envRes.status}`);

    // ── copying an agent from another environment — reads the source's public API ──
    section('copy from another environment');
    check('entry page teaches the copy door',
      doc.text.includes('## Copying an agent from another environment')
      && doc.text.includes(`${base}/environments/<env>/agents/<slug>/copy`) && doc.text.includes(`${base}/environments/<env>/agents`));
    check('/environments never serves database addresses', !!envs && envs.environments.every(e => !('db' in e)));
    const here = envs && envs.environments.find(e => e.current);
    const srcEnv = envs && envs.environments.find(e => !e.current && e.id === 'origin') || envs.environments.find(e => !e.current);
    check('unknown environment → 404 naming the known ones',
      await get('/environments/zz-nowhere/agents').then(r => r.status === 404 && r.text.includes(srcEnv.id)));
    if (here) check('this environment as the source → 400', (await get(`/environments/${here.id}/agents`)).status === 400);
    const srcList = await get(`/environments/${srcEnv.id}/agents`);
    check(`${srcEnv.name}'s agents read from its own server`, srcList.status === 200 && srcList.text.includes(`# Agents on ${srcEnv.name}`), srcList.text.slice(0, 120));
    check('unknown agent on the source → 404', (await get(`/environments/${srcEnv.id}/agents/zz-no-such-agent-xyz`)).status === 404);
    // The probe: a tiny source agent that is not here yet (no KB, one crew).
    const probe = ['first', 'test-3'].find(s => srcList.text.includes(`(\`${s}\`)`) && new RegExp(`\\(\`${s}\`\\)[^\\n]*not here`).test(srcList.text));
    const plan = probe ? await get(`/environments/${srcEnv.id}/agents/${probe}`) : null;
    if (plan) check('the plan of a new copy changes nothing', plan.status === 200 && plan.text.includes('A new agent here') && !(await hydrate(probe)), plan.text.slice(0, 120));
    const savedEnv = process.env.LYBI_ENV;
    if (!here) {
      const r = await post(`/environments/${srcEnv.id}/agents/${probe || 'first'}/copy`, {});
      check('a server that does not know its environment refuses to copy (LYBI_ENV)', r.status === 409 && r.text.includes('LYBI_ENV'), r.text.slice(0, 120));
    } else if (here.isProduction) {
      const r = await post(`/environments/${srcEnv.id}/agents/${probe || 'first'}/copy`, {});
      check('production refuses copies into it', r.status === 403, r.text.slice(0, 120));
    } else if (!probe) {
      check('a probe agent (first / test-3) exists on the source and is not here', false, 'copy writes not tested');
    } else {
      const prodEnv = envs.environments.find(e => e.isProduction);
      if (prodEnv) {
        process.env.LYBI_ENV = prodEnv.id; // this server, pretending to BE production
        const prod = await post(`/environments/${here.id}/agents/${probe}/copy`, {});
        process.env.LYBI_ENV = savedEnv;
        check('copies INTO production are refused (403), nothing written', prod.status === 403 && !(await hydrate(probe)), prod.text.slice(0, 120));
      }

      copiedProbe = probe;
      const made = await post(`/environments/${srcEnv.id}/agents/${probe}/copy`, {});
      check('copy → a new agent, VERIFIED', made.status === 200 && made.text.includes('a new agent here') && made.text.includes('VERIFIED —'), made.text.slice(0, 200));
      const srcDoc = await agentCopy.loadDocViaApi(srcEnv.server, probe);
      const viaService = JSON.parse(JSON.stringify(await hydrate(probe)));
      const viaDoor = JSON.parse((await get(`/agents/${probe}`)).text);
      check('the copy reads back identical through the Builder API and the door',
        agentCopy.compareDocs(srcDoc, viaService).ok && agentCopy.compareDocs(srcDoc, viaDoor).ok);
      const placedIn = (await db.query('select workspace_id from builder_agents where slug = $1', [probe])).rows[0]?.workspace_id ?? null;
      const want = here.copyInto?.workspaceId;
      const wantExists = want ? (await db.query('select 1 from builder_workspaces where id = $1', [want])).rows.length > 0 : false;
      check('it lands in this environment\'s copy folder', placedIn === (wantExists ? want : null), `${placedIn}`);
      check('the copy opens with no phantom "unsaved changes"',
        agentDirty(viaService.agents[0]).length === 0 && viaService.agents[0].crews.every(c => !crewDirty(c)));

      const again = await post(`/environments/${srcEnv.id}/agents/${probe}/copy`, {});
      check('copying again refreshes a clean copy by itself', again.status === 200 && again.text.includes('Refreshed') && again.text.includes('VERIFIED —'), again.text.slice(0, 160));

      const cur = (await hydrate(probe)).agents[0];
      const curBody = cur.versions.find(v => v.id === cur.activeVersionId).body;
      await post(`/agents/${probe}`, { body: { ...curBody, spec: `${curBody.spec || ''} (battery local edit)` }, description: 'battery local edit' });
      const refused = await post(`/environments/${srcEnv.id}/agents/${probe}/copy`, {});
      const stillLocal = (await hydrate(probe)).agents[0].versions.some(v => v.description === 'battery local edit');
      check('a copy with changes made here is NOT refreshed without "refresh": true — 409 listing them',
        refused.status === 409 && refused.text.includes('battery local edit') && stillLocal, refused.text.slice(0, 160));
      const forced = await post(`/environments/${srcEnv.id}/agents/${probe}/copy`, { refresh: true });
      const goneLocal = !(await hydrate(probe)).agents[0].versions.some(v => v.description === 'battery local edit');
      check('…with "refresh": true it is refreshed and the local version is gone', forced.status === 200 && forced.text.includes('VERIFIED —') && goneLocal, forced.text.slice(0, 160));
      const badFolder = await post(`/environments/${srcEnv.id}/agents/${probe}/copy`, { workspace: 'zz-no-such-folder' });
      check('an unknown folder → 404 listing the folders, nothing written', badFolder.status === 404 && /Folders:/.test(badFolder.text), badFolder.text.slice(0, 120));

      // A DIFFERENT agent with the slug is never overwritten.
      await removeCopy(probe);
      await post('/agents', { name: 'ZZ battery slug clash', slug: probe });
      const mineId = (await hydrate(probe))?.agents[0].id;
      const clash = await post(`/environments/${srcEnv.id}/agents/${probe}/copy`, { refresh: true });
      check('a different agent with the slug → 409, untouched',
        clash.status === 409 && /different agent/i.test(clash.text) && (await hydrate(probe))?.agents[0].id === mineId, clash.text.slice(0, 160));
    }
    process.env.LYBI_ENV = savedEnv;

    // ── LLM usage and cost — read only ──
    section('usage');
    check('entry page teaches the cost pages', doc.text.includes(`${base}/usage?days=7`) && doc.text.includes(`${base}/agents/<slug>/usage`));
    const usageAll = await get('/usage?days=7');
    check('every agent\'s cost reads', usageAll.status === 200 && usageAll.text.includes('LLM usage'));
    const usageAgent = await get(`/agents/${TEST_SLUG}/usage?days=30`);
    check('one agent\'s cost reads', usageAgent.status === 200 && usageAgent.text.includes('LLM usage'));
    check('unknown agent\'s cost → 404', (await get('/agents/zz-no-such-agent/usage')).status === 404);
    const lim = await get('/simulations/limits');
    check('simulation limits read (today vs limit, incl. spend)', lim.status === 200 && lim.text.includes('Estimated spend of simulations'));
    check('entry page tells assistants to check the limits before a batch', doc.text.includes(`${base}/simulations/limits`));

    // ── errors (task #903) — read only ──
    section('errors');
    check('entry page teaches the error list', doc.text.includes(`${base}/agents/<slug>/errors`));
    const errMsg = `mcp battery test error ${Date.now()}`;
    await errorCenter.recordNow(new Error(errMsg), { area: 'turn', code: 'battery_test', agentSlug: TEST_SLUG, source: 'builder' });
    const errList = await get(`/agents/${TEST_SLUG}/errors`);
    check('the agent\'s errors list shows a recorded error', errList.status === 200 && errList.text.includes(errMsg), errList.text.slice(0, 120));
    const detailUrl = (errList.text.match(/details: (\S+)/) || [])[1] || '';
    check('…with an absolute details link', detailUrl.startsWith(base), detailUrl);
    const detail = detailUrl ? await get(detailUrl.slice(base.length)) : { status: 0, text: '' };
    check('the details page lists its occurrences', detail.status === 200 && detail.text.includes(errMsg) && /Occurrences/.test(detail.text), detail.text.slice(0, 120));
    check('a filter that matches nothing says so', /No errors/.test((await get(`/agents/${TEST_SLUG}/errors?kind=database&area=trigger`)).text));
    check('unknown error group → 404', (await get(`/agents/${TEST_SLUG}/errors/${'0'.repeat(40)}`)).status === 404);
    await db.query("DELETE FROM error_events WHERE agent_slug = $1 AND code = 'battery_test'", [TEST_SLUG]).catch(() => {});

    // ── customer-chat problems in plain words (task #985) — read only ──
    section('customer problems');
    check('entry page teaches the customer-problems page', doc.text.includes(`${base}/agents/<slug>/customer-problems`));
    const cpEmpty = await get(`/agents/${TEST_SLUG}/customer-problems`);
    check('customer problems read (today)', cpEmpty.status === 200 && cpEmpty.text.includes('Customer-chat problems of'), cpEmpty.text.slice(0, 120));
    await errorCenter.recordNow(new Error('mcp battery customer error'), { area: 'turn', kind: 'code', code: 'battery_test_cp', agentSlug: TEST_SLUG, source: 'customer' });
    const cpList = await get(`/agents/${TEST_SLUG}/customer-problems?range=week`);
    const cpWords = require('../builder/services/customerProblems').plainWords({ type: 'error', kind: 'code', area: 'turn', answered: false });
    check('a customer error shows in plain Hebrew with its "what to do"',
      cpList.status === 200 && cpList.text.includes(cpWords.title) && cpList.text.includes(cpWords.action.text), cpList.text.slice(0, 200));
    check('…and no stack or raw message', !cpList.text.includes('mcp battery customer error') && !/\bat .*\.js:\d+/.test(cpList.text));
    check('a builder-source error is NOT a customer problem', !cpList.text.includes(errMsg));
    check('unknown agent → 404 with a pointer', (await get('/agents/zz-no-such-agent/customer-problems')).status === 404);
    await db.query("DELETE FROM error_events WHERE agent_slug = $1 AND code = 'battery_test_cp'", [TEST_SLUG]).catch(() => {});

    // ── the error center (task #1046) — read only here; writes: scripts/test-error-registry.js ──
    section('error center');
    check('entry page teaches the error center', doc.text.includes(`${base}/error-center`) && doc.text.includes(`${base}/error-center/kinds/<kind>`));
    const ecPage = await get('/error-center');
    const ecKinds = require('../builder/services/errorRegistry').KIND_IDS;
    check('every kind reads, with its alert setting and this month\'s count',
      ecPage.status === 200 && ecKinds.every(k => ecPage.text.includes(`\`${k}\``)) && /- Alert: /.test(ecPage.text) && /- Happened: /.test(ecPage.text), ecPage.text.slice(0, 200));
    check('a change without a personal link → 403', (await post('/error-center/kinds/code', { minSeverity: 'low' })).status === 403);

    // ── management center access (task #985) — read only; needs migration 070 ──
    section('management center access');
    check('entry page teaches the access pages', doc.text.includes(`${base}/access`) && doc.text.includes(`${base}/agents/<slug>/access`));
    const acc = await get('/access');
    check('who has access (every grant)', acc.status === 200 && acc.text.includes('Management center access'), acc.text.slice(0, 160));
    const accOne = await get(`/agents/${TEST_SLUG}/access`);
    check('who can open one agent (own + every-agent grants)', accOne.status === 200 && accOne.text.includes('Every-agent grants'), accOne.text.slice(0, 160));
    check('access: unknown agent → 404', (await get('/agents/zz-no-such-agent/access')).status === 404);
    check('access is read only (no POST)', (await post('/access', { email: 'x@y.z' })).status === 404);

    // ── data retention — reads here; every write is refused without a personal link ──
    section('data retention');
    check('entry page teaches retention', doc.text.includes(`${base}/retention`) && doc.text.includes(`${base}/agents/<slug>/retention/run`));
    const ret = await get('/retention');
    check('retention read: every agent', ret.status === 200 && ret.text.includes('# Data retention of every agent'), ret.text.slice(0, 200));
    const retOf = (/^- .*\(([a-z0-9-]+)\): /m.exec(ret.text) || [])[1];
    const retOne = await get(`/agents/${retOf}/retention`);
    check('retention of one agent: every kind, the last sweeps, the changes', retOne.status === 200 && /Run records .*: /.test(retOne.text) && /Last sweeps \(\d+\):/.test(retOne.text) && /Changes \(\d+\):/.test(retOne.text), retOne.text.slice(0, 200));
    check('retention change without a personal link → 403, nothing changed', (await post(`/agents/${retOf}/retention`, { runs: 365, confirm: true })).status === 403);
    check('retention run without a personal link → 403', (await post(`/agents/${retOf}/retention/run`, {})).status === 403);
    check('the old environment-wide retention doors → 410, nothing changed', (await post('/retention', { runs: 365 })).status === 410 && (await post('/retention/run', {})).status === 410);

    // ── a personal OpenAI key — refused here (no personal link); the real issue: scripts/test-personal-openai-key.js ──
    section('personal OpenAI key');
    check('entry page teaches the personal OpenAI keys', doc.text.includes(`POST ${base}/openai-key { "name"`) && doc.text.includes('OPENAI_API_KEY') && doc.text.includes('OPENAI_ADMIN_KEY'));
    const ok = await post('/openai-key', { name: 'battery' });
    check('without a personal link → 403, no key', ok.status === 403 && !/sk-/.test(ok.text), `${ok.status} ${ok.text.slice(0, 120)}`);

    // ── the agent's customer-chat users, real / test (tasks #999, #982) — read only ──
    section('users');
    check('entry page teaches the users pages', doc.text.includes(`${base}/agents/<slug>/users`) && doc.text.includes(`${base}/agents/<slug>/users/<user id>`));
    const usersPage = await get(`/agents/${TEST_SLUG}/users`);
    check('users read: the three kinds (#1067)', usersPage.status === 200 && usersPage.text.includes(`Users of "${TEST_SLUG}"`)
      && /Real users \(\d+/.test(usersPage.text) && /Demo users \(\d+/.test(usersPage.text) && /Us and simulations \(\d+/.test(usersPage.text), usersPage.text.slice(0, 200));
    check('users: unknown agent → 404', (await get('/agents/zz-no-such-agent/users')).status === 404);
    check('users: unknown user → 404', (await get(`/agents/${TEST_SLUG}/users/999999999`)).status === 404);
    check('users are read only (no POST)', (await post(`/agents/${TEST_SLUG}/users/1/suspend`, {})).status === 404);

    // ── live data (#1058) ──
    // On zz-mcp-test only. The feeds are served by this harness and the
    // model call is a fake (no network, no tokens); the run, the claim,
    // the record, the tick and the copy are the real ones, on this DB.
    section('live data');
    const liveSvc = require('../liveData/service');
    const llm = require('../services/llm');
    const realOneShot = llm.sendOneShot;
    let fakeModelCalls = 0;
    const LIVE_KEY = 'zz-battery';
    const liveBriefing = `zz battery briefing — ${'שורה של סיכום. '.repeat(10)}\n`.repeat(8); // > 500 chars: the cap cuts it
    try {
      llm.sendOneShot = async (_sys, _msg, opts) => {
        fakeModelCalls += 1;
        await new Promise(r => setTimeout(r, 1500)); // long enough for a second "run now" to meet this one running
        return { text: liveBriefing, stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 300 }, _model: opts.model };
      };
      const fresh = new Date(Date.now() - 3600e3).toUTCString();
      app.get('/zz-live/feed.xml', (req, res) => res.type('application/xml').send(`<?xml version="1.0"?><rss version="2.0"><channel><title>zz</title><item><title>zz story one</title><link>https://zz.test/1</link><description>one</description><pubDate>${fresh}</pubDate></item><item><title>zz story two</title><link>https://zz.test/2</link><pubDate>${fresh}</pubDate></item></channel></rss>`));
      app.get('/zz-live/blocked.xml', (req, res) => res.status(403).send('Access Denied'));
      const origin = base.replace(/\/builder\/mcp$/, '');
      const tAgentId = (await hydrate(TEST_SLUG)).agents[0].id;
      await db.query('DELETE FROM live_source_runs WHERE agent_id = $1', [tAgentId]);
      await db.query('DELETE FROM live_sources WHERE agent_id = $1', [tAgentId]);
      const versionsBefore = (await db.query('SELECT count(*)::int AS n FROM builder_agent_versions WHERE agent_id = $1', [tAgentId])).rows[0].n;

      const entry = await get('');
      check('live data: the entry page names the pages', entry.text.includes(`${base}/agents/<slug>/live-data`) && entry.text.includes(`${base}/live-data/runs/<runId>`));
      const types = await get('/live-data/types');
      check('live data: the types page lists news-digest with its defaults', types.status === 200 && types.text.includes('`news-digest`') && types.text.includes('gpt-6.1-terra'));
      check('live data: an agent with none says so', (await get(`/agents/${TEST_SLUG}/live-data`)).text.includes('No live sources yet'));
      check('live data: unknown agent → 404', (await get('/agents/zz-no-such-agent/live-data')).status === 404);

      const inputs = [
        { kind: 'rss', name: 'zz feed', url: `${origin}/zz-live/feed.xml` },
        { kind: 'rss', name: 'zz blocked', url: `${origin}/zz-live/blocked.xml` },
      ];
      const created = await post(`/agents/${TEST_SLUG}/live-data`, { typeId: 'news-digest', name: 'ZZ battery', key: LIVE_KEY, enabled: false, maxChars: 500, settings: { inputs } });
      check('live data: create → 200 with the token', created.status === 200 && created.text.includes(`{{live:${LIVE_KEY}}}`), created.text.slice(0, 160));
      check('live data: the same key again → 409', (await post(`/agents/${TEST_SLUG}/live-data`, { typeId: 'news-digest', key: LIVE_KEY })).status === 409);
      const bad = await post(`/agents/${TEST_SLUG}/live-data`, { typeId: 'news-digest', key: 'zz-bad', settings: { lookbackHours: 500 } });
      check('live data: a bad setting → 400 with the rule', bad.status === 400 && /from 1 to 72/.test(bad.text), bad.text);
      check('live data: an unknown type → 400 naming the types', /news-digest/.test((await post(`/agents/${TEST_SLUG}/live-data`, { typeId: 'nope' })).text));
      const versionsAfter = (await db.query('SELECT count(*)::int AS n FROM builder_agent_versions WHERE agent_id = $1', [tAgentId])).rows[0].n;
      check('live data: adding a source makes NO agent version', versionsAfter === versionsBefore, `${versionsBefore} → ${versionsAfter}`);
      const srcRow = (await db.query('SELECT * FROM live_sources WHERE agent_id = $1 AND key = $2', [tAgentId, LIVE_KEY])).rows[0];
      check('live data: stored off, with the default schedule (60 min, 07:00–23:00)', srcRow && !srcRow.enabled && srcRow.next_run_at === null && srcRow.schedule.everyMinutes === 60 && srcRow.schedule.activeFrom === '07:00');

      const run1 = await post(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}/run`, {});
      const runId = (run1.text.match(/run `(lrun_[a-z0-9]+)`/) || [])[1];
      const run1b = await post(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}/run`, {});
      check('live data: run now → a run id', run1.status === 200 && !!runId, run1.text);
      check('live data: run now while it runs → the SAME run, no second one', run1b.text.includes('Already running') && run1b.text.includes(runId), run1b.text);
      let runPage = '';
      for (let i = 0; i < 60; i++) {
        runPage = (await get(`/live-data/runs/${runId}`)).text;
        if (!/^- running/m.test(runPage)) break;
        await new Promise(r => setTimeout(r, 500));
      }
      check('live data: the run ends "updated", the text cut by the cap', /^- updated \(the text was cut by the cap\)/m.test(runPage), runPage.slice(0, 300));
      check('live data: its log shows the failed feed and the cut', runPage.includes('zz blocked: failed — it answered 403') && /cut to \d+/.test(runPage));
      check('live data: cost and tokens are recorded', /tokens 1200 in \/ 300 out · cost \$0\.0027/.test(runPage), (runPage.match(/tokens.*$/m) || [''])[0]);
      check('live data: exactly one model call', fakeModelCalls === 1, String(fakeModelCalls));
      const srcPage = (await get(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}`)).text;
      check('live data: the source shows its text, the cut, and each input\'s status', srcPage.includes('zz battery briefing') && /CUT from \d+ to \d+/.test(srcPage) && /zz blocked .* FAILED/.test(srcPage) && /zz feed .* ok — 2 item/.test(srcPage), srcPage.slice(0, 600));
      const after = (await db.query('SELECT content, running_since, last_run_id FROM live_sources WHERE agent_id = $1 AND key = $2', [tAgentId, LIVE_KEY])).rows[0];
      check('live data: the stored text respects the cap; the lease is released', after.content.length <= 500 && after.running_since === null && after.last_run_id === runId);

      const { loadLiveReader } = require('../liveData/promptReader');
      const { assemblePrompt } = require('../builder/runtime/promptAssembler');
      const reader = await loadLiveReader({ agent: { id: tAgentId } });
      const rendered = assemblePrompt({ instance: { pluginId: 'talker', promptTemplate: `News: {{live:${LIVE_KEY}}}` }, liveValueOf: reader });
      check('live data: {{live:KEY}} renders the stored text in a prompt', rendered.startsWith('News: zz battery briefing'), rendered.slice(0, 80));

      const run2 = await post(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}/run`, {});
      const run2Id = (run2.text.match(/run `(lrun_[a-z0-9]+)`/) || [])[1];
      let run2Page = '';
      for (let i = 0; i < 60; i++) {
        run2Page = (await get(`/live-data/runs/${run2Id}`)).text;
        if (!/^- running/m.test(run2Page)) break;
        await new Promise(r => setTimeout(r, 500));
      }
      check('live data: nothing new → "unchanged" and no model call', /^- unchanged/m.test(run2Page) && fakeModelCalls === 1, run2Page.slice(0, 200));

      const upd = await post(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}`, { enabled: true, schedule: { everyMinutes: 15, activeFrom: null, activeTo: null }, settings: { lookbackHours: 6 } });
      check('live data: change → saved, partial settings kept', upd.status === 200 && /on, every 15 min, around the clock/.test(upd.text), upd.text);
      const onRow = (await db.query('SELECT settings, next_run_at FROM live_sources WHERE agent_id = $1 AND key = $2', [tAgentId, LIVE_KEY])).rows[0];
      check('live data: turning it on makes it due now; inputs untouched', onRow.next_run_at !== null && onRow.settings.lookbackHours === 6 && onRow.settings.inputs.length === 2);
      check('live data: the key cannot change', (await post(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}`, { key: 'other' })).status === 400);
      const tick = await require('../liveData/tick').runTick({ onlyAgentIds: [tAgentId], prune: false });
      check('live data: the tick runs the due source (this agent only)', tick.due === 1 && tick.ran === 1 && tick.unchanged === 1, JSON.stringify({ due: tick.due, ran: tick.ran, unchanged: tick.unchanged, failed: tick.failed }));
      const nextRow = (await db.query('SELECT next_run_at > now() + interval \'14 minutes\' AS later FROM live_sources WHERE agent_id = $1 AND key = $2', [tAgentId, LIVE_KEY])).rows[0];
      check('live data: …and schedules the next run 15 minutes on', nextRow.later === true);
      await post(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}`, { enabled: false });

      // Duplicate carries the settings, off, without the text.
      const dup = await bp.duplicateProject({ projectId: (await hydrate(TEST_SLUG)).id, newSlug: 'zz-mcp-live-dup', newName: 'ZZ live dup' });
      const dupRow = (await db.query('SELECT enabled, content, settings FROM live_sources WHERE agent_id = $1 AND key = $2', [dup.agentId, LIVE_KEY])).rows[0];
      check('live data: duplicate carries the source — off, no text', dupRow && dupRow.enabled === false && dupRow.content === null && dupRow.settings.inputs.length === 2);
      await bp.deleteProject({ projectId: dup.projectId });
      const dupLeft = (await db.query('SELECT count(*)::int AS n FROM live_sources WHERE agent_id = $1', [dup.agentId])).rows[0].n;
      check('live data: deleting an agent deletes its sources', dupLeft === 0);

      const del = await post(`/agents/${TEST_SLUG}/live-data/${LIVE_KEY}/delete`, {});
      check('live data: delete → gone with its runs', del.status === 200
        && (await db.query('SELECT count(*)::int AS n FROM live_source_runs WHERE agent_id = $1', [tAgentId])).rows[0].n === 0);
      check('live data: unknown source → 404 naming what exists', (await get(`/agents/${TEST_SLUG}/live-data/zz-nope`)).status === 404);
    } finally {
      llm.sendOneShot = realOneShot;
      const tId = (await hydrate(TEST_SLUG).catch(() => null))?.agents?.[0]?.id;
      if (tId) {
        await db.query('DELETE FROM live_source_runs WHERE agent_id = $1', [tId]).catch(() => {});
        await db.query('DELETE FROM live_sources WHERE agent_id = $1', [tId]).catch(() => {});
      }
      await removeIfPresent('zz-mcp-live-dup').catch(() => {});
    }

    // ── WhatsApp: a phone matched to an agent on a number (#1092), where a reply got to (#1100) ──
    section('WhatsApp phones and delivery');
    check('entry page teaches matching a phone', doc.text.includes(`POST ${base}/whatsapp/<phoneNumberId>/phones`));
    const waNumber = (await require('../whatsappWebhook/numbers').listNumbers().catch(() => ({ numbers: [] }))).numbers[0];
    const WA_PHONE = '972500000099'; // nobody's phone: matched and removed again here
    if (!waNumber) {
      console.log('SKIP  no WhatsApp number in this environment');
    } else {
      try {
        const pn = waNumber.phoneNumberId;
        check('match: no phone → 400', (await post(`/whatsapp/${pn}/phones`, { agent: TEST_SLUG })).status === 400);
        const m1 = await post(`/whatsapp/${pn}/phones`, { phone: '+972 50-000-0099', agent: TEST_SLUG });
        check('match: a phone → the test agent', m1.status === 200 && m1.text.startsWith('Done') && m1.text.includes(`+${WA_PHONE}`), m1.text.slice(0, 120));
        const row = (await db.query('SELECT agent_id FROM whatsapp_phone_agents WHERE phone_number_id = $1 AND phone = $2', [pn, WA_PHONE])).rows[0];
        check('match: stored for that number, by agent id', row && row.agent_id === (await hydrate(TEST_SLUG)).agents[0].id);
        check('match: the same again → no change', (await post(`/whatsapp/${pn}/phones`, { phone: WA_PHONE, agent: TEST_SLUG })).text.startsWith('No change'));
        const wa = await get('/whatsapp');
        check('GET /whatsapp lists the match under its number', wa.status === 200 && wa.text.includes('## Phones matched to an agent') && wa.text.includes(`+${WA_PHONE}`) && wa.text.includes(`\`${TEST_SLUG}\``));
        check('match: an unknown agent → refused', (await post(`/whatsapp/${pn}/phones`, { phone: WA_PHONE, agent: 'definitely-not-real-xyz' })).status >= 400);
        const rm = await post(`/whatsapp/${pn}/phones`, { phone: WA_PHONE, agent: null });
        check('remove: agent null → back to the number\'s agent', rm.status === 200 && rm.text.startsWith('Done')
          && !(await db.query('SELECT 1 FROM whatsapp_phone_agents WHERE phone = $1', [WA_PHONE])).rows.length);
        check('remove: again → no change', (await post(`/whatsapp/${pn}/phones`, { phone: WA_PHONE, agent: null })).text.startsWith('No change'));
      } finally {
        await db.query('DELETE FROM whatsapp_phone_agents WHERE phone = $1', [WA_PHONE]).catch(() => {});
      }
    }
    const waConv = (await db.query(`SELECT e.conversation_id AS id FROM whatsapp_events e WHERE e.kind = 'sent' AND e.message_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM whatsapp_events s WHERE s.kind = 'status' AND s.wamid = e.wamid) ORDER BY e.received_at DESC LIMIT 1`).catch(() => ({ rows: [] }))).rows[0];
    if (!waConv) console.log('SKIP  no WhatsApp reply with a status in this environment');
    else {
      const tr = await get(`/conversations/${waConv.id}`);
      check('transcript: a WhatsApp reply says where it got to', tr.status === 200 && /\(WhatsApp: (sent from Lybi|delivered to the phone|read|FAILED|NOT SENT)/.test(tr.text), tr.text.slice(0, 120));
    }

    // ── refusals ──
    section('refusals');
    check('string body → 400', (await post(`/agents/${TEST_SLUG}`, { body: 'nope' })).status === 400);
    check('missing body → 400', (await post(`/agents/${TEST_SLUG}`, {})).status === 400);
    const badCrew = await post(`/agents/${TEST_SLUG}/crews/crew_nope`, { body: {} });
    check('unknown crew → 404 naming the real crews',
      badCrew.status === 404 && badCrew.text.includes('crew_zzmcptest'), badCrew.text.slice(0, 80));
    check('write to unknown agent → 404',
      (await post('/agents/definitely-not-real-xyz', { body: {} })).status === 404);
  } catch (err) {
    console.error('\nBATTERY ERROR:', err.message);
    fails++;
  } finally {
    await removeIfPresent(BORN_CLEAN_SLUG).catch(() => {});
    if (copiedProbe) await removeCopy(copiedProbe).catch(() => {});
    for (const id of TREE_CREWS) await bp.deleteCrew({ crewId: id }).catch(() => {});
    // Leave the test agent's tree empty again (the tree names the deleted crews).
    const tAgent = (await hydrate(TEST_SLUG).catch(() => null))?.agents?.[0];
    if (tAgent?.crewTree) await bp.setAgentCrewTree({ agentId: tAgent.id, versionId: tAgent.activeVersionId, crewTree: null }).catch(() => {});
    await require('../services/kb.vectorStore.service').deleteNamespaceByName(TEST_KB).catch(() => {});
    await db.query('delete from library_files where namespace = $1', [TEST_KB]).catch(() => {});
    if (simConvIds.length) {
      const { conversations } = require('../db/schema');
      const { inArray } = require('drizzle-orm');
      await db.getDrizzle().delete(conversations).where(inArray(conversations.id, simConvIds)).catch(() => {});
    }
    if (testTaskId) await taskService.deleteTask(testTaskId).catch(() => {});
    srv.close();
    console.log(`\n${fails === 0 ? 'ALL PASS' : `${fails} FAILED`}`);
    await db.close().catch(() => {});
    process.exit(fails === 0 ? 0 : 1);
  }
})();
