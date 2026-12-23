-- Deleting a customer / a conversation really deletes it (board #1029).
-- Lybi environments only (run-077 refuses frozen Origin). The server works
-- without it: no evidence row, and slower deletes. Safe to run twice.

-- One row per deletion, the proof it happened. Internal numbers and counts
-- only: no name, phone, external id or text. The numbers also say what to
-- delete again if an older backup is ever restored. `actor` is the staff
-- member who asked ('unknown' when the door has no sign-in).
CREATE TABLE IF NOT EXISTS customer_deletions (
  id                BIGSERIAL    PRIMARY KEY,
  at                TIMESTAMPTZ  NOT NULL DEFAULT now(),
  what              VARCHAR(20)  NOT NULL CHECK (what IN ('user', 'conversation', 'message', 'messages_from')),
  door              VARCHAR(20)  NOT NULL,          -- manage | admin | chat
  actor             VARCHAR(255) NOT NULL DEFAULT 'unknown',
  agent_slug        VARCHAR(100),
  user_id           INTEGER,
  conversation_ids  INTEGER[]    NOT NULL DEFAULT '{}',
  counts            JSONB        NOT NULL DEFAULT '{}'::jsonb,
  task_ids          INTEGER[]                        -- board tasks linking to them; NULL = not counted
);
CREATE INDEX IF NOT EXISTS customer_deletions_at_idx ON customer_deletions (at DESC);

-- addon_runs had no foreign key, so a run could outlive its conversation.
-- NOT VALID: enforced for every new row, existing orphans are left alone
-- until they are cleaned (scripts/clean-deletion-orphans.js) and the
-- constraint is validated.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'addon_runs_conversation_fk' AND conrelid = 'addon_runs'::regclass) THEN
    ALTER TABLE addon_runs ADD CONSTRAINT addon_runs_conversation_fk
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE NOT VALID;
  END IF;
END $$;
