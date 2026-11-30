/**
 * Who did what.
 *
 *   builder_write_log   one row per write by a signed-in person, a personal
 *                       MCP link or a service key — the SHAPE of the address
 *                       (redact.shape: no conversation, user or file id, so
 *                       the row holds nothing about a customer), the agent
 *                       and the outcome, never the body.
 *   `[mcp]` log lines   every call through a personal link, reads too, by key
 *                       id. Cloud Run's own request log of /builder/mcp/k/
 *                       is excluded (it would hold the key in the address —
 *                       docs/guides/BUILDER_ACCESS.md), so this is the
 *                       record that shows a leaked link being used.
 *
 * Never waited for, and a failure never reaches the caller.
 */

const db = require('../services/db.pg');
const { safeError } = require('../services/safeError');
const redact = require('./redact');

const READS = ['GET', 'HEAD', 'OPTIONS'];

function agentSlugOf(path) {
  const m = /^\/(?:api|builder\/mcp(?:\/k\/[^/]+)?)\/agents\/([^/]+)/i.exec(path);
  if (!m) return null;
  try { return decodeURIComponent(m[1]).slice(0, 100); } catch { return m[1].slice(0, 100); }
}

const pathOf = req => String(req.originalUrl || req.url || '').split('?')[0];

function mcpRead(req, principal) {
  console.log('[mcp]', JSON.stringify({
    key: principal.keyId, who: principal.email, method: req.method, path: redact.shape(pathOf(req)).slice(0, 200),
  }));
}

/** Write the row when the answer is out (its status is part of the record). */
function onFinish(req, res, rule, principal) {
  if (READS.includes(req.method)) return;
  if (!['builder', 'mcp', 'service'].includes(principal.kind)) return; // our own calls are recorded at their start
  if (['public', 'open', 'own'].includes(rule.access)) return;
  // A person's test conversation in the Builder is not a change to an agent.
  if (rule.access === 'customer' && req.method === 'POST') return;
  const path = pathOf(req);
  res.on('finish', () => {
    db.query(
      `INSERT INTO builder_write_log (who, via, key_id, method, path, agent_slug, status) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        (principal.email || `service: ${principal.label}`).slice(0, 255),
        principal.kind === 'builder' ? 'session' : principal.kind,
        principal.keyId || null, req.method, redact.shape(path).slice(0, 500), agentSlugOf(path), res.statusCode,
      ],
    ).catch(err => console.warn('[access] write log:', safeError(err)));
  });
}

/** An agent's latest writes, newest first — the MCP's /agents/<slug>/log. */
async function forAgent(slug, limit = 20) {
  const { rows } = await db.query(
    `SELECT at, who, via, method, path, status FROM builder_write_log
      WHERE agent_slug = $1 ORDER BY id DESC LIMIT $2`,
    [String(slug), Math.min(Math.max(Number(limit) || 20, 1), 200)],
  );
  return rows;
}

module.exports = { onFinish, mcpRead, forAgent, agentSlugOf };
