const db = require('./db.pg');
const { messages, messageFeedback, feedbackTags, agents, conversations, users } = require('../db/schema');
const { eq, and, desc, sql, ilike, lt } = require('drizzle-orm');
const { sanitizeFeedbackHtml, looksLikeHtml } = require('./sanitize-feedback-html');
const { sendFeedbackEmail } = require('./email.service');

const escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Feedback Service
 *
 * Manages feedback/comments on assistant messages and tag registry
 */
class FeedbackService {
  constructor() {
    this.drizzle = null;
  }

  initialize() {
    this.drizzle = db.getDrizzle();
  }

  // ─── Tag Registry ───────────────────────────────────────────────────

  /**
   * Get all tags for an agent (for autocomplete)
   */
  async getTagsForAgent(agentId) {
    if (!this.drizzle) this.initialize();

    const tags = await this.drizzle
      .select({
        name: feedbackTags.name,
        color: feedbackTags.color,
        usageCount: feedbackTags.usageCount,
      })
      .from(feedbackTags)
      .where(eq(feedbackTags.agentId, agentId))
      .orderBy(desc(feedbackTags.usageCount));

    return tags;
  }

  /**
   * Search tags by prefix (for autocomplete after 3 chars)
   */
  async searchTags(agentId, query) {
    if (!this.drizzle) this.initialize();

    const tags = await this.drizzle
      .select({
        name: feedbackTags.name,
        color: feedbackTags.color,
      })
      .from(feedbackTags)
      .where(and(
        eq(feedbackTags.agentId, agentId),
        ilike(feedbackTags.name, `${query}%`)
      ))
      .orderBy(desc(feedbackTags.usageCount))
      .limit(10);

    return tags;
  }

  /**
   * Get or create a tag, incrementing usage count
   */
  async getOrCreateTag(agentId, tagName, tagColor) {
    if (!this.drizzle) this.initialize();

    // Try to find existing tag
    const existing = await this.drizzle
      .select()
      .from(feedbackTags)
      .where(and(
        eq(feedbackTags.agentId, agentId),
        eq(feedbackTags.name, tagName)
      ))
      .limit(1);

    if (existing.length > 0) {
      // Increment usage count
      await this.drizzle
        .update(feedbackTags)
        .set({ usageCount: sql`${feedbackTags.usageCount} + 1` })
        .where(eq(feedbackTags.id, existing[0].id));

      return { name: existing[0].name, color: existing[0].color };
    }

    // Create new tag
    const [newTag] = await this.drizzle
      .insert(feedbackTags)
      .values({
        agentId,
        name: tagName,
        color: tagColor,
        usageCount: 1,
      })
      .returning();

    return { name: newTag.name, color: newTag.color };
  }

  // ─── Feedback CRUD ──────────────────────────────────────────────────

  /**
   * Create feedback on an assistant message
   */
  async createFeedback(assistantMessageId, feedbackText, tags, createdBy = null) {
    if (!this.drizzle) this.initialize();

    // Get the assistant message to find its conversation and preceding user message
    const [assistantMessage] = await this.drizzle
      .select({
        id: messages.id,
        conversationId: messages.conversationId,
        metadata: messages.metadata,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(eq(messages.id, assistantMessageId))
      .limit(1);

    if (!assistantMessage) {
      throw new Error(`Message not found: ${assistantMessageId}`);
    }

    // Find the preceding user message in the same conversation
    const [userMessage] = await this.drizzle
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.conversationId, assistantMessage.conversationId),
        eq(messages.role, 'user'),
        lt(messages.createdAt, assistantMessage.createdAt)
      ))
      .orderBy(desc(messages.createdAt))
      .limit(1);

    // Get crewMember from assistant message metadata
    const crewMember = assistantMessage.metadata?.crewMember || null;

    // Get agentId from conversation for tag registry
    const [conversation] = await this.drizzle
      .select({ agentId: conversations.agentId })
      .from(conversations)
      .where(eq(conversations.id, assistantMessage.conversationId))
      .limit(1);

    // Register tags in the tag registry
    if (tags && tags.length > 0 && conversation) {
      for (const tag of tags) {
        await this.getOrCreateTag(conversation.agentId, tag.name, tag.color);
      }
    }

    // Insert feedback
    const [feedback] = await this.drizzle
      .insert(messageFeedback)
      .values({
        assistantMessageId,
        userMessageId: userMessage?.id || null,
        // agentId was resolved above (for tag registration) but never made it
        // into this insert — every message-scoped feedback row landed with a
        // NULL agent_id, invisible to every agent-scoped admin Feedback page
        // (that view filters WHERE agent_id = ...). Old rows were papered
        // over by a one-time backfill; this closes the gap at the source so
        // new rows (e.g. from the "Reject answer" flow) don't need one.
        agentId: conversation?.agentId ?? null,
        feedbackText,
        tags: tags || [],
        crewMember,
        createdBy,
      })
      .returning();

