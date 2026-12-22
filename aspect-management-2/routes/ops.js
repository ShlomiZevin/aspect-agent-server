/** Dashboards, portal, customers, projects, tasks (phase 1A + cockpit from 1C). */
const { Router } = require('express');
const { z } = require('zod');
const { eq, desc, and, inArray, isNull } = require('drizzle-orm');
const { db } = require('../db/client');
const s = require('../db/schema');
const { h, body, parsePatch, notFound, HttpError } = require('../http');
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
/** What still points at a customer (projects, hours, tasks, deals, revenue): while any is left it is never deleted — it is set to "לא פעיל". */
async function customerRefs(snap) {
    const opps = await db.select({ customerId: s.opportunities.customerId }).from(s.opportunities);
    const n = (list, id) => list.filter(x => x.customerId === id).length;
    return (id) => ({ projects: n(snap.projects, id), time: n(snap.time, id), tasks: n(snap.tasks, id), opportunities: n(opps, id), revenue: n(snap.revenue, id) });
}
/** "3 פרויקטים, 120 דיווחי שעות ו-2 משימות" — the words of a 409 that blocks a delete. */
const heCount = (parts) => { const p = parts.filter(([n]) => n).map(([n, w]) => `${n} ${w}`); return p.length > 1 ? `${p.slice(0, -1).join(', ')} ו-${p[p.length - 1]}` : (p[0] ?? ''); };
const custRefsText = (r) => heCount([[r.projects, 'פרויקטים'], [r.time, 'דיווחי שעות'], [r.tasks, 'משימות'], [r.opportunities, 'הזדמנויות מכירה'], [r.revenue, 'רישומי הכנסה']]);
ops.get('/customers', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    const refs = await customerRefs(snap);
    return sc.customers().map(c => redactCustomer(req.user, { ...c, accountManager: snap.byId.emp.get(c.accountManagerId ?? '')?.name, activeProjects: snap.projects.filter(p => p.customerId === c.id && ACTIVE(p.status)).length, openTasks: snap.tasks.filter(t => t.customerId === c.id && m.isOpen(t)).length, refs: refs(c.id), ...(fin ? m.customerProfit(snap, c) : { hours: m.customerProfit(snap, c).hours }) }));
}));
const ACT_HE = { create: 'נוצר', update: 'עודכן', delete: 'נמחק', cancel: 'בוטל', comment: 'תגובה', status: 'סטטוס', approve: 'אושר', reject: 'נדחה' };
ops.get('/customers/:id', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    const c = snap.byId.cust.get(String(req.params.id));
    if (!c || !sc.customer(c))
        throw notFound('לקוח');
    const projs = snap.projects.filter(p => p.customerId === c.id && sc.project(p));
    const taskIds = snap.tasks.filter(t => t.customerId === c.id).map(t => t.id);
    const hist = await db.select().from(s.auditLogs).where(eq(s.auditLogs.entityId, c.id)).orderBy(desc(s.auditLogs.at)).limit(20);
    const taskHist = taskIds.length ? await db.select().from(s.auditLogs).where(and(eq(s.auditLogs.entityType, 'task'), inArray(s.auditLogs.entityId, taskIds))).orderBy(desc(s.auditLogs.at)).limit(20) : [];
    const months = m.lastMonths(6);
    const ents = snap.time.filter(e => e.customerId === c.id);
    const byEmp = new Map();
    ents.forEach(e => byEmp.set(e.employeeId, (byEmp.get(e.employeeId) || 0) + e.hours));
    const name = (id) => snap.byId.emp.get(id ?? '')?.name ?? null;
    // Activity: the latest changes to the customer and its tasks, merged with its latest hour reports.
    const activity = [
        ...[...hist, ...taskHist].sort((a, b) => +b.at - +a.at).slice(0, 6).map(a => ({ date: a.at.toISOString().slice(0, 10), at: a.at.toISOString(), text: `${ACT_HE[a.action] ?? a.action}: ${a.summary ?? ''}`, by: name(a.actorId), kind: 'audit', entityType: a.entityType, entityId: a.entityId })),
        ...ents.filter(e => sc.time(e)).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8).map(e => ({ date: e.date, at: e.date, text: `${m.r1(e.hours)} ש׳ – ${e.description}`, by: name(e.employeeId), kind: 'time', entityType: 'time', entityId: e.id })),
    ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10);
    return {
        customer: redactCustomer(req.user, c), accountManager: snap.byId.emp.get(c.accountManagerId ?? '')?.name,
        profit: fin ? m.customerProfit(snap, c) : null, hoursBank: m.bankUsage(snap, c), hours: m.r1(m.sum(ents, e => e.hours)),
        projects: projs.map(p => redactProject(req.user, { ...p, pm: name(p.pmId), hours: m.r1(m.projectProfit(snap, p).hours), risks: m.projectRisks(snap, p, fin), ...(fin ? { profit: m.projectProfit(snap, p) } : {}) })),
        openTasks: snap.tasks.filter(t => t.customerId === c.id && m.isOpen(t) && sc.task(t)).map(t => taskView(snap, t)),
        hoursByMonth: months.map(mo => ({ month: mo, hours: m.sum(snap.time.filter(e => e.customerId === c.id && e.date.startsWith(mo)), e => e.hours) })),
        revenueByMonth: fin ? months.map(mo => ({ month: mo, amount: m.sum(snap.revenue.filter(r => r.customerId === c.id && r.month === mo), r => r.amount) })) : null,
        hoursByEmployee: [...byEmp].map(([id, hours]) => ({ id, name: name(id), hours: m.r1(hours) })).sort((a, b) => b.hours - a.hours).slice(0, 6),
        history: [...hist, ...taskHist].sort((a, b) => +b.at - +a.at).slice(0, 20),
        activity,
    };
}));
const CUSTOMER_STATUSES = ['פעיל', 'בסיכון', 'לא פעיל', 'פנימי'];
const Num = z.number().min(0).nullish();
const CustomerInput = z.object({ name: z.string().trim().min(2), partnerId: z.string().nullish(), industry: z.string().nullish(), status: z.enum(CUSTOMER_STATUSES).default('פעיל'), accountManagerId: z.string().nullish(), engagementModel: z.string(), sla: z.string().nullish(), products: z.array(z.string()).default([]), notes: z.string().nullish(),
    // the read side's rate / monthly / bank (customer_rates + contracts) and the primary contact (contacts)
    rate: Num, monthly: Num, bank: Num, contact: z.object({ name: z.string().trim(), role: z.string().nullish(), email: z.string().nullish() }).nullish() });
