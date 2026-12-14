/** Dashboards, portal, customers, projects, tasks (phase 1A + cockpit from 1C). */
const { Router } = require('express');
const { z } = require('zod');
const { eq, desc, and } = require('drizzle-orm');
const { db } = require('../db/client');
const s = require('../db/schema');
const { h, body, parsePatch, notFound } = require('../http');
const { assert, can, scopeFor, redactCustomer, redactProject } = require('../auth/rbac');
const { snapshot } = require('../services/snapshot');
const m = require('../services/metrics');
const { createTask, updateTask, markRead } = require('../services/actions');
const { audit, newId } = require('../audit');
const ctx = async (u) => { const snap = await snapshot(); return { snap, sc: scopeFor(u, snap), fin: can(u, 'finance.read') }; };
const ACTIVE = (st) => !['הושלם', 'בוטל', 'מוקפא'].includes(st);
const taskView = (snap, t) => ({ ...t, customer: snap.byId.cust.get(t.customerId ?? '')?.name, project: snap.byId.proj.get(t.projectId ?? '')?.name, owner: snap.byId.emp.get(t.ownerId ?? '')?.name, actualHours: m.r1(m.taskActual(snap, t.id)), late: m.isLate(t), lateDays: m.isLate(t) ? m.daysBetween(t.dueDate, m.today()) : 0 });
const ops = Router();
/* ---------- CEO cockpit (spec §9) ---------- */
ops.get('/dashboard/cockpit', h(async (req) => {
    const u = req.user;
    assert(can(u, 'ops.read.all'), 'דשבורד הנהלה');
    const { snap, sc, fin } = await ctx(u);
    const open = sc.tasks().filter(m.isOpen), projects = sc.projects().filter(p => ACTIVE(p.status));
    const months = m.lastMonths(4);
    const comp = m.compliance(snap, snap.employees);
    const prevM = months[months.length - 2];
    return {
        today: m.today(),
        kpis: {
            activeProjects: projects.length, projectsAtRisk: projects.filter(p => m.projectRisks(snap, p, fin).length).length,
            openTasks: open.length, lateTasks: open.filter(m.isLate).length, criticalTasks: open.filter(t => t.priority === 'קריטית').length,
            waitingManagement: open.filter(t => t.status === 'ממתינה להחלטת הנהלה').length,
            timesheetCompletion: comp.filter(c => c.complete).length / comp.length,
            ...(fin ? { revenuePrevMonth: m.sum(snap.revenue.filter(r => r.month === prevM), r => r.amount), mrr: m.mrr(snap), arr: m.mrr(snap) * 12 } : {}),
        },
        revenueByMonth: fin ? months.map(mo => ({ month: mo, recurring: m.sum(snap.revenue.filter(r => r.month === mo && r.kind === 'חוזרת'), r => r.amount), other: m.sum(snap.revenue.filter(r => r.month === mo && r.kind !== 'חוזרת'), r => r.amount) })) : null,
        hoursByMonth: months.map(mo => ({ month: mo, billable: m.sum(snap.time.filter(e => e.date.startsWith(mo) && e.billable), e => e.hours), internal: m.sum(snap.time.filter(e => e.date.startsWith(mo) && !e.billable), e => e.hours) })),
        utilization: snap.employees.filter(e => ['emp', 'pm'].includes(e.role)).map(e => ({ employeeId: e.id, name: e.name, ...m.employeeMonth(snap, e, prevM) })),
        riskProjects: projects.map(p => ({ id: p.id, name: p.name, status: p.status, risks: m.projectRisks(snap, p, fin) })).filter(p => p.risks.length),
        commitments: m.upcomingCommitments(snap, sc),
        insights: m.insights(snap, sc, fin, can(u, 'sales')),
        waitingManagement: open.filter(t => t.status === 'ממתינה להחלטת הנהלה').map(t => taskView(snap, t)),
    };
}));
/* ---------- personal portal (spec §8) ---------- */
ops.get('/portal', h(async (req) => {
    const u = req.user;
    const { snap, sc } = await ctx(u);
    const me = snap.byId.emp.get(u.employeeId);
    const mine = snap.tasks.filter(t => (t.ownerId === u.employeeId || t.participants.includes(u.employeeId)) && m.isOpen(t));
    const week = m.addDays(m.today(), 7);
    const notifications = await db.select().from(s.notifications).where(and(eq(s.notifications.employeeId, u.employeeId), eq(s.notifications.read, false))).orderBy(desc(s.notifications.createdAt)).limit(20);
    return {
        me: { id: me.id, name: me.name, title: me.title, role: u.role },
        today: mine.filter(t => (t.dueDate && t.dueDate <= m.today()) || t.status === 'בביצוע').map(t => taskView(snap, t)),
        week: mine.filter(t => t.dueDate && t.dueDate > m.today() && t.dueDate <= week).map(t => taskView(snap, t)),
        late: mine.filter(m.isLate).map(t => taskView(snap, t)),
        projects: snap.projects.filter(p => p.pmId === u.employeeId || p.team.includes(u.employeeId)).map(p => ({ id: p.id, name: p.name, progress: p.progress, role: p.pmId === u.employeeId ? 'pm' : 'member' })),
        month: m.employeeMonth(snap, me, m.today().slice(0, 7)),
        lastWeek: m.compliance(snap, [me])[0],
        pendingApprovals: can(u, 'time.approve') ? sc.timeEntries().filter(e => e.status === 'pending' && sc.canApproveTime(e) && e.employeeId !== u.employeeId).length : 0,
        notifications,
    };
}));
ops.post('/notifications/:id/read', h(async (req) => { await markRead(req.user.employeeId, String(req.params.id)); return { ok: true }; }));
/* ---------- customers (spec §2) ---------- */
ops.get('/customers', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    return sc.customers().map(c => redactCustomer(req.user, { ...c, accountManager: snap.byId.emp.get(c.accountManagerId ?? '')?.name, activeProjects: snap.projects.filter(p => p.customerId === c.id && ACTIVE(p.status)).length, openTasks: snap.tasks.filter(t => t.customerId === c.id && m.isOpen(t)).length, ...(fin ? m.customerProfit(snap, c) : { hours: m.customerProfit(snap, c).hours }) }));
}));
ops.get('/customers/:id', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    const c = snap.byId.cust.get(String(req.params.id));
    if (!c || !sc.customer(c))
        throw notFound('לקוח');
    const projs = snap.projects.filter(p => p.customerId === c.id && sc.project(p));
    const hist = await db.select().from(s.auditLogs).where(eq(s.auditLogs.entityId, c.id)).orderBy(desc(s.auditLogs.at)).limit(20);
    const months = m.lastMonths(6);
    return {
        customer: redactCustomer(req.user, c), accountManager: snap.byId.emp.get(c.accountManagerId ?? '')?.name,
        profit: fin ? m.customerProfit(snap, c) : null, hoursBank: m.bankUsage(snap, c),
        projects: projs.map(p => redactProject(req.user, { ...p, risks: m.projectRisks(snap, p, fin), ...(fin ? { profit: m.projectProfit(snap, p) } : {}) })),
        openTasks: snap.tasks.filter(t => t.customerId === c.id && m.isOpen(t) && sc.task(t)).map(t => taskView(snap, t)),
        hoursByMonth: months.map(mo => ({ month: mo, hours: m.sum(snap.time.filter(e => e.customerId === c.id && e.date.startsWith(mo)), e => e.hours) })),
        revenueByMonth: fin ? months.map(mo => ({ month: mo, amount: m.sum(snap.revenue.filter(r => r.customerId === c.id && r.month === mo), r => r.amount) })) : null,
        history: hist,
    };
}));
const CustomerInput = z.object({ name: z.string().min(2), partnerId: z.string().nullish(), industry: z.string().nullish(), status: z.string().default('פעיל'), accountManagerId: z.string().nullish(), engagementModel: z.string(), sla: z.string().nullish(), products: z.array(z.string()).default([]), notes: z.string().nullish() });
/** Sales channels / partners (for pick-lists; managed in /admin). */
ops.get('/partners', h(async () => db.select().from(s.partners).orderBy(s.partners.sortOrder)));
ops.post('/customers', h(async (req) => {
    assert(can(req.user, 'ops.write.all') || can(req.user, 'sales'), 'יצירת לקוח');
    const i = body(CustomerInput, req);
    const def = i.partnerId ? null : (await db.select().from(s.partners).where(eq(s.partners.isDirect, true)))[0];
    const row = { id: newId('c'), ...i, partnerId: i.partnerId ?? def?.id ?? null };
    await db.insert(s.customers).values(row);
    await audit(req.user, 'create', 'customer', row.id, row.name, { after: row });
    return row;
}));
ops.patch('/customers/:id', h(async (req) => {
    assert(can(req.user, 'ops.write.all') || can(req.user, 'sales'), 'עריכת לקוח');
    const i = parsePatch(CustomerInput.partial(), req.body);
    const id = String(req.params.id);
    await db.update(s.customers).set({ ...i, updatedAt: new Date() }).where(eq(s.customers.id, id));
    await audit(req.user, 'update', 'customer', id, Object.keys(i).join(', '), { after: i });
    return { id, ...i };
}));
/* ---------- projects (spec §3) ---------- */
ops.get('/projects', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    return sc.projects().map(p => redactProject(req.user, { ...p, customer: snap.byId.cust.get(p.customerId)?.name, pm: snap.byId.emp.get(p.pmId ?? '')?.name, risks: m.projectRisks(snap, p, fin), hours: m.r1(m.projectProfit(snap, p).hours), ...(fin ? { profit: m.projectProfit(snap, p) } : {}) }));
}));
ops.get('/projects/:id', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    const p = snap.byId.proj.get(String(req.params.id));
    if (!p || !sc.project(p))
        throw notFound('פרויקט');
    const byEmp = new Map();
    snap.time.filter(e => e.projectId === p.id).forEach(e => byEmp.set(e.employeeId, (byEmp.get(e.employeeId) || 0) + e.hours));
    return { project: redactProject(req.user, p), customer: snap.byId.cust.get(p.customerId)?.name, risks: m.projectRisks(snap, p, fin), profit: fin ? m.projectProfit(snap, p) : null, hours: m.projectProfit(snap, p).hours, canEdit: sc.canEditProject(p),
        tasks: snap.tasks.filter(t => t.projectId === p.id && sc.task(t)).map(t => taskView(snap, t)), hoursByEmployee: [...byEmp].map(([id, hours]) => ({ id, name: snap.byId.emp.get(id)?.name, hours })).sort((a, b) => b.hours - a.hours) };
}));
const ProjectInput = z.object({ name: z.string().min(2), customerId: z.string(), type: z.string(), description: z.string().nullish(), pmId: z.string().nullish(), startDate: z.string().nullish(), endDate: z.string().nullish(), status: z.string().default('בתכנון'), progress: z.number().int().min(0).max(100).default(0), team: z.array(z.string()).default([]), price: z.number().nullish(), costBudget: z.number().nullish(), hoursBudget: z.number().nullish() });
ops.post('/projects', h(async (req) => {
    assert(can(req.user, 'ops.write.all') || req.user.role === 'pm', 'יצירת פרויקט');
    const { team, price, costBudget, hoursBudget, ...i } = body(ProjectInput, req);
    const id = newId('p');
    await db.insert(s.projects).values({ id, ...i, pmId: i.pmId ?? req.user.employeeId });
    await db.insert(s.projectBudgets).values({ projectId: id, price, costBudget, hoursBudget });
    if (team.length)
        await db.insert(s.projectMembers).values(team.map(e => ({ projectId: id, employeeId: e })));
    await audit(req.user, 'create', 'project', id, i.name);
    return { id };
}));
ops.patch('/projects/:id', h(async (req) => {
    const { sc, snap } = await ctx(req.user);
    const p = snap.byId.proj.get(String(req.params.id));
    if (!p)
        throw notFound('פרויקט');
    assert(sc.canEditProject(p), 'עריכת פרויקט');
    const { team, price, costBudget, hoursBudget, ...i } = parsePatch(ProjectInput.partial(), req.body);
    if (Object.keys(i).length)
        await db.update(s.projects).set({ ...i, updatedAt: new Date() }).where(eq(s.projects.id, p.id));
    if (price !== undefined || costBudget !== undefined || hoursBudget !== undefined) {
        assert(can(req.user, 'ops.write.all') || can(req.user, 'finance.read'), 'עדכון תקציב');
        await db.update(s.projectBudgets).set({ price, costBudget, hoursBudget }).where(eq(s.projectBudgets.projectId, p.id));
    }
    if (team) {
        await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, p.id));
        if (team.length)
            await db.insert(s.projectMembers).values(team.map(e => ({ projectId: p.id, employeeId: e })));
    }
    await audit(req.user, 'update', 'project', p.id, Object.keys(req.body).join(', '), { before: p, after: req.body });
    return { ok: true };
}));
ops.post('/projects/:id/milestones', h(async (req) => {
    const { sc, snap } = await ctx(req.user);
    const p = snap.byId.proj.get(String(req.params.id));
    if (!p)
        throw notFound('פרויקט');
    assert(sc.canEditProject(p), 'עריכת פרויקט');
    const i = body(z.object({ name: z.string(), dueDate: z.string(), billingAmount: z.number().nullish() }), req);
    const id = newId('m');
    await db.insert(s.milestones).values({ id, projectId: p.id, ...i });
    await audit(req.user, 'create', 'milestone', id, i.name);
    return { id };
}));
ops.patch('/milestones/:id', h(async (req) => {
    const id = String(req.params.id);
    const [ms] = await db.select().from(s.milestones).where(eq(s.milestones.id, id));
    if (!ms)
        throw notFound('אבן דרך');
    const { sc, snap } = await ctx(req.user);
    assert(sc.canEditProject(snap.byId.proj.get(ms.projectId)), 'עריכת פרויקט');
    const i = body(z.object({ done: z.boolean().optional(), dueDate: z.string().optional(), name: z.string().optional() }), req);
    await db.update(s.milestones).set(i).where(eq(s.milestones.id, id));
    await audit(req.user, 'update', 'milestone', id, ms.name, { after: i });
    return { ok: true };
}));
/* ---------- tasks (spec §4) ---------- */
ops.get('/tasks', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const q = req.query;
    const me = req.user.employeeId;
    let list = sc.tasks();
    const view = q.view || 'open';
    const team = new Set(snap.employees.filter(e => e.managerId === me).map(e => e.id));
    const pred = {
        open: m.isOpen, mine: t => t.ownerId === me && m.isOpen(t), team: t => (team.has(t.ownerId) || sc.managed.has(t.projectId)) && m.isOpen(t), late: m.isLate,
        critical: t => t.priority === 'קריטית' && m.isOpen(t), waiting_customer: t => t.status === 'ממתינה ללקוח', waiting_management: t => t.status === 'ממתינה להחלטת הנהלה',
        unassigned: t => !t.ownerId && m.isOpen(t), stale: t => m.isOpen(t) && m.daysBetween(t.updatedAt.toISOString().slice(0, 10), m.today()) >= 7, done: t => !m.isOpen(t), all: () => true,
    };
    list = list.filter(pred[view] ?? pred.open);
    if (q.customerId)
        list = list.filter(t => t.customerId === q.customerId);
    if (q.projectId)
        list = list.filter(t => t.projectId === q.projectId);
    if (q.ownerId)
        list = list.filter(t => t.ownerId === q.ownerId);
    if (q.priority)
        list = list.filter(t => t.priority === q.priority);
    if (q.status)
        list = list.filter(t => t.status === q.status);
    if (q.q)
        list = list.filter(t => `${t.num} ${t.title} ${t.description ?? ''}`.includes(q.q));
    const prio = ['נמוכה', 'רגילה', 'גבוהה', 'קריטית'];
    return list.sort((a, b) => (+m.isLate(b) - +m.isLate(a)) || prio.indexOf(b.priority) - prio.indexOf(a.priority) || String(a.dueDate).localeCompare(String(b.dueDate))).map(t => taskView(snap, t));
}));
ops.get('/tasks/:id', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const t = snap.byId.task.get(String(req.params.id));
    if (!t || !sc.task(t))
        throw notFound('משימה');
    const [comments, history] = await Promise.all([
        db.select().from(s.taskComments).where(eq(s.taskComments.taskId, t.id)).orderBy(s.taskComments.createdAt),
        db.select().from(s.auditLogs).where(and(eq(s.auditLogs.entityType, 'task'), eq(s.auditLogs.entityId, t.id))).orderBy(desc(s.auditLogs.at)).limit(30),
    ]);
    return { task: taskView(snap, t), canEdit: sc.canEditTask(t), comments, history, subtasks: snap.tasks.filter(x => x.parentId === t.id).map(x => taskView(snap, x)), time: snap.time.filter(e => e.taskId === t.id).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 50) };
}));
ops.post('/tasks', h(async (req) => createTask(req.user, req.body)));
ops.patch('/tasks/:id', h(async (req) => updateTask(req.user, String(req.params.id), req.body)));
ops.delete('/tasks/:id', h(async (req) => {
    const { snap } = await ctx(req.user);
    const t = snap.byId.task.get(String(req.params.id));
    if (!t)
        throw notFound('משימה');
    assert(can(req.user, 'ops.write.all') || t.creatorId === req.user.employeeId, 'מחיקת משימה');
    const used = snap.time.some(e => e.taskId === t.id);
    if (used) {
        await db.update(s.tasks).set({ status: 'הושלמה', blockers: 'בוטלה' }).where(eq(s.tasks.id, t.id));
    }
    else
        await db.delete(s.tasks).where(eq(s.tasks.id, t.id));
    await audit(req.user, used ? 'cancel' : 'delete', 'task', t.id, t.title, { before: t });
    return { ok: true, softDeleted: used };
}));
ops.post('/tasks/:id/comments', h(async (req) => updateTask(req.user, String(req.params.id), { comment: body(z.object({ body: z.string().min(1) }), req).body })));
ops.post('/tasks/bulk-assign', h(async (req) => {
    const i = body(z.object({ taskIds: z.array(z.string()).min(1), ownerId: z.string() }), req);
    for (const id of i.taskIds)
        await updateTask(req.user, id, { ownerId: i.ownerId });
    return { ok: true };
}));

module.exports = { ctx, taskView, ops };
