/**
 * Who is talking, and in which Lybi conversation (the voice channel).
 *
 * One user per visitor of a page (users.external_id = 'voice_<page>_<visitorId>',
 * source 'voice' — the visitor id is the browser's own random id), and one
 * ongoing conversation per visitor and agent (channel 'voice',
 * metadata.voice = { page }). Coming back to the page continues the same
 * conversation, like WhatsApp does per phone.
 *
 * The conversation itself is born through the runtime's own endpoint (like
 * whatsappWebhook/agentTurn.js), so it is exactly a customer conversation.
 */
const { and, eq, desc, sql } = require('drizzle-orm');
const db = require('../services/db.pg');
const { users, conversations } = require('../db/schema');
const internal = require('../access/internal');
const { mergeMetadata } = require('../builder/runtime/conversationMeta');

const BY = 'voice';

function selfUrl(pathname) {
  return `http://127.0.0.1:${process.env.PORT || 3000}${pathname}`;
}

function cleanVisitorId(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : null;
}

async function userFor(page, visitorId) {
  const d = db.getDrizzle();
  const externalId = `voice_${page}_${visitorId}`;
  const [found] = await d.select().from(users).where(eq(users.externalId, externalId)).limit(1);
  if (found) return found;
  const [made] = await d.insert(users).values({
    externalId, role: 'user', source: 'voice', subscription: 'demo',
  }).onConflictDoNothing({ target: users.externalId }).returning();
  if (made) return made;
  const [again] = await d.select().from(users).where(eq(users.externalId, externalId)).limit(1);
  return again;
}

async function conversationFor({ user, page, slug }) {
  const d = db.getDrizzle();
  const [existing] = await d.select({ id: conversations.id }).from(conversations)
    .where(and(
      eq(conversations.userId, user.id),
      eq(conversations.channel, 'voice'),
      sql`${conversations.metadata}->>'agentSlug' = ${slug}`,
      sql`${conversations.metadata}->'voice'->>'page' = ${page}`,
    ))
    .orderBy(desc(conversations.id))
    .limit(1);
  if (existing) return { id: existing.id, created: false };

  const url = selfUrl(`/api/agents/${encodeURIComponent(slug)}/conversations`);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await internal.headersFor(url, BY)) },
    body: JSON.stringify({ ownerUserId: user.externalId, source: 'live' }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.conversationId) throw new Error(body.error || `could not start the conversation (${res.status})`);
  await d.update(conversations).set({
    channel: 'voice',
    metadata: mergeMetadata({ voice: { page } }),
  }).where(eq(conversations.id, body.conversationId));
  return { id: body.conversationId, created: true };
}

/** → { user, conversationId, created } for this visitor on this page. */
async function open({ page, slug, visitorId }) {
  const user = await userFor(page, visitorId);
  const conv = await conversationFor({ user, page, slug });
  return { user, conversationId: conv.id, created: conv.created };
}

/** This visitor's existing conversation on this page (nothing is created) → its id, or null. */
async function existing({ page, slug, visitorId }) {
  const d = db.getDrizzle();
  const [user] = await d.select().from(users).where(eq(users.externalId, `voice_${page}_${visitorId}`)).limit(1);
  if (!user) return null;
  const [conv] = await d.select({ id: conversations.id }).from(conversations)
    .where(and(
      eq(conversations.userId, user.id),
      eq(conversations.channel, 'voice'),
      sql`${conversations.metadata}->>'agentSlug' = ${slug}`,
      sql`${conversations.metadata}->'voice'->>'page' = ${page}`,
    ))
    .orderBy(desc(conversations.id))
    .limit(1);
  return conv ? conv.id : null;
}

/**
 * This visitor's conversation so far, as the customer sees it (field setup
 * applied — messageHandling.textForCustomer, like the runtime does for an
 * outsider). Nothing is created: no visitor or conversation yet → [].
 */
async function history({ page, slug, visitorId, limit = 40 }) {
  const convId = await existing({ page, slug, visitorId });
  if (!convId) return [];
  const { messages } = require('../db/schema');
  const messageHandling = require('../builder/runtime/messageHandling');
  const rows = await db.getDrizzle().select().from(messages)
    .where(eq(messages.conversationId, convId))
    .orderBy(desc(messages.createdAt))
    .limit(limit);
  return rows.reverse()
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.content)
    .map(m => ({ id: m.id, role: m.role, text: messageHandling.textForCustomer(m), at: m.createdAt }));
}

/**
 * One of the agent's replies in THIS visitor's conversation, as the customer
 * sees it — what the page may have spoken aloud (route.js /speak). Any other
 * message (another visitor's, the visitor's own, unknown) → null.
 */
async function answer({ page, slug, visitorId, messageId }) {
  const convId = await existing({ page, slug, visitorId });
  if (!convId) return null;
  const { messages } = require('../db/schema');
  const messageHandling = require('../builder/runtime/messageHandling');
  const [m] = await db.getDrizzle().select().from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.conversationId, convId), eq(messages.role, 'assistant')))
    .limit(1);
  return m && m.content ? messageHandling.textForCustomer(m) : null;
}

/**
 * The page's saved opening in this conversation: the agent's FIRST message that spoke first
 * with `reason` (turn.opening saves it so: metadata.proactive + metadata.reason) → { id, text }
 * as the customer sees it, or null (no opening yet).
 */
async function savedOpening({ conversationId, reason }) {
  const { messages } = require('../db/schema');
  const messageHandling = require('../builder/runtime/messageHandling');
  const [m] = await db.getDrizzle().select().from(messages)
    .where(and(
      eq(messages.conversationId, conversationId),
      eq(messages.role, 'assistant'),
      sql`${messages.metadata}->>'reason' = ${reason}`,
    ))
    .orderBy(messages.id)
    .limit(1);
  return m && m.content ? { id: m.id, text: messageHandling.textForCustomer(m) } : null;
}

module.exports = { open, history, answer, savedOpening, cleanVisitorId, selfUrl, BY, _internals: { userFor, conversationFor, existing } };
