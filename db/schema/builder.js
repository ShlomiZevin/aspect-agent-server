/**
 * Builder V2 schema — the JSON-based agent builder.
 *
 * Five tables, prefixed `builder_*` to avoid clashing with the
 * legacy `agents` / `crews` tables (which power v1 customer-facing
 * chats). The two systems coexist.
 *
 * Identity: text primary keys. The client generates ids
 * (`crew_xxx`, `agent_xxx`, `ver_xxx`, …) and the server stores
 * them as-is. This matches the client's `uid()` helper.
 *
 * Bodies: jsonb where the shape evolves (agent_versions.body,
 * crew_versions.body — see `AgentBody` / `CrewBody` types on the
 * client). Plain columns for stable metadata.
 *
 * Versioning: each entity has a shell row holding identity +
 * pointers (active / viewing), and a sibling _versions table that
 * holds the bodies. See BUILDER_V2_RUNTIME_PLAN.md for the data
 * model rationale.
 */

const { pgTable, text, varchar, jsonb, timestamp, integer, serial, boolean, uniqueIndex, index, primaryKey } = require('drizzle-orm/pg-core');

// Top-level project. Just metadata; no JSON body (project-level
// fields are stable for now: name + spec).
const builderProjects = pgTable('builder_projects', {
  id:           varchar('id', { length: 64 }).primaryKey(),
  ownerUserId:  varchar('owner_user_id', { length: 64 }).notNull(),
  name:         text('name').notNull().default(''),
  spec:         text('spec').notNull().default(''),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
  updatedAt:    timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  ownerIdx: index('builder_projects_owner_idx').on(t.ownerUserId),
}));

// Workspace — a named folder grouping agents. Global/shared for now
// (owner_user_id stored but not used to filter during the no-auth
// build phase, same as builder_projects).
const builderWorkspaces = pgTable('builder_workspaces', {
  id:           varchar('id', { length: 64 }).primaryKey(),
  ownerUserId:  varchar('owner_user_id', { length: 64 }),
  name:         text('name').notNull().default(''),
  // Self-reference for nested folders. null = top level.
  parentId:     varchar('parent_id', { length: 64 }),
  // Typed folder: 'domain' (top-level org, holds projects) or 'project'
  // (leaf folder that holds agents). Agents may still live anywhere.
  kind:         varchar('kind', { length: 20 }),
  // A domain that holds test agents (#1064, migration 084): its agents, at
  // any depth, are left out of the management center's agent lists.
  forTests:     boolean('for_tests').notNull().default(false),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
  updatedAt:    timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  parentIdx: index('builder_workspaces_parent_idx').on(t.parentId),
}));

// Agent shell — identity + version pointers. The body fields
// (name, slug, spec, persona, defaultCrewId) live in
// builder_agent_versions and are recovered via the viewing pointer.
//
// `workspaceId` (nullable, null = top level) groups the agent under a
// builder_workspaces folder. `archivedAt` (nullable, null = live)
// hides the agent from the live grid AND blocks it from running.
const builderAgents = pgTable('builder_agents', {
  id:               varchar('id', { length: 64 }).primaryKey(),
  projectId:        varchar('project_id', { length: 64 }).notNull(),
  slug:             varchar('slug', { length: 100 }).notNull(),
  workspaceId:      varchar('workspace_id', { length: 64 }),
  archivedAt:       timestamp('archived_at'),
  activeVersionId:  varchar('active_version_id', { length: 64 }),
  viewingVersionId: varchar('viewing_version_id', { length: 64 }),
  // Customer-facing pointer, decoupled from `activeVersionId` (the
  // builder/admin marker). The public runtime (version:'published')
  // resolves this, falling back to active→viewing when null, so
  // customers never see an unpublished draft. Moved only by an
  // explicit Publish action.
  publishedVersionId: varchar('published_version_id', { length: 64 }),
  createdAt:        timestamp('created_at').defaultNow().notNull(),
  updatedAt:        timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  projectSlugUnique: uniqueIndex('builder_agents_project_slug_unique').on(t.projectId, t.slug),
  projectIdx:        index('builder_agents_project_idx').on(t.projectId),
  workspaceIdx:      index('builder_agents_workspace_idx').on(t.workspaceId),
  archivedIdx:       index('builder_agents_archived_idx').on(t.archivedAt),
}));

