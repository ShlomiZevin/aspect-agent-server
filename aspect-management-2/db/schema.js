/**
 * Aspect AI – central data model (spec §18).
 * Postgres via Drizzle ORM. Every table carries ids, timestamps and is referenced by audit_logs.
 */
const { pgSchema, customType, text, integer, boolean, date, timestamp, jsonb, primaryKey, index, uniqueIndex } = require('drizzle-orm/pg-core');
/**
 * Aspect: every table lives in the Postgres schema `am2` of the platform DB, so names
 * like users / tasks never meet the platform's own (migration 078).
 */
const am2 = pgSchema('am2');
const pgTable = (name, columns, extra) => am2.table(name, columns, extra);
/**
 * Aspect: numeric(…) read as a JS number. The original used Drizzle's numeric mode 'number',
 * which the platform's Drizzle (0.36) does not have — without this, money and hours arrive as strings.
 */
const numericNumber = (precision, scale) => customType({
    dataType: () => `numeric(${precision}, ${scale})`,
    fromDriver: (v) => (v == null ? v : Number(v)),
    toDriver: (v) => v,
});
const money = (name) => numericNumber(14, 2)(name);
const hours = (name) => numericNumber(8, 2)(name);
const stamps = {
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
};
/* ---------- organisation ---------- */
const departments = pgTable('departments', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    managerId: text('manager_id'),
});
/** System roles used by RBAC (spec §16). */
const SYSTEM_ROLES = ['ceo', 'admin', 'dept', 'pm', 'emp', 'finance', 'sales'];
const employees = pgTable('employees', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    title: text('title'),
    departmentId: text('department_id').references(() => departments.id),
    managerId: text('manager_id'),
    startDate: date('start_date'),
    fte: integer('fte').default(100).notNull(),
    hoursPerWeek: hours('hours_per_week').default(43).notNull(),
    skills: jsonb('skills').$type().default([]).notNull(),
    active: boolean('active').default(true).notNull(),
    ...stamps,
}, t => [uniqueIndex('employees_email_uq').on(t.email)]);
/** Login identity. One user per employee; role drives permissions. */
const users = pgTable('users', {
    id: text('id').primaryKey(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
    email: text('email').notNull(),
    systemRole: text('system_role').$type().notNull(),
    externalId: text('external_id'), // Entra ID object id (OIDC "oid")
    active: boolean('active').default(true).notNull(),
    extraPermissions: jsonb('extra_permissions').$type().default([]).notNull(),
    deniedPermissions: jsonb('denied_permissions').$type().default([]).notNull(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    ...stamps,
}, t => [uniqueIndex('users_email_uq').on(t.email)]);
/** Editable role → permission matrix (admin screen). A role with no rows falls back to the defaults in rbac.ts. */
const rolePermissions = pgTable('role_permissions', {
    role: text('role').notNull(),
    permission: text('permission').notNull(),
}, t => [primaryKey({ columns: [t.role, t.permission] })]);
/** Sensitive: visible to finance / CEO only. Effective-dated so history is kept. */
const employeeCosts = pgTable('employee_costs', {
    id: text('id').primaryKey(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
    validFrom: date('valid_from').notNull(),
    costPerHour: money('cost_per_hour').notNull(),
    billRate: money('bill_rate'),
});
const absences = pgTable('absences', {
    id: text('id').primaryKey(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    kind: text('kind').notNull(),
});
/* ---------- customers ---------- */
/** Sales channel: Aspect direct, or a software partner the customer came through (Verifone, Priority…). */
const partners = pgTable('partners', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    isDirect: boolean('is_direct').default(false).notNull(), // the "Aspect – direct" channel; default for new customers
}, t => [uniqueIndex('partners_name_uq').on(t.name)]);
const customers = pgTable('customers', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    industry: text('industry'),
    status: text('status').default('פעיל').notNull(),
    accountManagerId: text('account_manager_id').references(() => employees.id),
    partnerId: text('partner_id').references(() => partners.id),
    engagementModel: text('engagement_model').notNull(), // פרויקט | בנק שעות | ריטיינר | SaaS | פנימי
    sla: text('sla'),
    products: jsonb('products').$type().default([]).notNull(),
    notes: text('notes'),
    isInternal: boolean('is_internal').default(false).notNull(),
    ...stamps,
}, t => [uniqueIndex('customers_name_uq').on(t.name)]);
const contacts = pgTable('contacts', {
    id: text('id').primaryKey(),
    customerId: text('customer_id').references(() => customers.id, { onDelete: 'cascade' }),
    leadId: text('lead_id'),
    name: text('name').notNull(),
    role: text('role'),
    email: text('email'),
    phone: text('phone'),
});
const contracts = pgTable('contracts', {
    id: text('id').primaryKey(),
    customerId: text('customer_id').references(() => customers.id).notNull(),
    kind: text('kind').notNull(),
    startDate: date('start_date'),
    endDate: date('end_date'),
    monthlyFee: money('monthly_fee'),
    hoursBank: hours('hours_bank'),
    terms: text('terms'),
});
/** Billing rates per customer (optionally per activity type). */
const customerRates = pgTable('customer_rates', {
    id: text('id').primaryKey(),
    customerId: text('customer_id').references(() => customers.id).notNull(),
    activityType: text('activity_type'), // null = default rate
    hourlyRate: money('hourly_rate').notNull(),
    validFrom: date('valid_from').notNull(),
});
/* ---------- projects ---------- */
const projects = pgTable('projects', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    customerId: text('customer_id').references(() => customers.id).notNull(),
    type: text('type').notNull(),
    description: text('description'),
    pmId: text('pm_id').references(() => employees.id),
    startDate: date('start_date'),
    endDate: date('end_date'),
    status: text('status').default('בתכנון').notNull(),
    progress: integer('progress').default(0).notNull(),
    risks: jsonb('risks').$type().default([]).notNull(),
    ...stamps,
}, t => [index('projects_customer_idx').on(t.customerId)]);
const projectMembers = pgTable('project_members', {
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }).notNull(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
}, t => [primaryKey({ columns: [t.projectId, t.employeeId] })]);
const projectBudgets = pgTable('project_budgets', {
    projectId: text('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
    price: money('price'),
    costBudget: money('cost_budget'),
    hoursBudget: hours('hours_budget'),
    directCosts: money('direct_costs').default(0).notNull(),
});
const milestones = pgTable('milestones', {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }).notNull(),
    name: text('name').notNull(),
    dueDate: date('due_date').notNull(),
    done: boolean('done').default(false).notNull(),
    billingAmount: money('billing_amount'),
});
/* ---------- tasks ---------- */
const tasks = pgTable('tasks', {
    id: text('id').primaryKey(),
    num: integer('num').notNull(),
    parentId: text('parent_id'), // sub-task
    title: text('title').notNull(),
    description: text('description'),
    customerId: text('customer_id').references(() => customers.id),
    projectId: text('project_id').references(() => projects.id),
    category: text('category'),
    creatorId: text('creator_id').references(() => employees.id),
    ownerId: text('owner_id').references(() => employees.id),
    priority: text('priority').default('רגילה').notNull(),
    status: text('status').default('פתוחה').notNull(),
    openedAt: date('opened_at').defaultNow().notNull(),
    startDate: date('start_date'),
    dueDate: date('due_date'),
    estimateHours: hours('estimate_hours'),
    percent: integer('percent').default(0).notNull(),
    blockers: text('blockers'),
    billable: boolean('billable').default(true).notNull(),
    deliverable: text('deliverable'),
    recurrence: text('recurrence'), // RRULE for recurring tasks
    requiresApproval: boolean('requires_approval').default(false).notNull(),
    ...stamps,
}, t => [uniqueIndex('tasks_num_uq').on(t.num), index('tasks_owner_idx').on(t.ownerId), index('tasks_project_idx').on(t.projectId)]);
const taskParticipants = pgTable('task_participants', {
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }).notNull(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
}, t => [primaryKey({ columns: [t.taskId, t.employeeId] })]);
const taskDependencies = pgTable('task_dependencies', {
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }).notNull(),
    dependsOnId: text('depends_on_id').references(() => tasks.id, { onDelete: 'cascade' }).notNull(),
}, t => [primaryKey({ columns: [t.taskId, t.dependsOnId] })]);
const taskComments = pgTable('task_comments', {
    id: text('id').primaryKey(),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }).notNull(),
    authorId: text('author_id').references(() => employees.id).notNull(),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
