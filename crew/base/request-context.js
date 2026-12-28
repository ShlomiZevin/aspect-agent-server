/**
 * Per-turn identity for crew members.
 *
 * A crew member is ONE instance shared by every conversation of its agent
 * (crewService caches it), so the user / conversation the dispatcher sets on it
 * belongs to whichever turn set it last. Two people asking the same agent at
 * once used to get each other's thinking steps (2026-12-28: one chat showed the
 * other's "Fetching data: ..." question), and the data-query long run was
 * guarded per the wrong conversation.
 *
 * The dispatcher runs the turn's buildContext and tool handlers inside
 * run(turn, fn); CrewMember's identity getters read the turn from here and
 * fall back to the instance fields outside a turn (scripts, the playground).
 */
const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

module.exports = {
  /**
   * @param {{userId: number|null, conversationId: number|null, externalConversationId: string|null, agentName: string|null}} turn
   * @param {Function} fn
   */
  run(turn, fn) {
    return storage.run(turn, fn);
  },

  /** @returns {Object|null} the current turn, or null outside one */
  get() {
    return storage.getStore() || null;
  },
};
