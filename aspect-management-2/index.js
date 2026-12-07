/**
 * Aspect Management 2 — Itzik's own management platform, mounted at /api/management-2
 * (one line in server.js). See README.md.
 */
const express = require('express');
const { requestScope } = require('./services/snapshot');
const { requireAuth } = require('./auth/session');
const { errorHandler } = require('./http');
const { auth } = require('./routes/auth');
const { ops } = require('./routes/ops');
const { work } = require('./routes/work');
const { sales } = require('./routes/sales');
const { ai } = require('./routes/ai');
const { admin } = require('./routes/admin');
const { mcp } = require('./mcp');

const router = express.Router();

// One data snapshot per request (services/snapshot.js).
router.use((_req, _res, next) => requestScope.run({ snapshot: null }, next));
router.get('/health', (_req, res) => res.json({ ok: true }));
// The personal AI link (mcp.js): its own key, so it sits before requireAuth.
router.use(mcp);
router.use(auth);
router.use('/sales', requireAuth, sales);
router.use(requireAuth, ops, work, ai, admin);
router.use((_req, res) => res.status(404).json({ error: 'נתיב לא קיים' }));
router.use(errorHandler);

module.exports = router;
