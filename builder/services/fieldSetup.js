/**
 * Field setup (board #1022) — reading and changing the setting of an agent's
 * fields. One service for both doors that are not the Builder itself: the
 * Builder MCP and the management center. What the settings DO is
 * runtime/fieldHandling.js.
 *
 *   read({ slug })            every field of the agent and its crews, and a
 *                             token for what was read
 *   change({ slug, changes, token?, description })
 *                             a new version, from the latest active one
 *   keep(body, current)       the keep-rule of a whole-body save
 *
 * A change is never in place and never takes anyone's unsaved draft: it starts
 * from the ACTIVE version in the database, under a lock, and is saved as a new
 * active version of the agent (and of the crews whose fields changed), with
 * one shared number (#923). Customers get it after Publish. An agent or a crew
 * that was never published runs its active version, so there it applies at
 * once — `live` says which.
 *
 * `token` = exactly what was read. With it, a change on anything else is
 * refused (409 `changed`) instead of guessing what the person saw.
 */

const crypto = require('crypto');
const { eq, asc } = require('drizzle-orm');
const db = require('../../services/db.pg');
const { builderAgents, builderAgentVersions, builderCrews, builderCrewVersions } = require('../../db/schema/builder');
const fieldHandling = require('../runtime/fieldHandling');
const builderProjects = require('./builderProjects');

class FieldSetupError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.name = 'FieldSetupError'; this.status = status; this.code = code; Object.assign(this, extra); }
}

const fieldsIn = body => (body && Array.isArray(body.fields) ? body.fields : []);
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

/** The agent and its crews with their active bodies, straight from the rows. `lock` holds them. */
async function load(d, slug, { lock = false } = {}) {
  const q = query => (lock ? query.for('update') : query);
  const [agent] = await q(d.select().from(builderAgents).where(eq(builderAgents.slug, String(slug))).limit(1));
  if (!agent) throw new FieldSetupError(404, 'no_agent', `No agent "${slug}".`);
  const [version] = agent.activeVersionId
    ? await q(d.select().from(builderAgentVersions).where(eq(builderAgentVersions.id, agent.activeVersionId)).limit(1)) : [];
  if (!version) throw new FieldSetupError(409, 'no_version', 'This agent has no active version. Open it in the Builder and save once.');
  const crewRows = await q(d.select().from(builderCrews).where(eq(builderCrews.agentId, agent.id)).orderBy(asc(builderCrews.position), asc(builderCrews.id)));
  const crews = [];
  for (const crew of crewRows) {
    const [v] = crew.activeVersionId
      ? await q(d.select().from(builderCrewVersions).where(eq(builderCrewVersions.id, crew.activeVersionId)).limit(1)) : [];
    crews.push({ crew, version: v || null, body: (v && v.body) || null });
  }
  return { agent, version, body: version.body || {}, crews };
}

function tokenOf({ agent, version, body, crews }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([agent.id, version.id, body, crews.map(c => [c.crew.id, c.version && c.version.id, c.body])]))
    .digest('hex').slice(0, 32);
}

/** One field as the doors show it: what really applies, and what may be chosen. */
function rowOf(def, { crew = null, published }) {
  return {
    field: def.name,
    crewId: crew ? crew.id : null,
    crewName: crew ? crew.name : null,
    type: def.type,
    source: def.source,
    handling: { ...fieldHandling.DEFAULTS, ...(fieldHandling.handlingOf(def) || {}) },
    set: !!fieldHandling.handlingOf(def),
    canHandle: fieldHandling.canHandle(def),
    canHide: fieldHandling.canHide(def),
    live: published ? 'after_publish' : 'at_once',
  };
}

function view(loaded) {
  const { agent, version, body, crews } = loaded;
  return {
    agent: { slug: agent.slug, name: body.name || agent.slug },
    version: version.number,
    token: tokenOf(loaded),
    fields: [
      ...fieldsIn(body).filter(f => f && f.name).map(f => rowOf(f, { published: !!agent.publishedVersionId })),
      ...crews.flatMap(c => fieldsIn(c.body).filter(f => f && f.name)
        .map(f => rowOf(f, { crew: { id: c.crew.id, name: c.body.name || c.crew.id }, published: !!c.crew.publishedVersionId }))),
    ],
  };
}

async function read({ slug }) {
  return view(await load(db.getDrizzle(), slug));
}

/**
 * @param {Array<{ field, crewId?, handling }>} changes
 *   `handling` changes only the keys it names; null puts the field back to
 *   "as always". `crewId` is needed only when the name exists in more than
 *   one place.
 */
