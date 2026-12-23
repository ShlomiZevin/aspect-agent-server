/**
 * Tools the assistant may call. Read tools run immediately inside the user's permission scope.
 * Write tools never execute directly: they create a pending action that the user confirms in the UI (spec §10.2).
 */
const { randomUUID } = require('node:crypto');
const { db } = require('../db/client');
const { aiPendingActions, leads: leadsT, opportunities, quotations, salesActivities } = require('../db/schema');
const { can, scopeFor, Forbidden } = require('../auth/rbac');
const { snapshot } = require('../services/snapshot');
const m = require('../services/metrics');
const { TASK_STATUSES, PRIORITIES, ACTIVITY_TYPES, createTask, updateTask, logTime, createLead } = require('../services/actions');
/* fuzzy name resolution (Hebrew-friendly) */
const norm = (s) => String(s ?? '').replace(/["'״׳\-–]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const score = (name, q) => { const n = norm(name), x = norm(q); if (!x)
    return 0; if (n === x)
    return 100; if (n.includes(x))
    return 80; if (x.includes(n))
    return 70; const w = x.split(' ').filter(t => t.length > 1); return w.length ? 60 * w.filter(t => n.includes(t)).length / w.length : 0; };
function best(list, q, f) { if (!q)
    return undefined; let b, bs = 0; for (const r of list) {
    const sc = score(f(r), q);
    if (sc > bs) {
        bs = sc;
        b = r;
    }
} return bs >= 40 ? b : undefined; }
const findCustomer = (c, q) => q ? c.snap.byId.cust.get(q) ?? best(c.sc.customers(), q, x => x.name) : undefined;
const findProject = (c, q) => q ? c.snap.byId.proj.get(q) ?? best(c.sc.projects(), q, p => `${p.name} ${c.snap.byId.cust.get(p.customerId)?.name}`) : undefined;
const findEmployee = (c, q) => { if (!q)
    return undefined; if (['me', 'אני', 'שלי'].includes(norm(q)))
    return c.snap.byId.emp.get(c.u.employeeId); return c.snap.byId.emp.get(q) ?? best(c.snap.employees, q, e => e.name); };
const findTask = (c, q) => { if (!q)
    return undefined; const n = String(q).replace(/\D/g, ''); return c.snap.byId.task.get(q) ?? (n ? c.sc.tasks().find(t => String(t.num) === n) : undefined) ?? best(c.sc.tasks(), q, t => t.title); };
const must = (x, what) => { if (!x)
    throw new Error(`לא נמצא: ${what}`); return x; };
const fin = (c) => can(c.u, 'finance.read');
const taskOut = (c, t) => ({ num: t.num, title: t.title, customer: c.snap.byId.cust.get(t.customerId)?.name, project: c.snap.byId.proj.get(t.projectId)?.name, owner: c.snap.byId.emp.get(t.ownerId)?.name ?? 'ללא אחראי', priority: t.priority, status: t.status, due: t.dueDate, late_days: m.isLate(t) ? m.daysBetween(t.dueDate, m.today()) : 0, estimate: t.estimateHours, actual: m.r1(m.taskActual(c.snap, t.id)), blockers: t.blockers ?? undefined });
const pct = (x) => x == null ? null : `${Math.round(x * 100)}%`;
const TOOLS = [
    { name: 'company_overview', description: 'תמונת מצב כללית בהרשאות המשתמש: פרויקטים, משימות, איחורים, דיווחי שעות, חריגות שזוהו, ונתונים כספיים אם מורשה. התחל מכאן לשאלות כלליות.', input_schema: { type: 'object', properties: {} },
        run: c => {
            const open = c.sc.tasks().filter(m.isOpen), projs = c.sc.projects().filter(p => !['הושלם', 'בוטל', 'מוקפא'].includes(p.status));
            return { today: m.today(), user: c.u.name, role: c.u.role, active_projects: projs.length, projects_at_risk: projs.map(p => ({ name: p.name, risks: m.projectRisks(c.snap, p, fin(c)) })).filter(p => p.risks.length), open_tasks: open.length, late_tasks: open.filter(m.isLate).length, critical: open.filter(t => t.priority === 'קריטית').length, waiting_management: open.filter(t => t.status === 'ממתינה להחלטת הנהלה').map(t => t.title), waiting_customer: open.filter(t => t.status === 'ממתינה ללקוח').length, timesheet_last_week_missing: m.compliance(c.snap, c.sc.employees().filter(e => e.active !== false)).filter(x => !x.complete).map(x => x.name), commitments_7d: m.upcomingCommitments(c.snap, c.sc), insights: m.insights(c.snap, c.sc, fin(c), can(c.u, 'sales')).map(i => i.text),
                ...(fin(c) ? { mrr: m.mrr(c.snap), arr: m.mrr(c.snap) * 12, revenue_by_month: Object.fromEntries(m.lastMonths(4).map(mo => [mo, m.sum(c.snap.revenue.filter(r => r.month === mo), r => r.amount)])) } : {}) };
        } },
    { name: 'find_tasks', description: 'חיפוש וסינון משימות. כל הפרמטרים אופציונליים. owner יכול להיות "me".', input_schema: { type: 'object', properties: { text: { type: 'string' }, status: { type: 'string', enum: [...TASK_STATUSES] }, owner: { type: 'string' }, customer: { type: 'string' }, project: { type: 'string' }, priority: { type: 'string', enum: [...PRIORITIES] }, late_only: { type: 'boolean' }, unassigned_only: { type: 'boolean' }, include_done: { type: 'boolean' }, due_within_days: { type: 'number' }, limit: { type: 'number' } } },
        run: (c, i) => {
            let l = c.sc.tasks();
            if (!i.include_done && i.status !== 'הושלמה')
                l = l.filter(m.isOpen);
            if (i.status)
                l = l.filter(t => t.status === i.status);
            if (i.priority)
                l = l.filter(t => t.priority === i.priority);
            if (i.late_only)
                l = l.filter(m.isLate);
            if (i.unassigned_only)
                l = l.filter(t => !t.ownerId);
            if (i.owner) {
                const e = must(findEmployee(c, i.owner), i.owner);
                l = l.filter(t => t.ownerId === e.id || t.participants.includes(e.id));
            }
            if (i.customer) {
                const cu = must(findCustomer(c, i.customer), i.customer);
                l = l.filter(t => t.customerId === cu.id);
            }
            if (i.project) {
                const p = must(findProject(c, i.project), i.project);
                l = l.filter(t => t.projectId === p.id);
            }
            if (i.due_within_days != null)
                l = l.filter(t => t.dueDate && t.dueDate <= m.addDays(m.today(), i.due_within_days));
            if (i.text)
                l = l.filter(t => score(`${t.title} ${t.description}`, i.text) >= 40);
            return { count: l.length, tasks: l.slice(0, i.limit ?? 25).map(t => taskOut(c, t)) };
        } },
    { name: 'list_projects', description: 'פרויקטים עם התקדמות, שעות מול תקציב, אבני דרך, סיכונים ורווחיות (אם מורשה).', input_schema: { type: 'object', properties: { customer: { type: 'string' }, name: { type: 'string' }, at_risk_only: { type: 'boolean' } } },
        run: (c, i) => {
            let l = c.sc.projects();
            if (i.customer) {
                const cu = must(findCustomer(c, i.customer), i.customer);
                l = l.filter(p => p.customerId === cu.id);
            }
            if (i.name)
                l = [must(findProject(c, i.name), i.name)];
            if (i.at_risk_only)
                l = l.filter(p => m.projectRisks(c.snap, p, fin(c)).length);
            return l.map(p => { const pr = m.projectProfit(c.snap, p); return { name: p.name, customer: c.snap.byId.cust.get(p.customerId)?.name, status: p.status, progress: p.progress, end: p.endDate, hours_budget: p.hoursBudget, hours_actual: m.r1(pr.hours), milestones: p.milestones.map(x => `${x.name} ${x.dueDate}${x.done ? ' ✓' : ''}`), risks: [...m.projectRisks(c.snap, p, fin(c)), ...p.risks], ...(fin(c) ? { price: p.price, revenue: pr.revenue, cost: Math.round(pr.cost), margin: pct(pr.margin) } : {}) }; });
        } },
    { name: 'customer_360', description: 'תמונת מצב מלאה ללקוח: פרטים, פרויקטים, משימות פתוחות, שעות, בנק שעות, סיכונים, ורווחיות אם מורשה.', input_schema: { type: 'object', properties: { customer: { type: 'string' } }, required: ['customer'] },
        run: (c, i) => {
            const cu = must(findCustomer(c, i.customer), i.customer);
            const pr = m.customerProfit(c.snap, cu);
            const b = m.bankUsage(c.snap, cu);
            return { name: cu.name, partner_channel: cu.partner ?? 'פנימי', status: cu.status, model: cu.engagementModel, sla: cu.sla, products: cu.products, contacts: cu.contacts.map(x => `${x.name} – ${x.role}`), projects: c.snap.projects.filter(p => p.customerId === cu.id && c.sc.project(p)).map(p => ({ name: p.name, status: p.status, progress: p.progress, risks: m.projectRisks(c.snap, p, fin(c)) })), open_tasks: c.sc.tasks().filter(t => t.customerId === cu.id && m.isOpen(t)).map(t => taskOut(c, t)), hours_total: m.r1(pr.hours), hours_bank: b ? { ...b, ratio: pct(b.ratio) } : null, ...(fin(c) ? { revenue: pr.revenue, gross_profit: Math.round(pr.grossProfit), margin: pct(pr.margin), monthly_fee: cu.monthly, rate: cu.rate } : {}) };
        } },
    { name: 'hours_report', description: 'דוח שעות מקובץ. group_by: customer|partner (אספקט ישיר / וריפון / פריוריטי…)|project|employee|task|type|month. תאריכים YYYY-MM-DD.', input_schema: { type: 'object', properties: { group_by: { type: 'string', enum: ['customer', 'partner', 'project', 'employee', 'task', 'type', 'month'] }, from: { type: 'string' }, to: { type: 'string' }, customer: { type: 'string' }, project: { type: 'string' }, employee: { type: 'string' }, billable_only: { type: 'boolean' } }, required: ['group_by'] },
        run: (c, i) => {
            let l = c.sc.timeEntries();
            if (i.from)
                l = l.filter(e => e.date >= i.from);
            if (i.to)
                l = l.filter(e => e.date <= i.to);
            if (i.billable_only)
                l = l.filter(e => e.billable);
            if (i.customer) {
                const cu = must(findCustomer(c, i.customer), i.customer);
                l = l.filter(e => e.customerId === cu.id);
            }
            if (i.project) {
                const p = must(findProject(c, i.project), i.project);
                l = l.filter(e => e.projectId === p.id);
            }
            if (i.employee) {
                const e = must(findEmployee(c, i.employee), i.employee);
                l = l.filter(x => x.employeeId === e.id);
            }
            const key = { customer: e => c.snap.byId.cust.get(e.customerId)?.name ?? '—', partner: e => c.snap.byId.cust.get(e.customerId)?.partner ?? 'פנימי', project: e => c.snap.byId.proj.get(e.projectId)?.name ?? '(ללא)', employee: e => c.snap.byId.emp.get(e.employeeId)?.name ?? '—', task: e => c.snap.byId.task.get(e.taskId)?.title ?? '(ללא משימה)', type: e => e.activityType, month: e => e.date.slice(0, 7) };
            const g = new Map();
            l.forEach(e => { const k = key[i.group_by](e); const v = g.get(k) ?? { hours: 0, billable: 0 }; v.hours += e.hours; if (e.billable)
                v.billable += e.hours; g.set(k, v); });
            return { total: m.r1(m.sum(l, e => e.hours)), billable: m.r1(m.sum(l.filter(e => e.billable), e => e.hours)), pending_approval: m.r1(m.sum(l.filter(e => e.status === 'pending'), e => e.hours)), groups: [...g].sort((a, b) => b[1].hours - a[1].hours).slice(0, 30).map(([name, v]) => ({ name, hours: m.r1(v.hours), billable: m.r1(v.billable) })) };
        } },
    { name: 'profitability', description: 'רווחיות גולמית לפי פרויקט או לקוח. מחייב הרשאת כספים.', input_schema: { type: 'object', properties: { by: { type: 'string', enum: ['project', 'customer'] } }, required: ['by'] },
        run: (c, i) => {
            if (!fin(c))
                throw new Forbidden('נתונים פיננסיים');
            const rows = i.by === 'project' ? c.snap.projects.filter(p => !c.snap.byId.cust.get(p.customerId)?.isInternal).map(p => ({ name: p.name, ...m.projectProfit(c.snap, p) })) : c.snap.customers.filter(x => !x.isInternal).map(x => ({ name: x.name, ...m.customerProfit(c.snap, x) }));
            const unbilled = c.snap.time.filter(e => !e.billable && !c.snap.byId.cust.get(e.customerId)?.isInternal), mo = m.today().slice(0, 7);
            return { method: 'רווח גולמי = הכנסות − (שעות × עלות שעה) − עלויות ישירות', unbilled_customer_hours: m.r1(m.sum(unbilled, e => e.hours)), unbilled_customer_hours_this_month: m.r1(m.sum(unbilled.filter(e => e.date.startsWith(mo)), e => e.hours)), mrr: m.mrr(c.snap), rows: rows.map(r => ({ name: r.name, revenue: Math.round(r.revenue), cost: Math.round(r.cost), gross_profit: Math.round(r.grossProfit), margin: pct(r.margin), hours: m.r1(r.hours) })) };
        } },
    { name: 'employee_load', description: 'עומסים וזמינות עובדים ל-3 שבועות, ניצול בחודש הקודם, אחוז לחיוב ומיומנויות.', input_schema: { type: 'object', properties: { employee: { type: 'string' } } },
        run: (c, i) => {
            let l = c.sc.employees();
            if (i.employee) {
                const e = must(findEmployee(c, i.employee), i.employee);
                l = l.filter(x => x.id === e.id);
            }
            const prev = m.lastMonths(2)[0];
            return l.map(e => { const mo = m.employeeMonth(c.snap, e, prev); return { name: e.name, title: e.title, skills: e.skills, open_tasks: c.snap.tasks.filter(t => t.ownerId === e.id && m.isOpen(t)).length, weeks: m.employeeLoad(c.snap, e, 3).map(w => ({ week: w.weekStart, planned: Math.round(w.planned), capacity: Math.round(w.capacity), load: pct(w.ratio) })), utilization_prev_month: pct(mo.utilization), billable_ratio: pct(mo.billableRatio) }; });
        } },
    { name: 'timesheet_compliance', description: 'מי לא השלים דיווח שעות לשבוע שעבר, כפילויות, ימים חריגים ודיווחים ממתינים לאישור.', input_schema: { type: 'object', properties: {} },
        run: c => {
            if (!can(c.u, 'time.approve'))
                return { mine: m.compliance(c.snap, [c.snap.byId.emp.get(c.u.employeeId)]) };
            const ents = c.sc.timeEntries();
            const dups = m.duplicates(ents), en = (id) => c.snap.byId.emp.get(id)?.name ?? '—';
            const pend = new Map();
            ents.filter(e => e.status === 'pending').forEach(e => pend.set(en(e.employeeId), (pend.get(en(e.employeeId)) ?? 0) + e.hours));
            return { week: m.lastWeek(), employees: m.compliance(c.snap, c.sc.employees()), duplicates: dups.length, possible_duplicates: dups.slice(0, 30).map(([a]) => `${en(a.employeeId)} ${a.date} ${a.description} ${a.hours}ש׳`), long_days: m.longDays(ents).map(x => ({ ...x, name: en(x.employeeId) })), pending_hours: m.r1(m.sum(ents.filter(e => e.status === 'pending'), e => e.hours)), pending_by_employee: [...pend].sort((a, b) => b[1] - a[1]).map(([name, hours]) => ({ name, hours: m.r1(hours) })) };
        } },
    { name: 'sales_pipeline', description: 'לידים, הזדמנויות, הצעות מחיר, צבר משוקלל ועסקאות תקועות. מחייב הרשאת מכירות.', input_schema: { type: 'object', properties: {} },
        run: async (c) => {
            if (!can(c.u, 'sales') && !fin(c))
                throw new Forbidden('נתוני מכירות');
            const [ls, os, qs, acts] = await Promise.all([db.select().from(leadsT), db.select().from(opportunities), db.select().from(quotations), db.select().from(salesActivities)]);
            const open = os.filter(o => !['זכייה', 'הפסד'].includes(o.stage));
            const lastActs = (id) => acts.filter(a => a.leadId === id).sort((a, b) => +a.at - +b.at).slice(-3).map(a => ({ date: new Date(a.at).toISOString().slice(0, 10), type: a.kind, note: a.summary ?? undefined, stage: a.stage ?? undefined, by: c.snap.byId.emp.get(a.byId ?? '')?.name }));
            return { weighted_pipeline: Math.round(m.sum(open, o => (o.setupAmount + o.mrr * 12) * o.probability / 100)), opportunities: os.map(o => ({ name: o.name, stage: o.stage, setup: o.setupAmount, mrr: o.mrr, probability: o.probability, close: o.expectedClose, last_activity: o.lastActivityAt, days_idle: o.lastActivityAt ? m.daysBetween(o.lastActivityAt, m.today()) : null, blockers: o.blockers, next: o.nextAction })), leads: ls.map(l => ({ company: l.company, status: l.status, source: l.source, potential: l.potential, interest: l.interest, next_type: l.nextActionType, next: l.nextAction, next_due: l.nextActionDue, next_time: l.nextActionTime, next_stage: l.nextStage, last_activities: lastActs(l.id), notes: l.notes ?? undefined })), quotes: qs.map(q => ({ number: q.number, version: q.version, status: q.status, date: q.date, approved: !!q.approvedBy, opportunity: os.find(o => o.id === q.opportunityId)?.name })), installed_products: c.snap.customers.filter(x => x.status === 'פעיל').map(x => `${x.name}: ${x.products.join(', ')}`) };
        } },
    /* ---------- write tools (confirmation required) ---------- */
    { name: 'create_task', write: true, description: 'יצירת משימה. owner: שם עובד, "me", או "צוות פיתוח"/"צוות BI"/"צוות תמיכה" (ייבחר העובד הפנוי בצוות). due בפורמט YYYY-MM-DD.', input_schema: { type: 'object', properties: { title: { type: 'string' }, description: { type: 'string' }, customer: { type: 'string' }, project: { type: 'string' }, owner: { type: 'string' }, due: { type: 'string' }, priority: { type: 'string', enum: [...PRIORITIES] }, estimate_hours: { type: 'number' }, category: { type: 'string' } }, required: ['title'] },
        preview: (c, i) => {
            const p = findProject(c, i.project);
            const cu = findCustomer(c, i.customer) ?? (p && c.snap.byId.cust.get(p.customerId));
            let e = findEmployee(c, i.owner);
            if (!e && i.owner && /צוות|team/i.test(i.owner)) {
                const dept = /BI/i.test(i.owner) ? 'BI' : /תמיכה/.test(i.owner) ? 'תמיכה' : 'פיתוח';
                e = c.snap.employees.filter(x => x.title?.includes(dept) || x.skills.some(s => s.includes(dept))).map(x => ({ x, w: m.employeeLoad(c.snap, x, 1)[0] })).sort((a, b) => (b.w.capacity - b.w.planned) - (a.w.capacity - a.w.planned))[0]?.x;
            }
            if (i.project && !p)
                throw new Error('לא נמצא פרויקט ' + i.project);
            return { title: i.title, description: i.description, customerId: cu?.id ?? null, projectId: p?.id ?? null, ownerId: e?.id ?? null, dueDate: i.due ?? m.addDays(m.today(), 7), priority: i.priority ?? 'רגילה', estimateHours: i.estimate_hours ?? null, category: i.category, _display: { 'כותרת': i.title, 'לקוח': cu?.name ?? '—', 'פרויקט': p?.name ?? '—', 'אחראי': e?.name ?? 'ללא', 'יעד': i.due ?? m.addDays(m.today(), 7), 'עדיפות': i.priority ?? 'רגילה' } };
        },
        run: (c, i) => createTask(c.u, i, { viaAi: true }) },
    { name: 'update_task', write: true, description: 'עדכון משימה לפי מספר/כותרת: סטטוס, העברת אחריות, יעד, עדיפות, אחוז ביצוע, חסמים, תגובה.', input_schema: { type: 'object', properties: { task: { type: 'string' }, status: { type: 'string', enum: [...TASK_STATUSES] }, owner: { type: 'string' }, due: { type: 'string' }, priority: { type: 'string', enum: [...PRIORITIES] }, percent: { type: 'number' }, blockers: { type: 'string' }, comment: { type: 'string' } }, required: ['task'] },
        preview: (c, i) => {
            const t = must(findTask(c, i.task), i.task);
            if (!c.sc.canEditTask(t))
                throw new Forbidden('עדכון משימה זו');
            const e = i.owner ? must(findEmployee(c, i.owner), i.owner) : undefined;
            const patch = { _taskId: t.id };
            if (i.status)
                patch.status = i.status;
            if (e)
                patch.ownerId = e.id;
            if (i.due)
                patch.dueDate = i.due;
            if (i.priority)
                patch.priority = i.priority;
            if (i.percent != null)
                patch.percent = i.percent;
            if (i.blockers != null)
                patch.blockers = i.blockers;
            if (i.comment)
                patch.comment = i.comment;
            return { ...patch, _display: { 'משימה': `#${t.num} ${t.title}`, ...(i.status ? { 'סטטוס': i.status } : {}), ...(e ? { 'אחראי': e.name } : {}), ...(i.due ? { 'יעד': i.due } : {}), ...(i.priority ? { 'עדיפות': i.priority } : {}), ...(i.comment ? { 'תגובה': i.comment } : {}) } };
        },
        run: (c, i) => { const { _taskId, ...patch } = i; return updateTask(c.u, _taskId, patch, { viaAi: true }); } },
    { name: 'log_time', write: true, description: 'דיווח שעות. אפשר לציין משימה (מספר/כותרת), פרויקט או לקוח. ברירת מחדל: המשתמש הנוכחי והיום.', input_schema: { type: 'object', properties: { hours: { type: 'number' }, date: { type: 'string' }, task: { type: 'string' }, project: { type: 'string' }, customer: { type: 'string' }, description: { type: 'string' }, type: { type: 'string', enum: [...ACTIVITY_TYPES] }, billable: { type: 'boolean' }, employee: { type: 'string' } }, required: ['hours'] },
        preview: (c, i) => {
            const e = i.employee ? must(findEmployee(c, i.employee), i.employee) : c.snap.byId.emp.get(c.u.employeeId);
            const t = i.task ? must(findTask(c, i.task), i.task) : undefined;
            const p = i.project ? must(findProject(c, i.project), i.project) : undefined;
            const cu = findCustomer(c, i.customer);
            const desc = i.description ?? t?.title ?? p?.name ?? 'עבודה';
            return { employeeId: e.id, date: i.date ?? m.today(), hours: i.hours, taskId: t?.id ?? null, projectId: p?.id ?? t?.projectId ?? null, customerId: cu?.id ?? null, description: desc, activityType: i.type ?? 'פיתוח', billable: i.billable, _display: { 'עובד': e.name, 'תאריך': i.date ?? m.today(), 'שעות': i.hours, 'משימה': t ? `#${t.num} ${t.title}` : '—', 'פרויקט': (p ?? c.snap.byId.proj.get(t?.projectId ?? ''))?.name ?? '—', 'תיאור': desc } };
        },
        run: (c, i) => logTime(c.u, i, { viaAi: true }) },
    { name: 'create_lead', write: true, description: 'יצירת ליד חדש (הרשאת מכירות).', input_schema: { type: 'object', properties: { company: { type: 'string' }, contact: { type: 'string' }, industry: { type: 'string' }, source: { type: 'string' }, need: { type: 'string' }, potential: { type: 'number' }, next_action: { type: 'string' }, next_due: { type: 'string' } }, required: ['company'] },
        preview: (c, i) => { if (!can(c.u, 'sales'))
            throw new Forbidden('יצירת לידים'); return { company: i.company, contact: i.contact, industry: i.industry, source: i.source, need: i.need, potential: i.potential, nextAction: i.next_action, nextActionDue: i.next_due, _display: { 'חברה': i.company, 'איש קשר': i.contact ?? '—', 'פוטנציאל': i.potential ?? '—' } }; },
        run: (c, i) => createLead(c.u, i, { viaAi: true }) },
];
const toolSpecs = () => TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
/** Execute a tool call from the model. Writes become pending actions. */
async function callTool(u, name, input) {
    const tool = TOOLS.find(t => t.name === name);
    if (!tool)
        throw new Error(`כלי לא מוכר: ${name}`);
    const snap = await snapshot();
    const c = { u, snap, sc: scopeFor(u, snap) };
    if (!tool.write)
        return { result: await tool.run(c, input) };
    const prepared = tool.preview(c, input);
    const { _display, ...payload } = prepared;
    const id = randomUUID();
    await db.insert(aiPendingActions).values({ id, actorId: u.employeeId, tool: name, input: payload, preview: _display ?? {} });
    return { result: { status: 'awaiting_user_confirmation', action_id: id, summary: _display, note: 'הפעולה תבוצע רק לאחר שהמשתמש יאשר אותה בממשק.' }, pending: { id, tool: name, preview: _display } };
}
/** Called when the user clicks "confirm" in the UI. Re-validates permissions at execution time. */
async function executePending(u, row) {
    const tool = TOOLS.find(t => t.name === row.tool && t.write);
    if (!tool)
        throw new Error('פעולה לא מוכרת');
    const snap = await snapshot();
    return tool.run({ u, snap, sc: scopeFor(u, snap) }, row.input);
}

module.exports = { TOOLS, toolSpecs, callTool, executePending };
