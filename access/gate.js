/**
 * The gate: the one middleware every request passes while the lock exists
 * (LYBI_ACCESS=report or on). Mounted right after CORS — before any body is
 * read and before any route — and not mounted at all when the lock is off.
 *
 * It answers two questions and records the answers on the request:
 *   req.access      { rule, principal } — which door this address has
 *                   (manifest.js) and who is asking
 *   req.builderUser who is signed in, for anything that keeps evidence:
 *                   { email, name, picture, via, keyId? } — via 'session' |
 *                   'mcp' | 'service' | 'internal'. Never read from the body.
 *                   A bank's manager is not one (they are req.manageUser).
 *
 * report: nobody is refused; a request that would have been refused is
 * logged (`[access-report]`, one JSON line), and a failure of the gate
 * itself lets the request through.
 * on: refused unless the door opens. If we cannot check who is asking (the
 * database is down) the answer is 503 `access_unavailable` — the client
 * holds the call and retries, exactly as it does for a 401, so a save is
 * never lost. A customer never waits for the gate: with no staff credential
 * on the request it reads nothing from the database.
 */

const { safeError } = require('../services/safeError');
const settings = require('./settings');
const session = require('./session');
const people = require('./people');
const keys = require('./keys');
const internal = require('./internal');
const tickets = require('./tickets');
const redact = require('./redact');
const mcpPage = require('./mcpPage');
const writeLog = require('./writeLog');
const { ruleFor } = require('./manifest');

const NONE = { kind: 'none' };
const MCP_ENTRY = /^\/builder\/mcp\/?$/i;
const MCP_KEY_PATH = /^\/builder\/mcp\/k\/([^/]+)(\/.*)?$/i;

/** Who is asking — from the credential on the request, never its body. */
async function principalOf(req, rule) {
  if (rule.access === 'mcp') {
    const m = MCP_KEY_PATH.exec(req.path);
    const hit = m && await keys.verifyMcp(m[1]);
    return hit
      ? { kind: 'mcp', keyId: hit.keyId, email: hit.person.email, name: hit.person.name || hit.person.email, person: hit.person }
      : NONE;
  }
  const token = session.fromRequest(req);
  if (!token) {
    if (!rule.ticket || !['GET', 'HEAD'].includes(req.method) || !req.query.ticket) return NONE;
    const t = await tickets.verify(String(req.query.ticket));
    if (!t) return NONE;
    const row = await people.person(t.email);
    if (!row || row.blocked_at) return NONE;
    return { kind: 'builder', via: 'ticket', email: row.email, name: row.name || row.email, picture: null, person: row };
  }
  if (token.startsWith('lybi_svc_')) {
    const s = await keys.verifyService(token);
    return s ? { kind: 'service', keyId: s.keyId, scope: s.scope, label: s.label } : NONE;
  }
  if (token.startsWith('int.')) {
    const i = await internal.verify(token);
    return i ? { kind: 'internal', by: i.by } : NONE;
  }
  if (/^v\d\./.test(token)) {
    const who = await session.verify(token);
    if (!who) return NONE;
    const c = await people.checkSession(who);
    // Signed in, but the Builder is not theirs (a bank's manager, a private
    // Google account) — or it is, and it is time to sign in again.
    if (!c.ok) return { ...NONE, code: c.code, email: who.email };
    return {
      kind: 'builder', via: 'session', email: who.email, name: who.name, picture: who.picture,
      person: c.person, expiresAt: c.expiresAt,
    };
  }
  return NONE; // a customer token, Gate's own keys, …: not ours to judge
}

/** Does this door open for them? */
function opens(rule, p, req) {
  const get = ['GET', 'HEAD'].includes(req.method);
  switch (rule.access) {
    case 'public': case 'own': case 'open': case 'customer':
      return true;
    case 'mcp':
      return p.kind === 'mcp';
    case 'mcp-door': {
      if (p.kind === 'service' && p.scope === 'full') return true; // our scripts
      const until = settings.mcpOpenUntil();
      return get && !!until && until > new Date();
    }
    case 'builder':
      return p.kind === 'builder';
    case 'service':
      return p.kind === 'service' && p.scope === 'full';
    case 'hidden':
      return false;
    default: // staff
      if (p.kind === 'builder') return true;
      if (p.kind === 'service') return p.scope === 'full' || (rule.read && get);
      return p.kind === 'internal' && rule.internal;
  }
}

