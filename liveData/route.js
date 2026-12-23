/**
 * /api/live-data — the Builder's and Admin's door to live data (#1058).
 * The management center has its own, under /api/manage (manageRoute.js);
 * the Builder MCP its own text pages (mcpText.js). One service under all.
 *
 *   GET    /types                                   the source types (registry) + reader kinds
 *   GET    /agents/:slug/sources                    the agent's sources (settings, status, latest text)
 *   POST   /agents/:slug/sources                    create { typeId, name?, key?, settings?, schedule?, maxChars?, enabled? }
 *   PATCH  /agents/:slug/sources/:key               change { name?, settings?, schedule?, maxChars?, enabled? }
 *   DELETE /agents/:slug/sources/:key               delete (and its runs)
 *   POST   /agents/:slug/sources/:key/run           run now → { runId, alreadyRunning }
 *   GET    /agents/:slug/runs?source=&limit=&before=  runs, newest first (no logs)
 *   GET    /runs/:runId                             one run with its log and the text it wrote
 *   POST   /tick                                    the scheduler (service key — access/manifest.js)
 */
const express = require('express');
const service = require('./service');
const registry = require('./registry');
const { describeReaders } = require('./readers');
const executor = require('./executor');
const { runTick } = require('./tick');

const router = express.Router();

const actorOf = req => (req.builderUser && (req.builderUser.email || req.builderUser.name)) || null;

function fail(res, err) {
  if (err instanceof service.LiveDataError || (err && err.status && err.status < 500)) {
    return res.status(err.status || 400).json({ error: err.message, code: err.code || 'bad_request' });
  }
  console.error('[live-data] route error:', err);
  return res.status(500).json({ error: `Live data failed: ${err.message}`, code: 'live_data_error' });
}
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(err => fail(res, err));

router.get('/types', wrap(async (req, res) => {
  res.json({ types: registry.describeTypes(), readers: describeReaders() });
}));

router.get('/agents/:slug/sources', wrap(async (req, res) => {
  res.json(await service.listSources(req.params.slug));
}));

router.post('/agents/:slug/sources', wrap(async (req, res) => {
  res.status(201).json({ source: await service.createSource(req.params.slug, req.body || {}, actorOf(req)) });
}));

router.patch('/agents/:slug/sources/:key', wrap(async (req, res) => {
  res.json({ source: await service.updateSource(req.params.slug, req.params.key, req.body || {}) });
}));

router.delete('/agents/:slug/sources/:key', wrap(async (req, res) => {
  res.json(await service.deleteSource(req.params.slug, req.params.key));
}));

router.post('/agents/:slug/sources/:key/run', wrap(async (req, res) => {
  const { agent, row } = await service.getSource(req.params.slug, req.params.key);
  const r = await executor.startRun(row, { trigger: 'manual', actor: actorOf(req), agentSlug: agent.slug });
  res.status(r.alreadyRunning ? 200 : 202).json(r);
}));

router.get('/agents/:slug/runs', wrap(async (req, res) => {
  res.json(await service.listRuns(req.params.slug, {
    key: req.query.source ? String(req.query.source) : null,
    limit: req.query.limit,
    before: req.query.before ? String(req.query.before) : null,
  }));
}));

router.get('/runs/:runId', wrap(async (req, res) => {
  res.json({ run: await service.getRun(req.params.runId) });
}));

router.post('/tick', wrap(async (req, res) => {
  res.json(await runTick());
}));

module.exports = router;
