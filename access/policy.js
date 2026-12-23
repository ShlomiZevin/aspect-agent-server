/**
 * The access decisions that are product choices, not engineering — each one
 * is a one-line change here and nowhere else.
 */

module.exports = {
  /**
   * What an outsider (no Builder session) gets of an agent's panels on
   * `/<agent>/live` and the embed:
   *   'read'  the panels show, as before the lock
   *   'none'  no panel event in the stream, no panel read
   * Recomputing the Profiler and asking it questions (both call a model)
   * always need a Builder session.
   */
  OUTSIDER_PANELS: { brain: 'read', profiler: 'read' },

  /**
   * The V1 chats (/freeda, /banking, /:agent/chat, …) and their endpoints:
   *   'staff'  a Builder session only
   *   'open'   public, as before the lock: exactly the addresses a visitor's
   *            page calls (manifest.js), never a Builder conversation
   *            (v1Guard.js). The staff tools on those pages (prompts, KB
   *            list, profiler settings, context) need a Builder session.
   */
  V1_CHATS: 'open',

  /**
   * …and whose chats they are. The data agents (Aspect, Zer4U, …) are not
   * here: they run SQL, on this server's own database (v1Guard.js).
   */
  V1_AGENTS: ['Freeda 2.0', 'Banking Onboarder', 'Banking Onboarder V2', 'Byline', 'Compass', 'Foreman', 'TikTok Comedy', 'OneZero'],

  /** A sign-in opens the Builder for this long; after it, sign in again. */
  BUILDER_SESSION_DAYS: 7,

  /** A personal MCP link stops when its person hasn't signed in for this long. */
  MCP_LINK_IDLE_DAYS: 30,
};
