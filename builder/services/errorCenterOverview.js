/**
 * The error center's overview (task #1046) — every kind of error the
 * platform catches, where it shows, who gets the email and from which
 * severity, and how often it happened in the last month. One read behind
 * the management center's error-center page (GET /api/manage/error-center)
 * and the Builder MCP (GET /builder/mcp/error-center).
 *
 * The kinds and where they show come from errorRegistry.js, the settings
 * from errorAlertSettings.js, the counts from error_events (every agent and
 * the server, the whole environment). A failed count leaves `counts` null —
 * the kinds and settings still show.
 *
 * kindCases (#1065): clicking a kind on the page opens the real cases
 * behind its count (GET /api/manage/error-center/kinds/:kind/cases, MCP
 * GET /builder/mcp/error-center/kinds/:kind/cases).
 */

const db = require('../../services/db.pg');
const registry = require('./errorRegistry');
const alertSettings = require('./errorAlertSettings');
const errorCenter = require('./errorCenter');

async function countsByKind() {
  const { rows } = await db.query(
    `SELECT kind,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE source = 'customer')::int AS customer,
            COUNT(*) FILTER (WHERE source = 'builder')::int AS builder,
            COUNT(*) FILTER (WHERE source = 'simulation')::int AS simulation,
            COUNT(*) FILTER (WHERE source IS NULL)::int AS other,
            MAX(created_at) AS last_seen
       FROM error_events
      WHERE created_at > now() - interval '${errorCenter.KEEP_DAYS} days'
      GROUP BY kind`,
  );
  return new Map(rows.map(r => [r.kind, {
    total: r.total, customer: r.customer, builder: r.builder, simulation: r.simulation, other: r.other,
    lastSeen: r.last_seen instanceof Date ? r.last_seen.toISOString() : r.last_seen || null,
  }]));
}

const NO_COUNTS = { total: 0, customer: 0, builder: 0, simulation: 0, other: 0, lastSeen: null };

/**
 * @returns {Promise<{ days, severities, minSeverities, defaultSetting, kinds: object[], areas, codes, countsAvailable }>}
 */
async function overview() {
  const d = registry.describe();
  const [settings, counts] = await Promise.all([
    alertSettings.list(),
    countsByKind().catch(e => { console.warn('[error-center] counts failed:', e.message); return null; }),
  ]);
  const settingOf = new Map(settings.kinds.map(s => [s.kind, s]));
  return {
    days: errorCenter.KEEP_DAYS,
    severities: d.severities,
    minSeverities: settings.minSeverities,
    defaultSetting: settings.defaultSetting,
    countsAvailable: !!counts,
    kinds: d.kinds.map(k => {
      const s = settingOf.get(k.id);
      return {
        ...k,
        alert: { recipients: s.recipients, minSeverity: s.minSeverity, custom: s.custom, by: s.by, at: s.at },
        counts: counts ? (counts.get(k.id) || NO_COUNTS) : null,
      };
    }),
    areas: d.areas,
    codes: d.codes,
  };
}

/** How many cases one read shows (the page says when there were more). */
const MAX_CASES = 100;

/**
 * The cases behind one kind's count (#1065): every time it happened in the
 * kept month, the whole environment, newest first (at most MAX_CASES).
 * Each case: when, which agent, where (a customer conversation — real or
 * test —, the Builder's test chat, a simulation, or no conversation), which
 * part failed and why (customerProblems.detailOf — the same line as the
 * problems page) and its handling status (errorCenter.handlingOf).
 * The management center's error-center window and the Builder MCP read it.
 * @param {string} kind  a registry kind id
 * @returns {Promise<null | { kind: { id, name, about, label }, days, total, cases: object[] }>}  null = unknown kind
 */
async function kindCases(kind) {
  const k = registry.kindOf(kind);
  if (!k) return null;
  // Loaded here: customerProblems reads the error center too.
  const { detailOf } = require('./customerProblems');
  const manageAccess = require('./manageAccess');
  const [{ total, cases }, agents] = await Promise.all([
    errorCenter.listKindCases({ kind, limit: MAX_CASES }),
    manageAccess.agentsFor({ all: true, agentIds: [] }),
  ]);
  const nameOf = new Map(agents.map(a => [a.slug, a.name]));
  const iso = v => (v instanceof Date ? v.toISOString() : v ? new Date(v).toISOString() : null);
  return {
    kind: { id: kind, name: k.name, about: k.about, label: k.label },
    days: errorCenter.KEEP_DAYS,
    total,
    cases: cases.map(r => ({
      id: Number(r.id),
      at: iso(r.created_at),
      agentSlug: r.agent_slug || null,
      agentName: r.agent_slug ? (nameOf.get(r.agent_slug) || r.agent_slug) : null,
      source: r.source || null,
      // Real / test only means something in a customer conversation (#968 — no mark = test).
      audience: r.source === 'customer' ? (r.audience === 'real' ? 'real' : 'test') : null,
      conversationId: r.conversation_id || null,
      detail: detailOf(r),
      handling: errorCenter.handlingOf({
        status: r.group_status, statusAt: r.group_status_at, note: r.group_note, by: r.group_status_by, at: r.created_at,
      }),
    })),
  };
}

module.exports = { overview, kindCases, MAX_CASES };
