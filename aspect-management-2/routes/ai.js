const { Router } = require('express');
const { z } = require('zod');
const { and, eq } = require('drizzle-orm');
const { db } = require('../db/client');
const { aiPendingActions } = require('../db/schema');
const { h, body, notFound, HttpError } = require('../http');
const { chat } = require('../ai/agent');
const { executePending } = require('../ai/tools');
const { audit } = require('../audit');
const { assert, can } = require('../auth/rbac');
const ai = Router();
const Chat = z.object({ messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(8000) })).min(1).max(40) });
ai.post('/ai/chat', h(async (req) => { assert(can(req.user, 'ai'), 'שימוש בעוזר AI'); return chat(req.user, body(Chat, req).messages); }));
/**
 * The same chat, streamed as Server-Sent Events: `data: {json}` lines of type text {delta} · clear · tool {name} ·
 * pending {action} · done {reply, toolsUsed, pendingActions, usage} · error {error}. Closing the connection stops the
 * run (the next model call is aborted), so a cancelled answer never completes in the background.
 */
ai.post('/ai/chat/stream', async (req, res, next) => {
    let messages;
    try {
        assert(can(req.user, 'ai'), 'שימוש בעוזר AI');
        messages = body(Chat, req).messages;
    }
    catch (e) {
        return next(e);
    }
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableEnded)
        ctrl.abort(); });
    res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'Content-Encoding': 'identity' });
    res.flushHeaders();
    const send = (ev) => { if (!res.writableEnded && !ctrl.signal.aborted)
        res.write(`data: ${JSON.stringify(ev)}\n\n`); };
    res.write(':ok\n\n');
    try {
        const r = await chat(req.user, messages, { onEvent: send, signal: ctrl.signal });
        send({ type: 'done', ...r });
    }
    catch (e) {
        if (!ctrl.signal.aborted) {
            if (!e.status || e.status >= 500)
                console.error(e);
            send({ type: 'error', error: e.status && (e.status < 500 || e.status === 503) ? e.message : 'שגיאת שרת' });
        }
    }
    res.end();
});
ai.post('/ai/actions/:id/:decision', h(async (req) => {
    const decision = String(req.params.decision);
    if (!['confirm', 'cancel'].includes(decision))
        throw notFound('פעולה');
    const [row] = await db.select().from(aiPendingActions).where(and(eq(aiPendingActions.id, String(req.params.id)), eq(aiPendingActions.actorId, req.user.employeeId)));
    if (!row)
        throw notFound('פעולה ממתינה');
    if (row.status !== 'pending')
        throw new HttpError(409, 'הפעולה כבר טופלה');
    if (Date.now() - row.createdAt.getTime() > 30 * 60_000)
        throw new HttpError(410, 'תוקף הפעולה פג – בקש שוב מהעוזר');
    if (decision === 'cancel') {
        await db.update(aiPendingActions).set({ status: 'cancelled', decidedAt: new Date() }).where(eq(aiPendingActions.id, row.id));
        await audit(req.user, 'ai_action_cancelled', 'ai', row.id, row.tool, { viaAi: true });
        return { status: 'cancelled' };
    }
    try {
        const result = await executePending(req.user, row);
        await db.update(aiPendingActions).set({ status: 'confirmed', decidedAt: new Date(), result: result }).where(eq(aiPendingActions.id, row.id));
        return { status: 'confirmed', result };
    }
    catch (e) {
        await db.update(aiPendingActions).set({ status: 'failed', decidedAt: new Date(), result: { error: e.message } }).where(eq(aiPendingActions.id, row.id));
        throw e;
    }
}));

module.exports = { ai };
