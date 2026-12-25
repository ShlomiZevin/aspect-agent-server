/**
 * Copy one Builder agent's SETUP from one environment into another — the
 * ONE implementation, used by both:
 *
 *   scripts/copy-agent-to-env.js   Shlomi's machine: reads the source
 *                                   database directly (readFromDb).
 *   builder/services/mcpCopy.js    the Builder MCP of the TARGET server:
 *                                   reads the source through its public
 *                                   Builder API (readFromApi) and writes
 *                                   into its own database. No database
 *                                   credentials of the source needed.
 *
 * Both readers return the same BUNDLE (rows shaped as the tables, snake
 * case), so planning, the slug-clash rules, the write and the check are
 * shared:
 *
 *   readFromDb / readFromApi  → bundle
 *   planOf(bundle)            → counts per part
 *   inspectTarget(q, bundle)  → new | copy (same agent; what a refresh
 *                               would discard) | different | renamed
 *   copyBundle(...)           → one transaction on the target
 *   compareDocs(a, b)         → is the agent the same through both APIs
 *
 * Copied (what you see in the Builder): the project, the agent and EVERY
 * agent version (active / viewing / published pointers as they are), every
 * crew and crew version, knowledge-base links + their file records
 * (library_files) + the knowledge itself (kb_vectors: every chunk of every
 * linked KB with its embedding — each environment keeps its knowledge in
 * its own database since #1014; nothing is re-embedded), the change history
 * (agent_log), the agent's folder (mirrored, or
 * a folder the caller picks) and the legacy `agents` row conversations hang
 * off (DB reader only — the runtime makes it on the first chat otherwise).
 * The agent's live sources (#1058, liveData/) — their SETTINGS only (name,
 * type, settings, schedule, cap), switched OFF in the target; a refresh
 * updates the settings of the sources already there and leaves their on/off,
 * text and runs. A source or target without live data tables gives none.
 * NOT copied (data): conversations, messages, add-on runs, memory, customer
 * users, feedback, trigger runtime state, Spec files, live data texts + runs.
 *
 * Builder rows keep their text ids, so versions, crews and links line up —
 * and the same agent id on both sides is how a COPY is recognised later.
 *
 * The API reader sees what the Builder sees: version bodies come through
 * `hydrateProject`'s read normalisation (legacy persona seeded as a
 * persona, add-on shapes migrated, empty crew keys filled) — the same
 * normalisation the runtime and the Builder apply to the stored row, so
 * the agent runs and opens identically. Through the API, crew `position`
 * becomes the crew order, the change history is the newest 100 entries
 * (the source API's limit).
 *
 * A source that keeps no vectors in its database (Origin, which predates
 * pgvector) gives `kbVectors: null` and a note: its links and file records
 * are copied, its chunks are not (scripts/kb-copy-from-pinecone.js brings
 * them while its Pinecone key works).
 *
 * Nothing here opens a database or reads env: callers pass `q` (sql,
 * params → rows) and `connect` (→ a pg client).
 */

const vectorStore = require('../../services/kb.vectorStore.service');
const outgoing = require('../../access/outgoing');

const SKIP_IN_COMPARE = new Set(['ownerUserId', 'updatedAt']);

// ─── Knowledge: one library, and the vectors ───────────────────────

/**
 * library_files / kb_links rows carry a library name from the Pinecone era;
 * every environment now uses one (vectorStore.KB_LIBRARY). A source can
 * still hold rows under an old index name — fold them in the way migration
 * 075 does: a row that duplicates one already in the library (same KB and
 * agent; same KB and file id or file name) is dropped, the rest renamed.
 */
