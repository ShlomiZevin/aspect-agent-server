#!/usr/bin/env node
/**
 * One-off (#1118): the agent's id on conversations created before it was
 * written on every new one (builder/services/conversationAgent.js). Data
 * retention deletes by that id, so a wrong one can delete another agent's
 * conversations: an id is written only when the conversation itself PROVES it.
 *
 *   node scripts/backfill-conversation-agents.js --env staging
 *        counts only, in a read-only session
 *   node scripts/backfill-conversation-agents.js --env staging --apply --approved "acme=120,other=8"
 *        writes, only for the agents named, and only if no more conversations
 *        than the approved number would get the id (each agent its own transaction)
 *
 * Prints counts, dates and agent names, never content. Deletes nothing.
 *
 * Proof (the address alone is never proof):
 *   by id      a trigger row, a WhatsApp row, the crew it is in or the crew of
 *              a message names the agent
 *   by add-on  its add-on runs are of an add-on that only this agent has (a
 *              duplicated agent keeps the add-on ids of the original, so an id
 *              two agents have proves nothing). Not enough for an agent that
 *              may have been renamed.
 * Everything else stays without an id, with the reason (REASONS).
 *
 * To take the ids of a backfill away again (they are marked):
 *   UPDATE conversations SET metadata = metadata - 'builderAgentId' - 'builderAgentIdBy'
 *    WHERE metadata->>'builderAgentIdBy' = 'backfill';
 */
const path = require('path');
const fs = require('fs');

const AGENT_KEY = 'builderAgentId';
const MARK_KEY = 'builderAgentIdBy';
const V2_KINDS = ['live', 'builder-preview', 'simulation'];

const REASONS = {
  no_agent: 'no agent has this address now',
  two_agents: 'more than one agent has this address',
  other_slug: 'the conversation itself says another address',
  older: 'older than the agent',
  named_other: 'it names another agent',
  named_gone: 'it names an agent or a crew that no longer exists',
  other_addons: 'its add-ons are not this agent\'s',
  renamed: 'only its add-ons fit, and the agent may have had another address before',
  no_proof: 'nothing on it says which agent it was',
};

