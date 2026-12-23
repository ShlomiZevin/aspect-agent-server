/** Users & permissions management (admin screen) and the settings screen (customers, employees, partners, Excel import). Every change is audited and takes effect on the next request. */
const { Router } = require('express');
const { z } = require('zod');
const { eq, and, ne, desc, isNull } = require('drizzle-orm');
const { db } = require('../db/client');
const s = require('../db/schema');
const { users, employees, rolePermissions, partners, customers, departments, employeeCosts, accessRequests, SYSTEM_ROLES } = s;
const { h, body, parsePatch, notFound, HttpError } = require('../http');
const { assert, can, PERMISSIONS, ALL_PERMISSIONS, DEFAULT_ROLE_PERMS, resolvePermissions } = require('../auth/rbac');
const { roleMatrix, invalidatePermissions } = require('../auth/session');
const { snapshot } = require('../services/snapshot');
const metrics = require('../services/metrics');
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
const EmailField = z.string().trim().email('כתובת מייל לא תקינה');
const aspectOnly = (acc) => Array.isArray(acc?.tenants) && acc.tenants.length === 1 && acc.tenants[0] === TENANT;
const loginView = (acc) => acc ? { exists: true, active: !acc.revokedAt, hasPassword: Boolean(acc.passwordHash), aspectOnly: aspectOnly(acc) } : { exists: false };
const DONE = 'הושלמה';
/** "3 דיווחי שעות, 2 פרויקטים ו-1 לקוחות" — the words of a 409 that blocks a delete. */
const heCount = (parts) => { const p = parts.filter(([n]) => n).map(([n, w]) => `${n} ${w}`); return p.length > 1 ? `${p.slice(0, -1).join(', ')} ו-${p[p.length - 1]}` : (p[0] ?? ''); };
async function nameOf(employeeId) {
    const [e] = await db.select().from(employees).where(eq(employees.id, employeeId));
    return e?.name ?? null;
}
/** Is this email someone else's (another employee's card or another employee's user)? */
async function emailTakenBy(email, employeeId) {
    const [e] = await db.select({ id: employees.id }).from(employees).where(eq(employees.email, email));
    const [u] = await db.select({ employeeId: users.employeeId }).from(users).where(eq(users.email, email));
    return (e && e.id !== employeeId) || (u && u.employeeId !== employeeId);
}
/** Switch a person on or off: the employee, their user and their login (if it opens Aspect only). Their hours and tasks stay. */
async function switchActive(employeeId, active) {
    await db.update(employees).set({ active, updatedAt: new Date() }).where(eq(employees.id, employeeId));
    const [u] = await db.select().from(users).where(eq(users.employeeId, employeeId));
    if (!u)
        return;
    if (u.active !== active)
        await db.update(users).set({ active, updatedAt: new Date() }).where(eq(users.id, u.id));
    const acc = await accounts.findByEmail(u.email);
    if (aspectOnly(acc) && active === false && !acc.revokedAt)
        await accounts.revokeAccount(acc.id);
    if (aspectOnly(acc) && active === true && acc.revokedAt)
        await accounts.addAccount({ email: u.email, tenant: TENANT });
}
/** A new sign-in email for a person: their card and their user change, the new email gets an Aspect login
 *  (password shown once) and the old login is closed if it opens Aspect only. */
