/**
 * Data retention — the management center's API (the "זמן שמירת מידע" page).
 * Mounted by manageRoute.js under /api/manage/retention, behind its sign-in
 * door (req.manageUser). One setting per agent (#1118).
 *
 *   GET  /api/manage/retention                  every agent with its periods and last deletion —
 *                                               an every-agent grant only (403 'not_all')
 *   ?slug=<agent> or ?id=<agent id> on all of these (a deleted agent has only its id; 404 'no_agent'):
 *   GET  /api/manage/retention/agent            its periods, last deletions, who changed what, canEdit
 *   POST /api/manage/retention/agent/preview    { <kind>: 'keep' | days, … } → { counts: { <kind>:
 *                                               { conversations, real, from, to, tables } } } — nothing changes
 *   PUT  /api/manage/retention/agent            { periods: { <kind>: 'keep' | days, … }, expected?: { <kind>: conversations } }
 *                                               only the kinds sent change (400 'bad_retention'); more to delete
 *                                               than `expected` → 409 'confirm_needed' + counts, nothing saved
 *   POST /api/manage/retention/agent/run        delete now, this agent only; answers when it is done (or after
 *                                               20 s, with running: true) — 409 'running' | 'nothing_set' |
 *                                               'not_ready' | 'old_setting'
 *
 * Whoever may open the agent reads it; only the Lybi team (an every-agent
 * grant) changes or runs — 403 'read_only' otherwise.
 *
 * All of it: builder/services/dataRetention.js (the Builder MCP uses the same).
 */

const express = require('express');
const dataRetention = require('../services/dataRetention');
const { safeError } = require('../../services/safeError');

const router = express.Router();
const WAIT_MS = 20000;

const SKIPPED = {
  running: 'A deletion is already running',
  nothing_set: 'Every kind is kept: there is nothing to delete',
  not_ready: 'This environment needs database migrations 079 and 092 first',
  old_setting: 'The old setting for the whole environment still holds periods: nothing is deleted until it is removed',
};

function fail(res, err, what) {
  if (err instanceof dataRetention.RetentionError) {
    return res.status(err.status).json({ error: err.message, code: err.code, ...(err.counts ? { counts: err.counts } : {}) });
  }
  console.error(`[manage] retention: ${what} failed:`, safeError(err));
  res.status(500).json({ error: `Could not ${what}` });
}

function lybiOnly(req, res, next) {
  if (!req.manageUser.all) return res.status(403).json({ error: 'Read only', code: 'read_only' });
  next();
}

/** The agent of the call → req.retentionAgent. "Not yours" and "no such agent" are one answer, as everywhere in the center. */
async function theAgent(req, res, next) {
  const { slug, id } = req.query;
  let agent = null;
  try {
    agent = await dataRetention.resolveAgent(id ? { id: String(id) } : { slug: String(slug || '') });
  } catch (err) {
    if (req.manageUser.all || err.code !== 'no_agent') return fail(res, err, 'find the agent');
  }
  if (!req.manageUser.all && !(agent && req.manageUser.agentIds.includes(agent.id))) {
    return res.status(403).json({ error: 'No access to this agent', code: 'no_agent_access' });
  }
  req.retentionAgent = agent;
  next();
}

const view = async req => ({ ...(await dataRetention.status(req.retentionAgent)), canEdit: !!req.manageUser.all });

router.get('/', async (req, res) => {
  if (!req.manageUser.all) return res.status(403).json({ error: 'Every-agent view is for an every-agent grant', code: 'not_all' });
  try { res.json(await dataRetention.overview()); } catch (err) { fail(res, err, 'read the retention settings'); }
});

router.get('/agent', theAgent, async (req, res) => {
  try { res.json(await view(req)); } catch (err) { fail(res, err, 'read the retention settings'); }
});

router.post('/agent/preview', theAgent, lybiOnly, async (req, res) => {
  try {
    res.json({ counts: await dataRetention.preview(req.retentionAgent.id, req.body) });
  } catch (err) { fail(res, err, 'count what would be deleted'); }
});

router.put('/agent', theAgent, lybiOnly, async (req, res) => {
  try {
    const { periods, expected } = req.body || {};
    await dataRetention.setSettings(req.retentionAgent, periods, { actor: req.manageUser.email, via: 'manage', expected });
    res.json(await view(req));
  } catch (err) { fail(res, err, 'save the retention settings'); }
});

router.post('/agent/run', theAgent, lybiOnly, async (req, res) => {
  try {
    const job = dataRetention.sweep({ trigger: 'manual', actor: req.manageUser.email, agentId: req.retentionAgent.id });
    job.catch(() => { /* recorded on the sweep and logged there */ });
    const out = await Promise.race([job, new Promise(r => setTimeout(() => r({ pending: true }), WAIT_MS).unref())]);
    if (out.skipped) return res.status(409).json({ error: SKIPPED[out.skipped] || out.skipped, code: out.skipped });
    res.json(await view(req));
  } catch (err) { fail(res, err, 'run the deletion'); }
});

module.exports = router;
