/** Phase 2 – leads (§11), pipeline (§12), quotations (§13). */
const { Router } = require('express');
const { z } = require('zod');
const { eq } = require('drizzle-orm');
const { db } = require('../db/client');
const s = require('../db/schema');
const { h, body, parsePatch, notFound, HttpError } = require('../http');
const { assert, can } = require('../auth/rbac');
const { createLead, LeadInput } = require('../services/actions');
const { audit, newId } = require('../audit');
const m = require('../services/metrics');
const sales = Router();
sales.use((req, _res, next) => { if (!req.user || !(can(req.user, 'sales') || can(req.user, 'finance.read')))
    return next(new HttpError(403, 'אין הרשאה למודול המכירות')); next(); });
const writer = (u) => assert(can(u, 'sales'), 'עריכת נתוני מכירות');
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const CLOSED = ['זכייה', 'הפסד'];
/** "פעילות אחרונה" is editable: the date that was sent, else today (only when the field was not sent at all). */
const lastAct = (raw, i) => Object.hasOwn(raw ?? {}, 'lastActivityAt') ? i.lastActivityAt ?? null : m.today();
sales.get('/leads', h(async () => {
    const [ls, acts] = await Promise.all([db.select().from(s.leads), db.select().from(s.salesActivities)]);
    return ls.map(l => ({ ...l, activities: acts.filter(a => a.leadId === l.id).sort((a, b) => +a.at - +b.at) }));
}));
/** Log a completed activity, move the lead to a new stage, and schedule the next step – in one call. */
sales.post('/leads/:id/activities', h(async (req) => {
    writer(req.user);
    const id = String(req.params.id);
    const i = body(z.object({ type: z.string(), note: z.string().optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), stage: z.string().optional(),
        next: z.object({ type: z.string(), action: z.string().optional(), due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), time: z.string().optional(), stage: z.string().optional() }).nullable() }), req);
    const [l] = await db.select().from(s.leads).where(eq(s.leads.id, id));
    if (!l)
        throw notFound('ליד');
    const date = i.date ?? m.today();
    await db.insert(s.salesActivities).values({ id: newId('sa'), leadId: id, kind: i.type, stage: i.stage && i.stage !== l.status ? i.stage : null, at: new Date(date), byId: req.user.employeeId, summary: i.note });
    await db.update(s.leads).set({ status: i.stage ?? l.status, lastActivityAt: date, nextActionType: i.next?.type ?? null, nextAction: i.next?.action ?? null, nextActionDue: i.next?.due ?? null, nextActionTime: i.next?.time || null, nextStage: i.next?.stage || null, updatedAt: new Date() }).where(eq(s.leads.id, id));
    await audit(req.user, 'activity', 'lead', id, `${i.type}${i.stage && i.stage !== l.status ? ` → ${i.stage}` : ''}`);
    return { ok: true };
}));
sales.post('/leads', h(async (req) => {
    const la = z.object({ lastActivityAt: dateStr.nullish() }).parse(req.body ?? {}).lastActivityAt;
    const row = await createLead(req.user, req.body);
    if (la && la !== row.lastActivityAt) {
        await db.update(s.leads).set({ lastActivityAt: la }).where(eq(s.leads.id, row.id));
        row.lastActivityAt = la;
    }
    return row;
}));
const LeadPatch = LeadInput.partial().extend({ lastActivityAt: dateStr.nullish() });
sales.patch('/leads/:id', h(async (req) => { writer(req.user); const i = parsePatch(LeadPatch, req.body); const id = String(req.params.id); await db.update(s.leads).set({ ...i, lastActivityAt: lastAct(req.body, i), updatedAt: new Date() }).where(eq(s.leads.id, id)); await audit(req.user, 'update', 'lead', id, Object.keys(i).join(', '), { after: i }); return { ok: true }; }));
/** Delete a lead only when no opportunity was opened from it (rule: otherwise mark it הפסד / מוקפא). Its own activity log goes with it. */
sales.delete('/leads/:id', h(async (req) => {
    writer(req.user);
    const id = String(req.params.id);
    const [l] = await db.select().from(s.leads).where(eq(s.leads.id, id));
    if (!l)
        throw notFound('ליד');
    const opps = await db.select({ id: s.opportunities.id }).from(s.opportunities).where(eq(s.opportunities.leadId, id));
    if (opps.length)
        throw new HttpError(409, `לליד יש ${opps.length === 1 ? 'הזדמנות מכירה' : `${opps.length} הזדמנויות מכירה`} ולכן אי אפשר למחוק אותו. אפשר לשנות את השלב שלו ל"הפסד" או "מוקפא".`);
    await db.delete(s.salesActivities).where(eq(s.salesActivities.leadId, id));
    await db.delete(s.leads).where(eq(s.leads.id, id));
    await audit(req.user, 'delete', 'lead', id, l.company, { before: l });
    return { ok: true };
}));
const OppInput = z.object({ leadId: z.string().nullish(), customerId: z.string().nullish(), name: z.string(), product: z.string().nullish(), setupAmount: z.number().default(0), mrr: z.number().default(0), probability: z.number().int().min(0).max(100).default(20), expectedClose: z.string().nullish(), stage: z.string(), ownerId: z.string().nullish(), competitors: z.string().nullish(), blockers: z.string().nullish(), nextAction: z.string().nullish(), lostReason: z.string().nullish(), lastActivityAt: dateStr.nullish() });
sales.get('/opportunities', h(async () => {
    const [rows, ls, qs] = await Promise.all([db.select().from(s.opportunities), db.select().from(s.leads), db.select({ status: s.quotations.status }).from(s.quotations)]);
    const open = rows.filter(o => !CLOSED.includes(o.stage));
    const value = (o) => o.setupAmount + o.mrr * 12;
    // Conversion: every closed opportunity, plus leads closed without one (a lead and its own opportunity count once).
    const withOpp = new Set(rows.map(o => o.leadId).filter(Boolean));
    const bare = ls.filter(l => !withOpp.has(l.id));
    const wonAll = rows.filter(o => o.stage === 'זכייה').length + bare.filter(l => l.status === 'זכייה').length, lostAll = rows.filter(o => o.stage === 'הפסד').length + bare.filter(l => l.status === 'הפסד').length;
    const cycle = ls.filter(l => CLOSED.includes(l.status) && l.lastActivityAt && l.openedAt).map(l => m.daysBetween(l.openedAt, l.lastActivityAt));
    const mrrPotential = m.sum(open, o => o.mrr);
    return { opportunities: rows.map(o => ({ ...o, stalled: !CLOSED.includes(o.stage) && !!o.lastActivityAt && m.daysBetween(o.lastActivityAt, m.today()) > 14 })),
        metrics: { pipeline: m.sum(open, value), weighted: m.sum(open, o => value(o) * o.probability / 100), mrrPotential, arrPotential: mrrPotential * 12, forecastSetup: m.sum(open, o => o.setupAmount * o.probability / 100), won: rows.filter(o => o.stage === 'זכייה').length, lost: rows.filter(o => o.stage === 'הפסד').length,
            open: open.length, conversion: { won: wonAll, lost: lostAll, rate: wonAll + lostAll ? wonAll / (wonAll + lostAll) : null }, cycleDays: cycle.length ? Math.round(m.sum(cycle, x => x) / cycle.length) : null, openQuotes: qs.filter(q => ['טיוטה', 'נשלחה'].includes(q.status)).length } };
}));
sales.post('/opportunities', h(async (req) => { writer(req.user); const i = body(OppInput, req); const row = { id: newId('o'), ...i, ownerId: i.ownerId ?? req.user.employeeId, lastActivityAt: i.lastActivityAt ?? m.today() }; await db.insert(s.opportunities).values(row); await audit(req.user, 'create', 'opportunity', row.id, row.name); return row; }));
sales.patch('/opportunities/:id', h(async (req) => { writer(req.user); const i = parsePatch(OppInput.partial(), req.body); const id = String(req.params.id); const patch = { ...i, lastActivityAt: lastAct(req.body, i), updatedAt: new Date() }; if (i.stage === 'זכייה')
    patch.probability = 100; if (i.stage === 'הפסד')
    patch.probability = 0; await db.update(s.opportunities).set(patch).where(eq(s.opportunities.id, id)); await audit(req.user, 'update', 'opportunity', id, Object.keys(i).join(', '), { after: i }); return { ok: true }; }));
