-- Aspect Management 2 — access requests ("בקשות גישה"): a person who signed in on the platform's
-- Aspect sign-in but has no user in the tool is recorded here, so the admin can link or dismiss them.
-- Only adds (the server before it keeps working). Needs 078. Safe to run twice.
-- Run: node db/migrations/run-090-am2-access-requests.js

BEGIN;

CREATE TABLE IF NOT EXISTS "am2"."access_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"dismissed_at" timestamp with time zone
);
CREATE UNIQUE INDEX IF NOT EXISTS "access_requests_email_uq" ON "am2"."access_requests" USING btree ("email");

COMMIT;
