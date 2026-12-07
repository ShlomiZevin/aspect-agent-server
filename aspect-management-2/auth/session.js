/**
 * Sessions.
 *
 * Aspect: the person signs in with the platform's own sign-in (project `aspect`, see
 * routes/auth.js). This tool then issues its own session token (no expiry, see signSession) for its user row, and
 * every request carries it as `Authorization: Bearer`. The original's dev / Google / Microsoft
 * modes are gone. The token is an HS256 JWT made with node:crypto (the platform has no jsonwebtoken).
 */
const crypto = require('node:crypto');
const { eq } = require('drizzle-orm');
const { config } = require('../config');
const { db } = require('../db/client');
const { users, employees, rolePermissions } = require('../db/schema');
const { resolvePermissions } = require('./rbac');

/**
 * The live role matrix (admin screen). The original cached it per process; the platform runs
 * several instances, so it is read per call — one small table.
 */
const invalidatePermissions = () => { };
async function roleMatrix() {
    const rows = await db.select().from(rolePermissions);
    const m = new Map();
    rows.forEach(r => m.set(r.role, [...(m.get(r.role) ?? []), r.permission]));
    return m;
}

async function loadUser(userId) {
    const [row] = await db.select({ u: users, e: employees }).from(users).innerJoin(employees, eq(users.employeeId, employees.id)).where(eq(users.id, userId));
    if (!row || !row.e.active || !row.u.active)
        return null;
    const permissions = resolvePermissions(row.u.systemRole, await roleMatrix(), row.u.extraPermissions, row.u.deniedPermissions);
    return { userId: row.u.id, employeeId: row.e.id, role: row.u.systemRole, name: row.e.name, email: row.u.email, permissions };
}

/* ---------- token (HS256 JWT) ---------- */
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', config.jwtSecret).update(data).digest('base64url');
const HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

/* No expiry (Aspect): like the platform's own sign-in, a person stays signed in until "יציאה".
 * It guards nothing to expire it — every request re-checks the user and the employee are still
 * active (loadUser), so switching someone off cuts them off on their next click. */
function signSession(userId, use) {
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url(JSON.stringify({ sub: userId, iat: now, ...(use ? { use } : {}) }));
    return `${HEADER}.${payload}.${sign(`${HEADER}.${payload}`)}`;
}

/* The personal AI link (mcp.js) carries a key of its own (`use: 'mcp'`): it opens only the MCP door,
 * and a browser session token never opens the door, nor the key the browser API. */
const signMcpKey = (userId) => signSession(userId, 'mcp');
const verifyMcpKey = (key) => verifySession(key, 'mcp');

/** @returns {string|null} the user id, or null when the token is malformed, forged or made for another use. */
function verifySession(token, use) {
    const [h, p, s] = String(token).split('.');
    if (!h || !p || !s)
        return null;
    const expected = Buffer.from(sign(`${h}.${p}`));
    const given = Buffer.from(s);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given))
        return null;
    try {
        const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
        if (!payload.sub || (payload.use ?? null) !== (use ?? null))
            return null;
        return String(payload.sub);
    }
    catch {
        return null;
    }
}

async function requireAuth(req, res, next) {
    try {
        const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!token)
            return res.status(401).json({ error: 'נדרשת התחברות' });
        const userId = verifySession(token);
        const user = userId ? await loadUser(userId) : null;
        if (!user)
            return res.status(401).json({ error: 'משתמש לא מורשה' });
        req.user = user;
        next();
    }
    catch (e) {
        next(e);
    }
}

module.exports = { invalidatePermissions, roleMatrix, loadUser, signSession, verifySession, signMcpKey, verifyMcpKey, requireAuth };