function oneLibrary(b) {
  const L = vectorStore.KB_LIBRARY;
  const inLib = r => r.index_name === L;
  const links = [...b.kbLinks.filter(inLib), ...b.kbLinks.filter(r => !inLib(r))];
  const seenLink = new Set();
  b.kbLinks = links.filter(r => {
    const k = `${r.namespace}\u0000${r.agent_id}`;
    if (seenLink.has(k)) return false;
    seenLink.add(k);
    return true;
  }).map(r => ({ ...r, index_name: L }));
  const files = [...b.libraryFiles.filter(inLib), ...b.libraryFiles.filter(r => !inLib(r))];
  const seenId = new Set();
  const seenName = new Set();
  b.libraryFiles = files.filter(r => {
    const byId = `${r.namespace}\u0000${r.file_id}`;
    const byName = `${r.namespace}\u0000${r.file_name}`;
    if (seenId.has(byId) || (!inLib(r) && seenName.has(byName))) return false;
    seenId.add(byId);
    seenName.add(byName);
    return true;
  }).map(r => ({ ...r, index_name: L }));
  return b;
}

const NO_VECTORS_NOTE = from => `${from || 'the source'} keeps no knowledge-base chunks in its database (it predates pgvector), so a copy carries its KB links and file records but not the chunks — bring them with scripts/kb-copy-from-pinecone.js, or the agent's KB Retrievers find nothing here`;

/**
 * Every chunk of the linked KBs, page by page. `page(namespace, after)` →
 * { vectors, next } | null (null = the source has no vectors to give).
 * @returns {Promise<Array|null>}
 */
async function readVectors(namespaces, page) {
  const out = [];
  for (const ns of namespaces) {
    let after = '';
    do {
      const p = await page(ns, after);
      if (!p) return null;
      out.push(...p.vectors);
      after = p.next;
    } while (after);
  }
  return out;
}

// ─── Readers ───────────────────────────────────────────────────────

/** Straight from the source database (the script). Null if no such agent. */
async function readFromDb(q, slug, { from } = {}) {
  const [agent] = await q('SELECT * FROM builder_agents WHERE slug = $1', [slug]);
  if (!agent) return null;
  const folders = agent.workspace_id ? await q(`WITH RECURSIVE w AS (
      SELECT *, 1 AS lvl FROM builder_workspaces WHERE id = $1
      UNION ALL SELECT p.*, w.lvl + 1 FROM builder_workspaces p JOIN w ON p.id = w.parent_id)
    SELECT * FROM w ORDER BY lvl DESC`, [agent.workspace_id]) : [];
  folders.forEach(f => delete f.lvl);
  const project = await q('SELECT * FROM builder_projects WHERE id = $1', [agent.project_id]);
  const agentVersions = await q('SELECT * FROM builder_agent_versions WHERE agent_id = $1 ORDER BY created_at', [agent.id]);
  const crews = await q('SELECT * FROM builder_crews WHERE agent_id = $1', [agent.id]);
  const crewVersions = await q('SELECT * FROM builder_crew_versions WHERE crew_id = ANY($1) ORDER BY created_at', [crews.map(c => c.id)]);
  const kbLinks = await q('SELECT * FROM kb_links WHERE agent_id = $1', [agent.id]);
  const libraryFiles = kbLinks.length
    ? await q(`SELECT DISTINCT f.* FROM library_files f
        JOIN unnest($1::text[], $2::text[]) AS k(index_name, namespace)
          ON f.index_name = k.index_name AND f.namespace = k.namespace`,
      [kbLinks.map(k => k.index_name), kbLinks.map(k => k.namespace)])
    : [];
  const agentLog = await q('SELECT * FROM agent_log WHERE agent_id = $1 ORDER BY applied_at', [agent.id]);
  const legacy = await q('SELECT * FROM agents WHERE url_slug = $1', [slug]);
  const liveSources = await q(`SELECT ${LIVE_COLS.join(', ')} FROM live_sources WHERE agent_id = $1 ORDER BY created_at`, [agent.id])
    .catch(err => { if (err.code === '42P01') return []; throw err; });
  // The chunks, through the store's own export (q adapted to a client).
  const asClient = { query: (sql, params) => q(sql, params).then(rows => ({ rows })) };
  const kbVectors = await readVectors([...new Set(kbLinks.map(k => k.namespace))], async (ns, after) => {
    try {
      return await vectorStore.exportVectors(ns, { after, limit: 500 }, asClient);
    } catch (err) {
      if (err instanceof vectorStore.KbStoreError && err.status === 503) return null; // no kb_vectors there
      throw err;
    }
  });
  return oneLibrary({
    from, via: 'db', slug, agent, folders, project, agentVersions, crews, crewVersions,
    kbLinks, libraryFiles, kbVectors, agentLog, legacy, liveSources, sourceDoc: null,
    notes: kbVectors ? [] : [NO_VECTORS_NOTE(from)],
  });
}

