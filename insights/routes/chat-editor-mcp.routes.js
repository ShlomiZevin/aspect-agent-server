/**
 * The chat welcome screen editor as an MCP server — task #127.
 *
 * A named person adds ONE personal link as a connector in their own AI chat
 * (Claude.ai, ChatGPT, Claude Desktop, Cursor, Claude Code) and edits the Data
 * Chat welcome screen by talking: the tabs ("categories") and the
 * quick-question tiles in them. Two kinds of link, same tools:
 *
 *   /chat-mcp/:token                    every client — Aspect's own people (Itzik);
 *                                       each tool takes `client`, named in the conversation
 *   /intelligence/:slug/chat-mcp/:token one client — the client's own people, later
 *
 *   GET   the guide, as text (tools that fetch a URL)
 *   POST  MCP Streamable HTTP, stateless
 *
 * Plumbing follows the #96 door (otto/routes/mcp.routes.js): a fresh server per
 * request, tool errors returned as sentences the model acts on, and every URL
 * on the public site — Firebase Hosting proxies these paths to the service
 * (client scripts/firebase-aspect-config.cjs), so the backend's address is
 * never handed out.
 *
 * What it can and cannot do, deliberately:
 * - it never runs a model and never touches the client's data — it edits
 *   configuration only, through chat-welcome.service (the same rules the
 *   admin page and the Settings page save through);
 * - every change is a version (who, when, what) and can be undone;
 * - the gate is checked on every request: an unknown client, the module
 *   switched off (one-client links), or a forged/foreign link all stop here.
 */

const express = require('express');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const datasetRegistry = require('../datasets/registry');
const tokens = require('../services/chat-editor-token.service');
const { ops, LIMITS } = require('../services/chat-welcome.service');

const router = express.Router();
const allClientsRouter = express.Router();

const APP_ORIGIN = process.env.CLIENT_APP_ORIGIN || 'https://aspect-agents.web.app';

/** The editor's public address — never the backend's (same rule as the #96 door). */
function publicOrigin(req) {
  const host = String(req.get('host') || '');
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? `${req.protocol}://${host}` : APP_ORIGIN;
}

const linkFor = (req, slug, token) => `${publicOrigin(req)}/intelligence/${encodeURIComponent(slug)}/chat-mcp/${token}`;
const allClientsLinkFor = (req, token) => `${publicOrigin(req)}/chat-mcp/${token}`;

/** text/plain on purpose: chat reader tools refuse text/markdown outright. */
function sendText(res, body, status = 200) {
  res.status(status).type('text/plain; charset=utf-8').send(body);
}

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

const clientName = d => d.defaultMeta?.name || d.id;

/** "bigud", "Bigud", "Zol Stock", "הסטוק" → the client's id, so the AI can pass what the person said. */
function resolveClient(input) {
  const squash = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const want = squash(input);
  const all = datasetRegistry.all();
  const d = want && all.find(x => [x.id, clientName(x), datasetRegistry.localeName(x, 'he')].some(n => squash(n) === want));
  if (!d) {
    throw fail(404, `There is no client '${input}'. Clients: ${all.map(x => `${x.id} (${clientName(x)})`).join(', ')}. If it is not clear which one is meant, ask.`);
  }
  return d.id;
}

// ── the gates ───────────────────────────────────────────────────────────────

router.all('/:slug/chat-mcp', (req, res) => sendText(res,
  'This link is missing its personal key. Use the full link you were given.', 401));

router.use('/:slug/chat-mcp/:token', async (req, res, next) => {
  try {
    const { slug, token } = req.params;
    if (!datasetRegistry.get(slug)) return sendText(res, `There is no Intelligence Center client called '${slug}'. Check the link you were given.`, 404);
    if (!await tokens.isOpen(slug)) {
      return sendText(res, 'Editing the chat questions with your own AI is not switched on for this account. Ask your Aspect contact.', 403);
    }
    const person = await tokens.verify(slug, token);
    if (!person) return sendText(res, 'This link is not valid for this account. Ask your Aspect contact for a new one.', 401);
    req.editor = { slug, person, link: linkFor(req, slug, token) };
    next();
  } catch (err) {
    console.error('[chat-editor] gate:', err);
    sendText(res, 'Something broke on our side while opening the editor. Try again in a minute.', 500);
  }
});

allClientsRouter.all('/', (req, res) => sendText(res,
  'This link is missing its personal key. Use the full link you were given.', 401));

