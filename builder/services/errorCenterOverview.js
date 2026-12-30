/**
 * The error center's overview (task #1046, #1118) — every kind of error the
 * platform catches, where it shows, who gets the email and from which
 * severity, and how often it happened in the chosen period; the same
 * failures by add-on and by trigger; and the customers left without an
 * answer. One read behind the management center's error-center page
 * (GET /api/manage/error-center) and the Builder MCP (GET /builder/mcp/error-center).
 *
 * The kinds and where they show come from errorRegistry.js, the settings
 * from errorAlertSettings.js, the counts from error_events (every agent and
 * the server, the whole environment). A failed count leaves its part null —
 * the kinds and settings still show.
 *
 * ── The period (#1118) ─────────────────────────────────────────────
 * today · week · month (this calendar month, the default) · from–to, in
 * Israel days — customerProblems.periodOf, the one place periods are counted.
 *
 * ── "No reply" (#1118) ─────────────────────────────────────────────
 * A customer left without an answer although no error was recorded:
 * customerProblems.listNoReplies, the same rows as "תקלות בשיחות" (so the
 * test agents are left out, as there). Computed when read: no severity, no
 * email and no handling status.
 *
 * ── The cases ──────────────────────────────────────────────────────
 * A click on a kind (#1065), an add-on or a trigger opens the real cases
 * behind its count: kindCases / addonCases / triggerCases.
 */

const db = require('../../services/db.pg');
const registry = require('./errorRegistry');
const alertSettings = require('./errorAlertSettings');
const errorCenter = require('./errorCenter');

/** The id of the "no reply" row — not a kind of error_events. */
const NO_REPLY = 'no_reply';
/** The stage a trigger failed in — Noa's words (#1118). */
const STAGE_NAMES = {
  find: { name: 'איתור', label: 'finding who it is due for' },
  fire: { name: 'הפעלה', label: 'running it' },
  send: { name: 'שליחה', label: 'sending it to WhatsApp' },
};
const DEFAULT_PERIOD = { range: 'month' };

// Loaded when used: customerProblems reads the error center too.
const problems = () => require('./customerProblems');
const iso = v => (v instanceof Date ? v.toISOString() : v ? new Date(v).toISOString() : null);

async function agentNames() {
  const agents = await require('./manageAccess').agentsFor({ all: true, agentIds: [] });
  const map = new Map(agents.map(a => [a.slug, a.name]));
  return slug => (slug ? map.get(slug) || slug : null);
}

async function countsByKind({ from, to }) {
  const { rows } = await db.query(
    `SELECT kind,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE source = 'customer')::int AS customer,
            COUNT(*) FILTER (WHERE source = 'builder')::int AS builder,
            COUNT(*) FILTER (WHERE source = 'simulation')::int AS simulation,
            COUNT(*) FILTER (WHERE source IS NULL)::int AS other,
            MAX(created_at) AS last_seen
       FROM error_events
      WHERE created_at >= $1 AND created_at < $2
      GROUP BY kind`,
    [from, to],
  );
  return new Map(rows.map(r => [r.kind, {
    total: r.total, customer: r.customer, builder: r.builder, simulation: r.simulation, other: r.other,
    lastSeen: iso(r.last_seen),
  }]));
}

const NO_COUNTS = { total: 0, customer: 0, builder: 0, simulation: 0, other: 0, lastSeen: null };
const byCount = (a, b) => (b.total - a.total) || (a.lastSeen < b.lastSeen ? 1 : -1);

/** One row per agent and add-on: its name, the agent, the reasons (most frequent first) and how often. */
async function addonsOf(p, nameOf) {
  const { reasonOf } = problems();
  const out = new Map();
  for (const r of await errorCenter.countByAddon(p)) {
    const key = `${r.agent_slug || ''}|${r.instance_id}`;
    const row = out.get(key) || { instanceId: r.instance_id, agentSlug: r.agent_slug || null, agentName: nameOf(r.agent_slug), name: null, total: 0, lastSeen: null, reasons: new Map() };
    const seen = iso(r.last_seen);
    if (!row.lastSeen || seen > row.lastSeen) { row.lastSeen = seen; row.name = r.label || row.name; }
    row.total += r.n;
    const reason = reasonOf(r);
    row.reasons.set(reason, (row.reasons.get(reason) || 0) + r.n);
    out.set(key, row);
  }
  return [...out.values()]
    .map(r => ({ ...r, name: r.name || r.instanceId, reasons: [...r.reasons].map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count) }))
    .sort(byCount);
}

