/**
 * Aspect: sign-in is the platform's own (project `aspect`, login + password or Google — the
 * client's SignInMethods). Once signed in there, the client calls POST /auth/platform with the
 * session's email and gets this tool's session token for the matching user row.
 *
 * The email must have a live sign-in grant on `aspect`, and an active user row with that email
 * gets in. Nobody is added automatically — not even an Aspect admin: the people in this tool are
 * exactly the ones Itzik added in its admin screen (he was created by hand, as the first user).
 * Anyone else is "not on the list": the try is recorded as an access request (am2.access_requests),
 * which the admin links to an employee or dismisses ("בקשות גישה").
 */
const { Router } = require('express');
const { z } = require('zod');
const { eq } = require('drizzle-orm');
const signin = require('../../services/google-auth.service');
const { db } = require('../db/client');
const { users, accessRequests } = require('../db/schema');
const { loadUser, signSession, requireAuth } = require('../auth/session');
const { permissionsOf } = require('../auth/rbac');
const { h, HttpError } = require('../http');
const { audit, newId } = require('../audit');

const TENANT = 'aspect';
const auth = Router();
/* The two "no entry" answers; the client (auth.tsx) shows its own screen for each, by these words. */
const NOT_LINKED = 'החשבון שלך עדיין לא מקושר — ביקשנו גישה, המנהל יאשר';
const DISABLED = 'הגישה שלך הושבתה. פנה למנהל המערכת כדי להפעיל אותה מחדש.';
/** One row per email: the first try is audited, later tries only bump the time and the count. */
async function recordRequest(email, name) {
    // Recording is a courtesy for the admin; it must never turn a clear "no entry" answer into an error.
    try { await saveRequest(email, name); } catch (e) { console.warn('[am2] access request not recorded:', e.message); }
}
async function saveRequest(email, name) {
    const [r] = await db.select().from(accessRequests).where(eq(accessRequests.email, email));
    if (r) {
        await db.update(accessRequests).set({ lastAt: new Date(), attempts: r.attempts + 1, ...(name && !r.name ? { name } : {}) }).where(eq(accessRequests.id, r.id));
        return;
    }
    const id = newId('ar');
    await db.insert(accessRequests).values({ id, email, name: name || null });
    await audit(null, 'access_request', 'user', id, `${email}${name ? ` · ${name}` : ''}`);
}

auth.post('/auth/platform', async (req, res, next) => {
    try {
        const { email: raw, name } = z.object({ email: z.string().min(3), name: z.string().optional() }).parse(req.body);
        const email = raw.trim().toLowerCase();
        const grant = await signin.grantFor(email, TENANT);
        if (!grant)
            throw new HttpError(403, 'לחשבון הזה אין גישה לפרויקט Aspect');
        const [row] = await db.select().from(users).where(eq(users.email, email));
        const userId = row?.id ?? null;
        const u = userId ? await loadUser(userId) : null;
        // A user row that is switched off (or its employee is) → "disabled". No row at all → the try is
        // recorded as an access request, which the admin links or dismisses ("בקשות גישה").
        if (!u && row)
            throw new HttpError(403, DISABLED);
        if (!u) {
            await recordRequest(email, name);
            throw new HttpError(403, NOT_LINKED);
        }
        await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, u.userId));
        await audit(u, 'login', 'user', u.userId, 'platform');
        res.json({ token: signSession(u.userId), user: { ...u, permissions: permissionsOf(u) } });
    }
    catch (e) {
        next(e);
    }
});

auth.get('/me', requireAuth, h(async (req) => ({ ...req.user, permissions: permissionsOf(req.user) })));

module.exports = { auth };
