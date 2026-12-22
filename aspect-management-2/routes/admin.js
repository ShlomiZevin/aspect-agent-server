/** Users & permissions management (admin screen). Every change is audited and takes effect on the next request. */
const { Router } = require('express');
const { z } = require('zod');
const { eq } = require('drizzle-orm');
const { db } = require('../db/client');
const { users, employees, rolePermissions, partners, customers, departments, employeeCosts, SYSTEM_ROLES } = require('../db/schema');
const { h, body, parsePatch, notFound, HttpError } = require('../http');
const { assert, can, PERMISSIONS, ALL_PERMISSIONS, DEFAULT_ROLE_PERMS, resolvePermissions } = require('../auth/rbac');
const { roleMatrix, invalidatePermissions } = require('../auth/session');
const { audit, newId } = require('../audit');
const accounts = require('../../services/signin-accounts.service');
const passwords = require('../../services/password.service');
const admin = Router();

/* ---------- Aspect: platform sign-in logins (project 'aspect') ----------
 * People sign in with the platform's login + password. Creating a user here also creates that
 * login (services/signin-accounts.service.js — the same code as the admin's accounts page), with a
 * password shown once. Itzik's people can't handle complex ones, so a generated password is
 * "aspect" + 4 digits; he may also type his own (min 8, the platform rule).
 * A login that also opens other projects is never changed from here — only from the admin's page. */