const enc = encodeURIComponent;
const snake = k => k.replace(/[A-Z]/g, m => `_${m.toLowerCase()}`);
const snakeRow = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [snake(k), v]));
// Timestamps travel as ISO strings; written back as Dates, node-pg's own
// convention — the same one the DB reader round-trips.
const asDate = iso => (iso ? new Date(iso) : undefined);
const earliest = versions => asDate((versions || []).map(v => v.createdAt).filter(Boolean).sort()[0]);

/** GET one JSON document from an environment's server; null on 404. */
async function getJson(apiUrl, pathAndQuery) {
  let r;
  try {
    r = await fetch(`${apiUrl}${pathAndQuery}`, { signal: AbortSignal.timeout(30000), headers: outgoing.headersForServer(apiUrl) });
  } catch (err) {
    throw new Error(`could not reach ${apiUrl} (${err.message})`);
  }
  if (r.status === 404) return null;
  if (r.status === 401 || r.status === 403) {
    throw new Error(`${apiUrl} needs a read key (LYBI_ENV_KEY_<ENV>) that is missing or no longer valid`);
  }
  if (!r.ok) throw new Error(`${apiUrl}${pathAndQuery.split('?')[0]} answered ${r.status}`);
  return r.json();
}

/** The agent exactly as an environment's Builder API serves it (null if absent). */
async function loadDocViaApi(apiUrl, slug) {
  return getJson(apiUrl, `/api/builder/projects?agentSlug=${enc(slug)}&ownerUserId=copy-check`);
}

/**
 * Through the source environment's public Builder API — the same calls
 * its own Builder makes. Every endpoint used here exists on Origin
 * (frozen 2026-10-26), so any environment can be a source.
 */
