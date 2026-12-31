/**
 * A Builder agent answering on WhatsApp (#1037, step 2).
 *
 * One end user per phone (users.external_id = 'wa_<phone>', source
 * 'whatsapp' — an account id, made here and nowhere else), and one ongoing
 * conversation per phone and agent (channel 'whatsapp', metadata.whatsapp =
 * { phone, phoneNumberId }). If the number moves to another agent, that agent
 * starts its own conversation with the person.
 *
 * The turn itself is the customer chat's own: this posts to the same runtime
 * endpoints the live chat uses (like builder/services/mcpConversations.js
 * does — re-implementing a turn would make WhatsApp turns slightly different
 * from web ones) and reads its event stream. Each reply is handed to
 * onReply the moment it arrives — the stream stays open a few seconds more
 * while the background add-ons finish, and the customer shouldn't wait for
 * them. The version that runs is the published one (what customers get).
 *
 * One turn at a time per phone: two quick messages would otherwise run two
 * turns over the same memory and overwrite each other (lessons 2026-11-12).
 * A Postgres advisory lock holds it across server instances.
 */
const { and, eq, desc, sql } = require('drizzle-orm');
const db = require('../services/db.pg');
const { users, conversations } = require('../db/schema');
const internal = require('../access/internal');
const { mergeMetadata } = require('../builder/runtime/conversationMeta');
const { REAL } = require('../builder/runtime/conversationAudience');

const TURN_TIMEOUT_MS = 3 * 60 * 1000;
const BY = 'whatsapp';

function selfUrl(pathname) {
  return `http://127.0.0.1:${process.env.PORT || 3000}${pathname}`;
}

async function agentSlugOf(agentId) {
  const { rows } = await db.query('SELECT slug FROM builder_agents WHERE id = $1', [String(agentId)]);
  if (!rows.length) throw new Error(`agent ${agentId} no longer exists`);
  return rows[0].slug;
}

/** The person's user row (made once, the first time they write). */
async function userFor(phone, contactName) {
  const d = db.getDrizzle();
  const externalId = `wa_${phone}`;
  const [found] = await d.select().from(users).where(eq(users.externalId, externalId)).limit(1);
  if (found) {
    if (contactName && !found.name) await d.update(users).set({ name: contactName }).where(eq(users.id, found.id));
    return found;
  }
  const [made] = await d.insert(users).values({
    externalId, phone, name: contactName || null, role: 'user', source: 'whatsapp', subscription: 'demo',
  }).onConflictDoNothing({ target: users.externalId }).returning();
  if (made) return made;
  const [again] = await d.select().from(users).where(eq(users.externalId, externalId)).limit(1);
  return again;
}

/**
 * This person's ongoing WhatsApp conversation with this agent, or a new one.
 * `fresh` always starts a new one (the team's reset command): the newest
 * conversation is the ongoing one, so every later message goes there.
 */
async function conversationFor({ user, phone, phoneNumberId, slug, fresh = false }) {
  const d = db.getDrizzle();
  const [existing] = fresh ? [] : await d.select({ id: conversations.id }).from(conversations)
    .where(and(
      eq(conversations.userId, user.id),
      eq(conversations.channel, 'whatsapp'),
      sql`${conversations.metadata}->>'agentSlug' = ${slug}`,
      sql`${conversations.metadata}->'whatsapp'->>'phoneNumberId' = ${String(phoneNumberId)}`,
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
  // A real person on a real phone is a customer: the conversation is born
  // REAL, so the agent's triggers reach it (#1086). Our team switches one to
  // Test from the tag in the Builder chat header.
  await d.update(conversations).set({
    channel: 'whatsapp',
    metadata: mergeMetadata({ whatsapp: { phone, phoneNumberId: String(phoneNumberId) }, audience: REAL }),
  }).where(eq(conversations.id, body.conversationId));
  return { id: body.conversationId, created: true };
}

/** Read an SSE response to its end; hand each `data:` event to onEvent. */
async function readEvents(res, onEvent) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try { onEvent(JSON.parse(line.slice(5).trim())); } catch { /* keep-alive or partial */ }
      }
    }
  }
}

/**
 * One turn of the customer chat. Each reply (and a data protection block's
 * fixed message) goes to onReply as it arrives, in order.
 * → { replies, blocked, userMessageId } — userMessageId: the person's message as
 * the conversation keeps it (null when it was blocked). Throws when the turn
 * failed (err.repliesSent says how many had gone out by then).
 */
