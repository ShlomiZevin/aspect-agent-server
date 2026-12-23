/**
 * Error center — email alerts (task #903, step 6; settings per kind: #1046).
 *
 * After every recorded error: its severity (errorRegistry.severityOf — the
 * kind's severity where customers are, low in the Builder's test chat and
 * simulations unless the kind says otherwise) is compared with that kind's
 * setting (errorAlertSettings: who gets the email, from which severity).
 * When it reaches the setting, and its group is brand new — or was marked
 * handled and came back — the kind's recipients get one email. The claim in
 * errorCenter.claimAlert makes it one email per appearance even with many
 * errors at once or several server instances.
 *
 * The default setting (high and up, to ERROR_ALERT_EMAIL) is the alerting
 * the platform had before #1046: serious kinds, in a customer conversation
 * or with no conversation (the server itself), and out of credit from
 * anywhere. scripts/test-error-registry.js proves it, case by case.
 *
 *   ERROR_ALERT_EMAIL   the default recipient (default shlomi@boostart.io)
 *   ERROR_ALERTS=off    switch alerts off (e.g. a local server)
 *   LYBI_APP_URL        where the Admin link points (default https://lybi.ai)
 *
 * Registered once, from server.js. Never throws into recording.
 */

const errorCenter = require('./errorCenter');
const registry = require('./errorRegistry');
const alertSettings = require('./errorAlertSettings');

const APP_URL = String(process.env.LYBI_APP_URL || 'https://lybi.ai').replace(/\/+$/, '');

/**
 * Does this written error reach its kind's setting? Pure — exported for the
 * battery. `setting` defaults to the default setting.
 */
function isAlertable(w, setting = alertSettings.defaultSetting()) {
  if (!registry.KINDS[w.kind]) return false;
  return registry.atLeast(registry.severityOf(w), setting.minSeverity);
}

async function onWritten(w) {
  if (process.env.ERROR_ALERTS === 'off') return;
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) return;
  const setting = await alertSettings.forKind(w.kind);
  if (!setting.recipients.length || !isAlertable(w, setting)) return;
  const before = await errorCenter.readGroupRow({ slug: w.agentSlug, fingerprint: w.fingerprint });
  const claimed = await errorCenter.claimAlert({ slug: w.agentSlug, fingerprint: w.fingerprint });
  if (!claimed) return;
  const { sendErrorCenterAlert } = require('../../services/email.service');
  const to = setting.recipients.join(', ');
  await sendErrorCenterAlert({
    to,
    agentSlug: w.agentSlug,
    what: before && before.status === 'handled' ? 'back' : 'new',
    error: { ...w, severity: registry.severityOf(w) },
    link: w.agentSlug ? `${APP_URL}/${encodeURIComponent(w.agentSlug)}/builder/admin/errors` : null,
  });
  console.log(`[error-center] alert sent to ${to}: ${w.agentSlug || 'server'} · ${w.message.slice(0, 80)}`);
}

let registered = false;
function register() {
  if (registered) return;
  registered = true;
  errorCenter.onWrite(onWritten);
}

module.exports = { register, isAlertable, _internal: { onWritten } };