async function changeEmail(actor, employeeId, raw) {
    const email = raw.trim().toLowerCase();
    const [e] = await db.select().from(employees).where(eq(employees.id, employeeId));
    if (!e)
        throw notFound('עובד');
    const [u] = await db.select().from(users).where(eq(users.employeeId, employeeId));
    if (email === e.email && (!u || u.email === email))
        return { email, login: null };
    if (await emailTakenBy(email, employeeId))
        throw new HttpError(409, `כבר יש במערכת עובד עם המייל ${email}`);
    await db.update(employees).set({ email, updatedAt: new Date() }).where(eq(employees.id, employeeId));
    let login = null;
    if (u && u.email !== email) {
        await db.update(users).set({ email, updatedAt: new Date() }).where(eq(users.id, u.id));
        const old = await accounts.findByEmail(u.email);
        if (aspectOnly(old) && !old.revokedAt)
            await accounts.revokeAccount(old.id);
        if (u.active) {
            const r = await accounts.addAccount({ email, tenant: TENANT, note: e.name, invitedBy: actor.email, password: simplePassword() });
            login = { email, created: r.created, password: r.password };
        }
    }
    await audit(actor, 'email', 'employee', employeeId, `${e.email} → ${email}`, { before: { email: e.email, userEmail: u?.email ?? null }, after: { email } });
    return { email, login };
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
/* ---------- partners / sales channels ----------
 * The list order is the default first, then sortOrder. The first one is the default for a new customer:
 * moving a partner to the top ("↑") makes it the default, and "קבע כברירת מחדל" moves it to the top. */
const partnerList = async (t = db) => (await t.select().from(partners).orderBy(partners.sortOrder, partners.name)).sort((a, b) => +b.isDirect - +a.isDirect);
async function orderPartners(list) {
    for (const [i, p] of list.entries())
        await db.update(partners).set({ sortOrder: i, isDirect: i === 0 }).where(eq(partners.id, p.id));
}
const partnerTaken = async (name, id) => (await db.select({ id: partners.id }).from(partners).where(eq(partners.name, name))).some(p => p.id !== id);
admin.post('/admin/partners', h(async (req) => {
    const { name } = body(z.object({ name: z.string().trim().min(2).max(80) }), req);
    if (await partnerTaken(name))
        throw new HttpError(409, `כבר יש שותף בשם "${name}"`);
    const n = (await db.select().from(partners)).length;
    const id = `pt_${Date.now().toString(36)}`;
    await db.insert(partners).values({ id, name, sortOrder: n, isDirect: n === 0 });
    await audit(req.user, 'create', 'partner', id, name);
    return { id };
}));
admin.patch('/admin/partners/:id', h(async (req) => {
    const id = String(req.params.id);
    const i = body(z.object({ name: z.string().trim().min(2).max(80).optional(), sortOrder: z.number().int().optional(), isDirect: z.boolean().optional() }), req);
    if (i.name && await partnerTaken(i.name, id))
        throw new HttpError(409, `כבר יש שותף בשם "${i.name}"`);
    if (i.isDirect)
        await db.update(partners).set({ isDirect: false });
    await db.update(partners).set(i).where(eq(partners.id, id));
    if (i.isDirect)
        await orderPartners(await partnerList());
    await audit(req.user, 'update', 'partner', id, JSON.stringify(i));
    return { ok: true };
}));
/** One place up; the one that reaches the top becomes the default. */
admin.post('/admin/partners/:id/up', h(async (req) => {
    const id = String(req.params.id);
    const list = await partnerList();
    const i = list.findIndex(p => p.id === id);
    if (i < 0)
        throw notFound('שותף');
    if (i > 0) {
        [list[i - 1], list[i]] = [list[i], list[i - 1]];
        await orderPartners(list);
        await audit(req.user, 'update', 'partner', id, i === 1 ? `${list[0].name}: ראשון ברשימה – ברירת המחדל` : `${list[i - 1].name}: מקום ${i}`);
    }
    return { ok: true, order: list.map(p => p.id) };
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

/* ---------- what points at an employee (a delete is allowed only when nothing does) ---------- */
async function employeeRefs() {
    const snap = await snapshot();
    const col = (t, c) => db.select({ x: t[c] }).from(t);
    const [ls, os, qs, acts, cms, aps, lks] = await Promise.all([col(s.leads, 'ownerId'), col(s.opportunities, 'ownerId'), col(s.quotations, 'approvedBy'), col(s.salesActivities, 'byId'), col(s.taskComments, 'authorId'), col(s.timesheetApprovals, 'approverId'), col(s.periodLocks, 'lockedBy')]);
    const n = (rows, id) => rows.filter(r => r.x === id).length;
    return (id) => ({
        time: snap.time.filter(e => e.employeeId === id).length,
        projects: snap.projects.filter(p => p.pmId === id).length,
        customers: snap.customers.filter(c => c.accountManagerId === id).length,
        doneTasks: snap.tasks.filter(t => t.ownerId === id && !metrics.isOpen(t)).length,
        sales: n(ls, id) + n(os, id) + n(qs, id) + n(acts, id),
        other: n(cms, id) + n(aps, id) + n(lks, id),
        openTasks: snap.tasks.filter(t => t.ownerId === id && metrics.isOpen(t)).length, // not blocking: they move to "ללא אחראי"
    });
}
const EMP_BLOCKING = ['time', 'projects', 'customers', 'doneTasks', 'sales', 'other'];
const empRefsText = (r) => heCount([[r.time, 'דיווחי שעות'], [r.projects, 'פרויקטים בניהולו'], [r.customers, 'לקוחות שהוא מנהל הלקוח שלהם'], [r.doneTasks, 'משימות שהושלמו'], [r.sales, 'רישומי מכירות'], [r.other, 'תגובות ואישורים']]);

admin.get('/admin/users', h(async () => {
    const m = await roleMatrix();
    const [rows, depts, refs] = await Promise.all([db.select({ u: users, e: employees }).from(employees).leftJoin(users, eq(users.employeeId, employees.id)), db.select().from(departments), employeeRefs()]);
    const logins = new Map(await Promise.all(rows.filter(r => r.u).map(async ({ u }) => [u.id, loginView(await accounts.findByEmail(u.email))])));
    return rows.map(({ u, e }) => ({ employeeId: e.id, name: e.name, title: e.title, employeeActive: e.active, refs: refs(e.id), employee: { email: e.email, department: depts.find(d => d.id === e.departmentId)?.name ?? null, managerId: e.managerId, startDate: e.startDate, fte: e.fte, hoursPerWeek: e.hoursPerWeek, skills: e.skills }, user: u && { id: u.id, email: u.email, systemRole: u.systemRole, active: u.active, extraPermissions: u.extraPermissions, deniedPermissions: u.deniedPermissions, lastLoginAt: u.lastLoginAt, effective: resolvePermissions(u.systemRole, m, u.extraPermissions, u.deniedPermissions), login: logins.get(u.id) } }));
}));
/** Give an employee a user — and, Aspect, the platform login they sign in with (password shown once). Their card takes the same email. */
admin.post('/admin/users', h(async (req) => {
    const i = body(z.object({ employeeId: z.string(), email: z.string().email(), systemRole: z.enum(SYSTEM_ROLES).default('emp'), password: PasswordField }), req);
    const id = `u_${i.employeeId}`;
    const email = i.email.toLowerCase();
    const [e] = await db.select().from(employees).where(eq(employees.id, i.employeeId));
    if (!e)
        throw notFound('עובד');
    if ((await db.select({ id: users.id }).from(users).where(eq(users.employeeId, e.id))).length)
        throw new HttpError(409, `ל${e.name} כבר יש משתמש`);
    if (await emailTakenBy(email, e.id))
        throw new HttpError(409, `כבר יש במערכת עובד עם המייל ${email}`);
    await db.insert(users).values({ id, employeeId: i.employeeId, email, systemRole: i.systemRole });
    if (e.email !== email)
        await db.update(employees).set({ email, updatedAt: new Date() }).where(eq(employees.id, e.id));
    const { password, created } = await accounts.addAccount({ email, tenant: TENANT, note: e.name, invitedBy: req.user.email, password: i.password || simplePassword() });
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
async function deptId(name, t = db) {
    if (!name) return null;
    const [d] = await t.select().from(departments).where(eq(departments.name, name));
    if (d) return d.id;
    const id = newId('d');
    await t.insert(departments).values({ id, name });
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

/** Edit an employee's card. Only the fields sent change. The email changes only through PUT …/email (it is the sign-in).
 *  `active` switches the person off / on — also one with no user; with a user it closes / reopens the login too. */
admin.patch('/admin/employees/:id', h(async (req) => {
    const id = String(req.params.id);
    const i = parsePatch(z.object({ name: z.string().trim().min(2, 'שם של 2 תווים לפחות'), title: z.string().trim().nullish(), systemRole: z.enum(SYSTEM_ROLES), active: z.boolean(), ...CardFields }).partial(), req.body);
    const [e] = await db.select().from(employees).where(eq(employees.id, id));
    if (!e)
        throw notFound('עובד');
    if (i.managerId === id)
        throw new HttpError(400, 'עובד לא יכול להיות המנהל של עצמו');
    const { department, systemRole, costPerHour, billRate, active, ...rest } = i;
    if (active === false && id === req.user.employeeId)
        throw new HttpError(409, 'לא ניתן להשבית את עצמך');
    if (systemRole && e.id === req.user.employeeId) {
        const [u] = await db.select().from(users).where(eq(users.employeeId, id));
        if (u && !resolvePermissions(systemRole, await roleMatrix(), u.extraPermissions, u.deniedPermissions).includes('admin'))
            throw new HttpError(409, 'לא ניתן להסיר מעצמך את ניהול המערכת');
    }
    await db.update(employees).set({ ...rest, ...(department !== undefined ? { departmentId: await deptId(department) } : {}), updatedAt: new Date() }).where(eq(employees.id, id));
    if (systemRole)
        await db.update(users).set({ systemRole, updatedAt: new Date() }).where(eq(users.employeeId, id));
    if (active !== undefined && active !== e.active)
        await switchActive(id, active);
    await saveCost(req.user, id, { costPerHour, billRate });
    await audit(req.user, 'update', 'employee', id, Object.keys(i).join(', '), { before: e, after: i });
    return { ok: true };
}));
/** Change a person's sign-in email (card + user); the new email gets a login, its password shown once (`login.password`). */
admin.put('/admin/employees/:id/email', h(async (req) => {
    const { email } = body(z.object({ email: EmailField }), req);
    return { ok: true, ...(await changeEmail(req.user, String(req.params.id), email)) };
}));
/** Delete an employee — only when nothing points at them (hours, managed projects or customers, sales, done tasks…);
 *  otherwise 409: set them to "לא פעיל". Their open tasks move to "ללא אחראי"; their user and Aspect-only login go too. */
admin.delete('/admin/employees/:id', h(async (req) => {
    const id = String(req.params.id);
    if (id === req.user.employeeId)
        throw new HttpError(409, 'לא ניתן למחוק את עצמך');
    const [e] = await db.select().from(employees).where(eq(employees.id, id));
    if (!e)
        throw notFound('עובד');
    const r = (await employeeRefs())(id);
    if (EMP_BLOCKING.some(k => r[k]))
        throw new HttpError(409, `לעובד יש ${empRefsText(r)}, ולכן אי אפשר למחוק אותו. במקום זה מסמנים אותו "לא פעיל" – הוא לא יוכל להתחבר, והנתונים שלו נשמרים.`);
    const [u] = await db.select().from(users).where(eq(users.employeeId, id));
    if (u) {
        const acc = await accounts.findByEmail(u.email);
        if (aspectOnly(acc) && !acc.revokedAt)
            await accounts.revokeAccount(acc.id);
    }
    const moved = await db.transaction(async (tx) => {
        const open = await tx.update(s.tasks).set({ ownerId: null, updatedAt: new Date() }).where(and(eq(s.tasks.ownerId, id), ne(s.tasks.status, DONE))).returning({ id: s.tasks.id });
        await tx.update(s.tasks).set({ creatorId: null }).where(eq(s.tasks.creatorId, id));
        for (const t of [s.taskParticipants, s.projectMembers, s.absences, employeeCosts, s.notifications, s.resourceAllocations])
            await tx.delete(t).where(eq(t.employeeId, id));
        await tx.delete(s.aiPendingActions).where(eq(s.aiPendingActions.actorId, id));
        await tx.update(departments).set({ managerId: null }).where(eq(departments.managerId, id));
        await tx.update(employees).set({ managerId: null }).where(eq(employees.managerId, id));
        await tx.delete(users).where(eq(users.employeeId, id));
        await tx.delete(employees).where(eq(employees.id, id));
        return open.map(t => t.id);
    });
    await audit(req.user, 'delete', 'employee', id, e.name, { before: e, after: { unassignedTasks: moved } });
    return { ok: true, unassignedTasks: moved.length };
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
    const { email, ...rest } = i;
    // A new email is the person's new sign-in: card, user and login change together (password shown once).
    const changed = email ? await changeEmail(req.user, u.employeeId, email) : null;
    await db.update(users).set({ ...rest, updatedAt: new Date() }).where(eq(users.id, id));
    // Aspect: switching a user off also takes the employee off the lists and closes their login (if it
    // opens Aspect only); switching back on brings both back. Their history (hours, tasks) stays.
    if (i.active !== undefined && i.active !== u.active)
        await switchActive(u.employeeId, i.active);
    await audit(req.user, 'permissions', 'user', id, Object.keys(i).join(', '), { before: u, after: i });
    return { ok: true, ...(changed ? { login: changed.login } : {}) };
}));
/** Remove a person's login: the user row goes (and their login, if it opens Aspect only); the employee and their history stay. */
admin.delete('/admin/users/:id', h(async (req) => {
    const id = String(req.params.id);
    if (id === req.user.userId)
        throw new HttpError(409, 'לא ניתן לנתק את ההתחברות של עצמך');
    const [u] = await db.select().from(users).where(eq(users.id, id));
    if (!u)
        throw notFound('משתמש');
    const acc = await accounts.findByEmail(u.email);
    if (aspectOnly(acc) && !acc.revokedAt)
        await accounts.revokeAccount(acc.id);
    await db.delete(users).where(eq(users.id, id));
    await audit(req.user, 'delete', 'user', id, `${u.email} · ניתוק התחברות`, { before: u });
    return { ok: true };
}));

/* ---------- access requests: signed in on Aspect, but no user here (routes/auth.js records them) ---------- */
admin.get('/admin/access-requests', h(async () => {
    const [rows, us] = await Promise.all([db.select().from(accessRequests).where(isNull(accessRequests.dismissedAt)).orderBy(desc(accessRequests.lastAt)), db.select({ email: users.email }).from(users)]);
    const has = new Set(us.map(u => u.email));
    return rows.filter(r => !has.has(r.email));
}));
admin.delete('/admin/access-requests/:id', h(async (req) => {
    const [r] = await db.select().from(accessRequests).where(eq(accessRequests.id, String(req.params.id)));
    if (!r)
        throw notFound('בקשת גישה');
    await db.update(accessRequests).set({ dismissedAt: new Date() }).where(eq(accessRequests.id, r.id));
    await audit(req.user, 'dismiss', 'access_request', r.id, r.email);
    return { ok: true };
}));

/* ---------- Excel import (paste) — the settings screen ----------
 * Rows come as objects keyed by the English keys below OR by the Hebrew column titles of the sheet.
 * Matching is by exact name: an existing one is updated (blank cells change nothing), a new one is created.
 * Every row is checked first; rows with an error are skipped and reported by their sheet row
 * (header = row 1). The good rows are written in one transaction. */
const EMP_HE = { name: 'שם', title: 'תפקיד', department: 'מחלקה', manager: 'מנהל ישיר', startDate: 'תאריך תחילה', fte: 'היקף משרה', hoursPerWeek: 'שעות שבועיות', role: 'הרשאה', costPerHour: 'עלות שעה', billRate: 'תעריף חיוב', skills: 'מיומנויות', email: 'אימייל' };
const CUST_HE = { name: 'שם', partner: 'שותף', industry: 'תחום', status: 'סטטוס', model: 'מודל התקשרות', rate: 'תעריף שעתי', monthly: 'הכנסה חודשית', bank: 'בנק שעות', accountManager: 'מנהל לקוח', contactName: 'איש קשר', contactRole: 'תפקיד איש קשר', contactEmail: 'אימייל', products: 'מוצרים', notes: 'הערות' };
const ROLE_BY_HE = { 'מנכ״ל': 'ceo', 'מנכ"ל': 'ceo', 'מנכל': 'ceo', 'מנהל מערכת': 'admin', 'מנהל מחלקה': 'dept', 'מנהל פרויקט': 'pm', 'עובד': 'emp', 'כספים': 'finance', 'מכירות': 'sales' };
const MODELS = ['פרויקט', 'בנק שעות', 'ריטיינר', 'SaaS', 'פנימי'];
const CUSTOMER_STATUSES = ['פעיל', 'בסיכון', 'לא פעיל', 'פנימי'];
const ImportRows = z.object({ rows: z.array(z.record(z.string(), z.unknown())).min(1, 'אין שורות לייבוא').max(2000, 'עד 2000 שורות בייבוא אחד') });
const str = (v) => (v == null ? '' : String(v)).trim();
const cell = (r, k, he) => str(r[k] ?? r[he[k]]);
/** "₪1,200" → 1200; blank → null; not a number → NaN. */
const num = (v) => { const t = str(v).replace(/[₪,\s%]/g, ''); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? n : NaN; };
const splitList = (v) => str(v).split(/[,;]/).map(x => x.trim()).filter(Boolean);
/** 2026-01-31 or 31/01/2026 (31.1.26) → ISO; blank → null; anything else → undefined. */
function isoDate(v) {
    const t = str(v);
    if (!t) return null;
    let y, mo, d, m;
    if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [y, mo, d] = [+m[1], +m[2], +m[3]];
    else if ((m = t.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/))) [d, mo, y] = [+m[1], +m[2], m[3].length === 2 ? 2000 + +m[3] : +m[3]];
    else return undefined;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : undefined;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** POST /admin/import/employees {rows} → {created, updated, errors:[{row,error}], warnings:[..], withoutEmail, users}.
 *  A row with an email gets a user (its role) but NO login: a password is given with "סיסמה חדשה".
 *  A row without one gets a placeholder `<id>@aspect.example` and no user. */
admin.post('/admin/import/employees', h(async (req) => {
    const { rows } = body(ImportRows, req);
    const fin = can(req.user, 'finance.read');
    const [emps, us, costs, matrix] = await Promise.all([db.select().from(employees), db.select().from(users), db.select().from(employeeCosts), roleMatrix()]);
    const byName = new Map(emps.map(e => [e.name.trim(), e]));
    const errors = [], warnings = [], plan = [], names = new Set(), emails = new Set();
    rows.forEach((r, i) => {
        const row = i + 2, g = (k) => cell(r, k, EMP_HE), err = (error) => errors.push({ row, error });
        const name = g('name');
        if (!name) { if (Object.values(r).some(v => str(v))) err('חסר שם'); return; }
        if (name.length < 2) return err('שם של 2 תווים לפחות');
        if (names.has(name)) return err(`השם "${name}" מופיע פעמיים בהדבקה`);
        names.add(name);
        const ex = byName.get(name), exUser = ex && us.find(u => u.employeeId === ex.id);
        const email = g('email').toLowerCase();
        if (email && !EMAIL_RE.test(email)) return err(`אימייל לא תקין: ${email}`);
        if (email && emails.has(email)) return err(`המייל ${email} מופיע פעמיים בהדבקה`);
        if (email && (emps.some(e => e.email === email && e.id !== ex?.id) || us.some(u => u.email === email && u.employeeId !== ex?.id))) return err(`המייל ${email} כבר שייך לעובד אחר`);
        if (email && exUser && exUser.email !== email) return err('למי שכבר יש התחברות משנים את המייל בכרטיס העובד (הרשאות ומשתמשים)');
        if (email) emails.add(email);
        const roleTxt = g('role');
        let role = roleTxt ? (ROLE_BY_HE[roleTxt] ?? (SYSTEM_ROLES.includes(roleTxt) ? roleTxt : null)) : null;
        if (roleTxt && !role) { warnings.push(`שורה ${row}: הרשאה "${roleTxt}" לא מוכרת – נשארה ${exUser ? 'ההרשאה הקיימת' : '"עובד"'}`); role = null; }
        if (role && exUser && ex.id === req.user.employeeId && !resolvePermissions(role, matrix, exUser.extraPermissions, exUser.deniedPermissions).includes('admin')) return err('לא ניתן להסיר מעצמך את ניהול המערכת');
        const fte = num(g('fte')), hours = num(g('hoursPerWeek')), cost = num(g('costPerHour')), bill = num(g('billRate'));
        if (Number.isNaN(fte) || (fte != null && (fte < 1 || fte > 100))) return err('היקף משרה: מספר בין 1 ל-100');
        if (Number.isNaN(hours) || (hours != null && (hours < 1 || hours > 60))) return err('שעות שבועיות: מספר בין 1 ל-60');
        if (Number.isNaN(cost) || Number.isNaN(bill) || cost < 0 || bill < 0) return err('עלות שעה / תעריף חיוב: מספר');
        const startDate = isoDate(g('startDate'));
        if (startDate === undefined) return err('תאריך תחילה לא תקין (למשל 31/01/2026)');
        if ((cost != null || bill != null) && !fin) warnings.push(`שורה ${row}: עלות ותעריף לא נשמרו – רק למי שיש הרשאת כספים`);
        plan.push({ row, ex, exUser, name, email, role, title: g('title'), department: g('department'), manager: g('manager'), startDate, fte: fte == null ? null : Math.round(fte), hours, cost, bill, skills: splitList(g('skills')) });
    });
    const latest = (id) => costs.filter(c => c.employeeId === id).sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1))[0];
    const today = metrics.today();
    const done = [];
    let created = 0, updated = 0, withoutEmail = 0, withUser = 0;
    await db.transaction(async (tx) => {
        const ids = new Map();
        for (const p of plan) {
            const card = { ...(p.title ? { title: p.title } : {}), ...(p.department ? { departmentId: await deptId(p.department, tx) } : {}), ...(p.startDate ? { startDate: p.startDate } : {}), ...(p.fte != null ? { fte: p.fte } : {}), ...(p.hours != null ? { hoursPerWeek: p.hours } : {}), ...(p.skills.length ? { skills: p.skills } : {}) };
            let id;
            if (p.ex) {
                id = p.ex.id;
                await tx.update(employees).set({ ...card, ...(p.email && p.email !== p.ex.email ? { email: p.email } : {}), updatedAt: new Date() }).where(eq(employees.id, id));
                if (p.exUser && p.role && p.role !== p.exUser.systemRole)
                    await tx.update(users).set({ systemRole: p.role, updatedAt: new Date() }).where(eq(users.id, p.exUser.id));
                if (!p.exUser && p.email) { await tx.insert(users).values({ id: `u_${id}`, employeeId: id, email: p.email, systemRole: p.role ?? 'emp' }); withUser++; }
                updated++;
            }
            else {
                id = newId('e');
                await tx.insert(employees).values({ id, name: p.name, email: p.email || `${id}@aspect.example`, fte: 100, hoursPerWeek: 43, ...card });
                if (p.email) { await tx.insert(users).values({ id: `u_${id}`, employeeId: id, email: p.email, systemRole: p.role ?? 'emp' }); withUser++; }
                else withoutEmail++;
                created++;
            }
            ids.set(p.name, id);
            if (fin && (p.cost != null || p.bill != null)) {
                const last = latest(id), costPerHour = p.cost ?? last?.costPerHour ?? 0, billRate = p.bill ?? last?.billRate ?? null;
                if (!last || last.costPerHour !== costPerHour || (last.billRate ?? null) !== billRate)
                    await tx.insert(employeeCosts).values({ id: newId('ec'), employeeId: id, validFrom: p.ex ? today : (p.startDate || today), costPerHour, billRate });
            }
            done.push({ id, name: p.name, isNew: !p.ex });
        }
        // the direct manager: by name, an existing employee or one from this same paste
        for (const p of plan) {
            if (!p.manager) continue;
            const mid = ids.get(p.manager) ?? byName.get(p.manager)?.id, id = ids.get(p.name);
            if (!mid) warnings.push(`שורה ${p.row}: מנהל ישיר "${p.manager}" לא נמצא`);
            else if (mid === id) warnings.push(`שורה ${p.row}: עובד לא יכול להיות המנהל של עצמו`);
            else await tx.update(employees).set({ managerId: mid }).where(eq(employees.id, id));
        }
    });
    for (const d of done)
        await audit(req.user, 'import', 'employee', d.id, `${d.isNew ? 'נוצר' : 'עודכן'} בייבוא: ${d.name}`);
    return { created, updated, errors, warnings, withoutEmail, users: withUser };
}));

/** POST /admin/import/customers {rows} → {created, updated, errors:[{row,error}], warnings:[..], newPartners:[..]}.
 *  Unknown model → "פרויקט", unknown status → "פעיל". Partner by part of its name; an unknown one is created; blank = the default.
 *  Rate, monthly fee and hours bank need finance (or ops.write.all); otherwise they are skipped with a warning. */
admin.post('/admin/import/customers', h(async (req) => {
    const { rows } = body(ImportRows, req);
    const money = can(req.user, 'finance.read') || can(req.user, 'ops.write.all');
    const [custs, emps, pts] = await Promise.all([db.select().from(customers), db.select().from(employees), partnerList()]);
    const { saveCustomerTerms } = require('./ops');
    const byName = new Map(custs.map(c => [c.name.trim(), c]));
    const errors = [], warnings = [], plan = [], names = new Set();
    rows.forEach((r, i) => {
        const row = i + 2, g = (k) => cell(r, k, CUST_HE), err = (error) => errors.push({ row, error });
        const name = g('name');
        if (!name) { if (Object.values(r).some(v => str(v))) err('חסר שם'); return; }
        if (name.length < 2) return err('שם של 2 תווים לפחות');
        if (names.has(name)) return err(`השם "${name}" מופיע פעמיים בהדבקה`);
        names.add(name);
        const ex = byName.get(name);
        const modelTxt = g('model'), statusTxt = g('status');
        const model = MODELS.includes(modelTxt) ? modelTxt : (modelTxt || !ex ? 'פרויקט' : ex.engagementModel);
        if (modelTxt && !MODELS.includes(modelTxt)) warnings.push(`שורה ${row}: מודל "${modelTxt}" לא מוכר – נקבע "פרויקט"`);
        const status = CUSTOMER_STATUSES.includes(statusTxt) ? statusTxt : (statusTxt || !ex ? 'פעיל' : ex.status);
        if (statusTxt && !CUSTOMER_STATUSES.includes(statusTxt)) warnings.push(`שורה ${row}: סטטוס "${statusTxt}" לא מוכר – נקבע "פעיל"`);
        if (ex?.isInternal && status === 'לא פעיל') return err('את הלקוח הפנימי אי אפשר להעביר ל"לא פעיל"');
        const rate = num(g('rate')), monthly = num(g('monthly')), bank = num(g('bank'));
        if ([rate, monthly, bank].some(Number.isNaN) || [rate, monthly, bank].some(x => x != null && x < 0)) return err('תעריף / הכנסה חודשית / בנק שעות: מספר');
        const terms = money ? { ...(rate != null ? { rate } : {}), ...(monthly != null ? { monthly } : {}), ...(bank != null ? { bank } : {}) } : {};
        if (!money && [rate, monthly, bank].some(x => x != null)) warnings.push(`שורה ${row}: תעריף, הכנסה ובנק שעות לא נשמרו – רק לכספים`);
        const am = g('accountManager'), amId = am ? emps.find(e => e.name.trim() === am)?.id : undefined;
        if (am && !amId) warnings.push(`שורה ${row}: מנהל לקוח "${am}" לא נמצא בעובדים`);
        const contactEmail = g('contactEmail');
        if (contactEmail && !EMAIL_RE.test(contactEmail)) warnings.push(`שורה ${row}: אימייל איש קשר לא תקין – נשמר כמו שהוא`);
        plan.push({ row, ex, name, partner: g('partner'), industry: g('industry'), status, model, terms, amId, contact: g('contactName') ? { name: g('contactName'), role: g('contactRole') || null, email: contactEmail || null } : undefined, products: splitList(g('products')), notes: g('notes') });
    });
    const def = pts.find(p => p.isDirect) ?? pts[0];
    const done = [], newPartners = [];
    let created = 0, updated = 0;
    await db.transaction(async (tx) => {
        for (const p of plan) {
            let partnerId;
            if (p.partner) {
                let pt = pts.find(x => x.name.includes(p.partner) || p.partner.includes(x.name));
                if (!pt) { pt = { id: newId('pt'), name: p.partner, sortOrder: pts.length, isDirect: pts.length === 0 }; await tx.insert(partners).values(pt); pts.push(pt); newPartners.push(p.partner); }
                partnerId = pt.id;
            }
            const fields = { ...(p.industry ? { industry: p.industry } : {}), ...(p.amId ? { accountManagerId: p.amId } : {}), ...(p.products.length ? { products: p.products } : {}), ...(p.notes ? { notes: p.notes } : {}), ...(partnerId ? { partnerId } : {}) };
            let c;
            if (p.ex) {
                c = { ...p.ex, ...fields, status: p.status, engagementModel: p.model };
                await tx.update(customers).set({ ...fields, status: p.status, engagementModel: p.model, isInternal: p.status === 'פנימי', updatedAt: new Date() }).where(eq(customers.id, p.ex.id));
                updated++;
            }
            else {
                c = { id: newId('c'), name: p.name, status: p.status, engagementModel: p.model, isInternal: p.status === 'פנימי', products: [], partnerId: p.status === 'פנימי' ? null : (def?.id ?? null), ...fields };
                await tx.insert(customers).values(c);
                created++;
            }
            await saveCustomerTerms(tx, c, { ...p.terms, ...(p.contact ? { contact: p.contact } : {}) });
            done.push({ id: c.id, name: p.name, isNew: !p.ex });
        }
    });
    for (const n of newPartners)
        await audit(req.user, 'create', 'partner', null, `שותף חדש מייבוא: ${n}`);
    for (const d of done)
        await audit(req.user, 'import', 'customer', d.id, `${d.isNew ? 'נוצר' : 'עודכן'} בייבוא: ${d.name}`);
    return { created, updated, errors, warnings, newPartners };
}));

module.exports = { admin };