async function readFromApi(apiUrl, slug, { from } = {}) {
  const doc = await loadDocViaApi(apiUrl, slug);
  const a = doc && doc.agents && doc.agents[0];
  if (!a) return null;
  const need = async p => {
    const j = await getJson(apiUrl, p);
    if (!j) throw new Error(`${apiUrl} has no ${p.split('?')[0]} — it cannot be copied from through its API`);
    return j;
  };
  const [list, ws, kbs, log] = await Promise.all([
    need('/api/builder/projects/list?ownerUserId=copy'),
    need('/api/builder/workspaces'),
    need(`/api/library/kbs?agentId=${enc(a.id)}`),
    need(`/api/builder/alfred/agents/${enc(a.id)}/log`),
  ]);
  const listed = (list.projects || []).find(p => p.agentId === a.id) || {};

  // The agent's folder and its parents, top first.
  const byId = new Map((ws.workspaces || []).map(w => [w.id, w]));
  const folders = [];
  for (let w = byId.get(listed.workspaceId); w && !folders.some(f => f.id === w.id); w = byId.get(w.parentId)) {
    folders.unshift({
      id: w.id, name: w.name || '', parent_id: w.parentId || null, kind: w.kind || null, created_at: asDate(w.createdAt),
      // A test domain (#1064) stays one in a mirrored copy — the database reader's SELECT * carries it too.
      ...(typeof w.forTests === 'boolean' ? { for_tests: w.forTests } : {}),
    });
  }

  const agent = {
    id: a.id,
    project_id: doc.id,
    slug: a.slug,
    workspace_id: listed.workspaceId || null,
    archived_at: listed.archivedAt ? new Date(listed.archivedAt) : null,
    active_version_id: a.activeVersionId ?? null,
    viewing_version_id: a.viewingVersionId ?? null,
    published_version_id: a.publishedVersionId ?? null,
    created_at: earliest(a.versions),
  };
  const byCreated = (x, y) => String(x.createdAt).localeCompare(String(y.createdAt));
  const agentVersions = [...a.versions].sort(byCreated).map(v => ({
    id: v.id, agent_id: a.id, number: v.number, description: v.description ?? null, body: v.body, created_at: asDate(v.createdAt),
  }));
  const crews = a.crews.map((c, i) => ({
    id: c.id,
    agent_id: a.id,
    active_version_id: c.activeVersionId ?? null,
    viewing_version_id: c.viewingVersionId ?? null,
    published_version_id: c.publishedVersionId ?? null,
    position: i, // the order the source shows them in
    created_at: earliest(c.versions),
  }));
  const crewVersions = a.crews.flatMap(c => [...c.versions].sort(byCreated).map(v => ({
    id: v.id, crew_id: c.id, number: v.number, description: v.description ?? null, body: v.body, created_at: asDate(v.createdAt),
  })));

  const kbLinks = (kbs.kbs || []).filter(k => k.linked)
    .map(k => ({ index_name: kbs.indexName, namespace: k.namespace, agent_id: a.id }));
  const libraryFiles = [];
  for (const k of kbLinks) {
    const files = await need(`/api/library/files?namespace=${enc(k.namespace)}&indexName=${enc(k.index_name)}`);
    for (const f of files.files || []) libraryFiles.push({ ...snakeRow(f), created_at: asDate(f.createdAt) });
  }
  // The chunks: a source without the export (404) or without a store (503) has none to give.
  const kbVectors = await readVectors([...new Set(kbLinks.map(k => k.namespace))], async (ns, after) => {
    try {
      return await getJson(apiUrl, `/api/library/kbs/${enc(ns)}/vectors?limit=500&after=${enc(after)}`);
    } catch (err) {
      if (/answered 503$/.test(err.message)) return null;
      throw err;
    }
  });
  // Live sources (#1058): settings only. A source server without live data
  // (older, or tables missing) has none to give.
  let liveSources = [];
  try {
    const live = await getJson(apiUrl, `/api/live-data/agents/${enc(slug)}/sources`);
    liveSources = ((live && live.sources) || []).map(x => ({
      key: x.key, name: x.name, type_id: x.typeId, settings: x.settings, schedule: x.schedule, max_chars: x.maxChars,
    }));
  } catch (err) {
    if (!/answered 503$/.test(err.message)) throw err;
  }
  const entries = log.entries || [];
  const agentLog = [...entries].reverse()
    .map(e => ({ ...snakeRow(e), applied_at: asDate(e.appliedAt) }));

  const notes = [];
  if (!kbVectors) notes.push(NO_VECTORS_NOTE(from));
  if (!listed.agentId) notes.push('it is not on the source agent list (delisted), so its folder and archive state are not known — placed at the top level unless a folder is given');
  if (entries.length >= 100) notes.push('only the newest 100 change-history entries come through the source API');
  return oneLibrary({
    from, via: 'api', slug, agent, folders,
    project: [{ id: doc.id, owner_user_id: `copy:${from || 'api'}`.slice(0, 64), name: doc.name || '', spec: doc.spec || '' }],
    agentVersions, crews, crewVersions, kbLinks, libraryFiles, kbVectors, agentLog, liveSources,
    legacy: [], // made by the runtime on the agent's first chat here
    sourceDoc: doc,
    notes,
  });
}

/** Counts per part — the plan both the script and the MCP print. */
function planOf(b) {
  return {
    folders: b.folders.length, project: b.project.length, agent: 1, agentVersions: b.agentVersions.length,
    crews: b.crews.length, crewVersions: b.crewVersions.length, kbLinks: b.kbLinks.length,
    libraryFiles: b.libraryFiles.length, kbVectors: b.kbVectors ? b.kbVectors.length : 0,
    agentLog: b.agentLog.length, legacyAgentRow: b.legacy.length, liveSources: (b.liveSources || []).length,
  };
}

