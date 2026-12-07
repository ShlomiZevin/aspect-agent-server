-- Aspect Management 2 — Itzik's own management platform (aspect-management-2/).
-- Every table lives in the Postgres schema am2 of the platform DB, so names like
-- users / tasks never meet the platform's own. Derived from his Drizzle migrations
-- (server/drizzle/0000 + 0001 in the package he sent), schema-qualified, in one transaction.
-- Run: node db/migrations/run-078-aspect-management-2.js   (it skips when am2 exists)

BEGIN;

CREATE SCHEMA am2;

-- his 0000_powerful_moonstone.sql
CREATE TABLE "am2"."absences" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"kind" text NOT NULL
);

CREATE TABLE "am2"."ai_insights" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"text" text NOT NULL,
	"entity_type" text,
	"entity_id" text,
	"data" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."ai_pending_actions" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"tool" text NOT NULL,
	"input" jsonb NOT NULL,
	"preview" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);

CREATE TABLE "am2"."audit_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" text,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text,
	"summary" text,
	"via_ai" boolean DEFAULT false NOT NULL,
	"before" jsonb,
	"after" jsonb
);

CREATE TABLE "am2"."contacts" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text,
	"lead_id" text,
	"name" text NOT NULL,
	"role" text,
	"email" text,
	"phone" text
);

CREATE TABLE "am2"."contracts" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL,
	"kind" text NOT NULL,
	"start_date" date,
	"end_date" date,
	"monthly_fee" numeric(14, 2),
	"hours_bank" numeric(8, 2),
	"terms" text
);

CREATE TABLE "am2"."customer_rates" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL,
	"activity_type" text,
	"hourly_rate" numeric(14, 2) NOT NULL,
	"valid_from" date NOT NULL
);

CREATE TABLE "am2"."customers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"industry" text,
	"status" text DEFAULT 'פעיל' NOT NULL,
	"account_manager_id" text,
	"engagement_model" text NOT NULL,
	"sla" text,
	"products" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text,
	"is_internal" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."departments" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"manager_id" text
);

CREATE TABLE "am2"."documents" (
	"id" text PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"uploaded_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."employee_costs" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"valid_from" date NOT NULL,
	"cost_per_hour" numeric(14, 2) NOT NULL,
	"bill_rate" numeric(14, 2)
);

CREATE TABLE "am2"."employees" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"title" text,
	"department_id" text,
	"manager_id" text,
	"start_date" date,
	"fte" integer DEFAULT 100 NOT NULL,
	"hours_per_week" numeric(8, 2) DEFAULT 43 NOT NULL,
	"skills" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."leads" (
	"id" text PRIMARY KEY NOT NULL,
	"company" text NOT NULL,
	"industry" text,
	"contact" text,
	"source" text,
	"opened_at" date DEFAULT now() NOT NULL,
	"owner_id" text,
	"products" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"need" text,
	"potential" numeric(14, 2),
	"interest" text,
	"status" text DEFAULT 'ליד חדש' NOT NULL,
	"last_activity_at" date,
	"next_action" text,
	"next_action_due" date,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."milestones" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"due_date" date NOT NULL,
	"done" boolean DEFAULT false NOT NULL,
	"billing_amount" numeric(14, 2)
);

CREATE TABLE "am2"."notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"link" text,
	"read" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."opportunities" (
	"id" text PRIMARY KEY NOT NULL,
	"lead_id" text,
	"customer_id" text,
	"name" text NOT NULL,
	"product" text,
	"setup_amount" numeric(14, 2) DEFAULT 0 NOT NULL,
	"mrr" numeric(14, 2) DEFAULT 0 NOT NULL,
	"probability" integer DEFAULT 20 NOT NULL,
	"expected_close" date,
	"stage" text NOT NULL,
	"owner_id" text,
	"competitors" text,
	"blockers" text,
	"next_action" text,
	"last_activity_at" date,
	"lost_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."period_locks" (
	"month" text PRIMARY KEY NOT NULL,
	"locked_by" text NOT NULL,
	"locked_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."project_budgets" (
	"project_id" text PRIMARY KEY NOT NULL,
	"price" numeric(14, 2),
	"cost_budget" numeric(14, 2),
	"hours_budget" numeric(8, 2),
	"direct_costs" numeric(14, 2) DEFAULT 0 NOT NULL
);

CREATE TABLE "am2"."project_members" (
	"project_id" text NOT NULL,
	"employee_id" text NOT NULL,
	CONSTRAINT "project_members_project_id_employee_id_pk" PRIMARY KEY("project_id","employee_id")
);