const TENANT = 'aspect';
const simplePassword = () => `aspect${String(require('node:crypto').randomInt(0, 10000)).padStart(4, '0')}`;
const PasswordField = z.string().min(passwords.MIN_LENGTH, `סיסמה של ${passwords.MIN_LENGTH} תווים לפחות`).max(128).optional();
const aspectOnly = (acc) => Array.isArray(acc?.tenants) && acc.tenants.length === 1 && acc.tenants[0] === TENANT;
const loginView = (acc) => acc ? { exists: true, active: !acc.revokedAt, hasPassword: Boolean(acc.passwordHash), aspectOnly: aspectOnly(acc) } : { exists: false };
async function nameOf(employeeId) {
    const [e] = await db.select().from(employees).where(eq(employees.id, employeeId));
    return e?.name ?? null;
}
admin.use('/admin', (req, _res, next) => next(req.user && can(req.user, 'admin') ? undefined : new HttpError(403, 'אין הרשאה: ניהול מערכת')));
admin.get('/admin/permissions', h(async () => {
    const m = await roleMatrix();
    return { catalogue: PERMISSIONS.map(([key, label]) => ({ key, label })), roles: Object.fromEntries(SYSTEM_ROLES.map(r => [r, m.get(r) ?? DEFAULT_ROLE_PERMS[r]])), defaults: DEFAULT_ROLE_PERMS };
}));
admin.put('/admin/roles/:role', h(async (req) => {
    const role = z.enum(SYSTEM_ROLES).parse(req.params.role);
    const { permissions } = body(z.object({ permissions: z.array(z.enum(ALL_PERMISSIONS)) }), req);
    if (role === req.user.role && !permissions.includes('admin'))
        throw new HttpError(409, 'לא ניתן להסיר ניהול מערכת מהתפקיד שלך – כך תינעל בחוץ');
    const before = (await roleMatrix()).get(role) ?? DEFAULT_ROLE_PERMS[role];
    await db.delete(rolePermissions).where(eq(rolePermissions.role, role));
    if (permissions.length)
        await db.insert(rolePermissions).values(permissions.map(p => ({ role, permission: p })));
    invalidatePermissions();
    await audit(req.user, 'permissions', 'role', role, permissions.join(', '), { before, after: permissions });
    return { role, permissions };
}));
admin.post('/admin/roles/reset', h(async (req) => {
    await db.delete(rolePermissions);
    invalidatePermissions();
    await audit(req.user, 'permissions_reset', 'role', null, 'ברירת מחדל');
    return DEFAULT_ROLE_PERMS;
}));
/* ---------- partners / sales channels ---------- */
admin.post('/admin/partners', h(async (req) => {
    const { name } = body(z.object({ name: z.string().min(2).max(80) }), req);
    const n = (await db.select().from(partners)).length;
    const id = `pt_${Date.now().toString(36)}`;
    await db.insert(partners).values({ id, name, sortOrder: n, isDirect: n === 0 });
    await audit(req.user, 'create', 'partner', id, name);
    return { id };
}));
admin.patch('/admin/partners/:id', h(async (req) => {
    const id = String(req.params.id);
    const i = body(z.object({ name: z.string().min(2).max(80).optional(), sortOrder: z.number().int().optional(), isDirect: z.boolean().optional() }), req);
    if (i.isDirect)
        await db.update(partners).set({ isDirect: false });
    await db.update(partners).set(i).where(eq(partners.id, id));
    await audit(req.user, 'update', 'partner', id, JSON.stringify(i));
    return { ok: true };
}));
/** Remove a partner; its customers move to the default (direct) channel. */
admin.delete('/admin/partners/:id', h(async (req) => {
    const id = String(req.params.id);
    const [p] = await db.select().from(partners).where(eq(partners.id, id));
    if (!p)
        throw notFound('שותף');
    if (p.isDirect)
        throw new HttpError(409, 'לא ניתן להסיר את ערוץ ברירת המחדל');
    const [def] = await db.select().from(partners).where(eq(partners.isDirect, true));
    await db.update(customers).set({ partnerId: def?.id ?? null }).where(eq(customers.partnerId, id));
    await db.delete(partners).where(eq(partners.id, id));
    await audit(req.user, 'delete', 'partner', id, p.name);
    return { ok: true };
}));
admin.get('/admin/users', h(async () => {
    const m = await roleMatrix();
    const [rows, depts] = await Promise.all([db.select({ u: users, e: employees }).from(employees).leftJoin(users, eq(users.employeeId, employees.id)), db.select().from(departments)]);
    const logins = new Map(await Promise.all(rows.filter(r => r.u).map(async ({ u }) => [u.id, loginView(await accounts.findByEmail(u.email))])));
    return rows.map(({ u, e }) => ({ employeeId: e.id, name: e.name, title: e.title, employeeActive: e.active, employee: { email: e.email, department: depts.find(d => d.id === e.departmentId)?.name ?? null, managerId: e.managerId, startDate: e.startDate, fte: e.fte, hoursPerWeek: e.hoursPerWeek, skills: e.skills }, user: u && { id: u.id, email: u.email, systemRole: u.systemRole, active: u.active, extraPermissions: u.extraPermissions, deniedPermissions: u.deniedPermissions, lastLoginAt: u.lastLoginAt, effective: resolvePermissions(u.systemRole, m, u.extraPermissions, u.deniedPermissions), login: logins.get(u.id) } }));
}));
/** Give an employee a user — and, Aspect, the platform login they sign in with (password shown once). */
admin.post('/admin/users', h(async (req) => {
    const i = body(z.object({ employeeId: z.string(), email: z.string().email(), systemRole: z.enum(SYSTEM_ROLES).default('emp'), password: PasswordField }), req);
    const id = `u_${i.employeeId}`;
    const email = i.email.toLowerCase();
    await db.insert(users).values({ id, employeeId: i.employeeId, email, systemRole: i.systemRole });
    const { password, created } = await accounts.addAccount({ email, tenant: TENANT, note: await nameOf(i.employeeId), invitedBy: req.user.email, password: i.password || simplePassword() });
    await audit(req.user, 'create', 'user', id, `${email} · ${i.systemRole}`);
    // created=false: the login already existed (it now opens Aspect too) and keeps its own password.
    return { id, login: { email, created, password } };
}));