// ─── The target: what is already there ─────────────────────────────

/**
 * What the target holds under this slug / this agent id.
 *   new        nothing — a plain copy
 *   copy       the SAME agent (same id: it was copied before). `local`
 *              lists what a refresh would discard: versions and crews made
 *              on the target, and published pointers that differ (a
 *              refresh resets them to the source's).
 *   different  another agent uses this slug here — never overwritten
 *   renamed    this agent is here under another slug
 */
async function inspectTarget(q, b) {
  const { agent } = b;
  const [bySlug] = await q('SELECT id, slug, workspace_id, published_version_id FROM builder_agents WHERE slug = $1', [agent.slug]);
  const [byId] = await q('SELECT id, slug, workspace_id, published_version_id FROM builder_agents WHERE id = $1', [agent.id]);
  if (bySlug && bySlug.id !== agent.id) return { state: 'different', here: bySlug };
  if (!bySlug && byId) return { state: 'renamed', here: byId };
  if (!bySlug) return { state: 'new', here: null };

  const srcAV = new Set(b.agentVersions.map(v => v.id));
  const srcCrews = new Map(b.crews.map(c => [c.id, c]));
  const srcCV = new Set(b.crewVersions.map(v => v.id));
  const tAV = await q('SELECT id, number, description FROM builder_agent_versions WHERE agent_id = $1 ORDER BY number', [agent.id]);
  const tCrews = await q(`SELECT c.id, c.published_version_id, v.body->>'name' AS name
      FROM builder_crews c LEFT JOIN builder_crew_versions v ON v.id = COALESCE(c.active_version_id, c.viewing_version_id)
      WHERE c.agent_id = $1`, [agent.id]);
  const tCV = await q(`SELECT v.id, v.number, v.crew_id, v.description FROM builder_crew_versions v
      JOIN builder_crews c ON c.id = v.crew_id WHERE c.agent_id = $1 ORDER BY v.number`, [agent.id]);
  const crewName = id => tCrews.find(c => c.id === id)?.name || id;

  const published = [];
  if ((bySlug.published_version_id ?? null) !== (agent.published_version_id ?? null)) {
    published.push({ what: 'the agent', here: bySlug.published_version_id, source: agent.published_version_id });
  }
  for (const c of tCrews) {
    const s = srcCrews.get(c.id);
    if (s && (c.published_version_id ?? null) !== (s.published_version_id ?? null)) {
      published.push({ what: `crew "${c.name || c.id}"`, here: c.published_version_id, source: s.published_version_id });
    }
  }
  const local = {
    agentVersions: tAV.filter(v => !srcAV.has(v.id)),
    crews: tCrews.filter(c => !srcCrews.has(c.id)),
    crewVersions: tCV.filter(v => !srcCV.has(v.id) && srcCrews.has(v.crew_id)).map(v => ({ ...v, crew: crewName(v.crew_id) })),
    published,
  };
  const hasLocalChanges = Object.values(local).some(list => list.length > 0);
  return { state: 'copy', here: bySlug, local, hasLocalChanges };
}

/** "2 agent versions (v7, v8), crew "Intro" …" — for a refusal or a warning. */
function localChangesText(local) {
  const out = [];
  const few = (list, fmt) => list.slice(0, 12).map(fmt).join(', ') + (list.length > 12 ? ` and ${list.length - 12} more` : '');
  if (local.agentVersions.length) out.push(`${local.agentVersions.length} agent version(s) made here: ${few(local.agentVersions, v => `v${v.number}${v.description ? ` "${v.description}"` : ''}`)}`);
  if (local.crews.length) out.push(`${local.crews.length} crew(s) made here: ${few(local.crews, c => `"${c.name || c.id}"`)}`);
  if (local.crewVersions.length) out.push(`${local.crewVersions.length} crew version(s) made here: ${few(local.crewVersions, v => `"${v.crew}" v${v.number}`)}`);
  for (const p of local.published) out.push(`${p.what} is published here at ${p.here || 'nothing'}; the source has ${p.source || 'nothing'}`);
  return out;
}