async function runTurn({ slug, conversationId, ownerUserId, text, onReply = async () => {} }) {
  const url = selfUrl(`/api/agents/${encodeURIComponent(slug)}/conversations/${conversationId}/messages`);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await internal.headersFor(url, BY)) },
    body: JSON.stringify({ ownerUserId, userMessage: text, version: 'published', surface: 'go' }),
    signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw new Error(`the agent did not accept the message (${res.status}) ${body.slice(0, 200)}`);
  }
  const replies = [];
  let failure = null;
  let userMessageId = null;
  let blocked = false;
  let sending = Promise.resolve();
  let sendError = null;
  // messageId: the reply's row in the conversation (the runtime's assistant.message
  // carries it), so what goes to WhatsApp stays linked to it (#1100).
  const hand = (t, messageId = null) => {
    const textOut = String(t || '').trim();
    if (!textOut) return;
    replies.push(textOut);
    sending = sending.then(() => onReply(textOut, messageId)).catch(err => { sendError = sendError || err; });
  };
  await readEvents(res, ev => {
    if (ev.type === 'conversation') userMessageId = Number.isInteger(ev.messageId) ? ev.messageId : null;
    else if (ev.type === 'protection.blocked') { blocked = true; hand(ev.message); }
    else if (ev.type === 'assistant.message') hand(ev.text, Number.isInteger(ev.messageId) ? ev.messageId : null);
    else if (ev.type === 'addon.error' && ev.instanceId == null) failure = (ev.error && ev.error.message) || 'the turn failed';
  });
  await sending;
  if (sendError) throw Object.assign(sendError, { repliesSent: replies.length - 1, userMessageId });
  if (failure) throw Object.assign(new Error(`the agent's turn failed: ${failure}`), { repliesSent: replies.length, userMessageId });
  return { replies, blocked, userMessageId };
}

// ── One at a time per phone ───────────────────────────────────────────
const chains = new Map();
function oneAtATime(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const client = await db.getClient();
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => {});
      client.release();
    }
  });
  chains.set(key, next);
  next.finally(() => { if (chains.get(key) === next) chains.delete(key); }).catch(() => {});
  return next;
}

/**
 * The agent answers one incoming message; onReply(text, conversationId,
 * messageId) sends each reply as it comes.
 * `text` is the words, or an async function that produces them (a voice
 * note's transcription). It runs INSIDE this phone's turn, so a voice note
 * keeps its place in the order the person wrote; null from it means no turn.
 * @returns {{ conversationId, userMessageId, replies, blocked, created }} or { skipped: true }
 * — a failure throws with err.conversationId, err.userMessageId and err.repliesSent.
 */
function answer({ agentId, phone, phoneNumberId, contactName, text, onReply = async () => {} }) {
  return oneAtATime(`wa:${phoneNumberId}:${phone}`, async () => {
    if (typeof text === 'function') {
      text = await text();
      if (text == null) return { skipped: true, conversationId: null, replies: [], blocked: false };
    }
    const slug = await agentSlugOf(agentId);
    const user = await userFor(phone, contactName);
    const conv = await conversationFor({ user, phone, phoneNumberId, slug });
    try {
      const turn = await runTurn({ slug, conversationId: conv.id, ownerUserId: user.externalId, text, onReply: (t, messageId) => onReply(t, conv.id, messageId) });
      return { conversationId: conv.id, created: conv.created, ...turn };
    } catch (err) {
      throw Object.assign(err, { conversationId: conv.id, repliesSent: err.repliesSent || 0 });
    }
  });
}

/**
 * The team's reset command: a fresh conversation for this phone with the
 * number's agent, in the phone's turn order. No agent turn runs.
 * → { conversationId }
 */
function reset({ agentId, phone, phoneNumberId, contactName }) {
  return oneAtATime(`wa:${phoneNumberId}:${phone}`, async () => {
    const slug = await agentSlugOf(agentId);
    const user = await userFor(phone, contactName);
    const conv = await conversationFor({ user, phone, phoneNumberId, slug, fresh: true });
    return { conversationId: conv.id };
  });
}

/**
 * Run fn in this phone's turn order on this number — after any turn that is
 * running, before the next. Anything else that writes to the phone's
 * conversation (a template sent from the management center, #1101) waits here.
 */
const inPhoneOrder = (phoneNumberId, phone, fn) => oneAtATime(`wa:${phoneNumberId}:${phone}`, fn);

module.exports = { answer, reset, inPhoneOrder, _internals: { userFor, conversationFor, runTurn, oneAtATime, readEvents } };
