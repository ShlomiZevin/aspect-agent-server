-- Aspect Management 2 — Itzik's version of 13.12.2026: sales channels ("שותפים") on customers,
-- and the next step + activity log on leads. Derived from his Drizzle migrations 0002 + 0003,
-- plus the rows his seed creates: the three channels, and every existing customer on the direct one.
-- Only adds (the server before it keeps working). Needs 078. Safe to run twice.
-- Run: node db/migrations/run-080-am2-partners-lead-steps.js

BEGIN;

-- his 0002_broad_pixie.sql
ALTER TABLE "am2"."leads" ADD COLUMN IF NOT EXISTS "next_action_type" text;
ALTER TABLE "am2"."leads" ADD COLUMN IF NOT EXISTS "next_action_time" text;
ALTER TABLE "am2"."leads" ADD COLUMN IF NOT EXISTS "next_stage" text;
ALTER TABLE "am2"."sales_activities" ADD COLUMN IF NOT EXISTS "stage" text;

-- his 0003_supreme_war_machine.sql
CREATE TABLE IF NOT EXISTS "am2"."partners" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_direct" boolean DEFAULT false NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "partners_name_uq" ON "am2"."partners" USING btree ("name");
ALTER TABLE "am2"."customers" ADD COLUMN IF NOT EXISTS "partner_id" text
	CONSTRAINT "customers_partner_id_partners_id_fk" REFERENCES "am2"."partners"("id");

-- The default channels (first run only), and the customers already there.
INSERT INTO "am2"."partners" ("id", "name", "sort_order", "is_direct")
	SELECT * FROM (VALUES ('pt1', 'אספקט – ישיר', 0, true), ('pt2', 'וריפון', 1, false), ('pt3', 'פריוריטי', 2, false)) AS v
	WHERE NOT EXISTS (SELECT 1 FROM "am2"."partners");
UPDATE "am2"."customers" SET "partner_id" = (SELECT "id" FROM "am2"."partners" WHERE "is_direct" LIMIT 1)
	WHERE "partner_id" IS NULL AND NOT "is_internal" AND "engagement_model" <> 'פנימי';

COMMIT;
