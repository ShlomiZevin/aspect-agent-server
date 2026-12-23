/**
 * Lybi Gate (beta) — the API, mounted at /api/gate (one line in server.js).
 * The connection between a bank and Lybi: data in, data out, keys, log. What
 * happens to a field is not decided here but in the agent's field setup
 * (#1022); Gate is not connected to agents yet, so what comes in is checked,
 * counted and logged, and no value is saved (services/intake.js).
 * Client: the management center page (aspect-react-client/src/manage/pages/GatePage/).
 *
 * The bank's systems (an API key, POST only):
 *   POST /v1/records            Authorization: Bearer gk_live_…
 *                               { records: [ {...}, ... ] } (or one object)
 *                               → 202 { accepted, fields, saved: false }
 *                               401 'bad_key' · 400/413 on a bad body
 *
 * The management center (its signed-in session — manageSession / manageAccess, read-only):
 *   GET    /overview
 *   GET    /keys · POST /keys { name } (the key is returned ONCE) · DELETE /keys/:id (revoke)
 *   GET    /connections · POST /connections · PUT /connections/:id · DELETE /connections/:id
 *   POST   /connections/:id/test         { ping } → reachable?
 *   POST   /setup/mock-bank              connect the mock bank: a lookup and a handoff connection
 *   POST   /upload                       { records } — a file, checked and counted like a push
 *   GET    /records · GET /records/:id   the records of before #1035, read only
 *   GET    /log[?kind=&limit=]
 *
 * The mock bank (its own secret): /mock-bank/* — see mockBank/router.js.
 */

const express = require('express');
const intake = require('./services/intake');
const history = require('./services/history');
const keys = require('./services/keys');
const connections = require('./services/connections');
const log = require('./services/log');
const crypto = require('./services/crypto');
const bank = require('./mockBank/bank');
const db = require('../services/db.pg');

/** The default door: a signed-in management-center user (any grant). */
async function manageDoor(req, res, next) {
  try {
    const manageSession = require('../builder/services/manageSession');
    const manageAccess = require('../builder/services/manageAccess');
    const who = await manageSession.verify(manageSession.fromRequest(req));
    if (!who) return res.status(401).json({ error: 'Sign in first', code: 'signed_out' });
    const grants = await manageAccess.grantsFor(who.email);
    if (!grants) return res.status(403).json({ error: 'No access for this address', code: 'no_access' });
    req.gateActor = who.email;
    next();
  } catch (err) {
    fail(res, err, 'checking the session');
  }
}

function fail(res, err, what) {
  if (err && err.code === 'gate_not_configured') return res.status(503).json({ error: err.message, code: err.code });
  if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[gate] ${what} failed:`, err);
  res.status(500).json({ error: err && err.message ? err.message : 'error' });
}

const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (err) { fail(res, err, what); } };

function baseUrl(req) {
  const proto = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
  return `${proto}://${req.get('host')}${req.baseUrl}`;
}

/**
 * @param {{ requireAdmin?: Function }} [opts]  requireAdmin must set req.gateActor (default: the management center's session)
 */
