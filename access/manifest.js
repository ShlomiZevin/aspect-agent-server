/**
 * Which door every address has while the lock is on. Default-deny: an
 * address that is not here needs a Builder session, so a new route is closed
 * until someone opens it here on purpose.
 *
 * Doors:
 *   public    anyone
 *   own       the route checks by itself (management center, Gate)
 *   open      open FOR NOW by decision — listed, not forgotten
 *   customer  anyone, through access/runtimeGuard.js: outsiders reach only
 *             live conversations, the published version, no overrides
 *   v1        anyone, through access/v1Guard.js: the V1 chats, never a
 *             Builder agent's conversation
 *   staff     a Builder session, or a service key with scope 'full'
 *   builder   a Builder session only
 *   service   a service key with scope 'full' only
 *   mcp       a personal MCP link (the key is in the address)
 *   mcp-door  the MCP's address without a key
 *   hidden    does not exist here (Aspect's own products): 404 for everyone
 *
 * On a staff / customer rule: `internal` = our own server may call it,
 * `read` = a service key with scope 'read' may GET it, `ticket` = a GET may
 * carry a file ticket.
 *
 * First match wins. `:x` is one path segment; a trailing `/**` is the path
 * itself and everything under it. Matching follows Express: the raw path,
 * case-insensitive, one optional trailing slash.
 */

const policy = require('./policy');

const panel = which => (policy.OUTSIDER_PANELS[which] === 'read' ? 'customer' : 'staff');
const v1 = policy.V1_CHATS === 'open' ? 'v1' : 'staff';