/** Read everything needed, decide per conversation. `query` = (text, values) → { rows }. Changes nothing. */
async function plan(query) {
  const all = async (sql, v) => (await query(sql, v)).rows;
  const here = async t => (await all('SELECT to_regclass($1) IS NOT NULL AS t', [t]))[0].t;

  const agents = await all(`SELECT a.id, a.slug, a.created_at::text AS created_at, a.archived_at IS NOT NULL AS archived,
      COALESCE(NULLIF(v.body->>'name', ''), a.slug) AS name
    FROM builder_agents a LEFT JOIN builder_agent_versions v ON v.id = a.active_version_id`);
  const agentIds = new Set(agents.map(a => a.id));
  const bySlug = new Map();
  for (const a of agents) bySlug.set(a.slug.toLowerCase(), [...(bySlug.get(a.slug.toLowerCase()) || []), a]);
  const agentOfCrew = new Map((await all('SELECT id, agent_id FROM builder_crews')).map(c => [c.id, c.agent_id]));

  // Which agents have an add-on instance, in any version of them or of their crews.
  const owners = new Map();
  for (const { agent_id, instance } of await all(`
      SELECT DISTINCT v.agent_id, i #>> '{}' AS instance FROM builder_agent_versions v, jsonb_path_query(v.body, '$.**.instanceId') i
      UNION
      SELECT DISTINCT c.agent_id, i #>> '{}' FROM builder_crew_versions v JOIN builder_crews c ON c.id = v.crew_id, jsonb_path_query(v.body, '$.**.instanceId') i`)) {
    if (!owners.has(instance)) owners.set(instance, new Set());
    owners.get(instance).add(agent_id);
  }

  // May have had another address: a version of it says one, or the Builder's log has a call that can rename.
  const renamed = new Set((await all(`SELECT DISTINCT a.id FROM builder_agents a JOIN builder_agent_versions v ON v.agent_id = a.id
    WHERE COALESCE(v.body->>'slug', '') <> '' AND lower(v.body->>'slug') <> lower(a.slug)`)).map(r => r.id));
  if (await here('builder_write_log')) {
    for (const r of await all(`SELECT DISTINCT a.id FROM builder_agents a JOIN builder_write_log w
      ON w.path = '/api/builder/agents/' || a.id WHERE w.method = 'PATCH' AND w.status = 200`)) renamed.add(r.id);
  }

  const convs = await all(`SELECT c.id, lower(l.url_slug) AS slug, lower(c.metadata->>'agentSlug') AS own_slug, c.metadata->>'currentCrewId' AS crew,
      COALESCE(c.metadata->>'audience' = 'real', false) AS real, c.created_at::text AS created_at,
      COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at)::text AS last
    FROM conversations c JOIN agents l ON l.id = c.agent_id
    WHERE c.kind = 'user' AND c.metadata->>'kind' = ANY($1::text[]) AND c.metadata->>'${AGENT_KEY}' IS NULL ORDER BY c.id`, [V2_KINDS]);

  const named = new Map();   // conversation → agent ids it names (null = one that no longer exists)
  const name = (conv, agentId) => { if (!named.has(conv)) named.set(conv, new Set()); named.get(conv).add(agentIds.has(agentId) ? agentId : null); };
  for (const r of await all('SELECT DISTINCT conversation_id AS c, agent_id AS a, launched_crew_id AS crew FROM trigger_events')) {
    name(r.c, r.a);
    if (r.crew) name(r.c, agentOfCrew.get(r.crew));
  }
  if (await here('whatsapp_events')) {
    for (const r of await all('SELECT DISTINCT conversation_id AS c, agent_id AS a FROM whatsapp_events WHERE conversation_id IS NOT NULL AND agent_id IS NOT NULL')) name(r.c, r.a);
  }
  for (const r of await all(`SELECT DISTINCT conversation_id AS c, metadata->>'crewId' AS crew FROM messages WHERE metadata->>'crewId' IS NOT NULL`)) name(r.c, agentOfCrew.get(r.crew));
  for (const c of convs) if (c.crew) name(c.id, agentOfCrew.get(c.crew));
  const instances = new Map();
  for (const r of await all('SELECT DISTINCT conversation_id AS c, instance_id AS i FROM addon_runs')) instances.set(r.c, [...(instances.get(r.c) || []), r.i]);

  /** → { agent, by } or { skip: reason } */
  const decide = c => {
    const at = bySlug.get(c.slug) || [];
    if (!at.length) return { skip: 'no_agent' };
    if (at.length > 1) return { skip: 'two_agents' };
    const agent = at[0];
    if (c.own_slug && c.own_slug !== c.slug) return { skip: 'other_slug' };
    if (c.created_at < agent.created_at) return { skip: 'older' };
    const says = [...(named.get(c.id) || [])];
    if (says.some(id => id && id !== agent.id)) return { skip: 'named_other' };
    if (says.includes(null)) return { skip: 'named_gone' };
    // The runs: all of them unknown to this agent, or one that only other agents have, speak against it.
    const known = (instances.get(c.id) || []).map(i => owners.get(i)).filter(Boolean);
    const ran = (instances.get(c.id) || []).length;
    if (known.some(o => !o.has(agent.id)) || (ran && !known.length && !says.length)) return { skip: 'other_addons' };
    if (says.length) return { agent, by: 'id' };
    if (!known.some(o => o.size === 1)) return { skip: 'no_proof' };
    return renamed.has(agent.id) ? { skip: 'renamed' } : { agent, by: 'addon' };
  };

  const groups = new Map(); // address → { slug, agent, stamp: [], skip: { reason: [] } }
  for (const c of convs) {
    if (!groups.has(c.slug)) groups.set(c.slug, { slug: c.slug, agent: (bySlug.get(c.slug) || []).length === 1 ? bySlug.get(c.slug)[0] : null, stamp: [], skip: {} });
    const g = groups.get(c.slug);
    const d = decide(c);
    if (d.skip) (g.skip[d.skip] = g.skip[d.skip] || []).push(c);
    else g.stamp.push({ ...c, by: d.by });
  }
  return [...groups.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

const range = list => { const l = list.map(c => c.last).sort(); return `${l[0].slice(0, 10)} to ${l[l.length - 1].slice(0, 10)}`; };
const many = list => `${list.length} (${list.filter(c => c.real).length} of real customers), last active ${range(list)}`;

function report(groups, log = console.log) {
  for (const g of groups) {
    log('');
    log(g.agent ? `${g.agent.name} — /${g.slug} (${g.agent.id}${g.agent.archived ? ', archived' : ''})` : `/${g.slug} — no single agent`);
    if (g.stamp.length) log(`  would get the id: ${many(g.stamp)} — ${g.stamp.filter(c => c.by === 'id').length} by id, ${g.stamp.filter(c => c.by === 'addon').length} by add-on`);
    else log('  would get the id: 0');
    for (const [reason, list] of Object.entries(g.skip)) log(`  stays without: ${many(list)} — ${REASONS[reason]}`);
  }
  const ready = groups.filter(g => g.stamp.length);
  log('');
  log(`Total: ${ready.reduce((n, g) => n + g.stamp.length, 0)} would get an id, ${groups.reduce((n, g) => n + Object.values(g.skip).reduce((x, l) => x + l.length, 0), 0)} stay without.`);
  if (ready.length) log(`To write all of these: --apply --approved "${ready.map(g => `${g.slug}=${g.stamp.length}`).join(',')}"`);
}

/** Write the ids of the approved agents. `approved` = { slug: count }. `tx` = fn → its own transaction. → { slug: written | 'refused' } */
async function apply(tx, approved, log = console.log) {
  const out = {};
  for (const [slug, max] of Object.entries(approved)) {
    out[slug] = await tx(async query => {
      const g = (await plan(query)).find(x => x.slug === slug);
      const ids = g ? g.stamp.map(c => c.id) : [];
      if (ids.length > max) { log(`/${slug}: REFUSED, ${ids.length} would get the id and ${max} were approved`); return 'refused'; }
      if (!ids.length) { log(`/${slug}: nothing to write`); return 0; }
      const { rows } = await query(`UPDATE conversations SET metadata = metadata || $2::jsonb
        WHERE id = ANY($1::int[]) AND metadata->>'${AGENT_KEY}' IS NULL RETURNING id`, [ids, JSON.stringify({ [AGENT_KEY]: g.agent.id, [MARK_KEY]: 'backfill' })]);
      log(`/${slug}: ${rows.length} written`);
      return rows.length;
    });
  }
  return out;
}

/** "acme=120,other=8" → { acme: 120, other: 8 } (null = not that). */
function parseApproved(text) {
  const out = {};
  for (const part of String(text || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const m = /^([^=\s]+)=(\d+)$/.exec(part);
    if (!m) return null;
    out[m[1].toLowerCase()] = Number(m[2]);
  }
  return Object.keys(out).length ? out : null;
}

async function main() {
  const { Client } = require('pg');
  const { ENVIRONMENTS } = require('../builder/environments');
  const fail = msg => { console.error(`FAILED: ${msg}`); process.exit(1); };
  const args = process.argv.slice(2);
  const valueOf = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
  const env = ENVIRONMENTS.find(e => e.id === valueOf('--env'));
  if (!env) fail('usage: backfill-conversation-agents.js --env <id> [--apply --approved "slug=count,…"]');
  if (env.frozen) fail(`${env.name} is frozen`);
  const write = args.includes('--apply');
  const approved = parseApproved(valueOf('--approved'));
  if (write && !approved) fail('--apply needs --approved "slug=count,…": the agents and numbers of an approved dry run');
  const file = path.join(__dirname, '..', env.db.credentialsFrom);
  if (!fs.existsSync(file)) fail(`missing ${env.db.credentialsFrom}`);
  const e = Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const client = new Client({
    host: env.db.host, port: 5432, database: e.DB_NAME, user: e.DB_USER, password: e.DB_PASSWORD,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000,
    options: write ? undefined : '-c default_transaction_read_only=on',
  });
  await client.connect();
  const query = (t, v) => client.query(t, v);
  const tx = async fn => {
    await client.query('BEGIN');
    try { const r = await fn(query); await client.query('COMMIT'); return r; } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; }
  };
  try {
    console.log(`${env.name} — ${write ? 'WRITING' : 'dry run, nothing is changed'}`);
    if (write) await apply(tx, approved);
    else report(await tx(plan));
  } catch (err) {
    console.error(`FAILED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

module.exports = { plan, report, apply, parseApproved, REASONS };
if (require.main === module) main();
