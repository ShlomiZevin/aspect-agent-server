-- 081 — Live data (#1058): per-agent live sources that bring outside
-- information in on a schedule, and the record of every run.
--
-- Not in the agent document on purpose: a run writes here every hour, and an
-- agent version per run would bury the agent's real history. The agent uses
-- a source through the prompt token {{live:KEY}} (liveData/promptReader.js).
-- See aspect-agent-server/liveData/README.md.

CREATE TABLE IF NOT EXISTS live_sources (
  id              varchar(64)  PRIMARY KEY,
  agent_id        varchar(64)  NOT NULL,              -- builder_agents.id
  key             varchar(64)  NOT NULL,              -- the token's name: {{live:KEY}}
  name            varchar(200) NOT NULL,
  type_id         varchar(64)  NOT NULL,              -- liveData/types/<typeId>
  settings        jsonb        NOT NULL DEFAULT '{}'::jsonb,
  schedule        jsonb        NOT NULL DEFAULT '{}'::jsonb,
  enabled         boolean      NOT NULL DEFAULT false,
  max_chars       integer      NOT NULL DEFAULT 6000, -- cap on the text the agent gets
  content         text,                               -- the latest text the agent gets
  content_at      timestamp,                          -- when that text was written
  content_meta    jsonb        NOT NULL DEFAULT '{}'::jsonb, -- per-reader status, cut, model, items
  fingerprint     varchar(128),                       -- what the last text was built from
  next_run_at     timestamp,
  running_since   timestamp,                          -- set while a run holds the source
  running_run_id  varchar(64),
  last_run_id     varchar(64),
  created_by      varchar(255),
  created_at      timestamp    NOT NULL DEFAULT now(),
  updated_at      timestamp    NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS live_sources_agent_key_unique ON live_sources (agent_id, key);
CREATE INDEX IF NOT EXISTS live_sources_due_idx ON live_sources (enabled, next_run_at);

CREATE TABLE IF NOT EXISTS live_source_runs (
  id              varchar(64)  PRIMARY KEY,
  source_id       varchar(64)  NOT NULL,
  agent_id        varchar(64)  NOT NULL,
  trigger         varchar(16)  NOT NULL,              -- schedule | manual | mcp
  started_by      varchar(255),
  status          varchar(16)  NOT NULL,              -- running | updated | unchanged | failed
  started_at      timestamp    NOT NULL DEFAULT now(),
  ended_at        timestamp,
  duration_ms     integer,
  items_read      integer,
  model           varchar(64),
  input_tokens    integer,
  output_tokens   integer,
  cost_usd        numeric(12,6),
  truncated       boolean      NOT NULL DEFAULT false,
  error_code      varchar(64),
  error           text,
  log             jsonb        NOT NULL DEFAULT '[]'::jsonb,  -- [{ at, step, level, message, data? }]
  output          text                                -- the text this run wrote (null when it wrote none)
);
CREATE INDEX IF NOT EXISTS live_source_runs_source_idx ON live_source_runs (source_id, started_at DESC);
CREATE INDEX IF NOT EXISTS live_source_runs_agent_idx  ON live_source_runs (agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS live_source_runs_started_idx ON live_source_runs (started_at DESC);
