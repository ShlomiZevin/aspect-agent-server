/**
 * Chat welcome screen with your own AI — Aspect Module, kind 'app' (task #127).
 *
 * Lets a named person (Itzik, for Bigud) edit the Data Chat welcome screen —
 * its tabs and the quick-question tiles in them — by talking to their OWN AI
 * chat (Claude, ChatGPT, Cursor...) through an MCP connector, instead of asking
 * for a code change. The connector is one personal link:
 *
 *   https://aspect-agents.web.app/intelligence/<slug>/chat-mcp/<token>
 *
 * served by insights/routes/chat-editor-mcp.routes.js. The edits themselves
 * are insights/services/chat-welcome.service.js — the same rules the admin page
 * and the client's Settings page save through.
 *
 * Independent of Otto on purpose: it edits configuration, not the client's
 * data, so it needs no data description and works for any Intelligence client.
 *
 * APP module: enabling it IS the installation. The signing secret for the
 * links is created the first time a link is issued and kept as this module's
 * binding; switching the module off closes every link at once.
 */
module.exports = {
  id: 'chat-editor',
  kind: 'app',
  scope: 'dataset',
  name: { en: 'Chat questions with your own AI', he: 'שאלות הצ׳אט עם ה-AI שלך' },
  version: 1,

  settingsSchema: [],

  notificationEvents: [],
};
