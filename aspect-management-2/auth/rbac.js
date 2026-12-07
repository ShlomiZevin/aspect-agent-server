const PERMISSIONS = [
    ['report', 'דיווח שעות (מסך דיווח + הדיווח שלי)'],
    ['ai', 'שימוש בעוזר AI'],
    ['ops.read.all', 'צפייה בכל הלקוחות, הפרויקטים והמשימות'],
    ['ops.write.all', 'עריכת כל הפרויקטים והמשימות'],
    ['time.approve', 'אישור דיווחי שעות של הצוות'],
    ['time.lock', 'נעילה ופתיחה של תקופות דיווח'],
    ['people.read', 'צפייה בעובדים ועומסים'],
    ['finance.read', 'נתונים כספיים: הכנסות, עלויות, תעריפים, רווחיות'],
    ['sales', 'לידים, הזדמנויות והצעות מחיר'],
    ['quote.approve', 'אישור הצעות מחיר'],
    ['audit.read', 'יומן פעולות'],
    ['admin', 'ניהול משתמשים והרשאות'],
];
const ALL_PERMISSIONS = PERMISSIONS.map(p => p[0]);
/** Defaults; the live matrix is editable in the admin screen (table role_permissions). */
const DEFAULT_ROLE_PERMS = {
    ceo: ['report', 'ai', 'ops.read.all', 'ops.write.all', 'finance.read', 'time.approve', 'time.lock', 'people.read', 'sales', 'quote.approve', 'audit.read', 'admin'],
    admin: ['report', 'ai', 'ops.read.all', 'people.read', 'audit.read', 'admin'],
    dept: ['report', 'ai', 'ops.read.all', 'ops.write.all', 'time.approve', 'people.read'],
    pm: ['report', 'ai', 'time.approve', 'people.read'],
    emp: ['report', 'ai'],
    finance: ['report', 'ai', 'ops.read.all', 'finance.read', 'time.approve', 'time.lock', 'people.read', 'audit.read'],
    sales: ['report', 'ai', 'sales'],
};
const can = (u, p) => u.permissions.includes(p);
const permissionsOf = (u) => u.permissions;
function resolvePermissions(role, matrix, extra, denied) {
    const base = matrix.get(role) ?? DEFAULT_ROLE_PERMS[role] ?? [];
    return [...new Set([...base, ...extra.filter((p) => ALL_PERMISSIONS.includes(p))])].filter(p => !denied.includes(p));
}
class Forbidden extends Error {
    status = 403;
    constructor(what) { super(`אין הרשאה: ${what}`); }
}
const assert = (ok, what) => { if (!ok)
    throw new Forbidden(what); };
/** Pre-computed visibility for one user over a snapshot. */
function scopeFor(u, s) {
    const all = can(u, 'ops.read.all');
    const managed = new Set(s.projects.filter(p => p.pmId === u.employeeId).map(p => p.id));
    const member = new Set(s.projects.filter(p => p.team.includes(u.employeeId)).map(p => p.id));
    const directReports = new Set(s.employees.filter(e => e.managerId === u.employeeId).map(e => e.id));
    const teamOfManaged = new Set(s.projects.filter(p => managed.has(p.id)).flatMap(p => p.team));
    const project = (p) => all || can(u, 'sales') || managed.has(p.id) || member.has(p.id);
    const task = (t) => all || (t.projectId != null && managed.has(t.projectId)) || t.ownerId === u.employeeId || t.creatorId === u.employeeId || t.participants.includes(u.employeeId);
    const time = (e) => all || e.employeeId === u.employeeId || (e.projectId != null && managed.has(e.projectId)) || directReports.has(e.employeeId);
    const customer = (c) => all || can(u, 'sales') || s.projects.some(p => p.customerId === c.id && project(p));
    const employee = (e) => e.id === u.employeeId || (can(u, 'people.read') && (all || teamOfManaged.has(e.id) || directReports.has(e.id)));
    return {
        all, managed, member,
        project, task, time, customer, employee,
        canEditTask: (t) => can(u, 'ops.write.all') || t.ownerId === u.employeeId || t.creatorId === u.employeeId || (t.projectId != null && managed.has(t.projectId)),
        canEditProject: (p) => can(u, 'ops.write.all') || p.pmId === u.employeeId,
        canApproveTime: (e) => can(u, 'time.approve') && (all || directReports.has(e.employeeId) || (e.projectId != null && managed.has(e.projectId))),
        canLogFor: (employeeId) => employeeId === u.employeeId || (can(u, 'time.approve') && (all || directReports.has(employeeId) || teamOfManaged.has(employeeId))),
        projects: () => s.projects.filter(project),
        tasks: () => s.tasks.filter(task),
        timeEntries: () => s.time.filter(time),
        customers: () => s.customers.filter(customer),
        employees: () => s.employees.filter(employee),
    };
}
/** Strip financial fields for users without finance.read. */
function redactCustomer(u, c) {
    if (can(u, 'finance.read'))
        return c;
    const { rate, monthly, ...rest } = c;
    return rest;
}
function redactEmployee(u, e) {
    if (can(u, 'finance.read'))
        return e;
    const { cost, billRate, ...rest } = e;
    return rest;
}
function redactProject(u, p) {
    if (can(u, 'finance.read') || can(u, 'ops.write.all'))
        return p;
    const { price, costBudget, directCosts, ...rest } = p;
    return rest;
}

module.exports = { PERMISSIONS, ALL_PERMISSIONS, DEFAULT_ROLE_PERMS, can, permissionsOf, resolvePermissions, Forbidden, assert, scopeFor, redactCustomer, redactEmployee, redactProject };