// ─── The write ─────────────────────────────────────────────────────

const asParam = v => (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) ? JSON.stringify(v) : v);

/**
 * mode: 'keep'   — ON CONFLICT DO NOTHING (keep what the target has)
 *       'update' — ON CONFLICT (id) DO UPDATE (the source wins)
 *       'fresh'  — drop the id, let the target number it
 * An undefined value is left out, so the column's default applies.
 */
/** The columns of live_sources that are SETTINGS (what a copy carries). */
const LIVE_COLS = ['key', 'name', 'type_id', 'settings', 'schedule', 'max_chars'];

/**
 * Live sources (#1058) into the target, inside the copy's transaction:
 * a key the target agent lacks is added OFF; a key it has gets the source's
 * settings, keeping its own on/off, text and runs. A target without the
 * tables (migration 081 not run) takes none — checked first, so the
 * transaction never sees a failing statement.
 */
async function copyLiveSources(client, agentId, sources) {
  if (!sources.length) return 0;
  const [{ t }] = (await client.query("SELECT to_regclass('live_sources') AS t")).rows;
  if (!t) return 0;
  let n = 0;
  for (const src of sources) {
    const settings = JSON.stringify(src.settings || {});
    const sched = JSON.stringify(src.schedule || {});
    const upd = await client.query(
      `UPDATE live_sources SET name = $3, type_id = $4, settings = $5::jsonb, schedule = $6::jsonb, max_chars = $7, updated_at = now()
        WHERE agent_id = $1 AND key = $2`,
      [agentId, src.key, src.name, src.type_id, settings, sched, src.max_chars],
    );
    if (!upd.rowCount) {
      const id = `lsrc_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
      await client.query(
        `INSERT INTO live_sources (id, agent_id, key, name, type_id, settings, schedule, max_chars, enabled, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,false,'copy')`,
        [id, agentId, src.key, src.name, src.type_id, settings, sched, src.max_chars],
      );
    }
    n += 1;
  }
  return n;
}

async function insertRows(client, table, rows, mode = 'keep') {
  let n = 0;
  for (const row of rows) {
    const r = { ...row };
    if (mode === 'fresh') delete r.id;
    const cols = Object.keys(r).filter(c => r[c] !== undefined);
    const conflict = mode === 'keep' ? ' ON CONFLICT DO NOTHING'
      : mode === 'update' ? ` ON CONFLICT (id) DO UPDATE SET ${cols.filter(c => c !== 'id').map(c => `"${c}" = EXCLUDED."${c}"`).join(', ')}`
        : '';
    const res = await client.query(
      `INSERT INTO ${table} (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})${conflict}`,
      cols.map(c => asParam(r[c])),
    );
    n += res.rowCount;
  }
  return n;
}

/**
 * Write the bundle into the target in ONE transaction — all or nothing.
 *
 * existing   the target's row for this agent when it is a copy being
 *            refreshed (inspectTarget's `here`), else null. Its setup is
 *            cleared first; its conversations stay.
 * placement  { mode: 'mirror' }                — the source's folder chain, ids kept
 *            { mode: 'workspace', workspaceId } — into that target folder (null = top level)
 *            { mode: 'keep' }                  — where the existing copy already is
 */
async function copyBundle({ connect, bundle: b, existing = null, placement = { mode: 'mirror' } }) {
  const { agent } = b;
  const workspaceId = placement.mode === 'workspace' ? (placement.workspaceId || null)
    : placement.mode === 'keep' ? (existing ? existing.workspace_id : null) ?? null
      : agent.workspace_id ?? null;
  const client = await connect();
  try {
    await client.query('BEGIN');
    if (existing) {
      // Clear the target's setup for this agent; its conversations stay.
      await client.query('DELETE FROM builder_crew_versions WHERE crew_id IN (SELECT id FROM builder_crews WHERE agent_id = $1)', [agent.id]);
      await client.query('DELETE FROM builder_crews WHERE agent_id = $1', [agent.id]);
      await client.query('DELETE FROM builder_agent_versions WHERE agent_id = $1', [agent.id]);
      await client.query('DELETE FROM kb_links WHERE agent_id = $1', [agent.id]);
      await client.query('DELETE FROM agent_log WHERE agent_id = $1', [agent.id]);
      await client.query('DELETE FROM builder_agents WHERE id = $1', [agent.id]);
    }
    const shell = existing ? 'update' : 'keep';
    const done = {
      folders: placement.mode === 'mirror' ? await insertRows(client, 'builder_workspaces', b.folders, shell) : 0,
      project: await insertRows(client, 'builder_projects', b.project, shell),
      agent: await insertRows(client, 'builder_agents', [{ ...agent, workspace_id: workspaceId }], 'keep'),
      agentVersions: await insertRows(client, 'builder_agent_versions', b.agentVersions, 'keep'),
      crews: await insertRows(client, 'builder_crews', b.crews, 'keep'),
      crewVersions: await insertRows(client, 'builder_crew_versions', b.crewVersions, 'keep'),
      kbLinks: await insertRows(client, 'kb_links', b.kbLinks, 'fresh'),
      agentLog: await insertRows(client, 'agent_log', b.agentLog, 'fresh'),
      libraryFiles: 0,
      kbVectors: 0,
      legacyAgentRow: 0,
      liveSources: await copyLiveSources(client, agent.id, b.liveSources || []),
    };
    // File records: only those the target doesn't have yet (several agents can share a namespace).
    for (const f of b.libraryFiles) {
      const [has] = (await client.query('SELECT 1 FROM library_files WHERE index_name = $1 AND namespace = $2 AND file_id = $3', [f.index_name, f.namespace, f.file_id])).rows;
      if (!has) done.libraryFiles += await insertRows(client, 'library_files', [f], 'fresh');
    }
    // The chunks: those the target doesn't have yet (a KB here may already hold them).
    if (b.kbVectors && b.kbVectors.length) {
      done.kbVectors = await vectorStore.insertVectors(client, b.kbVectors, { onConflict: 'skip' });
    }
    // The legacy agents row: only if the target has none (its conversations point at it).
    if (b.legacy.length) {
      const [hasLegacy] = (await client.query('SELECT 1 FROM agents WHERE url_slug = $1', [b.slug])).rows;
      if (!hasLegacy) done.legacyAgentRow = await insertRows(client, 'agents', b.legacy, 'fresh');
    }
    await client.query('COMMIT');
    return { written: done, workspaceId };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    err.message = `${err.message} (rolled back — the target is unchanged)`;
    throw err;
  } finally {
    client.release();
  }
}

// ─── The check ─────────────────────────────────────────────────────

/** Key-order independent (jsonb reorders keys); ignores owner and updatedAt. */
function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(x => (x === undefined ? 'null' : stable(x))).join(',')}]`;
  return `{${Object.keys(v).sort().filter(k => v[k] !== undefined && !SKIP_IN_COMPARE.has(k))
    .map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
}

/**
 * The agent as the source's and the target's Builder APIs serve it
 * (ProjectDocs, JSON-shaped). ok = identical; crews = per-crew verdict.
 */
function compareDocs(source, target, { fromName = 'the source', toName = 'the target' } = {}) {
  if (!source?.agents?.[0]) return { ok: false, crews: [], why: `could not load the agent from ${fromName}` };
  if (!target?.agents?.[0]) return { ok: false, crews: [], why: `could not load the agent from ${toName}` };
  const crews = source.agents[0].crews.map(c => {
    const d = target.agents[0].crews.find(x => x.id === c.id);
    return { id: c.id, name: c.name, same: !!d && stable(c) === stable(d) };
  });
  return { ok: stable(source) === stable(target), crews };
}

module.exports = {
  readFromDb, readFromApi, loadDocViaApi, planOf, oneLibrary,
  inspectTarget, localChangesText, copyBundle, compareDocs,
};
