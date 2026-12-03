/**
 * The management center's "צוות" page (Team): the people who work on the
 * platform, one row per address, with two switches.
 *
 *   Builder            an `email` rule in builder_access (access/people.js).
 *                      A domain rule (lybi.ai) is shown, never changed here.
 *   Management center  the EVERY-agent grant in manage_access (agent_id NULL,
 *                      manageAccess.js). Per-agent grants (a customer's
 *                      manager) are shown read only, never changed here.
 *
 * The list = every `email` rule + every address in manage_access; the name
 * and last sign-in come from builder_people (who signed in). Only someone
 * the Builder lets in is written there (access/people.js recordSignIn), so a
 * management-only person's sign-ins are not known: `signInKnown` says which.
 *
 * Only an every-agent manager reaches this (manageRoute.js requireAll). The
 * guards live here, not in the page: nobody turns off their own switch, and
 * the last Builder rule (domains counted) and the last every-agent grant stay. The data is the
 * environment's, the same in every scope. The Builder MCP only reads it
 * (`/access`); there is no grant through the MCP.
 *
 * Where the access lock is off (LYBI_ACCESS unset — the Builder needs no
 * sign-in), builder_access may not exist: nothing of it is read or written,
 * and `builderLock: false` tells the page.
 */

const access = require('../../access');
const people = require('../../access/people');
const manageAccess = require('./manageAccess');

/** The `note` on a row written from this page. */
const NOTE = 'management center';

/** A refusal the page shows as is: HTTP status, code, and a Hebrew sentence. */
class TeamError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'TeamError';
    this.status = status;
    this.code = code;
  }
}

const MSG = {
  domain: 'צריך כתובת מייל של אדם אחד, לא דומיין.',
  badEmail: 'כתובת המייל לא תקינה.',
  nothing: 'צריך לבחור לפחות הרשאה אחת.',
  exists: 'הכתובת הזו כבר ברשימה. אפשר לשנות את ההרשאות בשורה שלה.',
  own: 'אי אפשר לכבות הרשאה של עצמך.',
  lastBuilder: 'זו הגישה האחרונה לבילדר, ולכן אי אפשר לכבות אותה.',
  lastManager: 'זו ההרשאה האחרונה לכל הסוכנים במרכז הניהול, ולכן אי אפשר לכבות אותה.',
  noLock: 'בסביבה הזו הבילדר פתוח בלי כניסה, ולכן אין גישה לבילדר להפעיל או לכבות.',
  badChange: 'צריך לשנות הרשאה אחת בכל פעם.',
  notInTeam: 'לכתובת הזו אין הרשאה לבילדר או לכל הסוכנים.',
};

// One address: a local part, exactly one @, a dotted domain, no spaces.
const EMAIL = /^[a-z0-9._%+'-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
// What a person may type for a whole domain: "lybi.ai", "@lybi.ai".
const DOMAIN = /^@?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/**
 * Trimmed + lowercased single address, or a TeamError: 'domain_not_email'
 * for a bare domain, 'bad_email' for anything else that is not one address.
 */
function validateEmail(raw) {
  const e = String(raw ?? '').trim().toLowerCase();
  if (DOMAIN.test(e)) throw new TeamError(400, 'domain_not_email', MSG.domain);
  if (!e || e.length > 254 || !EMAIL.test(e)) throw new TeamError(400, 'bad_email', MSG.badEmail);
  return e;
}

const lockOn = () => access.settings.enabled();

/**
 * The whole page.
 * @returns {Promise<{
 *   builderLock: boolean,
 *   domains: Array<{ value: string, note: string | null }>,
 *   people: Array<{
 *     email: string, name: string | null, lastSignedInAt: string | null, signInKnown: boolean,
 *     builder: boolean, builderVia: string | null, manageAll: boolean,
 *     agents: Array<{ slug: string, name: string }>,
 *   }>,
 *   counts: { builder: number, manageAll: number },   // builder = every rule, domains included
 *   checkedAt: string,
 * }>}
 */
async function list() {
  const lock = lockOn();
  const [grants, rules] = await Promise.all([manageAccess.listGrants(), lock ? people.listRules() : []]);
  const domains = rules.filter(r => r.kind === 'domain');
  const emailRules = rules.filter(r => r.kind === 'email');

  const byEmail = new Map();
  const entry = email => {
    if (!byEmail.has(email)) byEmail.set(email, { email, builder: false, manageAll: false, agents: [] });
    return byEmail.get(email);
  };
  for (const r of emailRules) entry(r.value).builder = true;
  for (const g of grants) {
    const p = entry(g.email);
    if (g.agent) p.agents.push({ slug: g.agent.slug, name: g.agent.name || g.agent.slug });
    else p.manageAll = true;
  }

  const known = lock ? await people.peopleByEmail([...byEmail.keys()]) : new Map();
  const domainOf = email => {
    const d = domains.find(x => email.endsWith(`@${x.value}`));
    return d ? d.value : null;
  };

  const rows = [...byEmail.values()].map(p => {
    const row = known.get(p.email);
    const via = lock ? domainOf(p.email) : null;
    const name = row && row.name && row.name.trim().toLowerCase() !== p.email ? row.name.trim() : null;
    return {
      email: p.email,
      name,
      lastSignedInAt: row && row.last_signed_in_at ? new Date(row.last_signed_in_at).toISOString() : null,
      // A sign-in is written down only for someone the Builder lets in.
      signInKnown: lock && (p.builder || !!via),
      builder: p.builder,
      builderVia: p.builder ? null : via,
      manageAll: p.manageAll,
      agents: p.agents.sort((a, b) => a.name.localeCompare(b.name)),
    };
  });
  rows.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email, 'he'));

  return {
    builderLock: lock,
    domains: domains.map(d => ({ value: d.value, note: d.note })),
    people: rows,
    counts: { builder: rules.length, manageAll: grants.filter(g => !g.agent).length },
    checkedAt: new Date().toISOString(),
  };
}

