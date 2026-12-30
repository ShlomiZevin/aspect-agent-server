-- 091 — When each agent version was published (#1118, the management center's agents page).
--
-- One row per Publish of a whole agent: which version, when. The published
-- pointer itself stays on builder_agents.published_version_id; a pointer moved
-- in any other way (an agent copy between environments) has no row here, so its
-- date reads "unknown" and never a wrong one. Written by
-- builder/services/agentPublishes.js, read by builder/services/agentsOverview.js.

CREATE TABLE IF NOT EXISTS builder_agent_publishes (
  id           BIGSERIAL    PRIMARY KEY,
  agent_id     VARCHAR(64)  NOT NULL,
  version_id   VARCHAR(64)  NOT NULL,
  published_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS builder_agent_publishes_agent_idx
  ON builder_agent_publishes (agent_id, version_id, published_at DESC);

-- What is published now, dated from the Builder's own write log (076): the
-- agent's last successful Publish call, when it is after the version was made.
-- Only for an agent with no row yet, so running this twice adds nothing.
INSERT INTO builder_agent_publishes (agent_id, version_id, published_at)
SELECT a.id, a.published_version_id, l.at
  FROM builder_agents a
  JOIN builder_agent_versions v ON v.id = a.published_version_id
 CROSS JOIN LATERAL (
   SELECT w.at FROM builder_write_log w
    WHERE w.path = '/api/builder/agents/' || a.id || '/published'
      AND w.method = 'PUT' AND w.status = 200
    ORDER BY w.id DESC LIMIT 1
 ) l
 WHERE l.at >= (v.created_at AT TIME ZONE 'UTC')
   AND NOT EXISTS (SELECT 1 FROM builder_agent_publishes p WHERE p.agent_id = a.id);
