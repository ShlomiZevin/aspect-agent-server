/**
 * In-memory snapshot of operational data used by dashboards, reports and the AI tools.
 * For a ~50-person company this is a few thousand rows and keeps every calculation in one place.
 * Invalidated on every write. When volume grows, move the heavy aggregations to SQL views.
 */
const { db } = require('../db/client');
const s = require('../db/schema');
/**
 * Aspect: the original kept ONE snapshot per process, invalidated on writes. The platform server runs
 * several instances, so a write on one would leave the others stale. Here the snapshot lives for one
 * request only (AsyncLocalStorage, opened by index.js) and a write inside the request drops it.
 * Outside a request (scripts) every call loads fresh.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const requestScope = new AsyncLocalStorage();
const invalidate = () => { const store = requestScope.getStore(); if (store) store.snapshot = null; };
async function snapshot() {
    const store = requestScope.getStore();
    if (!store)
        return load();
    if (!store.snapshot)
        store.snapshot = load().catch(e => { store.snapshot = null; throw e; });
    return store.snapshot;
}
async function load() {
    const [emps, users, costs, custs, contacts, contracts, rates, projs, members, budgets, ms, tasks, parts, deps, time, revenue, absences, locks, partners, depts] = await Promise.all([
        db.select().from(s.employees), db.select().from(s.users), db.select().from(s.employeeCosts), db.select().from(s.customers), db.select().from(s.contacts),
        db.select().from(s.contracts), db.select().from(s.customerRates), db.select().from(s.projects), db.select().from(s.projectMembers), db.select().from(s.projectBudgets),
        db.select().from(s.milestones), db.select().from(s.tasks), db.select().from(s.taskParticipants), db.select().from(s.taskDependencies),
        db.select().from(s.timeEntries), db.select().from(s.revenueRecords), db.select().from(s.absences), db.select().from(s.periodLocks), db.select().from(s.partners), db.select().from(s.departments),
    ]);
    const latestCost = (id) => costs.filter(c => c.employeeId === id).sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1))[0];
    const employees = emps.map(e => ({ ...e, cost: latestCost(e.id)?.costPerHour ?? 0, billRate: latestCost(e.id)?.billRate ?? null, role: users.find(u => u.employeeId === e.id)?.systemRole ?? 'emp', department: depts.find(d => d.id === e.departmentId)?.name ?? null }));
    const customers = custs.map(c => {
        const k = contracts.find(x => x.customerId === c.id);
        return { ...c, rate: rates.find(r => r.customerId === c.id && !r.activityType)?.hourlyRate ?? 0, monthly: k?.monthlyFee ?? 0, bank: k?.hoursBank ?? null, partner: partners.find(p => p.id === c.partnerId)?.name ?? null, contacts: contacts.filter(x => x.customerId === c.id) };
    });
    const projects = projs.map(p => {
        const b = budgets.find(x => x.projectId === p.id);
        return { ...p, team: members.filter(m => m.projectId === p.id).map(m => m.employeeId), price: b?.price ?? null, costBudget: b?.costBudget ?? null, hoursBudget: b?.hoursBudget ?? null, directCosts: b?.directCosts ?? 0, milestones: ms.filter(m => m.projectId === p.id).sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1)) };
    });
    const taskList = tasks.map(t => ({ ...t, participants: parts.filter(x => x.taskId === t.id).map(x => x.employeeId), deps: deps.filter(x => x.taskId === t.id).map(x => x.dependsOnId) }));
    return {
        employees, customers, projects, tasks: taskList, time, revenue, absences, locked: new Set(locks.map(l => l.month)),
        byId: { emp: new Map(employees.map(e => [e.id, e])), cust: new Map(customers.map(c => [c.id, c])), proj: new Map(projects.map(p => [p.id, p])), task: new Map(taskList.map(t => [t.id, t])) },
    };
}

module.exports = { invalidate, snapshot, requestScope };