/** The names of an environment's triggers, as they are in the agents now: `${slug}|${triggerId}` → name. */
async function triggerNames(slugs) {
  if (!slugs.length) return new Map();
  const { rows } = await db.query(
    `SELECT a.slug, t.item->>'id' AS id, t.item->>'name' AS name
       FROM builder_agents a
       JOIN builder_agent_versions v ON v.id = COALESCE(a.published_version_id, a.active_version_id)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(v.body->'triggers'->'triggers') = 'array' THEN v.body->'triggers'->'triggers' ELSE '[]'::jsonb END) AS t(item)
      WHERE a.slug = ANY($1::text[])`,
    [slugs],
  );
  return new Map(rows.filter(r => r.name).map(r => [`${r.slug}|${r.id}`, r.name]));
}

/** One row per agent, trigger and the stage it failed in. `name` null = it has none, or the row does not say which trigger. */
async function triggersOf(p, nameOf) {
  const rows = await errorCenter.countByTrigger(p);
  // The name now, else the one the error kept (a trigger that is gone).
  const names = await triggerNames([...new Set(rows.map(r => r.agent_slug).filter(Boolean))]);
  const kept = new Map(rows.filter(r => r.name).map(r => [`${r.agent_slug}|${r.trigger_id}`, r.name]));
  return rows.map(r => {
    const key = `${r.agent_slug}|${r.trigger_id}`;
    return {
      triggerId: r.trigger_id || null,
      name: names.get(key) || kept.get(key) || null,
      agentSlug: r.agent_slug || null,
      agentName: nameOf(r.agent_slug),
      stage: { id: r.stage, ...STAGE_NAMES[r.stage] },
      total: r.n,
      lastSeen: iso(r.last_seen),
    };
  }).sort(byCount);
}

/** A part of the page that can't be read is null; the rest still shows. */
const orNull = (promise, what) => promise.catch(e => { console.warn(`[error-center] ${what} failed:`, e.message); return null; });

/**
 * @param {{ range?: 'today'|'week'|'month', from?: string, to?: string }} [period]
 * @returns {Promise<object>} the period (range, from, to, fromDay, toDay, maxRangeDays, checkedAt), severities,
 *   minSeverities, defaultSetting, kinds, noReply { id, name, about, total, lastSeen }, addons, triggers, areas, codes
 */
async function overview(period = DEFAULT_PERIOD) {
  const d = registry.describe();
  const cp = problems();
  const p = await cp.periodOf(period);
  const nameOf = await agentNames();
  const [settings, counts, silent, addons, triggers] = await Promise.all([
    alertSettings.list(),
    orNull(countsByKind(p), 'counts'),
    orNull(cp.listNoReplies(p), 'no-reply'),
    orNull(addonsOf(p, nameOf), 'add-ons'),
    orNull(triggersOf(p, nameOf), 'triggers'),
  ]);
  const settingOf = new Map(settings.kinds.map(s => [s.kind, s]));
  return {
    ...cp.periodFields(p),
    severities: d.severities,
    minSeverities: settings.minSeverities,
    defaultSetting: settings.defaultSetting,
    countsAvailable: !!counts,
    noReply: {
      id: NO_REPLY,
      ...cp.explanationOf(NO_REPLY),
      total: silent ? silent.length : null,
      lastSeen: silent && silent[0] ? silent[0].at : null,
    },
    kinds: d.kinds.map(k => {
      const s = settingOf.get(k.id);
      return {
        ...k,
        alert: { recipients: s.recipients, minSeverity: s.minSeverity, custom: s.custom, by: s.by, at: s.at },
        counts: counts ? (counts.get(k.id) || NO_COUNTS) : null,
      };
    }),
    addons,
    triggers,
    areas: d.areas,
    codes: d.codes,
  };
}

