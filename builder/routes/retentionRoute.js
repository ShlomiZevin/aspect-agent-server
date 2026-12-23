/**
 * Data retention — the management center's API (the "זמן שמירת מידע" page).
 * Mounted by manageRoute.js under /api/manage/retention, behind its sign-in
 * door (req.manageUser). The environment's setting, so the same answer in
 * every scope. Anyone signed in reads; only the Lybi team (an every-agent
 * grant) changes it or runs it — 403 'read_only' otherwise.
 *
 *   GET  /api/manage/retention            the periods, the last sweeps, ready / auto / running, canEdit
 *   POST /api/manage/retention/preview    { <kind>: 'keep' | days, … } → { counts: { <kind>: conversations } }
 *                                         what a sweep would reach now with these periods (nothing changes)
 *   PUT  /api/manage/retention            { <kind>: 'keep' | days, … } — only the kinds sent change
 *                                         (400 'bad_retention')
 *   POST /api/manage/retention/run        run a sweep now; answers when it is done (or after 20 s,
 *                                         with running: true) — 409 'running' | 'nothing_set' | 'not_ready'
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
  not_ready: 'This environment needs database migration 079 first',
};

function fail(res, err, what) {
  if (err instanceof dataRetention.RetentionError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[manage] retention: ${what} failed:`, safeError(err));
  res.status(500).json({ error: `Could not ${what}` });
}

function lybiOnly(req, res, next) {
  if (!req.manageUser || !req.manageUser.all) return res.status(403).json({ error: 'Read only', code: 'read_only' });
  next();
}

const view = async req => ({ ...(await dataRetention.status()), canEdit: !!(req.manageUser && req.manageUser.all) });

router.get('/', async (req, res) => {
  try { res.json(await view(req)); } catch (err) { fail(res, err, 'read the retention settings'); }
});

router.post('/preview', lybiOnly, async (req, res) => {
  try {
    const patch = dataRetention.validatePatch(req.body);
    const { periods } = await dataRetention.getSettings();
    res.json({ counts: await dataRetention.preview({ ...periods, ...patch }) });
  } catch (err) { fail(res, err, 'count what would be deleted'); }
});

router.put('/', lybiOnly, async (req, res) => {
  try {
    await dataRetention.setSettings(req.body, req.manageUser.email);
    res.json(await view(req));
  } catch (err) { fail(res, err, 'save the retention settings'); }
});

router.post('/run', lybiOnly, async (req, res) => {
  try {
    const job = dataRetention.sweep({ trigger: 'manual', actor: req.manageUser.email });
    job.catch(() => { /* recorded on the sweep and logged there */ });
    const out = await Promise.race([job, new Promise(r => setTimeout(() => r({ pending: true }), WAIT_MS).unref())]);
    if (out.skipped) return res.status(409).json({ error: SKIPPED[out.skipped] || out.skipped, code: out.skipped });
    res.json(await view(req));
  } catch (err) { fail(res, err, 'run the deletion'); }
});

module.exports = router;