function builderUserOf(p) {
  switch (p.kind) {
    case 'builder': return { email: p.email, name: p.name, picture: p.picture || null, via: 'session' };
    case 'mcp': return { email: p.email, name: p.name, picture: null, via: 'mcp', keyId: p.keyId };
    case 'service': return { email: null, name: `service: ${p.label}`, picture: null, via: 'service', keyId: p.keyId };
    case 'internal': return { email: null, name: p.by || 'Lybi server', picture: null, via: 'internal' };
    default: return undefined;
  }
}

/** A credential of ours on the request — so a failure to check it matters. */
function carriesStaffCredential(req) {
  return /^(v\d\.|lybi_svc_|int\.)/.test(session.fromRequest(req) || '');
}

/** The address with its ids taken out, for counting. */
const shapeOf = path => redact(path).replace(/\/\d+(?=\/|$)/g, '/:n');

function report(req, rule, p, why) {
  console.log('[access-report]', JSON.stringify({
    why, method: req.method, path: shapeOf(req.path).slice(0, 200), rule: rule.id, door: rule.access,
    who: p.kind === 'none' ? (p.code ? `${p.code}: ${p.email}` : 'nobody') : p.kind,
    origin: req.get('origin') || null, agent: String(req.get('user-agent') || '').slice(0, 60),
  }));
}

function refuse(req, res, rule, p) {
  if (rule.access === 'hidden') return res.status(404).json({ error: 'Not found' });
  if (rule.access === 'mcp' || rule.access === 'mcp-door') {
    const entry = MCP_ENTRY.test(req.path) || (rule.access === 'mcp' && !(MCP_KEY_PATH.exec(req.path) || [])[2]?.replace('/', ''));
    const get = ['GET', 'HEAD'].includes(req.method);
    // 200 on the address people paste: many chats show their assistant
    // nothing but "HTTP 401" otherwise, and this page is the help.
    return res.status(entry && get ? 200 : 401).type('text/plain; charset=utf-8')
      .send(rule.access === 'mcp' ? mcpPage.deadLink(req) : mcpPage.needsLink(req));
  }
  if (p.kind === 'none' && (p.code === 'not_allowed' || p.code === 'blocked')) {
    return res.status(403).json({ error: 'This account does not open the Builder', code: 'no_builder_access', email: p.email });
  }
  if (p.kind !== 'none') return res.status(403).json({ error: 'This credential does not open this address', code: 'wrong_credential' });
  return res.status(401).json({ error: 'Sign in first', code: 'sign_in_required' });
}

async function gate(req, res, next) {
  if (req.method === 'OPTIONS') return next();
  const rule = ruleFor(req.method, req.path);
  req.access = { rule, principal: NONE };
  if (rule.access === 'mcp' || rule.access === 'mcp-door') mcpPage.headers(res);

  let principal;
  try {
    principal = await principalOf(req, rule);
  } catch (err) {
    console.error('[access] could not check who is asking:', safeError(err));
    // Doors that stand open anyway never depend on the check — except a
    // customer route reached with a staff credential: served as an outsider
    // it would run another version than the one on their screen.
    const standsOpen = ['public', 'own', 'open'].includes(rule.access)
      || (rule.access === 'customer' && !carriesStaffCredential(req));
    if (!settings.enforcing() || standsOpen) return next();
    if (rule.access === 'hidden') return refuse(req, res, rule, NONE);
    res.set('Retry-After', '3');
    return res.status(503).json({ error: 'Could not check the sign-in right now. Try again in a moment.', code: 'access_unavailable' });
  }

  req.access.principal = principal;
  const user = builderUserOf(principal);
  if (user) req.builderUser = user;
  if (principal.kind === 'mcp') writeLog.mcpRead(req, principal);

  if (!opens(rule, principal, req)) {
    if (settings.enforcing()) return refuse(req, res, rule, principal);
    report(req, rule, principal, 'refused');
  }
  if (rule.access === 'mcp-door') mcpPage.announceSwitch(req, res);
  if (user) writeLog.onFinish(req, res, rule, principal);
  next();
}

module.exports = { gate, principalOf, opens, builderUserOf, report };
