-- Builder sign-in (board #1027): who may open the Builder, Admin and the
-- Builder MCP, and who did what. Lybi environments only — nothing here is
-- read while LYBI_ACCESS is unset, and no shared table is changed.
-- Code: aspect-agent-server/access/.
--
-- Safe to run twice.

-- The rule. kind 'domain' = a whole Google Workspace (the address is exactly
-- @value AND Google's hd claim is value); kind 'email' = one named address
-- (a customer environment, later). Managing an agent's customers
-- (manage_access) is a different permission and never opens the Builder.
CREATE TABLE IF NOT EXISTS builder_access (
  id          SERIAL PRIMARY KEY,
  kind        VARCHAR(10)  NOT NULL,
  value       VARCHAR(255) NOT NULL,
  note        TEXT,
  granted_by  VARCHAR(255),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT builder_access_kind CHECK (kind IN ('domain', 'email')),
  CONSTRAINT builder_access_value_clean CHECK (value <> '' AND value = lower(btrim(value))),
  CONSTRAINT builder_access_value_shape CHECK (
    (kind = 'domain' AND position('@' IN value) = 0) OR (kind = 'email' AND position('@' IN value) > 1)),
  CONSTRAINT builder_access_unique UNIQUE (kind, value)
);

INSERT INTO builder_access (kind, value, note, granted_by) VALUES
  ('domain', 'lybi.ai', 'Everyone at Lybi', 'migration 076')
ON CONFLICT DO NOTHING;

-- Everyone who signed in to the Builder. roster_name = their exact name on
-- the LYBI board, when it is not the part before the @.
CREATE TABLE IF NOT EXISTS builder_people (
  email                 VARCHAR(255) PRIMARY KEY,
  google_sub            VARCHAR(64),
  name                  VARCHAR(255),
  hd                    VARCHAR(255),
  roster_name           VARCHAR(255),
  first_signed_in_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_signed_in_at     TIMESTAMPTZ,
  sessions_valid_after  TIMESTAMPTZ,   -- "sign out everywhere"
  blocked_at            TIMESTAMPTZ,
  blocked_by            VARCHAR(255),
  CONSTRAINT builder_people_email_clean CHECK (email <> '' AND email = lower(btrim(email)))
);

-- Personal MCP links (kind 'mcp', one live per person; the key itself is
-- derived, never stored) and our own service keys (kind 'service', hashed).
CREATE TABLE IF NOT EXISTS access_keys (
  id            VARCHAR(12) PRIMARY KEY,
  kind          VARCHAR(10) NOT NULL,
  scope         VARCHAR(10) NOT NULL,
  email         VARCHAR(255) REFERENCES builder_people(email) ON DELETE CASCADE,
  label         VARCHAR(255),
  key_hash      VARCHAR(64),
  created_by    VARCHAR(255),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  revoked_by    VARCHAR(255),
  CONSTRAINT access_keys_shape CHECK (
    (kind = 'mcp' AND scope = 'mcp' AND email IS NOT NULL AND key_hash IS NULL)
    OR (kind = 'service' AND scope IN ('read', 'full') AND label IS NOT NULL AND key_hash IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS access_keys_one_live_link
  ON access_keys (email) WHERE kind = 'mcp' AND revoked_at IS NULL;

-- Who changed what: one row per write by a signed-in person, a personal MCP
-- link or a service key. The SHAPE of the call's address — no conversation,
-- user or file id, so nothing here is about a customer — and never its body.
CREATE TABLE IF NOT EXISTS builder_write_log (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  who         VARCHAR(255) NOT NULL,   -- the address, or "service: <label>"
  via         VARCHAR(10)  NOT NULL,   -- session | mcp | service
  key_id      VARCHAR(12),
  method      VARCHAR(8)   NOT NULL,
  path        TEXT         NOT NULL,
  agent_slug  VARCHAR(100),
  status      INTEGER      NOT NULL
);
CREATE INDEX IF NOT EXISTS builder_write_log_at_idx ON builder_write_log (at);
CREATE INDEX IF NOT EXISTS builder_write_log_agent_idx ON builder_write_log (agent_slug, at);
