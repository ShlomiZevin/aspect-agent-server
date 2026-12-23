/**
 * Error alert settings (task #1046) — per kind of error, who gets the email
 * and from which severity. One environment-wide setting per kind.
 *
 *   list()                 every kind with its setting (saved or the default)
 *   forKind(kind)          one kind's setting, for the alert path — never throws
 *   set(kind, patch, by)   save one kind's recipients and/or minimum severity
 *   reset(kind, by)        back to the default
 *
 * ── Where it lives ─────────────────────────────────────────────────
 *
 * One JSON blob in provider_config, key `error_alert_settings` (the platform's
 * place for config admins edit), layered over the code default:
 *   { kinds: { <kind>: { recipients: [email…], minSeverity, by, at } } }
 * Each save merges only its own kind, inside one SQL statement, so two people
 * saving two kinds at once never undo each other.
 *
 * ── The default ────────────────────────────────────────────────────
 *
 * A kind nobody saved: severity high and up, to ERROR_ALERT_EMAIL (unset →
 * shlomi@boostart.io) — exactly the alerting the platform had before #1046.
 * So an environment that never opens the page behaves as before.
 *
 * ── The alert path never waits on a person or a broken read ───────
 *
 * forKind() reads through a short cache (CACHE_MS per server instance; a save
 * on this instance refreshes it at once) and answers the default if the read
 * fails. Recording an error never reads this at all — only the alert step after
 * the write does (errorAlerts.js).
 */

const db = require('../../services/db.pg');
const registry = require('./errorRegistry');
const { DEFAULT_MIN_SEVERITY } = require('./errorRules');

const KEY = 'error_alert_settings';
const CACHE_MS = 30 * 1000;
const MAX_RECIPIENTS = 10;
/** "never email" — the lowest choice, below every severity. */
const OFF = 'off';
const MIN_SEVERITIES = [...registry.SEVERITIES, OFF];
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/i;

/** A refusal the page and the MCP show as is. */
class AlertSettingsError extends Error {
  constructor(message, code = 'bad_setting') {
    super(message);
    this.name = 'AlertSettingsError';
    this.status = 400;
    this.code = code;
  }
}