/** Delete an opportunity only when no quotation was made for it (otherwise move it to הפסד). Its activity rows go with it. */
sales.delete('/opportunities/:id', h(async (req) => {
    writer(req.user);
    const id = String(req.params.id);
    const [o] = await db.select().from(s.opportunities).where(eq(s.opportunities.id, id));
    if (!o)
        throw notFound('הזדמנות');
    const qs = await db.select({ id: s.quotations.id }).from(s.quotations).where(eq(s.quotations.opportunityId, id));
    if (qs.length)
        throw new HttpError(409, `להזדמנות יש ${qs.length === 1 ? 'הצעת מחיר' : `${qs.length} הצעות מחיר`} ולכן אי אפשר למחוק אותה. אפשר להעביר אותה לשלב "הפסד".`);
    await db.delete(s.salesActivities).where(eq(s.salesActivities.opportunityId, id));
    await db.delete(s.opportunities).where(eq(s.opportunities.id, id));
    await audit(req.user, 'delete', 'opportunity', id, o.name, { before: o });
    return { ok: true };
}));
const Item = z.object({ desc: z.string(), qty: z.number(), price: z.number(), recurring: z.boolean() });
sales.get('/quotations', h(async () => db.select().from(s.quotations)));
sales.post('/quotations', h(async (req) => {
    writer(req.user);
    const i = body(z.object({ opportunityId: z.string().nullish(), items: z.array(Item).min(1), notes: z.string().nullish() }), req);
    const count = (await db.select().from(s.quotations)).length;
    const row = { id: newId('q'), number: `Q-${m.today().slice(0, 4)}-${String(count + 1).padStart(3, '0')}`, version: 1, date: m.today(), status: 'טיוטה', ...i };
    await db.insert(s.quotations).values(row);
    await audit(req.user, 'create', 'quotation', row.id, row.number);
    return row;
}));
sales.patch('/quotations/:id', h(async (req) => { writer(req.user); const id = String(req.params.id); const i = parsePatch(z.object({ items: z.array(Item).min(1).optional(), notes: z.string().nullish(), status: z.enum(['טיוטה', 'נשלחה', 'אושרה', 'נדחתה']).optional(), opportunityId: z.string().nullish() }), req.body); const [q] = await db.select().from(s.quotations).where(eq(s.quotations.id, id)); if (!q)
    throw notFound('הצעה'); if (i.status === 'נשלחה' && !q.approvedBy)
    throw new HttpError(409, 'לא ניתן לשלוח הצעה שלא אושרה ע״י גורם מוסמך'); if (i.opportunityId && !(await db.select({ id: s.opportunities.id }).from(s.opportunities).where(eq(s.opportunities.id, i.opportunityId))).length)
    throw notFound('הזדמנות'); const patch = { ...i, updatedAt: new Date() }; if (i.status === 'נשלחה' && q.status !== 'נשלחה')
    patch.date = m.today(); await db.update(s.quotations).set(patch).where(eq(s.quotations.id, id)); await audit(req.user, 'update', 'quotation', id, q.number, { after: i }); return { ok: true }; }));