CREATE TABLE "am2"."projects" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"customer_id" text NOT NULL,
	"type" text NOT NULL,
	"description" text,
	"pm_id" text,
	"start_date" date,
	"end_date" date,
	"status" text DEFAULT 'בתכנון' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"risks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."quotations" (
	"id" text PRIMARY KEY NOT NULL,
	"opportunity_id" text,
	"number" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"date" date NOT NULL,
	"status" text DEFAULT 'טיוטה' NOT NULL,
	"items" jsonb NOT NULL,
	"notes" text,
	"approved_by" text,
	"converted_project_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."resource_allocations" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"project_id" text NOT NULL,
	"week_start" date NOT NULL,
	"planned_hours" numeric(8, 2) NOT NULL
);

CREATE TABLE "am2"."revenue_records" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL,
	"project_id" text,
	"month" text NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"kind" text NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"external_ref" text
);

CREATE TABLE "am2"."sales_activities" (
	"id" text PRIMARY KEY NOT NULL,
	"lead_id" text,
	"opportunity_id" text,
	"kind" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"by_id" text,
	"summary" text
);

CREATE TABLE "am2"."task_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."task_dependencies" (
	"task_id" text NOT NULL,
	"depends_on_id" text NOT NULL,
	CONSTRAINT "task_dependencies_task_id_depends_on_id_pk" PRIMARY KEY("task_id","depends_on_id")
);

CREATE TABLE "am2"."task_participants" (
	"task_id" text NOT NULL,
	"employee_id" text NOT NULL,
	CONSTRAINT "task_participants_task_id_employee_id_pk" PRIMARY KEY("task_id","employee_id")
);

