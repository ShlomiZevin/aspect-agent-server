-- 084 — Test domains (#1064, Noa: "the agents list shows things that are not agents").
--
-- A Builder domain (a top-level folder on the Builder home) can be marked as
-- holding test agents. Every agent inside it, at any depth, is a test agent:
-- the management center's agent lists leave it out (it still exists, runs and
-- opens by its address). Set on the Builder home (a domain's ⋯ menu) and
-- through the Builder MCP; read by builder/services/builderWorkspaces.js
-- (testAgentIds), builder/services/manageAccess.js and customerProblems.js.
-- Only domains carry it — a project or a folder takes its domain's.

ALTER TABLE builder_workspaces ADD COLUMN IF NOT EXISTS for_tests boolean NOT NULL DEFAULT false;
