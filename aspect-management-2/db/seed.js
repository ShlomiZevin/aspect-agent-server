/** Loads the demo dataset (same data as the interactive prototype). Idempotent: wipes and reloads. */
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { sql } = require('drizzle-orm');
const { db } = require('./client');
const s = require('./schema');
const file = path.join(__dirname, 'demo-data.json');
const roleMap = { admin: 'admin', ceo: 'ceo', dept: 'dept', pm: 'pm', emp: 'emp', finance: 'finance', sales: 'sales' };
/** Placeholder login emails – replace with real Microsoft 365 addresses in the admin screen (or put `email` in the import file). */
const emailOf = (e) => (e.email || `${e.id}@aspect.example`).toLowerCase();
/** Fill defaults and drop dangling references so data exported from the prototype loads cleanly. */
function normalize(d) {
    const arr = (x) => Array.isArray(x) ? x : [];
    for (const k of ['employees', 'customers', 'projects', 'tasks', 'time', 'revenue', 'leads', 'opps', 'quotes', 'absences'])
        d[k] = arr(d[k]);
    d.meta = { locked: arr(d.meta?.locked), partners: arr(d.meta?.partners) };
    const E = new Set(d.employees.map((e) => e.id)), ref = (id, set) => (id && set.has(id) ? id : null);
    d.employees = d.employees.map((e) => ({ ...e, role: e.role || '', dept: e.dept || 'כללי', manager: ref(e.manager, E), start: e.start || null, fte: e.fte || 100, hoursWeek: e.hoursWeek || 43, skills: arr(e.skills), cost: e.cost || 0, rate: e.rate || 0, sysRole: e.sysRole || 'emp' }));
    d.customers = d.customers.map((c) => ({ ...c, am: ref(c.am, E), model: c.model || 'פרויקט', status: c.status || 'פעיל', contacts: arr(c.contacts), products: arr(c.products), rate: c.rate || 0, monthly: c.monthly || 0, bank: c.bank || null }));
    const C = new Set(d.customers.map((c) => c.id));
    d.projects = d.projects.filter((p) => C.has(p.cust)).map((p) => ({ ...p, pm: ref(p.pm, E), team: arr(p.team).filter((x) => E.has(x)), milestones: arr(p.milestones), risks: arr(p.risks), progress: p.progress || 0, type: p.type || 'פרויקט הקמה והטמעה', status: p.status || 'בתכנון' }));
    const P = new Set(d.projects.map((p) => p.id));
    const today = new Date().toISOString().slice(0, 10);
    d.tasks = d.tasks.map((t, i) => ({ ...t, num: t.num || 1000 + i + 1, cust: ref(t.cust, C), proj: ref(t.proj, P), creator: ref(t.creator, E), owner: ref(t.owner, E), parts: arr(t.parts).filter((x) => E.has(x)), deps: [], opened: t.opened || today, updated: t.updated || t.opened || today, pct: t.pct || 0, prio: t.prio || 'רגילה', status: t.status || 'פתוחה', billable: t.billable !== false }));
    const T = new Set(d.tasks.map((t) => t.id));
    d.time = d.time.filter((t) => E.has(t.emp) && C.has(t.cust)).map((t) => ({ ...t, proj: ref(t.proj, P), task: ref(t.task, T), type: t.type || 'פיתוח', desc: t.desc || 'עבודה', status: t.status || 'pending' }));
    d.revenue = d.revenue.filter((r) => C.has(r.cust)).map((r) => ({ ...r, proj: ref(r.proj, P) }));
    d.absences = d.absences.filter((a) => E.has(a.emp));
    d.leads = d.leads.map((l) => ({ ...l, owner: ref(l.owner, E), products: arr(l.products) }));
    const L = new Set(d.leads.map((l) => l.id));
    d.opps = d.opps.map((o) => ({ ...o, lead: ref(o.lead, L), cust: ref(o.cust, C), owner: ref(o.owner, E) }));
    const O = new Set(d.opps.map((o) => o.id));
    d.quotes = d.quotes.map((q) => ({ ...q, opp: ref(q.opp, O), approvedBy: ref(q.approvedBy, E), items: arr(q.items) }));
    return d;
}
const ins = async (t, rows) => { if (rows.length)
    await db.insert(t).values(rows); };
