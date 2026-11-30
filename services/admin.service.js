const db = require('./db.pg');
const { users, conversations, messages, thinkingSteps, agents } = require('../db/schema');
const { eq, and, or, like, desc, asc, sql, count, inArray } = require('drizzle-orm');
const { suspensionOf, AUTO_SUSPEND_HOURS } = require('../builder/runtime/userSuspension');

/** A user row plus its suspension as of now (#909, #1002) — the Users page reads `suspension`, never the raw keys. */
const withSuspension = (user) => (user ? { ...user, suspension: suspensionOf(user.metadata) } : user);

/**
 * Admin Service
 *
 * Manages users and provides admin functionality for the dashboard
 */
class AdminService {
  constructor() {
    this.drizzle = null;
  }

  /**
   * Initialize the service
   */
  initialize() {
    this.drizzle = db.getDrizzle();
  }

  /**
   * Get all users with filters and conversation counts
   * @param {Object} filters - Filter options
   * @param {string} filters.source - Filter by source (web/whatsapp)
   * @param {string} filters.tenant - Filter by tenant
   * @param {string} filters.subscription - Filter by subscription (demo/pro)
   * @param {string} filters.search - Search in phone, email, name, externalId
   * @param {string} filters.agentName - Filter by agent (url_slug or name)
   * @param {number} filters.limit - Max results (default 100)
   * @param {number} filters.offset - Offset for pagination
   * @returns {Promise<Object>} - { users: Array, total: number }
   */
  async getUsers(filters = {}, options = {}) {
    if (!this.drizzle) this.initialize();

    const { source, tenant, subscription, search, agentName, includeSynthetic = false, limit = 100, offset = 0 } = filters;
    const { includeAllTenants = false } = options;

    // Build WHERE conditions
    const conditions = [];

    // Hide users with no tenant (anonymous/internal users) from the admin list.
    // Each client's admin should only see their own tenanted users.
    // Super admin (`includeAllTenants`) bypasses this to see everything.
    // When `agentName` is set (V2 builder admin), the agent join below IS
    // the scope — V2 builder users carry no tenant, so applying the gate
    // would hide them all. Skip it in that case.
    if (!includeAllTenants && !agentName) {
      conditions.push(sql`${users.tenant} IS NOT NULL AND ${users.tenant} != ''`);
    }

    // Hide synthetic users (test-runner personas) by default.
    if (!includeSynthetic) {
      conditions.push(sql`(${users.metadata}->>'synthetic' IS NULL OR ${users.metadata}->>'synthetic' = 'false')`);
    }

    if (source) {
      conditions.push(eq(users.source, source));
    }

    if (tenant) {
      conditions.push(eq(users.tenant, tenant));
    }

    if (subscription) {
      conditions.push(eq(users.subscription, subscription));
    }

    if (search) {
      const searchPattern = `%${search}%`;
      conditions.push(
        or(
          like(users.phone, searchPattern),
          like(users.email, searchPattern),
          like(users.name, searchPattern),
          like(users.externalId, searchPattern)
        )
      );
    }

    if (agentName) {
      const agentSlug = agentName.toLowerCase();
      // Two ways to belong to an agent: you've talked to it, OR you were
      // created for it (tenant = agent slug — the V2 builder admin's
      // "Add user" flow for customer chat access). The OR keeps freshly
      // created users visible before their first conversation.
      // metadata->>'kind' restricts to V2-runtime conversations — V1 rows
      // share the same legacy agent row on slug collisions (e.g. freeda)
      // but carry no tag, so V1 users don't leak into the V2 admin.
      conditions.push(
        sql`(${users.id} IN (
          SELECT DISTINCT c.user_id FROM conversations c
          JOIN agents a ON a.id = c.agent_id
          WHERE (LOWER(a.url_slug) = ${agentSlug} OR LOWER(a.name) = ${agentSlug})
            AND c.metadata->>'kind' IN ('builder-preview', 'live')
        ) OR LOWER(COALESCE(${users.tenant}, '')) = ${agentSlug})`
      );
    }

    // Get total count
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const totalResult = await this.drizzle
      .select({ count: count() })
      .from(users)
      .where(whereClause);

    const total = totalResult[0]?.count || 0;

    // Get users with conversation counts
    const userList = await this.drizzle
      .select({
        id: users.id,
        externalId: users.externalId,
        email: users.email,
        name: users.name,
        phone: users.phone,
        role: users.role,
        source: users.source,
        subscription: users.subscription,
        tenant: users.tenant,
        whatsappConversationId: users.whatsappConversationId,
        lastActiveAt: users.lastActiveAt,
        metadata: users.metadata,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .where(whereClause)
      .orderBy(desc(users.createdAt))
      .limit(limit)
      .offset(offset);

    // Get conversation counts for each user. When the list is scoped
    // to an agent, scope the count the same way so the number matches
    // what the agent's admin drill-down actually shows (otherwise the
    // count is cross-agent and overstates this agent's conversations).
    const agentConvFilter = agentName
      ? sql`(agent_id IN (SELECT id FROM agents WHERE LOWER(url_slug) = ${agentName.toLowerCase()} OR LOWER(name) = ${agentName.toLowerCase()})
          AND metadata->>'kind' IN ('builder-preview', 'live'))`
      : null;

    const usersWithCounts = await Promise.all(
      userList.map(async (user) => {
        const convCountResult = await this.drizzle
          .select({ count: count() })
          .from(conversations)
          .where(
            and(
              eq(conversations.userId, user.id),
              eq(conversations.status, 'active'),
              ...(agentConvFilter ? [agentConvFilter] : [])
            )
          );

        return withSuspension({
          ...user,
          conversationCount: convCountResult[0]?.count || 0,
        });
      })
    );

    return { users: usersWithCounts, total };
  }

  /**
   * Get a single user by ID with full details
   * @param {number} userId - User ID
   * @returns {Promise<Object|null>} - User object or null
   */
  async getUserById(userId) {
    if (!this.drizzle) this.initialize();

    const result = await this.drizzle
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (result.length === 0) {
      return null;
    }

    const user = result[0];

    // Get conversation count
    const convCountResult = await this.drizzle
      .select({ count: count() })
      .from(conversations)
      .where(
        and(
          eq(conversations.userId, user.id),
          eq(conversations.status, 'active')
        )
      );

    // Get conversations list
    const userConversations = await this.drizzle
      .select({
        id: conversations.id,
        externalId: conversations.externalId,
        channel: conversations.channel,
        status: conversations.status,
        createdAt: conversations.createdAt,
        updatedAt: conversations.updatedAt,
      })
      .from(conversations)
      .where(eq(conversations.userId, user.id))
      .orderBy(desc(conversations.updatedAt));

    return {
      ...user,
      conversationCount: convCountResult[0]?.count || 0,
      conversations: userConversations,
    };
  }

  /**
   * Update a user's fields
   * @param {number} userId - User ID
   * @param {Object} updates - Fields to update
   * @returns {Promise<Object>} - Updated user
   */
  /**
   * Suspend or reactivate a user (#909). Kept in metadata.suspendedAt so
   * nothing about the user or their conversations is removed: a suspended
   * user simply can't start conversations or send messages until reactivated.
   * Both directions also drop metadata.autoSuspendAt (#1002): suspending
   * now makes it moot, and reactivating a user whose limit ran out must not
   * suspend them again the next moment.
   */
  async setSuspended(userId, suspended) {
    if (!this.drizzle) this.initialize();
    const [row] = await this.drizzle.select({ metadata: users.metadata }).from(users).where(eq(users.id, userId)).limit(1);
    if (!row) throw new Error('User not found');
    const metadata = { ...(row.metadata || {}) };
    if (suspended) metadata.suspendedAt = new Date().toISOString();
    else delete metadata.suspendedAt;
    delete metadata.autoSuspendAt;
    const [updated] = await this.drizzle.update(users)
      .set({ metadata, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning();
    return withSuspension(updated);
  }

  /**
   * Turn a user's auto-suspend off (#1002) — drops metadata.autoSuspendAt.
   * A user it already suspended stays suspended: that is Reactivate's job.
   */
  async clearAutoSuspend(userId) {
    if (!this.drizzle) this.initialize();
    const [row] = await this.drizzle.select({ metadata: users.metadata }).from(users).where(eq(users.id, userId)).limit(1);
    if (!row) throw new Error('User not found');
    if (suspensionOf(row.metadata).suspended) throw new Error('User is already suspended — reactivate instead');
    const metadata = { ...(row.metadata || {}) };
    delete metadata.autoSuspendAt;
    const [updated] = await this.drizzle.update(users)
      .set({ metadata, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning();
    return withSuspension(updated);
  }

  /**
   * Mark or unmark a user as a REAL customer (#968, Admin → Users). Kept
   * in metadata.realCustomer (true, or absent). Read once, when the user
   * starts a conversation in the customer chat: that conversation is born
   * `metadata.audience = 'real'` and triggers may reach it. Changing it
   * later does not rewrite conversations that already exist.
   */
  async setRealCustomer(userId, real) {
    if (!this.drizzle) this.initialize();
    const [row] = await this.drizzle.select({ metadata: users.metadata }).from(users).where(eq(users.id, userId)).limit(1);
    if (!row) throw new Error('User not found');
    const metadata = { ...(row.metadata || {}) };
    if (real) metadata.realCustomer = true;
    else delete metadata.realCustomer;
    const [updated] = await this.drizzle.update(users)
      .set({ metadata, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning();
    return withSuspension(updated);
  }

  async updateUser(userId, updates) {
    if (!this.drizzle) this.initialize();

    // Only allow updating specific fields
    const allowedFields = ['name', 'email', 'phone', 'role', 'subscription', 'tenant'];
    const sanitizedUpdates = {};

    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        sanitizedUpdates[field] = updates[field];
      }
    }

    if (Object.keys(sanitizedUpdates).length === 0) {
      throw new Error('No valid fields to update');
    }

    sanitizedUpdates.updatedAt = new Date();

    const [updated] = await this.drizzle
      .update(users)
      .set(sanitizedUpdates)
      .where(eq(users.id, userId))
      .returning();

    if (!updated) {
      throw new Error(`User not found: ${userId}`);
    }

    console.log(`✅ Updated user ${userId}:`, Object.keys(sanitizedUpdates).join(', '));
    return updated;
  }

  /**
   * Create a new user manually (for pre-setup before WhatsApp conversation)
   * @param {Object} userData - User data
   * @param {string} userData.phone - Phone number (required)
   * @param {string} userData.tenant - Tenant/organization
   * @param {string} userData.subscription - Subscription level
   * @param {string} userData.role - User role
   * @param {string} userData.name - User name
   * @param {string} userData.email - User email
   * @param {number|null} userData.autoSuspendHours - 24 / 48 = suspended by
   *   itself that long after creation (#1002); null / absent = no limit
   * @returns {Promise<Object>} - Created user
   */
  async createUser(userData) {
    if (!this.drizzle) this.initialize();

    const { phone, tenant, subscription, role, name, email, autoSuspendHours = null } = userData;

    if (!name) {
      throw new Error('Name is required');
    }
    if (!phone) {
      throw new Error('Phone number is required');
    }
    const hours = autoSuspendHours == null || autoSuspendHours === '' ? null : Number(autoSuspendHours);
    if (hours !== null && !AUTO_SUSPEND_HOURS.includes(hours)) {
      throw new Error(`Auto-suspend must be ${AUTO_SUSPEND_HOURS.join(' or ')} hours, or off`);
    }

    // Uniqueness key is (name, phone, tenant). The same phone can recur across
    // tenants — each tenant runs its own population of users.
    const tenantValue = tenant || null;
    const dupConditions = [eq(users.name, name), eq(users.phone, phone)];
    dupConditions.push(
      tenantValue === null
        ? sql`${users.tenant} IS NULL`
        : eq(users.tenant, tenantValue)
    );

    const existing = await this.drizzle
      .select()
      .from(users)
      .where(and(...dupConditions))
      .limit(1);

    if (existing.length > 0) {
      const where = tenantValue ? `tenant "${tenantValue}"` : 'tenant null';
      throw new Error(`User "${name}" with phone ${phone} already exists in ${where}`);
    }

    // Create user with generated externalId. Include tenant in the key so the
    // same phone in different tenants can each get a manual_ id.
    // `privateId` (asked by Lybi's own doors): a random part instead of the
    // phone — the id sits in browser storage and in request addresses.
    const externalIdParts = userData.privateId
      ? ['manual', tenantValue || 'no-tenant', require('crypto').randomBytes(12).toString('hex')]
      : ['manual', tenantValue || 'no-tenant', phone, Date.now()];
    const externalId = externalIdParts.join('_');

    const now = new Date();
    const metadata = { createdManually: true, createdAt: now.toISOString() };
    if (hours !== null) metadata.autoSuspendAt = new Date(now.getTime() + hours * 3600 * 1000).toISOString();

    const [newUser] = await this.drizzle
      .insert(users)
      .values({
        externalId,
        phone,
        name: name || null,
        email: email || null,
        role: role || 'user',
        source: 'web', // Manual creation is considered web source
        subscription: subscription || 'demo',
        tenant: tenant || null,
        metadata,
      })
      .returning();

    console.log(`✅ Created manual user: ${newUser.id} (phone: ${phone})${hours ? ` — auto-suspends in ${hours} h` : ''}`);
    return withSuspension(newUser);
  }

  /**
   * Link a WhatsApp number to a web user
   * If a WhatsApp user already exists for that number, merge into single profile
   * @param {number} userId - Web user ID to link
   * @param {string} phone - WhatsApp phone number
   * @returns {Promise<Object>} - Updated user with WhatsApp linked
   */
  async linkWhatsApp(userId, phone) {
    if (!this.drizzle) this.initialize();

    // Get the user to link
    const user = await this.drizzle
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (user.length === 0) {
      throw new Error(`User not found: ${userId}`);
    }

    const targetUser = user[0];

    // Check if user already has WhatsApp linked
    if (targetUser.whatsappConversationId) {
      throw new Error('User already has WhatsApp linked');
    }

    // Check if a WhatsApp user with this phone exists
    const waExternalId = `wa_${phone}`;
    const existingWaUser = await this.drizzle
      .select()
      .from(users)
      .where(eq(users.externalId, waExternalId))
      .limit(1);

    let whatsappConversationId = null;

    if (existingWaUser.length > 0) {
      // Merge: Transfer WhatsApp user's conversations to target user
      const waUser = existingWaUser[0];

      // Get WhatsApp user's conversations
      const waConversations = await this.drizzle
        .select()
        .from(conversations)
        .where(eq(conversations.userId, waUser.id));

      if (waConversations.length > 0) {
        // Transfer conversations to target user
        await this.drizzle
          .update(conversations)
          .set({ userId: targetUser.id, updatedAt: new Date() })
          .where(eq(conversations.userId, waUser.id));

        // Set the first WhatsApp conversation as the linked one
        const waConv = waConversations.find(c => c.channel === 'whatsapp') || waConversations[0];
        whatsappConversationId = waConv.id;
      }

      // Delete the old WhatsApp user (it's now merged)
      await this.drizzle
        .delete(users)
        .where(eq(users.id, waUser.id));

      console.log(`🔗 Merged WhatsApp user ${waUser.id} into user ${targetUser.id}`);
    }

    // Update target user with phone and WhatsApp conversation reference
    const [updated] = await this.drizzle
      .update(users)
      .set({
        phone,
        whatsappConversationId,
        updatedAt: new Date(),
      })
      .where(eq(users.id, targetUser.id))
      .returning();

    console.log(`📱 Linked WhatsApp ${phone} to user ${targetUser.id}`);
    return updated;
  }

  /**
   * Unlink WhatsApp from a user
   * @param {number} userId - User ID
   * @returns {Promise<Object>} - Updated user
   */
  async unlinkWhatsApp(userId) {
    if (!this.drizzle) this.initialize();

    const [updated] = await this.drizzle
      .update(users)
      .set({
        phone: null,
        whatsappConversationId: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning();

    if (!updated) {
      throw new Error(`User not found: ${userId}`);
    }

    console.log(`📱 Unlinked WhatsApp from user ${userId}`);
    return updated;
  }

  /**
   * Delete a user and all their conversations and messages
   * @param {number} userId - User ID
   * @returns {Promise<Object>} - Deletion summary
   */
  async deleteUser(userId) {
    if (!this.drizzle) this.initialize();

    // Get the user first
    const user = await this.drizzle
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (user.length === 0) {
      throw new Error(`User not found: ${userId}`);
    }

    // Get all conversations for this user
    const userConversations = await this.drizzle
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.userId, userId));

    const conversationIds = userConversations.map(c => c.id);
    let deletedMessagesCount = 0;
    let deletedThinkingStepsCount = 0;

    // Delete all thinking_steps and messages from user's conversations
    if (conversationIds.length > 0) {
      // First delete thinking_steps (they reference messages)
      const deleteThinkingResult = await this.drizzle
        .delete(thinkingSteps)
        .where(inArray(thinkingSteps.conversationId, conversationIds));

      deletedThinkingStepsCount = deleteThinkingResult.rowCount || 0;

      // Then delete messages
      const deleteMessagesResult = await this.drizzle
        .delete(messages)
        .where(inArray(messages.conversationId, conversationIds));

      deletedMessagesCount = deleteMessagesResult.rowCount || 0;
    }

    // Delete all conversations
    const deleteConversationsResult = await this.drizzle
      .delete(conversations)
      .where(eq(conversations.userId, userId));

    const deletedConversationsCount = deleteConversationsResult.rowCount || conversationIds.length;

    // Delete the user
    await this.drizzle
      .delete(users)
      .where(eq(users.id, userId));

    console.log(`🗑️ Deleted user ${userId}: ${deletedConversationsCount} conversations, ${deletedMessagesCount} messages`);

    return {
      userId,
      deletedConversations: deletedConversationsCount,
      deletedMessages: deletedMessagesCount,
    };
  }

  /**
   * Get unique tenants for filter dropdown
   * @returns {Promise<string[]>} - List of unique tenants
   */
  async getTenants() {
    if (!this.drizzle) this.initialize();

    const result = await this.drizzle
      .selectDistinct({ tenant: users.tenant })
      .from(users)
      .where(sql`${users.tenant} IS NOT NULL AND ${users.tenant} != ''`)
      .orderBy(asc(users.tenant));

    return result.map(r => r.tenant);
  }

  /**
   * Find a user by exact name + phone match within a tenant (used for login).
   * The (name, phone, tenant) tuple is the uniqueness key, so all three are
   * required — the same phone may repeat across tenants.
   * @param {string} name - Exact name match
   * @param {string} phone - Exact phone match
   * @param {string} tenant - Exact tenant match (required)
   * @returns {Promise<Object|null>} - User or null if not found
   */
  async findUserByNameAndPhone(name, phone, tenant) {
    if (!this.drizzle) this.initialize();

    if (!tenant) return null;

    const result = await this.drizzle
      .select()
      .from(users)
      .where(and(
        eq(users.name, name),
        eq(users.phone, phone),
        eq(users.tenant, tenant),
      ))
      .limit(1);

    return result.length > 0 ? result[0] : null;
  }

  /**
   * Update user's last active timestamp
   * @param {number} userId - User ID
   * @returns {Promise<void>}
   */
  async updateLastActive(userId) {
    if (!this.drizzle) this.initialize();

    await this.drizzle
      .update(users)
      .set({ lastActiveAt: new Date() })
      .where(eq(users.id, userId));
  }

  /**
   * Get admin dashboard stats
   * @param {string|null} agentName - Optional agent slug/name filter
   * @param {string|null} tenant - Optional tenant filter (matches the list view)
   * @returns {Promise<Object>} - Stats object
   */
  async getStats(agentName = null, tenant = null, options = {}) {
    if (!this.drizzle) this.initialize();

    const { includeAllTenants = false } = options;

    // Match the user-list scoping: usually exclude null-tenant users so stats
    // line up with the table; super admin sees everything. When scoped by
    // `agentName` (V2 builder admin), the agent join is the scope and the
    // tenant gate is skipped — otherwise tenant-less V2 users count as zero.
    const baseUserFilter = (includeAllTenants || agentName)
      ? null
      : sql`${users.tenant} IS NOT NULL AND ${users.tenant} != ''`;

    const agentUserFilter = agentName
      ? sql`id IN (
          SELECT DISTINCT c.user_id FROM conversations c
          JOIN agents a ON a.id = c.agent_id
          WHERE (LOWER(a.url_slug) = ${agentName.toLowerCase()} OR LOWER(a.name) = ${agentName.toLowerCase()})
            AND c.metadata->>'kind' IN ('builder-preview', 'live')
        )`
      : null;

    const tenantFilter = tenant ? eq(users.tenant, tenant) : null;

    const userWhere = (...extra) => and(
      ...(baseUserFilter ? [baseUserFilter] : []),
      ...(agentUserFilter ? [agentUserFilter] : []),
      ...(tenantFilter ? [tenantFilter] : []),
      ...extra,
    );

    const [totalUsers] = await this.drizzle
      .select({ count: count() })
      .from(users)
      .where(userWhere());

    const [webUsers] = await this.drizzle
      .select({ count: count() })
      .from(users)
      .where(userWhere(eq(users.source, 'web')));

    const [whatsappUsers] = await this.drizzle
      .select({ count: count() })
      .from(users)
      .where(userWhere(eq(users.source, 'whatsapp')));

    const [proUsers] = await this.drizzle
      .select({ count: count() })
      .from(users)
      .where(userWhere(eq(users.subscription, 'pro')));

    // Conversations: scope to active + same agent/tenant context (via user join when tenant set).
    const agentConvFilter = agentName
      ? sql`(agent_id IN (SELECT id FROM agents WHERE LOWER(url_slug) = ${agentName.toLowerCase()} OR LOWER(name) = ${agentName.toLowerCase()})
          AND metadata->>'kind' IN ('builder-preview', 'live'))`
      : null;

    const tenantConvFilter = tenant
      ? sql`user_id IN (SELECT id FROM users WHERE tenant = ${tenant})`
      : null;

    const convWhere = and(
      eq(conversations.status, 'active'),
      ...(agentConvFilter ? [agentConvFilter] : []),
      ...(tenantConvFilter ? [tenantConvFilter] : []),
    );

    const [totalConversations] = await this.drizzle
      .select({ count: count() })
      .from(conversations)
      .where(convWhere);

    return {
      totalUsers: totalUsers?.count || 0,
      webUsers: webUsers?.count || 0,
      whatsappUsers: whatsappUsers?.count || 0,
      proUsers: proUsers?.count || 0,
      totalConversations: totalConversations?.count || 0,
    };
  }
}

// Export singleton instance
module.exports = new AdminService();