/* ---------- the employee card (Itzik 22.12): department, manager, hours, skills, cost ---------- */
const CardFields = {
    department: z.string().trim().nullish(), managerId: z.string().nullish(), startDate: z.string().nullish(),
    fte: z.number().int().min(1).max(100), hoursPerWeek: z.number().min(1).max(60), skills: z.array(z.string()),
    costPerHour: z.number().min(0).nullish(), billRate: z.number().min(0).nullish(),
};
async function deptId(name) {
    if (!name) return null;
    const [d] = await db.select().from(departments).where(eq(departments.name, name));
    if (d) return d.id;
    const id = newId('d');
    await db.insert(departments).values({ id, name });
    return id;
}
/** Cost and billing rate are finance data: only a user who may see finance may set them. A new cost row
 *  applies from today on, so profitability of earlier months keeps the old cost. */
async function saveCost(u, employeeId, i, validFrom) {
    if (i.costPerHour == null) return;
    assert(can(u, 'finance.read'), 'עלות ותעריף עובד');
    await db.insert(employeeCosts).values({ id: newId('ec'), employeeId, validFrom: validFrom || new Date().toISOString().slice(0, 10), costPerHour: i.costPerHour, billRate: i.billRate ?? null });
}

/** Aspect: a new employee in one step — the person, their user and their login (password shown once).
 *  His code only gave users to employees that came from an import, so an empty tool had no way to add anyone. */
admin.post('/admin/people', h(async (req) => {
    const i = body(z.object({ name: z.string().trim().min(2, 'שם של 2 תווים לפחות'), title: z.string().trim().nullish(), email: z.string().trim().email('כתובת מייל לא תקינה'), systemRole: z.enum(SYSTEM_ROLES).default('emp'), password: PasswordField,
        ...CardFields, fte: CardFields.fte.default(100), hoursPerWeek: CardFields.hoursPerWeek.default(43), skills: CardFields.skills.default([]) }), req);
    if (i.costPerHour != null) assert(can(req.user, 'finance.read'), 'עלות ותעריף עובד');
    const email = i.email.toLowerCase();
    const [taken] = await db.select({ id: employees.id }).from(employees).where(eq(employees.email, email));
    const [takenUser] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (taken || takenUser)
        throw new HttpError(409, `כבר יש במערכת עובד עם המייל ${email}`);
    const employeeId = newId('e');
    const id = `u_${employeeId}`;
    await db.insert(employees).values({ id: employeeId, name: i.name, title: i.title || null, email, departmentId: await deptId(i.department), managerId: i.managerId || null, startDate: i.startDate || null, fte: i.fte, hoursPerWeek: i.hoursPerWeek, skills: i.skills });
    await db.insert(users).values({ id, employeeId, email, systemRole: i.systemRole });
    await saveCost(req.user, employeeId, i, i.startDate);
    const { password, created } = await accounts.addAccount({ email, tenant: TENANT, note: i.name, invitedBy: req.user.email, password: i.password || simplePassword() });
    await audit(req.user, 'create', 'employee', employeeId, `${i.name} · ${email} · ${i.systemRole}`);
    // created=false: the login already existed (it now opens Aspect too) and keeps its own password.
    return { employeeId, id, login: { email, created, password } };
}));

