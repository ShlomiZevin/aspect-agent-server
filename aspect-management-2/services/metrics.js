const { config } = require('../config');
const today = () => config.today();
const pd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = pd(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const daysBetween = (a, b) => Math.round((pd(b).getTime() - pd(a).getTime()) / 864e5);
const weekStart = (s) => addDays(s, -pd(s).getUTCDay()); // Sunday
const sum = (a, f) => a.reduce((t, x) => t + (f(x) || 0), 0);
const r1 = (n) => Math.round(n * 10) / 10;
const monthRange = (m) => { const s = m + '-01'; const d = pd(s); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return [s, iso(d)]; };
const lastMonths = (n) => { const out = []; const d = pd(today().slice(0, 7) + '-01'); for (let i = n - 1; i >= 0; i--) {
    const x = new Date(d);
    x.setUTCMonth(d.getUTCMonth() - i);
    out.push(iso(x).slice(0, 7));
} return out; };
const workdays = (from, to) => { let n = 0; for (let d = from; d <= to; d = addDays(d, 1))
    if (pd(d).getUTCDay() <= 4)
        n++; return n; }; // Sun–Thu
const DONE = 'הושלמה';
const isLate = (t) => t.status !== DONE && !!t.dueDate && t.dueDate < today();
const isOpen = (t) => t.status !== DONE;
const costOf = (s, e) => e.hours * (s.byId.emp.get(e.employeeId)?.cost ?? 0);
function taskActual(s, taskId) { return sum(s.time.filter(e => e.taskId === taskId), e => e.hours); }
function projectProfit(s, p) {
    const ents = s.time.filter(e => e.projectId === p.id);
    const revenue = sum(s.revenue.filter(r => r.projectId === p.id), r => r.amount);
    const labour = sum(ents, e => costOf(s, e));
    const cost = labour + (p.directCosts || 0);
    return { revenue, labour, cost, grossProfit: revenue - cost, margin: revenue ? (revenue - cost) / revenue : null, hours: sum(ents, e => e.hours), billableHours: sum(ents.filter(e => e.billable), e => e.hours) };
}
function customerProfit(s, c) {
    const ents = s.time.filter(e => e.customerId === c.id);
    const revenue = sum(s.revenue.filter(r => r.customerId === c.id), r => r.amount);
    const direct = sum(s.projects.filter(p => p.customerId === c.id), p => p.directCosts || 0);
    const cost = sum(ents, e => costOf(s, e)) + direct;
    return { revenue, cost, grossProfit: revenue - cost, margin: revenue ? (revenue - cost) / revenue : null, hours: sum(ents, e => e.hours) };
}
function bankUsage(s, c) {
    if (!c.bank)
        return null;
    const used = sum(s.time.filter(e => e.customerId === c.id && e.billable && e.date >= today().slice(0, 4) + '-01-01'), e => e.hours);
    return { bank: c.bank, used, ratio: used / c.bank };
}
const mrr = (s) => sum(s.customers.filter(c => ['ריטיינר', 'SaaS'].includes(c.engagementModel) && c.status !== 'לא פעיל'), c => c.monthly);
function projectRisks(s, p, withMoney) {
    const r = [];
    if (['הושלם', 'בוטל', 'מוקפא'].includes(p.status))
        return r;
    const pr = projectProfit(s, p);
    if (p.hoursBudget && pr.hours > p.hoursBudget)
        r.push(`חריגה מתקציב שעות (${r1(pr.hours)}/${p.hoursBudget})`);
    else if (p.hoursBudget && pr.hours / p.hoursBudget > p.progress / 100 + 0.15)
        r.push(`ניצול שעות ${Math.round(pr.hours / p.hoursBudget * 100)}% מול התקדמות ${p.progress}%`);
    const late = s.tasks.filter(t => t.projectId === p.id && isLate(t)).length;
    if (late)
        r.push(`${late} משימות באיחור`);
    if (p.endDate && p.endDate < today())
        r.push('עבר תאריך היעד');
    const m = p.milestones.find(x => !x.done && x.dueDate < today());
    if (m)
        r.push(`אבן דרך באיחור: ${m.name}`);
    if (withMoney && p.price && pr.revenue && pr.margin != null && pr.margin < 0.15)
        r.push(`רווחיות נמוכה (${Math.round(pr.margin * 100)}%)`);
    if (withMoney && p.costBudget && pr.labour > p.costBudget * 0.9)
        r.push('עלות עבודה קרובה לתקציב');
    return r;
}
function employeeMonth(s, e, month) {
    const [from, to0] = monthRange(month);
    const to = to0 > today() ? today() : to0;
    const ents = s.time.filter(x => x.employeeId === e.id && x.date >= from && x.date <= to);
    const capacity = workdays(from, to) * e.hoursPerWeek / 5;
    const hours = sum(ents, x => x.hours), billable = sum(ents.filter(x => x.billable), x => x.hours);
    return { hours, billable, capacity, utilization: capacity ? hours / capacity : 0, billableRatio: hours ? billable / hours : 0 };
}
/** Planned load: remaining estimate of open tasks spread until due date, vs capacity minus absences. */
function employeeLoad(s, e, weeks = 4) {
    const ws0 = weekStart(today());
    const out = Array.from({ length: weeks }, (_, i) => {
        const ws = addDays(ws0, 7 * i), we = addDays(ws, 6);
        const absDays = sum(s.absences.filter(a => a.employeeId === e.id && a.startDate <= we && a.endDate >= ws), a => Math.min(5, workdays(a.startDate > ws ? a.startDate : ws, a.endDate < we ? a.endDate : we)));
        return { weekStart: ws, capacity: e.hoursPerWeek * (5 - absDays) / 5, planned: 0 };
    });
    for (const t of s.tasks.filter(t => t.ownerId === e.id && isOpen(t))) {
        const est = t.estimateHours || 0;
        const remaining = Math.max(0, Math.min(est, Math.max(est * (1 - t.percent / 100), est - taskActual(s, t.id))));
        const due = t.dueDate && t.dueDate > today() ? t.dueDate : today();
        const idx = Math.min(weeks - 1, Math.floor(daysBetween(ws0, due) / 7));
        for (let i = 0; i <= idx; i++)
            out[i].planned += remaining / (idx + 1);
    }
    return out.map(w => ({ ...w, ratio: w.capacity ? w.planned / w.capacity : 0 }));
}
const lastWeek = () => { const ws = addDays(weekStart(today()), -7); return [ws, addDays(ws, 4)]; };
function compliance(s, employees, ws = lastWeek()[0]) {
    const we = addDays(ws, 4);
    return employees.map(e => {
        const ents = s.time.filter(x => x.employeeId === e.id && x.date >= ws && x.date <= we);
        const absent = s.absences.some(a => a.employeeId === e.id && a.startDate <= we && a.endDate >= ws);
        const days = new Set(ents.map(x => x.date)).size, hours = sum(ents, x => x.hours);
        return { employeeId: e.id, name: e.name, days, hours, expected: e.hoursPerWeek, complete: absent || (days >= 5 && hours >= e.hoursPerWeek * 0.9) };
    });
}
function duplicates(entries) {
    const seen = new Map(), out = [];
    for (const t of entries) {
        const k = [t.employeeId, t.date, t.taskId ?? t.description, t.hours].join('|');
        const f = seen.get(k);
        if (f)
            out.push([f, t]);
        else
            seen.set(k, t);
    }
    return out;
}
function longDays(entries, limit = 11) {
    const m = new Map();
    entries.forEach(t => m.set(t.employeeId + '|' + t.date, (m.get(t.employeeId + '|' + t.date) || 0) + t.hours));
    return [...m].filter(([, h]) => h > limit).map(([k, h]) => ({ employeeId: k.split('|')[0], date: k.split('|')[1], hours: h }));
}
/** Proactive anomaly detection (spec §10.3), scoped to what the user may see. */
function insights(s, sc, withMoney, canSales) {
    const out = [];
    for (const p of sc.projects()) {
        const r = projectRisks(s, p, withMoney);
        if (r.length)
            out.push({ kind: 'project_risk', severity: r.length > 1 ? 'high' : 'medium', text: `${p.name}: ${r.join(' · ')}`, entityType: 'project', entityId: p.id, basedOn: 'דיווחי שעות, משימות ואבני דרך' });
    }
    for (const c of sc.customers()) {
        const b = bankUsage(s, c);
        if (b && b.ratio > 0.9)
            out.push({ kind: 'hours_bank', severity: b.ratio > 1 ? 'high' : 'medium', text: `${c.name} צרך ${r1(b.used)} מתוך בנק ${b.bank} שעות (${Math.round(b.ratio * 100)}%)`, entityType: 'customer', entityId: c.id, basedOn: 'שעות לחיוב מתחילת השנה' });
    }
    for (const e of sc.employees()) {
        const w = employeeLoad(s, e, 1)[0];
        if (w.capacity && w.ratio > 1.1)
            out.push({ kind: 'overload', severity: 'medium', text: `${e.name} בעומס יתר השבוע: ${r1(w.planned)} שעות מתוכננות מול ${r1(w.capacity)} זמינות`, entityType: 'employee', entityId: e.id, basedOn: 'הערכות שעות של משימות פתוחות' });
    }
    const stale = sc.tasks().filter(t => isOpen(t) && daysBetween(t.updatedAt.toISOString().slice(0, 10), today()) >= 9);
    if (stale.length)
        out.push({ kind: 'stale_tasks', severity: 'medium', text: `${stale.length} משימות לא עודכנו מעל 9 ימים`, basedOn: 'מועד עדכון אחרון' });
    const mg = sc.tasks().filter(t => t.status === 'ממתינה להחלטת הנהלה');
    if (mg.length)
        out.push({ kind: 'mgmt_decision', severity: 'high', text: `${mg.length} חסמים ממתינים להחלטת הנהלה: ${mg.map(t => t.title).join(', ')}`, basedOn: 'סטטוס משימות' });
    if (canSales) { /* stalled deals are added by the sales service */ }
    return out;
}
function upcomingCommitments(s, sc, days = 7) {
    const to = addDays(today(), days);
    const ms = sc.projects().flatMap(p => p.milestones.filter(m => !m.done && m.dueDate >= today() && m.dueDate <= to).map(m => ({ date: m.dueDate, title: `אבן דרך: ${m.name}`, projectId: p.id, customer: s.byId.cust.get(p.customerId)?.name })));
    const ts = sc.tasks().filter(t => isOpen(t) && t.dueDate && t.dueDate >= today() && t.dueDate <= to && ['קריטית', 'גבוהה'].includes(t.priority)).map(t => ({ date: t.dueDate, title: t.title, taskId: t.id, customer: t.customerId ? s.byId.cust.get(t.customerId)?.name : undefined }));
    return [...ms, ...ts].sort((a, b) => (a.date < b.date ? -1 : 1));
}

module.exports = { today, addDays, daysBetween, weekStart, sum, r1, monthRange, lastMonths, workdays, isLate, isOpen, taskActual, projectProfit, customerProfit, bankUsage, mrr, projectRisks, employeeMonth, employeeLoad, lastWeek, compliance, duplicates, longDays, insights, upcomingCommitments };
