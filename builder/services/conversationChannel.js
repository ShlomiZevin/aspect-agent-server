/**
 * conversationChannel — where a conversation happened (task #1066).
 *
 * A WhatsApp conversation is a regular conversation with a channel. Two
 * existing columns already say everything, so there is no new field:
 *
 *   conversations.channel        'web' (default) | 'whatsapp' | 'voice'
 *                                — set by the channel that opened it
 *                                  (whatsappWebhook/agentTurn.js, voiceChannel/conversation.js)
 *   conversations.metadata.kind  'live' | 'builder-preview' | 'simulation'
 *                                — the surface it was born in (runtimeRoute POST /conversations)
 *
 * The ONE channel every screen and the Builder MCP show, derived here:
 *
 *   whatsapp    channel = 'whatsapp'
 *   voice       channel = 'voice'
 *   web         the customer chat on the site (kind 'live', channel 'web')
 *   builder     the Builder's own test chat (kind 'builder-preview')
 *   simulation  a test run by an outside AI through the Builder MCP (kind 'simulation')
 *
 * null = a V1 conversation (no surface tag) — not a Builder conversation.
 * `CHANNEL_SQL` / `channelSql(alias)` is the same rule in SQL, so a
 * filter and a count never disagree with the row's mark.
 */

const CHANNELS = ['whatsapp', 'web', 'voice', 'builder', 'simulation'];

/** @param {{ channel?: string|null, metadata?: object|null }} conv  a conversations row (or its two fields) */
function channelOf(conv) {
  const ch = conv && conv.channel;
  if (ch === 'whatsapp' || ch === 'voice') return ch;
  const kind = conv && conv.metadata && conv.metadata.kind;
  if (kind === 'live') return 'web';
  if (kind === 'builder-preview') return 'builder';
  if (kind === 'simulation') return 'simulation';
  return null;
}

/** The rule in SQL, for the conversations table under `alias` (a fixed identifier, never user input). */
const channelSql = (alias = 'c') => `(CASE
  WHEN ${alias}.channel IN ('whatsapp', 'voice') THEN ${alias}.channel
  WHEN ${alias}.metadata->>'kind' = 'live' THEN 'web'
  WHEN ${alias}.metadata->>'kind' = 'builder-preview' THEN 'builder'
  WHEN ${alias}.metadata->>'kind' = 'simulation' THEN 'simulation'
END)`;
const CHANNEL_SQL = channelSql('c');

/** The channels that are a customer talking to the agent (the customer chat, `metadata.kind = 'live'`). */
const CUSTOMER_CHANNELS = ['whatsapp', 'web', 'voice'];

module.exports = { CHANNELS, CUSTOMER_CHANNELS, CHANNEL_SQL, channelSql, channelOf };
