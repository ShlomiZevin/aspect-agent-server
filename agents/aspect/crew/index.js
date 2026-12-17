/**
 * Aspect Agent Crew Members
 *
 * Export all crew members for the Aspect agent.
 * The crew service will load these automatically.
 *
 * The demo's crews only. A "zer4u" crew used to sit here, answering from
 * Zer4U's REAL data inside the TechZone demo's crew dropdown; a client's data
 * is reachable through that client's own agent only (2026-12-17).
 */

const AspectTechnologyCrew = require('./technology.crew');
const AspectFashionCrew = require('./fashion.crew');
const AspectFMCGCrew = require('./fmcg.crew');

module.exports = {
  AspectTechnologyCrew,
  AspectFashionCrew,
  AspectFMCGCrew,
};