/** How many cases one read shows (the page says when there were more). */
const MAX_CASES = 100;

/**
 * The rows of errorCenter.listCases as the page and the MCP show them: when,
 * which agent, where (a customer conversation — real or test —, the
 * Builder's test chat, a simulation, or no conversation), which part failed
 * and why (customerProblems.detailOf — the same line as the problems page)
 * and its handling status with the note on what was done (errorCenter.handlingOf).
 */
async function casesOf(p, title, query, partName = null) {
  const cp = problems();
  const [{ total, cases }, nameOf] = await Promise.all([
    errorCenter.listCases({ from: p.from, to: p.to, limit: MAX_CASES, ...query }),
    agentNames(),
  ]);
  return {
    kind: title,
    ...cp.periodFields(p),
    total,
    cases: cases.map(r => ({
      id: String(r.id),
      at: iso(r.created_at),
      agentSlug: r.agent_slug || null,
      agentName: nameOf(r.agent_slug),
      source: r.source || null,
      // Real / test only means something in a customer conversation (#968 — no mark = test).
      audience: r.source === 'customer' ? (r.audience === 'real' ? 'real' : 'test') : null,
      conversationId: r.conversation_id || null,
      detail: cp.detailOf(partName && !r.addon_label && !r.trigger_name ? { ...r, trigger_name: partName } : r),
      handling: errorCenter.handlingOf({
        status: r.group_status, statusAt: r.group_status_at, note: r.group_note, by: r.group_status_by, at: r.created_at,
      }),
    })),
  };
}

/**
 * The cases behind one kind's count (#1065) in the period — or behind "no reply".
 * @param {string} kind  a registry kind id, or 'no_reply'
 * @returns {Promise<null | { kind: { id, name, about, label }, total: number, cases: object[] }>}  null = unknown kind
 */
async function kindCases(kind, period = DEFAULT_PERIOD) {
  const cp = problems();
  if (kind === NO_REPLY) {
    const p = await cp.periodOf(period);
    const rows = await cp.listNoReplies(p);
    return {
      kind: { id: NO_REPLY, ...cp.explanationOf(NO_REPLY), label: 'No reply' },
      ...cp.periodFields(p),
      total: rows.length,
      cases: rows.slice(0, MAX_CASES).map(x => ({
        id: x.id, at: x.at, agentSlug: x.agentSlug, agentName: x.agentName, source: 'customer',
        audience: x.audience === 'real' ? 'real' : 'test', conversationId: x.conversationId, detail: x.detail, handling: null,
      })),
    };
  }
  const k = registry.kindOf(kind);
  if (!k) return null;
  return casesOf(await cp.periodOf(period), { id: kind, name: k.name, about: k.about, label: k.label }, { kind });
}

/** The cases of one agent's add-on (#1118); null = nothing by that name in the period. */
async function addonCases({ agentSlug, instanceId }, period = DEFAULT_PERIOD) {
  const p = await problems().periodOf(period);
  const row = (await addonsOf(p, await agentNames())).find(a => a.instanceId === instanceId && a.agentSlug === (agentSlug || null));
  if (!row) return null;
  return casesOf(p, { id: instanceId, name: row.name, about: row.agentName || '', label: row.name }, { addon: { agentSlug: row.agentSlug, instanceId } });
}

/** The cases of one agent's trigger at one stage (#1118); null = none in the period. */
async function triggerCases({ agentSlug, triggerId, stage }, period = DEFAULT_PERIOD) {
  const p = await problems().periodOf(period);
  const row = (await triggersOf(p, await agentNames())).find(t => t.triggerId === (triggerId || null) && t.agentSlug === (agentSlug || null) && t.stage.id === stage);
  if (!row) return null;
  return casesOf(p, {
    id: row.triggerId || '', name: row.name || '', about: [row.stage.name, row.agentName].filter(Boolean).join(' · '),
    label: `${row.name || 'a trigger'} (${row.stage.label})`,
  }, { trigger: { agentSlug: row.agentSlug, triggerId: row.triggerId, stage } }, row.name);
}

module.exports = { overview, kindCases, addonCases, triggerCases, MAX_CASES, NO_REPLY };