async function change({ slug, changes, token = null, description = null }) {
  if (!Array.isArray(changes) || changes.length === 0) throw new FieldSetupError(400, 'bad_change', 'Say which fields to change.');
  const d = db.getDrizzle();
  const number = await builderProjects.nextAgentWideNumber((await load(d, slug)).agent.id);
  return d.transaction(async tx => {
    const loaded = await load(tx, slug, { lock: true });
    if (token && token !== tokenOf(loaded)) {
      throw new FieldSetupError(409, 'changed', 'The agent was changed since this was loaded. Load it again and repeat the change.');
    }
    const places = [
      { crewId: null, name: 'the agent', body: loaded.body },
      ...loaded.crews.filter(c => c.body).map(c => ({ crewId: c.crew.id, name: c.body.name || c.crew.id, body: c.body })),
    ];
    const next = new Map();
    const problems = [];
    const changed = [];
    for (const c of changes) {
      if (!isObject(c) || typeof c.field !== 'string' || !c.field) { problems.push('every change names a field'); continue; }
      if (c.handling !== null && !isObject(c.handling)) { problems.push(`${c.field}: handling is an object { steps, save, message }, or null for "as always"`); continue; }
      const at = places.filter(p => (c.crewId === undefined || (c.crewId || null) === p.crewId) && fieldsIn(p.body).some(f => f && f.name === c.field));
      if (at.length === 0) { problems.push(`no field "${c.field}"${c.crewId ? ` in crew ${c.crewId}` : ''}`); continue; }
      if (at.length > 1) { problems.push(`"${c.field}" is a field of ${at.map(p => p.name).join(' and ')} — say which (crew: its id, or null for the agent)`); continue; }
      const place = at[0];
      const body = next.get(place.crewId) || { ...place.body, fields: fieldsIn(place.body).map(f => ({ ...f })) };
      const def = body.fields.find(f => f && f.name === c.field);
      const before = JSON.stringify(fieldHandling.tidy(def.handling) || null);
      const wanted = c.handling === null ? undefined : { ...(isObject(def.handling) ? def.handling : {}), ...c.handling };
      // A key sent as null goes back to its default.
      if (wanted) for (const k of Object.keys(wanted)) if (wanted[k] === null) delete wanted[k];
      problems.push(...fieldHandling.problemsOf({ ...def, handling: wanted }));
      const tidy = fieldHandling.tidy(wanted);
      if (JSON.stringify(tidy || null) === before) continue;
      if (tidy) def.handling = tidy; else delete def.handling;
      next.set(place.crewId, body);
      changed.push({ field: c.field, crewId: place.crewId });
    }
    if (problems.length) throw new FieldSetupError(400, 'bad_change', problems.join('; '), { problems });
    if (changed.length === 0) return { saved: false, changed, ...view(loaded) };

    const note = description || `Field setup: ${changed.map(c => c.field).join(', ')}`;
    for (const c of loaded.crews) {
      if (!next.has(c.crew.id)) continue;
      const versionId = builderProjects.newVersionId();
      await builderProjects.insertCrewVersion(tx, { crewId: c.crew.id, versionId, body: next.get(c.crew.id), description: note, number });
      c.version = { id: versionId, number }; c.body = next.get(c.crew.id);
    }
    // The agent always gets the number too, as a copy when only crews changed (#923).
    const versionId = builderProjects.newVersionId();
    const body = next.get(null) || loaded.body;
    await builderProjects.insertAgentVersion(tx, { agentId: loaded.agent.id, versionId, body, description: note, number });
    const [saved] = await tx.select({ number: builderAgentVersions.number }).from(builderAgentVersions).where(eq(builderAgentVersions.id, versionId)).limit(1);
    return { saved: true, changed, ...view({ ...loaded, version: { id: versionId, number: saved.number }, body }) };
  });
}

/**
 * The keep-rule for saving a WHOLE body (an assistant that edits one prompt
 * must never quietly put a field back to "as always"): a field that does not
 * mention `handling` keeps what it has now, null removes it, anything else is
 * checked. Fields are matched by id, then by name, across the agent and its
 * crews — a field may have moved between them.
 * @returns {{ body } | { problems: string[] }}
 */
function keep(body, currentBodies) {
  if (!isObject(body) || !Array.isArray(body.fields)) return { body };
  const all = currentBodies.flatMap(fieldsIn).filter(Boolean);
  const problems = [];
  const fields = body.fields.map(f => {
    if (!isObject(f)) return f;
    const out = { ...f };
    const mentioned = Object.prototype.hasOwnProperty.call(f, 'handling');
    if (!mentioned) {
      const was = all.find(x => f.id && x.id === f.id) || all.find(x => x.name === f.name);
      if (was && fieldHandling.tidy(was.handling)) out.handling = fieldHandling.tidy(was.handling);
    }
    const bad = fieldHandling.problemsOf(out);
    if (bad.length && !mentioned) bad.forEach((p, i) => { bad[i] = `${p} — kept from the current version; send "handling" for this field (null = as always)`; });
    problems.push(...bad);
    const tidy = fieldHandling.tidy(out.handling);
    if (tidy) out.handling = tidy; else delete out.handling;
    return out;
  });
  return problems.length ? { problems } : { body: { ...body, fields } };
}

module.exports = { read, change, keep, FieldSetupError };