async function seed(source = file) {
    const d = normalize(JSON.parse(readFileSync(source, 'utf8')));
    await db.execute(sql `TRUNCATE ${sql.raw(['sales_activities', 'quotations', 'opportunities', 'leads', 'ai_pending_actions', 'ai_insights', 'audit_logs', 'notifications', 'documents', 'revenue_records', 'resource_allocations', 'period_locks', 'timesheet_approvals', 'time_entries', 'task_comments', 'task_dependencies', 'task_participants', 'tasks', 'milestones', 'project_budgets', 'project_members', 'projects', 'customer_rates', 'contracts', 'contacts', 'customers', 'partners', 'absences', 'employee_costs', 'users', 'employees', 'departments'].map(t => `am2."${t}"`).join(','))} CASCADE`);
    const depts = [...new Set(d.employees.map((e) => e.dept))];
    await ins(s.departments, depts.map((n, i) => ({ id: `d${i + 1}`, name: n })));
    const deptId = (n) => `d${depts.indexOf(n) + 1}`;
    await ins(s.employees, d.employees.map((e) => ({ id: e.id, name: e.name, email: emailOf(e), title: e.role, departmentId: deptId(e.dept), managerId: e.manager, startDate: e.start, fte: e.fte, hoursPerWeek: e.hoursWeek, skills: e.skills })));
    await ins(s.users, d.employees.map((e) => ({ id: `u_${e.id}`, employeeId: e.id, email: emailOf(e), systemRole: roleMap[e.sysRole] || 'emp', active: e.active !== false })));
    await ins(s.employeeCosts, d.employees.map((e) => ({ id: `ec_${e.id}`, employeeId: e.id, validFrom: '2026-01-01', costPerHour: e.cost, billRate: e.rate || null })));
    await ins(s.absences, d.absences.map((a, i) => ({ id: `ab${i}`, employeeId: a.emp, startDate: a.start, endDate: a.end, kind: a.kind })));
    const partnerNames = [...new Set([...(d.meta.partners?.length ? d.meta.partners : ['אספקט – ישיר', 'וריפון', 'פריוריטי']), ...d.customers.map((c) => c.partner).filter(Boolean)])];
    await ins(s.partners, partnerNames.map((n, i) => ({ id: `pt${i + 1}`, name: n, sortOrder: i, isDirect: i === 0 })));
    const partnerId = (c) => c.model === 'פנימי' ? null : `pt${partnerNames.indexOf(c.partner || partnerNames[0]) + 1}`;
    await ins(s.customers, d.customers.map((c) => ({ partnerId: partnerId(c), id: c.id, name: c.name, industry: c.industry, status: c.status, accountManagerId: c.am, engagementModel: c.model, sla: c.sla, products: c.products, notes: c.notes, isInternal: c.model === 'פנימי' })));
    const contacts = d.customers.flatMap((c) => c.contacts.map((x, i) => ({ id: `ct_${c.id}_${i}`, customerId: c.id, name: x.name, role: x.role, email: x.email })));
    await ins(s.contacts, contacts);
    const contracts = d.customers.filter((c) => c.model !== 'פנימי').map((c) => ({ id: `k_${c.id}`, customerId: c.id, kind: c.model, startDate: '2026-01-01', endDate: '2026-12-31', monthlyFee: c.monthly || null, hoursBank: c.bank || null }));
    await ins(s.contracts, contracts);
    await ins(s.customerRates, d.customers.filter((c) => c.rate).map((c) => ({ id: `cr_${c.id}`, customerId: c.id, hourlyRate: c.rate, validFrom: '2026-01-01' })));
    await ins(s.projects, d.projects.map((p) => ({ id: p.id, name: p.name, customerId: p.cust, type: p.type, pmId: p.pm, startDate: p.start, endDate: p.end, status: p.status, progress: p.progress, risks: p.risks })));
    await ins(s.projectMembers, d.projects.flatMap((p) => p.team.map((e) => ({ projectId: p.id, employeeId: e }))));
    await ins(s.projectBudgets, d.projects.map((p) => ({ projectId: p.id, price: p.price || null, costBudget: p.budget || null, hoursBudget: p.hoursBudget || null })));
    await ins(s.milestones, d.projects.flatMap((p) => p.milestones.map((m, i) => ({ id: `m_${p.id}_${i}`, projectId: p.id, name: m.name, dueDate: m.date, done: m.done }))));
    await ins(s.tasks, d.tasks.map((t) => ({ id: t.id, num: t.num, title: t.title, description: t.desc, customerId: t.cust, projectId: t.proj, category: t.cat, creatorId: t.creator, ownerId: t.owner, priority: t.prio, status: t.status, openedAt: t.opened, startDate: t.start, dueDate: t.due, estimateHours: t.est, percent: t.pct, blockers: t.blockers || null, billable: t.billable, updatedAt: new Date(t.updated) })));
    const parts = d.tasks.flatMap((t) => t.parts.map((e) => ({ taskId: t.id, employeeId: e })));
    await ins(s.taskParticipants, parts);
    const deps = d.tasks.flatMap((t) => t.deps.map((x) => ({ taskId: t.id, dependsOnId: x })));
    await ins(s.taskDependencies, deps);
    const time = d.time.map((t) => ({ id: t.id, employeeId: t.emp, date: t.date, customerId: t.cust, projectId: t.proj, taskId: t.task, hours: t.hours, startTime: t.from || null, endTime: t.to || null, activityType: t.type, description: t.desc, billable: t.billable, status: t.status }));
    for (let i = 0; i < time.length; i += 500)
        await ins(s.timeEntries, time.slice(i, i + 500));
    await ins(s.periodLocks, d.meta.locked.map((m) => ({ month: m, lockedBy: (d.employees.find((e) => ['finance', 'ceo'].includes(e.sysRole)) ?? d.employees[0]).id })));
    await ins(s.revenueRecords, d.revenue.map((r) => ({ id: r.id, customerId: r.cust, projectId: r.proj, month: r.month, amount: r.amount, kind: r.kind })));
    await ins(s.leads, d.leads.map((l) => ({ id: l.id, company: l.company, industry: l.industry, contact: l.contact, source: l.source, openedAt: l.opened, ownerId: l.owner, products: l.products, need: l.need, potential: l.potential, interest: l.interest, status: l.status, lastActivityAt: l.lastAct || null, nextActionType: l.nextType || null, nextAction: l.next || null, nextActionDue: l.nextDue || null, nextActionTime: l.nextTime || null, nextStage: l.nextStage || null, notes: l.notes })));
    await ins(s.salesActivities, d.leads.flatMap((l) => (l.activities || []).map((a, i) => ({ id: `sa_${l.id}_${i}`, leadId: l.id, kind: a.type || 'אחר', stage: a.stage || null, at: new Date(a.at || l.lastAct || Date.now()), byId: d.employees.some((e) => e.id === a.by) ? a.by : null, summary: a.note || null }))));
    await ins(s.opportunities, d.opps.map((o) => ({ id: o.id, leadId: o.lead, customerId: o.cust || null, name: o.name, product: o.product, setupAmount: o.setup, mrr: o.mrr, probability: o.prob, expectedClose: o.close, stage: o.stage, ownerId: o.owner, competitors: o.competitors, blockers: o.blockers, nextAction: o.next, lastActivityAt: o.lastAct })));
    await ins(s.quotations, d.quotes.map((q) => ({ id: q.id, opportunityId: q.opp, number: q.num, version: q.version, date: q.date, status: q.status, items: q.items, notes: q.notes, approvedBy: q.approvedBy })));
    console.log(`seeded: ${d.employees.length} employees, ${d.customers.length} customers, ${d.projects.length} projects, ${d.tasks.length} tasks, ${time.length} time entries`);
}

module.exports = { normalize, seed };
