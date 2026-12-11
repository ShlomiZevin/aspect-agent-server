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

module.exports = { overview };
