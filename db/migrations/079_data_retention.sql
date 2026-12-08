-- Data retention: the automatic deletion's record (builder/services/dataRetention.js).
-- Lybi environments only (run-079 refuses frozen Origin). Needs 077. Safe to run twice.
--
-- Every sweep is one row in customer_deletions, the environment's one record of
-- deletions: what = 'retention', door = 'retention', actor = 'automatic' or the
-- person who pressed "run now", conversation_ids = the conversations it deleted
-- whole, counts = { state, trigger, periods, kinds: { <kind>: { <table>: n } }, … }.
-- Until this runs the sweep does not run (the page and the MCP say so).

ALTER TABLE customer_deletions DROP CONSTRAINT IF EXISTS customer_deletions_what_check;
ALTER TABLE customer_deletions ADD CONSTRAINT customer_deletions_what_check
  CHECK (what IN ('user', 'conversation', 'message', 'messages_from', 'retention'));

-- The page and the auto sweep read the latest sweeps.
CREATE INDEX IF NOT EXISTS customer_deletions_retention_idx ON customer_deletions (at DESC) WHERE what = 'retention';
