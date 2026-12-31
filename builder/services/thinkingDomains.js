/**
 * thinkingDomains — the thinking domains an agent defines (#1073): which
 * add-on writes each one, per crew. Definitions only; what a domain holds is
 * the conversation's state.
 *
 * The add-ons that write to the brain's `thinking` section, with the domain
 * each falls back to when none is set (plugins/thinker, plugins/fieldInterviewer).
 * The Builder's page derives the same list: src/builder/state/thinkingDomains.ts.
 */

const thinker = require('../addons/thinker.addon.json');
const interviewer = require('../addons/fieldInterviewer.addon.json');

const WRITERS = {
  [thinker.pluginId]: { type: thinker.displayName, domain: 'strategy' },
  [interviewer.pluginId]: { type: interviewer.displayName, domain: 'interview' },
};

const text = v => (typeof v === 'string' ? v.trim() : '');

function rowsOf(addons) {
  return (Array.isArray(addons) ? addons : []).filter(a => a && WRITERS[a.pluginId]).map(a => ({
    instanceId: a.instanceId,
    name: text(a.config?.name) || WRITERS[a.pluginId].type,
    type: WRITERS[a.pluginId].type,
    domain: text(a.config?.domain) || WRITERS[a.pluginId].domain,
    on: a.enabled !== false,
  }));
}

/** `[{ crewId, crew, domains: [{ instanceId, name, type, domain, on, shared }] }]`, the agent's own chain first. */
function listThinkingDomains(agent) {
  const groups = [
    { crewId: null, crew: 'Every crew', domains: rowsOf(agent.cortex) },
    ...(agent.crews || []).map(c => ({ crewId: c.id, crew: c.name, domains: rowsOf(c.addons) })),
  ].filter(g => g.domains.length > 0);
  const uses = new Map();
  for (const d of groups.flatMap(g => g.domains)) uses.set(d.domain, (uses.get(d.domain) || 0) + 1);
  for (const d of groups.flatMap(g => g.domains)) d.shared = uses.get(d.domain) > 1;
  return groups;
}

module.exports = { listThinkingDomains };