sales.post('/quotations/:id/version', h(async (req) => { writer(req.user); const [q] = await db.select().from(s.quotations).where(eq(s.quotations.id, String(req.params.id))); if (!q)
    throw notFound('הצעה'); const row = { ...q, id: newId('q'), version: q.version + 1, date: m.today(), status: 'טיוטה', approvedBy: null, createdAt: new Date(), updatedAt: new Date() }; await db.insert(s.quotations).values(row); await audit(req.user, 'version', 'quotation', row.id, `${q.number} v${row.version}`); return row; }));
sales.post('/quotations/:id/approve', h(async (req) => { assert(can(req.user, 'quote.approve'), 'אישור הצעות מחיר'); const id = String(req.params.id); await db.update(s.quotations).set({ approvedBy: req.user.employeeId }).where(eq(s.quotations.id, id)); await audit(req.user, 'approve', 'quotation', id, 'אישור הצעה'); return { ok: true }; }));
/** A sent quote's outcome without converting: won → quote אושרה + its opportunity זכייה; lost → quote נדחתה + opportunity הפסד (probability 0). */
sales.post('/quotations/:id/outcome', h(async (req) => {
    writer(req.user);
    const { result } = body(z.object({ result: z.enum(['won', 'lost']) }), req);
    const [q] = await db.select().from(s.quotations).where(eq(s.quotations.id, String(req.params.id)));
    if (!q)
        throw notFound('הצעה');
    if (q.status !== 'נשלחה')
        throw new HttpError(409, 'אפשר לסמן זכייה או הפסד רק בהצעה שנשלחה ללקוח');
    const won = result === 'won';
    await db.update(s.quotations).set({ status: won ? 'אושרה' : 'נדחתה', updatedAt: new Date() }).where(eq(s.quotations.id, q.id));
    if (q.opportunityId)
        await db.update(s.opportunities).set({ stage: won ? 'זכייה' : 'הפסד', probability: won ? 100 : 0, lastActivityAt: m.today(), updatedAt: new Date() }).where(eq(s.opportunities.id, q.opportunityId));
    await audit(req.user, won ? 'won' : 'lost', 'quotation', q.id, `${q.number} · ${won ? 'זכייה' : 'הפסד'}`);
    return { ok: true, status: won ? 'אושרה' : 'נדחתה' };
}));
/** Won deal → customer (if new) + project, in one step (spec §13). Also from an אושרה quote. */
sales.post('/quotations/:id/convert', h(async (req) => {
    writer(req.user);
    const [q] = await db.select().from(s.quotations).where(eq(s.quotations.id, String(req.params.id)));
    if (!q)
        throw notFound('הצעה');
    if (q.convertedProjectId)
        throw new HttpError(409, 'ההצעה כבר הומרה');
    if (q.status === 'נדחתה')
        throw new HttpError(409, 'ההצעה נדחתה – אי אפשר להמיר אותה לפרויקט');
    const [o] = q.opportunityId ? await db.select().from(s.opportunities).where(eq(s.opportunities.id, q.opportunityId)) : [];
    const [lead] = o?.leadId ? await db.select().from(s.leads).where(eq(s.leads.id, o.leadId)) : [];
    const setup = m.sum(q.items.filter(i => !i.recurring), i => i.qty * i.price), monthly = m.sum(q.items.filter(i => i.recurring), i => i.qty * i.price);
    let customerId = o?.customerId ?? null;
    if (!customerId) {
        customerId = newId('c');
        const [direct] = await db.select().from(s.partners).where(eq(s.partners.isDirect, true));
        await db.insert(s.customers).values({ id: customerId, name: lead?.company ?? o?.name ?? 'לקוח חדש', industry: lead?.industry, status: 'פעיל', accountManagerId: o?.ownerId, partnerId: direct?.id ?? null, engagementModel: monthly ? 'SaaS' : 'פרויקט', products: o?.product ? [o.product] : [], notes: `נוצר מהצעה ${q.number}` });
        if (monthly)
            await db.insert(s.contracts).values({ id: newId('k'), customerId, kind: 'SaaS', startDate: m.today(), monthlyFee: monthly });
        if (lead?.contact)
            await db.insert(s.contacts).values({ id: newId('ct'), customerId, name: lead.contact });
    }
    const projectId = newId('p');
    await db.insert(s.projects).values({ id: projectId, name: o?.name ?? q.number, customerId, type: 'פרויקט הקמה והטמעה', status: 'בתכנון', startDate: m.today(), endDate: m.addDays(m.today(), 120) });
    await db.insert(s.projectBudgets).values({ projectId, price: setup, costBudget: Math.round(setup * 0.7), hoursBudget: Math.round(setup / 400) });
    await db.insert(s.milestones).values([{ id: newId('ms'), projectId, name: 'אפיון', dueDate: m.addDays(m.today(), 30) }, { id: newId('ms'), projectId, name: 'עלייה לאוויר', dueDate: m.addDays(m.today(), 120) }]);
    await db.update(s.quotations).set({ status: 'אושרה', convertedProjectId: projectId }).where(eq(s.quotations.id, q.id));
    if (o)
        await db.update(s.opportunities).set({ stage: 'זכייה', probability: 100, customerId, lastActivityAt: m.today() }).where(eq(s.opportunities.id, o.id));
    if (lead)
        await db.update(s.leads).set({ status: 'זכייה', lastActivityAt: m.today() }).where(eq(s.leads.id, lead.id));
    await audit(req.user, 'convert', 'quotation', q.id, `${q.number} → פרויקט ${projectId}`);
    return { customerId, projectId };
}));

module.exports = { sales };