/* ---------- time ---------- */
const timeEntries = pgTable('time_entries', {
    id: text('id').primaryKey(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
    date: date('date').notNull(),
    customerId: text('customer_id').references(() => customers.id).notNull(),
    projectId: text('project_id').references(() => projects.id),
    taskId: text('task_id').references(() => tasks.id),
    hours: hours('hours').notNull(),
    startTime: text('start_time'), // HH:MM, from the quick report screen
    endTime: text('end_time'),
    activityType: text('activity_type').notNull(),
    description: text('description').notNull(),
    billable: boolean('billable').default(true).notNull(),
    status: text('status').$type().default('pending').notNull(),
    source: text('source').$type().default('manual').notNull(),
    ...stamps,
}, t => [index('time_emp_date_idx').on(t.employeeId, t.date), index('time_project_idx').on(t.projectId), index('time_customer_idx').on(t.customerId)]);
const timesheetApprovals = pgTable('timesheet_approvals', {
    id: text('id').primaryKey(),
    timeEntryId: text('time_entry_id').references(() => timeEntries.id, { onDelete: 'cascade' }).notNull(),
    approverId: text('approver_id').references(() => employees.id).notNull(),
    decision: text('decision').$type().notNull(),
    note: text('note'),
    decidedAt: timestamp('decided_at', { withTimezone: true }).defaultNow().notNull(),
});
/** Locked reporting periods (YYYY-MM). */
const periodLocks = pgTable('period_locks', {
    month: text('month').primaryKey(),
    lockedBy: text('locked_by').references(() => employees.id).notNull(),
    lockedAt: timestamp('locked_at', { withTimezone: true }).defaultNow().notNull(),
});
const resourceAllocations = pgTable('resource_allocations', {
    id: text('id').primaryKey(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
    projectId: text('project_id').references(() => projects.id).notNull(),
    weekStart: date('week_start').notNull(),
    plannedHours: hours('planned_hours').notNull(),
});
/* ---------- money ---------- */
const revenueRecords = pgTable('revenue_records', {
    id: text('id').primaryKey(),
    customerId: text('customer_id').references(() => customers.id).notNull(),
    projectId: text('project_id').references(() => projects.id),
    month: text('month').notNull(), // YYYY-MM recognition month
    amount: money('amount').notNull(),
    kind: text('kind').notNull(), // חוזרת | שעות | אבן דרך | אחר
    source: text('source').default('manual').notNull(), // manual | erp
    externalRef: text('external_ref'),
}, t => [index('revenue_month_idx').on(t.month)]);
/* ---------- documents, notifications, audit, AI ---------- */
const documents = pgTable('documents', {
    id: text('id').primaryKey(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    uploadedBy: text('uploaded_by').references(() => employees.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
const notifications = pgTable('notifications', {
    id: text('id').primaryKey(),
    employeeId: text('employee_id').references(() => employees.id).notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    link: text('link'),
    read: boolean('read').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
const auditLogs = pgTable('audit_logs', {
    id: text('id').primaryKey(),
    at: timestamp('at', { withTimezone: true }).defaultNow().notNull(),
    actorId: text('actor_id'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    summary: text('summary'),
    viaAi: boolean('via_ai').default(false).notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
}, t => [index('audit_entity_idx').on(t.entityType, t.entityId), index('audit_at_idx').on(t.at)]);
const aiInsights = pgTable('ai_insights', {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    severity: text('severity').notNull(),
    text: text('text').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    data: jsonb('data'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
/** Write actions proposed by the AI wait here until the user confirms them. */
const aiPendingActions = pgTable('ai_pending_actions', {
    id: text('id').primaryKey(),
    actorId: text('actor_id').references(() => employees.id).notNull(),
    tool: text('tool').notNull(),
    input: jsonb('input').notNull(),
    preview: jsonb('preview').notNull(),
    status: text('status').$type().default('pending').notNull(),
    result: jsonb('result'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
});
/* ---------- phase 2: CRM & sales ---------- */
const leads = pgTable('leads', {
    id: text('id').primaryKey(),
    company: text('company').notNull(),
    industry: text('industry'),
    contact: text('contact'),
    source: text('source'),
    openedAt: date('opened_at').defaultNow().notNull(),
    ownerId: text('owner_id').references(() => employees.id),
    products: jsonb('products').$type().default([]).notNull(),
    need: text('need'),
    potential: money('potential'),
    interest: text('interest'),
    status: text('status').default('ליד חדש').notNull(),
    lastActivityAt: date('last_activity_at'),
    nextActionType: text('next_action_type'), // שיחת טלפון | פגישה | הדגמה | ...
    nextAction: text('next_action'),
    nextActionDue: date('next_action_due'),
    nextActionTime: text('next_action_time'), // HH:MM
    nextStage: text('next_stage'), // the stage the lead moves to if the next step succeeds
    notes: text('notes'),
    ...stamps,
});
const opportunities = pgTable('opportunities', {
    id: text('id').primaryKey(),
    leadId: text('lead_id').references(() => leads.id),
    customerId: text('customer_id').references(() => customers.id),
    name: text('name').notNull(),
    product: text('product'),
    setupAmount: money('setup_amount').default(0).notNull(),
    mrr: money('mrr').default(0).notNull(),
    probability: integer('probability').default(20).notNull(),
    expectedClose: date('expected_close'),
    stage: text('stage').notNull(),
    ownerId: text('owner_id').references(() => employees.id),
    competitors: text('competitors'),
    blockers: text('blockers'),
    nextAction: text('next_action'),
    lastActivityAt: date('last_activity_at'),
    lostReason: text('lost_reason'),
    ...stamps,
});
const quotations = pgTable('quotations', {
    id: text('id').primaryKey(),
    opportunityId: text('opportunity_id').references(() => opportunities.id),
    number: text('number').notNull(),
    version: integer('version').default(1).notNull(),
    date: date('date').notNull(),
    status: text('status').default('טיוטה').notNull(),
    items: jsonb('items').$type().notNull(),
    notes: text('notes'),
    approvedBy: text('approved_by').references(() => employees.id),
    convertedProjectId: text('converted_project_id'),
    ...stamps,
});
const salesActivities = pgTable('sales_activities', {
    id: text('id').primaryKey(),
    leadId: text('lead_id').references(() => leads.id),
    opportunityId: text('opportunity_id').references(() => opportunities.id),
    kind: text('kind').notNull(), // call | meeting | email | demo
    stage: text('stage'), // stage the lead moved to after this activity
    at: timestamp('at', { withTimezone: true }).notNull(),
    byId: text('by_id').references(() => employees.id),
    summary: text('summary'),
});

module.exports = { departments, SYSTEM_ROLES, employees, users, rolePermissions, employeeCosts, absences, partners, customers, contacts, contracts, customerRates, projects, projectMembers, projectBudgets, milestones, tasks, taskParticipants, taskDependencies, taskComments, timeEntries, timesheetApprovals, periodLocks, resourceAllocations, revenueRecords, documents, notifications, auditLogs, aiInsights, aiPendingActions, leads, opportunities, quotations, salesActivities };

/* ---------- Aspect (group 1): access requests (migration 090_am2_access_requests) ----------
 * Someone signed in on the platform's Aspect sign-in but has no user here: each try is recorded,
 * and the admin links them to an employee ("בקשות גישה") or dismisses them. */
const accessRequests = pgTable('access_requests', {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    name: text('name'),
    firstAt: timestamp('first_at', { withTimezone: true }).defaultNow().notNull(),
    lastAt: timestamp('last_at', { withTimezone: true }).defaultNow().notNull(),
    attempts: integer('attempts').default(1).notNull(),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
}, t => [uniqueIndex('access_requests_email_uq').on(t.email)]);
Object.assign(module.exports, { accessRequests });