// Aspect's own people: no per-client module switch — the signed link is the permission.
allClientsRouter.use('/:token', async (req, res, next) => {
  try {
    const person = await tokens.verifyForAll(req.params.token);
    if (!person) return sendText(res, 'This link is not valid. Ask Aspect for a new one.', 401);
    req.editor = { all: true, person, link: allClientsLinkFor(req, req.params.token) };
    next();
  } catch (err) {
    console.error('[chat-editor] gate (all clients):', err);
    sendText(res, 'Something broke on our side while opening the editor. Try again in a minute.', 500);
  }
});

// ── the guide ───────────────────────────────────────────────────────────────

function guide(req, { mcp = false } = {}) {
  const { slug, person, all, link } = req.editor;
  const name = all ? null : datasetRegistry.get(slug)?.defaultMeta?.name || slug;
  const whose = all ? 'a client\'s' : `${name}'s`;
  return `# ${all ? 'Aspect clients' : name} — chat welcome screen editor

You are an AI assistant helping ${person} edit the welcome screen of ${whose}
Data Chat (Aspect Intelligence Center). Talk to ${person} in their language.
${mcp ? '' : `
## Connect first

This link is an MCP server. Add it as a custom connector (no authentication):
- Claude.ai / Claude Desktop: Settings > Connectors > Add custom connector, paste the link.
- ChatGPT: Settings > Connectors (developer mode) > Create, paste the link.
- Claude Code: claude mcp add --transport http --scope user ${all ? 'aspect' : slug}-chat-questions ${link}
- Cursor: add it to mcp.json as a streamable HTTP server with this url.
Then use the tools below. A plain web chat cannot make changes through this page.
`}
${all ? `This link is personal: it works for every Aspect client, and every change made
through it is recorded under the name "${person}". Do not paste it anywhere public.

## Which client

Every tool except list_clients and get_guide takes \`client\`. Call list_clients
to see them. If ${person} has not said which client, ask — never guess. Name the
client in every reply about a change. A screen nobody has edited yet is shown
as it is today; the first change saves it, and nothing else on it moves.` : `This link is personal: it works only for "${slug}", and every change made
through it is recorded under the name "${person}". Do not paste it anywhere public.`}

## What the screen is

Before a conversation starts, the chat shows a row of tabs ("categories") and,
under the selected tab, quick-question tiles. Clicking a tile sends its
question to the chat. Changes appear for everyone using ${whose} chat on their
next page load.

- A category has a title in English and Hebrew. Order = the order of the tabs.
- A question has an icon (one emoji), a label (the short text on the tile) and
  the question text the chat receives — each in English and Hebrew.
- A category with no questions is not shown in the chat.
- Two tiles in one category cannot share a label. The last question on the
  screen cannot be deleted: with none, the chat shows its built-in questions.
- Limits: at most ${LIMITS.categories} categories, ${LIMITS.perCategory} questions per category,
  category title ${LIMITS.title} characters, label ${LIMITS.label}, question ${LIMITS.question}.

## The one rule about questions

The category is only where the tile sits on the screen. The chat never sees it:
it receives the question text alone. So every question must be complete on its
own. Under a tab "Sport", write "What were the sales of sport items last month?",
not "What were the sales last month?" — the second one returns the whole chain.

## How to work

1. Read the screen first with get_welcome_screen. It returns every category and
   question with their ids, and \`version\`.
2. Every change takes that \`version\` and returns the screen as it is after the
   change, with the new \`version\`. Use the newest one for the next change.
   If someone else changed the screen in between, the change is refused: read
   it again and redo the change on what is there now.
3. Always give both languages. If ${person} gives only one, translate it
   yourself — natural Hebrew, as a store manager would say it — and show the
   result in your reply.
4. Before deleting a category or a question, say exactly what will go and get
   ${person}'s clear yes. A category that still has questions cannot be
   deleted: move or delete its questions first.
5. After a change, tell ${person} in one or two sentences what the screen shows
   now. Do not paste ids or JSON unless asked.
6. Every change can be undone: list_versions shows the history (who, when,
   what) and restore_version brings back an earlier version as the newest one.

You cannot read or change the client's data, answer business questions or
change anything else in the product. If asked, say this editor only edits the
chat's welcome screen.
`;
}

function serveGuide(req, res) {
  // An MCP client may GET asking for a server-sent event stream. This server
  // is stateless and never pushes, so 405 — while a fetch still gets the guide.
  const accept = String(req.headers.accept || '');
  if (accept.includes('text/event-stream') && !/text\/(plain|html)|\*\/\*/.test(accept)) {
    return res.status(405).set('Allow', 'GET, POST').end();
  }
  sendText(res, guide(req));
}