const RULES = [
  // ── The lock itself, and what any client may know ─────────────────
  ['GET', '/health', 'public'],
  ['GET', '/api/access/config', 'public'],
  ['POST', '/api/access/sign-in', 'public'],
  ['*', '/api/access/**', 'builder'],
  ['GET', '/api/models', 'public'],

  // ── The Builder MCP ───────────────────────────────────────────────
  ['*', '/builder/mcp/k/**', 'mcp'],
  ['*', '/builder/mcp/**', 'mcp-door'],

  // ── Their own sign-in ─────────────────────────────────────────────
  ['*', '/api/manage/**', 'own'],
  ['*', '/api/gate/**', 'own'],

  // ── Lybi's website forms ──────────────────────────────────────────
  ['POST', '/api/lybi/contact', 'public'],

  // ── The customer chat: /go, /live, the embed, partners' own chats ─
  ['POST', '/api/auth/login', 'public'],
  ['GET', '/api/agents/:slug/chat', 'public'],
  ['POST', '/api/agents/:slug/conversations', 'customer', { internal: true }],
  ['GET', '/api/agents/:slug/conversations', 'customer'],
  ['PATCH', '/api/agents/:slug/conversations/:id', 'customer'],
  ['DELETE', '/api/agents/:slug/conversations/:id', 'customer'],
  ['POST', '/api/agents/:slug/conversations/:id/messages', 'customer', { internal: true }],
  ['GET', '/api/agents/:slug/conversations/:id/messages', 'customer'],
  ['DELETE', '/api/agents/:slug/conversations/:id/messages/:messageId', 'customer'],
  ['POST', '/api/agents/:slug/conversations/:id/stop', 'customer'],
  // Voice in the chat (#1072): "Listen" reads a saved answer of the asker's own
  // conversation; the microphone checks the agent's published voice by itself.
  ['POST', '/api/agents/:slug/conversations/:id/messages/:messageId/speech', 'customer'],
  ['POST', '/api/agents/:slug/voice/transcribe', 'customer'],
  ['GET', '/api/agents/:slug/conversations/:id/live', 'customer'],
  ['GET', '/api/agents/:slug/conversations/:id/live-brain', panel('brain')],
  ['GET', '/api/agents/:slug/conversations/:id/profiler', panel('profiler')],
  // A block before the conversation exists has no owner: detector ids only.
  ['POST', '/api/agents/:slug/protection-events', 'public'],
  ['POST', '/api/agents/:slug/protection-events/:id/mistake', 'public'],
  ['POST', '/api/errors/client-drop', 'public'],

  // ── Open for now, by decision ─────────────────────────────────────
  // The LYBI board and the control center: AI sessions read and write them.
  ['*', '/api/tasks/**', 'open'],
  ['*', '/api/assignees', 'open'],
  ['POST', '/api/comments/:id/like', 'open'],
  ['*', '/api/notifications/**', 'open'],
  ['GET', '/api/board/stream', 'open'],
  ['*', '/api/agenda-comments/**', 'open'],
  // Review notes on pages shared by link.
  ['*', '/api/page-comments/**', 'open'],
  ['*', '/api/doc-comments/**', 'open'],

  // ── Aspect's own products: not on a Lybi server ───────────────────
  ['*', '/api/bi/**', 'hidden'],
  ['*', '/api/insights/**', 'hidden'],
  ['*', '/api/admin/intelligence/**', 'hidden'],
  ['*', '/api/modules/**', 'hidden'],
  ['*', '/api/otto/**', 'hidden'],
  ['*', '/api/aspect-finance/**', 'hidden'],
  ['*', '/intelligence/**', 'hidden'],
  ['*', '/:client/intelligence/data/:name', 'hidden'],
  ['*', '/zolstock/**', 'hidden'],
  ['*', '/api/taskboard/**', 'hidden'],
  ['*', '/api/release-notes/**', 'hidden'],
  ['*', '/api/management/**', 'hidden'],
  // The V1 pages ask it on every load (the answer: no sign-in there).
  ['GET', '/api/auth/signin/config', policy.V1_CHATS === 'open' ? 'open' : 'hidden'],
  ['*', '/api/auth/signin/**', 'hidden'],
  ['POST', '/api/aspect/contact', 'hidden'],
  ['*', '/webhook/**', 'hidden'],
  // WhatsApp Cloud API (#1037): Meta calls it. Its lock is in the route itself —
  // the verify token (GET) and Meta's X-Hub-Signature-256 (POST).
  ['GET', '/api/whatsapp/webhook', 'public'],
  ['POST', '/api/whatsapp/webhook', 'public'],
  ['GET', '/api/whatsapp/events', 'staff'],
  // Live voice (voiceChannel/): ElevenLabs' Custom LLM calls /llm (locked in the
  // route by VOICE_LLM_SECRET); the page asks for its session (per-page config,
  // a signed voice session binds the conversation).
  ['POST', '/api/voice/llm/**', 'public'],
  ['GET', '/api/voice/pages/:x', 'public'],
  ['POST', '/api/voice/chat', 'public'],
  ['POST', '/api/voice/note', 'public'],
  ['GET', '/api/voice/chat/history', 'public'],
  ['POST', '/api/voice/speak', 'public'],
  ['POST', '/api/voice/opening', 'public'],
  ['POST', '/api/voice/face/start', 'public'],
  ['POST', '/api/voice/face/interrupt', 'public'],
  ['POST', '/api/voice/face/stop', 'public'],
  ['POST', '/api/voice/session', 'public'],
  ['POST', '/api/voice/session/stop', 'public'],

  // ── The clock and the scheduler (Cloud Scheduler) ─────────────────
  ['POST', '/api/admin/triggers/tick', 'service'],
  ['POST', '/api/admin/scheduler/tick', 'service'],
  // Live data (#1058): its own Cloud Scheduler job, every 5 minutes.
  ['POST', '/api/live-data/tick', 'service'],

  // ── Lybi HQ ───────────────────────────────────────────────────────
  ['GET', '/api/hq/media/:id/file', 'builder', { ticket: true }],
  ['GET', '/api/hq/workers/files/:id/open', 'builder', { ticket: true }],
  ['GET', '/api/hq/reports/:id/view', 'builder', { ticket: true }],
  ['*', '/api/hq/**', 'builder'],

  // ── The Builder: files a browser opens by itself ──────────────────
  ['GET', '/api/builder/spec-files/:id/download', 'staff', { ticket: true }],
  ['GET', '/api/builder/alfred/chats/:chatId/files/:fileId/content', 'staff', { ticket: true }],
  ['GET', '/api/kb/:kbId/files/:fileId/download', 'staff', { ticket: true }],

  // ── What copying an agent reads (a 'read' service key) ────────────
  ['GET', '/api/builder/projects/**', 'staff', { read: true }],
  ['GET', '/api/builder/workspaces', 'staff', { read: true }],
  ['GET', '/api/builder/alfred/agents/:id/log', 'staff', { read: true }],
  ['GET', '/api/library/**', 'staff', { read: true }],
  ['GET', '/api/live-data/agents/:slug/sources', 'staff', { read: true }],
  ['GET', '/api/agents/:slug/conversations/:id/memory', 'staff', { internal: true }],

  ['*', '/api/simulations/**', 'staff', { internal: true }],
  ['*', '/api/load-tests/**', 'staff', { internal: true }],
  // Live data (#1058): the Builder's and Admin's screens (the tick and the copy read are above).
  ['*', '/api/live-data/**', 'staff'],

  // ── The V1 chats — one switch (access/policy.js) ──────────────────
  // What a visitor's page calls, address by address.
  ['POST', '/api/user/create', v1],
  ['POST', '/api/user/link-phone', v1],
  ['GET', '/api/user/:userId/conversations', v1],
  ['DELETE', '/api/user/:userId/conversations', v1],
  ['POST', '/api/finance-assistant/stream', v1],
  ['GET', '/api/conversation/:id/history', v1],
  ['PATCH', '/api/conversation/:id', v1],
  ['DELETE', '/api/conversation/:id', v1],
  ['POST', '/api/conversation/:id/duplicate', v1],
  ['POST', '/api/conversation/:id/link-phone', v1],
  ['DELETE', '/api/conversation/:id/message/:messageId', v1],
  ['DELETE', '/api/conversation/:id/messages-from/:messageId', v1],
  ['GET', '/api/conversation/:id/fields', v1],
  ['PATCH', '/api/conversation/:id/fields', v1],
  ['DELETE', '/api/conversation/:id/fields', v1],
  ['GET', '/api/agents/:slug/crew', v1],
  ['POST', '/api/agents/:slug/profiler/ask', v1],
  ['GET', '/api/agents/:slug/feedback/tags/search', v1],
  ['POST', '/api/agents/:slug/feedback/general', v1],
  ['GET', '/api/messages/:id/feedback', v1],
  ['POST', '/api/messages/:id/feedback', v1],
  ['PATCH', '/api/feedback/:id', v1],
  ['DELETE', '/api/feedback/:id', v1],
  ['POST', '/api/chat-attachments', v1],
  ['POST', '/api/chat-attachments/:id/query', v1],
  ['POST', '/api/chat-attachments/:id/fill', v1],
  ['POST', '/api/voice/transcribe', v1],
  // The rest of them are tools of ours.
  ['*', '/api/user/**', 'staff'],
  ['*', '/api/conversation/**', 'staff'],
  ['*', '/api/finance-assistant/**', 'staff'],
  ['*', '/api/messages/**', 'staff'],
  ['*', '/api/feedback/**', 'staff'],
  ['*', '/api/chat-attachments/**', 'staff'],
  // Runs the SQL it is sent, on this server's own database.
  ['*', '/api/data-query/**', 'staff'],

  // ── The rest of the Builder and Admin, named so the battery can tell
  //    "closed on purpose" from "nobody thought about it" ─────────────
  ['*', '/api/builder/**', 'staff'],
  ['*', '/api/agents/**', 'staff'],
  ['*', '/api/errors/**', 'staff'],
  ['*', '/api/llm-usage/**', 'staff'],
  ['*', '/api/pinecone/**', 'staff'],
  ['*', '/api/library/**', 'staff'],
  ['*', '/api/kb/**', 'staff'],
  ['*', '/api/dynamic-kb/**', 'staff'],
  ['*', '/api/admin/**', 'staff'],
  ['*', '/api/playground/**', 'staff'],
  ['*', '/api/podcast/**', 'staff'],
  ['*', '/api/demo-mockups/**', 'staff'],
];

/** The rule of an address that is not listed. */
const DEFAULT = { id: '(unlisted)', access: 'staff', internal: false, read: false, ticket: false };

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function compile([method, pattern, access, opts = {}]) {
  const deep = pattern.endsWith('/**');
  const base = deep ? pattern.slice(0, -3) : pattern;
  const body = base.split('/').map(s => (s.startsWith(':') ? '[^/]+' : escape(s))).join('/');
  return {
    id: `${method} ${pattern}`,
    method,
    re: new RegExp(`^${body}${deep ? '(?:/.*)?' : '/?'}$`, 'i'),
    access,
    internal: !!opts.internal,
    read: !!opts.read,
    ticket: !!opts.ticket,
  };
}

const COMPILED = RULES.map(compile);

/** The rule for one request. HEAD is GET. */
function ruleFor(method, path) {
  const m = method === 'HEAD' ? 'GET' : method;
  return COMPILED.find(r => (r.method === '*' || r.method === m) && r.re.test(path)) || DEFAULT;
}

module.exports = { ruleFor, RULES, COMPILED, DEFAULT };