// Agent version body. Each row = one snapshot of the agent shell.
// body shape: AgentBody = { name, slug, spec, persona, defaultCrewId? }
const builderAgentVersions = pgTable('builder_agent_versions', {
  id:           varchar('id', { length: 64 }).primaryKey(),
  agentId:      varchar('agent_id', { length: 64 }).notNull(),
  number:       integer('number').notNull(),
  description:  text('description'),
  body:         jsonb('body').notNull(),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
  updatedAt:    timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  agentNumberUnique: uniqueIndex('builder_agent_versions_agent_number_unique').on(t.agentId, t.number),
  agentIdx:          index('builder_agent_versions_agent_idx').on(t.agentId),
}));

// Crew shell — identity + version pointers + FK to its agent.
// Crew membership lives in the FK, NOT inside agent_versions.body.
const builderCrews = pgTable('builder_crews', {
  id:               varchar('id', { length: 64 }).primaryKey(),
  agentId:          varchar('agent_id', { length: 64 }).notNull(),
  activeVersionId:  varchar('active_version_id', { length: 64 }),
  viewingVersionId: varchar('viewing_version_id', { length: 64 }),
  // Customer-facing pointer — see builderAgents.publishedVersionId.
  // Published per-crew so a crew can stay on its live version while
  // the agent shell or a sibling crew is being iterated.
  publishedVersionId: varchar('published_version_id', { length: 64 }),
  // Author-controlled sidebar order. Nullable so existing crews sort
  // by createdAt until first dragged; hydrate uses `position NULLS
  // LAST, createdAt`. Purely visual — the starting crew is the agent's
  // defaultCrewId, and transitions drive the rest.
  position:         integer('position'),
  createdAt:        timestamp('created_at').defaultNow().notNull(),
  updatedAt:        timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  agentIdx: index('builder_crews_agent_idx').on(t.agentId),
}));

// Crew version body. Each row = one snapshot of the crew shell.
// body shape: CrewBody = { name, description?, spec, persona?, addons[] }
const builderCrewVersions = pgTable('builder_crew_versions', {
  id:           varchar('id', { length: 64 }).primaryKey(),
  crewId:       varchar('crew_id', { length: 64 }).notNull(),
  number:       integer('number').notNull(),
  description:  text('description'),
  body:         jsonb('body').notNull(),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
  updatedAt:    timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  crewNumberUnique: uniqueIndex('builder_crew_versions_crew_number_unique').on(t.crewId, t.number),
  crewIdx:          index('builder_crew_versions_crew_idx').on(t.crewId),
}));

// addon_runs — one row per addon execution. Stores the same payload
// shape as the live SSE `addon.output` event so the historical view
// can rehydrate cards identically. FK kept loose (varchar to legacy
// conversations id, plain message id) to avoid cross-table coupling
// during early iteration.
const addonRuns = pgTable('addon_runs', {
  id:               varchar('id', { length: 64 }).primaryKey(),
  conversationId:   integer('conversation_id').notNull(),
  messageId:        integer('message_id'), // assistant message this run belongs to
  instanceId:       varchar('instance_id', { length: 64 }).notNull(),
  pluginId:         varchar('plugin_id', { length: 100 }).notNull(),
  status:           varchar('status', { length: 20 }).notNull(),  // running | success | error
  startedAt:        timestamp('started_at').notNull(),
  endedAt:          timestamp('ended_at'),
  durationMs:       integer('duration_ms'),
  runData:          jsonb('run_data').notNull(), // mirrors the SSE addon.output payload
  createdAt:        timestamp('created_at').defaultNow().notNull(),
}, t => ({
  conversationIdx: index('addon_runs_conversation_idx').on(t.conversationId),
  messageIdx:      index('addon_runs_message_idx').on(t.messageId),
}));

