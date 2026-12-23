/**
 * /api/whatsapp — where Meta's WhatsApp Cloud API delivers (#1037).
 *
 *   GET  /webhook   Meta's verify call: hub.verify_token = WHATSAPP_VERIFY_TOKEN → hub.challenge
 *   POST /webhook   incoming messages + status updates. Locked by Meta's
 *                   X-Hub-Signature-256 (WHATSAPP_APP_SECRET): a wrong or missing
 *                   signature is refused and nothing is stored. Stored, then 200,
 *                   then a new text message is answered (replier.js).
 *   GET  /events    the stored events, newest first (?kind=&from=&limit=&before=) — staff
 *
 * Mounted in server.js BEFORE the JSON body parser: the signature is over the
 * raw bytes, so this router reads the POST body itself.
 * Doors: access/manifest.js (webhook public, events staff).
 */
const express = require('express');
const { verifyChallenge, checkSignature } = require('./signature');
const events = require('./events');
const replier = require('./replier');
const errorCenter = require('../builder/services/errorCenter');

const router = express.Router();

router.get('/webhook', (req, res) => {
  const v = verifyChallenge(req.query || {});
  if (!v.ok) {
    console.warn(`[whatsapp] webhook verify refused: ${v.why}`);
    return res.sendStatus(403);
  }
  console.log('[whatsapp] webhook verified by Meta');
  res.type('text/plain').status(200).send(v.challenge);
});

router.post('/webhook', express.raw({ type: '*/*', limit: '3mb' }), async (req, res) => {
  const sig = checkSignature(req.body, req.get('x-hub-signature-256'));
  if (!sig.ok) {
    console.warn(`[whatsapp] webhook refused (${sig.status}): ${sig.why}`);
    return res.sendStatus(sig.status);
  }
  let body;
  try {
    body = JSON.parse(req.body.toString('utf8'));
  } catch (err) {
    console.warn('[whatsapp] signed webhook body is not JSON');
    return res.sendStatus(400);
  }
  const rows = events.eventsOf(body);
  try {
    const added = await events.store(rows);
    if (rows.length) {
      const kinds = rows.map(r => r.kind).join(', ');
      console.log(`[whatsapp] webhook: ${rows.length} event(s) (${kinds}), ${added.length} new`);
    }
    res.sendStatus(200);
    // Answer after Meta has its 200 (Cloud Run keeps CPU after the response).
    if (added.length) setImmediate(() => { replier.handleNew(added).catch(() => {}); });
  } catch (err) {
    // Not 200: Meta re-sends it later, and the unique index keeps that once.
    console.error('[whatsapp] could not store webhook events:', err.message);
    errorCenter.record(err, { area: 'whatsapp', code: 'whatsapp_webhook_failed', detail: { events: rows.length } });
    res.sendStatus(500);
  }
});

router.get('/events', async (req, res) => {
  try {
    const { kind, from, limit, before } = req.query || {};
    if (kind && !events.KINDS.includes(kind)) {
      return res.status(400).json({ error: `kind is one of ${events.KINDS.join(', ')}` });
    }
    res.json({ events: await events.list({ kind, from, limit, before }) });
  } catch (err) {
    const missing = err && err.code === '42P01';
    res.status(missing ? 503 : 500).json({
      error: missing ? 'WhatsApp events are not set up here yet (run migration 082).' : err.message,
    });
  }
});

module.exports = router;
