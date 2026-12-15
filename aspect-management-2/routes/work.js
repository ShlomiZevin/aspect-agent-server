/** Timesheets (spec §5), employees & resources (§6), profitability (§7), audit, exports. */
const { Router } = require('express');
const { z } = require('zod');
const { eq, desc } = require('drizzle-orm');
const { db } = require('../db/client');
const s = require('../db/schema');
const { h, parsePatch, body, notFound, toCsv, HttpError } = require('../http');
const { assert, can, redactEmployee } = require('../auth/rbac');
const m = require('../services/metrics');
const { logTime, decideTime, TimePatch, hoursBetween } = require('../services/actions');
const { audit } = require('../audit');
const { ctx, taskView } = require('./ops');
const work = Router();
/* ---------- time entries ---------- */
work.get('/time', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const q = req.query;
    let l = sc.timeEntries();
    if (q.employeeId)
        l = l.filter(e => e.employeeId === (q.employeeId === 'me' ? req.user.employeeId : q.employeeId));
    if (q.from)
        l = l.filter(e => e.date >= q.from);
    if (q.to)
        l = l.filter(e => e.date <= q.to);
    if (q.status)
        l = l.filter(e => e.status === q.status);
    if (q.projectId)
        l = l.filter(e => e.projectId === q.projectId);
    return l.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 2000).map(e => ({ ...e, employee: snap.byId.emp.get(e.employeeId)?.name, customer: snap.byId.cust.get(e.customerId)?.name, project: snap.byId.proj.get(e.projectId ?? '')?.name, task: snap.byId.task.get(e.taskId ?? '')?.title, locked: snap.locked.has(e.date.slice(0, 7)) }));
}));
work.post('/time', h(async (req) => logTime(req.user, req.body)));
work.patch('/time/:id', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const e = snap.time.find(x => x.id === String(req.params.id));
    if (!e)
        throw notFound('דיווח');
    assert(e.employeeId === req.user.employeeId || sc.canApproveTime(e), 'עריכת דיווח');
    if (snap.locked.has(e.date.slice(0, 7)) && !can(req.user, 'time.lock'))
        throw new HttpError(409, 'התקופה נעולה');
    const i = parsePatch(TimePatch, req.body);
    if (i.startTime && i.endTime)
        i.hours = hoursBetween(i.startTime, i.endTime);
    await db.update(s.timeEntries).set({ ...i, status: 'pending', updatedAt: new Date() }).where(eq(s.timeEntries.id, e.id));
    await audit(req.user, 'update', 'time_entry', e.id, e.description, { before: e, after: i });
    return { ok: true };
}));
work.delete('/time/:id', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const e = snap.time.find(x => x.id === String(req.params.id));
    if (!e)
        throw notFound('דיווח');
    assert(e.employeeId === req.user.employeeId || sc.canApproveTime(e), 'מחיקת דיווח');
    if (snap.locked.has(e.date.slice(0, 7)))
        throw new HttpError(409, 'התקופה נעולה');
    await db.delete(s.timeEntries).where(eq(s.timeEntries.id, e.id));
    await audit(req.user, 'delete', 'time_entry', e.id, e.description, { before: e });
    return { ok: true };
}));
work.post('/time/decide', h(async (req) => { const i = body(z.object({ ids: z.array(z.string()).min(1), decision: z.enum(['approved', 'rejected']), note: z.string().optional() }), req); return decideTime(req.user, i.ids, i.decision, i.note); }));
work.get('/time/controls', h(async (req) => {
    assert(can(req.user, 'time.approve'), 'בקרת דיווחים');
    const { snap, sc } = await ctx(req.user);
    const ents = sc.timeEntries();
    return {
        week: m.lastWeek(), compliance: m.compliance(snap, sc.employees()),
        duplicates: m.duplicates(ents).map(([a, b]) => ({ original: a, duplicate: b, employee: snap.byId.emp.get(a.employeeId)?.name })),
        longDays: m.longDays(ents).map(x => ({ ...x, employee: snap.byId.emp.get(x.employeeId)?.name })),
        overEstimate: sc.tasks().filter(t => t.estimateHours && m.taskActual(snap, t.id) > t.estimateHours * 1.1).map(t => taskView(snap, t)),
        pending: ents.filter(e => e.status === 'pending' && sc.canApproveTime(e)).length,
        locked: [...snap.locked].sort(),
    };
}));
work.get('/time/report', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const q = req.query;
    const month = q.month || m.today().slice(0, 7);
    const group = q.groupBy || 'customer';
    const ents = sc.timeEntries().filter(e => e.date.startsWith(month));
    const key = { customer: e => snap.byId.cust.get(e.customerId)?.name ?? '—', partner: e => snap.byId.cust.get(e.customerId)?.partner ?? 'פנימי', project: e => snap.byId.proj.get(e.projectId)?.name ?? '(ללא פרויקט)', employee: e => snap.byId.emp.get(e.employeeId)?.name ?? '—', task: e => snap.byId.task.get(e.taskId)?.title ?? '(ללא משימה)', type: e => e.activityType };
    const g = new Map();
    ents.forEach(e => { const k = (key[group] ?? key.customer)(e); const v = g.get(k) ?? { billable: 0, nonBillable: 0 }; if (e.billable)
        v.billable += e.hours;
    else
        v.nonBillable += e.hours; g.set(k, v); });
    return { month, groupBy: group, total: m.sum(ents, e => e.hours), billable: m.sum(ents.filter(e => e.billable), e => e.hours), pending: m.sum(ents.filter(e => e.status === 'pending'), e => e.hours), rows: [...g].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.billable + b.nonBillable - a.billable - a.nonBillable) };
}));
/** Client billing report: approved billable hours × customer rate (spec §5 "הפקת דוחות חיוב"). */
work.get('/time/billing.csv', h(async (req, res) => {
    assert(can(req.user, 'finance.read'), 'דוח חיוב');
    const { snap } = await ctx(req.user);
    const month = String(req.query.month || m.today().slice(0, 7));
    const ents = snap.time.filter(e => e.date.startsWith(month) && e.billable && e.status === 'approved');
    const rows = snap.customers.filter(c => !c.isInternal).map(c => { const hrs = m.sum(ents.filter(e => e.customerId === c.id), e => e.hours); return [c.name, c.engagementModel, hrs, c.rate, ['בנק שעות', 'פרויקט'].includes(c.engagementModel) ? hrs * c.rate : 0]; }).filter(r => Number(r[2]) > 0);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="billing-${month}.csv"`);
    res.send(toCsv([['לקוח', 'מודל', 'שעות מאושרות לחיוב', 'תעריף', 'סכום לחיוב'], ...rows]));
}));
work.get('/time/banks', h(async (req) => { const { snap, sc } = await ctx(req.user); return sc.customers().filter(c => c.bank).map(c => ({ id: c.id, name: c.name, ...m.bankUsage(snap, c) })); }));
work.post('/time/locks/:month', h(async (req) => { assert(can(req.user, 'time.lock'), 'נעילת תקופה'); const month = String(req.params.month); await db.insert(s.periodLocks).values({ month, lockedBy: req.user.employeeId }).onConflictDoNothing(); await audit(req.user, 'lock', 'period', month, `נעילת ${month}`); return { ok: true }; }));
work.delete('/time/locks/:month', h(async (req) => { assert(can(req.user, 'time.lock'), 'פתיחת תקופה'); const month = String(req.params.month); await db.delete(s.periodLocks).where(eq(s.periodLocks.month, month)); await audit(req.user, 'unlock', 'period', month, `פתיחה לתיקון ${month}`); return { ok: true }; }));
/** Pick-lists for the quick report screen: names only, no financial data. */
work.get('/report/options', h(async (req) => {
    assert(can(req.user, 'report'), 'דיווח שעות');
    const { snap } = await ctx(req.user);
    const me = req.user.employeeId;
    const active = snap.projects.filter(p => !['הושלם', 'בוטל'].includes(p.status));
    const mine = new Set(active.filter(p => p.pmId === me || p.team.includes(me)).map(p => p.id));
    return {
        customers: snap.customers.filter(c => c.status !== 'לא פעיל').map(c => ({ id: c.id, name: c.name, internal: c.isInternal, mine: active.some(p => p.customerId === c.id && mine.has(p.id)) })),
        projects: active.map(p => ({ id: p.id, name: p.name, customerId: p.customerId, mine: mine.has(p.id) })),
        tasks: snap.tasks.filter(t => t.status !== 'הושלמה' && (t.ownerId === me || t.participants.includes(me) || (t.projectId && mine.has(t.projectId)))).map(t => ({ id: t.id, num: t.num, title: t.title, projectId: t.projectId, customerId: t.customerId, category: t.category, billable: t.billable, mine: t.ownerId === me })),
        locked: [...snap.locked],
    };
}));
/* ---------- employees & resources ---------- */
/* Names only, for every "who" picker (account manager, task owner, project manager). Anyone signed in
   may pick any active colleague; nothing else about them is shown. /employees stays scoped. */
work.get('/employees/names', h(async (req) => {
    const { snap } = await ctx(req.user);
    return snap.employees.filter(e => e.active !== false).map(e => ({ id: e.id, name: e.name })).sort((a, b) => a.name.localeCompare(b.name, 'he'));
}));
work.get('/employees', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const prev = m.lastMonths(2)[0];
    return sc.employees().map(e => redactEmployee(req.user, { ...e, manager: snap.byId.emp.get(e.managerId ?? '')?.name, openTasks: snap.tasks.filter(t => t.ownerId === e.id && m.isOpen(t)).length, lastMonth: m.employeeMonth(snap, e, prev), load: m.employeeLoad(snap, e, 4) }));
}));
work.get('/employees/:id', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const e = snap.byId.emp.get(String(req.params.id));
    if (!e || !sc.employee(e))
        throw notFound('עובד');
    const done = snap.tasks.filter(t => t.ownerId === e.id && !m.isOpen(t));
    return { employee: redactEmployee(req.user, e), load: m.employeeLoad(snap, e, 6), months: m.lastMonths(4).map(mo => ({ month: mo, ...m.employeeMonth(snap, e, mo) })), openTasks: snap.tasks.filter(t => t.ownerId === e.id && m.isOpen(t)).map(t => taskView(snap, t)), onTimeRate: done.length ? done.filter(t => !t.dueDate || t.updatedAt.toISOString().slice(0, 10) <= t.dueDate).length / done.length : null, absences: snap.absences.filter(a => a.employeeId === e.id && a.endDate >= m.today()) };
}));
/** Allocation recommendations: unassigned / overloaded tasks → best-fit employees by skills and free capacity. */
work.get('/resources/recommendations', h(async (req) => {
    assert(can(req.user, 'people.read'), 'המלצות הקצאה');
    const { snap, sc } = await ctx(req.user);
    const need = { AI: ['LLM', 'AI', 'Python'], BI: ['SQL', 'Qlik Sense', 'ETL'], 'פיתוח': ['React', 'Node', 'Python'], 'תמיכה': ['תמיכה', 'הטמעה'] };
    return sc.tasks().filter(t => m.isOpen(t) && (!t.ownerId || m.employeeLoad(snap, snap.byId.emp.get(t.ownerId), 1)[0].ratio > 1.15)).map(t => ({
        task: taskView(snap, t),
        candidates: snap.employees.filter(e => ['emp', 'pm'].includes(e.role) && e.id !== t.ownerId).map(e => { const w = m.employeeLoad(snap, e, 2)[0]; return { id: e.id, name: e.name, free: Math.max(0, w.capacity - w.planned), skillFit: e.skills.filter(x => (need[t.category ?? ''] ?? []).includes(x)).length }; }).sort((a, b) => b.skillFit - a.skillFit || b.free - a.free).slice(0, 3),
    }));
}));
/* ---------- profitability (spec §7) ---------- */
work.get('/finance/profitability', h(async (req) => {
    assert(can(req.user, 'finance.read'), 'נתונים פיננסיים');
    const { snap } = await ctx(req.user);
    const ext = snap.time.filter(e => !snap.byId.cust.get(e.customerId)?.isInternal);
    const revenue = m.sum(snap.revenue, r => r.amount), cost = m.sum(ext, e => e.hours * (snap.byId.emp.get(e.employeeId)?.cost ?? 0));
    return {
        method: 'עלות עבודה = שעות × עלות שעה; רווח גולמי = הכנסות − עלות עבודה − עלויות ישירות; שיעור = רווח ÷ הכנסות',
        totals: { revenue, labourCost: cost, grossProfit: revenue - cost, margin: revenue ? (revenue - cost) / revenue : null, mrr: m.mrr(snap), arr: m.mrr(snap) * 12, avgRevenuePerBillableHour: revenue / Math.max(1, m.sum(ext.filter(e => e.billable), e => e.hours)), unbilledCustomerHours: m.sum(ext.filter(e => !e.billable), e => e.hours) },
        projects: snap.projects.filter(p => !snap.byId.cust.get(p.customerId)?.isInternal).map(p => ({ id: p.id, name: p.name, customer: snap.byId.cust.get(p.customerId)?.name, hoursBudget: p.hoursBudget, ...m.projectProfit(snap, p) })),
        customers: snap.customers.filter(c => !c.isInternal).map(c => ({ id: c.id, name: c.name, partner: c.partner, model: c.engagementModel, ...m.customerProfit(snap, c) })),
        byPartner: [...new Set(snap.customers.filter(c => !c.isInternal).map(c => c.partner ?? '—'))].map(name => { const cs = snap.customers.filter(c => !c.isInternal && (c.partner ?? '—') === name).map(c => m.customerProfit(snap, c)); const revenue = m.sum(cs, x => x.revenue), cost = m.sum(cs, x => x.cost); return { name, customers: cs.length, revenue, cost, grossProfit: revenue - cost, margin: revenue ? (revenue - cost) / revenue : null, hours: m.sum(cs, x => x.hours) }; }),
    };
}));
work.post('/finance/revenue', h(async (req) => {
    assert(can(req.user, 'finance.read'), 'רישום הכנסה');
    const i = body(z.object({ customerId: z.string(), projectId: z.string().nullish(), month: z.string().regex(/^\d{4}-\d{2}$/), amount: z.number(), kind: z.string() }), req);
    const id = `r_${Date.now()}`;
    await db.insert(s.revenueRecords).values({ id, ...i });
    await audit(req.user, 'create', 'revenue', id, `${i.month} ${i.amount}`);
    return { id };
}));
/* ---------- audit & export ---------- */
work.get('/audit', h(async (req) => {
    assert(can(req.user, 'audit.read'), 'יומן פעולות');
    return db.select().from(s.auditLogs).orderBy(desc(s.auditLogs.at)).limit(Math.min(1000, Number(req.query.limit || 300)));
}));
work.get('/export/:entity.csv', h(async (req, res) => {
    const { snap, sc, fin } = await ctx(req.user);
    const ent = String(req.params.entity);
    const sheets = {
        tasks: () => [['מספר', 'כותרת', 'לקוח', 'פרויקט', 'אחראי', 'עדיפות', 'סטטוס', 'יעד', 'הערכה', 'בפועל'], ...sc.tasks().map(t => { const v = taskView(snap, t); return [t.num, t.title, v.customer, v.project, v.owner, t.priority, t.status, t.dueDate, t.estimateHours, v.actualHours]; })],
        time: () => [['תאריך', 'עובד', 'לקוח', 'פרויקט', 'שעות', 'סוג', 'תיאור', 'לחיוב', 'סטטוס'], ...sc.timeEntries().map(e => [e.date, snap.byId.emp.get(e.employeeId)?.name, snap.byId.cust.get(e.customerId)?.name, snap.byId.proj.get(e.projectId ?? '')?.name, e.hours, e.activityType, e.description, e.billable ? 'כן' : 'לא', e.status])],
        customers: () => [['לקוח', 'תחום', 'סטטוס', 'מודל', 'שעות', ...(fin ? ['הכנסות', 'רווח גולמי'] : [])], ...sc.customers().map(c => { const p = m.customerProfit(snap, c); return [c.name, c.industry, c.status, c.engagementModel, p.hours, ...(fin ? [p.revenue, Math.round(p.grossProfit)] : [])]; })],
        projects: () => [['פרויקט', 'לקוח', 'סטטוס', 'התקדמות', 'שעות', 'תקציב שעות'], ...sc.projects().map(p => [p.name, snap.byId.cust.get(p.customerId)?.name, p.status, p.progress, m.projectProfit(snap, p).hours, p.hoursBudget])],
    };
    if (!sheets[ent])
        throw notFound('ייצוא');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${ent}.csv"`);
    res.send(toCsv(sheets[ent]()));
}));

module.exports = { work };