// alfred_apply_jobs — one row per Alfred Apply run. Both the polling
// target (the POST returns immediately now) and the forensic log: `steps`
// holds one entry per target with duration, tokens and stop_reason, which
// is the only way to distinguish a clean finish from a cap-truncated one.
const alfredApplyJobs = pgTable('alfred_apply_jobs', {
  id:            varchar('id', { length: 64 }).primaryKey(),
  chatId:        integer('chat_id').notNull(),
  agentSlug:     varchar('agent_slug', { length: 100 }),
  ownerUserId:   varchar('owner_user_id', { length: 64 }),
  // running | done | failed | cancelled
  status:        varchar('status', { length: 20 }).notNull(),
  description:   text('description'),
  reason:        text('reason'),
  targets:       jsonb('targets').notNull(),
  // Snapshot of what the user saw when they pressed Apply.
  workingBodies: jsonb('working_bodies'),
  steps:         jsonb('steps').notNull().default([]),
  instanceId:    varchar('instance_id', { length: 64 }),
  // Matches the old synchronous response body exactly.
  result:        jsonb('result'),
  error:         text('error'),
  failedTarget:  jsonb('failed_target'),
  startedAt:     timestamp('started_at').defaultNow().notNull(),
  endedAt:       timestamp('ended_at'),
  durationMs:    integer('duration_ms'),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
  // Doubles as the heartbeat for stale detection.
  updatedAt:     timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  chatIdx:  index('alfred_apply_jobs_chat_idx').on(t.chatId),
  staleIdx: index('alfred_apply_jobs_stale_idx').on(t.status, t.updatedAt),
}));

// Repo entries — shared library of reusable prompt strings (and, in
// the future, whole addon configs). One table for both shapes so the
// future addon-repo work doesn't need a schema migration; the `kind`
// column tells consumers what's in `content`.
//
//   kind = 'prompt' → content = { "prompt": "<string>" }
//   kind = 'addon'  → content = the AddonInstance config blob (future)
//
// Built-in defaults are NOT stored here — they're synthesised on the
// client from the live `@addons/*.addon.json` imports so updating an
// addon descriptor's `defaultConfig.prompt` lands automatically with
// no DB migration. This table only holds USER-saved entries.
//
// `ownerUserId` is null for "global" entries (the current default
// behaviour — everyone in this workspace sees them). Once per-user
// scoping is needed we just start writing the value and add an OR
// filter on read.
const repoEntries = pgTable('repo_entries', {
  id:           varchar('id', { length: 64 }).primaryKey(),
  kind:         varchar('kind', { length: 20 }).notNull(),
  pluginId:     varchar('plugin_id', { length: 100 }).notNull(),
  name:         text('name').notNull(),
  content:      jsonb('content').notNull(),
  ownerUserId:  varchar('owner_user_id', { length: 64 }),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
  updatedAt:    timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  kindPluginIdx: index('repo_entries_kind_plugin_idx').on(t.kind, t.pluginId),
}));

// kb_links — KB↔agent visibility links (many-to-many). A KB is a
// namespace of the environment's vector store (kb_vectors; index_name is
// from the Pinecone era — one library, vectorStore.KB_LIBRARY); this table records
// which builder agents a namespace is "related to" so the builder only
// surfaces the relevant KBs per agent. Pure visibility — no owner, no
// shared flag; a KB is visible to an agent iff a link row exists.
// Duplicating an agent copies its link rows so the clone sees the same
// KBs without copying any vectors. See KB_V2 docs.
const kbLinks = pgTable('kb_links', {
  id:         serial('id').primaryKey(),
  indexName:  varchar('index_name', { length: 255 }).notNull(),
  namespace:  varchar('namespace', { length: 255 }).notNull(),
  agentId:    varchar('agent_id', { length: 64 }).notNull(),
  createdAt:  timestamp('created_at').defaultNow().notNull(),
}, t => ({
  unique:    uniqueIndex('kb_links_unique').on(t.indexName, t.namespace, t.agentId),
  agentIdx:  index('kb_links_agent_idx').on(t.agentId),
  nsIdx:     index('kb_links_ns_idx').on(t.indexName, t.namespace),
}));