const actorOf = actor => manageAccess.cleanEmail(actor && actor.email);

/** "הוספת אדם": a new address with the switches asked for. */
async function add({ email, builder, manage }, actor) {
  const e = validateEmail(email);
  const wantBuilder = builder === true;
  const wantManage = manage === true;
  if (!wantBuilder && !wantManage) throw new TeamError(400, 'nothing_chosen', MSG.nothing);
  if (wantBuilder && !lockOn()) throw new TeamError(409, 'builder_lock_off', MSG.noLock);
  const now = (await list()).people.find(p => p.email === e);
  if (now && (now.builder || now.manageAll)) throw new TeamError(409, 'person_exists', MSG.exists);
  const by = { grantedBy: actorOf(actor) || null, note: NOTE };
  if (wantBuilder) await people.grantEmail(e, by);
  if (wantManage) await manageAccess.grantAll(e, by);
  return list();
}

/** One switch of one row: `{ builder: bool }` or `{ manage: bool }`. */
async function set(email, change, actor) {
  const e = validateEmail(email);
  const keys = ['builder', 'manage'].filter(k => change && typeof change[k] === 'boolean');
  if (keys.length !== 1) throw new TeamError(400, 'bad_change', MSG.badChange);
  const which = keys[0];
  const on = change[which];
  if (which === 'builder' && !lockOn()) throw new TeamError(409, 'builder_lock_off', MSG.noLock);

  if (on) {
    const by = { grantedBy: actorOf(actor) || null, note: NOTE };
    if (which === 'builder') await people.grantEmail(e, by);
    else await manageAccess.grantAll(e, by);
    return list();
  }

  if (e === actorOf(actor)) throw new TeamError(403, 'own_switch', MSG.own);
  const out = which === 'builder' ? await people.revokeEmail(e) : await manageAccess.revokeAll(e);
  if (out === 'last') {
    throw which === 'builder'
      ? new TeamError(409, 'last_builder', MSG.lastBuilder)
      : new TeamError(409, 'last_manager', MSG.lastManager);
  }
  return list();
}

/** Remove a person = both switches off. Their per-agent grants stay. */
async function remove(email, actor) {
  const e = validateEmail(email);
  if (e === actorOf(actor)) throw new TeamError(403, 'own_switch', MSG.own);
  const team = await list();
  const p = team.people.find(x => x.email === e);
  if (!p || (!p.builder && !p.manageAll)) throw new TeamError(404, 'not_in_team', MSG.notInTeam);
  // Both checks before anything is deleted: never half a removal.
  if (p.builder && team.counts.builder <= 1) throw new TeamError(409, 'last_builder', MSG.lastBuilder);
  if (p.manageAll && team.counts.manageAll <= 1) throw new TeamError(409, 'last_manager', MSG.lastManager);
  if (p.builder && (await people.revokeEmail(e)) === 'last') throw new TeamError(409, 'last_builder', MSG.lastBuilder);
  if (p.manageAll && (await manageAccess.revokeAll(e)) === 'last') throw new TeamError(409, 'last_manager', MSG.lastManager);
  return list();
}

module.exports = { list, add, set, remove, validateEmail, TeamError, NOTE };