function defaultRecipients() {
  return String(process.env.ERROR_ALERT_EMAIL || 'shlomi@boostart.io')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function defaultSetting() {
  return { recipients: defaultRecipients(), minSeverity: DEFAULT_MIN_SEVERITY };
}

async function readBlob() {
  const { rows } = await db.query('SELECT value FROM provider_config WHERE key = $1 LIMIT 1', [KEY]);
  if (!rows[0] || !rows[0].value) return {};
  try {
    const v = JSON.parse(rows[0].value);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** A stored entry → the setting the platform uses (anything malformed falls back to the default's part). */
function settingOf(saved) {
  const d = defaultSetting();
  if (!saved || typeof saved !== 'object') return { ...d, custom: false, by: null, at: null };
  const recipients = Array.isArray(saved.recipients)
    ? saved.recipients.map(e => String(e).trim().toLowerCase()).filter(e => EMAIL_RE.test(e))
    : d.recipients;
  const minSeverity = MIN_SEVERITIES.includes(saved.minSeverity) ? saved.minSeverity : d.minSeverity;
  return { recipients, minSeverity, custom: true, by: saved.by || null, at: saved.at || null };
}

let cache = null; // { at, blob }

async function cachedBlob() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.blob;
  const blob = await readBlob();
  cache = { at: Date.now(), blob };
  return blob;
}

/**
 * One kind's setting, for the alert path. Never throws: a failed read answers
 * the default (what the platform did before settings existed).
 * @returns {Promise<{recipients: string[], minSeverity: string}>}
 */
async function forKind(kind) {
  try {
    const blob = await cachedBlob();
    const s = settingOf(blob.kinds && blob.kinds[kind]);
    return { recipients: s.recipients, minSeverity: s.minSeverity };
  } catch (e) {
    console.warn('[error-alerts] could not read the alert settings — using the default:', e.message);
    return defaultSetting();
  }
}

/** Every kind with its setting, in the registry's order. Reads fresh. */
async function list() {
  const blob = await readBlob();
  cache = { at: Date.now(), blob };
  return {
    defaultSetting: defaultSetting(),
    minSeverities: MIN_SEVERITIES,
    kinds: registry.KIND_IDS.map(kind => ({ kind, ...settingOf(blob.kinds && blob.kinds[kind]) })),
  };
}

function checkKind(kind) {
  if (!registry.KINDS[kind]) throw new AlertSettingsError(`Unknown kind "${kind}". Kinds: ${registry.KIND_IDS.join(', ')}.`, 'unknown_kind');
}

function cleanRecipients(list) {
  if (!Array.isArray(list)) throw new AlertSettingsError('"recipients" is a list of email addresses.', 'bad_recipients');
  const out = [];
  for (const raw of list) {
    const e = String(raw || '').trim().toLowerCase();
    if (!e) continue;
    if (!EMAIL_RE.test(e)) throw new AlertSettingsError(`"${String(raw).slice(0, 80)}" is not an email address.`, 'bad_recipients');
    if (!out.includes(e)) out.push(e);
  }
  if (out.length > MAX_RECIPIENTS) throw new AlertSettingsError(`At most ${MAX_RECIPIENTS} recipients per kind.`, 'bad_recipients');
  return out;
}

/** The stored value is not JSON at all (Postgres 22P02) — a save starts it again. */
const isNotJson = e => e && (e.code === '22P02' || /invalid input syntax for type json/i.test(String(e.message)));

async function writeKind(kind, entry) {
  try {
    await mergeKind(kind, entry);
  } catch (e) {
    if (!isNotJson(e)) throw e;
    await db.query('UPDATE provider_config SET value = $2, updated_at = now() WHERE key = $1',
      [KEY, JSON.stringify({ kinds: { [kind]: entry } })]);
  }
  cache = null;
}

async function mergeKind(kind, entry) {
  await db.query(
    `INSERT INTO provider_config (key, value, updated_at)
     VALUES ($1, jsonb_build_object('kinds', jsonb_build_object($2::text, $3::jsonb))::text, now())
     ON CONFLICT (key) DO UPDATE SET
       value = (COALESCE(NULLIF(provider_config.value, '')::jsonb, '{}'::jsonb)
                || jsonb_build_object('kinds',
                     COALESCE(NULLIF(provider_config.value, '')::jsonb -> 'kinds', '{}'::jsonb)
                     || jsonb_build_object($2::text, $3::jsonb)))::text,
       updated_at = now()`,
    [KEY, kind, JSON.stringify(entry)],
  );
}

/**
 * Save one kind's setting. `patch` = { recipients?, minSeverity? }; what is
 * left out keeps its current value (saved or default).
 * @param {string} by  who saved it (an email, or 'mcp')
 */
async function set(kind, patch, by) {
  checkKind(kind);
  const p = patch && typeof patch === 'object' ? patch : {};
  if (p.recipients === undefined && p.minSeverity === undefined) {
    throw new AlertSettingsError('Send "recipients" and/or "minSeverity".', 'empty_setting');
  }
  if (p.minSeverity !== undefined && !MIN_SEVERITIES.includes(p.minSeverity)) {
    throw new AlertSettingsError(`"minSeverity" is one of: ${MIN_SEVERITIES.join(', ')}.`, 'bad_severity');
  }
  const recipients = p.recipients !== undefined ? cleanRecipients(p.recipients) : undefined;
  const blob = await readBlob();
  const current = settingOf(blob.kinds && blob.kinds[kind]);
  const entry = {
    recipients: recipients !== undefined ? recipients : current.recipients,
    minSeverity: p.minSeverity !== undefined ? p.minSeverity : current.minSeverity,
    by: by ? String(by).slice(0, 120) : null,
    at: new Date().toISOString(),
  };
  await writeKind(kind, entry);
  return { kind, ...settingOf(entry) };
}

/** Back to the default: the kind's entry is removed. */
async function reset(kind) {
  checkKind(kind);
  try {
    await db.query(
      `UPDATE provider_config
          SET value = (NULLIF(value, '')::jsonb #- ARRAY['kinds', $2::text])::text, updated_at = now()
        WHERE key = $1 AND NULLIF(value, '') IS NOT NULL`,
      [KEY, kind],
    );
  } catch (e) {
    if (!isNotJson(e)) throw e;
    await db.query("UPDATE provider_config SET value = '{}', updated_at = now() WHERE key = $1", [KEY]);
  }
  cache = null;
  return { kind, ...settingOf(null) };
}

module.exports = {
  list, forKind, set, reset, defaultSetting, AlertSettingsError,
  KEY, OFF, MIN_SEVERITIES, MAX_RECIPIENTS,
  _internal: { settingOf, cleanRecipients, clearCache: () => { cache = null; } },
};