CREATE TABLE "am2"."tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"num" integer NOT NULL,
	"parent_id" text,
	"title" text NOT NULL,
	"description" text,
	"customer_id" text,
	"project_id" text,
	"category" text,
	"creator_id" text,
	"owner_id" text,
	"priority" text DEFAULT 'רגילה' NOT NULL,
	"status" text DEFAULT 'פתוחה' NOT NULL,
	"opened_at" date DEFAULT now() NOT NULL,
	"start_date" date,
	"due_date" date,
	"estimate_hours" numeric(8, 2),
	"percent" integer DEFAULT 0 NOT NULL,
	"blockers" text,
	"billable" boolean DEFAULT true NOT NULL,
	"deliverable" text,
	"recurrence" text,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."time_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"date" date NOT NULL,
	"customer_id" text NOT NULL,
	"project_id" text,
	"task_id" text,
	"hours" numeric(8, 2) NOT NULL,
	"activity_type" text NOT NULL,
	"description" text NOT NULL,
	"billable" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."timesheet_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"time_entry_id" text NOT NULL,
	"approver_id" text NOT NULL,
	"decision" text NOT NULL,
	"note" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "am2"."users" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"email" text NOT NULL,
	"system_role" text NOT NULL,
	"external_id" text,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE "am2"."absences" ADD CONSTRAINT "absences_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."ai_pending_actions" ADD CONSTRAINT "ai_pending_actions_actor_id_employees_id_fk" FOREIGN KEY ("actor_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."contacts" ADD CONSTRAINT "contacts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."contracts" ADD CONSTRAINT "contracts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."customer_rates" ADD CONSTRAINT "customer_rates_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."customers" ADD CONSTRAINT "customers_account_manager_id_employees_id_fk" FOREIGN KEY ("account_manager_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."documents" ADD CONSTRAINT "documents_uploaded_by_employees_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."employee_costs" ADD CONSTRAINT "employee_costs_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."employees" ADD CONSTRAINT "employees_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "am2"."departments"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."leads" ADD CONSTRAINT "leads_owner_id_employees_id_fk" FOREIGN KEY ("owner_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."milestones" ADD CONSTRAINT "milestones_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "am2"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."notifications" ADD CONSTRAINT "notifications_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."opportunities" ADD CONSTRAINT "opportunities_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "am2"."leads"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."opportunities" ADD CONSTRAINT "opportunities_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."opportunities" ADD CONSTRAINT "opportunities_owner_id_employees_id_fk" FOREIGN KEY ("owner_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."period_locks" ADD CONSTRAINT "period_locks_locked_by_employees_id_fk" FOREIGN KEY ("locked_by") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."project_budgets" ADD CONSTRAINT "project_budgets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "am2"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."project_members" ADD CONSTRAINT "project_members_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "am2"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."project_members" ADD CONSTRAINT "project_members_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."projects" ADD CONSTRAINT "projects_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."projects" ADD CONSTRAINT "projects_pm_id_employees_id_fk" FOREIGN KEY ("pm_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."quotations" ADD CONSTRAINT "quotations_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "am2"."opportunities"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."quotations" ADD CONSTRAINT "quotations_approved_by_employees_id_fk" FOREIGN KEY ("approved_by") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."resource_allocations" ADD CONSTRAINT "resource_allocations_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."resource_allocations" ADD CONSTRAINT "resource_allocations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "am2"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."revenue_records" ADD CONSTRAINT "revenue_records_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."revenue_records" ADD CONSTRAINT "revenue_records_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "am2"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."sales_activities" ADD CONSTRAINT "sales_activities_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "am2"."leads"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."sales_activities" ADD CONSTRAINT "sales_activities_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "am2"."opportunities"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."sales_activities" ADD CONSTRAINT "sales_activities_by_id_employees_id_fk" FOREIGN KEY ("by_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."task_comments" ADD CONSTRAINT "task_comments_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "am2"."tasks"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."task_comments" ADD CONSTRAINT "task_comments_author_id_employees_id_fk" FOREIGN KEY ("author_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."task_dependencies" ADD CONSTRAINT "task_dependencies_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "am2"."tasks"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."task_dependencies" ADD CONSTRAINT "task_dependencies_depends_on_id_tasks_id_fk" FOREIGN KEY ("depends_on_id") REFERENCES "am2"."tasks"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."task_participants" ADD CONSTRAINT "task_participants_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "am2"."tasks"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."task_participants" ADD CONSTRAINT "task_participants_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."tasks" ADD CONSTRAINT "tasks_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."tasks" ADD CONSTRAINT "tasks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "am2"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."tasks" ADD CONSTRAINT "tasks_creator_id_employees_id_fk" FOREIGN KEY ("creator_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."tasks" ADD CONSTRAINT "tasks_owner_id_employees_id_fk" FOREIGN KEY ("owner_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."time_entries" ADD CONSTRAINT "time_entries_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."time_entries" ADD CONSTRAINT "time_entries_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "am2"."customers"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."time_entries" ADD CONSTRAINT "time_entries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "am2"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."time_entries" ADD CONSTRAINT "time_entries_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "am2"."tasks"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."timesheet_approvals" ADD CONSTRAINT "timesheet_approvals_time_entry_id_time_entries_id_fk" FOREIGN KEY ("time_entry_id") REFERENCES "am2"."time_entries"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "am2"."timesheet_approvals" ADD CONSTRAINT "timesheet_approvals_approver_id_employees_id_fk" FOREIGN KEY ("approver_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "am2"."users" ADD CONSTRAINT "users_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "am2"."employees"("id") ON DELETE no action ON UPDATE no action;
CREATE INDEX "audit_entity_idx" ON "am2"."audit_logs" USING btree ("entity_type","entity_id");
CREATE INDEX "audit_at_idx" ON "am2"."audit_logs" USING btree ("at");
CREATE UNIQUE INDEX "customers_name_uq" ON "am2"."customers" USING btree ("name");
CREATE UNIQUE INDEX "employees_email_uq" ON "am2"."employees" USING btree ("email");
CREATE INDEX "projects_customer_idx" ON "am2"."projects" USING btree ("customer_id");
CREATE INDEX "revenue_month_idx" ON "am2"."revenue_records" USING btree ("month");
CREATE UNIQUE INDEX "tasks_num_uq" ON "am2"."tasks" USING btree ("num");
CREATE INDEX "tasks_owner_idx" ON "am2"."tasks" USING btree ("owner_id");
CREATE INDEX "tasks_project_idx" ON "am2"."tasks" USING btree ("project_id");
CREATE INDEX "time_emp_date_idx" ON "am2"."time_entries" USING btree ("employee_id","date");
CREATE INDEX "time_project_idx" ON "am2"."time_entries" USING btree ("project_id");
CREATE INDEX "time_customer_idx" ON "am2"."time_entries" USING btree ("customer_id");
CREATE UNIQUE INDEX "users_email_uq" ON "am2"."users" USING btree ("email");

-- his 0001_slimy_adam_warlock.sql
CREATE TABLE "am2"."role_permissions" (
	"role" text NOT NULL,
	"permission" text NOT NULL,
	CONSTRAINT "role_permissions_role_permission_pk" PRIMARY KEY("role","permission")
);

ALTER TABLE "am2"."time_entries" ADD COLUMN "start_time" text;
ALTER TABLE "am2"."time_entries" ADD COLUMN "end_time" text;
ALTER TABLE "am2"."users" ADD COLUMN "active" boolean DEFAULT true NOT NULL;
ALTER TABLE "am2"."users" ADD COLUMN "extra_permissions" jsonb DEFAULT '[]'::jsonb NOT NULL;
ALTER TABLE "am2"."users" ADD COLUMN "denied_permissions" jsonb DEFAULT '[]'::jsonb NOT NULL;

COMMIT;
