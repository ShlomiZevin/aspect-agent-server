/**
 * Write operations shared by the REST API and the AI assistant.
 * Each one re-checks permissions, validates, writes, and audits – so an AI action is exactly as safe as a UI action.
 */
const { and, eq, sql } = require('drizzle-orm');
const { z } = require('zod');
const { db } = require('../db/client');
const s = require('../db/schema');
const { audit, newId } = require('../audit');
const { assert, can, scopeFor } = require('../auth/rbac');
const { snapshot } = require('./snapshot');
const { HttpError, notFound, parsePatch } = require('../http');
const { today } = require('./metrics');
const TASK_STATUSES = ['פתוחה', 'בביצוע', 'ממתינה ללקוח', 'ממתינה להחלטת הנהלה', 'בבדיקה', 'הושלמה'];
const PRIORITIES = ['נמוכה', 'רגילה', 'גבוהה', 'קריטית'];
const ACTIVITY_TYPES = ['פיתוח', 'אפיון', 'הטמעה', 'תמיכה', 'תחזוקה', 'הדרכה', 'ניהול פרויקט', 'פגישות לקוח', 'פעילות פנימית', 'מחקר ופיתוח', 'מכירות ושיווק', 'הדרכה עצמית', 'הנהלה ואדמיניסטרציה'];
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/* ---------- tasks ---------- */
const TaskInput = z.object({
    title: z.string().min(2).max(200),
    description: z.string().max(5000).optional(),
    customerId: z.string().nullish(), projectId: z.string().nullish(), parentId: z.string().nullish(),
    category: z.string().optional(), ownerId: z.string().nullish(),
    priority: z.enum(PRIORITIES).default('רגילה'), status: z.enum(TASK_STATUSES).default('פתוחה'),
    startDate: dateStr.nullish(), dueDate: dateStr.nullish(), estimateHours: z.number().min(0).max(2000).nullish(),
    percent: z.number().int().min(0).max(100).default(0), blockers: z.string().nullish(), billable: z.boolean().default(true),
    deliverable: z.string().nullish(), recurrence: z.string().nullish(), requiresApproval: z.boolean().default(false),
    participants: z.array(z.string()).default([]), dependsOn: z.array(z.string()).default([]),
});
async function createTask(u, raw, o = {}) {
    const i = TaskInput.parse(raw);
    const snap = await snapshot();
    const sc = scopeFor(u, snap);
    const proj = i.projectId ? snap.byId.proj.get(i.projectId) : undefined;
    if (i.projectId && !proj)
        throw notFound('פרויקט');
    if (proj)
        assert(sc.project(proj), 'יצירת משימה בפרויקט זה');
    const customerId = i.customerId ?? proj?.customerId ?? null;
    const [{ max }] = await db.select({ max: sql `coalesce(max(${s.tasks.num}), 1000)` }).from(s.tasks);
    const id = newId('t');
    const row = { id, num: Number(max) + 1, title: i.title, description: i.description ?? i.title, customerId, projectId: i.projectId ?? null, parentId: i.parentId ?? null, category: i.category ?? null, creatorId: u.employeeId, ownerId: i.ownerId ?? null, priority: i.priority, status: i.status, startDate: i.startDate ?? today(), dueDate: i.dueDate ?? null, estimateHours: i.estimateHours ?? null, percent: i.percent, blockers: i.blockers ?? null, billable: i.billable && !snap.byId.cust.get(customerId ?? '')?.isInternal, deliverable: i.deliverable ?? null, recurrence: i.recurrence ?? null, requiresApproval: i.requiresApproval };
    await db.insert(s.tasks).values(row);
    if (i.participants.length)
        await db.insert(s.taskParticipants).values(i.participants.map(e => ({ taskId: id, employeeId: e })));
    if (i.dependsOn.length)
        await db.insert(s.taskDependencies).values(i.dependsOn.map(d => ({ taskId: id, dependsOnId: d })));
    if (row.ownerId && row.ownerId !== u.employeeId)
        await notify(row.ownerId, 'task_assigned', `שויכה אליך משימה: ${row.title}`, `/tasks/${id}`);
    await audit(u, 'create', 'task', id, `#${row.num} ${row.title}`, { viaAi: o.viaAi, after: row });
    return row;
}
const TaskPatch = TaskInput.partial().extend({ comment: z.string().max(2000).optional() });
async function updateTask(u, id, raw, o = {}) {
    const i = parsePatch(TaskPatch, raw);
    const snap = await snapshot();
    const sc = scopeFor(u, snap);
    const t = snap.byId.task.get(id);
    if (!t || !sc.task(t))
        throw notFound('משימה');
    assert(sc.canEditTask(t), 'עדכון משימה זו');
    const { participants, dependsOn, comment, ...fields } = i;
    const patch = { ...fields, updatedAt: new Date() };
    if (fields.status === 'הושלמה')
        patch.percent = 100;
    await db.update(s.tasks).set(patch).where(eq(s.tasks.id, id));
    if (participants) {
        await db.delete(s.taskParticipants).where(eq(s.taskParticipants.taskId, id));
        if (participants.length)
            await db.insert(s.taskParticipants).values(participants.map(e => ({ taskId: id, employeeId: e })));
    }
    if (dependsOn) {
        await db.delete(s.taskDependencies).where(eq(s.taskDependencies.taskId, id));
        if (dependsOn.length)
            await db.insert(s.taskDependencies).values(dependsOn.map(d => ({ taskId: id, dependsOnId: d })));
    }
    if (comment)
        await db.insert(s.taskComments).values({ id: newId('cm'), taskId: id, authorId: u.employeeId, body: comment });
    if (fields.ownerId && fields.ownerId !== t.ownerId)
        await notify(fields.ownerId, 'task_transferred', `הועברה אליך משימה: ${t.title}`, `/tasks/${id}`);
    const action = fields.ownerId && fields.ownerId !== t.ownerId ? 'transfer' : fields.status && fields.status !== t.status ? 'status' : 'update';
    await audit(u, action, 'task', id, `#${t.num} ${Object.keys(i).join(', ')}`, { viaAi: o.viaAi, before: t, after: i });
    return { id, ...i };
}
/* ---------- time ---------- */
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
const TimeFields = z.object({
    employeeId: z.string().optional(), date: dateStr, hours: z.number().gt(0).max(16).optional(),
    startTime: hhmm.optional(), endTime: hhmm.optional(),
    customerId: z.string().nullish(), projectId: z.string().nullish(), taskId: z.string().nullish(),
    activityType: z.enum(ACTIVITY_TYPES).default('פיתוח'), description: z.string().min(2).max(1000),
    billable: z.boolean().optional(), source: z.enum(['manual', 'timer', 'task', 'ai', 'report']).default('manual'),
});
/** Editing a report: Zod refuses .partial() on a refined schema, so the rule sits on TimeInput only. */
const TimePatch = TimeFields.partial();
const TimeInput = TimeFields.refine(i => i.hours != null || (i.startTime && i.endTime), { message: 'יש לציין שעות או משעה–עד שעה' });
function hoursBetween(start, end) {
    const a = toMin(start), b = toMin(end);
    if (b <= a)
        throw new HttpError(400, 'שעת הסיום חייבת להיות אחרי שעת ההתחלה');
    return Math.round((b - a) / 60 * 100) / 100;
}
async function logTime(u, raw, o = {}) {
    const i = TimeInput.parse(raw);
    const snap = await snapshot();
    const sc = scopeFor(u, snap);
    const employeeId = i.employeeId ?? u.employeeId;
    if (employeeId === u.employeeId)
        assert(can(u, 'report'), 'דיווח שעות');
    if (i.startTime && i.endTime) {
        i.hours = hoursBetween(i.startTime, i.endTime);
        const a = toMin(i.startTime), b = toMin(i.endTime);
        const clash = snap.time.find(x => x.employeeId === employeeId && x.date === i.date && x.startTime && x.endTime && toMin(x.startTime) < b && a < toMin(x.endTime));
        if (clash)
            throw new HttpError(409, `חפיפה עם דיווח קיים ${clash.startTime}–${clash.endTime}`);
    }
    const hoursN = i.hours;
    assert(sc.canLogFor(employeeId), 'דיווח שעות עבור עובד אחר');
    if (snap.locked.has(i.date.slice(0, 7)) && !can(u, 'time.lock'))
        throw new HttpError(409, 'התקופה נעולה לדיווח');
    const task = i.taskId ? snap.byId.task.get(i.taskId) : undefined;
    if (i.taskId && !task)
        throw notFound('משימה');
    const projectId = i.projectId ?? task?.projectId ?? null;
    const proj = projectId ? snap.byId.proj.get(projectId) : undefined;
    const customerId = i.customerId ?? task?.customerId ?? proj?.customerId ?? snap.customers.find(c => c.isInternal)?.id;
    if (!customerId)
        throw new HttpError(400, 'יש לציין לקוח, פרויקט או משימה');
    const internal = snap.byId.cust.get(customerId)?.isInternal;
    const sameDay = snap.time.filter(x => x.employeeId === employeeId && x.date === i.date);
    const dup = !i.startTime && sameDay.find(x => x.hours === hoursN && (x.taskId ?? x.description) === (i.taskId ?? i.description));
    if (dup)
        throw new HttpError(409, 'נראה שזה דיווח כפול לאותו יום ואותה פעילות');
    const row = { id: newId('h'), employeeId, date: i.date, customerId, projectId, taskId: i.taskId ?? null, hours: hoursN, startTime: i.startTime ?? null, endTime: i.endTime ?? null, activityType: i.activityType, description: i.description, billable: internal ? false : (i.billable ?? task?.billable ?? true), status: 'pending', source: o.viaAi ? 'ai' : i.source };
    // Aspect: checked BEFORE the insert — the original inserted first, so the refused report stayed in.
    if (sameDay.reduce((t, x) => t + x.hours, 0) + hoursN > 16)
        throw new HttpError(400, 'סה״כ השעות ביום עולה על 16');
    await db.insert(s.timeEntries).values(row);
    if (task && task.status === 'פתוחה' && employeeId === task.ownerId)
        await db.update(s.tasks).set({ status: 'בביצוע', updatedAt: new Date() }).where(eq(s.tasks.id, task.id));
    const dayTotal = sameDay.reduce((t, x) => t + x.hours, 0) + hoursN;
    await audit(u, 'create', 'time_entry', row.id, `${row.hours} ש׳ · ${row.date} · ${row.description}`, { viaAi: o.viaAi, after: row });
    return { ...row, warning: dayTotal > 12 ? `סה״כ ${dayTotal} שעות ביום זה – חריג` : undefined };
}
async function decideTime(u, ids, decision, note) {
    const snap = await snapshot();
    const sc = scopeFor(u, snap);
    let n = 0;
    for (const id of ids) {
        const e = snap.time.find(x => x.id === id);
        if (!e)
            continue;
        assert(sc.canApproveTime(e), 'אישור שעות של עובד זה');
        if (e.employeeId === u.employeeId && u.role !== 'ceo')
            throw new HttpError(403, 'לא ניתן לאשר דיווח של עצמך');
        await db.update(s.timeEntries).set({ status: decision, updatedAt: new Date() }).where(eq(s.timeEntries.id, id));
        await db.insert(s.timesheetApprovals).values({ id: newId('ap'), timeEntryId: id, approverId: u.employeeId, decision, note });
        n++;
    }
    await audit(u, decision === 'approved' ? 'approve' : 'reject', 'time_entry', null, `${n} דיווחים`);
    return { updated: n };
}
/* ---------- leads ---------- */
const LeadInput = z.object({ company: z.string().min(2), industry: z.string().nullish(), contact: z.string().nullish(), source: z.string().nullish(), ownerId: z.string().nullish(), products: z.array(z.string()).default([]), need: z.string().nullish(), potential: z.number().nullish(), interest: z.string().nullish(), status: z.string().default('ליד חדש'), nextActionType: z.string().nullish(), nextAction: z.string().nullish(), nextActionDue: dateStr.nullish(), nextActionTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullish().or(z.literal('')), nextStage: z.string().nullish(), notes: z.string().nullish() });
async function createLead(u, raw, o = {}) {
    assert(can(u, 'sales'), 'יצירת לידים');
    const i = LeadInput.parse(raw);
    const row = { id: newId('l'), ...i, ownerId: i.ownerId ?? u.employeeId, lastActivityAt: today() };
    await db.insert(s.leads).values(row);
    await audit(u, 'create', 'lead', row.id, row.company, { viaAi: o.viaAi, after: row });
    return row;
}
/* ---------- notifications ---------- */
async function notify(employeeId, kind, title, link) {
    await db.insert(s.notifications).values({ id: newId('n'), employeeId, kind, title, link });
}
const markRead = (employeeId, id) => db.update(s.notifications).set({ read: true }).where(and(eq(s.notifications.id, id), eq(s.notifications.employeeId, employeeId)));

