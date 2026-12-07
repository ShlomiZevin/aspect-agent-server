/** Audit log (spec §16): every user and AI write is recorded with before/after snapshots. */
const { randomUUID } = require('node:crypto');
const { db } = require('./db/client');
const { auditLogs } = require('./db/schema');
const { invalidate } = require('./services/snapshot');
async function audit(u, action, entityType, entityId, summary, opts = {}) {
    await db.insert(auditLogs).values({ id: randomUUID(), actorId: u?.employeeId ?? null, action, entityType, entityId, summary: summary.slice(0, 500), viaAi: !!opts.viaAi, before: opts.before ?? null, after: opts.after ?? null });
    invalidate();
}
const newId = (prefix) => `${prefix}_${randomUUID().slice(0, 12)}`;

module.exports = { audit, newId };
