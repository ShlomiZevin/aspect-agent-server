/**
 * Which rows of `conversations` belong to the V1 chats (/freeda, /banking, …).
 * The table is shared with the Builder's agents and Alfred: a V1 conversation
 * has an external id and no tag; theirs carry `metadata.kind` +
 * `metadata.agentSlug` (builder/routes/runtimeRoute.js), or kind = 'alfred',
 * and no external id. One definition, as code and as SQL.
 */

const { sql } = require('drizzle-orm');
const { conversations } = require('../db/schema');

const isV1 = c => !!c && !!c.externalId && c.kind === 'user'
  && !(c.metadata && (c.metadata.kind || c.metadata.agentSlug));

const isV1Sql = () => sql`(${conversations.externalId} IS NOT NULL AND ${conversations.kind} = 'user'
  AND COALESCE(${conversations.metadata}->>'kind', ${conversations.metadata}->>'agentSlug', '') = '')`;

module.exports = { isV1, isV1Sql };