// builder_spec_files — files attached to an agent's Spec (task #870,
// migration 056). Keyed by agent, NOT versioned: an upload must not make
// the agent "unsaved" or be copied into every version. The original is in
// GCS (spec-files/); the extracted text sits here so Alfred and the AI door
// can read it. Never sent to the running agent.
const builderSpecFiles = pgTable('builder_spec_files', {
  id:            serial('id').primaryKey(),
  agentId:       varchar('agent_id', { length: 64 }).notNull(),
  fileName:      varchar('file_name', { length: 500 }).notNull(),
  mimeType:      varchar('mime_type', { length: 200 }),
  fileSize:      integer('file_size'),
  gcsPath:       text('gcs_path'),
  extractedText: text('extracted_text'),
  // What the file hangs off (migration 057, task #871): 'spec' = the
  // agent's Spec; 'tkb' = a Targeted KB, whose enum id is `refId`.
  scope:         varchar('scope', { length: 20 }).notNull().default('spec'),
  refId:         varchar('ref_id', { length: 64 }),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
}, t => ({
  agentIdx: index('builder_spec_files_agent_idx').on(t.agentId),
  scopeIdx: index('builder_spec_files_scope_idx').on(t.agentId, t.scope, t.refId),
}));

// builder_tkb_notes — free text on a Targeted KB for the people building
// the agent (task #871, migration 057): a knowledge map, sources,
// overlaps. Never sent to the running agent; outside the versioned body.
const builderTkbNotes = pgTable('builder_tkb_notes', {
  agentId:   varchar('agent_id', { length: 64 }).notNull(),
  enumId:    varchar('enum_id', { length: 64 }).notNull(),
  notes:     text('notes').notNull().default(''),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.agentId, t.enumId] }),
}));

// ─────────────────────────────────────────────────────────────────
// Triggers (proactive) — migration 045.
// See docs/guides/BUILDER_V2_TRIGGERS.md.
//
// `trigger_events` is BOTH the log and the state. "How many times have
// we nudged this customer since they last spoke" is history, not derived
// config, so it is counted from these rows rather than stored somewhere
// that could disagree with them. That is why this feature has no
// per-conversation schedule table: a stored `next_due_at` would go
// silently wrong the moment an author changed "30 minutes" to "2 hours".
//
// Most rows here did NOT fire — hence `events`, not `fires`. Filtered,
// quiet-hours and silent attempts all land here, and those are the rows
// an author actually goes looking for.
// ─────────────────────────────────────────────────────────────────
const triggerEvents = pgTable('trigger_events', {
  id:              varchar('id', { length: 64 }).primaryKey(),
  agentId:         varchar('agent_id', { length: 64 }).notNull(),
  triggerId:       varchar('trigger_id', { length: 64 }).notNull(),
  triggerType:     varchar('trigger_type', { length: 50 }).notNull(),
  conversationId:  integer('conversation_id').notNull(),
  matchedAt:       timestamp('matched_at', { withTimezone: true }).defaultNow().notNull(),
  status:          varchar('status', { length: 20 }).default('running').notNull(), // running | done
  outcome:         varchar('outcome', { length: 20 }),  // filtered | quiet_hours | spoke | silent | error
  matchReason:     text('match_reason'),
  /** 'manual' when a person pressed a button; absent means the clock. */
  source:         text('source'),
  filterResult:    jsonb('filter_result'),
  briefUsed:       text('brief_used'),
  launchedCrewId:  varchar('launched_crew_id', { length: 64 }),
  messageId:       integer('message_id'),               // null unless outcome = 'spoke'
  error:           text('error'),
  startedAt:       timestamp('started_at', { withTimezone: true }),
  endedAt:         timestamp('ended_at', { withTimezone: true }),
  durationMs:      integer('duration_ms'),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  conversationIdx: index('trigger_events_conversation_idx').on(t.conversationId, t.triggerId, t.matchedAt),
  triggerIdx:      index('trigger_events_trigger_idx').on(t.triggerId, t.matchedAt),
  agentIdx:        index('trigger_events_agent_idx').on(t.agentId, t.matchedAt),
}));