function createGateRouter({ requireAdmin = manageDoor } = {}) {
  const router = express.Router();

  router.use('/mock-bank', require('./mockBank/router'));

  // ── The bank's systems ────────────────────────────────────────────
  router.post('/v1/records', async (req, res) => {
    const started = Date.now();
    let key = null;
    try {
      crypto.assertConfigured();
      key = await keys.authenticate(req.get('authorization'));
      if (!key) {
        await log.write({ kind: 'inbound', direction: 'in', status: 'rejected', httpStatus: 401, summary: { reason: 'bad or revoked key' }, durationMs: Date.now() - started });
        return res.status(401).json({ error: 'missing, unknown or revoked key', code: 'bad_key' });
      }
      const body = req.body;
      const rows = Array.isArray(body) ? body : Array.isArray(body && body.records) ? body.records : body && typeof body === 'object' ? [body] : null;
      const out = intake.receive(rows);
      await log.write({
        kind: 'inbound', direction: 'in', status: 'ok', httpStatus: 202, actor: key.prefix, durationMs: Date.now() - started,
        summary: { key: key.name, records: out.accepted, fields: out.fields },
      });
      res.status(202).json(out);
    } catch (err) {
      if (err && err.status) {
        await log.write({ kind: 'inbound', direction: 'in', status: 'rejected', httpStatus: err.status, actor: key && key.prefix, summary: { reason: err.code }, durationMs: Date.now() - started });
      }
      fail(res, err, 'inbound records');
    }
  });

  // ── The management center ─────────────────────────────────────────
  const admin = express.Router();
  admin.use(requireAdmin);

  admin.get('/overview', wrap('overview', async (_req, res) => {
    let configured = true;
    try { crypto.assertConfigured(); } catch { configured = false; }
    const [keyList, conns, today] = await Promise.all([
      keys.list(), connections.list(),
      db.query(`SELECT kind, status, count(*)::int AS n FROM gate_log WHERE at >= date_trunc('day', now()) GROUP BY kind, status`),
    ]);
    res.json({
      configured,
      keys: { active: keyList.filter(k => k.active).length, total: keyList.length },
      connections: conns.map(c => ({ id: c.id, kind: c.kind, name: c.name, enabled: c.enabled, lastStatus: c.lastStatus, lastCalledAt: c.lastCalledAt })),
      today: today.rows,
    });
  }));

  admin.get('/keys', wrap('keys', async (_req, res) => res.json({ keys: await keys.list() })));
  admin.post('/keys', wrap('create key', async (req, res) => {
    const k = await keys.create(req.body && req.body.name, req.gateActor);
    await log.write({ kind: 'key_created', direction: 'admin', status: 'ok', actor: req.gateActor, summary: { name: k.name, prefix: k.prefix } });
    res.status(201).json({ key: k });
  }));
  admin.delete('/keys/:id', wrap('revoke key', async (req, res) => {
    const k = await keys.revoke(req.params.id);
    if (!k) return res.status(404).json({ error: 'no such active key', code: 'no_key' });
    await log.write({ kind: 'key_revoked', direction: 'admin', status: 'ok', actor: req.gateActor, summary: { name: k.name, prefix: k.prefix } });
    res.json({ key: k });
  }));

  admin.get('/connections', wrap('connections', async (_req, res) => res.json({ connections: await connections.list() })));
  admin.post('/connections', wrap('create connection', async (req, res) => {
    const c = await connections.create(req.body || {}, req.gateActor);
    await log.write({ kind: 'connection_saved', direction: 'admin', status: 'ok', actor: req.gateActor, connectionId: c.id, summary: { name: c.name, kind: c.kind } });
    res.status(201).json({ connection: c });
  }));
  admin.put('/connections/:id', wrap('update connection', async (req, res) => {
    const c = await connections.update(req.params.id, req.body || {});
    await log.write({ kind: 'connection_saved', direction: 'admin', status: 'ok', actor: req.gateActor, connectionId: c.id, summary: { name: c.name, kind: c.kind } });
    res.json({ connection: c });
  }));
  admin.delete('/connections/:id', wrap('delete connection', async (req, res) => {
    await connections.remove(req.params.id);
    await log.write({ kind: 'connection_deleted', direction: 'admin', status: 'ok', actor: req.gateActor, connectionId: req.params.id });
    res.json({ ok: true });
  }));
  admin.post('/connections/:id/test', wrap('test connection', async (req, res) => res.json(await connections.test(req.params.id, req.gateActor))));
  admin.post('/setup/mock-bank', wrap('connect the mock bank', async (req, res) => {
    crypto.assertConfigured();
    const base = baseUrl(req);
    const secret = await bank.rotateSecret();
    const existing = await connections.list();
    const want = [
      { kind: 'lookup', name: 'בנק הדגמה – בדיקת לקוח', url: `${base}/mock-bank/customers/lookup`, sendFields: ['leadId', 'passportNumber'] },
      { kind: 'handoff', name: 'בנק הדגמה – העברה בסיום', url: `${base}/mock-bank/handoff`, sendFields: ['*'] },
    ];
    const saved = [];
    for (const w of want) {
      const c = { ...w, method: 'POST', authHeader: 'Authorization', authSecret: `Bearer ${secret}` };
      const cur = existing.find(e => e.kind === w.kind && e.url === w.url);
      saved.push(cur ? await connections.update(cur.id, c) : await connections.create(c, req.gateActor));
    }
    await log.write({ kind: 'bank_connected', direction: 'admin', status: 'ok', actor: req.gateActor, summary: { connections: saved.map(s => s.name) } });
    res.json({ connections: saved });
  }));

  admin.post('/upload', wrap('upload', async (req, res) => {
    crypto.assertConfigured();
    const started = Date.now();
    try {
      const out = intake.receive(req.body && req.body.records);
      await log.write({
        kind: 'file', direction: 'in', status: 'ok', httpStatus: 202, actor: req.gateActor, durationMs: Date.now() - started,
        summary: { records: out.accepted, fields: out.fields },
      });
      res.status(202).json(out);
    } catch (err) {
      if (err && err.status) await log.write({ kind: 'file', direction: 'in', status: 'rejected', httpStatus: err.status, actor: req.gateActor, durationMs: Date.now() - started, summary: { reason: err.code } });
      throw err;
    }
  }));

  admin.get('/records', wrap('records', async (req, res) => res.json({ records: await history.list({ limit: req.query.limit }) })));
  admin.get('/records/:id', wrap('record', async (req, res) => {
    const r = await history.get(req.params.id);
    if (!r) return res.status(404).json({ error: 'no such record', code: 'no_record' });
    res.json({ record: r });
  }));

  admin.get('/log', wrap('log', async (req, res) => res.json({ log: await log.list({ limit: req.query.limit, kind: req.query.kind || null }) })));

  router.use(admin);
  return router;
}

module.exports = { createGateRouter };