module.exports = { TASK_STATUSES, PRIORITIES, ACTIVITY_TYPES, TaskInput, createTask, TaskPatch, updateTask, TimeInput, TimePatch, hoursBetween, logTime, decideTime, LeadInput, createLead, notify, markRead };
/* ---------- time: reminder to whoever did not complete a week's report ---------- */
/**
 * POST /time/remind (and the management dashboard): one in-app notification per employee who did not
 * complete the week (default: last week, everyone missing that the caller may see) + one audit line.
 * Real Teams / Outlook sending comes later.
 */
const RemindInput = z.object({ employeeIds: z.array(z.string()).min(1).optional(), weekStart: dateStr.optional() });
async function remindTime(u, raw = {}, o = {}) {
    assert(can(u, 'time.approve'), 'שליחת תזכורת דיווח');
    const i = RemindInput.parse(raw ?? {});
    const m = require('./metrics');
    const snap = await snapshot();
    const sc = scopeFor(u, snap);
    const ws = i.weekStart ? m.weekStart(i.weekStart) : m.lastWeek()[0];
    const we = m.addDays(ws, 4);
    let pool = sc.employees().filter(e => e.active !== false);
    if (i.employeeIds) {
        for (const id of i.employeeIds) {
            const e = snap.byId.emp.get(id);
            if (!e)
                throw notFound('עובד');
            assert(sc.employee(e), `תזכורת ל${e.name}`);
        }
        pool = pool.filter(e => i.employeeIds.includes(e.id));
    }
    const comp = m.compliance(snap, pool, ws);
    const missing = comp.filter(c => !c.complete), skipped = comp.filter(c => c.complete).map(c => c.name);
    const [y, mo, d] = ws.split('-');
    for (const c of missing)
        await notify(c.employeeId, 'time_reminder', `תזכורת: חסר דיווח שעות לשבוע ${+d}.${+mo}.${y.slice(2)} (${m.r1(c.hours)} מתוך ${c.expected} שעות)`, '/time');
    if (missing.length)
        await audit(u, 'remind', 'time', null, `תזכורת דיווח שעות לשבוע ${ws} ל-${missing.length} עובדים: ${missing.map(c => c.name).join(', ')}`, { viaAi: o.viaAi, after: { week: [ws, we], employeeIds: missing.map(c => c.employeeId) } });
    return { sent: missing.length, names: missing.map(c => c.name), employeeIds: missing.map(c => c.employeeId), week: [ws, we], skipped };
}
module.exports.remindTime = remindTime;
module.exports.RemindInput = RemindInput;
