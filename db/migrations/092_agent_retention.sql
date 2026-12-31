-- Data retention per agent (#1118): how long each agent keeps each kind of
-- data (builder/services/dataRetention.js). Lybi environments only. Needs 079.
-- Deletes nothing and sets nothing: an agent without a row keeps everything.
-- Safe to run twice.
--
-- Append-only: the newest row of an agent is its setting, the older ones are
-- who changed what and when. NULL days = keep. No foreign key to
-- builder_agents on purpose: refreshing a copied agent deletes its row and
-- writes it again, and a deleted agent's period keeps working.
CREATE TABLE IF NOT EXISTS agent_retention (
  id                  BIGSERIAL    PRIMARY KEY,
  agent_id            VARCHAR(64)  NOT NULL,          -- builder_agents.id
  agent_slug          VARCHAR(100),                   -- as of the change: how a deleted agent is shown
  agent_name          TEXT,
  conversations_days  INTEGER CHECK (conversations_days IN (7, 30, 90, 365)),
  fields_days         INTEGER CHECK (fields_days        IN (7, 30, 90, 365)),
  context_days        INTEGER CHECK (context_days       IN (7, 30, 90, 365)),
  runs_days           INTEGER CHECK (runs_days          IN (7, 30, 90, 365)),
  changed_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  changed_by          VARCHAR(255) NOT NULL,
  via                 VARCHAR(10)  NOT NULL CHECK (via IN ('manage', 'mcp')),
  expected            JSONB                           -- the counts the person saw and agreed to delete
);
CREATE INDEX IF NOT EXISTS agent_retention_agent_idx ON agent_retention (agent_id, id DESC);