/** Edit an employee's card. Only the fields sent change. The email stays: it is the person's sign-in. */
admin.patch('/admin/employees/:id', h(async (req) => {
    const id = String(req.params.id);
    const i = parsePatch(z.object({ name: z.string().trim().min(2, 'שם של 2 תווים לפחות'), title: z.string().trim().nullish(), systemRole: z.enum(SYSTEM_ROLES), ...CardFields }).partial(), req.body);
    const [e] = await db.select().from(employees).where(eq(employees.id, id));
    if (!e)
        throw notFound('עובד');
    if (i.managerId === id)
        throw new HttpError(400, 'עובד לא יכול להיות המנהל של עצמו');
    const { department, systemRole, costPerHour, billRate, ...rest } = i;
    if (systemRole && e.id === req.user.employeeId) {
        const [u] = await db.select().from(users).where(eq(users.employeeId, id));
        if (u && !resolvePermissions(systemRole, await roleMatrix(), u.extraPermissions, u.deniedPermissions).includes('admin'))
            throw new HttpError(409, 'לא ניתן להסיר מעצמך את ניהול המערכת');
    }
    await db.update(employees).set({ ...rest, ...(department !== undefined ? { departmentId: await deptId(department) } : {}), updatedAt: new Date() }).where(eq(employees.id, id));
    if (systemRole)
        await db.update(users).set({ systemRole, updatedAt: new Date() }).where(eq(users.employeeId, id));
    await saveCost(req.user, id, { costPerHour, billRate });
    await audit(req.user, 'update', 'employee', id, Object.keys(i).join(', '), { before: e, after: i });
    return { ok: true };
}));

/** A new password for a user's login (generated, or typed by the admin) — shown once. Creates the login if it is missing. */
admin.post('/admin/users/:id/password', h(async (req) => {
    const i = body(z.object({ password: PasswordField }), req);
    const [u] = await db.select().from(users).where(eq(users.id, String(req.params.id)));
    if (!u)
        throw notFound('משתמש');
    const plaintext = i.password || simplePassword();
    const acc = await accounts.findByEmail(u.email);
    if (acc && !aspectOnly(acc))
        throw new HttpError(409, 'החשבון הזה פותח גם פרויקטים אחרים, ולכן את הסיסמה שלו מחליפים רק במסך החשבונות של המערכת');
    if (acc)
        await accounts.setAccountPassword(acc.id, { password: plaintext });
    else
        await accounts.addAccount({ email: u.email, tenant: TENANT, note: await nameOf(u.employeeId), invitedBy: req.user.email, password: plaintext });
    await audit(req.user, 'password', 'user', u.id, u.email);
    return { email: u.email, password: plaintext };
}));
admin.patch('/admin/users/:id', h(async (req) => {
    const id = String(req.params.id);
    const perm = z.enum(ALL_PERMISSIONS);
    const i = body(z.object({ systemRole: z.enum(SYSTEM_ROLES).optional(), active: z.boolean().optional(), extraPermissions: z.array(perm).optional(), deniedPermissions: z.array(perm).optional(), email: z.string().email().optional() }), req);
    const [u] = await db.select().from(users).where(eq(users.id, id));
    if (!u)
        throw notFound('משתמש');
    if (id === req.user.userId) {
        assert(i.active !== false, 'השבתת המשתמש של עצמך');
        const after = resolvePermissions(i.systemRole ?? u.systemRole, await roleMatrix(), i.extraPermissions ?? u.extraPermissions, i.deniedPermissions ?? u.deniedPermissions);
        if (!after.includes('admin'))
            throw new HttpError(409, 'לא ניתן להסיר מעצמך את ניהול המערכת');
    }
    await db.update(users).set({ ...i, ...(i.email ? { email: i.email.toLowerCase() } : {}), updatedAt: new Date() }).where(eq(users.id, id));
    // Aspect: switching a user off also takes the employee off the lists and closes their login (if it
    // opens Aspect only); switching back on brings both back. Their history (hours, tasks) stays.
    if (i.active !== undefined && i.active !== u.active) {
        await db.update(employees).set({ active: i.active, updatedAt: new Date() }).where(eq(employees.id, u.employeeId));
        const acc = await accounts.findByEmail(u.email);
        if (aspectOnly(acc) && i.active === false && !acc.revokedAt)
            await accounts.revokeAccount(acc.id);
        if (aspectOnly(acc) && i.active === true && acc.revokedAt)
            await accounts.addAccount({ email: u.email, tenant: TENANT });
    }
    await audit(req.user, 'permissions', 'user', id, Object.keys(i).join(', '), { before: u, after: i });
    return { ok: true };
}));

module.exports = { admin };