/** Hourly rate, monthly fee and hours bank are money terms: finance, or whoever edits everything. */
const moneyGuard = (u, i) => { if (i.rate !== undefined || i.monthly !== undefined || i.bank !== undefined) assert(can(u, 'finance.read') || can(u, 'ops.write.all'), 'תעריף, הכנסה חודשית ובנק שעות'); };
/** Writes the customer's default rate, its contract terms and its primary contact (the first one). `t` = db or a transaction. */
async function saveCustomerTerms(t, c, i) {
    if (i.rate !== undefined) {
        const [r] = await t.select().from(s.customerRates).where(and(eq(s.customerRates.customerId, c.id), isNull(s.customerRates.activityType)));
        if (!i.rate) { if (r) await t.delete(s.customerRates).where(and(eq(s.customerRates.customerId, c.id), isNull(s.customerRates.activityType))); }
        else if (r) await t.update(s.customerRates).set({ hourlyRate: i.rate }).where(eq(s.customerRates.id, r.id));
        else await t.insert(s.customerRates).values({ id: newId('cr'), customerId: c.id, activityType: null, hourlyRate: i.rate, validFrom: m.today() });
    }
    if (i.monthly !== undefined || i.bank !== undefined) {
        const [k] = await t.select().from(s.contracts).where(eq(s.contracts.customerId, c.id)).limit(1);
        const terms = { ...(i.monthly !== undefined ? { monthlyFee: i.monthly || null } : {}), ...(i.bank !== undefined ? { hoursBank: i.bank || null } : {}) };
        if (k) await t.update(s.contracts).set(terms).where(eq(s.contracts.id, k.id));
        else await t.insert(s.contracts).values({ id: newId('k'), customerId: c.id, kind: c.engagementModel, startDate: m.today(), ...terms });
    }
    if (i.contact !== undefined) {
        const first = (await t.select().from(s.contacts).where(eq(s.contacts.customerId, c.id)))[0];
        const x = i.contact;
        if (!x || !x.name) { if (first) await t.delete(s.contacts).where(eq(s.contacts.id, first.id)); }
        else if (first) await t.update(s.contacts).set({ name: x.name, role: x.role || null, email: x.email || null }).where(eq(s.contacts.id, first.id));
        else await t.insert(s.contacts).values({ id: newId('ct'), customerId: c.id, name: x.name, role: x.role || null, email: x.email || null });
    }
}
const nameTaken = async (name, id) => (await db.select({ id: s.customers.id }).from(s.customers).where(eq(s.customers.name, name))).some(r => r.id !== id);
/** Sales channels / partners (for pick-lists; managed in /settings), with how many customers came through each. */
ops.get('/partners', h(async () => {
    const [ps, cs] = await Promise.all([db.select().from(s.partners).orderBy(s.partners.sortOrder, s.partners.name), db.select({ partnerId: s.customers.partnerId }).from(s.customers)]);
    return ps.map(p => ({ ...p, customers: cs.filter(c => c.partnerId === p.id).length }));
}));
ops.post('/customers', h(async (req) => {
    assert(can(req.user, 'ops.write.all') || can(req.user, 'sales') || can(req.user, 'admin'), 'יצירת לקוח');
    const { rate, monthly, bank, contact, ...i } = body(CustomerInput, req);
    moneyGuard(req.user, { rate, monthly, bank });
    if (await nameTaken(i.name))
        throw new HttpError(409, `כבר יש לקוח בשם "${i.name}"`);
    const def = i.partnerId ? null : (await db.select().from(s.partners).where(eq(s.partners.isDirect, true)))[0];
    const row = { id: newId('c'), ...i, isInternal: i.status === 'פנימי', partnerId: i.partnerId ?? def?.id ?? null };
    await db.insert(s.customers).values(row);
    await saveCustomerTerms(db, row, { rate, monthly, bank, contact });
    await audit(req.user, 'create', 'customer', row.id, row.name, { after: { ...row, rate, monthly, bank, contact } });
    return row;
}));
ops.patch('/customers/:id', h(async (req) => {
    const u = req.user;
    assert(can(u, 'ops.write.all') || can(u, 'sales') || can(u, 'finance.read') || can(u, 'admin'), 'עריכת לקוח');
    const { rate, monthly, bank, contact, ...i } = parsePatch(CustomerInput.partial(), req.body);
    moneyGuard(u, { rate, monthly, bank });
    const id = String(req.params.id);
    const { snap } = await ctx(u);
    const c = snap.byId.cust.get(id);
    if (!c)
        throw notFound('לקוח');
    if (c.isInternal && i.status === 'לא פעיל')
        throw new HttpError(409, 'את הלקוח הפנימי אי אפשר להעביר ל"לא פעיל"');
    if (i.name && await nameTaken(i.name, id))
        throw new HttpError(409, `כבר יש לקוח בשם "${i.name}"`);
    const set = { ...i, ...(i.status !== undefined ? { isInternal: i.status === 'פנימי' } : {}) };
    if (Object.keys(set).length)
        await db.update(s.customers).set({ ...set, updatedAt: new Date() }).where(eq(s.customers.id, id));
    await saveCustomerTerms(db, { ...c, ...i }, { rate, monthly, bank, contact });
    await audit(u, 'update', 'customer', id, Object.keys(req.body).join(', '), { before: c, after: req.body });
    return { id, ...i };
}));
/** Delete a customer card — only when nothing points at it (rule: otherwise 409, set it to "לא פעיל"). The internal customer is never deleted. */
ops.delete('/customers/:id', h(async (req) => {
    assert(can(req.user, 'ops.write.all') || can(req.user, 'admin'), 'מחיקת לקוח');
    const { snap } = await ctx(req.user);
    const c = snap.byId.cust.get(String(req.params.id));
    if (!c)
        throw notFound('לקוח');
    if (c.isInternal)
        throw new HttpError(409, 'את הלקוח הפנימי אי אפשר למחוק');
    const r = (await customerRefs(snap))(c.id);
    if (Object.values(r).some(Boolean))
        throw new HttpError(409, `ללקוח יש ${custRefsText(r)}, ולכן אי אפשר למחוק אותו. במקום זה מסמנים אותו "לא פעיל" – הוא יוסתר מהרשימות וההיסטוריה תישמר.`);
    await db.delete(s.contacts).where(eq(s.contacts.customerId, c.id));
    await db.delete(s.contracts).where(eq(s.contracts.customerId, c.id));
    await db.delete(s.customerRates).where(eq(s.customerRates.customerId, c.id));
    await db.delete(s.customers).where(eq(s.customers.id, c.id));
    await audit(req.user, 'delete', 'customer', c.id, c.name, { before: c });
    return { ok: true };
}));
/* ---------- projects (spec §3) ---------- */
ops.get('/projects', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    return sc.projects().map(p => { const ts = snap.tasks.filter(t => t.projectId === p.id);
        return redactProject(req.user, { ...p, customer: snap.byId.cust.get(p.customerId)?.name, pm: snap.byId.emp.get(p.pmId ?? '')?.name, risks: m.projectRisks(snap, p, fin), hours: m.r1(m.projectProfit(snap, p).hours), taskEstimate: m.r1(m.sum(ts, t => t.estimateHours)), taskActual: m.r1(m.sum(ts, t => m.taskActual(snap, t.id))), ...(fin ? { profit: m.projectProfit(snap, p) } : {}) }); });
}));
ops.get('/projects/:id', h(async (req) => {
    const { snap, sc, fin } = await ctx(req.user);
    const p = snap.byId.proj.get(String(req.params.id));
    if (!p || !sc.project(p))
        throw notFound('פרויקט');
    const byEmp = new Map();
    snap.time.filter(e => e.projectId === p.id).forEach(e => byEmp.set(e.employeeId, (byEmp.get(e.employeeId) || 0) + e.hours));
    return { project: redactProject(req.user, p), customer: snap.byId.cust.get(p.customerId)?.name, pm: snap.byId.emp.get(p.pmId ?? '')?.name ?? null, team: p.team.map(id => ({ id, name: snap.byId.emp.get(id)?.name })), risks: m.projectRisks(snap, p, fin), profit: fin ? m.projectProfit(snap, p) : null, hours: m.projectProfit(snap, p).hours, canEdit: sc.canEditProject(p),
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
/** Delete a project — only when no hours or tasks point at it (otherwise 409: set it to "בוטל"). */
ops.delete('/projects/:id', h(async (req) => {
    assert(can(req.user, 'ops.write.all'), 'מחיקת פרויקט');
    const { snap } = await ctx(req.user);
    const p = snap.byId.proj.get(String(req.params.id));
    if (!p)
        throw notFound('פרויקט');
    const n = (list) => list.filter(x => x.projectId === p.id).length;
    const r = { time: n(snap.time), tasks: n(snap.tasks), revenue: n(snap.revenue) };
    if (r.time || r.tasks || r.revenue)
        throw new HttpError(409, `לפרויקט יש ${heCount([[r.time, 'דיווחי שעות'], [r.tasks, 'משימות'], [r.revenue, 'רישומי הכנסה']])}, ולכן אי אפשר למחוק אותו. במקום זה בוחרים סטטוס "בוטל" ושומרים.`);
    await db.delete(s.resourceAllocations).where(eq(s.resourceAllocations.projectId, p.id));
    await db.delete(s.projects).where(eq(s.projects.id, p.id)); // budget, team and milestones go with it (cascade)
    await audit(req.user, 'delete', 'project', p.id, p.name, { before: p });
    return { ok: true };
}));
/* ---------- tasks (spec §4) ---------- */
ops.get('/tasks', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    return listTasks(req.user, snap, sc, req.query).map(t => taskView(snap, t));
}));
/** The task list's filters (view, customer, project, owner, priority, status, free text) — shared by GET /tasks and /export/tasks.csv. */
function listTasks(u, snap, sc, q) {
    const me = u.employeeId;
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
    if (view === 'done') // most recently finished first (the Kanban's "הושלמה" lane shows the last 12)
        return list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    return list.sort((a, b) => (+m.isLate(b) - +m.isLate(a)) || prio.indexOf(b.priority) - prio.indexOf(a.priority) || String(a.dueDate).localeCompare(String(b.dueDate)));
}
ops.get('/tasks/:id', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const t = snap.byId.task.get(String(req.params.id));
    if (!t || !sc.task(t))
        throw notFound('משימה');
    const [comments, history] = await Promise.all([
        db.select().from(s.taskComments).where(eq(s.taskComments.taskId, t.id)).orderBy(s.taskComments.createdAt),
        db.select().from(s.auditLogs).where(and(eq(s.auditLogs.entityType, 'task'), eq(s.auditLogs.entityId, t.id))).orderBy(desc(s.auditLogs.at)).limit(30),
    ]);
    const ename = (id) => snap.byId.emp.get(id ?? '')?.name;
    return { task: { ...taskView(snap, t), creator: ename(t.creatorId) }, canEdit: sc.canEditTask(t), canDelete: can(req.user, 'ops.write.all') || t.creatorId === req.user.employeeId,
        comments: comments.map(c => ({ ...c, author: ename(c.authorId) })), history: history.map(x => ({ ...x, actor: ename(x.actorId), ...(x.action === 'transfer' ? { to: ename(x.after?.ownerId) } : {}) })),
        subtasks: snap.tasks.filter(x => x.parentId === t.id).map(x => taskView(snap, x)), time: snap.time.filter(e => e.taskId === t.id).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 50).map(e => ({ ...e, employee: ename(e.employeeId) })) };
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
module.exports.listTasks = listTasks;

/* group 1: the customer terms writer, shared with the Excel import (routes/admin.js) */
Object.assign(module.exports, { saveCustomerTerms });
