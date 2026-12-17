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

/**
 * This visitor's conversation so far, as the customer sees it (field setup
 * applied — messageHandling.textForCustomer, like the runtime does for an
 * outsider). Nothing is created: no visitor or conversation yet → [].
 */
async function history({ page, slug, visitorId, limit = 40 }) {
  const d = db.getDrizzle();
  const [user] = await d.select().from(users).where(eq(users.externalId, `voice_${page}_${visitorId}`)).limit(1);
  if (!user) return [];
  const [conv] = await d.select({ id: conversations.id }).from(conversations)
    .where(and(
      eq(conversations.userId, user.id),
      eq(conversations.channel, 'voice'),
      sql`${conversations.metadata}->>'agentSlug' = ${slug}`,
      sql`${conversations.metadata}->'voice'->>'page' = ${page}`,
    ))
    .orderBy(desc(conversations.id))
    .limit(1);
  if (!conv) return [];
  const { messages } = require('../db/schema');
  const messageHandling = require('../builder/runtime/messageHandling');
  const rows = await d.select().from(messages)
    .where(eq(messages.conversationId, conv.id))
    .orderBy(desc(messages.createdAt))
    .limit(limit);
  return rows.reverse()
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.content)
    .map(m => ({ role: m.role, text: messageHandling.textForCustomer(m), at: m.createdAt }));
}

module.exports = { open, history, cleanVisitorId, selfUrl, BY, _internals: { userFor, conversationFor } };