// ── the MCP server ──────────────────────────────────────────────────────────

const BILINGUAL = (what, max) => z.object({
  en: z.string().describe(`English, at most ${max} characters.`),
  he: z.string().describe(`Hebrew, at most ${max} characters.`),
}).describe(what);
const VERSION = z.number().int().nonnegative()
  .describe('The `version` from get_welcome_screen or from your last change.');
const POSITION = z.number().int().positive().optional()
  .describe('1 = first place. Leave out to put it last.');
const CATEGORY_ID = z.string().describe('A category id from get_welcome_screen, e.g. c-1a2b3c4d.');
const QUESTION_ID = z.string().describe('A question id from get_welcome_screen, e.g. q-1a2b3c4d.');
const ICON = z.string().optional().describe('One emoji shown on the tile.');
const CLIENT = z.string().describe('Which client: its id from list_clients (e.g. bigud), or its name.');

function buildMcpServer(req) {
  const { slug, person, all } = req.editor;
  const name = all ? 'Aspect clients' : datasetRegistry.get(slug)?.defaultMeta?.name || slug;
  const server = new McpServer(
    { name: `aspect-chat-questions-${all ? 'all' : slug}`, title: `${name} — chat welcome screen`, version: '1.0.0' },
    { instructions: guide(req, { mcp: true }) },
  );

  const asResult = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
  // Errors go back as results: the model must read the sentence and act on it.
  const run = fn => async (args) => {
    try {
      return asResult(await fn(args || {}));
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(`[chat-editor] mcp ${all ? 'all' : slug}:`, err);
      return { isError: true, ...asResult({ error: status >= 500 ? 'Something broke on our side. Try again; if it repeats, tell the person.' : err.message }) };
    }
  };
  const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const DESTROY = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

  // One client's tool: on an all-clients link it takes `client`, and the answer says whose screen it is.
  const clientTool = (toolName, spec, op) => {
    if (!all) {
      server.registerTool(toolName, spec, run(args => op(slug, args)));
      return;
    }
    server.registerTool(toolName, { ...spec, inputSchema: { client: CLIENT, ...(spec.inputSchema || {}) } }, run(async ({ client, ...args }) => {
      const id = resolveClient(client);
      const result = await op(id, args);
      return { client: id, clientName: clientName(datasetRegistry.get(id)), ...result };
    }));
  };

  server.registerTool('get_guide', {
    title: 'How this editor works',
    description: 'The full instructions: what the welcome screen is, the rules, and how to make changes safely.',
    annotations: RO,
  }, run(() => guide(req, { mcp: true })));

  if (all) {
    server.registerTool('list_clients', {
      title: 'The clients',
      description: 'Every client whose chat welcome screen can be edited here: the id every other tool takes as `client`, and the name in English and Hebrew.',
      annotations: RO,
    }, run(() => ({
      clients: datasetRegistry.all().map(d => ({ client: d.id, name: clientName(d), nameHe: datasetRegistry.localeName(d, 'he') })),
    })));
  }

  clientTool('get_welcome_screen', {
    title: 'Read the welcome screen',
    description: 'Every category (tab) in order with its questions in order, their ids, titles in English and Hebrew, and the current `version` that every change needs. Call this first.',
    annotations: RO,
  }, id => ops.getScreen(id));

  clientTool('create_category', {
    title: 'Add a category (tab)',
    description: 'Add a new tab. It stays hidden in the chat until it has at least one question.',
    inputSchema: { title: BILINGUAL('The tab title.', LIMITS.title), position: POSITION, version: VERSION },
    annotations: WRITE,
  }, (id, args) => ops.createCategory(id, person, args));

  clientTool('rename_category', {
    title: 'Rename a category',
    description: 'Change a tab\'s title, in English and Hebrew.',
    inputSchema: { id: CATEGORY_ID, title: BILINGUAL('The new tab title.', LIMITS.title), version: VERSION },
    annotations: { ...WRITE, idempotentHint: true },
  }, (id, args) => ops.renameCategory(id, person, args));

  clientTool('delete_category', {
    title: 'Delete a category',
    description: 'Delete an EMPTY tab. Refused while it still has questions. Only after the person explicitly confirms.',
    inputSchema: { id: CATEGORY_ID, version: VERSION },
    annotations: DESTROY,
  }, (id, args) => ops.deleteCategory(id, person, args));

  clientTool('reorder_categories', {
    title: 'Reorder the categories',
    description: 'Set the order of the tabs. `order` lists every category id exactly once, first tab first.',
    inputSchema: { order: z.array(z.string()).describe('Every category id, in the new order.'), version: VERSION },
    annotations: { ...WRITE, idempotentHint: true },
  }, (id, args) => ops.reorderCategories(id, person, args));

  clientTool('create_question', {
    title: 'Add a question',
    description: 'Add a quick-question tile to a category. The question must make sense on its own: the chat never sees the category.',
    inputSchema: {
      category: CATEGORY_ID,
      label: BILINGUAL('The short text on the tile.', LIMITS.label),
      question: BILINGUAL('The full question the chat receives when the tile is clicked.', LIMITS.question),
      icon: ICON,
      position: POSITION,
      version: VERSION,
    },
    annotations: WRITE,
  }, (id, args) => ops.createQuestion(id, person, args));

  clientTool('update_question', {
    title: 'Edit a question',
    description: 'Change a tile\'s label, question text and/or icon. Pass only what changes; a label or question is always both languages.',
    inputSchema: {
      id: QUESTION_ID,
      label: BILINGUAL('The new short text on the tile.', LIMITS.label).optional(),
      question: BILINGUAL('The new full question.', LIMITS.question).optional(),
      icon: ICON,
      version: VERSION,
    },
    annotations: { ...WRITE, idempotentHint: true },
  }, (id, args) => ops.updateQuestion(id, person, args));

  clientTool('move_question', {
    title: 'Move a question',
    description: 'Move a tile to another category, or to another place in its own category.',
    inputSchema: { id: QUESTION_ID, category: CATEGORY_ID.describe('The category to move it to (its own, to only change its place).'), position: POSITION, version: VERSION },
    annotations: { ...WRITE, idempotentHint: true },
  }, (id, args) => ops.moveQuestion(id, person, args));

  clientTool('reorder_questions', {
    title: 'Reorder the questions of a category',
    description: 'Set the order of the tiles in one category. `order` lists every question id of that category exactly once.',
    inputSchema: { category: CATEGORY_ID, order: z.array(z.string()).describe('Every question id of the category, in the new order.'), version: VERSION },
    annotations: { ...WRITE, idempotentHint: true },
  }, (id, args) => ops.reorderQuestions(id, person, args));

  clientTool('delete_question', {
    title: 'Delete a question',
    description: 'Remove a tile. Only after the person explicitly confirms. Can be undone with restore_version.',
    inputSchema: { id: QUESTION_ID, version: VERSION },
    annotations: DESTROY,
  }, (id, args) => ops.deleteQuestion(id, person, args));

  clientTool('list_versions', {
    title: 'History of the screen',
    description: 'Every saved version: number, when, who and what changed. Use it to answer "what did we change" and to pick a version to restore.',
    annotations: RO,
  }, id => ops.listVersions(id));

  clientTool('restore_version', {
    title: 'Undo — restore a version',
    description: 'Bring back an earlier version of the whole screen (tabs and questions). It is saved as the newest version, so this can be undone too.',
    inputSchema: { restore: z.number().int().nonnegative().describe('The version number to bring back, from list_versions.'), version: VERSION },
    annotations: { ...WRITE, idempotentHint: true },
  }, (id, args) => ops.restoreVersion(id, person, args));

  return server;
}

async function serveMcp(req, res) {
  const server = buildMcpServer(req);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[chat-editor] mcp transport:', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
  }
}

function stateless(req, res) {
  res.status(405).set('Allow', 'GET, POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this MCP server is stateless.' }, id: null });
}

function nothingHere(req, res) {
  res.status(404).json({ error: 'There is nothing at this path. GET the link itself for the guide; POST to it is the MCP server.' });
}

router.get('/:slug/chat-mcp/:token', serveGuide);
router.post('/:slug/chat-mcp/:token', serveMcp);
router.delete('/:slug/chat-mcp/:token', stateless);
router.all('/:slug/chat-mcp/:token/{*rest}', nothingHere);

allClientsRouter.get('/:token', serveGuide);
allClientsRouter.post('/:token', serveMcp);
allClientsRouter.delete('/:token', stateless);
allClientsRouter.all('/:token/{*rest}', nothingHere);

module.exports = router;
module.exports.linkFor = linkFor;
module.exports.allClients = allClientsRouter;
module.exports.allClientsLinkFor = allClientsLinkFor;
