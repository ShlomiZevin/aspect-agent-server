/** Timesheets (spec §5), employees & resources (§6), profitability (§7), audit, exports. */
const { Router } = require('express');
const { z } = require('zod');
const { eq, desc } = require('drizzle-orm');
const { db } = require('../db/client');
const s = require('../db/schema');
const { h, parsePatch, body, notFound, toCsv, HttpError } = require('../http');
const { assert, can, redactEmployee } = require('../auth/rbac');
const m = require('../services/metrics');
const { logTime, decideTime, TimePatch, hoursBetween, remindTime } = require('../services/actions');
const { audit } = require('../audit');
const { ctx, taskView, listTasks } = require('./ops');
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
    if (i.employeeId !== undefined && i.employeeId !== e.employeeId)
        assert(sc.canLogFor(i.employeeId), 'דיווח שעות עבור עובד אחר');
    if (i.date && snap.locked.has(i.date.slice(0, 7)) && !can(req.user, 'time.lock'))
        throw new HttpError(409, 'התקופה נעולה');
    if (i.startTime && i.endTime)
        i.hours = hoursBetween(i.startTime, i.endTime);
    await db.update(s.timeEntries).set({ ...i, status: 'pending', updatedAt: new Date() }).where(eq(s.timeEntries.id, e.id));
    await audit(req.user, 'update', 'time_entry', e.id, e.description, { before: e, after: i });
    const emp = i.employeeId ?? e.employeeId, day = i.date ?? e.date;
    const dayTotal = m.sum(snap.time.filter(x => x.id !== e.id && x.employeeId === emp && x.date === day), x => x.hours) + (i.hours ?? e.hours);
    return { ok: true, warning: dayTotal > 12 ? `סה״כ ${m.r1(dayTotal)} שעות ביום זה – חריג` : undefined };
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
/** Reminder to employees who did not complete a week's report (default: last week, all missing). Body {employeeIds?, weekStart?} → {sent, names, employeeIds, week, skipped}. */
work.post('/time/remind', h(async (req) => remindTime(req.user, req.body)));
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
    const all = sc.timeEntries();
    const trend = [3, 2, 1, 0].map(k => { const [y, mo] = month.split('-').map(Number); const d = new Date(Date.UTC(y, mo - 1 - k, 1)); const x = d.toISOString().slice(0, 7); const es = all.filter(e => e.date.startsWith(x)); return { month: x, billable: m.sum(es.filter(e => e.billable), e => e.hours), nonBillable: m.sum(es.filter(e => !e.billable), e => e.hours) }; });
    return { month, groupBy: group, total: m.sum(ents, e => e.hours), billable: m.sum(ents.filter(e => e.billable), e => e.hours), nonBillable: m.sum(ents.filter(e => !e.billable), e => e.hours), pending: m.sum(ents.filter(e => e.status === 'pending'), e => e.hours), rows: [...g].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.billable + b.nonBillable - a.billable - a.nonBillable), trend };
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
work.get('/time/banks', h(async (req) => {
    assert(can(req.user, 'ops.read.all') || can(req.user, 'time.approve'), 'בנקי שעות');
    const { snap, sc } = await ctx(req.user);
    const months = Math.max(1, Number(m.today().slice(5, 7)));
    return sc.customers().filter(c => c.bank).map(c => { const b = m.bankUsage(snap, c); return { id: c.id, name: c.name, ...b, remaining: b.bank - b.used, monthly: b.used / months }; });
}));
work.post('/time/locks/:month', h(async (req) => { assert(can(req.user, 'time.lock'), 'נעילת תקופה'); const month = String(req.params.month); await db.insert(s.periodLocks).values({ month, lockedBy: req.user.employeeId }).onConflictDoNothing(); await audit(req.user, 'lock', 'period', month, `נעילת ${month}`); return { ok: true }; }));
work.delete('/time/locks/:month', h(async (req) => { assert(can(req.user, 'time.lock'), 'פתיחת תקופה'); const month = String(req.params.month); await db.delete(s.periodLocks).where(eq(s.periodLocks.month, month)); await audit(req.user, 'unlock', 'period', month, `פתיחה לתיקון ${month}`); return { ok: true }; }));
/** Pick-lists for the quick report screen: names only, no financial data. */
/** Pick-lists for the quick report screen: names only, no financial data. ?employeeId= (approvers) answers for that employee. */
work.get('/report/options', h(async (req) => {
    assert(can(req.user, 'report') || can(req.user, 'time.approve'), 'דיווח שעות');
    const { snap, sc } = await ctx(req.user);
    const me = req.query.employeeId && req.query.employeeId !== 'me' ? String(req.query.employeeId) : req.user.employeeId;
    const emp = snap.byId.emp.get(me);
    if (!emp)
        throw notFound('עובד');
    assert(sc.canLogFor(me), 'דיווח שעות עבור עובד אחר');
    const active = snap.projects.filter(p => !['הושלם', 'בוטל'].includes(p.status));
    const activeIds = new Set(active.map(p => p.id));
    const mine = new Set(active.filter(p => p.pmId === me || p.team.includes(me)).map(p => p.id));
    const liveCust = new Set(snap.customers.filter(c => c.status !== 'לא פעיל').map(c => c.id));
    const open = snap.tasks.filter(t => t.status !== 'הושלמה');
    /* the last 4 different customer / project / task combinations this employee reported (not internal) */
    const recent = [];
    for (const e of [...snap.time].filter(x => x.employeeId === me && liveCust.has(x.customerId) && !snap.byId.cust.get(x.customerId)?.isInternal).sort((x, y) => y.date.localeCompare(x.date) || String(y.endTime ?? '').localeCompare(String(x.endTime ?? '')))) {
        if (recent.length >= 4)
            break;
        /* a finished project / task is not offered again: the chip fills only what can still be reported */
        const t0 = e.taskId ? snap.byId.task.get(e.taskId) : undefined, t = t0 && t0.status !== 'הושלמה' ? t0 : undefined;
        const projectId = e.projectId && activeIds.has(e.projectId) ? e.projectId : null;
        const k = [e.customerId, projectId, t?.id].join('|');
        if (recent.some(r => r.k === k))
            continue;
        recent.push({ k, customerId: e.customerId, projectId, taskId: t?.id ?? null, activityType: e.activityType, billable: e.billable, customer: snap.byId.cust.get(e.customerId)?.name, project: projectId ? snap.byId.proj.get(projectId)?.name : null, task: t?.title ?? null });
    }
    return {
        employee: { id: emp.id, name: emp.name, hoursPerWeek: emp.hoursPerWeek },
        employees: can(req.user, 'time.approve') ? snap.employees.filter(e => e.active !== false && sc.canLogFor(e.id)).map(e => ({ id: e.id, name: e.name })).sort((x, y) => x.name.localeCompare(y.name, 'he')) : [{ id: emp.id, name: emp.name }],
        customers: snap.customers.filter(c => c.status !== 'לא פעיל').map(c => ({ id: c.id, name: c.name, internal: c.isInternal, mine: active.some(p => p.customerId === c.id && mine.has(p.id)) })),
        projects: active.map(p => ({ id: p.id, name: p.name, customerId: p.customerId, mine: mine.has(p.id) })),
        /* every open task of an active project, and a customer's open tasks that have no project */
        tasks: open.filter(t => t.projectId ? activeIds.has(t.projectId) : !!t.customerId).map(t => ({ id: t.id, num: t.num, title: t.title, projectId: t.projectId, customerId: t.customerId, category: t.category, billable: t.billable, mine: t.ownerId === me })),
        recent: recent.map(({ k, ...r }) => r),
        locked: [...snap.locked],
    };
}));
/** One employee's week (default: me, this week): weekly target and total, for "סה״כ X / Y". ?employeeId=&date=YYYY-MM-DD */
work.get('/me/week', h(async (req) => {
    const { snap, sc } = await ctx(req.user);
    const id = req.query.employeeId && req.query.employeeId !== 'me' ? String(req.query.employeeId) : req.user.employeeId;
    const emp = snap.byId.emp.get(id);
    if (!emp)
        throw notFound('עובד');
    assert(sc.canLogFor(id), 'נתוני שעות של עובד אחר');
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date ?? '')) ? String(req.query.date) : m.today();
    const ws = m.weekStart(day), we = m.addDays(ws, 6);
    const ents = snap.time.filter(e => e.employeeId === id && e.date >= ws && e.date <= we);
    return { employeeId: id, name: emp.name, hoursPerWeek: emp.hoursPerWeek, weekStart: ws, weekEnd: we, hours: m.sum(ents, e => e.hours), day, dayHours: m.sum(ents.filter(e => e.date === day), e => e.hours), locked: [...snap.locked].sort() };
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
    const months = m.lastMonths(4), byC = new Map();
    snap.time.filter(x => x.employeeId === e.id && x.date >= months[0] + '-01').forEach(x => byC.set(x.customerId, (byC.get(x.customerId) || 0) + x.hours));
    return { manager: snap.byId.emp.get(e.managerId ?? '')?.name ?? null, doneTasks: done.length, byCustomer: [...byC].map(([id, hours]) => ({ customerId: id, name: snap.byId.cust.get(id)?.name ?? '—', hours })).sort((a, b) => b.hours - a.hours),
        employee: redactEmployee(req.user, e), load: m.employeeLoad(snap, e, 6), months: m.lastMonths(4).map(mo => ({ month: mo, ...m.employeeMonth(snap, e, mo) })), openTasks: snap.tasks.filter(t => t.ownerId === e.id && m.isOpen(t)).map(t => taskView(snap, t)), onTimeRate: done.length ? done.filter(t => !t.dueDate || t.updatedAt.toISOString().slice(0, 10) <= t.dueDate).length / done.length : null, absences: snap.absences.filter(a => a.employeeId === e.id && a.endDate >= m.today()) };
}));
/** Allocation recommendations: unassigned / overloaded tasks → best-fit employees by skills and free capacity. */
work.get('/resources/recommendations', h(async (req) => {
    assert(can(req.user, 'people.read'), 'המלצות הקצאה');
    const { snap, sc } = await ctx(req.user);
    const need = { AI: ['LLM', 'AI', 'Python'], BI: ['SQL', 'Qlik Sense', 'ETL'], 'פיתוח': ['React', 'Node', 'Python'], 'תמיכה': ['תמיכה', 'הטמעה'], 'תחזוקה': ['תמיכה', 'SQL'], 'הדרכה': ['הטמעה', 'תמיכה'] };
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
    const int = snap.time.filter(e => snap.byId.cust.get(e.customerId)?.isInternal);
    const costOf = (e) => e.hours * (snap.byId.emp.get(e.employeeId)?.cost ?? 0);
    const revenue = m.sum(snap.revenue, r => r.amount), cost = m.sum(ext, costOf), internalCost = m.sum(int, costOf);
    /* unbilled customer hours × that customer's own hourly rate; a customer with no rate adds nothing */
    const unbilled = ext.filter(e => !e.billable);
    const rateOf = (e) => snap.byId.cust.get(e.customerId)?.rate || 0;
    const months = [...new Set([...snap.revenue.map(r => r.month), ...snap.time.map(e => e.date.slice(0, 7))])].sort();
    const partnerRows = await db.select().from(s.partners).orderBy(s.partners.sortOrder);
    const custs = snap.customers.filter(c => !c.isInternal);
    const partnerNames = [...partnerRows.map(p => p.name), ...(custs.some(c => !c.partner || !partnerRows.some(p => p.name === c.partner)) ? ['—'] : [])];
    return {
        method: 'עלות עבודה = שעות × עלות שעה; רווח גולמי = הכנסות − עלות עבודה − עלויות ישירות; שיעור = רווח ÷ הכנסות',
        period: { from: months[0] ?? null, to: months[months.length - 1] ?? null },
        totals: { revenue, labourCost: cost, internalLabourCost: internalCost, grossProfit: revenue - cost, margin: revenue ? (revenue - cost) / revenue : null, mrr: m.mrr(snap), arr: m.mrr(snap) * 12, avgRevenuePerBillableHour: revenue / Math.max(1, m.sum(ext.filter(e => e.billable), e => e.hours)), avgCostPerHour: (cost + internalCost) / Math.max(1, m.sum(snap.time, e => e.hours)), unbilledCustomerHours: m.sum(unbilled, e => e.hours), unbilledPotential: m.sum(unbilled, e => e.hours * rateOf(e)), unbilledHoursWithoutRate: m.sum(unbilled.filter(e => !rateOf(e)), e => e.hours) },
        projects: snap.projects.filter(p => !snap.byId.cust.get(p.customerId)?.isInternal).map(p => ({ id: p.id, name: p.name, customer: snap.byId.cust.get(p.customerId)?.name, hoursBudget: p.hoursBudget, ...m.projectProfit(snap, p) })),
        customers: custs.map(c => ({ id: c.id, name: c.name, partner: c.partner, model: c.engagementModel, monthly: c.monthly, ...m.customerProfit(snap, c) })).sort((a, b) => b.revenue - a.revenue),
        /* every configured partner (zeros when it has no customers); '—' for customers without one */
        byPartner: partnerNames.map(name => { const cs = custs.filter(c => (name === '—' ? !c.partner || !partnerRows.some(p => p.name === c.partner) : c.partner === name)).map(c => m.customerProfit(snap, c)); const revenue = m.sum(cs, x => x.revenue), cost = m.sum(cs, x => x.cost); return { name, customers: cs.length, revenue, cost, grossProfit: revenue - cost, margin: revenue ? (revenue - cost) / revenue : null, hours: m.sum(cs, x => x.hours) }; }),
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
        tasks: () => [['מספר', 'כותרת', 'לקוח', 'פרויקט', 'אחראי', 'עדיפות', 'סטטוס', 'יעד', 'הערכה', 'בפועל'], ...(Object.keys(req.query).length ? listTasks(req.user, snap, sc, req.query) : sc.tasks()).map(t => { const v = taskView(snap, t); return [t.num, t.title, v.customer, v.project, v.owner, t.priority, t.status, t.dueDate, t.estimateHours, v.actualHours]; })],
        time: () => [['תאריך', 'עובד', 'לקוח', 'פרויקט', 'משימה', 'שעות', 'סוג', 'תיאור', 'לחיוב', 'סטטוס'], ...sc.timeEntries().filter(e => !req.query.month || e.date.startsWith(String(req.query.month))).sort((a, b) => a.date.localeCompare(b.date)).map(e => [e.date, snap.byId.emp.get(e.employeeId)?.name, snap.byId.cust.get(e.customerId)?.name, snap.byId.proj.get(e.projectId ?? '')?.name, snap.byId.task.get(e.taskId ?? '')?.title, e.hours, e.activityType, e.description, e.billable ? 'כן' : 'לא', e.status])],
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