    this._emailFeedback(feedback, { agentId: conversation?.agentId });
    return feedback;
  }

  /**
   * Feedback volunteered from the sidebar rather than attached to a reply.
   *
   * Shares the message_feedback table, tag registry and inbox with
   * message-scoped feedback (see 003_general_feedback.sql for why a second
   * table was rejected). The only structural difference is that there is no
   * message to reference, so the agent is recorded directly.
   *
   * `feedbackText` may contain HTML when the user pasted a screenshot — it is
   * sanitised here, at the trust boundary, because this content is authored by
   * one person and later rendered to another on the reviewer dashboard.
   */
  async createGeneralFeedback({ agentName, feedbackText, tags, contact, contextUrl, createdBy = null }) {
    if (!this.drizzle) this.initialize();

    const [agent] = await this.drizzle
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.name, agentName))
      .limit(1);

    if (!agent) throw new Error(`Agent not found: ${agentName}`);

    if (tags && tags.length > 0) {
      for (const tag of tags) {
        await this.getOrCreateTag(agent.id, tag.name, tag.color);
      }
    }

    const [feedback] = await this.drizzle
      .insert(messageFeedback)
      .values({
        assistantMessageId: null,
        userMessageId: null,
        agentId: agent.id,
        source: 'general',
        feedbackText: sanitizeFeedbackHtml(feedbackText),
        contact: contact ? String(contact).slice(0, 200) : null,
        contextUrl: contextUrl ? String(contextUrl).slice(0, 2000) : null,
        tags: tags || [],
        crewMember: null,
        createdBy,
      })
      .returning();

    this._emailFeedback(feedback, { agentId: agent.id });
    return feedback;
  }

  /**
   * Mail every new feedback item to Aspect's inbox (task #139). Fire and
   * forget: the row is already saved, so a mail failure is only logged and
   * never fails the user's submit.
   */
  _emailFeedback(feedback, { agentId }) {
    (async () => {
      const [agent] = agentId
        ? await this.drizzle.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1)
        : [];
      const [user] = feedback.createdBy
        ? await this.drizzle.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, feedback.createdBy)).limit(1)
        : [];
      const contentOf = async id => {
        if (!id) return null;
        const [m] = await this.drizzle.select({ content: messages.content }).from(messages).where(eq(messages.id, id)).limit(1);
        return m?.content ? m.content.slice(0, 1500) : null;
      };
      const text = feedback.feedbackText || '';
      await sendFeedbackEmail({
        agentName: agent?.name || 'Unknown agent',
        source: feedback.source || 'message',
        // Message feedback is stored unsanitised — sanitise before it goes into a mail.
        bodyHtml: looksLikeHtml(text) ? sanitizeFeedbackHtml(text) : escapeHtml(text),
        tags: feedback.tags,
        contact: feedback.contact,
        contextUrl: feedback.contextUrl,
        user,
        question: await contentOf(feedback.userMessageId),
        answer: await contentOf(feedback.assistantMessageId),
      });
    })().catch(err => console.error(`❌ Feedback email failed (feedback ${feedback.id}):`, err.message));
  }

  /**
   * Get feedback for a specific message
   */
  async getFeedbackForMessage(assistantMessageId) {
    if (!this.drizzle) this.initialize();

    const [feedback] = await this.drizzle
      .select()
      .from(messageFeedback)
      .where(eq(messageFeedback.assistantMessageId, assistantMessageId))
      .limit(1);

    return feedback || null;
  }

  /**
   * Update existing feedback
   */
  async updateFeedback(feedbackId, updates) {
    if (!this.drizzle) this.initialize();

    // If tags are being updated, register them in the tag registry
    if (updates.tags && updates.tags.length > 0) {
      // Get the feedback to find the message and agent
      const [feedback] = await this.drizzle
        .select({ assistantMessageId: messageFeedback.assistantMessageId })
        .from(messageFeedback)
        .where(eq(messageFeedback.id, feedbackId))
        .limit(1);

      if (feedback) {
        // Get agentId via message -> conversation
        const [message] = await this.drizzle
          .select({ conversationId: messages.conversationId })
          .from(messages)
          .where(eq(messages.id, feedback.assistantMessageId))
          .limit(1);

        if (message) {
          const [conversation] = await this.drizzle
            .select({ agentId: conversations.agentId })
            .from(conversations)
            .where(eq(conversations.id, message.conversationId))
            .limit(1);

          if (conversation) {
            for (const tag of updates.tags) {
              await this.getOrCreateTag(conversation.agentId, tag.name, tag.color);
            }
          }
        }
      }
    }

    const [updated] = await this.drizzle
      .update(messageFeedback)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(eq(messageFeedback.id, feedbackId))
      .returning();

    return updated;
  }

  /**
   * Delete feedback
   */
  async deleteFeedback(feedbackId) {
    if (!this.drizzle) this.initialize();

    await this.drizzle
      .delete(messageFeedback)
      .where(eq(messageFeedback.id, feedbackId));
  }

  // ─── Dashboard Queries ──────────────────────────────────────────────

  /**
   * Get all feedback for an agent (for dashboard)
   */
  async getFeedbackForAgent(agentName, limit = 100) {
    if (!this.drizzle) this.initialize();

    // Get agent ID and urlSlug
    const [agent] = await this.drizzle
      .select({ id: agents.id, urlSlug: agents.urlSlug })
      .from(agents)
      .where(eq(agents.name, agentName))
      .limit(1);

    if (!agent) {
      throw new Error(`Agent not found: ${agentName}`);
    }

    // Get feedback with message content
    const feedbackList = await this.drizzle
      .select({
        id: messageFeedback.id,
        assistantMessageId: messageFeedback.assistantMessageId,
        userMessageId: messageFeedback.userMessageId,
        feedbackText: messageFeedback.feedbackText,
        tags: messageFeedback.tags,
        crewMember: messageFeedback.crewMember,
        createdAt: messageFeedback.createdAt,
        source: messageFeedback.source,
        contact: messageFeedback.contact,
        contextUrl: messageFeedback.contextUrl,
        // Join assistant message content
        messageContent: messages.content,
        // Carries sqlQueries (see server.js /api/finance-assistant/stream) so
        // a reviewer can see exactly what ran, not just re-derive it by eye.
        messageMetadata: messages.metadata,
        // Join conversation external ID for linking
        conversationExternalId: conversations.externalId,
      })
      .from(messageFeedback)
      // LEFT, not INNER, since 003_general_feedback: sidebar feedback has no
      // message, and an inner join silently dropped it from this inbox
      // entirely — feedback the user believed they had sent.
      .leftJoin(messages, eq(messages.id, messageFeedback.assistantMessageId))
      .leftJoin(conversations, eq(conversations.id, messages.conversationId))
      // Filter on the feedback's own agent_id (backfilled for old rows) rather
      // than the conversation's, so message-less rows are still attributable.
      .where(eq(messageFeedback.agentId, agent.id))
      .orderBy(desc(messageFeedback.createdAt))
      .limit(limit);

    // For each feedback, get the user message content
    const result = await Promise.all(feedbackList.map(async (fb) => {
      let userMessage = '';
      if (fb.userMessageId) {
        const [userMsg] = await this.drizzle
          .select({ content: messages.content })
          .from(messages)
          .where(eq(messages.id, fb.userMessageId))
          .limit(1);
        userMessage = userMsg?.content || '';
      }

      return {
        id: String(fb.id),
        // Null for general feedback — the dashboard must not assume a message
        // exists just because a row does.
        assistantMessageId: fb.assistantMessageId ? String(fb.assistantMessageId) : null,
        userMessageId: fb.userMessageId ? String(fb.userMessageId) : null,
        source: fb.source || 'message',
        contact: fb.contact || null,
        contextUrl: fb.contextUrl || null,
        feedbackText: fb.feedbackText || '',
        // Flags rows written since screenshots were allowed, so the reviewer UI
        // can render HTML for those and plain text for the legacy rows rather
        // than showing one format's markup as the other's content.
        isHtml: looksLikeHtml(fb.feedbackText),
        tags: fb.tags || [],
        crewMember: fb.crewMember,
        messageContent: fb.messageContent,
        sqlQueries: fb.messageMetadata?.sqlQueries || [],
        userMessage,
        conversationId: fb.conversationExternalId,
        agentUrlSlug: agent.urlSlug,
        createdAt: fb.createdAt,
      };
    }));

    return result;
  }

  /**
   * Get feedback stats for an agent (for dashboard)
   */
  async getFeedbackStats(agentName) {
    if (!this.drizzle) this.initialize();

    // Get agent ID
    const [agent] = await this.drizzle
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.name, agentName))
      .limit(1);

    if (!agent) {
      throw new Error(`Agent not found: ${agentName}`);
    }

    // Get all feedback for this agent
    const feedbackList = await this.drizzle
      .select({
        tags: messageFeedback.tags,
        crewMember: messageFeedback.crewMember,
      })
      .from(messageFeedback)
      // Same reason as getFeedbackForAgent: general feedback has no message,
      // and an inner join would leave it out of the counts.
      .leftJoin(messages, eq(messages.id, messageFeedback.assistantMessageId))
      .leftJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(eq(messageFeedback.agentId, agent.id));

    // Aggregate tags
    const tagCounts = new Map();
    for (const fb of feedbackList) {
      if (fb.tags && Array.isArray(fb.tags)) {
        for (const tag of fb.tags) {
          const key = tag.name;
          if (tagCounts.has(key)) {
            tagCounts.get(key).count++;
          } else {
            tagCounts.set(key, { tag: { name: tag.name, color: tag.color }, count: 1 });
          }
        }
      }
    }

    // Aggregate crew members
    const crewCounts = new Map();
    for (const fb of feedbackList) {
      if (fb.crewMember) {
        crewCounts.set(fb.crewMember, (crewCounts.get(fb.crewMember) || 0) + 1);
      }
    }

    const tagAggregations = [...tagCounts.values()].sort((a, b) => b.count - a.count);
    const crewAggregations = [...crewCounts.entries()]
      .map(([crewMember, count]) => ({ crewMember, count }))
      .sort((a, b) => b.count - a.count);

    return {
      totalFeedback: feedbackList.length,
      tagAggregations,
      crewAggregations,
    };
  }
}

module.exports = new FeedbackService();
