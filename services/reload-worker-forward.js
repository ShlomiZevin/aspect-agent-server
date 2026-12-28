/**
 * Send "start a data load" requests to the reload worker.
 *
 * Since 2026-12-28 Aspect's data loads run on their own Cloud Run service,
 * aspect-reload-worker: one instance that autoscaling never removes. A load
 * started on aspect-server runs in the background of whichever of its 1-3
 * instances took the request, and Cloud Run shuts the extra ones down mid-run
 * (53 failed runs in 30 days). The nightly tick already goes to the worker;
 * this middleware sends the admin screen's manual starts there too.
 *
 * Active only when RELOAD_WORKER_URL is set and this process is not the worker
 * itself (both run the same image and env). Status, logs and cancel need no
 * forwarding: they go through data_reload_runs, which every instance reads.
 *
 * The worker is private: the call carries an ID token of this service's own
 * account (it holds run.invoker on the worker), fetched from the metadata server.
 */

const WORKER_SERVICE = 'aspect-reload-worker';
const FORWARDED_HEADER = 'x-reload-forwarded';

let authClient = null;

function workerUrl() {
  const url = process.env.RELOAD_WORKER_URL;
  if (!url || process.env.K_SERVICE === WORKER_SERVICE) return null;
  return url.replace(/\/+$/, '');
}

async function forwardToReloadWorker(req, res, next) {
  const base = workerUrl();
  if (!base || req.get(FORWARDED_HEADER)) return next();
  try {
    if (!authClient) {
      const { GoogleAuth } = require('google-auth-library');
      authClient = await new GoogleAuth().getIdTokenClient(base);
    }
    const auth = await authClient.getRequestHeaders();
    const r = await fetch(base + req.originalUrl, {
      method: req.method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: auth.Authorization || auth.get?.('Authorization'),
        [FORWARDED_HEADER]: '1',
      },
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body || {}),
    });
    const text = await r.text();
    res.status(r.status).type(r.headers.get('content-type') || 'application/json').send(text);
  } catch (err) {
    console.error(`[reload-worker] forward ${req.originalUrl} failed:`, err.message);
    res.status(502).json({ error: `The data loader service did not answer: ${err.message}` });
  }
}

module.exports = { forwardToReloadWorker };
