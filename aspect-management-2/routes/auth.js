/**
 * Aspect: sign-in is the platform's own (project `aspect`, login + password or Google — the
 * client's SignInMethods). Once signed in there, the client calls POST /auth/platform with the
 * session's email and gets this tool's session token for the matching user row.
 *
 * The email must have a live sign-in grant on `aspect`, and an active user row with that email
 * gets in. Nobody is added automatically — not even an Aspect admin: the people in this tool are
 * exactly the ones Itzik added in its admin screen (he was created by hand, as the first user).
 * Anyone else is "not on the list".
 */
const { Router } = require('express');
const { z } = require('zod');
const { eq } = require('drizzle-orm');
const signin = require('../../services/google-auth.service');
const { db } = require('../db/client');
const { users } = require('../db/schema');
const { loadUser, signSession, requireAuth } = require('../auth/session');
const { permissionsOf } = require('../auth/rbac');
const { h, HttpError } = require('../http');
const { audit } = require('../audit');

const TENANT = 'aspect';
const auth = Router();

auth.post('/auth/platform', async (req, res, next) => {
    try {
        const { email: raw } = z.object({ email: z.string().min(3), name: z.string().optional() }).parse(req.body);
        const email = raw.trim().toLowerCase();
        const grant = await signin.grantFor(email, TENANT);
        if (!grant)
            throw new HttpError(403, 'לחשבון הזה אין גישה לפרויקט Aspect');
        const [row] = await db.select().from(users).where(eq(users.email, email));
        const userId = row?.id ?? null;
        const u = userId ? await loadUser(userId) : null;
        if (!u)
            throw new HttpError(403, `לחשבון ${email} אין עדיין משתמש במערכת. פנה למנהל המערכת.`);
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
