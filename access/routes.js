/**
 * /api/access — signing in to the Builder, and the person's own things.
 *
 *   GET  /config    { mode: 'off'|'report'|'on', clientId } — the only one
 *                   that answers while the lock is off
 *   POST /sign-in   { idToken } → { token, expiresAt, email, name, picture,
 *                     builder: bool, builderExpiresAt, manage: bool }
 *                   One sign-in for the Builder and the management center.
 *                   403 { code: 'no_access', email } when neither is theirs.
 *   — with a Builder session —
 *   GET    /me                    who, until when
 *   POST   /sign-out-everywhere   every session until now stops opening the Builder
 *   POST   /ticket                { ticket, expiresAt } for file links (tickets.js)
 *   GET    /my-link               the personal MCP link, or { link: null }
 *   POST   /my-link               the same, made on first ask
 *   POST   /my-link/replace       a new one; the old stops at once
 *   DELETE /my-link               turn it off
 *
 * The gate decides who reaches each of these (manifest.js); nothing here
 * re-checks it.
 */

const express = require('express');
const { safeError } = require('../services/safeError');
const settings = require('./settings');
const session = require('./session');
const people = require('./people');
const keys = require('./keys');
const tickets = require('./tickets');
const policy = require('./policy');
const environments = require('../builder/environments');

// Loaded on first use: it pulls the Aspect sign-in stack. We use only its
// Google-token check (audience = our OAuth client).
const googleAuth = () => require('../services/google-auth.service');

const router = express.Router();

router.get('/config', (_req, res) => {
  const mode = settings.mode();
  if (mode === 'off') return res.json({ mode });
  const g = googleAuth();
  res.json({ mode, clientId: g.isConfigured() ? g.CLIENT_ID : '' });
});

// Nothing else exists while the lock is off.
router.use((_req, res, next) => (settings.enabled() ? next() : res.status(404).json({ error: 'Not found' })));
router.use(express.json({ limit: '64kb' }));

function fail(res, err, what) {
  console.error(`[access] ${what}:`, safeError(err));
  res.status(503).json({ error: 'That did not work right now. Try again in a moment.', code: 'access_unavailable' });
}

const DAY_MS = 24 * 3600 * 1000;

router.post('/sign-in', async (req, res) => {
  let who;
  try {
    who = await googleAuth().verify(req.body && req.body.idToken);
  } catch (err) {
    if (err.name === 'AuthError') return res.status(err.code || 401).json({ error: err.message, code: 'google_failed' });
    return fail(res, err, 'Google sign-in');
  }
  try {
    const row = await people.person(who.email);
    const builder = !(row && row.blocked_at) && await people.allowedBy(who);
    const manage = !!(await require('../builder/services/manageAccess').grantsFor(who.email));
    if (!builder && !manage) {
      // Say which address it was, so a wrong Google account is obvious.
      return res.status(403).json({ error: 'No access for this address', code: 'no_access', email: who.email });
    }
    if (builder) await people.recordSignIn(who);
    const { token, expiresAt } = await session.issue(who);
    res.json({
      token, expiresAt, email: who.email, name: who.name, picture: who.picture, builder, manage,
      builderExpiresAt: builder ? new Date(Date.now() + policy.BUILDER_SESSION_DAYS * DAY_MS).toISOString() : null,
    });
  } catch (err) {
    fail(res, err, 'sign-in');
  }
});

/** The signed-in person — null when the lock only reports and nobody is. */
const me = req => (req.access && req.access.principal.kind === 'builder' ? req.access.principal : null);

// In report mode the gate lets everyone through; these still need a person.
router.use((req, res, next) => (me(req) ? next() : res.status(401).json({ error: 'Sign in first', code: 'sign_in_required' })));

router.get('/me', (req, res) => {
  const p = me(req);
  res.json({ email: p.email, name: p.name, picture: p.picture, builderExpiresAt: p.expiresAt });
});

router.post('/sign-out-everywhere', async (req, res) => {
  try {
    await people.signOutEverywhere(me(req).email);
    res.json({ ok: true });
  } catch (err) { fail(res, err, 'sign out everywhere'); }
});

router.post('/ticket', async (req, res) => {
  try { res.json(await tickets.mint(me(req).email, me(req).expiresAt)); } catch (err) { fail(res, err, 'ticket'); }
});

/**
 * The address people paste. The environment's own server address when we
 * know it (the site's short address only redirects the bare page), else the
 * address this request came in on.
 */
function linkOf(req, link) {
  if (!link) return { link: null };
  const proto = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
  const here = `${proto}://${req.get('x-forwarded-host') || req.get('host')}`;
  const env = environments.currentEnvironment(here);
  return { link: `${env ? env.server : here}/builder/mcp/k/${link.key}`, createdAt: link.createdAt, lastUsedAt: link.lastUsedAt };
}

router.get('/my-link', async (req, res) => {
  try { res.json(linkOf(req, await keys.myLink(me(req).email))); } catch (err) { fail(res, err, 'my link'); }
});

router.post('/my-link', async (req, res) => {
  try { res.json(linkOf(req, await keys.ensureLink(me(req).email))); } catch (err) { fail(res, err, 'my link'); }
});

router.post('/my-link/replace', async (req, res) => {
  try { res.json(linkOf(req, await keys.replaceLink(me(req).email, me(req).email))); } catch (err) { fail(res, err, 'replace my link'); }
});

router.delete('/my-link', async (req, res) => {
  try { res.json({ revoked: await keys.revokeLink(me(req).email, me(req).email) }); } catch (err) { fail(res, err, 'turn off my link'); }
});

module.exports = router;