// One row per trigger, updated in place, never grows. What the trigger
// card renders so an author can tell "working, nobody is quiet" apart
// from "broken" — which look identical from the outside.
const triggerStatus = pgTable('trigger_status', {
  triggerId:       varchar('trigger_id', { length: 64 }).primaryKey(),
  agentId:         varchar('agent_id', { length: 64 }).notNull(),
  lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }),
  lastResult:      varchar('last_result', { length: 20 }),  // matched | nothing | error
  lastMatched:     integer('last_matched').default(0).notNull(),
  consecutiveEmpty: integer('consecutive_empty').default(0).notNull(),
  lastFiredAt:     timestamp('last_fired_at', { withTimezone: true }),
  lastError:       text('last_error'),
  // Why the last sweep matched nobody, in the author's language. A bare
  // count said 'nobody was quiet enough' even when conversations were
  // quiet and simply at their nudge limit.
  lastReason:      text('last_reason'),
  updatedAt:       timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  agentIdx: index('trigger_status_agent_idx').on(t.agentId),
}));

// error_events — the error center (task #903). One row per error on the
// conversation path; repeats share `fingerprint` and are grouped at read
// time. Pruned after a month by builder/services/errorCenter.js.
// See migrations/063_error_events.sql.
const errorEvents = pgTable('error_events', {
  id:             serial('id').primaryKey(),
  agentSlug:      varchar('agent_slug', { length: 100 }),
  conversationId: integer('conversation_id'),
  messageId:      integer('message_id'),
  addonRunId:     varchar('addon_run_id', { length: 64 }),
  source:         varchar('source', { length: 20 }),   // builder | customer | simulation
  area:           varchar('area', { length: 40 }).notNull(),
  kind:           varchar('kind', { length: 40 }).notNull(),
  code:           varchar('code', { length: 60 }),
  message:        text('message').notNull(),
  detail:         jsonb('detail').notNull().default({}),
  fingerprint:    varchar('fingerprint', { length: 40 }).notNull(),
  createdAt:      timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  agentTimeIdx:   index('error_events_agent_time_idx').on(t.agentSlug, t.createdAt),
  fingerprintIdx: index('error_events_fingerprint_idx').on(t.agentSlug, t.fingerprint),
  createdIdx:     index('error_events_created_idx').on(t.createdAt),
}));

// manage_access — who may sign in to the management center (/manage, task
// #985) and to which agents. One row per grant; agentId NULL = every agent.
// Lowercased email (CHECK). Revoke = delete. The server re-reads these on
// every /api/manage request (builder/services/manageAccess.js).
// See migrations/070_manage_access.sql.
const manageAccess = pgTable('manage_access', {
  id:        serial('id').primaryKey(),
  email:     varchar('email', { length: 255 }).notNull(),
  agentId:   varchar('agent_id', { length: 64 }).references(() => builderAgents.id, { onDelete: 'cascade' }),
  note:      text('note'),
  grantedBy: varchar('granted_by', { length: 255 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  agentIdx:  index('manage_access_agent_idx').on(t.agentId),
}));

// protection_events — data protection blocks (task #986). One row per
// customer message stopped by a code detector, in the browser ('client') or
// on the server ('server'). NEVER the value or any message text — detector
// ids only. The customer's "blocked by mistake" tap stamps
// `mistakeReportedAt`. Written/read by builder/services/protectionEvents.js.
// See migrations/071_protection_events.sql.
const protectionEvents = pgTable('protection_events', {
  id:                serial('id').primaryKey(),
  agentSlug:         varchar('agent_slug', { length: 100 }).notNull(),
  conversationId:    integer('conversation_id'),
  side:              varchar('side', { length: 10 }).notNull(),      // client | server
  surface:           varchar('surface', { length: 20 }).notNull(),   // live | builder | simulation | api
  detectors:         text('detectors').array().notNull(),
  lang:              varchar('lang', { length: 5 }),
  mistakeReportedAt: timestamp('mistake_reported_at', { withTimezone: true }),
  createdAt:         timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  agentTimeIdx:      index('protection_events_agent_time_idx').on(t.agentSlug, t.createdAt),
}));

module.exports = {
  protectionEvents,
  builderProjects,
  builderWorkspaces,
  builderAgents,
  builderAgentVersions,
  builderCrews,
  builderCrewVersions,
  addonRuns,
  alfredApplyJobs,
  repoEntries,
  kbLinks,
  builderSpecFiles,
  builderTkbNotes,
  triggerEvents,
  triggerStatus,
  errorEvents,
  manageAccess,
};
