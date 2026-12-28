// Prefer IPv4 when resolving hostnames. Some googleapis hosts (www.googleapis.com,
// iamcredentials.googleapis.com) became unreachable over IPv6 from Cloud Run
// ("Premature close" on every OAuth/token fetch — breaking Drive sync, DynamicKB,
// billing), while storage.googleapis.com + the metadata server kept working.
// Forcing IPv4 ordering routes these calls over the path that works.
require('dns').setDefaultResultOrder('ipv4first');

// Load environment-specific .env file
const path = require('path');
const envFile = process.env.NODE_ENV === 'production' ? '.env.production' : '.env';
require('dotenv').config({ path: path.join(__dirname, envFile) });
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const multer = require('multer');
const llmService = require('./services/llm');
const db = require('./services/db.pg');
const conversationService = require('./services/conversation.service');
const kbService = require('./services/kb.service');
const storageService = require('./services/storage.service');
const thinkingService = require('./services/thinking.service');
const tableFormatService = require('./services/table-format.service');
const querySignature = require('./services/query-signature.service');
const feedbackService = require('./services/feedback.service');
const crewService = require('./crew/services/crew.service');
const dispatcherService = require('./crew/services/dispatcher.service');
const adminService = require('./services/admin.service');
const promptService = require('./services/prompt.service');
const crewMembersService = require('./services/crewMembers.service');
const kbResolverService = require('./services/kb.resolver');
const taskService = require('./services/task.service');
const commentsService = require('./services/comments.service');
const notificationsService = require('./services/notifications.service');
const boardEventsService = require('./services/boardEvents.service');
const emailScheduler = require('./services/emailScheduler.service');
const demoService = require('./services/demo.service');
const testRunnerService = require('./services/test-runner.service');
const podcastService = require('./services/podcast.service');
const transcriptionService = require('./services/transcription.service');
const billingService = require('./services/billing.service');
const providerConfigService = require('./services/provider-config.service');
const partnerOrigins = require('./services/partner-origins.service');
const profilerAgent = require('./crew/micro-agents/ProfilerAgent');
const contextService = require('./services/context.service');
const DataReloadService = require('./services/data-reload.service');

// WhatsApp bridge
const { handleIncomingMessage } = require('./whatsapp/bridge.service');
const { getProvider: getWhatsappProvider } = require('./whatsapp/provider');
const whatsappService = getWhatsappProvider();
const { setMapping } = require('./whatsapp/user-map.service');

// Register function handlers
const symptomTracker = require('./functions/symptom-tracker');
symptomTracker.register();

// Configure multer for file uploads (memory storage)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024 // 50MB limit
  }
});

// Files on board tasks (task #954) — the service enforces the same cap with a readable message.
const taskAttachments = require('./services/taskAttachments.service');
const uploadTaskFile = multer({ storage: multer.memoryStorage(), limits: { fileSize: taskAttachments.MAX_BYTES } });

// Separate multer instance for large podcast/audio files (up to 500MB)
const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 500 * 1024 * 1024 // 500MB limit
  }
});

const app = express();
// Development CORS (more permissive)
if (process.env.NODE_ENV === 'development') {
  app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // Authorization: the management center's session token (task #985).
    allowedHeaders: ['Content-Type', 'X-Super-Admin-Key', 'Authorization']
  }));
} else {
  // Production CORS (strict)
  app.use(cors({
    origin: function (origin, callback) {
      const ALLOWED_ORIGINS = [
        'https://aspect-agents.firebaseapp.com',
        'https://aspect-agents.web.app',
        'https://primyo.io',
        'https://boostmind-b052c.web.app',
        'https://freeda-2b4af.web.app',
        'https://freeda-2b4af.firebaseapp.com',
        'https://lybi-prod.web.app',
        'https://lybi-prod.firebaseapp.com',
        // Lybi staging (task #913) — project lybi-staging
        'https://lybi-staging.web.app',
        'https://lybi-staging.firebaseapp.com',
        'https://lybi.ai',
        'https://app.freeda.ai'
      ];

      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        callback(null, true);
      } else if (partnerOrigins.has(origin)) {
        // Design partners' own sites, registered through /builder/mcp/domains.
        // Only ever reached for an origin the list above rejects, and only
        // ever adds — see services/partner-origins.service.js.
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // Authorization: the management center's session token (task #985).
    allowedHeaders: ['Content-Type', 'X-Super-Admin-Key', 'Authorization']
  }));
}

// ─── The access lock (Lybi environments only) ──────────────────────
// Off unless the environment sets LYBI_ACCESS — then nothing below exists
// except GET /api/access/config. On, every request passes the gate, before
// its body is read. See access/ and docs/guides/BUILDER_ACCESS.md.
const access = require('./access');
access.settings.check();
if (access.settings.enabled()) app.use(access.gate);
app.use('/api/access', access.router);
// Flood protection for the public customer chat (#1039): per visitor IP,
// how often and how big. Off unless LYBI_PUBLIC_LIMITS=on (and the lock is
// on); before the 50 MB parsers below, so its small body limit holds.
require('./access/publicLimits').mount(app);
// WhatsApp Cloud API webhook (#1037) — before the body parsers: Meta signs the raw bytes.
app.use('/api/whatsapp', require('./whatsappWebhook/route'));

app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));
// Live voice with a Builder agent (ElevenLabs Custom LLM + the page's session) — voiceChannel/README.md.
app.use('/api/voice', require('./voiceChannel/route'));
// With the lock: the V1 chats stay open, and never reach a Builder conversation.
if (access.settings.enabled()) app.use(access.v1Guard);
app.use(express.static('public'));

// Health check endpoint for App Engine Flexible
app.get('/health', async (req, res) => {
  res.status(200).json({});
});

// ─── V2 Builder routes ─────────────────────────────────────────────
// Alfred — in-builder AI helper (Builder Chat tab). Mounted first so
// its more-specific prefix beats /api/builder/* below if the catch-all
// projectsRoute ever grows an /alfred handler.
app.use('/api/builder/alfred', require('./alfred/routes/alfredRoute'));
// Repo — shared library of reusable prompts (kind='prompt') and,
// later, whole addon configs (kind='addon'). Mounted on a specific
// prefix so the catch-all projectsRoute below doesn't shadow it.
app.use('/api/builder/repo', require('./builder/routes/repoRoute'));
// Workspaces — named folders grouping agents on the home page.
// Specific prefix so the catch-all projectsRoute below doesn't shadow it.
app.use('/api/builder/workspaces', require('./builder/routes/workspacesRoute'));
// The Builder V2 source itself, served to an AI assistant running on the
// user's own machine. See builder/routes/aiBundleRoute.js for what is in
// it and what is deliberately left out.
app.use('/api/builder/ai-bundle', require('./builder/routes/aiBundleRoute'));
// The front door for an AI that is not ours. One URL a person pastes into
// any chat: it explains the platform in prose, serves our source by its
// real repo path, and takes a changed agent back as a new version. No
// install, no folder, no connector. Mounted OUTSIDE /api deliberately —
// this URL is typed and pasted by people, so it stays short.
// See builder/routes/mcpRoute.js.
// With the lock: each person's own link is the same door under their key,
// so every address the pages print carries it (access/gate.js checks it).
if (access.settings.enabled()) app.use('/builder/mcp/k/:key', require('./builder/routes/mcpRoute'));
app.use('/builder/mcp', require('./builder/routes/mcpRoute'));
// The Spec — project spec text + files attached to an agent's Spec (#870).
app.use('/api/builder', require('./builder/routes/specRoute'));
// Builder doc CRUD (creating projects/agents/crews, saving versions,
// setting active/viewing pointers). All under /api/builder/*.
app.use('/api/builder', require('./builder/routes/projectsRoute'));
// Runtime + conversations + history. Mounted at /api/agents so a
// future customer-facing v2 chat can call the same endpoints with
// version: 'active'. Today only the builder UI calls these (with
// version: 'viewing'). See docs/guides/BUILDER_V2_RUNTIME_PLAN.md.
// With the lock: whose conversation it is, and what an outsider may ask of
// it — in front of every router on this prefix.
if (access.settings.enabled()) app.use('/api/agents', access.runtimeGuard);
// …and what a customer's page needs to know about an agent before it starts
// (without the lock those pages read the Builder's own document, as before).
if (access.settings.enabled()) app.use('/api/agents', require('./builder/routes/chatInfoRoute'));
// Triggers (proactive) — mounted BEFORE runtimeRoute on the same
// prefix. Its paths (/:slug/triggers/*) don't collide with any runtime
// path today, but ordering it first keeps it that way if runtimeRoute
// ever grows a wildcard. See docs/guides/BUILDER_V2_TRIGGERS.md.
app.use('/api/agents', require('./builder/routes/triggersRoute'));
app.use('/api/agents', require('./builder/routes/conversationExportRoute'));
// Data protection (task #986): a chat records a block that happened in the
// browser, and the customer's "blocked by mistake" tap. The server-side
// gate itself is inside runtimeRoute POST .../messages.
app.use('/api/agents', require('./builder/routes/protectionRoute'));
// Voice in an agent's chats (#1072): the microphone (speech to text) and
// "Listen" on an answer (text to speech). Not live voice — builder/voice/route.js.
app.use('/api/agents', require('./builder/voice/route'));
app.use('/api/agents', require('./builder/routes/runtimeRoute'));
// Simulation jobs — one simulated conversation that runs on the server by
// itself; released through /builder/mcp, watched in Admin → Simulations
// (task #897). See builder/services/simulationJobs.js.
app.use('/api/simulations', require('./builder/routes/simulationsRoute'));
// Load tests — several simulations released together, shown as one run
// (task #902). See builder/services/loadTests.js.
app.use('/api/load-tests', require('./builder/routes/loadTestsRoute'));
// Live data (#1058) — per-agent live sources (news feeds…) that bring
// information in on a schedule; the agent reads them as {{live:KEY}}.
// Its tick is its own Cloud Scheduler job. See liveData/README.md.
app.use('/api/live-data', require('./liveData/route'));
// Error center — errors on the conversation path, grouped; read by
// Admin → Errors (task #903). See builder/services/errorCenter.js.
app.use('/api/errors', require('./builder/routes/errorsRoute'));
// Management center for non-technical users — customer-chat problems in
// plain Hebrew (task #985). Google sign-in + per-agent grants
// (manage_access); see builder/routes/manageRoute.js.
app.use('/api/manage', require('./builder/routes/manageRoute'));
// Lybi Gate (beta) — side project, gate_* tables only; see gate/index.js.
app.use('/api/gate', require('./gate'));
// LLM usage — every model call by add-on and interaction; read by
// Builder Admin → LLM Usage (task #953). See builder/services/llmUsageReport.js.
app.use('/api/llm-usage', require('./builder/routes/llmUsageRoute'));

// ─── Aspect BI ─────────────────────────────────────────────────────
// Standalone Qlik-style BI layer over customer data schemas (hypertoy
// first). Independent of the agent/crew system — see bi/routes/bi.routes.js.
app.use('/api/bi', require('./bi/routes/bi.routes'));

// Threaded doc comments (reply / resolve / hidden sections) for /lybi/bank-jerusalem — see page-comments/routes.js.
// Separate from /api/page-comments (routes/page-comments.routes.js), which serves the other review pages.
app.use('/api/doc-comments', require('./page-comments/routes'));

// ─── Aspect Intelligence ───────────────────────────────────────────
// Proactive AI-investigation insights feed. Separate product from /api/bi
// (ad-hoc queries) — see insights/routes/insights.routes.js.
app.use('/api/insights', require('./insights/routes/insights.routes'));
// Admin panel for enabling/configuring Aspect Intelligence per dataset — see
// insights/routes/insights-admin.routes.js.
app.use('/api/admin/intelligence', require('./insights/routes/insights-admin.routes'));

// ─── Aspect Modules ────────────────────────────────────────────────
// Generic per-dataset module framework (Smart Replenishment is module #1).
// Public status + super-admin configuration in one router; a dataset with no
// module enabled is unaffected by any of it. See modules/routes/
// modules.routes.js and tasks/pending/aspect-modules.md.
app.use('/api/modules', require('./modules/routes/modules.routes'));

// Otto — the screen builder. Talks to a non-developer, agrees a plan, then
// composes a screen SPEC that our own components render on the client's real
// data. Per-dataset, gated on the `otto` module being live (enabled per
// client from the admin Modules tab). See docs/features/otto.md.
app.use('/api/otto', require('./otto/routes/otto.routes'));

// The real-estate demo's two designed screens (live sales board, AI advisor
// brief) — read-only, from the seeded `realestate` views. See agents/realestate/routes.js.
app.use('/api/realestate', require('./agents/realestate/routes'));

// The Aspect DEMO's financial statements as structure, for the Apps screens
// that draw them like a company report (task #112). Read-only, and hardcoded
// to the demo's own schema — no other client can reach it.
app.use('/api/aspect-finance', require('./agents/aspect/finance.routes'));

// "Build with your own AI" (task #96) — the door a client's own AI tool reads
// to build Intelligence Center apps on Otto's engine. Outside /api because
// people paste this URL; per-client signed token, gated on module
// `ai-builder`. See docs/features/ai-builder.md.
app.use('/intelligence', require('./otto/routes/mcp.routes'));
// The chat welcome screen editor (task #127): a named person's own AI edits the
// Data Chat tabs and quick questions. Same shape as the door above, own module
// `chat-editor`. See insights/routes/chat-editor-mcp.routes.js.
app.use('/intelligence', require('./insights/routes/chat-editor-mcp.routes'));
// The same editor for every client on one short link (Aspect's own people).
app.use('/chat-mcp', require('./insights/routes/chat-editor-mcp.routes').allClients);
app.use('/intelligence', require('./otto/routes/mcp.routes').errorHandler);

// Readable, keyless data-file URLs: /<client>/intelligence/data/<name>
app.use(require('./routes/intelligence-data.routes'));

// ZolStock creative daily store inventory (tasks #106 / #107) — the link Reut's
// Qlik loads nightly. Outside /api because it is pasted into a Qlik Web File
// connector; Hosting proxies it from aspect-agents.web.app. Answers with a 302
// to a short-lived signed GCS URL (the table is ~1 GB, past Hosting's 60s
// proxy limit). See services/creative-inventory-export.service.js.
app.get('/zolstock/creative-stock/:token{/:file}', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const creativeExport = require('./services/creative-inventory-export.service');
    if (!(await creativeExport.verifyToken(req.params.token))) {
      return res.status(404).type('text/plain').send('This link is not valid.');
    }
    const url = await creativeExport.signedDownloadUrl();
    if (!url) return res.status(503).type('text/plain').send('The inventory table is not built yet. Try again later.');
    res.redirect(302, url);
  } catch (err) {
    console.error('❌ creative-stock link error:', err.message);
    res.status(500).type('text/plain').send('Could not serve the inventory table right now.');
  }
});

// ─── Aspect Task Board ─────────────────────────────────────────────
// Our own task board, in its OWN database (`aspect_tasks_db`), not the platform
// DB. The separation is physical on purpose: the existing board in
// agents_platform_db belongs to LYBI, and Shlomi asked for two tools rather
// than one filtered table, so there is no query here that can reach the other.
// See taskboard/README.md.
app.use('/api/taskboard', require('./taskboard/routes/taskboard.routes'));
// The customer side of the board's release notes (task #102): what the
// Intelligence Center's "what's new" popup reads. Note text only, nothing else
// from the task. See taskboard/routes/release-notes.routes.js.
app.use('/api/release-notes', require('./taskboard/routes/release-notes.routes'));

// ─── Aspect Management ─────────────────────────────────────────────
// Itzik's internal operations tool (task #115). Tied to no customer.
// See aspect-management/README.md.
app.use('/api/management', require('./aspect-management/routes/management.routes'));
// Aspect Management 2 — Itzik's own management platform (schema am2). See aspect-management-2/README.md.
app.use('/api/management-2', require('./aspect-management-2'));

// Files attached in chat (task #100): upload → digest, and filling an attached
// spreadsheet back in its own structure. See chat-attachments/.
app.use('/api/chat-attachments', require('./chat-attachments/routes/chat-attachments.routes'));

// ─── Google Sign-In ────────────────────────────────────────────────
// Switchable per client through the google-auth module. Where it is off, the
// login page is what it has always been: a name and a phone number. Mounted
// under /api/auth/google, beside the existing /api/auth/login below.
app.use('/api/auth/signin', require('./auth/routes/google-auth.routes'));

// ─── Lybi HQ ───────────────────────────────────────────────────────
// Our own internal company brain — meetings, docs, decisions. NOT a product
// and never customer-facing; nothing in the product may import from hq/.
// See docs/guides/LYBI_HQ.md.
app.use('/api/hq', require('./hq/routes/hq.routes'));

// ─── Page comments ─────────────────────────────────────────────────
// Review notes on internal spec/explainer pages (/aspect/*, /lybi/*).
// Name + comment, anchored to a page section. No auth on purpose — these
// are internal documents shared by link. See routes/page-comments.routes.js.
app.use('/api/page-comments', require('./routes/page-comments.routes'));

// ─── Agenda line comments ──────────────────────────────────────────
// Comments on each line of a meeting's action items (/tasks/actions and the
// center's ACTION ITEMS panel). See routes/agenda-comments.routes.js.
app.use('/api/agenda-comments', require('./routes/agenda-comments.routes'));

// ========== MODELS REGISTRY ==========
// Single source of truth for the LLM models the platform supports.
// Server-hardcoded today (services/models.service.js); the client
// fetches this list on app load and every model picker reads it.
app.get('/api/models', (_req, res) => {
  try {
    res.json(require('./services/models.service').listForApi());
  } catch (err) {
    console.error('❌ /api/models failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ========== KNOWLEDGE BASE ENDPOINTS (for debug panel) ==========

// Get all available KBs for an agent (used by debug panel for KB override)
app.get('/api/agents/:agentName/knowledge-bases', async (req, res) => {
  const { agentName } = req.params;
  try {
    const agent = await conversationService.getAgentByName(agentName);
    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }
    const kbs = await kbResolverService.getAvailableKBs(agent.id);
    res.json({ knowledgeBases: kbs });
  } catch (err) {
    console.error('❌ Error fetching agent KBs:', err.message);
    res.status(500).json({ error: 'Error fetching knowledge bases: ' + err.message });
  }
});

// ========== CREW MANAGEMENT ENDPOINTS ==========

// Get all crew members for an agent (includes both file and DB crews)
app.get('/api/agents/:agentName/crew', async (req, res) => {
  const { agentName } = req.params;

  try {
    const crewList = await crewService.listCrew(agentName);
    res.json({
      agentName,
      crew: crewList
    });
  } catch (err) {
    console.error('❌ Error fetching crew:', err.message);
    res.status(500).json({ error: 'Error fetching crew: ' + err.message });
  }
});

// ========== CREW MEMBERS CRUD (DB-based crews) ==========

// Get a single crew member by name (checks both file and DB crews)
app.get('/api/agents/:agentName/crew-members/:crewName', async (req, res) => {
  const { agentName, crewName } = req.params;

  try {
    // Use crewService which loads both file and DB crews
    const crew = await crewService.getCrewMember(agentName, crewName);
    if (!crew) {
      return res.status(404).json({ error: 'Crew member not found' });
    }

    // Return full config (toJSON for file-based, direct for DB-based)
    const crewMember = typeof crew.toJSON === 'function' ? crew.toJSON() : crew;

    // Extract tool names (getToolNames returns objects with {name, description, parameters})
    let toolNames = [];
    if (crew.getToolNames) {
      const tools = crew.getToolNames();
      toolNames = tools.map(t => typeof t === 'string' ? t : t.name);
    } else if (crew.tools) {
      toolNames = crew.tools.map(t => typeof t === 'string' ? t : t.name);
    }

    // Add source and guidance for the editor
    res.json({
      crewMember: {
        ...crewMember,
        source: crew.source || 'file',
        guidance: crew.guidance || '',
        maxTokens: crew.maxTokens || 2048,
        knowledgeBase: crew.knowledgeBase || null,
        transitionTo: crew.transitionTo || null,
        transitionSystemPrompt: crew.transitionSystemPrompt || null,
        tools: toolNames,
        fieldsToCollect: crew.fieldsToCollect || [],
      }
    });
  } catch (err) {
    console.error('❌ Error fetching crew member:', err.message);
    res.status(500).json({ error: 'Error fetching crew member: ' + err.message });
  }
});

// Get transition logic for a specific crew member (for debug panel)
app.get('/api/agents/:agentName/crew-members/:crewName/transition-logic', async (req, res) => {
  const { agentName, crewName } = req.params;

  try {
    const crew = await crewService.getCrewMember(agentName, crewName);
    if (!crew) {
      return res.status(404).json({ error: 'Crew member not found' });
    }

    const CrewMember = require('./crew/base/CrewMember');

    // Check if crew has custom transfer methods (not the base class defaults)
    const hasCustomPre = crew.preMessageTransfer !== CrewMember.prototype.preMessageTransfer;
    const hasCustomPost = crew.postMessageTransfer !== CrewMember.prototype.postMessageTransfer;

    // No transition logic at all
    if (!hasCustomPre && !hasCustomPost && !crew.oneShot && !crew.transitionTo) {
      return res.json({ transitionLogic: null });
    }

    const hasStructuredRules = crew.transitionRules && crew.transitionRules.length > 0;

    // Extract raw function code as fallback
    let rawCode = null;
    if (!hasStructuredRules) {
      rawCode = {
        pre: hasCustomPre ? crew.preMessageTransfer.toString() : null,
        post: hasCustomPost ? crew.postMessageTransfer.toString() : null,
      };
    }

    // For structured rules, return the rule definitions (without evaluation - that needs runtime fields)
    let ruleDefinitions = null;
    if (hasStructuredRules) {
      ruleDefinitions = {
        pre: crew.transitionRules.filter(r => r.type === 'pre').map(r => ({
          id: r.id,
          description: r.condition.description,
          fields: r.condition.fields || [],
          result: r.result,
          priority: r.priority || 0,
        })),
        post: crew.transitionRules.filter(r => r.type === 'post').map(r => ({
          id: r.id,
          description: r.condition.description,
          fields: r.condition.fields || [],
          result: r.result,
          priority: r.priority || 0,
        })),
      };
    }

    res.json({
      transitionLogic: {
        transitionTo: crew.transitionTo,
        oneShot: crew.oneShot || false,
        hasPreTransfer: hasCustomPre,
        hasPostTransfer: hasCustomPost,
        hasStructuredRules,
        ruleDefinitions,
        rawCode,
      }
    });
  } catch (err) {
    console.error('❌ Error fetching transition logic:', err.message);
    res.status(500).json({ error: 'Error fetching transition logic: ' + err.message });
  }
});

// Create a new crew member (DB-based)
app.post('/api/agents/:agentName/crew-members', async (req, res) => {
  const { agentName } = req.params;
  const config = req.body;

  try {
    // Get agent ID
    const agentId = await crewMembersService.getAgentId(agentName);
    if (!agentId) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Validate required fields
    if (!config.name || !config.displayName || !config.guidance) {
      return res.status(400).json({ error: 'Missing required fields: name, displayName, guidance' });
    }

    const crewMember = await crewMembersService.create(agentId, config);
    if (!crewMember) {
      return res.status(400).json({ error: 'Failed to create crew member (may already exist)' });
    }

    // Clear crew cache so new member is loaded
    crewService.crews.delete(agentName);

    res.status(201).json({ crewMember });
  } catch (err) {
    console.error('❌ Error creating crew member:', err.message);
    res.status(500).json({ error: 'Error creating crew member: ' + err.message });
  }
});

// Update a crew member (DB-based only)
app.patch('/api/agents/:agentName/crew-members/:crewName', async (req, res) => {
  const { agentName, crewName } = req.params;
  const updates = req.body;

  try {
    // Get agent ID
    const agentId = await crewMembersService.getAgentId(agentName);
    if (!agentId) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const crewMember = await crewMembersService.update(agentId, crewName, updates);
    if (!crewMember) {
      return res.status(404).json({ error: 'Crew member not found (or is file-based)' });
    }

    // Clear crew cache so changes are reflected
    crewService.crews.delete(agentName);

    res.json({ crewMember });
  } catch (err) {
    console.error('❌ Error updating crew member:', err.message);
    res.status(500).json({ error: 'Error updating crew member: ' + err.message });
  }
});

// Delete a crew member (DB-based only, soft delete)
app.delete('/api/agents/:agentName/crew-members/:crewName', async (req, res) => {
  const { agentName, crewName } = req.params;

  try {
    // Get agent ID
    const agentId = await crewMembersService.getAgentId(agentName);
    if (!agentId) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const success = await crewMembersService.delete(agentId, crewName);
    if (!success) {
      return res.status(404).json({ error: 'Crew member not found (or is file-based)' });
    }

    // Clear crew cache
    crewService.crews.delete(agentName);

    res.json({ success: true, message: `Crew member "${crewName}" deleted` });
  } catch (err) {
    console.error('❌ Error deleting crew member:', err.message);
    res.status(500).json({ error: 'Error deleting crew member: ' + err.message });
  }
});

// Generate a crew member from description (uses Claude)
app.post('/api/agents/:agentName/crew-members/generate', async (req, res) => {
  const { agentName } = req.params;
  const { description, existingCrews, availableTools, knowledgeBases } = req.body;

  if (!description) {
    return res.status(400).json({ error: 'Missing required field: description' });
  }

  try {
    const config = await llmService.generateCrewFromDescription(description, agentName, {
      existingCrews: existingCrews || [],
      availableTools: availableTools || [],
      knowledgeBases: knowledgeBases || []
    });

    res.json({ success: true, config });
  } catch (err) {
    console.error('❌ Error generating crew member:', err.message);
    res.status(500).json({ error: 'Error generating crew member: ' + err.message });
  }
});

// Export crew member as .crew.js file code
app.post('/api/agents/:agentName/crew-members/:crewName/export', async (req, res) => {
  const { agentName, crewName } = req.params;

  try {
    // Get the crew member config (from DB)
    const config = await crewMembersService.getOneByAgentName(agentName, crewName);
    if (!config) {
      return res.status(404).json({ error: 'Crew member not found' });
    }

    // Generate the file code
    const fileCode = llmService.generateCrewFileCode(config, agentName);

    res.json({
      fileName: `${crewName}.crew.js`,
      code: fileCode
    });
  } catch (err) {
    console.error('❌ Error exporting crew member:', err.message);
    res.status(500).json({ error: 'Error exporting crew member: ' + err.message });
  }
});

// ========== PROMPT MANAGEMENT ENDPOINTS (Debug Mode) ==========

// Get all prompts for all crew members of an agent
app.get('/api/agents/:agentName/prompts', async (req, res) => {
  const { agentName } = req.params;

  try {
    // Get prompts from DB
    const dbPrompts = await promptService.getAllCrewPrompts(agentName);

    // Get crew members from code for display names
    const crewList = await crewService.listCrew(agentName);
    const crewMap = new Map(crewList.map(c => [c.name, c]));

    // Merge: add display name, and fallback to code prompts for crew without DB versions
    const result = [];

    // First, add all crew members from code
    for (const crew of crewList) {
      const dbData = dbPrompts.find(p => p.crewMemberId === crew.name);
      if (dbData) {
        // Has DB versions - prepend code default as v0 so user can revert
        const crewMember = await crewService.getCrewMember(agentName, crew.name);
        const hasActiveDbVersion = dbData.currentVersion != null;
        const codeVersion = crewMember?.guidance ? {
          id: `code-${crew.name}`,
          version: 0,
          name: 'Code default',
          prompt: crewMember.guidance,
          persona: crewMember.persona || null,
          isActive: !hasActiveDbVersion,
          createdAt: null,
          updatedAt: null,
        } : null;
        result.push({
          crewMemberId: crew.name,
          crewMemberName: crew.name,
          displayName: crew.displayName,
          model: crew.model,
          versions: [...dbData.versions, ...(codeVersion ? [codeVersion] : [])],
          currentVersion: hasActiveDbVersion ? dbData.currentVersion : codeVersion,
        });
      } else {
        // No DB versions - get from code and show as v0
        const crewMember = await crewService.getCrewMember(agentName, crew.name);
        if (crewMember && crewMember.guidance) {
          result.push({
            crewMemberId: crew.name,
            crewMemberName: crew.name,
            displayName: crew.displayName,
            model: crewMember.model, // Include the crew's model
            versions: [{
              id: `code-${crew.name}`,
              version: 0,
              name: 'Code default',
              prompt: crewMember.guidance,
              persona: crewMember.persona || null,
              isActive: true,
              createdAt: null,
              updatedAt: null,
            }],
            currentVersion: {
              id: `code-${crew.name}`,
              version: 0,
              name: 'Code default',
              prompt: crewMember.guidance,
              persona: crewMember.persona || null,
              isActive: true,
              createdAt: null,
              updatedAt: null,
            },
          });
        }
      }
    }

    res.json({
      agentName,
      prompts: result,
    });
  } catch (err) {
    console.error('❌ Error fetching prompts:', err.message);
    res.status(500).json({ error: 'Error fetching prompts: ' + err.message });
  }
});

// Get prompt versions for a specific crew member
app.get('/api/agents/:agentName/crew/:crewName/prompts', async (req, res) => {
  const { agentName, crewName } = req.params;

  try {
    const versions = await promptService.getPromptVersions(agentName, crewName);

    // If no DB versions, get from code
    if (versions.length === 0) {
      const crewMember = await crewService.getCrewMember(agentName, crewName);
      if (crewMember && crewMember.guidance) {
        return res.json({
          crewMemberId: crewName,
          versions: [{
            id: `code-${crewName}`,
            version: 0,
            name: 'Code default',
            prompt: crewMember.guidance,
            isActive: true,
            createdAt: null,
            updatedAt: null,
          }],
        });
      }
    }

    res.json({
      crewMemberId: crewName,
      versions,
    });
  } catch (err) {
    console.error('❌ Error fetching prompt versions:', err.message);
    res.status(500).json({ error: 'Error fetching prompt versions: ' + err.message });
  }
});

// Get active prompt for a crew member
app.get('/api/agents/:agentName/crew/:crewName/prompts/active', async (req, res) => {
  const { agentName, crewName } = req.params;

  try {
    const activePrompt = await promptService.getActivePrompt(agentName, crewName);

    // If no DB version, get from code
    if (!activePrompt) {
      const crewMember = await crewService.getCrewMember(agentName, crewName);
      if (crewMember && crewMember.guidance) {
        return res.json({
          crewMemberId: crewName,
          prompt: {
            id: `code-${crewName}`,
            version: 0,
            name: 'Code default',
            prompt: crewMember.guidance,
            isActive: true,
            createdAt: null,
            updatedAt: null,
          },
          source: 'code',
        });
      }
    }

    res.json({
      crewMemberId: crewName,
      prompt: activePrompt,
      source: 'database',
    });
  } catch (err) {
    console.error('❌ Error fetching active prompt:', err.message);
    res.status(500).json({ error: 'Error fetching active prompt: ' + err.message });
  }
});

// Create new prompt version (Save as New Version)
app.post('/api/agents/:agentName/crew/:crewName/prompts', async (req, res) => {
  const { agentName, crewName } = req.params;
  const { prompt, name, description, transitionSystemPrompt, model, provider, kbSources, persona, thinkingPrompt, thinkingModel, temperature, topK } = req.body;

  if (!prompt) {
    return res.status(400).json({ error: 'Prompt text is required' });
  }

  try {
    const newVersion = await promptService.createPromptVersion(
      agentName,
      crewName,
      prompt,
      name || null,
      null, // createdBy
      transitionSystemPrompt || null,
      { model: model || null, provider: provider || null, kbSources: kbSources || null, persona: persona || null, thinkingPrompt: thinkingPrompt || null, thinkingModel: thinkingModel || null, description: description || null, temperature: temperature ?? null, topK: topK ?? null }
    );

    console.log(`✅ Created new prompt version: ${crewName} v${newVersion.version}`);
    res.json({
      success: true,
      version: newVersion,
    });
  } catch (err) {
    console.error('❌ Error creating prompt version:', err.message);
    res.status(500).json({ error: 'Error creating prompt version: ' + err.message });
  }
});

// Update existing prompt version (Save/Overwrite)
app.patch('/api/agents/:agentName/crew/:crewName/prompts/:versionId', async (req, res) => {
  const { agentName, crewName, versionId } = req.params;
  const { prompt, description, transitionSystemPrompt, model, provider, kbSources, persona, thinkingPrompt, thinkingModel, temperature, topK } = req.body;

  if (!prompt) {
    return res.status(400).json({ error: 'Prompt text is required' });
  }

  try {
    const updated = await promptService.updatePromptVersion(
      agentName,
      crewName,
      parseInt(versionId),
      prompt,
      transitionSystemPrompt,
      { model, provider, kbSources, persona, thinkingPrompt, thinkingModel, description, temperature, topK }
    );

    console.log(`✅ Updated prompt version: ${crewName} v${updated.version}`);
    res.json({
      success: true,
      version: updated,
    });
  } catch (err) {
    console.error('❌ Error updating prompt version:', err.message);
    res.status(500).json({ error: 'Error updating prompt version: ' + err.message });
  }
});

// Activate a specific prompt version
app.post('/api/agents/:agentName/crew/:crewName/prompts/:versionId/activate', async (req, res) => {
  const { agentName, crewName, versionId } = req.params;

  try {
    const activated = await promptService.activateVersion(
      agentName,
      crewName,
      parseInt(versionId)
    );

    console.log(`✅ Activated prompt version: ${crewName} v${activated.version}`);
    res.json({
      success: true,
      version: activated,
    });
  } catch (err) {
    console.error('❌ Error activating prompt version:', err.message);
    res.status(500).json({ error: 'Error activating prompt version: ' + err.message });
  }
});

// Publish a specific prompt version (the version outside users see).
// Independent of activate — admins can keep iterating on isActive while
// the published version stays stable for end users.
app.post('/api/agents/:agentName/crew/:crewName/prompts/:versionId/publish', async (req, res) => {
  const { agentName, crewName, versionId } = req.params;

  try {
    const published = await promptService.publishVersion(
      agentName,
      crewName,
      parseInt(versionId)
    );

    console.log(`📣 Published prompt version: ${crewName} v${published.version}`);
    res.json({
      success: true,
      version: published,
    });
  } catch (err) {
    console.error('❌ Error publishing prompt version:', err.message);
    res.status(500).json({ error: 'Error publishing prompt version: ' + err.message });
  }
});

// Unpublish all versions (outside users fall back to active).
app.post('/api/agents/:agentName/crew/:crewName/prompts/unpublish-all', async (req, res) => {
  const { agentName, crewName } = req.params;
  try {
    await promptService.unpublishAll(agentName, crewName);
    console.log(`📣 Unpublished all versions: ${crewName}`);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error unpublishing:', err.message);
    res.status(500).json({ error: 'Error unpublishing: ' + err.message });
  }
});

// Deactivate all prompt versions (revert to code default)
app.post('/api/agents/:agentName/crew/:crewName/prompts/revert-to-code', async (req, res) => {
  const { agentName, crewName } = req.params;
  try {
    await promptService.deactivateAll(agentName, crewName);
    console.log(`✅ Reverted to code default: ${crewName}`);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error reverting to code:', err.message);
    res.status(500).json({ error: 'Error reverting to code: ' + err.message });
  }
});

// Delete a prompt version
app.delete('/api/agents/:agentName/crew/:crewName/prompts/:versionId', async (req, res) => {
  const { agentName, crewName, versionId } = req.params;

  try {
    await promptService.deleteVersion(
      agentName,
      crewName,
      parseInt(versionId)
    );

    console.log(`✅ Deleted prompt version: ${crewName} #${versionId}`);
    res.json({
      success: true,
    });
  } catch (err) {
    console.error('❌ Error deleting prompt version:', err.message);
    res.status(500).json({ error: 'Error deleting prompt version: ' + err.message });
  }
});

// Authenticate user by exact name + phone + tenant match.
// Tenant comes from the agent URL slug (e.g. /banking-v2/login → tenant=banking-v2).
app.post('/api/auth/login', async (req, res) => {
  try {
    const { name, phone, tenant } = req.body;
    if (!name || !phone || !tenant) {
      return res.status(400).json({ error: 'Name, phone, and tenant are required' });
    }

    const user = await adminService.findUserByNameAndPhone(name, phone, tenant);
    if (!user) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }

    // Update last active
    await adminService.updateLastActive(user.id);

    res.json({
      userId: user.externalId,
      name: user.name,
      phone: user.phone,
      // With the lock: the customer's proof on every later call (access/customer.js).
      ...(access.settings.enabled() ? { token: await require('./access/customer').issue(user.externalId) } : {}),
    });
  } catch (err) {
    console.error('❌ Error during login:', err.message);
    res.status(500).json({ error: 'Error during login: ' + err.message });
  }
});

// Create new anonymous user
app.post('/api/user/create', async (req, res) => {
  try {
    // Generate unique external ID
    const externalId = `anon_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Create user in database
    const user = await conversationService.getOrCreateUser(externalId);

    res.json({
      userId: user.externalId,
      createdAt: user.createdAt
    });
  } catch (err) {
    console.error('❌ Error creating user:', err.message);
    res.status(500).json({ error: 'Error creating user: ' + err.message });
  }
});

// Link phone number - find WhatsApp user by phone and return their conversations
app.post('/api/user/link-phone', async (req, res) => {
  try {
    const { phone, agentName } = req.body;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required' });
    }

    // Normalize phone: keep only digits
    const normalizedPhone = phone.replace(/[^0-9]/g, '');

    // Find WhatsApp user by phone
    const user = await conversationService.getUserByPhone(normalizedPhone);
    if (!user) {
      return res.status(404).json({ error: 'phone_not_found' });
    }

    // Get conversations for this user
    const userConversations = await conversationService.getUserConversations(user.externalId, agentName || null, { v1Only: !!req.v1Only });

    res.json({
      userId: user.externalId,
      conversations: userConversations
    });
  } catch (err) {
    console.error('❌ Error linking phone:', err.message);
    res.status(500).json({ error: 'Error linking phone: ' + err.message });
  }
});

// Go Mobile: link current conversation to a phone number
app.post('/api/conversation/:conversationId/link-phone', async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { phone } = req.body;

    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required' });
    }
    if (!conversationId) {
      return res.status(400).json({ error: 'Conversation ID is required' });
    }

    const normalizedPhone = phone.replace(/[^0-9]/g, '');

    const result = await conversationService.linkConversationToPhone(conversationId, normalizedPhone);

    // Update in-memory WhatsApp mapping so bridge picks up this conversation
    setMapping(normalizedPhone, result.user.externalId, result.newExternalId);

    res.json({
      userId: result.user.externalId,
      conversationId: result.newExternalId
    });
  } catch (err) {
    console.error('❌ Error linking conversation to phone:', err.message);
    res.status(500).json({ error: 'Error linking conversation to phone: ' + err.message });
  }
});

// Get conversation history
app.get('/api/conversation/:conversationId/history', async (req, res) => {
  const { conversationId } = req.params;
  const { limit } = req.query;

  try {
    const history = await conversationService.getConversationHistory(
      conversationId,
      limit ? parseInt(limit) : 50
    );

    // Also get the conversation's current crew member for state restoration
    const conversation = await conversationService.getConversationByExternalId(conversationId);

    res.json({
      conversationId,
      messageCount: history.length,
      messages: history,
      currentCrewMember: conversation?.currentCrewMember || null,
      metadata: conversation?.metadata || null,
    });
  } catch (err) {
    console.error('❌ Error fetching history:', err.message);
    res.status(500).json({ error: 'Error fetching conversation history: ' + err.message });
  }
});

// Get all conversations for a user
app.get('/api/user/:userId/conversations', async (req, res) => {
  const { userId } = req.params;
  const { agentName } = req.query;

  try {
    const conversations = await conversationService.getUserConversations(userId, agentName, { v1Only: !!req.v1Only });
    res.json({
      userId,
      count: conversations.length,
      conversations
    });
  } catch (err) {
    console.error('❌ Error fetching user conversations:', err.message);
    res.status(500).json({ error: 'Error fetching conversations: ' + err.message });
  }
});

// Update conversation metadata (title, etc.)
app.patch('/api/conversation/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  const { title, metadata } = req.body;

  try {
    const conversation = await conversationService.updateConversationMetadata(
      conversationId,
      { title, ...metadata }
    );
    res.json(conversation);
  } catch (err) {
    console.error('❌ Error updating conversation:', err.message);
    res.status(500).json({ error: 'Error updating conversation: ' + err.message });
  }
});

// Duplicate a conversation (including messages and thinking steps)
app.post('/api/conversation/:conversationId/duplicate', async (req, res) => {
  const { conversationId } = req.params;
  const { title } = req.body || {};
  const newExternalId = `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  try {
    const newConv = await conversationService.duplicateConversation(conversationId, newExternalId, title);
    res.json({ success: true, conversation: { ...newConv, externalId: newExternalId } });
  } catch (err) {
    console.error('❌ Error duplicating conversation:', err.message);
    res.status(500).json({ error: 'Error duplicating conversation: ' + err.message });
  }
});

// Delete a conversation
app.delete('/api/conversation/:conversationId', async (req, res) => {
  const { conversationId } = req.params;

  try {
    await conversationService.deleteConversation(conversationId);
    res.json({ success: true, conversationId });
  } catch (err) {
    console.error('❌ Error deleting conversation:', err.message);
    res.status(500).json({ error: 'Error deleting conversation: ' + err.message });
  }
});

// Delete all conversations for a user (by agent)
app.delete('/api/user/:userId/conversations', async (req, res) => {
  const { userId } = req.params;
  const { agentName } = req.query;

  if (!agentName) {
    return res.status(400).json({ error: 'agentName query parameter is required' });
  }

  try {
    const result = await conversationService.deleteAllConversations(userId, agentName, { v1Only: !!req.v1Only });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('❌ Error deleting all conversations:', err.message);
    res.status(500).json({ error: 'Error deleting all conversations: ' + err.message });
  }
});

// Delete a single message
app.delete('/api/conversation/:conversationId/message/:messageId', async (req, res) => {
  const { conversationId, messageId } = req.params;

  try {
    const deleted = await conversationService.deleteMessage(parseInt(messageId, 10));
    res.json({ success: true, deleted });
  } catch (err) {
    console.error('❌ Error deleting message:', err.message);
    res.status(500).json({ error: 'Error deleting message: ' + err.message });
  }
});

// Delete multiple messages
app.delete('/api/conversation/:conversationId/messages', async (req, res) => {
  const { conversationId } = req.params;
  const { messageIds } = req.body;

  try {
    const result = await conversationService.deleteMessages(messageIds);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('❌ Error deleting messages:', err.message);
    res.status(500).json({ error: 'Error deleting messages: ' + err.message });
  }
});

// Delete messages from a specific point onwards (for "regenerate from here")
app.delete('/api/conversation/:conversationId/messages-from/:messageId', async (req, res) => {
  const { conversationId, messageId } = req.params;

  try {
    const result = await conversationService.deleteMessagesFrom(conversationId, parseInt(messageId, 10));
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('❌ Error deleting messages from point:', err.message);
    res.status(500).json({ error: 'Error deleting messages: ' + err.message });
  }
});

// ========== DEBUG: INJECT DEVELOPER MESSAGE (for testing transition prompts) ==========
// Injects a developer-role message into conversation history for testing
app.post('/api/conversation/:conversationId/inject-developer-message', async (req, res) => {
  const { conversationId } = req.params;
  const { content, crewMemberName } = req.body;

  if (!content || typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ error: 'Content is required' });
  }

  try {
    // Get the conversation
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Save the message as 'developer' role
    const message = await conversationService.saveMessage(
      conversation.id,
      'developer',
      content.trim(),
      {
        injectedForTesting: true,
        crewMemberName: crewMemberName || null,
        injectedAt: new Date().toISOString()
      }
    );

    console.log(`🔧 DEBUG: Injected developer message into conversation ${conversationId}`);

    res.json({
      success: true,
      message: {
        id: message.id,
        role: message.role,
        content: message.content,
        metadata: message.metadata,
        createdAt: message.createdAt
      }
    });
  } catch (err) {
    console.error('❌ Error injecting developer message:', err.message);
    res.status(500).json({ error: 'Error injecting message: ' + err.message });
  }
});

// ========== COLLECTED FIELDS ENDPOINTS (for Fields Editor Panel) ==========
const agentContextService = require('./services/agentContext.service');

// Get collected fields for a conversation
app.get('/api/conversation/:conversationId/fields', async (req, res) => {
  const { conversationId } = req.params;

  try {
    // Get conversation to find agent name and current crew member
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Get collected fields
    const collectedFields = await agentContextService.getCollectedFields(conversationId);

    // Get current crew member info (for field definitions)
    const currentCrewName = conversation.currentCrewMember || conversation.metadata?.currentCrewMember;
    let crewInfo = null;
    let fieldDefinitions = [];
    let totalFieldsToCurrentCrew = 0;

    if (currentCrewName && conversation.agentId) {
      // Get agent name from conversation
      const agent = await conversationService.getAgentById(conversation.agentId);
      if (agent) {
        const crew = await crewService.getCrewMember(agent.name, currentCrewName);
        if (crew) {
          crewInfo = {
            name: crew.name,
            displayName: crew.displayName,
            extractionMode: crew.extractionMode || 'conversational'
          };
          fieldDefinitions = crew.fieldsToCollect || [];

          // Calculate total fields from journey start to current crew
          const allCrewMembers = await crewService.listCrew(agent.name);
          const crewByName = new Map(allCrewMembers.map(c => [c.name, c]));

          // Build the journey order by following transitionTo chain
          const journeyOrder = [];
          const defaultCrew = allCrewMembers.find(c => c.isDefault) || allCrewMembers[0];
          if (defaultCrew) {
            const visited = new Set();
            let cursor = defaultCrew;

            while (cursor && !visited.has(cursor.name)) {
              visited.add(cursor.name);
              journeyOrder.push(cursor);

              if (cursor.transitionTo) {
                cursor = crewByName.get(cursor.transitionTo);
              } else {
                break;
              }
            }
          }

          // Find current crew position in journey and sum fields up to it
          const currentIndex = journeyOrder.findIndex(c => c.name === currentCrewName);
          if (currentIndex >= 0) {
            // Sum fields from start to current (inclusive)
            for (let i = 0; i <= currentIndex; i++) {
              totalFieldsToCurrentCrew += (journeyOrder[i].fieldsToCollect?.length || 0);
            }
          } else {
            // Current crew not in chain - just count current crew's fields
            totalFieldsToCurrentCrew = fieldDefinitions.length;
          }
        }
      }
    }

    res.json({
      conversationId,
      collectedFields,
      currentCrewMember: crewInfo,
      fieldDefinitions,
      totalFieldsToCurrentCrew
    });
  } catch (err) {
    console.error('❌ Error fetching collected fields:', err.message);
    res.status(500).json({ error: 'Error fetching collected fields: ' + err.message });
  }
});

// Update collected fields for a conversation
app.patch('/api/conversation/:conversationId/fields', async (req, res) => {
  const { conversationId } = req.params;
  const { fields } = req.body;

  if (!fields || typeof fields !== 'object') {
    return res.status(400).json({ error: 'Fields object is required' });
  }

  try {
    const updatedFields = await agentContextService.updateCollectedFields(conversationId, fields);
    console.log(`✅ Updated fields for ${conversationId}:`, Object.keys(fields).join(', '));
    res.json({
      success: true,
      collectedFields: updatedFields
    });
  } catch (err) {
    console.error('❌ Error updating collected fields:', err.message);
    res.status(500).json({ error: 'Error updating collected fields: ' + err.message });
  }
});

// Delete specific collected fields
app.delete('/api/conversation/:conversationId/fields', async (req, res) => {
  const { conversationId } = req.params;
  const { fieldNames } = req.body;

  if (!fieldNames || !Array.isArray(fieldNames)) {
    return res.status(400).json({ error: 'fieldNames array is required' });
  }

  try {
    // Get current fields
    const currentFields = await agentContextService.getCollectedFields(conversationId);

    // Remove specified fields
    const fieldsToKeep = {};
    for (const [key, value] of Object.entries(currentFields)) {
      if (!fieldNames.includes(key)) {
        fieldsToKeep[key] = value;
      }
    }

    // Update conversation metadata and clear cache
    await conversationService.updateConversationMetadata(conversationId, { collectedFields: fieldsToKeep });
    agentContextService.clearCache(conversationId);

    console.log(`✅ Deleted fields for ${conversationId}:`, fieldNames.join(', '));
    res.json({
      success: true,
      collectedFields: fieldsToKeep
    });
  } catch (err) {
    console.error('❌ Error deleting collected fields:', err.message);
    res.status(500).json({ error: 'Error deleting collected fields: ' + err.message });
  }
});

// ========== PROFILER CONFIG ENDPOINTS (Debug Mode) ==========

// Profiler overrides — runtime cache (agentName → { prompt, model, provider })
// Populated from DB on first GET, kept in sync on PATCH/reset
const profilerOverrides = new Map();

// Helper: load profiler override from DB into memory map (if not already loaded)
async function loadProfilerOverrideFromDB(agentName) {
  if (profilerOverrides.has(agentName)) return;
  try {
    const { crewPrompts: crewPromptsTable, agents: agentsTable } = require('./db/schema');
    const { eq, and } = require('drizzle-orm');
    const drizzle = db.getDrizzle();
    const agentRows = await drizzle.select({ id: agentsTable.id }).from(agentsTable).where(eq(agentsTable.name, agentName)).limit(1);
    if (!agentRows.length) return;
    const rows = await drizzle.select().from(crewPromptsTable)
      .where(and(eq(crewPromptsTable.agentId, agentRows[0].id), eq(crewPromptsTable.crewMemberName, '__profiler__')))
      .limit(1);
    if (rows.length) {
      const { prompt, model, provider } = rows[0];
      profilerOverrides.set(agentName, { ...(prompt && { prompt }), ...(model && { model }), ...(provider && { provider }) });
    }
  } catch (err) {
    console.error('❌ [Profiler] Failed to load override from DB:', err.message);
  }
}

// Get current profiler config for an agent (prompt + model + schema)
app.get('/api/agents/:agentName/profiler/config', async (req, res) => {
  const { agentName } = req.params;
  try {
    const config = resolveProfilerConfig(agentName);
    if (!config) {
      return res.json({ agentName, hasProfiler: false, config: null });
    }
    await loadProfilerOverrideFromDB(agentName);
    const overrides = profilerOverrides.get(agentName) || {};
    res.json({
      agentName,
      hasProfiler: true,
      hasOverrides: Object.keys(overrides).length > 0,
      config: {
        prompt: overrides.prompt || config.prompt || null,
        model: overrides.model || config.model || 'gpt-4o-mini',
        provider: overrides.provider || config.provider || null,
        maxTokens: config.maxTokens || 2048,
        confidenceThreshold: overrides.confidenceThreshold ?? 70,
      },
      codeDefault: {
        prompt: config.prompt || null,
        model: config.model || 'gpt-4o-mini',
        provider: config.provider || null,
        confidenceThreshold: 70,
      },
    });
  } catch (err) {
    console.error('❌ Error getting profiler config:', err.message);
    res.status(500).json({ error: 'Error getting profiler config: ' + err.message });
  }
});

// Update profiler config for an agent — persists to DB and updates runtime cache
app.patch('/api/agents/:agentName/profiler/config', async (req, res) => {
  const { agentName } = req.params;
  const { prompt, model, provider, confidenceThreshold } = req.body;

  try {
    const existing = profilerOverrides.get(agentName) || {};
    const updated = {
      ...existing,
      ...(prompt !== undefined && { prompt }),
      ...(model !== undefined && { model }),
      ...(provider !== undefined && { provider }),
      ...(confidenceThreshold !== undefined && { confidenceThreshold: Number(confidenceThreshold) }),
    };
    profilerOverrides.set(agentName, updated);

    // Persist to DB (prompt/model/provider only — confidenceThreshold is memory-only for now)
    try {
      const { crewPrompts: crewPromptsTable, agents: agentsTable } = require('./db/schema');
      const { eq, and } = require('drizzle-orm');
      const drizzle = db.getDrizzle();
      const agentRows = await drizzle.select({ id: agentsTable.id }).from(agentsTable).where(eq(agentsTable.name, agentName)).limit(1);
      if (agentRows.length) {
        const existing_db = await drizzle.select({ id: crewPromptsTable.id }).from(crewPromptsTable)
          .where(and(eq(crewPromptsTable.agentId, agentRows[0].id), eq(crewPromptsTable.crewMemberName, '__profiler__')))
          .limit(1);
        if (existing_db.length) {
          await drizzle.update(crewPromptsTable)
            .set({ ...(prompt !== undefined && { prompt }), ...(model !== undefined && { model }), ...(provider !== undefined && { provider }), updatedAt: new Date() })
            .where(eq(crewPromptsTable.id, existing_db[0].id));
        } else {
          await drizzle.insert(crewPromptsTable).values({
            agentId: agentRows[0].id, crewMemberName: '__profiler__', version: 1,
            prompt: updated.prompt || '', model: updated.model || null, provider: updated.provider || null, isActive: true,
          });
        }
      }
    } catch (dbErr) {
      console.error('❌ [Profiler] DB persist failed (override still active in memory):', dbErr.message);
    }

    res.json({ success: true, config: updated });
  } catch (err) {
    console.error('❌ Error updating profiler config:', err.message);
    res.status(500).json({ error: 'Error updating profiler config: ' + err.message });
  }
});

// Reset profiler config to code default — clears DB record and memory cache
app.post('/api/agents/:agentName/profiler/config/reset', async (req, res) => {
  const { agentName } = req.params;
  profilerOverrides.delete(agentName);
  try {
    const { crewPrompts: crewPromptsTable, agents: agentsTable } = require('./db/schema');
    const { eq, and } = require('drizzle-orm');
    const drizzle = db.getDrizzle();
    const agentRows = await drizzle.select({ id: agentsTable.id }).from(agentsTable).where(eq(agentsTable.name, agentName)).limit(1);
    if (agentRows.length) {
      await drizzle.delete(crewPromptsTable)
        .where(and(eq(crewPromptsTable.agentId, agentRows[0].id), eq(crewPromptsTable.crewMemberName, '__profiler__')));
    }
  } catch (dbErr) {
    console.error('❌ [Profiler] DB reset failed:', dbErr.message);
  }
  res.json({ success: true, message: 'Profiler config reset to code default' });
});

// ========== PROFILER ASK — Ask a question about the profile ==========

app.post('/api/agents/:agentName/profiler/ask', async (req, res) => {
  const { agentName } = req.params;
  const { conversationId, question } = req.body;

  if (!conversationId || !question) {
    return res.status(400).json({ error: 'conversationId and question are required' });
  }

  try {
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const profileData = conversation.userId
      ? await contextService.getContext(conversation.userId, 'profile_data')
      : null;

    const messages = await conversationService.getConversationHistory(conversationId, 20);

    const profilerConfig = resolveProfilerConfig(agentName);
    const model = profilerConfig?.model || 'claude-sonnet-4-6';

    const answer = await profilerAgent.ask(
      { question, profileData, conversationHistory: messages },
      { model }
    );

    res.json({ answer });
  } catch (error) {
    console.error('❌ [Profiler Ask] Error:', error.message);
    res.status(500).json({ error: 'Failed to get answer' });
  }
});

// ========== PROFILER MANUAL RUN ==========

app.post('/api/agents/:agentName/profiler/run', async (req, res) => {
  const { agentName } = req.params;
  const { conversationId } = req.body;

  if (!conversationId) {
    return res.status(400).json({ error: 'conversationId is required' });
  }

  try {
    const profilerConfig = resolveProfilerConfig(agentName);
    if (!profilerConfig) {
      return res.status(404).json({ error: 'No profiler configured for this agent' });
    }

    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    const dbUserId = conversation.userId;
    if (!dbUserId) return res.status(400).json({ error: 'Conversation has no user' });

    const history = await conversationService.getConversationHistory(conversationId, 20);
    const conversationHistory = history.map(m => ({ role: m.role, content: m.content }));

    await loadProfilerOverrideFromDB(agentName);
    const overrides = profilerOverrides.get(agentName) || {};
    const profilerPrompt = overrides.prompt || profilerConfig.prompt;
    const profilerModel = overrides.model || profilerConfig.model || 'claude-sonnet-4-6';
    const profilerMaxTokens = profilerConfig.maxTokens || 4096;

    const collectedFields = await agentContextService.getCollectedFields(conversationId);

    const existingProfile = await contextService.getContext(dbUserId, 'profile_data', conversation.id)
      || await contextService.getContext(dbUserId, 'profile_data')
      || {};

    const processStatus = resolveProcessStatus(conversation.currentCrewMember);

    const delta = await profilerAgent.run(
      { profilerPrompt, conversationHistory, collectedFields, existingProfile, processStatus },
      { model: profilerModel, maxTokens: profilerMaxTokens, agentName, conversationId, userId: dbUserId }
    );

    if (delta._error) {
      return res.status(500).json({ error: delta._message });
    }

    // Merge delta into existing profile
    const result = { ...existingProfile };
    for (const [clusterId, clusterData] of Object.entries(delta)) {
      if (clusterId.startsWith('_')) continue;
      if (typeof clusterData !== 'object' || clusterData === null) continue;
      if (clusterId === 'summary') {
        result.summary = clusterData;
        continue;
      }
      if (!result[clusterId]) result[clusterId] = {};
      for (const [fieldKey, fieldData] of Object.entries(clusterData)) {
        if (fieldKey.startsWith('_')) continue;
        result[clusterId][fieldKey] = fieldData;
      }
    }

    const confidenceThreshold = overrides.confidenceThreshold ?? 70;
    for (const [clusterId, clusterData] of Object.entries(result)) {
      if (clusterId === 'summary' || clusterId.startsWith('_')) continue;
      if (typeof clusterData !== 'object' || clusterData === null) continue;
      for (const [, fieldData] of Object.entries(clusterData)) {
        if (fieldData && typeof fieldData === 'object' && 'confidence' in fieldData) {
          if (fieldData.confidence < confidenceThreshold) {
            fieldData._filtered = true;
            fieldData.value = null;
          }
        }
      }
    }

    await contextService.saveContext(dbUserId, 'profile_data', result, conversation.id);
    await contextService.saveContext(dbUserId, 'profile_data', result);

    const { clusterScores, overallDepth, overallConfidence, profileTier } =
      computeProfileScores(result, profilerConfig.schema || {});

    res.json({
      success: true,
      data: { clusters: result, clusterScores, summary: result.summary || null, overallDepth, overallConfidence, profileTier, confidenceThreshold },
    });
  } catch (error) {
    console.error('❌ [Profiler Run] Error:', error.message);
    res.status(500).json({ error: 'Failed to run profiler: ' + error.message });
  }
});

// ========== CONTEXT ENDPOINTS (for Context Editor Panel) ==========
// contextService already required at top of file

// Get all context for a conversation (both user-level and conversation-level)
app.get('/api/conversation/:conversationId/context', async (req, res) => {
  const { conversationId } = req.params;

  try {
    // Get conversation to find userId
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (!conversation.userId) {
      return res.json({
        conversationId,
        userLevel: {},
        conversationLevel: {}
      });
    }

    // Get user-level namespaces
    const userNamespaces = await contextService.listNamespaces(conversation.userId, null);
    const userLevel = {};
    for (const ns of userNamespaces) {
      userLevel[ns] = await contextService.getContext(conversation.userId, ns, null);
    }

    // Get conversation-level namespaces
    const convNamespaces = await contextService.listNamespaces(conversation.userId, conversation.id);
    const conversationLevel = {};
    for (const ns of convNamespaces) {
      conversationLevel[ns] = await contextService.getContext(conversation.userId, ns, conversation.id);
    }

    res.json({
      conversationId,
      userLevel,
      conversationLevel
    });
  } catch (err) {
    console.error('❌ Error fetching context:', err.message);
    res.status(500).json({ error: 'Error fetching context: ' + err.message });
  }
});

// Update context for a specific namespace
app.patch('/api/conversation/:conversationId/context/:namespace', async (req, res) => {
  const { conversationId, namespace } = req.params;
  const { data, level = 'user' } = req.body;

  if (!data || typeof data !== 'object') {
    return res.status(400).json({ error: 'Data object is required' });
  }

  try {
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (!conversation.userId) {
      return res.status(400).json({ error: 'Conversation has no associated user' });
    }

    const convId = level === 'conversation' ? conversation.id : null;
    await contextService.saveContext(conversation.userId, namespace, data, convId);

    console.log(`✅ Updated context for ${conversationId}, namespace=${namespace}, level=${level}`);
    res.json({
      success: true,
      namespace,
      level,
      data
    });
  } catch (err) {
    console.error('❌ Error updating context:', err.message);
    res.status(500).json({ error: 'Error updating context: ' + err.message });
  }
});

// Delete context for a specific namespace
app.delete('/api/conversation/:conversationId/context/:namespace', async (req, res) => {
  const { conversationId, namespace } = req.params;
  const { level = 'user' } = req.body || {};

  try {
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (!conversation.userId) {
      return res.status(400).json({ error: 'Conversation has no associated user' });
    }

    const convId = level === 'conversation' ? conversation.id : null;
    await contextService.deleteContext(conversation.userId, namespace, convId);

    console.log(`✅ Deleted context for ${conversationId}, namespace=${namespace}, level=${level}`);
    res.json({
      success: true,
      namespace,
      level
    });
  } catch (err) {
    console.error('❌ Error deleting context:', err.message);
    res.status(500).json({ error: 'Error deleting context: ' + err.message });
  }
});

app.post('/api/finance-assistant', async (req, res) => {
  const { message, conversationId, userId, agentName } = req.body;

  if (!message || !conversationId) {
    return res.status(400).json({ error: 'Missing message or conversationId' });
  }

  try {
    // Default to Aspect if no agent name specified (for backward compatibility)
    const agentNameToUse = agentName || 'Aspect';

    // Get agent configuration from database
    const agent = await conversationService.getAgentByName(agentNameToUse);

    // Save user message to database
    await conversationService.saveUserMessage(
      conversationId,
      agentNameToUse,
      message,
      userId || null
    );

    // Build agent config from config JSON (includes promptId, vectorStoreId, etc.)
    const agentConfig = agent.config || {};

    // Get AI response with agent-specific config
    const result = await llmService.sendMessage(message, conversationId, agentConfig);

    // Save assistant response to database
    await conversationService.saveAssistantMessage(conversationId, result.reply);

    // Return reply and function call info
    res.json({
      reply: result.reply,
      functionCalls: result.functionCalls || []
    });
  } catch (err) {
    console.error('❌ Error:', err.message);
    res.status(500).json({ error: 'Error handling message: ' + err.message });
  }
});

// ========== PROFILER: Async with 5-second debounce ==========

// Debounce state per conversation
const profilerDebounce = new Map(); // conversationId → { timer, resolve, params }
const profilerLastRun = new Map();  // conversationId → timestamp of last profiler completion

const PROFILER_DEBOUNCE_MS = 5000;

/**
 * Schedule the profiler with smart debounce:
 * - If 5+ seconds since last profiler run → fire immediately
 * - Otherwise → debounce (wait 5s of silence)
 */
function scheduleProfiler(params) {
  const { conversationId } = params;
  const existing = profilerDebounce.get(conversationId);

  // Cancel previous timer
  if (existing) {
    clearTimeout(existing.timer);
    existing.resolve();
  }

  const lastRun = profilerLastRun.get(conversationId) || 0;
  const elapsed = Date.now() - lastRun;
  const fireImmediately = elapsed >= PROFILER_DEBOUNCE_MS;

  const runProfiler = async (resolve) => {
    profilerDebounce.delete(conversationId);
    try {
      await runProfilerAsync(params);
    } catch (e) {
      console.error('❌ [Profiler] Scheduled run error:', e.message);
    }
    profilerLastRun.set(conversationId, Date.now());
    resolve();
  };

  return new Promise((resolve) => {
    if (fireImmediately) {
      // Enough time passed — run now
      runProfiler(resolve);
    } else {
      // Recent run — wait for silence
      const timer = setTimeout(() => runProfiler(resolve), PROFILER_DEBOUNCE_MS);
      profilerDebounce.set(conversationId, { timer, resolve, params });
    }
  });
}

/**
 * Resolve the profiler config for an agent.
 * Looks for a profiler.config.js file in the agent's folder.
 * Returns null if agent has no profiler configured.
 */
function resolveProfilerConfig(agentName) {
  const agentsDir = path.join(__dirname, 'agents');
  const candidates = [
    agentName,
    agentName.toLowerCase(),
    agentName.toLowerCase().replace(/[\s.]+/g, '-'),
    agentName.toLowerCase().replace(/[\s.]+/g, '-').replace(/-+$/, ''),
    agentName.toLowerCase().replace(/[\s.\d]+/g, '').trim(),
    agentName.toLowerCase().split(/[\s.]/)[0],
  ];
  const unique = [...new Set(candidates)];

  for (const candidate of unique) {
    const configPath = path.join(agentsDir, candidate, 'profiler.config.js');
    try {
      if (require('fs').existsSync(configPath)) {
        // Clear require cache so edits take effect without restart
        delete require.cache[require.resolve(configPath)];
        return require(configPath);
      }
    } catch { /* skip */ }
  }
  return null;
}

/**
 * Map current crew member to a process status string for the profiler.
 * Drives the recommendations cluster scenario branching.
 */
function resolveProcessStatus(currentCrewMember) {
  if (!currentCrewMember) return 'in_progress';
  if (currentCrewMember === 'review-finalize') return 'completed';
  return 'in_progress';
}

const PROFILE_DEPTH_LABELS = [
  { maxPercent: 25, label: 'פרופיל בסיסי' },
  { maxPercent: 50, label: 'פרופיל פונקציונאלי' },
  { maxPercent: 75, label: 'פרופיל תובנות מוכן' },
  { maxPercent: 100, label: 'פרופיל פרסונליזציה מלא' },
];

/**
 * Compute cluster depths, overall depth, overall confidence, and tier label
 * from a profile result + schema. Used by both the async profiler trigger and
 * the manual run endpoint.
 *
 * @param {Object} result - The merged profile data
 * @param {Object} schema - { clusterId: [fieldKey, ...] }
 * @returns {{ clusterScores, overallDepth, overallConfidence, profileTier }}
 */
function computeProfileScores(result, schema) {
  let totalFields = 0, totalFilled = 0, totalConfidence = 0, filledCount = 0;
  const clusterScores = {};

  for (const [clusterId, schemaFields] of Object.entries(schema || {})) {
    const total = schemaFields.length;
    const clusterData = result[clusterId];
    let filled = 0;

    if (clusterData && typeof clusterData === 'object') {
      for (const fieldKey of schemaFields) {
        const f = clusterData[fieldKey];
        if (f && typeof f === 'object' && f.value != null) {
          filled++;
          totalConfidence += f.confidence || 0;
          filledCount++;
        }
      }
    }

    // account_progress depth = value of completion_percentage field, not filled/total
    let depth;
    if (clusterId === 'account_progress' && clusterData?.completion_percentage?.value != null) {
      const raw = String(clusterData.completion_percentage.value).match(/\d+/);
      depth = raw ? Math.min(100, Math.max(0, parseInt(raw[0], 10))) : 0;
    } else {
      depth = total > 0 ? Math.round((filled / total) * 100) : 0;
    }
    clusterScores[clusterId] = { depth };

    totalFields += total;
    totalFilled += filled;
  }

  const overallDepth = totalFields > 0 ? Math.round((totalFilled / totalFields) * 100) : 0;
  const overallConfidence = filledCount > 0 ? Math.round(totalConfidence / filledCount) : 0;
  const profileTier = overallDepth < 15
    ? ''
    : (PROFILE_DEPTH_LABELS.find(l => overallDepth <= l.maxPercent) || PROFILE_DEPTH_LABELS[PROFILE_DEPTH_LABELS.length - 1])?.label || '';

  return { clusterScores, overallDepth, overallConfidence, profileTier };
}

/**
 * Run the profiler async — fire and forget.
 * Never blocks the conversation, never throws to the caller.
 *
 * @param {Object} params
 * @param {string} params.agentName
 * @param {string} params.conversationId - External conversation ID
 * @param {string|null} params.userId
 * @param {string} params.message - Latest user message
 * @param {Function} params.sendSSE - SSE push function
 */
async function runProfilerAsync({ agentName, conversationId, userId, message, sendSSE, freshStart = false }) {
  try {
    // 1. Resolve profiler config for this agent
    const profilerConfig = resolveProfilerConfig(agentName);
    if (!profilerConfig || !profilerConfig.prompt) {
      return; // Agent has no profiler — skip silently
    }

    // 2. Get conversation internal data
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    if (!conversation) return;

    const dbUserId = conversation.userId;
    if (!dbUserId) return;

    // 3. Load conversation history (last N messages)
    const history = await conversationService.getConversationHistory(conversationId, 20);
    const conversationHistory = history.map(m => ({
      role: m.role,
      content: m.content,
    }));

    // 4. Load collected fields (from crew field extraction — captures data beyond history window)
    const collectedFields = await agentContextService.getCollectedFields(conversationId);

    // 5. Load existing profile — conversation-level first, fallback to user-level (or start fresh)
    const existingProfile = freshStart ? {} : (
      await contextService.getContext(dbUserId, 'profile_data', conversation.id) ||
      await contextService.getContext(dbUserId, 'profile_data') ||
      {}
    );

    // 5. Resolve profiler prompt and model (runtime override > DB override > agent code)
    await loadProfilerOverrideFromDB(agentName);
    const overrides = profilerOverrides.get(agentName) || {};
    const profilerPrompt = overrides.prompt || profilerConfig.prompt;
    const profilerModel = overrides.model || profilerConfig.model || 'claude-sonnet-4-6';
    const profilerMaxTokens = profilerConfig.maxTokens || 4096;

    // 6. Run the profiler LLM — returns only changed fields (delta)
    const processStatus = resolveProcessStatus(conversation.currentCrewMember);
    const profilerStart = Date.now();
    const delta = await profilerAgent.run(
      { profilerPrompt, conversationHistory, collectedFields, existingProfile, processStatus },
      { model: profilerModel, maxTokens: profilerMaxTokens, agentName, conversationId, userId: dbUserId }
    );
    const profilerDurationSec = ((Date.now() - profilerStart) / 1000).toFixed(1);

    // Always send raw response for debug visibility (includes timing)
    sendSSE({ type: 'profiler_raw', data: delta, durationSec: profilerDurationSec, model: profilerModel });

    if (delta._error) {
      console.error(`   📊 [Profiler] LLM error for ${agentName}: ${delta._message}`);
      return;
    }

    // 7. Merge delta into existing profile
    const result = { ...existingProfile };
    for (const [clusterId, clusterData] of Object.entries(delta)) {
      if (clusterId.startsWith('_')) continue;
      if (typeof clusterData !== 'object' || clusterData === null) continue;
      if (clusterId === 'summary') {
        result.summary = clusterData; // Summary always fully replaces
        continue;
      }
      if (!result[clusterId]) result[clusterId] = {};
      for (const [fieldKey, fieldData] of Object.entries(clusterData)) {
        if (fieldKey.startsWith('_')) continue;
        result[clusterId][fieldKey] = fieldData; // Override field with new data
      }
    }

    // 8. Strip low-confidence fields — prevents over-inference
    const confidenceThreshold = overrides.confidenceThreshold ?? 70;
    for (const [clusterId, clusterData] of Object.entries(result)) {
      if (clusterId === 'summary' || clusterId.startsWith('_')) continue;
      if (typeof clusterData !== 'object' || clusterData === null) continue;
      for (const [, fieldData] of Object.entries(clusterData)) {
        if (fieldData && typeof fieldData === 'object' && 'confidence' in fieldData) {
          if (fieldData.confidence < confidenceThreshold) {
            fieldData._filtered = true;
            fieldData.value = null;
          }
        }
      }
    }

    // 9. Save merged profile — conversation-level + user-level
    await contextService.saveContext(dbUserId, 'profile_data', result, conversation.id);
    await contextService.saveContext(dbUserId, 'profile_data', result);

    // 8. Compute scores from the profile for the UI
    const { clusterScores, overallDepth, overallConfidence, profileTier } =
      computeProfileScores(result, profilerConfig.schema || {});

    // 9. Push profile_update SSE event — the full profile + computed scores
    sendSSE({
      type: 'profile_update',
      data: {
        clusters: result,
        clusterScores,
        summary: result.summary || null,
        overallDepth,
        overallConfidence,
        profileTier,
        confidenceThreshold,
      }
    });

    console.log(`   📊 [Profiler] Updated profile for ${agentName}: ${overallDepth}% depth, ${filledCount} fields filled`);
  } catch (error) {
    console.error(`   ❌ [Profiler] Error for ${agentName}:`, error.message);
    // Never propagate — profiler errors must not affect the conversation
  }
}

// Generic "something went wrong" text shown to the user when streaming fails,
// localized to the language of the client that sent the request. Falls back
// to Hebrew for callers that don't send a language (e.g. WhatsApp bridge).
const STREAM_ERROR_TEXT = {
  he: 'סליחה, יש אצלי עומס זמני... כדאי לנסות לשלוח שוב בעוד רגע.',
  en: "Sorry, I'm experiencing a temporary overload... please try sending again in a moment.",
  es: 'Lo siento, tengo una sobrecarga temporal... intenta enviar de nuevo en un momento.',
};

// Streaming endpoint
app.post('/api/finance-assistant/stream', async (req, res) => {
  const { message, conversationId, userId, agentName, language, overrideCrewMember, debug, promptOverrides, modelOverrides, fallbackOverrides, personaOverride, kbOverrides, thinkingPromptOverrides, thinkingModelOverrides, thinkerDisabled, temperatureOverrides, topKOverrides, profilerFreshStart, profilerEnabled, restrictedMode } = req.body;

  if (!message || !conversationId) {
    return res.status(400).json({ error: 'Missing message or conversationId' });
  }

  let sendSSE = null; // defined here so catch block can access it
  let agent = null;
  let currentCrewName = null; // defined here (not inside the try) so the catch block can access it
  const agentNameToUse = agentName || 'Aspect';

  try {
    // Get agent configuration from database
    agent = await conversationService.getAgentByName(agentNameToUse);

    // Set headers for Server-Sent Events (SSE)
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable buffering for nginx/proxy
    res.setHeader('Content-Encoding', 'identity'); // Disable compression
    res.setHeader('Transfer-Encoding', 'chunked'); // Force chunked encoding

    // Send initial comment to establish connection IMMEDIATELY
    res.write(':ok\n\n');
    if (res.flush) res.flush();

    // Helper to send SSE data
    sendSSE = (data) => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
      res.flush && res.flush();
    };

    // Start thinking context with SSE callback
    thinkingService.startContext(conversationId, null, sendSSE);

    // Add "Message received" thinking step
    thinkingService.addMessageReceivedStep(conversationId, message);

    // Attached files (task #100): their digests ride inside the user message,
    // between markers, both into this turn and into the saved history — so
    // every crew of every agent sees the file now and in later turns, with no
    // per-crew code. The client renders the marked block as a file chip.
    const chatAttachments = require('./chat-attachments/services/chat-attachments.service');
    const turnMessage = Array.isArray(req.body.attachments) && req.body.attachments.length > 0
      ? await chatAttachments.composeMessage(message, req.body.attachments, conversationId)
      : message;
    // With a spreadsheet attached anywhere in this conversation, every data
    // result gets the table viewer — that is where "download in the file's
    // format" lives — even one small enough to be printed inline.
    const hasTemplateFile = await chatAttachments.conversationHasSpreadsheet(conversationId).catch(() => false);

    // Save user message to database
    const { message: userMsg } = await conversationService.saveUserMessage(
      conversationId,
      agentNameToUse,
      turnMessage,
      userId || null
    );
    // Send user message ID to client so it can be deleted later
    sendSSE({ type: 'user_message_saved', messageId: userMsg.id });

    // Schedule profiler — only runs when explicitly enabled (profiler is expensive)
    const profilerPromise = profilerEnabled
      ? scheduleProfiler({ agentName: agentNameToUse, conversationId, userId, message, sendSSE, freshStart: !!profilerFreshStart })
      : Promise.resolve();

    // Build agent config from config JSON (includes promptId, vectorStoreId, etc.)
    const agentConfig = agent.config || {};

    // Check if agent has crew members
    const hasCrew = await crewService.hasCrew(agentNameToUse);

    let fullReply = '';
    let modelUsedData = null; // Tracks which model actually responded (primary or fallback)
    let streamUsageData = null; // Tracks token usage from streaming response
    // Every SQL query actually run this turn (data-query tool calls), so it
    // can be persisted on the assistant message and shown to an admin
    // reviewing a "Reject answer" report. Previously this only survived in
    // the live SSE stream to whichever browser was open, and — for a
    // data_table step — only when the result was big enough to need the
    // row-viewer popup; a normal-sized answer's SQL was unrecoverable the
    // moment the response finished (2026-08-27).
    const capturedSqlQueries = [];

    if (hasCrew) {
      // ========== CREW-BASED ROUTING ==========
      console.log(`🎭 Agent ${agentNameToUse} has crew members, using dispatcher`);

      // Debug: log received overrides from client
      if (debug) {
        console.log(`📥 [DEBUG] Received from client:`);
        console.log(`   promptOverrides:`, promptOverrides || '(none)');
        console.log(`   modelOverrides:`, modelOverrides || '(none)');
      }

      // Get current crew info and send to client
      const crewInfo = await dispatcherService.getCrewInfo(agentNameToUse, conversationId, overrideCrewMember);
      let currentCrewDisplayName = null;
      if (crewInfo) {
        currentCrewName = crewInfo.name;
        currentCrewDisplayName = crewInfo.displayName;
        sendSSE({ type: 'crew_info', crew: crewInfo });
        thinkingService.addStep(conversationId, 'crew_routing', `Routing to: ${crewInfo.displayName}`);
      }


      // Track if a pre-transfer transition happened during dispatch
      let inlineTransition = null;

      // Dispatch through crew system
      for await (const chunk of dispatcherService.dispatch({
        message: turnMessage,
        conversationId,
        agentName: agentNameToUse,
        overrideCrewMember,
        agentConfig,
        debug,
        promptOverrides: promptOverrides || {},
        modelOverrides: modelOverrides || {},
        fallbackOverrides: fallbackOverrides || {},
        personaOverride: personaOverride || undefined,
        kbOverrides: kbOverrides || {},
        thinkingPromptOverrides: thinkingPromptOverrides || {},
        thinkingModelOverrides: thinkingModelOverrides || {},
        thinkerDisabled: thinkerDisabled || {},
        temperatureOverrides: temperatureOverrides || {},
        topKOverrides: topKOverrides || {},
        agentId: agent?.id || null,
        restrictedMode: !!restrictedMode,
        // Aspect Modules scoped chat (Smart Tune) — inert unless a live
        // module's scope validates it; see module-tools.service.attachTo.
        moduleScope: req.body.moduleScope || null
      })) {
        // Check if chunk is a function call event (object) or text (string)
        if (typeof chunk === 'object' && chunk.type) {
          // Handle function call - add thinking step
          if (chunk.type === 'function_call') {
            const funcName = chunk.name.replace(/^call_/, '');
            let description = `Calling function: ${funcName}`;

            if (funcName === 'report_symptom' && chunk.params?.symptom_name) {
              description = `Tracked symptom: "${chunk.params.symptom_name}"`;
            }

            thinkingService.addFunctionCallStep(conversationId, funcName, chunk.params, description);
          }

          // Handle function result with description - add as thinking step
          if (chunk.type === 'function_result' && chunk.result?.description) {
            thinkingService.addProcessingStep(conversationId, chunk.result.description);
          }

          // Capture the SQL regardless of result size (see capturedSqlQueries
          // declaration above) — independent of the data_table step below,
          // which only fires for big, viewer-worthy results.
          if (chunk.type === 'function_result' && chunk.result?.sql) {
            capturedSqlQueries.push(chunk.result.sql);
          }

          // Surface the COMPLETE structured query result as a 'data_table' step
          // so the UI can show a paginated viewer + Excel export over every
          // row — not just the ≤20-row preview the model writes in text (or
          // even sees: `chunk.result.data` is capped for the model's context by
          // llm.openai.js#stripInternalFields, but `_fullData` on this SAME raw
          // event object is untouched, since that stripping only happens later
          // when the result is JSON.stringified for the model's tool output).
          // Only created when bigger than the chat preview — small results are
          // shown in full in the chat text itself, no popup needed for those.
          //
          // IMPORTANT: never put the actual row array in this step's metadata.
          // addStep() fires sendCallback() synchronously, i.e. it writes this
          // payload straight onto the live SSE response. For large tables
          // (100k+ rows) that single chunk is big enough that Cloud Run/GFE
          // truncates the response (observed in prod logs: "Response size was
          // too large" / "Truncated response body... implies the request timed
          // out or the app exited before the response was finished"), which
          // kills the whole turn — the client gets a 500 and an empty reply.
          // Only sql/schema/columns go out live; the popup always re-fetches
          // the rows on demand via POST /api/data-query/rerun (same path
          // already used for reopened historical conversations), so this is a
          // small, constant-size event regardless of row count.
          if (chunk.type === 'function_result' && Array.isArray(chunk.result?._fullData) && chunk.result._fullData.length > 0) {
            const r = chunk.result;
            const rowCount = r.rowCount ?? r._fullData.length;
            const hasViewer = hasTemplateFile || (r.hasViewer ?? (rowCount > tableFormatService.PREVIEW_ROW_LIMIT));
            if (hasViewer) {
              const displayColumns = r.displayColumns?.length
                ? r.displayColumns
                : tableFormatService.buildDisplayColumns(r.columns, r._fullData, tableFormatService.isHebrewText(r.tableTitle) || tableFormatService.isHebrewText(r.question), r.schema);
              thinkingService.addStep(
                conversationId,
                'data_table',
                'Data table: ' + rowCount + ' rows',
                // Signed: the viewer / Excel / fill re-run only a query this server generated.
                await querySignature.signStep({ columns: r.columns, displayColumns, rowCount, sql: r.sql, question: r.question, title: r.tableTitle, schema: r.schema, ...(r.fileQuery ? { fileQuery: r.fileQuery } : {}) })
              );
            }
          }

          // Aspect Modules: a scoped tool's result may carry a chat-ACTION
          // envelope (e.g. Smart Tune's previewed group move). Forwarded as a
          // persisted step so the card renders live AND on history reload.
          // Generic on purpose — any module, any action kind; the client keeps
          // a kind→renderer registry and ignores kinds it does not know. The
          // strict gate is upstream: only scope tools produce these, and scope
          // tools only attach on a validated scoped turn (module-tools.service),
          // so a plain conversation can never grow an action card.
          if (chunk.type === 'function_result' && chunk.result?._chatAction
              && typeof chunk.result._chatAction === 'object' && chunk.result._chatAction.kind) {
            thinkingService.addStep(
              conversationId,
              'chat_action',
              `Prepared action: ${chunk.result._chatAction.kind}`,
              chunk.result._chatAction
            );
          }

          // Handle file search results - show which KB files were referenced
          if (chunk.type === 'file_search_results' && chunk.files?.length > 0) {
            const topFiles = chunk.files.slice(0, 3);
            const summary = topFiles.map(f => f.name.length > 30 ? f.name.substring(0, 27) + '...' : f.name).join(', ');
            const suffix = chunk.files.length > 3 ? ` (+${chunk.files.length - 3} more)` : '';
            thinkingService.addStep(
              conversationId,
              'file_search',
              `Found files in KB: ${summary}${suffix}`,
              { files: chunk.files }
            );
          }

          // Handle field extraction events from micro-agent
          if (chunk.type === 'field_extracted') {
            thinkingService.addStep(
              conversationId,
              'field_extracted',
              `Extracted field: ${chunk.field} = ${chunk.value}`,
              { field: chunk.field, value: chunk.value }
            );
          }

          // Handle prompt notes injection (debug mode only)
          if (chunk.type === 'debug_prompt_notes') {
            thinkingService.addStep(
              conversationId,
              'prompt_notes',
              chunk.data.notes
            );
          }

          // Handle thinking advisor start — show indicator while thinker processes
          if (chunk.type === 'thinking_advisor_start') {
            thinkingService.addStep(
              conversationId,
              'thinking_advisor',
              'Analyzing the conversation...'
            );
          }

          // Handle thinking advisor events
          if (chunk.type === 'thinking_advisor' && chunk.advice) {
            // Generic: thinker provides _thinkingDescription to control the step text
            const description = chunk.advice._thinkingDescription || 'Advisor: Analysis complete';
            thinkingService.addStep(
              conversationId,
              'thinking_advisor',
              description,
              chunk.advice
            );
          }

          // Handle model_used event — capture which model actually responded
          if (chunk.type === 'model_used') {
            modelUsedData = { model: chunk.model, modelUsed: chunk.modelUsed, fallbackUsed: chunk.fallbackUsed };
            if (chunk.fallbackUsed) {
              console.log(`🔀 Fallback model used for crew response: ${chunk.modelUsed} (primary: ${chunk.model})`);
            }
            // Forward to client so debug panel can show it
            sendSSE(chunk);
            // Don't fall through to the generic sendSSE below
            continue; // eslint-disable-line no-continue
          }

          // Handle usage event from streaming providers — store for logging after model_used
          if (chunk.type === 'usage') {
            streamUsageData = { inputTokens: chunk.inputTokens || 0, outputTokens: chunk.outputTokens || 0, durationMs: chunk.durationMs || null };
            continue;
          }

          // Handle inline crew transition (pre-transfer from dispatcher)
          if (chunk.type === 'crew_transition' && chunk.transition) {
            // Save the first crew's message before transitioning
            // This ensures the second crew can see it in conversation history
            if (fullReply) {
              const firstCrewMetadata = {
                crewMember: currentCrewDisplayName || currentCrewName,
                transitionTo: chunk.transition.to,
                transitionReason: chunk.transition.reason
              };
              const firstMessage = await conversationService.saveAssistantMessage(
                conversationId,
                fullReply,
                firstCrewMetadata
              );
              thinkingService.setMessageId(conversationId, firstMessage.id);
              sendSSE({ type: 'message_saved', messageId: firstMessage.id });

              // Start a new thinking context for the second crew (without SSE callback)
              await thinkingService.endContext(conversationId);
              thinkingService.startContext(conversationId);
            } else {
              // For early pre-transfer, clear the SSE callback to prevent addStep from auto-sending
              thinkingService.setSendCallback(conversationId, null);
            }

            inlineTransition = chunk.transition;

            // Reset fullReply - target crew's response will follow
            fullReply = '';
          }

          // Handle updated crew info (after pre-transfer transition)
          if (chunk.type === 'crew_info' && chunk.crew) {
            currentCrewName = chunk.crew.name;
            currentCrewDisplayName = chunk.crew.displayName;
          }

          // Send the chunk FIRST (including crew_info which triggers CREW_TRANSITION)
          sendSSE(chunk);

          // If there's a pending transition, add and send thinking step AFTER crew_info
          // This ensures it arrives AFTER client processes CREW_TRANSITION
          if (chunk.type === 'crew_info' && inlineTransition) {
            const transitionDescription = `Transitioning to: ${currentCrewDisplayName} - ${inlineTransition.reason}`;

            // Add to DB (callback was cleared earlier, so this won't auto-send)
            thinkingService.addStep(
              conversationId,
              'crew_transition',
              transitionDescription,
              inlineTransition
            );

            // Send via SSE manually
            sendSSE({
              type: 'thinking_step',
              step: {
                stepType: 'crew_transition',
                description: transitionDescription,
                stepOrder: 0,
                metadata: inlineTransition
              }
            });

            // Set the SSE callback for subsequent thinking steps from second crew
            thinkingService.setSendCallback(conversationId, sendSSE);

            // Clear inlineTransition after sending to prevent duplicate sends
            inlineTransition = null;
          }
        } else {
          fullReply += chunk;
          sendSSE({ chunk });
        }
      }

      // Handle post-response (check for transitions) - skip if pre-transfer already happened
      let transition = inlineTransition;
      if (!inlineTransition) {
        transition = await dispatcherService.handlePostResponse({
          agentName: agentNameToUse,
          conversationId,
          message,
          response: fullReply,
          currentCrewName
        });

        // Send transition info to client if transition occurred (handlePostResponse path)
        if (transition) {
          const transitionDescription = `Transitioning to: ${transition.to} - ${transition.reason}`;

          // Clear callback to prevent addStep from auto-sending (we'll send manually)
          thinkingService.setSendCallback(conversationId, null);

          // Add thinking step to DB (won't auto-send because callback is cleared)
          thinkingService.addStep(
            conversationId,
            'crew_transition',
            transitionDescription,
            transition
          );

          // Send crew_transition event FIRST so client creates the new message
          sendSSE({ type: 'crew_transition', transition });

          // Then send thinking_step event so it attaches to the new message
          sendSSE({
            type: 'thinking_step',
            step: {
              stepType: 'crew_transition',
              description: transitionDescription,
              stepOrder: 0,
              metadata: transition
            }
          });

          // Restore callback for any subsequent events
          thinkingService.setSendCallback(conversationId, sendSSE);
        }
      }

      // Save assistant response with crew metadata
      if (fullReply) {
        const messageMetadata = {
          crewMember: currentCrewDisplayName || currentCrewName,
          ...(transition && {
            transitionTo: transition.to,
            transitionReason: transition.reason
          }),
          ...(modelUsedData && {
            model: modelUsedData.model,
            modelUsed: modelUsedData.modelUsed,
            fallbackUsed: modelUsedData.fallbackUsed
          }),
          // Every SQL query run this turn — visible to an admin reviewing a
          // "Reject answer" report (see capturedSqlQueries declaration above).
          ...(capturedSqlQueries.length > 0 && { sqlQueries: capturedSqlQueries })
        };

        const assistantMessage = await conversationService.saveAssistantMessage(
          conversationId,
          fullReply,
          messageMetadata
        );
        thinkingService.setMessageId(conversationId, assistantMessage.id);
        // Send message_saved event so client can get dbId for feedback
        sendSSE({ type: 'message_saved', messageId: assistantMessage.id });
      }

    } else {
      // ========== LEGACY NON-CREW ROUTING ==========
      const legacyUseKB = !!agentConfig.vectorStoreId;

      // Stream the response and accumulate full reply with agent-specific config
      for await (const chunk of llmService.sendMessageStream(turnMessage, conversationId, legacyUseKB, agentConfig)) {
        // Check if chunk is a function call event (object) or text (string)
        if (typeof chunk === 'object' && chunk.type) {
          // Handle function call - add thinking step
          if (chunk.type === 'function_call') {
            const funcName = chunk.name.replace(/^call_/, '');
            let description = `Calling function: ${funcName}`;

            // Custom descriptions for known functions
            if (funcName === 'report_symptom' && chunk.params?.symptom_name) {
              description = `Tracked symptom: "${chunk.params.symptom_name}"`;
            }

            thinkingService.addFunctionCallStep(
              conversationId,
              funcName,
              chunk.params,
              description
            );
          }

          // Handle function result with description - add as thinking step
          if (chunk.type === 'function_result' && chunk.result?.description) {
            thinkingService.addProcessingStep(conversationId, chunk.result.description);
          }

          // Surface the COMPLETE structured query result as a 'data_table' step
          // so the UI can show a paginated viewer + Excel export over every
          // row — not just the ≤20-row preview the model writes in text (or
          // even sees: `chunk.result.data` is capped for the model's context by
          // llm.openai.js#stripInternalFields, but `_fullData` on this SAME raw
          // event object is untouched, since that stripping only happens later
          // when the result is JSON.stringified for the model's tool output).
          // Only created when bigger than the chat preview — small results are
          // shown in full in the chat text itself, no popup needed for those.
          if (chunk.type === 'function_result' && Array.isArray(chunk.result?._fullData) && chunk.result._fullData.length > 0) {
            const r = chunk.result;
            const rowCount = r.rowCount ?? r._fullData.length;
            const hasViewer = hasTemplateFile || (r.hasViewer ?? (rowCount > tableFormatService.PREVIEW_ROW_LIMIT));
            if (hasViewer) {
              const displayColumns = r.displayColumns?.length
                ? r.displayColumns
                : tableFormatService.buildDisplayColumns(r.columns, r._fullData, tableFormatService.isHebrewText(r.tableTitle) || tableFormatService.isHebrewText(r.question), r.schema);
              thinkingService.addStep(
                conversationId,
                'data_table',
                'Data table: ' + rowCount + ' rows',
                // Signed: the viewer / Excel / fill re-run only a query this server generated.
                await querySignature.signStep({ columns: r.columns, displayColumns, rowCount, sql: r.sql, question: r.question, title: r.tableTitle, schema: r.schema, ...(r.fileQuery ? { fileQuery: r.fileQuery } : {}) })
              );
            }
          }

          // Send function call events as special SSE messages
          sendSSE(chunk);
        } else {
          // Text chunk - accumulate and send
          fullReply += chunk;
          sendSSE({ chunk });
        }
      }

      // Save assistant response to database first, then save thinking steps with its ID
      if (fullReply) {
        const assistantMessage = await conversationService.saveAssistantMessage(conversationId, fullReply);
        // Update thinking context with assistant message ID before saving
        thinkingService.setMessageId(conversationId, assistantMessage.id);
        // Send message_saved event so client can get dbId for feedback
        sendSSE({ type: 'message_saved', messageId: assistantMessage.id });
      }
    }

    // End thinking context and save to database
    await thinkingService.endContext(conversationId);

    // Log streaming usage if captured
    if (streamUsageData) {
      const streamModel = modelUsedData?.modelUsed || modelUsedData?.model || 'unknown';
      const { logUsage } = require('./services/usageLogger');
      logUsage({
        process: 'conversation',
        model: streamModel,
        inputTokens: streamUsageData.inputTokens,
        outputTokens: streamUsageData.outputTokens,
        durationMs: streamUsageData.durationMs || null,
        agentName: agentNameToUse,
        crewMember: currentCrewName,
        conversationId,
        userId: userId || null,
      });
    }

    // Forward response to WhatsApp if user is a linked WhatsApp user
    if (fullReply && userId && userId.startsWith('wa_')) {
      const phone = userId.substring(3); // Remove 'wa_' prefix
      whatsappService.splitAndSend(phone, fullReply)
        .then(() => console.log(`📲 Forwarded web response to WhatsApp: ${phone}`))
        .catch(err => console.error(`❌ Failed to forward to WhatsApp: ${err.message}`));
    }

    // Send done signal — unblocks the client chat immediately
    res.write('data: [DONE]\n\n');
    res.flush && res.flush();

    // Wait for profiler to finish (its SSE events arrive after [DONE] but client keeps reading)
    if (profilerPromise) {
      await profilerPromise;
    }

    // Final close signal
    res.write('data: [STREAM_END]\n\n');
    res.flush && res.flush();
    res.end();
  } catch (err) {
    console.error('❌ Streaming Error:', err.message);
    // Clean up thinking context on error
    if (thinkingService.hasActiveContext(conversationId)) {
      await thinkingService.endContext(conversationId);
    }

    // Notify contact person if configured for this agent
    if (agent?.contactEmail) {
      const emails = agent.contactEmail.split(',').map(e => e.trim()).filter(Boolean);
      sendAgentErrorEmail({ agentName: agentNameToUse, contactEmails: emails, errorMessage: err.message, conversationId })
        .catch(mailErr => console.error('❌ Failed to send error email:', mailErr.message));
    }

    const errorText = STREAM_ERROR_TEXT[language] || STREAM_ERROR_TEXT.he;

    const midStream = err.textYielded === true; // error after partial text was already sent

    if (sendSSE) {
      // SSE connection is open — send friendly error to client
      try {
        if (midStream) {
          // Case 2: partial text already at client — tell client to replace the bubble
          sendSSE({ type: 'replace_message', text: errorText });
        } else {
          // Case 1: nothing sent yet — stream error text as a normal assistant message
          sendSSE({ chunk: errorText });
        }
        // Save error text as assistant message in DB
        const errMsg = await conversationService.saveAssistantMessage(conversationId, errorText, {
          crewMember: currentCrewName,
          isError: true,
        });
        sendSSE({ type: 'message_saved', messageId: errMsg.id });
      } catch (saveErr) {
        console.error('❌ Failed to save error message:', saveErr.message);
      }
      res.write('data: [DONE]\n\n');
      res.write('data: [STREAM_END]\n\n');
      res.flush && res.flush();
    } else {
      // SSE not yet open — respond with plain HTTP error
      if (!res.headersSent) {
        res.status(500).json({ error: err.message });
        return;
      }
    }
    res.end();
  }
});

// ========== NON-STREAMING CHAT (one turn, JSON response) ==========
// Server-side scripts (test runner, CI, etc.) call this to drive the agent
// like a robot client without consuming SSE. Same DB writes as /stream — just buffered.
const { runChatTurn } = require('./services/chat-turn.service');

app.post('/api/finance-assistant/turn', async (req, res) => {
  const { message, conversationId } = req.body || {};
  if (!message || !conversationId) {
    return res.status(400).json({ error: 'Missing message or conversationId' });
  }

  try {
    const result = await runChatTurn(req.body);
    return res.json(result);
  } catch (err) {
    console.error('❌ /turn error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ========== WHATSAPP WEBHOOK ENDPOINTS ==========

// Webhook verification (Meta sends GET to verify endpoint)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log('✅ WhatsApp webhook verified');
    return res.status(200).send(challenge);
  }

  console.warn('⚠️ WhatsApp webhook verification failed');
  res.sendStatus(403);
});

// Webhook message receiver (Meta sends POST with incoming messages)
app.post('/webhook', (req, res) => {
  // Always respond 200 immediately — Meta requires this
  res.sendStatus(200);

  try {
    const entry = req.body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;

    // Skip status updates (delivery receipts, read receipts)
    if (!value?.messages) return;

    // Validate WABA ID
    if (entry?.id !== process.env.WHATSAPP_WABA_ID) {
      console.warn('⚠️ Ignoring message from unknown WABA:', entry?.id);
      return;
    }

    const message = value.messages[0];
    const phone = message.from;

    // Handle text messages
    if (message.type === 'text' && message.text?.body) {
      const text = message.text.body;
      console.log(`📩 WhatsApp incoming from ${phone}: "${text.substring(0, 80)}"`);

      handleIncomingMessage(phone, text, message.id)
        .catch(err => console.error('❌ WhatsApp bridge error:', err.message));
    } else {
      console.log(`ℹ️ Ignoring non-text WhatsApp message type: ${message.type} from ${phone}`);
    }
  } catch (err) {
    console.error('❌ WhatsApp webhook parse error:', err.message);
  }
});

// ========== TWILIO WHATSAPP WEBHOOK ENDPOINTS ==========

// Twilio sends POST with form-encoded body when a message arrives.
// Fields: From (e.g. "whatsapp:+972559880607"), Body, MessageSid
app.post('/webhook/twilio', (req, res) => {
  // Respond with empty TwiML immediately — Twilio requires a fast 200
  res.set('Content-Type', 'text/xml');
  res.status(200).send('<Response></Response>');

  try {
    const from = req.body?.From;  // e.g. "whatsapp:+972559880607"
    const body = req.body?.Body;
    const messageSid = req.body?.MessageSid;

    if (!from || !body) {
      console.warn('[Twilio] Received webhook with missing From or Body');
      return;
    }

    // Normalize: strip "whatsapp:" prefix so bridge gets plain phone number
    const phone = from.replace(/^whatsapp:/, '').replace(/^\+/, '');

    console.log(`[Twilio] Incoming WhatsApp from ${phone}: "${body.substring(0, 80)}"`);

    handleIncomingMessage(phone, body, messageSid)
      .catch(err => console.error('[Twilio] Bridge error:', err.message));
  } catch (err) {
    console.error('[Twilio] Webhook parse error:', err.message);
  }
});

// ========== KNOWLEDGE BASE MANAGEMENT ENDPOINTS ==========

// Create a new knowledge base (providers: array of 'openai' | 'google' | 'anthropic')
app.post('/api/kb/create', async (req, res) => {
  try {
    const { agentName, name, description } = req.body;
    let providers = req.body.providers || ['openai'];
    if (!Array.isArray(providers)) providers = [providers];
    const validProviders = ['openai', 'google', 'anthropic'];
    providers = providers.filter(p => validProviders.includes(p));

    if (!agentName || !name) {
      return res.status(400).json({ error: 'Agent name and KB name are required' });
    }
    if (providers.length === 0) {
      return res.status(400).json({ error: 'At least one provider required (openai, google, anthropic)' });
    }

    const agent = await kbService.getAgentByName(agentName);
    const { vectorStoreId, googleCorpusId } = await kbService.createProviderStores(name, description, providers);
    const kb = await kbService.createKnowledgeBase(
      agent.id, name, description, providers, vectorStoreId, googleCorpusId
    );

    res.json({
      success: true,
      knowledgeBase: _formatKB(kb)
    });
  } catch (err) {
    console.error('❌ Error creating knowledge base:', err.message);
    res.status(500).json({ error: 'Error creating knowledge base: ' + err.message });
  }
});

// List all knowledge bases for an agent
app.get('/api/kb/list/:agentName', async (req, res) => {
  try {
    const { agentName } = req.params;
    const agent = await kbService.getAgentByName(agentName);
    const kbs = await kbService.getKnowledgeBasesByAgent(agent.id);

    res.json({ knowledgeBases: kbs.map(_formatKB) });
  } catch (err) {
    console.error('❌ Error listing knowledge bases:', err.message);
    res.status(500).json({ error: 'Error listing knowledge bases: ' + err.message });
  }
});

// Get files in a knowledge base — served directly from DB (no OpenAI API calls)
app.get('/api/kb/:kbId/files', async (req, res) => {
  try {
    const { kbId } = req.params;
    const dbFiles = await kbService.getFilesByKnowledgeBase(parseInt(kbId));

    const files = dbFiles.map(dbFile => ({
      id: dbFile.id,
      openaiFileId: dbFile.openaiFileId ?? null,
      googleDocumentId: dbFile.googleDocumentId ?? null,
      anthropicFileId: dbFile.anthropicFileId ?? null,
      originalFileUrl: dbFile.originalFileUrl ?? null,
      fileName: dbFile.fileName,
      fileSize: dbFile.fileSize,
      fileType: dbFile.fileType,
      tags: dbFile.metadata?.tags || [],
      status: dbFile.status,
      createdAt: dbFile.createdAt,
      updatedAt: dbFile.updatedAt
    }));

    res.json({ knowledgeBaseId: kbId, files });
  } catch (err) {
    console.error('❌ Error fetching KB files:', err.message);
    res.status(500).json({ error: 'Error fetching KB files: ' + err.message });
  }
});

// Upload file to a knowledge base (routes to correct provider(s) + GCS backup)
app.post('/api/kb/:kbId/upload', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  try {
    const { kbId } = req.params;
    const tags = req.body.tags ? JSON.parse(req.body.tags) : [];
    const { buffer, originalname, mimetype } = req.file;

    console.log(`📤 Uploading file: ${originalname} (${buffer.length} bytes) to KB ${kbId}`);

    const dbFile = await kbService.uploadFile(parseInt(kbId), buffer, originalname, mimetype, tags);

    console.log(`✅ File upload complete - DB ID: ${dbFile.id}`);
    res.json({
      success: true,
      file: {
        id: dbFile.id,
        openaiFileId: dbFile.openaiFileId,
        googleDocumentId: dbFile.googleDocumentId,
        anthropicFileId: dbFile.anthropicFileId,
        fileName: dbFile.fileName,
        fileSize: dbFile.fileSize,
        fileType: dbFile.fileType,
        tags: dbFile.metadata?.tags || [],
        status: dbFile.status
      }
    });
  } catch (err) {
    console.error('❌ Upload Error:', err.message);
    res.status(500).json({ error: 'Error uploading file: ' + err.message });
  }
});

// Download original file from GCS
app.get('/api/kb/:kbId/files/:fileId/download', async (req, res) => {
  try {
    const { kbId, fileId } = req.params;
    const file = await kbService.getFileById(parseInt(fileId));

    if (!file || file.knowledgeBaseId !== parseInt(kbId)) {
      return res.status(404).json({ error: 'File not found' });
    }
    if (!file.originalFileUrl) {
      return res.status(404).json({ error: 'Original file not available for download' });
    }

    console.log(`📥 Downloading KB file: ${file.fileName}`);
    const buffer = await storageService.downloadFile(file.originalFileUrl);

    const mimeMap = {
      pdf: 'application/pdf',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      csv: 'text/csv',
      txt: 'text/plain',
      json: 'application/json',
      md: 'text/markdown',
    };
    const ext = (file.fileType || '').toLowerCase();
    const contentType = mimeMap[ext] || 'application/octet-stream';

    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (err) {
    console.error('❌ Download Error:', err.message);
    res.status(500).json({ error: 'Error downloading file: ' + err.message });
  }
});

// Delete legacy file by openaiFileId (no DB record — file lives only in OpenAI VS)
// Delete entire knowledge base (all files + providers + DB record)
// PATCH /api/kb/:kbId — rename a knowledge base
app.patch('/api/kb/:kbId', async (req, res) => {
  try {
    const { kbId } = req.params;
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Name is required' });
    const { knowledgeBases: kbTable } = require('./db/schema');
    const { eq: eqKb } = require('drizzle-orm');
    const drizzleKb = db.getDrizzle();
    const [kb] = await drizzleKb
      .update(kbTable)
      .set({ name: name.trim(), updatedAt: new Date() })
      .where(eqKb(kbTable.id, parseInt(kbId)))
      .returning();
    if (!kb) return res.status(404).json({ error: 'Knowledge base not found' });
    res.json({ knowledgeBase: _formatKB(kb) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/kb/:kbId', async (req, res) => {
  try {
    const { kbId } = req.params;
    await kbService.deleteKnowledgeBaseWithProviders(parseInt(kbId));
    res.json({ success: true, kbId });
  } catch (err) {
    console.error('❌ Delete KB Error:', err.message);
    res.status(500).json({ error: 'Error deleting knowledge base: ' + err.message });
  }
});

app.delete('/api/kb/:kbId/files/openai/:openaiFileId', async (req, res) => {
  try {
    const { kbId, openaiFileId } = req.params;
    const kb = await kbService.getKnowledgeBaseById(parseInt(kbId));

    if (!kb.vectorStoreId) {
      return res.status(400).json({ error: 'KB has no vector store' });
    }

    await kbService.deleteProviderFile('openai', parseInt(kbId), openaiFileId);

    console.log(`✅ Legacy file deleted from VS: ${openaiFileId}`);
    res.json({ success: true, openaiFileId });
  } catch (err) {
    console.error('❌ Delete Error:', err.message);
    res.status(500).json({ error: 'Error deleting file: ' + err.message });
  }
});

// Delete file from knowledge base (removes from all providers it's on)
app.delete('/api/kb/:kbId/files/:fileId', async (req, res) => {
  try {
    const { kbId, fileId } = req.params;
    const file = await kbService.getFileById(parseInt(fileId));
    if (!file) return res.status(404).json({ error: 'File not found in database' });
    await kbService.deleteFileWithProviders(parseInt(kbId), parseInt(fileId));
    console.log(`✅ File deleted: ${fileId}`);
    res.json({ success: true, fileId });
  } catch (err) {
    console.error('❌ Delete Error:', err.message);
    res.status(500).json({ error: 'Error deleting file: ' + err.message });
  }
});

// Sync KB to another provider (adds a missing provider to an existing KB)
app.post('/api/kb/:kbId/sync', async (req, res) => {
  try {
    const { kbId } = req.params;
    const { targetProvider } = req.body; // 'openai' | 'google' | 'anthropic'

    if (!['openai', 'google', 'anthropic'].includes(targetProvider)) {
      return res.status(400).json({ error: 'targetProvider must be openai, google, or anthropic' });
    }

    const getFileBuffer = async (file) => {
      if (file.originalFileUrl) {
        return storageService.downloadFile(file.originalFileUrl);
      }
      // Try dynamic KB source — file might have been attached from Dynamic KB
      const dynamicKBSvc = require('./services/dynamic-kb.service');
      const { dynamicKBAttachments: dkaTable } = require('./db/schema');
      const { eq: eqDka } = require('drizzle-orm');
      const dbPgDka = require('./services/db.pg');
      const [att] = await dbPgDka.db.select().from(dkaTable).where(eqDka(dkaTable.kbFileId, file.id)).limit(1);
      if (att) {
        const dynFile = await dynamicKBSvc.getFileById(att.dynamicFileId);
        if (dynFile?.gcsPath) return storageService.downloadFile(dynFile.gcsPath);
      }
      return null;
    };

    const result = await kbService.syncToProvider(parseInt(kbId), targetProvider, getFileBuffer);

    res.json({
      success: true,
      syncedCount: result.syncedCount,
      totalFiles: result.totalFiles,
      errors: result.errors?.length > 0 ? result.errors : undefined,
      knowledgeBase: _formatKB(result.knowledgeBase)
    });
  } catch (err) {
    console.error('❌ Sync Error:', err.message);
    res.status(err.statusCode || 500).json({ error: 'Error syncing knowledge base: ' + err.message });
  }
});

// Detach a provider from a KB (removes the store/corpus without deleting files from the other provider)
app.post('/api/kb/:kbId/detach', async (req, res) => {
  try {
    const { kbId } = req.params;
    const { provider: providerToDetach } = req.body; // 'openai' | 'google' | 'anthropic'

    if (!['openai', 'google', 'anthropic'].includes(providerToDetach)) {
      return res.status(400).json({ error: 'provider must be openai, google, or anthropic' });
    }

    const updatedKB = await kbService.detachProvider(parseInt(kbId), providerToDetach);

    res.json({
      success: true,
      detachedProvider: providerToDetach,
      knowledgeBase: _formatKB(updatedKB),
    });
  } catch (err) {
    console.error('❌ Detach Error:', err.message);
    res.status(err.statusCode || 500).json({ error: 'Error detaching provider: ' + err.message });
  }
});

// Legacy file upload endpoint (for backward compatibility — uploads to hard-coded menopause KB store)
app.post('/api/kb/upload', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  try {
    const LEGACY_VECTOR_STORE_ID = 'vs_695e750fc75481918e3d76851ce30cae';
    console.log(`📤 Uploading file: ${req.file.originalname} (${req.file.buffer.length} bytes)`);
    const result = await kbService.uploadFileToVectorStore(LEGACY_VECTOR_STORE_ID, req.file.buffer, req.file.originalname);
    console.log(`✅ File uploaded successfully: ${result.fileId}`);
    res.json(result);
  } catch (err) {
    console.error('❌ Upload Error:', err.message);
    res.status(500).json({ error: 'Error uploading file: ' + err.message });
  }
});

/** Format a KB record for API responses */
function _formatKB(kb) {
  return {
    id: kb.id,
    name: kb.name,
    description: kb.description,
    providers: kb.providers,
    vectorStoreId: kb.vectorStoreId,
    googleCorpusId: kb.googleCorpusId,
    syncedFromId: kb.syncedFromId,
    lastSyncedAt: kb.lastSyncedAt,
    fileCount: kb.fileCount,
    totalSize: kb.totalSize || 0,
    createdAt: kb.createdAt,
    updatedAt: kb.updatedAt
  };
}

// ========== DYNAMIC KB ENDPOINTS ==========

const dynamicKBService = require('./services/dynamic-kb.service');

// List all dynamic files for an agent
app.get('/api/dynamic-kb/:agentName/files', async (req, res) => {
  try {
    const agent = await dynamicKBService.getAgentByName(req.params.agentName);
    const files = await dynamicKBService.getFilesByAgent(agent.id);
    res.json({ files });
  } catch (err) {
    console.error('❌ [DynamicKB] List error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Create a new dynamic file
app.post('/api/dynamic-kb/:agentName/files', async (req, res) => {
  try {
    const { name, fileType } = req.body;
    if (!name || !fileType) return res.status(400).json({ error: 'name and fileType required' });
    const agent = await dynamicKBService.getAgentByName(req.params.agentName);
    const file = await dynamicKBService.createFile(agent.id, name, fileType);
    res.json({ file });
  } catch (err) {
    console.error('❌ [DynamicKB] Create error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get file metadata
app.get('/api/dynamic-kb/files/:fileId', async (req, res) => {
  try {
    const file = await dynamicKBService.getFileById(parseInt(req.params.fileId));
    if (!file) return res.status(404).json({ error: 'File not found' });
    res.json({ file });
  } catch (err) {
    console.error('❌ [DynamicKB] Get error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Load file content
app.get('/api/dynamic-kb/files/:fileId/content', async (req, res) => {
  try {
    const content = await dynamicKBService.loadContent(parseInt(req.params.fileId));
    res.json({ content });
  } catch (err) {
    console.error('❌ [DynamicKB] Load content error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Save file content (triggers auto-sync)
app.put('/api/dynamic-kb/files/:fileId/content', async (req, res) => {
  try {
    const { content } = req.body;
    const result = await dynamicKBService.saveContent(parseInt(req.params.fileId), content);
    res.json(result);
  } catch (err) {
    console.error('❌ [DynamicKB] Save content error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Update file metadata (name)
app.put('/api/dynamic-kb/files/:fileId', async (req, res) => {
  try {
    const file = await dynamicKBService.updateFile(parseInt(req.params.fileId), req.body);
    res.json({ file });
  } catch (err) {
    console.error('❌ [DynamicKB] Update error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Delete file + detach from all KBs
app.delete('/api/dynamic-kb/files/:fileId', async (req, res) => {
  try {
    await dynamicKBService.deleteFile(parseInt(req.params.fileId));
    res.json({ success: true });
  } catch (err) {
    console.error('❌ [DynamicKB] Delete error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// List KB attachments for a dynamic file
app.get('/api/dynamic-kb/files/:fileId/attachments', async (req, res) => {
  try {
    const attachments = await dynamicKBService.getAttachments(parseInt(req.params.fileId));
    res.json({ attachments });
  } catch (err) {
    console.error('❌ [DynamicKB] Attachments error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Attach dynamic file to a KB
app.post('/api/dynamic-kb/files/:fileId/attach/:kbId', async (req, res) => {
  try {
    const kbFile = await dynamicKBService.attachToKB(
      parseInt(req.params.fileId),
      parseInt(req.params.kbId)
    );
    res.json({ success: true, kbFile });
  } catch (err) {
    console.error('❌ [DynamicKB] Attach error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Detach dynamic file from a KB
app.delete('/api/dynamic-kb/files/:fileId/attach/:kbId', async (req, res) => {
  try {
    await dynamicKBService.detachFromKB(
      parseInt(req.params.fileId),
      parseInt(req.params.kbId)
    );
    res.json({ success: true });
  } catch (err) {
    console.error('❌ [DynamicKB] Detach error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Import .doc/.docx → extract text
app.post('/api/dynamic-kb/import/doc', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ buffer: req.file.buffer });
    res.json({ text: result.value });
  } catch (err) {
    console.error('❌ [DynamicKB] Doc import error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Re-run a previously-generated SQL query for a BI schema. 'data_table'
// thinking steps never carry the row set (see thinking.service.js and the
// data_table step in the SSE handler above) — only sql/columns/rowCount ever
// leave the server, live or historical, so the popup and the Excel export
// both always re-fetch the complete result here. Whitelisted BI schemas
// only; SELECT-only, same forbidden-keyword guard as DataQueryService.
const RERUN_POOL_GETTERS = {
  zer4u: () => require('./services/db.zer4u').getPool(),
  hypertoy: () => require('./services/db.hypertoy').getPool(),
  thestock: () => require('./services/db.thestock').getPool(),
  newdeli: () => require('./services/db.newdeli').getPool(),
  zolstock: () => require('./services/db.zolstock').getPool(),
  tevanaot: () => require('./services/db.tevanaot').getPool(),
  superhist: () => require('./services/db.superhist').getPool(),
  bigud: () => require('./services/db.bigud').getPool(),
  idan2000: () => require('./services/db.idan2000').getPool(),
  realestate: () => require('./services/db.realestate').getPool(),
};

async function runBiSql(schema, sql, sig) {
  if (require('./services/biData').off()) throw require('./services/biData').refused();
  const getPool = RERUN_POOL_GETTERS[schema];
  if (!getPool) throw Object.assign(new Error('Unknown or unsupported schema: ' + schema), { status: 400 });
  if (typeof sql !== 'string' || !sql.trim()) throw Object.assign(new Error('sql is required'), { status: 400 });
  // Only a query this server generated and signed for this schema: no login
  // guards these routes, and every client's schema shares one database.
  if (!await querySignature.verify(schema, sql, sig)) {
    throw Object.assign(new Error('This table can only be re-run from the chat answer that produced it. Reload the conversation and try again.'), { status: 403 });
  }

  // Word-boundary match — a raw substring check would false-positive on
  // legitimate identifiers like `created_at` (contains "CREATE") or
  // `dropoff_rate` (contains "DROP") and reject a perfectly valid SELECT.
  const forbidden = ['DROP', 'DELETE', 'UPDATE', 'INSERT', 'TRUNCATE', 'ALTER', 'CREATE'];
  const upperSql = sql.toUpperCase();
  for (const kw of forbidden) {
    if (new RegExp(`\\b${kw}\\b`).test(upperSql)) throw Object.assign(new Error('SQL contains forbidden keyword: ' + kw), { status: 400 });
  }

  // A table that needed the chat's long run would time out here at 15s
  // ("HTTP 500" in the viewer, 2026-12-28): its rows come from the run that
  // just answered, and otherwise it gets the same long limit. Only signed SQL
  // reaches this point, and a normal query still finishes in its usual time.
  const dataQueryService = require('./services/data-query.service');
  const recent = dataQueryService.getRecentLongRunRows(schema, sql);
  if (recent) return recent;

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('SET statement_timeout = ' + dataQueryService.longQueryTimeoutMs);
    const result = await client.query(sql);
    return { columns: result.fields.map(f => f.name), rows: result.rows, rowCount: result.rows.length };
  } finally {
    client.release();
  }
}

// The chat-attachments router fills an attached spreadsheet from a data_table
// step's {schema, sql} the same way /rerun and /export-excel do.
app.set('runBiSql', runBiSql);

app.post('/api/data-query/rerun', require('./services/biData').only, async (req, res) => {
  try {
    const { schema, sql, sig } = req.body || {};
    const result = await runBiSql(schema, sql, sig);
    res.json(result);
  } catch (err) {
    console.error('❌ Data query rerun error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Export a query-result table (from the chat data_table viewer) to a real
// .xlsx file — not CSV. Numeric columns keep their real numeric type with an
// Excel number-format string (same decimals/₪ rule as table-format.service.js
// uses for the chat preview and popup), so the file looks identical to what
// the user saw in the app but stays summable/filterable in Excel.
//
// Takes {schema, sql} and re-runs the query itself — same as /rerun — rather
// than accepting a client-supplied `rows` array. A 100k+ row table serialized
// to JSON and POSTed back from the browser is tens of MB; that request hit
// the same Cloud Run/GFE response-size ceiling as the live SSE data_table bug
// (observed in prod: 500s with requestSize ~29MB and "Response size was too
// large" warnings). Re-querying server-side keeps this endpoint's payload
// sizes small in both directions regardless of row count.
//
// NOTE: for the very largest tables (100k+ rows) the resulting .xlsx buffer
// can still hit the same response-size ceiling on the way back out — the
// file itself is one buffered, non-chunked HTTP response. Deliberately NOT
// capped/truncated here: the client always gets the complete result or a
// clear failure, never a silently partial file. If this becomes a real
// problem for a specific huge table, revisit with the user rather than
// truncating silently.
app.post('/api/data-query/export-excel', require('./services/biData').only, async (req, res) => {
  try {
    const { schema, sql, sig, displayColumns, title } = req.body || {};
    if (!Array.isArray(displayColumns) || displayColumns.length === 0) {
      return res.status(400).json({ error: 'displayColumns (non-empty array) is required' });
    }

    const { rows } = await runBiSql(schema, sql, sig);

    const XLSX = require('xlsx');
    const header = displayColumns.map(c => c.label);
    const aoa = [header];
    for (const row of rows) {
      aoa.push(displayColumns.map(c => {
        const v = row[c.key];
        if (v == null || v === '') return '';
        if (c.decimals != null) {
          const n = parseFloat(v);
          return isNaN(n) ? String(v) : n; // keep as a real number, not a formatted string
        }
        return String(v);
      }));
    }

    const worksheet = XLSX.utils.aoa_to_sheet(aoa);

    // Apply the number format per column to every data cell so Excel displays
    // e.g. 91,864.17 / ₪91,864.17 while the underlying cell value stays numeric.
    displayColumns.forEach((col, colIdx) => {
      if (col.decimals == null) return;
      // Note: percent values here are already whole-number percentages (e.g.
      // 75.3 meaning 75.3%), not fractions — use a literal "%" suffix format
      // (quoted) rather than Excel's built-in 0.00% code, which would
      // multiply the raw value by 100 again and show "7530%".
      const fmt = col.isPercent
        ? (col.decimals === 0 ? '0"%"' : '0.00"%"')
        : col.isMoney
          ? (col.decimals === 0 ? '"₪"#,##0' : '"₪"#,##0.00')
          : (col.decimals === 0 ? '#,##0' : '#,##0.00');
      for (let r = 1; r <= rows.length; r++) {
        const addr = XLSX.utils.encode_cell({ r, c: colIdx });
        const cell = worksheet[addr];
        if (cell && cell.t === 'n') cell.z = fmt;
      }
    });

    const workbook = XLSX.utils.book_new();
    const sheetName = String(title || 'Data').substring(0, 31).replace(/[\\/?*[\]:]/g, ' ').trim() || 'Data';
    XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

    const filename = 'table-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.send(buffer);
  } catch (err) {
    console.error('❌ Excel export error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Import .csv/.xls/.xlsx → parse to table JSON
// Auto-detects the real header row (first row where >50% cells are non-empty)
app.post('/api/dynamic-kb/import/spreadsheet', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const XLSX = require('xlsx');
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const isMultiSheet = workbook.SheetNames.length > 1;

    // Helper: parse one sheet into { headers, rows }
    const parseSheet = (sheetName) => {
      const sheet = workbook.Sheets[sheetName];
      const jsonData = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
      if (jsonData.length === 0) return { headers: [], rows: [] };

      // Find the real header row: first row where >50% of cells are non-empty strings
      let headerIdx = 0;
      for (let i = 0; i < Math.min(jsonData.length, 10); i++) {
        const row = jsonData[i];
        const filled = row.filter(c => String(c).trim()).length;
        if (filled > row.length * 0.5) { headerIdx = i; break; }
      }

      const headers = jsonData[headerIdx].map(h => isMultiSheet ? `${sheetName}-${String(h)}` : String(h));
      const dataRows = jsonData.slice(headerIdx + 1)
        .map(row => row.map(String))
        .filter(row => row.some(c => c && c.trim()));

      return { headers, rows: dataRows };
    };

    // Merge all sheets
    const allHeaders = [];
    const sheetData = workbook.SheetNames.map(name => {
      const { headers, rows } = parseSheet(name);
      allHeaders.push(...headers);
      return { headers, rows };
    });

    if (allHeaders.length === 0) return res.json({ headers: [], rows: [] });

    // Align rows across sheets: pad shorter rows, merge side-by-side
    const maxRows = Math.max(...sheetData.map(s => s.rows.length));
    const mergedRows = [];
    for (let i = 0; i < maxRows; i++) {
      const mergedRow = [];
      for (const { headers, rows } of sheetData) {
        const row = rows[i] || [];
        // Pad row to match header count for this sheet
        while (row.length < headers.length) row.push('');
        mergedRow.push(...row);
      }
      mergedRows.push(mergedRow);
    }

    res.json({ headers: allHeaders, rows: mergedRows });
  } catch (err) {
    console.error('❌ [DynamicKB] Spreadsheet import error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get actual files from provider(s) for a KB — "truth check" view
app.get('/api/kb/:kbId/provider-files', async (req, res) => {
  try {
    const result = await kbService.listProviderFiles(parseInt(req.params.kbId));
    res.json(result);
  } catch (err) {
    console.error('❌ Provider files error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Preview file content — from GCS (DB files) or from OpenAI (provider files)
app.get('/api/kb/:kbId/files/:fileId/preview', async (req, res) => {
  try {
    const file = await kbService.getFileById(parseInt(req.params.fileId));
    if (!file) return res.status(404).json({ error: 'File not found' });

    if (file.originalFileUrl) {
      const buffer = await storageService.downloadFile(file.originalFileUrl);
      return res.json({ content: buffer.toString('utf-8'), source: 'gcs' });
    }

    // For dynamic KB files: find the source dynamic file and load from its GCS path
    const { dynamicKBAttachments } = require('./db/schema');
    const { eq: eqOp2 } = require('drizzle-orm');
    const dbPg2 = require('./services/db.pg');
    const [attachment] = await dbPg2.db
      .select({ dynamicFileId: dynamicKBAttachments.dynamicFileId })
      .from(dynamicKBAttachments)
      .where(eqOp2(dynamicKBAttachments.kbFileId, file.id))
      .limit(1);

    if (attachment) {
      // Load raw markdown from GCS (don't parse back to table JSON)
      const dynFile = await dynamicKBService.getFileById(attachment.dynamicFileId);
      if (dynFile?.gcsPath) {
        const buffer = await storageService.downloadFile(dynFile.gcsPath);
        return res.json({ content: buffer.toString('utf-8'), source: 'dynamic-kb' });
      }
    }

    res.status(404).json({ error: 'No content source available for this file' });
  } catch (err) {
    console.error('❌ Preview error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Preview a provider file directly by provider file ID
app.get('/api/kb/provider-preview', async (req, res) => {
  try {
    const { provider, fileId } = req.query;
    if (!provider || !fileId) return res.status(400).json({ error: 'provider and fileId required' });
    const response = await kbService.getProviderFileContent(provider, fileId);
    const text = await response.text();
    res.json({ content: text, source: provider });
  } catch (err) {
    console.error('❌ Provider preview error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Delete a file directly from a provider (by provider file ID)
// Uses separate approach because Google IDs contain slashes (fileSearchStores/.../documents/...)
// The fileId is passed as a query param instead of a path param
app.delete('/api/kb/:kbId/provider-files/:provider', async (req, res) => {
  try {
    const { kbId, provider } = req.params;
    const fileId = req.query.fileId;
    if (!fileId) return res.status(400).json({ error: 'fileId query param required' });
    await kbService.deleteProviderFile(provider, parseInt(kbId), fileId);
    res.json({ success: true });
  } catch (err) {
    console.error(`❌ Provider file delete error:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// ========== FEEDBACK ENDPOINTS ==========

// Get all tags for an agent (for autocomplete)
app.get('/api/agents/:agentName/feedback/tags', async (req, res) => {
  const { agentName } = req.params;

  try {
    const agent = await conversationService.getAgentByName(agentName);
    const tags = await feedbackService.getTagsForAgent(agent.id);
    res.json({ agentName, tags });
  } catch (err) {
    console.error('❌ Error fetching tags:', err.message);
    res.status(500).json({ error: 'Error fetching tags: ' + err.message });
  }
});

// Search tags (autocomplete after 3 chars)
app.get('/api/agents/:agentName/feedback/tags/search', async (req, res) => {
  const { agentName } = req.params;
  const { q } = req.query;

  if (!q || q.length < 3) {
    return res.json({ tags: [] });
  }

  try {
    const agent = await conversationService.getAgentByName(agentName);
    const tags = await feedbackService.searchTags(agent.id, q);
    res.json({ tags });
  } catch (err) {
    console.error('❌ Error searching tags:', err.message);
    res.status(500).json({ error: 'Error searching tags: ' + err.message });
  }
});

// Create feedback on a message
app.post('/api/messages/:messageId/feedback', async (req, res) => {
  const { messageId } = req.params;
  const { feedbackText, tags, userId } = req.body;

  try {
    const feedback = await feedbackService.createFeedback(
      parseInt(messageId),
      feedbackText,
      tags,
      userId ? parseInt(userId) : null
    );
    console.log(`✅ Feedback created for message ${messageId}`);
    res.json({ success: true, feedback });
  } catch (err) {
    console.error('❌ Error creating feedback:', err.message);
    res.status(500).json({ error: 'Error creating feedback: ' + err.message });
  }
});

// Get feedback for a specific message
app.get('/api/messages/:messageId/feedback', async (req, res) => {
  const { messageId } = req.params;

  try {
    const feedback = await feedbackService.getFeedbackForMessage(parseInt(messageId));
    res.json({ feedback });
  } catch (err) {
    console.error('❌ Error fetching feedback:', err.message);
    res.status(500).json({ error: 'Error fetching feedback: ' + err.message });
  }
});

// Update feedback
app.patch('/api/feedback/:feedbackId', async (req, res) => {
  const { feedbackId } = req.params;
  const { feedbackText, tags } = req.body;

  try {
    const updates = {};
    if (feedbackText !== undefined) updates.feedbackText = feedbackText;
    if (tags !== undefined) updates.tags = tags;

    const feedback = await feedbackService.updateFeedback(parseInt(feedbackId), updates);
    console.log(`✅ Feedback ${feedbackId} updated`);
    res.json({ success: true, feedback });
  } catch (err) {
    console.error('❌ Error updating feedback:', err.message);
    res.status(500).json({ error: 'Error updating feedback: ' + err.message });
  }
});

// Delete feedback
app.delete('/api/feedback/:feedbackId', async (req, res) => {
  const { feedbackId } = req.params;

  try {
    await feedbackService.deleteFeedback(parseInt(feedbackId));
    console.log(`✅ Feedback ${feedbackId} deleted`);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error deleting feedback:', err.message);
    res.status(500).json({ error: 'Error deleting feedback: ' + err.message });
  }
});

// Get all feedback for an agent (dashboard)
// POST /api/agents/:agentName/feedback/general — feedback volunteered from the
// sidebar, not attached to any one reply. Lands in the same inbox as
// message-scoped feedback (see db/migrations/003_general_feedback.sql).
app.post('/api/agents/:agentName/feedback/general', async (req, res) => {
  try {
    const { agentName } = req.params;
    const { feedbackText, tags, contact, contextUrl, createdBy } = req.body || {};
    if (!feedbackText || !String(feedbackText).trim()) {
      return res.status(400).json({ error: 'feedbackText is required' });
    }
    const feedback = await feedbackService.createGeneralFeedback({
      agentName,
      feedbackText,
      tags: Array.isArray(tags) ? tags : [],
      contact,
      contextUrl,
      createdBy: createdBy || null,
    });
    res.status(201).json({ feedback });
  } catch (err) {
    console.error('❌ general feedback error:', err.message);
    res.status(err.message?.includes('not found') ? 404 : 500).json({ error: err.message });
  }
});

app.get('/api/agents/:agentName/feedback', async (req, res) => {
  const { agentName } = req.params;
  const { limit } = req.query;

  try {
    const feedbackList = await feedbackService.getFeedbackForAgent(
      agentName,
      limit ? parseInt(limit) : 100
    );
    res.json({ agentName, feedback: feedbackList });
  } catch (err) {
    console.error('❌ Error fetching feedback:', err.message);
    res.status(500).json({ error: 'Error fetching feedback: ' + err.message });
  }
});

// Get feedback stats for an agent (dashboard)
app.get('/api/agents/:agentName/feedback/stats', async (req, res) => {
  const { agentName } = req.params;

  try {
    const stats = await feedbackService.getFeedbackStats(agentName);
    res.json({ agentName, stats });
  } catch (err) {
    console.error('❌ Error fetching feedback stats:', err.message);
    res.status(500).json({ error: 'Error fetching feedback stats: ' + err.message });
  }
});

// ========== QUERY OPTIMIZER ENDPOINTS ==========

const slowQueryService = require('./services/slow-query.service');
const optimizationJobService = require('./services/optimization-job.service');
const cloudRunLogsService = require('./services/cloud-run-logs.service');
const scheduleConfigService = require('./services/schedule-config.service');
const schedulerTickService = require('./services/scheduler-tick.service');
const { forwardToReloadWorker } = require('./services/reload-worker-forward');

// List slow queries
app.get('/api/admin/slow-queries', async (req, res) => {
  try {
    const { agentName, limit, offset } = req.query;
    const rows = await slowQueryService.getSlowQueries({
      agentName,
      limit: limit ? parseInt(limit) : 50,
      offset: offset ? parseInt(offset) : 0,
    });
    res.json({ slowQueries: rows });
  } catch (err) {
    console.error('❌ Error fetching slow queries:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get single slow query
app.get('/api/admin/slow-queries/:id', async (req, res) => {
  try {
    const sq = await slowQueryService.getSlowQuery(parseInt(req.params.id));
    if (!sq) return res.status(404).json({ error: 'Not found' });
    res.json({ slowQuery: sq });
  } catch (err) {
    console.error('❌ Error fetching slow query:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Analyze a slow query (EXPLAIN + Claude recommendation)
app.post('/api/admin/slow-queries/:id/analyze', async (req, res) => {
  try {
    const result = await slowQueryService.analyzeQuery(parseInt(req.params.id));
    res.json(result);
  } catch (err) {
    console.error('❌ Error analyzing slow query:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Dismiss a slow query
app.post('/api/admin/slow-queries/:id/dismiss', async (req, res) => {
  try {
    await slowQueryService.dismissQuery(parseInt(req.params.id));
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error dismissing slow query:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Delete slow queries by agent name
app.delete('/api/admin/slow-queries', async (req, res) => {
  try {
    const { agentName } = req.query;
    const deleted = await slowQueryService.deleteQueries(agentName);
    res.json({ deleted });
  } catch (err) {
    console.error('Error deleting slow queries:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Force-regenerate schema description cache
app.post('/api/admin/regenerate-schema-description', async (req, res) => {
  const { schemaName } = req.body;
  if (!schemaName) return res.status(400).json({ error: 'schemaName required' });
  try {
    const schemaDescriptorService = require('./services/schema-descriptor.service');
    const { getPool: getZer4uPool } = require('./services/db.zer4u');
    const zer4uPool = getZer4uPool();
    const description = await schemaDescriptorService.getDescription(schemaName, true, zer4uPool, zer4uPool);
    res.json({ success: true, length: description.length, preview: description.slice(0, 300) });
  } catch (err) {
    console.error('Error regenerating schema description:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// List optimization jobs
app.get('/api/admin/optimization-jobs', async (req, res) => {
  try {
    const { agentName, limit, offset } = req.query;
    const jobs = await optimizationJobService.listJobs({
      agentName,
      limit: limit ? parseInt(limit) : 50,
      offset: offset ? parseInt(offset) : 0,
    });
    res.json({ jobs });
  } catch (err) {
    console.error('❌ Error fetching optimization jobs:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get single optimization job status
app.get('/api/admin/optimization-jobs/:id', async (req, res) => {
  try {
    const job = await optimizationJobService.getJob(parseInt(req.params.id));
    if (!job) return res.status(404).json({ error: 'Not found' });
    res.json({ job });
  } catch (err) {
    console.error('❌ Error fetching optimization job:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Create and execute an optimization job
// Runs DDL on the clients' database, so only with the super-admin key (the
// Query Optimizer page sends it once unlocked).
app.post('/api/admin/optimization-jobs', require('./services/biData').only, require('./services/super-admin').requireSuperAdmin, async (req, res) => {
  try {
    const { slowQueryId, agentName, schemaName, jobType, description, sql, createdBy } = req.body;
    if (!agentName || !schemaName || !sql) {
      return res.status(400).json({ error: 'agentName, schemaName and sql are required' });
    }
    const job = await optimizationJobService.createJob({
      slowQueryId, agentName, schemaName, jobType, description, sql, createdBy,
    });
    res.status(201).json({ job });
  } catch (err) {
    console.error('❌ Error creating optimization job:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// ========== LLM USAGE ENDPOINTS ==========

// GET /api/admin/usage — paginated usage rows with filters
// `agent` matches the display name (legacy rows). `slug` matches the
// agent's URL slug (V2 builder rows). When both are present a row
// matches if its agent_name equals EITHER value — lets the dashboard
// surface old + new rows together without a schema change.
//
// HQ is EXCLUDED unless asked for by name. Its workers log here so their spend
// is auditable in one place, but they are not customer agents — leaving them in
// inflates every "usage per agent" figure with our own internal tooling. Pass
// agent=hq (or use /api/hq/usage) to see it deliberately.
app.get('/api/admin/usage', async (req, res) => {
  try {
    const drizzle = db.getDrizzle();
    const { from, to, agent, slug, process: proc, model, limit: lim = '100', offset: off = '0' } = req.query;
    const { llmUsage } = require('./db/schema');
    const { desc, and, gte, lte, eq, inArray, sql } = require('drizzle-orm');

    const conditions = [];
    if (from) conditions.push(gte(llmUsage.createdAt, new Date(from)));
    if (to) conditions.push(lte(llmUsage.createdAt, new Date(to)));
    const agentValues = [
      ...(agent ? (Array.isArray(agent) ? agent : [agent]) : []),
      ...(slug ? (Array.isArray(slug) ? slug : [slug]) : []),
    ].filter(Boolean);
    if (agentValues.length === 1) {
      conditions.push(eq(llmUsage.agentName, agentValues[0]));
    } else if (agentValues.length > 1) {
      conditions.push(inArray(llmUsage.agentName, agentValues));
    } else {
      // No agent asked for: hide HQ's own internal workers.
      conditions.push(sql`${llmUsage.agentName} IS DISTINCT FROM 'hq'`);
    }
    if (proc) conditions.push(eq(llmUsage.process, proc));
    if (model) conditions.push(eq(llmUsage.model, model));

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await drizzle.select().from(llmUsage)
      .where(where)
      .orderBy(desc(llmUsage.createdAt))
      .limit(parseInt(lim))
      .offset(parseInt(off));

    const [{ count }] = await drizzle.select({ count: sql`count(*)::int` }).from(llmUsage).where(where);

    res.json({ rows, total: count });
  } catch (err) {
    console.error('❌ Usage fetch error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/usage/summary — aggregated totals.
// Same `agent` + `slug` semantics as /api/admin/usage above.
app.get('/api/admin/usage/summary', async (req, res) => {
  try {
    const drizzle = db.getDrizzle();
    const { from, to, agent, slug } = req.query;
    const { llmUsage } = require('./db/schema');
    const { and, gte, lte, eq, inArray, sql } = require('drizzle-orm');

    const conditions = [];
    if (from) conditions.push(gte(llmUsage.createdAt, new Date(from)));
    if (to) conditions.push(lte(llmUsage.createdAt, new Date(to)));
    const agentValues = [
      ...(agent ? (Array.isArray(agent) ? agent : [agent]) : []),
      ...(slug ? (Array.isArray(slug) ? slug : [slug]) : []),
    ].filter(Boolean);
    if (agentValues.length === 1) {
      conditions.push(eq(llmUsage.agentName, agentValues[0]));
    } else if (agentValues.length > 1) {
      conditions.push(inArray(llmUsage.agentName, agentValues));
    } else {
      // No agent asked for: hide HQ's own internal workers.
      conditions.push(sql`${llmUsage.agentName} IS DISTINCT FROM 'hq'`);
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // By process
    const byProcess = await drizzle.select({
      process: llmUsage.process,
      count: sql`count(*)::int`,
      totalInput: sql`coalesce(sum(${llmUsage.inputTokens}), 0)::int`,
      totalOutput: sql`coalesce(sum(${llmUsage.outputTokens}), 0)::int`,
      avgDurationMs: sql`coalesce(avg(${llmUsage.durationMs}), 0)::int`,
    }).from(llmUsage).where(where).groupBy(llmUsage.process);

    // By model
    const byModel = await drizzle.select({
      model: llmUsage.model,
      provider: llmUsage.provider,
      count: sql`count(*)::int`,
      totalInput: sql`coalesce(sum(${llmUsage.inputTokens}), 0)::int`,
      totalOutput: sql`coalesce(sum(${llmUsage.outputTokens}), 0)::int`,
      avgDurationMs: sql`coalesce(avg(${llmUsage.durationMs}), 0)::int`,
    }).from(llmUsage).where(where).groupBy(llmUsage.model, llmUsage.provider);

    // By day
    const byDay = await drizzle.select({
      day: sql`date_trunc('day', ${llmUsage.createdAt})::date`,
      count: sql`count(*)::int`,
      totalInput: sql`coalesce(sum(${llmUsage.inputTokens}), 0)::int`,
      totalOutput: sql`coalesce(sum(${llmUsage.outputTokens}), 0)::int`,
    }).from(llmUsage).where(where).groupBy(sql`date_trunc('day', ${llmUsage.createdAt})::date`).orderBy(sql`date_trunc('day', ${llmUsage.createdAt})::date`);

    res.json({ byProcess, byModel, byDay });
  } catch (err) {
    console.error('❌ Usage summary error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ========== DATA LOADER ENDPOINTS ==========

// GET /api/admin/data-loader/:schema/files — list GCS source files
app.get('/api/admin/data-loader/:schema/files', async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const files = await dataReloadService.getSourceFiles(schema);
    res.json({ files });
  } catch (err) {
    console.error('❌ data-loader files error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/data-loader/:schema/status — current or last run state
app.get('/api/admin/data-loader/:schema/status', async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const status = await dataReloadService.getStatus(schema);
    res.json({ status });
  } catch (err) {
    console.error('❌ data-loader status error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/data-loader/:schema/history — past runs
app.get('/api/admin/data-loader/:schema/history', async (req, res) => {
  try {
    const { schema } = req.params;
    const { limit } = req.query;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const history = await dataReloadService.getHistory(schema, limit ? parseInt(limit) : 20);
    res.json({ history });
  } catch (err) {
    console.error('❌ data-loader history error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/db-locks — show blocking processes and locks
app.get('/api/admin/db-locks', async (req, res) => {
  try {
    const blocking = await db.query(`
      SELECT pid, state, wait_event_type, wait_event, query_start,
             left(query, 200) AS query
      FROM pg_stat_activity
      WHERE state != 'idle' AND pid <> pg_backend_pid()
      ORDER BY query_start
    `);
    const locks = await db.query(`
      SELECT pid, locktype, relation::regclass, mode, granted
      FROM pg_locks
      WHERE NOT granted
    `);
    res.json({ active: blocking.rows, waiting_locks: locks.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/db-kill-idle — terminate all idle/blocked connections except current
app.post('/api/admin/db-kill-idle', async (req, res) => {
  try {
    const result = await db.query(`
      SELECT pg_terminate_backend(pid), pid, state, left(query, 100) AS query
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND datname = current_database()
        AND state IN ('idle', 'idle in transaction', 'idle in transaction (aborted)')
    `);
    res.json({ terminated: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/db-kill/:pid — force terminate specific backend
app.post('/api/admin/db-kill/:pid', async (req, res) => {
  try {
    const { pid } = req.params;
    const result = await db.query(`SELECT pg_terminate_backend($1)`, [parseInt(pid)]);
    res.json({ terminated: result.rows[0].pg_terminate_backend, pid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/cloud-run-logs — fetch Cloud Run logs
app.get('/api/admin/cloud-run-logs', async (req, res) => {
  try {
    const { severity = 'all', limit = '200', pageToken } = req.query;
    const result = await cloudRunLogsService.fetchLogs({
      severity,
      limit: parseInt(limit, 10),
      pageToken: pageToken || null,
    });
    res.json(result);
  } catch (err) {
    res.status(err.code === 'not_connected' ? err.status : 500).json({ error: err.message });
  }
});

// GET /api/admin/data-loader/:schema/data-info — last successful run + last data date
app.get('/api/admin/data-loader/:schema/data-info', async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      // Aspect has no reload pipeline — it's synthetic data seeded once by
      // scripts/seed-aspect-synthetic.js, not a GCS import — so it never has
      // a data_reload_runs row and this route always 404'd. The Intelligence
      // header swallowed that as "n/a" for both dates (owner request,
      // 2026-09-16: the demo should always read as freshly synced). Compute
      // the range live from the real table instead of the reload log, and
      // report the sync as NOW rather than a frozen date that would drift
      // stale the same way a hardcoded one would. The real-estate demo
      // (scripts/seed-realestate-synthetic.js) is seeded the same way.
      if (schema === 'aspect' || schema === 'realestate') {
        const { getPool } = require('./services/db.zer4u');
        const dataThroughService = require('./services/data-through.service');
        const range = await dataThroughService.resolveDataRange(getPool(), schema).catch(() => ({}));
        return res.json({
          lastRun: { completed_at: new Date().toISOString() },
          firstDataDate: range.first || null,
          lastDataDate: range.last || null,
        });
      }
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const info = await dataReloadService.getDataInfo(schema);
    res.json(info);
  } catch (err) {
    console.error('❌ data-loader data-info error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/data-loader/:schema/data-health — what data is in scope right
// now: which delivered files are loaded, the span each one covers, the last
// sync, and the overall range. Powers the panel behind the Last sync label so a
// user can see the shape of the dataset before asking a question of it.
app.get('/api/admin/data-loader/:schema/data-health', async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const health = await require('./services/data-health.service')
      .getDataHealth(schema, { dataReloadService, force: req.query.force === 'true' });
    res.json(health);
  } catch (err) {
    console.error('❌ data-loader data-health error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/data-loader/:schema/settings — import window (trailing months to load)
app.get('/api/admin/data-loader/:schema/settings', async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const info = await providerConfigService.describe(`${schema}_import_months`);
    const importMonths = info.value != null ? (parseInt(info.value, 10) || 0) : 0;
    const gcsInfo = await providerConfigService.describe(`${schema}_gcs_folder`);
    const driveInfo = await providerConfigService.describe(`${schema}_drive_folder_id`);
    // `supported` is false for schemas whose loader doesn't honor the date filter yet.
    res.json({
      supported: info.supported,
      importMonths,
      source: info.source,
      // Fall back to the reloader's hardcoded default when no DB override is set yet,
      // so the UI always shows the folder actually in effect (see gcs-folder.service.js).
      gcsFolder: gcsInfo.value || dataReloadService.reloaders[schema].gcsFolderPrefix,
      gcsFolderSource: gcsInfo.source,
      driveFolderIdSupported: driveInfo.supported,
      driveFolderId: driveInfo.value || require('./services/drive-to-gcs.service').CLIENTS[schema]?.folderId || null,
      driveFolderIdSource: driveInfo.source,
    });
  } catch (err) {
    console.error('❌ data-loader settings get error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/data-loader/:schema/settings — set/clear the import window, GCS folder, and/or Drive folder ID
app.put('/api/admin/data-loader/:schema/settings', async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }

    if (req.body?.importMonths !== undefined) {
      const key = `${schema}_import_months`;
      const raw = req.body.importMonths;
      const months = raw === '' || raw == null ? null : parseInt(raw, 10);
      if (months !== null && (!Number.isFinite(months) || months < 0)) {
        return res.status(400).json({ error: 'importMonths must be a non-negative integer' });
      }
      // null/empty → remove DB override (fall back to env). Otherwise store the value.
      if (months === null) {
        await providerConfigService.delete(key);
      } else {
        await providerConfigService.set(key, String(months));
      }
    }

    if (req.body?.gcsFolder !== undefined) {
      const folder = String(req.body.gcsFolder || '').trim();
      if (!folder) return res.status(400).json({ error: 'gcsFolder cannot be empty' });
      await providerConfigService.set(`${schema}_gcs_folder`, folder.endsWith('/') ? folder : `${folder}/`);
    }

    if (req.body?.driveFolderId !== undefined) {
      const folderId = String(req.body.driveFolderId || '').trim();
      // Empty clears the override (falls back to the coded default, if any -
      // e.g. zer4u/hypertoy still resolve to their hardcoded folder ID).
      if (folderId) {
        await providerConfigService.set(`${schema}_drive_folder_id`, folderId);
      } else {
        await providerConfigService.delete(`${schema}_drive_folder_id`);
      }
    }

    const info = await providerConfigService.describe(`${schema}_import_months`);
    const gcsInfo = await providerConfigService.describe(`${schema}_gcs_folder`);
    const driveInfo = await providerConfigService.describe(`${schema}_drive_folder_id`);
    res.json({
      supported: info.supported,
      importMonths: info.value != null ? (parseInt(info.value, 10) || 0) : 0,
      source: info.source,
      gcsFolder: gcsInfo.value || dataReloadService.reloaders[schema].gcsFolderPrefix,
      gcsFolderSource: gcsInfo.source,
      driveFolderIdSupported: driveInfo.supported,
      driveFolderId: driveInfo.value || require('./services/drive-to-gcs.service').CLIENTS[schema]?.folderId || null,
      driveFolderIdSource: driveInfo.source,
    });
  } catch (err) {
    console.error('❌ data-loader settings put error:', err.message);
    const code = err.message?.includes('Unknown config key') ? 400 : 500;
    res.status(code).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/load — Phase 1: import data only
app.post('/api/admin/data-loader/:schema/load', forwardToReloadWorker, async (req, res) => {
  try {
    const { schema } = req.params;
    const { triggeredBy = 'manual' } = req.body;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const runId = await dataReloadService.startLoad(schema, triggeredBy);
    res.json({ runId, status: 'running', phase: 'import' });
  } catch (err) {
    const code = err.code || 500;
    console.error(`❌ data-loader load error (${code}):`, err.message);
    res.status(code).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/index — Phase 2: create indexes + swap
app.post('/api/admin/data-loader/:schema/index', forwardToReloadWorker, async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const { force = true } = req.body || {};
    const runId = await dataReloadService.startIndexing(schema, 'manual', { force });
    res.json({ runId, status: 'running', phase: 'indexing' });
  } catch (err) {
    const code = err.code || 500;
    console.error(`❌ data-loader index error (${code}):`, err.message);
    res.status(code).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/ensure-loaded — called by Cloud Scheduler at 07-11:00
// Idempotent: starts import only if not already running and not completed today.
// Enables automatic retry: 07:00 fails → 08:00 retries, etc.
app.post('/api/admin/data-loader/:schema/ensure-loaded', forwardToReloadWorker, async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const result = await dataReloadService.ensureLoaded(schema);
    res.json(result);
  } catch (err) {
    console.error(`[ensure-loaded] error:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/ensure-indexed — called by Cloud Scheduler every 15 min
app.post('/api/admin/data-loader/:schema/ensure-indexed', forwardToReloadWorker, async (req, res) => {
  try {
    const { schema } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const result = await dataReloadService.ensureIndexed(schema);
    res.json(result);
  } catch (err) {
    console.error(`[ensure-indexed] error:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/drive-sync — mirror the client's Drive folder into GCS.
// Cloud Scheduler calls this daily (~05:00 IL), BEFORE the import crons (07-11h) pick up the
// fresh files. ?dryRun=true returns the plan synchronously; live runs fire-and-forget so a
// multi-GB upload never blocks the HTTP request / Scheduler.
app.post('/api/admin/data-loader/:schema/drive-sync', forwardToReloadWorker, async (req, res) => {
  try {
    const { schema } = req.params;
    const driveToGcs = require('./services/drive-to-gcs.service');
    const cfg = await driveToGcs.resolveClientConfig(schema);
    if (!cfg?.folderId) {
      return res.status(404).json({ error: `No Drive sync configured for: ${schema}` });
    }
    const dryRun = req.query.dryRun === 'true' || req.body?.dryRun === true;
    if (dryRun) {
      const report = await driveToGcs.syncClient(schema, { dryRun: true });
      return res.json(report);
    }
    driveToGcs.syncClient(schema, { dryRun: false })
      .then(r => console.log(`[drive-sync] ${schema} complete:`, JSON.stringify({
        uploaded: r.uploaded.map(u => u.target), unchanged: r.unchanged.length,
        skipped: r.skipped.length, unmapped: r.unmapped, missingCanonical: r.missingCanonical,
        failed: r.failed,
      })))
      .catch(e => console.error(`[drive-sync] ${schema} crashed:`, e.message));
    res.json({ status: 'started', schema });
  } catch (err) {
    console.error('[drive-sync] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/reload — backward compat: both phases
app.post('/api/admin/data-loader/:schema/reload', forwardToReloadWorker, async (req, res) => {
  try {
    const { schema } = req.params;
    const { triggeredBy = 'manual' } = req.body;
    const dataReloadService = req.app.get('dataReloadService');
    if (!dataReloadService?.reloaders[schema]) {
      return res.status(404).json({ error: `Unknown schema: ${schema}` });
    }
    const runId = await dataReloadService.startReload(schema, triggeredBy);
    res.json({ runId, status: 'running' });
  } catch (err) {
    const code = err.code || 500;
    console.error(`❌ data-loader reload error (${code}):`, err.message);
    res.status(code).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/cancel — force-fail a stuck running run
app.post('/api/admin/data-loader/:schema/cancel', async (req, res) => {
  const { schema } = req.params;
  try {
    const svc = req.app.get('dataReloadService');
    // Marks the run cancelled, stops the worker (on this or any instance) and
    // kills its statements on the DATA db — see DataReloadService.cancelRun.
    const cancelled = await svc.cancelRun(schema);
    res.json({ cancelled });
  } catch (err) {
    res.status(err.code || 500).json({ error: err.message });
  }
});

// POST /api/admin/data-loader/:schema/test-query — run a single NL question through the data-query pipeline
app.post('/api/admin/data-loader/:schema/test-query', async (req, res) => {
  const { schema } = req.params;
  const { question } = req.body;
  if (!question) return res.status(400).json({ error: 'question is required' });
  try {
    const { DataQueryService } = require('./services/data-query.service');
    const { getPool } = require('./services/db.zer4u');
    const svc = new DataQueryService(getPool());
    const result = await svc.queryByQuestion(question, schema, { agentName: schema, maxRows: 10 });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/data-loader/:schema/logs — SSE live log stream
app.get('/api/admin/data-loader/:schema/logs', async (req, res) => {
  const { schema } = req.params;
  const dataReloadService = req.app.get('dataReloadService');
  if (!dataReloadService?.reloaders[schema]) {
    return res.status(404).json({ error: `Unknown schema: ${schema}` });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const sendEvent = (event) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
  };

  const current = dataReloadService.currentRuns[schema];
  const isRunning = current && current.status === 'running';

  if (!isRunning) {
    // Running on another Cloud Run instance — stream what it persists.
    const runningElsewhere = await dataReloadService.hasRunningRunInDB(schema).catch(() => false);
    if (runningElsewhere) {
      const stop = dataReloadService.subscribeRemoteLogs(schema, sendEvent, () => res.end());
      req.on('close', stop);
      return;
    }
    // Not running — send last status and close
    const lastRun = dataReloadService.currentRuns[schema] || { status: 'idle' };
    sendEvent({ type: 'status', data: lastRun });
    res.end();
    return;
  }

  // Running — subscribe and stream live events
  const unsubscribe = dataReloadService.subscribeLogs(schema, sendEvent);

  req.on('close', () => {
    unsubscribe();
  });
});

// GET /api/admin/data-loader/:schema/runs/:id/log — logs for a historical run
app.get('/api/admin/data-loader/:schema/runs/:id/log', async (req, res) => {
  try {
    const { id } = req.params;
    const dataReloadService = req.app.get('dataReloadService');
    const logs = await dataReloadService.getRunLogs(parseInt(id));
    res.json({ logs });
  } catch (err) {
    console.error('❌ data-loader run log error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ========== TRIGGERS CLOCK (Builder V2 proactive) ==========

// POST /api/admin/triggers/tick — its own Cloud Scheduler job, every
// minute. Deliberately NOT folded into the data-loader tick above: that
// one is about loading customer data, this one messages real customers,
// and the two must be pausable independently. Nudging people at 2am
// should never require stopping the nightly import to make it stop.
//
// The tick is a no-op unless the clock's master switch is on, and it
// claims a short DB lease first so the 1–3 Cloud Run copies can't
// double-fire. See services/trigger-clock.service.js and
// docs/guides/BUILDER_V2_TRIGGERS.md.
app.post('/api/admin/triggers/tick', async (req, res) => {
  try {
    const triggerClock = require('./services/trigger-clock.service');
    const result = await triggerClock.runTick({ holder: 'cloud-scheduler' });
    if (result.fired) console.log(`[triggers] tick done — ${result.fired} nudge(s) from ${result.triggers} trigger(s) across ${result.agents} agent(s)`);
    // A wrapper, not the clock: carry trigger messages written on WhatsApp
    // conversations to the person's phone (#1087). Never throws.
    const whatsapp = await require('./whatsappWebhook/outbox').deliver();
    res.json({ ...result, whatsapp });
  } catch (err) {
    console.error('❌ triggers tick error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/triggers/clock — clock health, for ops.
app.get('/api/admin/triggers/clock', async (req, res) => {
  try {
    const triggerClock = require('./services/trigger-clock.service');
    res.json(await triggerClock.health());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== DATA-LOADER SCHEDULER (Cloud Scheduler admin) ==========

// POST /api/admin/scheduler/tick — the ONE Cloud Scheduler job (every minute)
// hits this. Reads every schema's schedule from schedule-config.service and
// dispatches ensureLoaded/syncClient/ensureIndexed as needed. Replaces the
// old one-Cloud-Scheduler-job-per-task-per-schema design.
app.post('/api/admin/scheduler/tick', forwardToReloadWorker, async (req, res) => {
  try {
    const dataReloadService = req.app.get('dataReloadService');
    const driveToGcs = require('./services/drive-to-gcs.service');
    const result = await schedulerTickService.runTick({ dataReloadService, driveToGcs });
    res.json(result);
  } catch (err) {
    console.error('❌ scheduler tick error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/scheduler/schedules — every schema's import/drive-sync schedule
// in one call, for the Settings > Schedule reference tab.
app.get('/api/admin/scheduler/schedules', async (req, res) => {
  try {
    const schedules = await scheduleConfigService.getAllSchedules();
    res.json({ schedules });
  } catch (err) {
    console.error('❌ scheduler getAllSchedules error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/scheduler/last-runs — every schema's last completed
// import->index cycle (start/end/duration), for the same reference tab —
// so "is the schedule gap actually enough" is answerable at a glance instead
// of opening each project's own Data Loader page one at a time.
app.get('/api/admin/scheduler/last-runs', async (req, res) => {
  try {
    const dataReloadService = req.app.get('dataReloadService');
    const lastRuns = await dataReloadService.getLastCycles();
    res.json({ lastRuns });
  } catch (err) {
    console.error('❌ scheduler getLastCycles error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/data-loader/:schema/schedule — this schema's import + drive-sync schedule
app.get('/api/admin/data-loader/:schema/schedule', async (req, res) => {
  try {
    const { schema } = req.params;
    const [importSchedule, driveSyncSchedule] = await Promise.all([
      scheduleConfigService.getSchedule(schema, 'import'),
      scheduleConfigService.getSchedule(schema, 'drive_sync'),
    ]);
    res.json({ importSchedule, driveSyncSchedule });
  } catch (err) {
    console.error('❌ data-loader schedule get error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/data-loader/:schema/schedule — set this schema's import or drive-sync schedule
app.put('/api/admin/data-loader/:schema/schedule', async (req, res) => {
  try {
    const { schema } = req.params;
    const { jobType, enabled, hour, minute } = req.body;
    if (jobType !== 'import' && jobType !== 'drive_sync') {
      return res.status(400).json({ error: "jobType must be 'import' or 'drive_sync'" });
    }
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      return res.status(400).json({ error: 'hour (0-23) and minute (0-59) are required integers' });
    }
    const schedule = await scheduleConfigService.setSchedule(schema, jobType, { enabled: !!enabled, hour, minute });
    res.json({ schedule });
  } catch (err) {
    console.error('❌ data-loader schedule put error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ========== ADMIN ENDPOINTS ==========

// Super-admin override: when this header is present and matches, the request
// can see across all tenants (including null-tenant/anonymous users).
// This is intentionally lightweight — the key is shared with internal users only.
// Definition moved to services/super-admin.js so the Aspect Modules router can
// share it rather than duplicating the key (see that file).
const { isSuperAdminRequest } = require('./services/super-admin');

// Get all users with filters
app.get('/api/admin/users', async (req, res) => {
  try {
    const { source, tenant, subscription, search, limit, offset, agentName, includeSynthetic } = req.query;
    const filters = {
      source,
      tenant,
      subscription,
      search,
      agentName,
      includeSynthetic: includeSynthetic === 'true',
      limit: limit ? parseInt(limit, 10) : 100,
      offset: offset ? parseInt(offset, 10) : 0,
    };

    const result = await adminService.getUsers(filters, { includeAllTenants: isSuperAdminRequest(req) });
    res.json(result);
  } catch (err) {
    console.error('❌ Error fetching users:', err.message);
    res.status(500).json({ error: 'Error fetching users: ' + err.message });
  }
});

// Get admin dashboard stats
app.get('/api/admin/stats', async (req, res) => {
  try {
    const { agentName, tenant } = req.query;
    const stats = await adminService.getStats(
      agentName || null,
      tenant || null,
      { includeAllTenants: isSuperAdminRequest(req) },
    );
    res.json(stats);
  } catch (err) {
    console.error('❌ Error fetching stats:', err.message);
    res.status(500).json({ error: 'Error fetching stats: ' + err.message });
  }
});

// Get unique tenants for filter dropdown
app.get('/api/admin/tenants', async (req, res) => {
  try {
    const tenants = await adminService.getTenants();
    res.json({ tenants });
  } catch (err) {
    console.error('❌ Error fetching tenants:', err.message);
    res.status(500).json({ error: 'Error fetching tenants: ' + err.message });
  }
});

// Get single user by ID
app.get('/api/admin/users/:userId', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const user = await adminService.getUserById(userId);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(user);
  } catch (err) {
    console.error('❌ Error fetching user:', err.message);
    res.status(500).json({ error: 'Error fetching user: ' + err.message });
  }
});

// Update user fields (inline editing)
app.patch('/api/admin/users/:userId', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const updates = req.body;

    const updated = await adminService.updateUser(userId, updates);
    res.json(updated);
  } catch (err) {
    console.error('❌ Error updating user:', err.message);
    res.status(500).json({ error: 'Error updating user: ' + err.message });
  }
});

// Create new user manually
app.post('/api/admin/users', async (req, res) => {
  try {
    const { privateId: _ignored, ...userData } = req.body || {};
    // On a Lybi environment a new account's id never holds the phone number.
    const newUser = await adminService.createUser({ ...userData, privateId: access.settings.enabled() });
    res.status(201).json(newUser);
  } catch (err) {
    console.error('❌ Error creating user:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Link WhatsApp to user
app.post('/api/admin/users/:userId/link', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const { phone } = req.body;

    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required' });
    }

    const updated = await adminService.linkWhatsApp(userId, phone);
    res.json(updated);
  } catch (err) {
    console.error('❌ Error linking WhatsApp:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Unlink WhatsApp from user
app.delete('/api/admin/users/:userId/link', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const updated = await adminService.unlinkWhatsApp(userId);
    res.json(updated);
  } catch (err) {
    console.error('❌ Error unlinking WhatsApp:', err.message);
    res.status(500).json({ error: 'Error unlinking WhatsApp: ' + err.message });
  }
});

// Suspend / reactivate a user — keeps the user and every conversation (#909)
app.post('/api/admin/users/:userId/suspend', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const updated = await adminService.setSuspended(userId, req.body?.suspended !== false);
    res.json(updated);
  } catch (err) {
    console.error('❌ Error suspending user:', err.message);
    res.status(500).json({ error: 'Error suspending user: ' + err.message });
  }
});

// Turn a user's auto-suspend off (#1002) — the limit picked in Add user
app.delete('/api/admin/users/:userId/auto-suspend', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const updated = await adminService.clearAutoSuspend(userId);
    res.json(updated);
  } catch (err) {
    console.error('❌ Error turning auto-suspend off:', err.message);
    const status = err.message === 'User not found' ? 404 : /already suspended/.test(err.message) ? 409 : 500;
    res.status(status).json({ error: err.message });
  }
});

// Real customer or not (#968) — decides whether the user's NEW customer-chat
// conversations are born 'real' (triggers reach them) or 'test'.
app.post('/api/admin/users/:userId/real-customer', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const updated = await adminService.setRealCustomer(userId, req.body?.real === true);
    res.json(updated);
  } catch (err) {
    console.error('❌ Error marking real customer:', err.message);
    res.status(500).json({ error: 'Error marking real customer: ' + err.message });
  }
});

// Delete user and all their conversations/messages
app.delete('/api/admin/users/:userId', async (req, res) => {
  try {
    const userId = parseInt(req.params.userId, 10);
    const result = await adminService.deleteUser(userId);
    res.json(result);
  } catch (err) {
    console.error('❌ Error deleting user:', err.message);
    res.status(500).json({ error: 'Error deleting user: ' + err.message });
  }
});

// ========== CREW EDITOR ENDPOINTS (Admin) ==========

const crewEditorService = require('./services/crew-editor.service');

// Read crew member source file
app.get('/api/admin/crew/:agentName/:crewName/source', async (req, res) => {
  try {
    const { agentName, crewName } = req.params;
    const result = await crewEditorService.getCrewSource(agentName, crewName);
    res.json(result);
  } catch (err) {
    console.error('❌ Error reading crew source:', err.message);
    res.status(404).json({ error: err.message });
  }
});

// Chat with Claude about editing a crew file
app.post('/api/admin/crew/:agentName/:crewName/chat', async (req, res) => {
  try {
    const { agentName, crewName } = req.params;
    const { messages, currentSource, mode } = req.body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages array is required' });
    }
    if (!currentSource) {
      return res.status(400).json({ error: 'currentSource is required' });
    }

    const result = await crewEditorService.chatWithClaude(agentName, crewName, messages, currentSource, mode || 'discuss');
    res.json(result);
  } catch (err) {
    console.error('❌ Error in crew editor chat:', err.message);
    res.status(500).json({ error: 'Chat failed: ' + err.message });
  }
});

// Apply changes to a crew file (validate + backup + write + hot-reload)
app.post('/api/admin/crew/:agentName/:crewName/apply', async (req, res) => {
  try {
    const { agentName, crewName } = req.params;
    const { source, name } = req.body;

    if (!source) {
      return res.status(400).json({ error: 'source is required' });
    }

    const result = await crewEditorService.applySource(agentName, crewName, source, name || null);

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json(result);
  } catch (err) {
    console.error('❌ Error applying crew changes:', err.message);
    res.status(500).json({ error: 'Apply failed: ' + err.message });
  }
});

// List backed-up versions for a crew member
app.get('/api/admin/crew/:agentName/:crewName/versions', async (req, res) => {
  try {
    const { agentName, crewName } = req.params;
    const result = await crewEditorService.listVersions(agentName, crewName);
    res.json(result); // { versions, projectFile }
  } catch (err) {
    console.error('❌ Error listing crew versions:', err.message);
    res.status(500).json({ error: 'Failed to list versions: ' + err.message });
  }
});

// Get current default version marker (must be before :timestamp route)
app.get('/api/admin/crew/:agentName/:crewName/versions/default', async (req, res) => {
  try {
    const { agentName, crewName } = req.params;
    const result = await crewEditorService.getDefaultVersion(agentName, crewName);
    res.json({ default: result });
  } catch (err) {
    console.error('❌ Error getting default version:', err.message);
    res.status(500).json({ error: 'Failed to get default: ' + err.message });
  }
});

// Unset default version — reverts to project file (must be before :timestamp DELETE route)
app.delete('/api/admin/crew/:agentName/:crewName/versions/default', async (req, res) => {
  try {
    const { agentName, crewName } = req.params;
    const result = await crewEditorService.unsetDefaultVersion(agentName, crewName);
    res.json(result);
  } catch (err) {
    console.error('❌ Error unsetting default version:', err.message);
    res.status(500).json({ error: 'Failed to unset default: ' + err.message });
  }
});

// Get the backed-up project file source (must be before :timestamp route)
app.get('/api/admin/crew/:agentName/:crewName/versions/project', async (req, res) => {
  try {
    const { agentName, crewName } = req.params;
    const source = await crewEditorService.getProjectFileSource(agentName, crewName);
    res.json({ source });
  } catch (err) {
    console.error('❌ Error reading project file:', err.message);
    res.status(404).json({ error: 'Project file not found: ' + err.message });
  }
});

// Get source code of a specific backed-up version
app.get('/api/admin/crew/:agentName/:crewName/versions/:timestamp', async (req, res) => {
  try {
    const { agentName, crewName, timestamp } = req.params;
    const source = await crewEditorService.getVersionSource(agentName, crewName, timestamp);
    res.json({ source, timestamp });
  } catch (err) {
    console.error('❌ Error reading crew version:', err.message);
    res.status(404).json({ error: 'Version not found: ' + err.message });
  }
});

// Restore a backed-up version (validate + backup current + write + hot-reload)
app.post('/api/admin/crew/:agentName/:crewName/versions/:timestamp/restore', async (req, res) => {
  try {
    const { agentName, crewName, timestamp } = req.params;
    const result = await crewEditorService.restoreVersion(agentName, crewName, timestamp);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (err) {
    console.error('❌ Error restoring crew version:', err.message);
    res.status(500).json({ error: 'Restore failed: ' + err.message });
  }
});

// Set a version as default
app.post('/api/admin/crew/:agentName/:crewName/versions/:timestamp/set-default', async (req, res) => {
  try {
    const { agentName, crewName, timestamp } = req.params;
    const result = await crewEditorService.setDefaultVersion(agentName, crewName, timestamp);
    res.json(result);
  } catch (err) {
    console.error('❌ Error setting default version:', err.message);
    res.status(500).json({ error: 'Failed to set default: ' + err.message });
  }
});

// Delete a backed-up version
app.delete('/api/admin/crew/:agentName/:crewName/versions/:timestamp', async (req, res) => {
  try {
    const { agentName, crewName, timestamp } = req.params;
    const result = await crewEditorService.deleteVersion(agentName, crewName, timestamp);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (err) {
    console.error('❌ Error deleting crew version:', err.message);
    res.status(500).json({ error: 'Delete failed: ' + err.message });
  }
});

// ========== PLAYGROUND ENDPOINTS ==========

const playgroundService = require('./services/playground.service');

// Register/update a playground crew (creates in-memory DynamicCrewMember)
app.post('/api/playground/register', async (req, res) => {
  try {
    const { sessionId, agentName, config } = req.body;
    if (!sessionId || !agentName || !config) {
      return res.status(400).json({ error: 'Missing sessionId, agentName, or config' });
    }
    const result = await playgroundService.register(sessionId, agentName, config);
    res.json(result);
  } catch (err) {
    console.error('❌ Error registering playground:', err.message);
    res.status(500).json({ error: 'Register failed: ' + err.message });
  }
});

// Design mode chat (talk with Claude about what to build)
app.post('/api/playground/design', async (req, res) => {
  try {
    const { messages, currentConfig, mode } = req.body;
    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({ error: 'Missing messages array' });
    }
    const result = await crewEditorService.playgroundChat(messages, currentConfig || null, mode || 'discuss');
    res.json(result);
  } catch (err) {
    console.error('❌ Error in playground design chat:', err.message);
    res.status(500).json({ error: 'Design chat failed: ' + err.message });
  }
});

// Remove playground session
app.delete('/api/playground/:sessionId', async (req, res) => {
  try {
    playgroundService.remove(req.params.sessionId);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error removing playground:', err.message);
    res.status(500).json({ error: 'Remove failed: ' + err.message });
  }
});

// Save playground config to GCS
app.post('/api/playground/save', async (req, res) => {
  try {
    const { agentName, name, config, id } = req.body;
    if (!agentName || !name || !config) {
      return res.status(400).json({ error: 'Missing agentName, name, or config' });
    }
    const result = await playgroundService.saveToGCS(agentName, name, config, id);
    res.json(result);
  } catch (err) {
    console.error('❌ Error saving playground config:', err.message);
    res.status(500).json({ error: 'Save failed: ' + err.message });
  }
});

// List saved playground configs
app.get('/api/playground/configs/:agentName', async (req, res) => {
  try {
    const configs = await playgroundService.listSavedConfigs(req.params.agentName);
    res.json({ configs });
  } catch (err) {
    console.error('❌ Error listing playground configs:', err.message);
    res.status(500).json({ error: 'List failed: ' + err.message });
  }
});

// Load a saved playground config
app.get('/api/playground/configs/:agentName/:id', async (req, res) => {
  try {
    const data = await playgroundService.loadConfig(req.params.agentName, req.params.id);
    res.json(data);
  } catch (err) {
    console.error('❌ Error loading playground config:', err.message);
    res.status(500).json({ error: 'Load failed: ' + err.message });
  }
});

// Delete a saved playground config
app.delete('/api/playground/configs/:agentName/:id', async (req, res) => {
  try {
    await playgroundService.deleteConfig(req.params.agentName, req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error deleting playground config:', err.message);
    res.status(500).json({ error: 'Delete failed: ' + err.message });
  }
});

// Export playground config as .crew.js file
app.post('/api/playground/export', async (req, res) => {
  try {
    const { config } = req.body;
    if (!config) {
      return res.status(400).json({ error: 'Missing config' });
    }
    const source = playgroundService.exportToCrewFile(config);
    res.json({ source });
  } catch (err) {
    console.error('❌ Error exporting playground config:', err.message);
    res.status(500).json({ error: 'Export failed: ' + err.message });
  }
});

// ========== TASK BOARD ENDPOINTS (Internal Tool) ==========

// Get all tasks (with optional filters)
app.get('/api/tasks', async (req, res) => {
  try {
    const { status, assignee, type, priority, crewMember } = req.query;
    const filters = {};
    if (status) filters.status = status;
    if (assignee) filters.assignee = assignee;
    if (type) filters.type = type;
    if (priority) filters.priority = priority;
    if (crewMember) filters.crewMember = crewMember;

    const tasks = await taskService.getTasks(filters);
    res.json({ tasks });
  } catch (err) {
    console.error('❌ Error fetching tasks:', err.message);
    res.status(500).json({ error: 'Error fetching tasks: ' + err.message });
  }
});

// Create a new task
app.post('/api/tasks', async (req, res) => {
  try {
    const task = await taskService.createTask(req.body);
    res.status(201).json({ task });
  } catch (err) {
    console.error('❌ Error creating task:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Update a task
app.patch('/api/tasks/:id', async (req, res) => {
  try {
    const task = await taskService.updateTask(parseInt(req.params.id), req.body);
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    res.json({ task });
  } catch (err) {
    console.error('❌ Error updating task:', err.message);
    res.status(500).json({ error: 'Error updating task: ' + err.message });
  }
});

// Agenda page: tick / untick one checklist line of an agenda topic, or set /
// clear Shlomi's note under it. Body: { index, text, checked?, note? }.
// Re-reads and compare-and-swaps the description, so lines that Claude
// sessions add meanwhile are never overwritten. 409 = the line moved/changed.
app.patch('/api/tasks/:id/agenda-line', async (req, res) => {
  try {
    const { index, text, checked, note } = req.body || {};
    const task = await taskService.updateAgendaLine(parseInt(req.params.id), {
      index: typeof index === 'number' ? index : parseInt(index),
      text,
      checked: checked === undefined ? undefined : !!checked,
      note,
    });
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json({ task });
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error('❌ Error updating agenda line:', err.message);
    res.status(status).json({ error: err.message });
  }
});

// Delete a task
app.delete('/api/tasks/:id', async (req, res) => {
  try {
    await taskService.deleteTask(parseInt(req.params.id));
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error deleting task:', err.message);
    res.status(500).json({ error: 'Error deleting task: ' + err.message });
  }
});

// ─── Deploy Tracking ─────────────────────────────────────────────────────────

// Mark a task as deployed
app.post('/api/tasks/:id/deploy', async (req, res) => {
  try {
    const { identity } = req.body;
    const task = await taskService.markDeployed(parseInt(req.params.id), identity);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json({ task });
  } catch (err) {
    console.error('Failed to mark task as deployed:', err);
    res.status(500).json({ error: 'Failed to mark as deployed' });
  }
});

// Get "What's New" — tasks deployed after this person's "seen until" watermark
app.get('/api/tasks/whats-new', async (req, res) => {
  try {
    const { identity } = req.query;
    if (!identity) return res.status(400).json({ error: 'identity query param required' });
    const result = await taskService.getWhatsNew(identity); // { tasks, seenUntil }
    res.json(result);
  } catch (err) {
    console.error('Failed to get whats-new tasks:', err);
    res.status(500).json({ error: 'Failed to get whats-new' });
  }
});

// Release history — every released task, newest first (What's New → "all updates")
app.get('/api/tasks/releases', async (req, res) => {
  try {
    res.json({ tasks: await taskService.getReleaseHistory({ limit: req.query.limit }) });
  } catch (err) {
    console.error('Failed to get release history:', err);
    res.status(500).json({ error: 'Failed to get release history' });
  }
});

// Dismiss a deployed task from "What's New"
app.post('/api/tasks/:id/dismiss-deployed', async (req, res) => {
  try {
    const { identity } = req.body;
    if (!identity) return res.status(400).json({ error: 'identity is required' });
    const task = await taskService.dismissDeployed(parseInt(req.params.id), identity);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json({ task });
  } catch (err) {
    console.error('Failed to dismiss deployed task:', err);
    res.status(500).json({ error: 'Failed to dismiss' });
  }
});

// Move a person's What's New watermark forward ("Got it")
app.post('/api/tasks/whats-new/seen', async (req, res) => {
  try {
    const { identity, until } = req.body;
    if (!identity || !until) return res.status(400).json({ error: 'identity and until are required' });
    const seenUntil = await taskService.markWhatsNewSeen(identity, until);
    res.json({ seenUntil });
  } catch (err) {
    console.error('Failed to mark What\'s New as seen:', err);
    res.status(400).json({ error: err.message });
  }
});

// Release list — Done tasks not released since they were done (Shlomi's Release window)
app.get('/api/tasks/release-candidates', async (req, res) => {
  try {
    const tasks = await taskService.getReleaseCandidates();
    res.json({ tasks });
  } catch (err) {
    console.error('Failed to get release candidates:', err);
    res.status(500).json({ error: 'Failed to get release candidates' });
  }
});

// Mark several tasks as released (deployed) at once
app.post('/api/tasks/release', async (req, res) => {
  try {
    const { taskIds, identity } = req.body;
    const ids = Array.isArray(taskIds) ? taskIds.map(Number).filter(Number.isInteger) : [];
    if (ids.length === 0) return res.status(400).json({ error: 'taskIds must be a non-empty array of task ids' });
    if (ids.length > 200) return res.status(400).json({ error: 'At most 200 tasks per release' });
    const released = await taskService.releaseTasks(ids, identity);
    res.json({ released });
  } catch (err) {
    console.error('Failed to release tasks:', err);
    res.status(500).json({ error: 'Failed to release tasks' });
  }
});

// ─── Task Comments ───────────────────────────────────────────────────────────

// Get task IDs that need attention from a specific identity
app.get('/api/tasks/needs-attention', async (req, res) => {
  try {
    const { identity } = req.query;
    if (!identity) return res.status(400).json({ error: 'identity query param required' });
    const taskIds = await commentsService.getTasksNeedingAttention(identity);
    res.json(taskIds);
  } catch (err) {
    console.error('Failed to get needs-attention tasks:', err);
    res.status(500).json({ error: 'Failed to get needs-attention tasks' });
  }
});

// Toggle like on a comment
app.post('/api/comments/:commentId/like', async (req, res) => {
  try {
    const { identity } = req.body;
    if (!identity) return res.status(400).json({ error: 'identity is required' });
    const comment = await commentsService.toggleLike(parseInt(req.params.commentId), identity);
    res.json(comment);
  } catch (err) {
    console.error('Failed to toggle like:', err);
    res.status(500).json({ error: 'Failed to toggle like' });
  }
});

// Get a single task by ID
app.get('/api/tasks/:taskId', async (req, res) => {
  try {
    const task = await taskService.getTask(parseInt(req.params.taskId));
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json({ task });
  } catch (err) {
    console.error('Error fetching task:', err.message);
    res.status(500).json({ error: 'Error fetching task' });
  }
});

// Get comments for a task
app.get('/api/tasks/:taskId/comments', async (req, res) => {
  try {
    const comments = await commentsService.getComments(parseInt(req.params.taskId));
    res.json({ comments });
  } catch (err) {
    console.error('❌ Error fetching comments:', err.message);
    res.status(500).json({ error: 'Error fetching comments: ' + err.message });
  }
});

// Add a comment to a task
app.post('/api/tasks/:taskId/comments', async (req, res) => {
  try {
    const { author, content } = req.body;
    const comment = await commentsService.addComment(parseInt(req.params.taskId), author, content);
    res.status(201).json({ comment });
  } catch (err) {
    console.error('❌ Error adding comment:', err.message);
    res.status(400).json({ error: 'Error adding comment: ' + err.message });
  }
});

// Delete a comment
app.delete('/api/tasks/:taskId/comments/:commentId', async (req, res) => {
  try {
    await commentsService.deleteComment(parseInt(req.params.commentId));
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error deleting comment:', err.message);
    res.status(500).json({ error: 'Error deleting comment: ' + err.message });
  }
});

// ─── Task files (task #954) ──────────────────────────────────────────────────
// Files on a board task, kept in the database (services/taskAttachments.service).

app.get('/api/tasks/:taskId/attachments', async (req, res) => {
  try {
    res.json({ attachments: await taskAttachments.list(parseInt(req.params.taskId)) });
  } catch (err) {
    console.error('❌ Error listing task files:', err.message);
    res.status(500).json({ error: 'Error listing files: ' + err.message });
  }
});

app.post('/api/tasks/:taskId/attachments', uploadTaskFile.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const attachment = await taskAttachments.add(parseInt(req.params.taskId), {
      fileName: fixUploadName(req.file.originalname),
      mimeType: req.file.mimetype,
      buffer: req.file.buffer,
      uploadedBy: req.body.uploadedBy,
    });
    res.status(201).json({ attachment });
  } catch (err) {
    console.error('❌ Error attaching task file:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Opens in the browser when it can (images, PDF, text); downloads otherwise.
app.get('/api/tasks/:taskId/attachments/:id', async (req, res) => {
  try {
    const file = await taskAttachments.get(parseInt(req.params.taskId), parseInt(req.params.id));
    if (!file) return res.status(404).json({ error: 'File not found' });
    const inline = /^(image\/|application\/pdf|text\/plain)/.test(file.mimeType) && !req.query.download;
    res.set('Content-Type', file.mimeType);
    res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
    res.send(file.data);
  } catch (err) {
    console.error('❌ Error reading task file:', err.message);
    res.status(500).json({ error: 'Error reading file: ' + err.message });
  }
});

app.delete('/api/tasks/:taskId/attachments/:id', async (req, res) => {
  try {
    const name = await taskAttachments.remove(parseInt(req.params.taskId), parseInt(req.params.id));
    if (name === null) return res.status(404).json({ error: 'File not found' });
    res.json({ success: true, fileName: name });
  } catch (err) {
    console.error('❌ Error deleting task file:', err.message);
    res.status(500).json({ error: 'Error deleting file: ' + err.message });
  }
});

// Get all assignees
app.get('/api/assignees', async (req, res) => {
  try {
    const assignees = await taskService.getAssignees();
    res.json({ assignees });
  } catch (err) {
    console.error('❌ Error fetching assignees:', err.message);
    res.status(500).json({ error: 'Error fetching assignees: ' + err.message });
  }
});

// Add a new assignee
app.post('/api/assignees', async (req, res) => {
  try {
    const { name } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }
    const assignee = await taskService.addAssignee(name);
    res.status(201).json({ assignee });
  } catch (err) {
    console.error('❌ Error adding assignee:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// ─── Notifications ───────────────────────────────────────────────────────────

// Get notifications for current user identity.
// Returns last 10 notifications (or all undelivered if > 10).
// Marks undelivered ones as delivered after returning.
app.get('/api/notifications', async (req, res) => {
  try {
    const { identity } = req.query;
    if (!identity) return res.json({ notifications: [] });
    const notifications = await notificationsService.getNotifications(identity);
    res.set('Cache-Control', 'no-store');
    res.json({ notifications });
  } catch (err) {
    console.error('❌ Error fetching notifications:', err.message);
    res.status(500).json({ error: 'Error fetching notifications: ' + err.message });
  }
});

// Mark all undelivered notifications for a recipient as delivered (called when panel opens)
app.post('/api/notifications/mark-delivered', async (req, res) => {
  try {
    const { identity } = req.body;
    if (!identity) return res.status(400).json({ error: 'identity required' });
    await notificationsService.markDelivered(identity);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error marking notifications delivered:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// (read state is managed client-side; these stubs kept for backwards compatibility)
app.patch('/api/notifications/:id/read', (_req, res) => res.json({ success: true }));

app.patch('/api/notifications/read-all', (_req, res) => {
  try {
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error marking all notifications read:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// (SSE stream removed — notifications are now fetched via polling)

// SSE stream for real-time board events (task/comment changes)
app.get('/api/board/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  boardEventsService.addClient(res);

  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch { /* ignore */ }
  }, 25_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    boardEventsService.removeClient(res);
  });
});

// ========== DEMO MOCKUP ENDPOINTS ==========

// List all mockups
app.get('/api/demo-mockups', async (req, res) => {
  try {
    const mockups = await demoService.listMockups();
    res.json({ mockups });
  } catch (err) {
    console.error('❌ Error listing mockups:', err.message);
    res.status(500).json({ error: 'Error listing mockups: ' + err.message });
  }
});

// Get a single mockup by publicId
app.get('/api/demo-mockups/:publicId', async (req, res) => {
  try {
    const { publicId } = req.params;
    const mockup = await demoService.getMockup(publicId);

    if (!mockup) {
      return res.status(404).json({ error: 'Mockup not found' });
    }

    res.json({ mockup });
  } catch (err) {
    console.error('❌ Error getting mockup:', err.message);
    res.status(500).json({ error: 'Error getting mockup: ' + err.message });
  }
});

// Create a new mockup
app.post('/api/demo-mockups', async (req, res) => {
  try {
    const { title, viewMode, config, messages } = req.body;
    const mockup = await demoService.createMockup({ title, viewMode, config, messages });
    res.status(201).json({ success: true, mockup });
  } catch (err) {
    console.error('❌ Error creating mockup:', err.message);
    res.status(500).json({ error: 'Error creating mockup: ' + err.message });
  }
});

// Update a mockup
app.patch('/api/demo-mockups/:publicId', async (req, res) => {
  try {
    const { publicId } = req.params;
    const { title, viewMode, config, messages } = req.body;

    const mockup = await demoService.updateMockup(publicId, { title, viewMode, config, messages });

    if (!mockup) {
      return res.status(404).json({ error: 'Mockup not found' });
    }

    res.json({ mockup });
  } catch (err) {
    console.error('❌ Error updating mockup:', err.message);
    res.status(500).json({ error: 'Error updating mockup: ' + err.message });
  }
});

// Delete a mockup
app.delete('/api/demo-mockups/:publicId', async (req, res) => {
  try {
    const { publicId } = req.params;
    const deleted = await demoService.deleteMockup(publicId);

    if (!deleted) {
      return res.status(404).json({ error: 'Mockup not found' });
    }

    res.json({ success: true, message: 'Mockup deleted' });
  } catch (err) {
    console.error('❌ Error deleting mockup:', err.message);
    res.status(500).json({ error: 'Error deleting mockup: ' + err.message });
  }
});

// Parse free-text conversation using Claude
app.post('/api/demo-mockups/parse', async (req, res) => {
  try {
    const { text, language = 'en' } = req.body;

    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Text is required' });
    }

    const systemPrompt = `You are a conversation parser. Parse the following conversation text into a structured JSON array of messages.

OUTPUT FORMAT:
Return a JSON array where each message has:
- "id": unique string (use "msg_1", "msg_2", etc.)
- "senderName": string (detected speaker name)
- "text": string (the message content, preserve exactly)
- "side": "left" or "right" (first speaker = "right" as user, second speaker = "left" as agent, then alternate)
- "timestamp": string (formatted like "10:32 AM" or "Jan 15, 10:32 AM" if date is specified)

PARSING RULES:
1. Detect speaker names from patterns like "Name:" or "Name says:" at start of lines
2. If no clear names, use "User" and "Agent"
3. First speaker goes to "right" (user side), responses go to "left" (agent side)
4. Preserve original text exactly, including line breaks within a message
5. Language context: ${language === 'he' ? 'Hebrew (RTL text expected)' : 'English (LTR text expected)'}

DATE MARKERS:
- Look for date markers in brackets like [Monday], [Jan 15], [Yesterday], [2 days ago], [Tuesday 14:30]
- When you see a date marker, apply that date/time to subsequent messages until a new marker appears
- Date markers are NOT part of the message text - exclude them from output
- If no date markers exist, generate realistic times starting at 10:30 AM, incrementing 1-3 minutes
- For multi-day conversations, include the date in timestamp like "Jan 15, 10:32 AM"

EXAMPLE INPUT WITH DATE MARKERS:
[Monday]
John: Hello, I need help
Agent: Hi John! How can I assist you today?
[Tuesday 14:00]
John: Following up on my request
Agent: Of course! Let me check that for you.

EXAMPLE OUTPUT:
[
  {"id":"msg_1","senderName":"John","text":"Hello, I need help","side":"right","timestamp":"Mon, 10:30 AM"},
  {"id":"msg_2","senderName":"Agent","text":"Hi John! How can I assist you today?","side":"left","timestamp":"Mon, 10:31 AM"},
  {"id":"msg_3","senderName":"John","text":"Following up on my request","side":"right","timestamp":"Tue, 2:00 PM"},
  {"id":"msg_4","senderName":"Agent","text":"Of course! Let me check that for you.","side":"left","timestamp":"Tue, 2:02 PM"}
]`;

    const rawResponse = await llmService.claude.sendOneShot(systemPrompt, text, {
      jsonOutput: true,
      maxTokens: 4096
    });
    const response = (rawResponse && typeof rawResponse === 'object' && 'text' in rawResponse) ? rawResponse.text : rawResponse;

    // Parse the response
    let messages;
    try {
      // Clean up potential markdown code blocks
      let cleanResponse = response.trim();
      if (cleanResponse.startsWith('```')) {
        cleanResponse = cleanResponse.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      }
      messages = JSON.parse(cleanResponse);
    } catch (parseErr) {
      console.error('❌ Failed to parse Claude response:', parseErr.message);
      return res.status(500).json({
        success: false,
        error: 'Failed to parse conversation',
        rawResponse: response
      });
    }

    res.json({ success: true, messages });
  } catch (err) {
    console.error('❌ Error parsing conversation:', err.message);
    res.status(500).json({ error: 'Error parsing conversation: ' + err.message });
  }
});

// Upload logo image for demo mockup
app.post('/api/demo-mockups/upload-logo', upload.single('logo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const fs = require('fs');
    const { v4: uuidv4 } = require('uuid');

    // Create uploads directory if it doesn't exist
    const uploadsDir = path.join(__dirname, 'public', 'uploads', 'demo-logos');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    // Generate unique filename
    const ext = path.extname(req.file.originalname) || '.png';
    const filename = `${uuidv4()}${ext}`;
    const filepath = path.join(uploadsDir, filename);

    // Write file
    fs.writeFileSync(filepath, req.file.buffer);

    // Return URL path
    const url = `/uploads/demo-logos/${filename}`;
    res.json({ success: true, url });
  } catch (err) {
    console.error('❌ Error uploading logo:', err.message);
    res.status(500).json({ error: 'Error uploading logo: ' + err.message });
  }
});

// Lybi contact form
const { sendLybiContactEmail, sendAspectContactEmail, sendAgentErrorEmail } = require('./services/email.service');

app.post('/api/lybi/contact', async (req, res) => {
  const { name, email, company, message } = req.body;
  if (!name || !email) {
    return res.status(400).json({ error: 'Name and email are required' });
  }
  try {
    await sendLybiContactEmail({ name, email, company, message });
    console.log(`✅ Lybi contact email sent from ${name} <${email}>`);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error sending Lybi contact email:', err.message);
    res.status(500).json({ error: 'Failed to send email' });
  }
});

app.post('/api/aspect/contact', async (req, res) => {
  const { name, email, company, message } = req.body;
  if (!name || !email) {
    return res.status(400).json({ error: 'Name and email are required' });
  }
  try {
    await sendAspectContactEmail({ name, email, company, message });
    console.log(`✅ Aspect contact email sent from ${name} <${email}>`);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error sending Aspect contact email:', err.message);
    res.status(500).json({ error: 'Failed to send email' });
  }
});

const PORT = process.env.PORT || 3000;

// ─────────────────────────────────────────────────────────────────────────────
// PODCAST ROUTES
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_SUMMARY_PROMPT = `You are processing a podcast transcript about menopause. Your task is to extract and organize only the medically and health-relevant content from this transcript.

Instructions:
1. IGNORE: Small talk, jokes, advertisements, off-topic conversations, greetings, and any content unrelated to menopause, women's health, or relevant medical topics.
2. EXTRACT: All information about menopause symptoms, treatments, hormonal changes, medical research, expert recommendations, nutrition, lifestyle advice, mental health aspects, and related women's health topics.
3. ORGANIZE the extracted content into clear, structured sections.

Please structure your summary as follows:

## Key Topics Covered
[List the main menopause-related topics discussed in this episode]

## Medical & Health Information
[Symptoms discussed, hormonal changes, medical facts, research findings]

## Treatments & Therapies
[HRT, alternative treatments, medications, lifestyle interventions mentioned]

## Expert Advice & Recommendations
[Practical advice given to listeners]

## Nutrition & Lifestyle
[Diet, exercise, sleep, and wellness recommendations]

## Important Questions Addressed
[Key questions raised and answered during the episode]

## Key Takeaways
[2-5 most important insights from this episode]

Be concise and clinical. Use bullet points where appropriate. Only include information that would be valuable for someone seeking to understand menopause and women's health.`;

/**
 * GET /api/podcast/upload-url
 * Generate a GCS resumable upload URI for direct browser-to-GCS upload.
 * Uses resumable upload (no iam.signBlob permission needed, unlike signed URLs).
 * Creates an episode record and returns the upload URI + episode ID.
 *
 * Query params: filename, mimeType, fileSize, title
 */
app.get('/api/podcast/upload-url', async (req, res) => {
  try {
    const { filename, mimeType, fileSize, title } = req.query;
    if (!filename || !mimeType) {
      return res.status(400).json({ error: 'filename and mimeType are required' });
    }

    const storageService = require('./services/storage.service');
    const timestamp = Date.now();
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const gcsPath = `podcast-episodes/${timestamp}-${safeName}`;

    // Create a resumable upload session — no signing permission required,
    // works with any Cloud Run / ADC service account that has storage write access.
    const bucket = storageService.getBucket();
    const origin = req.headers.origin || 'https://aspect-agents.web.app';
    const [uploadUrl] = await bucket.file(gcsPath).createResumableUpload({
      metadata: { contentType: mimeType },
      origin,
    });

    // Create the episode record immediately so client gets an ID
    const episode = await podcastService.createEpisode({
      title: title || filename,
      audioFileName: filename,
      audioFileUrl: gcsPath,
      audioFileSize: fileSize ? parseInt(fileSize) : null,
      audioMimeType: mimeType,
    });

    console.log(`✅ Resumable upload URL created for podcast episode ${episode.id}: ${gcsPath}`);
    res.json({ uploadUrl, gcsPath, episode });
  } catch (err) {
    console.error('❌ Podcast upload URL error:', err.message);
    res.status(500).json({ error: 'Failed to generate upload URL: ' + err.message });
  }
});

/**
 * GET /api/podcast/episodes
 * List all podcast episodes.
 */
app.get('/api/podcast/episodes', async (req, res) => {
  try {
    const episodes = await podcastService.listEpisodes();
    res.json({ episodes });
  } catch (err) {
    console.error('❌ Podcast list error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/podcast/episodes/:id
 * Get a single episode by ID.
 */
app.get('/api/podcast/episodes/:id', async (req, res) => {
  try {
    const episode = await podcastService.getEpisode(req.params.id);
    if (!episode) return res.status(404).json({ error: 'Episode not found' });
    res.json({ episode });
  } catch (err) {
    console.error('❌ Podcast get error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /api/podcast/episodes/:id
 * Delete an episode record (does not delete GCS files).
 */
app.delete('/api/podcast/episodes/:id', async (req, res) => {
  try {
    const episode = await podcastService.deleteEpisode(req.params.id);
    if (!episode) return res.status(404).json({ error: 'Episode not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Podcast delete error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/voice/transcribe
 * Transcribe a short audio clip from the chat "Press to Talk" button.
 * Accepts multipart/form-data with a single `audio` file field.
 * Returns { text: "..." } synchronously (short recordings only — up to ~2 min).
 */
app.post('/api/voice/transcribe', uploadAudio.single('audio'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No audio file uploaded' });
    }

    const { buffer, originalname, mimetype } = req.file;
    console.log(`🎙️ Voice transcribe request: ${originalname} (${(buffer.length / 1024).toFixed(0)}KB, ${mimetype})`);

    const text = await transcriptionService.transcribeWithOpenAI(buffer, originalname || 'recording.webm', mimetype || 'audio/webm');

    console.log(`✅ Voice transcription complete: "${text.substring(0, 80)}..."`);
    res.json({ text: text.trim() });

  } catch (err) {
    console.error('❌ Voice transcription error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/podcast/episodes/:id/transcribe
 * Start async transcription. Returns immediately with status 'pending'.
 * Client should poll GET /api/podcast/episodes/:id for status updates.
 *
 * Body: { provider: 'openai' | 'google' }
 */
app.post('/api/podcast/episodes/:id/transcribe', async (req, res) => {
  try {
    const { id } = req.params;
    const { provider = 'openai' } = req.body;

    const episode = await podcastService.getEpisode(id);
    if (!episode) return res.status(404).json({ error: 'Episode not found' });
    if (!episode.audio_file_url) return res.status(400).json({ error: 'No audio file on this episode' });

    if (episode.transcript_status === 'running' || episode.transcript_status === 'pending') {
      return res.status(409).json({ error: 'Transcription already in progress' });
    }

    // Mark as pending and return immediately
    await podcastService.updateTranscriptStatus(id, { status: 'pending', provider });
    res.json({ success: true, status: 'pending' });

    // Fire-and-forget async transcription
    _runTranscriptionAsync(id, episode, provider).catch(err => {
      console.error(`❌ Transcription job ${id} crashed:`, err.message);
    });
  } catch (err) {
    console.error('❌ Transcribe start error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Async transcription worker — runs in background after route responds.
 */
async function _runTranscriptionAsync(id, episode, provider) {
  try {
    await podcastService.updateTranscriptStatus(id, { status: 'running', provider });

    const storageService = require('./services/storage.service');

    // Download audio from GCS
    console.log(`📥 [Podcast] Downloading audio for episode ${id} from GCS...`);
    const audioBuffer = await storageService.downloadFile(episode.audio_file_url);

    let transcriptText;
    if (provider === 'google') {
      transcriptText = await transcriptionService.transcribeWithGoogle(
        audioBuffer,
        episode.audio_file_name,
        episode.audio_mime_type
      );
    } else {
      transcriptText = await transcriptionService.transcribeWithOpenAI(
        audioBuffer,
        episode.audio_file_name,
        episode.audio_mime_type
      );
    }

    // Save transcript text to GCS
    const ts = Date.now();
    const baseName = (episode.audio_file_name || 'episode').replace(/\.[^.]+$/, '');
    const transcriptPath = `podcast-episodes/transcripts/${ts}-${baseName}.txt`;
    const transcriptBuffer = Buffer.from(transcriptText, 'utf-8');
    const bucket = storageService.getBucket();
    await bucket.file(transcriptPath).save(transcriptBuffer, {
      metadata: { contentType: 'text/plain; charset=utf-8' },
    });

    await podcastService.updateTranscriptStatus(id, {
      status: 'completed',
      provider,
      url: transcriptPath,
      text: transcriptText,
    });

    console.log(`✅ [Podcast] Episode ${id} transcription complete (${transcriptText.length} chars)`);
  } catch (err) {
    console.error(`❌ [Podcast] Episode ${id} transcription failed:`, err.message);
    await podcastService.updateTranscriptStatus(id, {
      status: 'failed',
      error: err.message,
    });
  }
}

/**
 * POST /api/podcast/episodes/:id/summarize
 * Summarize the transcript using the chosen LLM provider/model.
 * Synchronous — waits for the LLM response.
 *
 * Body: { provider: 'openai'|'google'|'anthropic', model: string, prompt: string }
 */
app.post('/api/podcast/episodes/:id/summarize', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      provider = 'anthropic',
      model = 'claude-opus-4-6',
      prompt = DEFAULT_SUMMARY_PROMPT,
    } = req.body;

    const episode = await podcastService.getEpisode(id);
    if (!episode) return res.status(404).json({ error: 'Episode not found' });
    if (!episode.transcript_text) {
      return res.status(400).json({ error: 'No transcript available. Run transcription first.' });
    }

    await podcastService.updateSummaryStatus(id, { status: 'running', provider, model, prompt });

    let summaryText;
    try {
      summaryText = await llmService.sendOneShot(prompt, episode.transcript_text, {
        model,
        maxTokens: 8192,
        context: 'podcast-summarize',
      });
    } catch (llmErr) {
      await podcastService.updateSummaryStatus(id, { status: 'failed', error: llmErr.message });
      return res.status(500).json({ error: 'LLM summarization failed: ' + llmErr.message });
    }

    // Save summary to GCS
    const storageService = require('./services/storage.service');
    const ts = Date.now();
    const baseName = (episode.audio_file_name || 'episode').replace(/\.[^.]+$/, '');
    const summaryPath = `podcast-episodes/summaries/${ts}-${baseName}-summary.md`;
    const bucket = storageService.getBucket();
    await bucket.file(summaryPath).save(Buffer.from(summaryText, 'utf-8'), {
      metadata: { contentType: 'text/markdown; charset=utf-8' },
    });

    const updated = await podcastService.updateSummaryStatus(id, {
      status: 'completed',
      provider,
      model,
      prompt,
      url: summaryPath,
      text: summaryText,
    });

    res.json({ success: true, episode: updated });
  } catch (err) {
    console.error('❌ Summarize error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/podcast/default-summary-prompt
 * Returns the default summarization prompt so the client can pre-fill it.
 */
app.get('/api/podcast/default-summary-prompt', (req, res) => {
  res.json({ prompt: DEFAULT_SUMMARY_PROMPT });
});

/**
 * POST /api/podcast/episodes/:id/add-to-kb
 * Add the episode summary to a knowledge base as a text file.
 *
 * Body: { kbId: number }
 */
app.post('/api/podcast/episodes/:id/add-to-kb', async (req, res) => {
  try {
    const { id } = req.params;
    const { kbId } = req.body;

    if (!kbId) return res.status(400).json({ error: 'kbId is required' });

    const episode = await podcastService.getEpisode(id);
    if (!episode) return res.status(404).json({ error: 'Episode not found' });
    if (!episode.summary_text) {
      return res.status(400).json({ error: 'No summary available. Run summarization first.' });
    }

    const kb = await kbService.getKnowledgeBaseById(parseInt(kbId));
    if (!kb) return res.status(404).json({ error: 'Knowledge base not found' });

    const baseName = (episode.audio_file_name || episode.title || 'episode').replace(/\.[^.]+$/, '');
    const filename = `${baseName}-summary.md`;
    const buffer = Buffer.from(episode.summary_text, 'utf-8');
    const mimetype = 'text/markdown';

    console.log(`📤 Adding podcast summary to KB ${kbId}: ${filename} (${buffer.length} bytes)`);

    const dbFile = await kbService.uploadFile(parseInt(kbId), buffer, filename, mimetype, []);

    console.log(`✅ Podcast summary added to KB - DB ID: ${dbFile.id}`);
    res.json({ success: true, file: { id: dbFile.id, fileName: dbFile.fileName, fileSize: dbFile.fileSize } });
  } catch (err) {
    console.error('❌ Add to KB error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Admin: Billing

/**
 * GET /api/admin/billing
 * Fetch current month billing from all providers.
 */
app.get('/api/admin/billing', async (req, res) => {
  try {
    const data = await billingService.getAllBilling();
    res.json(data);
  } catch (err) {
    console.error('Billing fetch error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Agent Settings admin routes

/**
 * GET /api/admin/agents/:agentName/settings
 * Returns editable agent settings (currently: contact_email).
 */
app.get('/api/admin/agents/:agentName/settings', async (req, res) => {
  try {
    const agent = await conversationService.getAgentByName(req.params.agentName);
    res.json({ contactEmail: agent.contactEmail || '' });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

/**
 * PATCH /api/admin/agents/:agentName/settings
 * Update editable agent settings.
 * Body: { contactEmail: "a@x.com,b@x.com" }
 */
app.patch('/api/admin/agents/:agentName/settings', async (req, res) => {
  try {
    const { agentName } = req.params;
    const { contactEmail } = req.body;
    await conversationService.updateAgentContactEmail(agentName, contactEmail);
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ Failed to update agent settings:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Provider Config (API Keys) admin routes

/**
 * GET /api/admin/provider-config
 * List all API keys with sources and masked values.
 */
app.get('/api/admin/provider-config', async (req, res) => {
  try {
    const configs = await providerConfigService.list();
    res.json(configs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/provider-config/:key
 * Set a config value in DB (overrides env var).
 */
app.post('/api/admin/provider-config/:key', async (req, res) => {
  try {
    const { key } = req.params;
    const { value } = req.body;
    await providerConfigService.set(key, value);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * DELETE /api/admin/provider-config/:key
 * Remove DB override — falls back to env var.
 */
app.delete('/api/admin/provider-config/:key', async (req, res) => {
  try {
    const { key } = req.params;
    await providerConfigService.delete(key);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== TEST RUNNER ENDPOINTS (Automated Agent Testing) ==========

// List test runs (with optional filters)
app.get('/api/admin/test-runs', async (req, res) => {
  try {
    const { type, agentName, status } = req.query;
    const runs = await testRunnerService.listRuns({ type, agentName, status });
    res.json({ runs });
  } catch (err) {
    console.error('Error listing test runs:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get a single test run
app.get('/api/admin/test-runs/:id', async (req, res) => {
  try {
    const run = await testRunnerService.getRun(parseInt(req.params.id));
    if (!run) return res.status(404).json({ error: 'Not found' });
    res.json(run);
  } catch (err) {
    console.error('Error getting test run:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Create a new test run
app.post('/api/admin/test-runs', async (req, res) => {
  try {
    const { type, agentName, input } = req.body;
    if (!type || !agentName) {
      return res.status(400).json({ error: 'type and agentName are required' });
    }
    const run = await testRunnerService.createRun({ type, agentName, input });
    res.json(run);
  } catch (err) {
    console.error('Error creating test run:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Execute a test run (triggers LLM call)
app.post('/api/admin/test-runs/:id/execute', async (req, res) => {
  try {
    const run = await testRunnerService.getRun(parseInt(req.params.id));
    if (!run) return res.status(404).json({ error: 'Not found' });

    let result;
    switch (run.type) {
      case 'individuals':
        result = await testRunnerService.generateIndividuals(run.id);
        break;
      // case 'review': (future)
      default:
        return res.status(400).json({ error: `Unsupported run type: ${run.type}` });
    }
    res.json(result);
  } catch (err) {
    console.error('Error executing test run:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ===== Step 3: Synthetic conversation orchestration (Phase 0) =====

const syntheticUserService = require('./services/synthetic-user.service');

// Upsert a synthetic user from a persona (idempotent)
app.post('/api/admin/test-runner/synthetic-users/upsert', async (req, res) => {
  try {
    const { persona, populationRunId } = req.body || {};
    if (!persona || !persona.id) {
      return res.status(400).json({ error: 'persona with id is required' });
    }
    const result = await syntheticUserService.upsert({ persona, populationRunId: populationRunId || null });
    res.json({ userId: result.user.id, externalId: result.user.externalId, name: result.user.name, created: result.created });
  } catch (err) {
    console.error('Error upserting synthetic user:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Start a synthetic conversation (Phase 0 entry point)
// Creates synthetic user + conversation + test_runs row; returns conversation URL.
app.post('/api/admin/test-runner/conversations/start', async (req, res) => {
  try {
    const { agentName, persona, populationRunId, maxTurns, model } = req.body || {};
    if (!agentName) return res.status(400).json({ error: 'agentName is required' });
    if (!persona || !persona.id) return res.status(400).json({ error: 'persona with id is required' });

    const result = await testRunnerService.startConversation({
      agentName,
      persona,
      populationRunId: populationRunId || null,
      maxTurns,
      model,
    });
    res.json(result);
  } catch (err) {
    console.error('Error starting synthetic conversation:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Generate the synthetic user's next message (pure LLM call, no DB writes).
// Useful for debugging the persona prompt in isolation.
app.post('/api/admin/test-runner/synthetic-user/next-message', async (req, res) => {
  try {
    const { persona, transcript, agentName } = req.body || {};
    if (!agentName) return res.status(400).json({ error: 'agentName is required' });
    if (!persona) return res.status(400).json({ error: 'persona is required' });
    const result = await testRunnerService.generateNextMessage({
      persona,
      transcript: transcript || [],
      agentName,
    });
    res.json(result);
  } catch (err) {
    console.error('Error generating synthetic user message:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Advance ONE turn of a synthetic conversation. Atomic, stateless.
// This is the cockpit's "Next turn" button.
app.post('/api/admin/test-runs/:id/turn', async (req, res) => {
  try {
    const runId = parseInt(req.params.id);
    const result = await testRunnerService.advanceConversationTurn(runId);
    res.json(result);
  } catch (err) {
    console.error('Error advancing conversation turn:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Run a synthetic conversation to completion in the background.
// Fire-and-forget — returns 202 immediately; client polls the run for status.
app.post('/api/admin/test-runs/:id/run-to-completion', async (req, res) => {
  try {
    const runId = parseInt(req.params.id);
    const run = await testRunnerService.getRun(runId);
    if (!run) return res.status(404).json({ error: 'Not found' });
    if (run.type !== 'conversation') {
      return res.status(400).json({ error: `Run type "${run.type}" not supported for run-to-completion` });
    }
    if (['completed', 'failed', 'cancelled'].includes(run.status)) {
      return res.json({ run, alreadyTerminal: true });
    }

    // Fire-and-forget. Errors are logged + persisted to the run row by the loop.
    setImmediate(() => {
      testRunnerService.runConversationToCompletion(runId).catch(err => {
        console.error(`❌ run-to-completion (run=${runId}) crashed:`, err.message);
      });
    });

    res.status(202).json({ runId, status: 'running', message: 'Loop started — poll the run row for progress' });
  } catch (err) {
    console.error('Error starting run-to-completion:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Cancel a running synthetic conversation. Cooperative — the loop checks
// the flag between turns and exits cleanly.
app.post('/api/admin/test-runs/:id/cancel', async (req, res) => {
  try {
    const runId = parseInt(req.params.id);
    const result = await testRunnerService.cancelConversationRun(runId);
    if (!result) return res.status(404).json({ error: 'Not found' });
    res.json(result);
  } catch (err) {
    console.error('Error cancelling run:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Update a test run's input (e.g. rename)
app.patch('/api/admin/test-runs/:id', async (req, res) => {
  try {
    const result = await testRunnerService.updateRunInput(parseInt(req.params.id), req.body);
    if (!result) return res.status(404).json({ error: 'Not found' });
    res.json(result);
  } catch (err) {
    console.error('Error updating test run:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Save output for a test run (used for populations — no LLM needed)
app.post('/api/admin/test-runs/:id/save-output', async (req, res) => {
  try {
    const run = await testRunnerService.getRun(parseInt(req.params.id));
    if (!run) return res.status(404).json({ error: 'Not found' });
    const result = await testRunnerService.saveOutput(run.id, req.body.output);
    res.json(result);
  } catch (err) {
    console.error('Error saving test run output:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Delete a test run
app.delete('/api/admin/test-runs/:id', async (req, res) => {
  try {
    const deleted = await testRunnerService.deleteRun(parseInt(req.params.id));
    if (!deleted) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting test run:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get test config for an agent (DB with file fallback)
app.get('/api/admin/test-runs/config/:agentName', async (req, res) => {
  try {
    const config = await testRunnerService.getConfig(req.params.agentName);
    if (!config) {
      return res.json({ motivations: [], generatorPrompt: '', userMessageTemplate: '', defaultModel: 'gpt-4o', defaultCount: 10 });
    }
    res.json(config);
  } catch (err) {
    console.error('Error getting test config:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Update test config for an agent
app.put('/api/admin/test-runs/config/:agentName', async (req, res) => {
  try {
    const config = await testRunnerService.getConfig(req.params.agentName);
    if (!config) {
      // Create new config
      const created = await testRunnerService.createConfig({
        agentName: req.params.agentName,
        ...req.body,
      });
      return res.json(created);
    }
    const updated = await testRunnerService.updateConfig(req.params.agentName, req.body);
    res.json(updated);
  } catch (err) {
    console.error('Error updating test config:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ========== LIBRARY ENDPOINTS (KB V2 — vector search, isolated from the old KB system) ==========
//
// The vectors live in this environment's own Postgres (pgvector, table
// kb_vectors — services/kb.vectorStore.service, board #1014). Until 2026-11
// they lived in Pinecone; the /api/pinecone/* paths keep that name so the
// KB screens did not change, but nothing here talks to Pinecone.

const chunkerService = require('./services/kb.chunker.service');
const embeddingService = require('./services/kb.embedding.service');
const vectorStore = require('./services/kb.vectorStore.service');
const kbLibrary = require('./services/kbLibrary.service');
const { libraryFiles, kbLinks, builderAgents, builderAgentVersions } = require('./db/schema');
const { eq, and: drizzleAnd, desc: drizzleDesc } = require('drizzle-orm');

/**
 * Multer decodes multipart filenames as latin1, which mangles UTF-8
 * names (Hebrew, Arabic, accents…) into mojibake — e.g. "הסכם.docx"
 * becomes "×××¡×.docx". Re-decode the bytes as UTF-8 so the real name
 * flows through to the preview title, the DB, and the stored chunks.
 */
function fixUploadName(name) {
  try { return Buffer.from(name, 'latin1').toString('utf8'); }
  catch { return name; }
}

/** A store error carries its HTTP status (503 = migration 075 not run here). */
const kbErrorStatus = err => (err instanceof vectorStore.KbStoreError ? err.status : 500);

// Is the knowledge store usable here? `hasApiKey` / `indexName` keep the
// shape the KB screens read (they predate pgvector).
app.get('/api/pinecone/status', async (req, res) => {
  const s = await vectorStore.getStatus();
  res.json({ configured: s.configured, hasApiKey: s.configured, indexName: s.library, store: s.store, ...(s.error ? { error: s.error } : {}) });
});

// The store, described the way the old index list was: one per environment.
app.get('/api/pinecone/indexes', async (req, res) => {
  const s = await vectorStore.getStatus();
  res.json({
    indexes: [{ name: s.library, dimension: vectorStore.DIMENSIONS, metric: 'cosine', host: 'postgres (pgvector)', status: s.configured ? 'ready' : 'not set up', cloud: 'this environment', region: 'this environment' }],
    activeIndex: s.library,
  });
});

// Index create / delete / activate were Pinecone account operations. The
// store is part of the environment's database — there is nothing to create
// or switch.
const noIndexOps = (req, res) => res.status(410).json({
  error: 'Knowledge bases are stored in this environment\'s database (pgvector) — there are no indexes to create, delete or switch.',
});
app.post('/api/pinecone/indexes', noIndexOps);
app.delete('/api/pinecone/indexes/:name', noIndexOps);
app.post('/api/pinecone/indexes/:name/activate', noIndexOps);

// Preview chunks for a file (no persistence — just extract + chunk)
app.post('/api/pinecone/preview-chunks', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    req.file.originalname = fixUploadName(req.file.originalname);
    const chunkSize = parseInt(req.body.chunkSize) || 1000;
    const chunkOverlap = parseInt(req.body.chunkOverlap) || 200;

    const result = await chunkerService.processFile(
      req.file.buffer, req.file.originalname, req.file.mimetype,
      { chunkSize, chunkOverlap }
    );

    res.json({
      fileName: req.file.originalname,
      fileSize: req.file.size,
      extractedText: result.extractedText,
      pages: result.pages,
      chunks: result.chunks,
      stats: result.stats,
      settings: { chunkSize, chunkOverlap },
    });
  } catch (err) {
    console.error('❌ Chunk preview error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Preview embeddings for a file (chunks + embedding stats, no persistence)
app.post('/api/pinecone/preview-embeddings', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    req.file.originalname = fixUploadName(req.file.originalname);
    const chunkSize = parseInt(req.body.chunkSize) || 1000;
    const chunkOverlap = parseInt(req.body.chunkOverlap) || 200;

    const { chunks, stats: chunkStats } = await chunkerService.processFile(
      req.file.buffer, req.file.originalname, req.file.mimetype,
      { chunkSize, chunkOverlap }
    );

    const estimate = embeddingService.estimateCost(chunks.map(c => c.text));

    res.json({
      fileName: req.file.originalname,
      chunks: chunks.map(c => ({ ...c, estimatedTokens: Math.ceil(c.text.length / 4) })),
      stats: {
        ...chunkStats,
        ...estimate,
        embeddingModel: embeddingService.EMBEDDING_MODEL,
        embeddingDimensions: embeddingService.EMBEDDING_DIMENSIONS,
      },
    });
  } catch (err) {
    console.error('❌ Embedding preview error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Index a single file into a numbered KB (kb-<id>) — full pipeline: chunk → embed → store
app.post('/api/pinecone/index-file', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    req.file.originalname = fixUploadName(req.file.originalname);
    const { kbId, agentId } = req.body;
    if (!kbId) return res.status(400).json({ error: 'kbId is required' });

    const chunkSize = parseInt(req.body.chunkSize) || 1000;
    const chunkOverlap = parseInt(req.body.chunkOverlap) || 200;

    // Step 1: chunk
    const { chunks } = await chunkerService.processFile(
      req.file.buffer, req.file.originalname, req.file.mimetype,
      { chunkSize, chunkOverlap }
    );

    // Step 2: embed
    const { embeddings, totalTokens, cost } = await embeddingService.embedTexts(chunks.map(c => c.text));

    // Step 3: generate a file ID (use timestamp + random for now since this is isolated)
    const fileId = Date.now();

    // Step 4: store the vectors
    const { vectorCount, namespace } = await vectorStore.indexFile({
      kbId: parseInt(kbId),
      fileId,
      fileName: req.file.originalname,
      fileType: req.file.originalname.split('.').pop().toLowerCase(),
      agentId: parseInt(agentId) || 0,
      chunks,
      embeddings,
    });

    res.json({
      success: true,
      fileId,
      fileName: req.file.originalname,
      namespace,
      vectorCount,
      embeddingTokens: totalTokens,
      embeddingCost: cost,
    });
  } catch (err) {
    console.error('❌ Index file error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// Bulk index multiple files into a KB (namespace)
app.post('/api/pinecone/index-bulk', upload.array('files', 200), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'No files uploaded' });
    const { namespace, kbId, agentId } = req.body;
    if (!namespace && !kbId) return res.status(400).json({ error: 'namespace is required' });

    const chunkSize = parseInt(req.body.chunkSize) || 1000;
    const chunkOverlap = parseInt(req.body.chunkOverlap) || 200;

    const results = [];
    let totalVectors = 0;
    let totalCost = 0;
    let failedFiles = [];

    for (const file of req.files) {
      try {
        file.originalname = fixUploadName(file.originalname);
        const { fileId, vectorCount, embeddingTokens: totalTokens, embeddingCost: cost } = await kbLibrary.indexFile({
          namespace, kbId, agentId,
          buffer: file.buffer, fileName: file.originalname, mimetype: file.mimetype, size: file.size,
          chunkSize, chunkOverlap,
        });

        totalVectors += vectorCount;
        totalCost += cost;
        results.push({
          fileName: file.originalname,
          fileId,
          vectorCount,
          embeddingTokens: totalTokens,
          status: 'success',
        });
      } catch (fileErr) {
        console.error(`❌ Bulk index — file "${file.originalname}" failed:`, fileErr.message, fileErr.stack);
        failedFiles.push({ fileName: file.originalname, error: fileErr.message });
        results.push({
          fileName: file.originalname,
          status: 'failed',
          error: fileErr.message,
        });
      }
    }

    res.json({
      totalFiles: req.files.length,
      successCount: results.filter(r => r.status === 'success').length,
      failedCount: failedFiles.length,
      totalVectors,
      totalEmbeddingCost: totalCost,
      results,
      failedFiles,
    });
  } catch (err) {
    console.error('❌ Bulk index error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Every KB with its chunk count
app.get('/api/pinecone/stats', async (req, res) => {
  try {
    res.json(await vectorStore.getStats());
  } catch (err) {
    console.error('❌ KB stats error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// A KB's chunks (supports both kb ID and raw namespace name); a file's, in order, with ?fileId=
app.get('/api/pinecone/namespace/:namespace/vectors', async (req, res) => {
  try {
    const namespace = req.params.namespace;
    const fileId = req.query.fileId ? String(req.query.fileId) : undefined;
    const limit = parseInt(req.query.limit) || 100;
    const vectors = await vectorStore.listVectors(namespace, { fileId, limit });
    res.json({ namespace, vectors, count: vectors.length });
  } catch (err) {
    console.error('❌ List vectors error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// Delete a numbered KB's file vectors (legacy kb-<id> path)
app.delete('/api/pinecone/file/:kbId/:fileId', async (req, res) => {
  try {
    const kbId = parseInt(req.params.kbId);
    const fileId = req.params.fileId;
    const removed = await vectorStore.deleteFile(kbId, fileId);
    res.json({ success: true, message: `Deleted ${removed} vectors of file ${fileId} from kb-${kbId}` });
  } catch (err) {
    console.error('❌ Delete file error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// Delete a numbered KB (legacy kb-<id> path)
app.delete('/api/pinecone/namespace/:kbId', async (req, res) => {
  try {
    const kbId = parseInt(req.params.kbId);
    await vectorStore.deleteNamespace(kbId);
    res.json({ success: true, message: `Deleted namespace kb-${kbId}` });
  } catch (err) {
    console.error('❌ Delete namespace error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// Delete an entire knowledge base by its name (V2 workbench): its vectors
// AND its file records, in one transaction.
app.delete('/api/pinecone/kb/:namespace', async (req, res) => {
  try {
    const ns = req.params.namespace;
    const gone = await kbLibrary.deleteKb(ns);
    res.json({ success: true, message: `Deleted knowledge base "${ns}" (${gone.files} files, ${gone.vectors} chunks)` });
  } catch (err) {
    console.error('❌ Delete KB error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// A KB's vectors, paged, for copying an agent's knowledge into another
// environment (builder/services/agentCopy.js readFromApi). Read-only.
app.get('/api/library/kbs/:namespace/vectors', async (req, res) => {
  try {
    const page = await vectorStore.exportVectors(req.params.namespace, { after: req.query.after || '', limit: req.query.limit });
    res.json({ namespace: req.params.namespace, dimensions: vectorStore.DIMENSIONS, ...page });
  } catch (err) {
    console.error('❌ Export vectors error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// Search (retrieval tester) — accepts namespace names or KB IDs
app.post('/api/pinecone/query', async (req, res) => {
  try {
    const { namespaces, kbIds, query: queryText, topK, scoreThreshold, maxTokens } = req.body;
    const nsInput = namespaces || kbIds;
    if (!nsInput || !queryText) return res.status(400).json({ error: 'namespaces and query are required' });

    const results = await vectorStore.query(
      Array.isArray(nsInput) ? nsInput : [nsInput],
      queryText,
      { topK, scoreThreshold, maxTokens }
    );

    const formattedPrompt = vectorStore.formatForPrompt(results.results);

    res.json({
      ...results,
      formattedPrompt,
    });
  } catch (err) {
    console.error('❌ KB query error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// List indexed files for a namespace (from DB)
app.get('/api/library/files', async (req, res) => {
  try {
    const { namespace, indexName } = req.query;
    if (!namespace) return res.status(400).json({ error: 'namespace is required' });

    const drizzle = db.getDrizzle();
    if (!drizzle) return res.json({ files: [], source: 'unavailable' });

    const idx = indexName || vectorStore.KB_LIBRARY;
    const files = await drizzle
      .select()
      .from(libraryFiles)
      .where(drizzleAnd(eq(libraryFiles.indexName, idx), eq(libraryFiles.namespace, namespace)))
      .orderBy(drizzleDesc(libraryFiles.createdAt));

    res.json({ files, source: 'db' });
  } catch (err) {
    console.error('❌ List library files error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Aggregated per-namespace stats (file count, chunks, embedding cost) for
// the active index — powers the KB rail's summary line.
app.get('/api/library/stats', async (req, res) => {
  try {
    const drizzle = db.getDrizzle();
    if (!drizzle) return res.json({ stats: [] });
    const { sql } = require('drizzle-orm');
    const idx = req.query.indexName || vectorStore.KB_LIBRARY;
    const rows = await drizzle
      .select({
        namespace: libraryFiles.namespace,
        fileCount: sql`count(*)::int`,
        chunkCount: sql`coalesce(sum(${libraryFiles.chunkCount}), 0)::int`,
        cost: sql`coalesce(sum(${libraryFiles.embeddingCost}), 0)::float`,
      })
      .from(libraryFiles)
      .where(eq(libraryFiles.indexName, idx))
      .groupBy(libraryFiles.namespace);
    res.json({ stats: rows });
  } catch (err) {
    console.error('❌ Library stats error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── KB↔agent visibility links (many-to-many) ─────────────────────────
// A KB is a namespace of this environment's vector store. These endpoints
// record which builder agents a namespace is "related to" so the builder
// shows only the relevant KBs per agent. Pure visibility — no owner, no copies.
const KB_ACTIVE_INDEX = () => vectorStore.KB_LIBRARY;

// Scoped KB list. Merges the store's namespaces (live vector counts) +
// library_files aggregates (file count / cost) + this agent's links.
//   scope='linked' (default when agentId given) → only the agent's KBs.
//   scope='all'                                  → every KB + a `linked` flag.
app.get('/api/library/kbs', async (req, res) => {
  try {
    const drizzle = db.getDrizzle();
    const idx = req.query.indexName || KB_ACTIVE_INDEX();
    const agentId = req.query.agentId ? String(req.query.agentId) : null;
    const scope = req.query.scope === 'all' ? 'all' : (agentId ? 'linked' : 'all');

    // The store's namespaces — authoritative existence + live vector counts.
    const nsStats = (await vectorStore.getStats()).namespaces;

    // DB aggregates per namespace (file count / chunk / cost).
    const byNs = new Map();
    if (drizzle) {
      const { sql } = require('drizzle-orm');
      const rows = await drizzle.select({
        namespace:  libraryFiles.namespace,
        fileCount:  sql`count(*)::int`,
        chunkCount: sql`coalesce(sum(${libraryFiles.chunkCount}),0)::int`,
        cost:       sql`coalesce(sum(${libraryFiles.embeddingCost}),0)::float`,
      }).from(libraryFiles).where(eq(libraryFiles.indexName, idx)).groupBy(libraryFiles.namespace);
      for (const r of rows) byNs.set(r.namespace, r);
    }

    // This agent's linked namespaces.
    const linkedSet = new Set();
    if (drizzle && agentId) {
      const links = await drizzle.select({ namespace: kbLinks.namespace })
        .from(kbLinks).where(drizzleAnd(eq(kbLinks.indexName, idx), eq(kbLinks.agentId, agentId)));
      for (const l of links) linkedSet.add(l.namespace);
    }

    // Union of store + db + linked names (a link may point at a
    // namespace whose vectors are gone — still surface it so it can be
    // fixed, matching the picker's "missing" handling).
    const names = new Set([...nsStats.map(n => n.name), ...byNs.keys(), ...linkedSet]);
    let kbs = Array.from(names).map(name => {
      const ns = nsStats.find(n => n.name === name);
      const agg = byNs.get(name) || {};
      return {
        namespace:   name,
        vectorCount: ns ? ns.vectorCount : 0,
        fileCount:   agg.fileCount || 0,
        chunkCount:  agg.chunkCount || 0,
        cost:        agg.cost || 0,
        linked:      linkedSet.has(name),
      };
    });
    if (scope === 'linked') kbs = kbs.filter(k => k.linked);
    kbs.sort((a, b) => a.namespace.localeCompare(b.namespace));
    res.json({ kbs, scope, indexName: idx });
  } catch (err) {
    console.error('❌ KB list error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// Add a KB↔agent link (idempotent).
app.post('/api/library/links', async (req, res) => {
  try {
    const drizzle = db.getDrizzle();
    if (!drizzle) return res.status(500).json({ error: 'Database not available' });
    const { agentId, namespace } = req.body || {};
    const idx = req.body.indexName || KB_ACTIVE_INDEX();
    if (!agentId || !namespace) return res.status(400).json({ error: 'agentId and namespace are required' });
    await drizzle.insert(kbLinks).values({ indexName: idx, namespace, agentId }).onConflictDoNothing();
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ KB link error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Remove a KB↔agent link.
app.delete('/api/library/links', async (req, res) => {
  try {
    const drizzle = db.getDrizzle();
    if (!drizzle) return res.status(500).json({ error: 'Database not available' });
    const { agentId, namespace } = req.body || {};
    const idx = req.body.indexName || KB_ACTIVE_INDEX();
    if (!agentId || !namespace) return res.status(400).json({ error: 'agentId and namespace are required' });
    await drizzle.delete(kbLinks).where(drizzleAnd(
      eq(kbLinks.indexName, idx), eq(kbLinks.namespace, namespace), eq(kbLinks.agentId, agentId)));
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ KB unlink error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Agents linked to a namespace (with display names) — for the workbench.
app.get('/api/library/namespace/:namespace/agents', async (req, res) => {
  try {
    const drizzle = db.getDrizzle();
    if (!drizzle) return res.json({ agents: [] });
    const idx = req.query.indexName || KB_ACTIVE_INDEX();
    const namespace = req.params.namespace;
    const links = await drizzle.select({ agentId: kbLinks.agentId })
      .from(kbLinks).where(drizzleAnd(eq(kbLinks.indexName, idx), eq(kbLinks.namespace, namespace)));
    const ids = links.map(l => l.agentId);
    if (ids.length === 0) return res.json({ agents: [] });
    const { inArray } = require('drizzle-orm');
    const rows = await drizzle.select({
      id: builderAgents.id, slug: builderAgents.slug, body: builderAgentVersions.body,
    }).from(builderAgents)
      .leftJoin(builderAgentVersions, eq(builderAgentVersions.id, builderAgents.activeVersionId))
      .where(inArray(builderAgents.id, ids));
    res.json({ agents: rows.map(a => ({ agentId: a.id, slug: a.slug, name: (a.body && a.body.name) || a.slug })) });
  } catch (err) {
    console.error('❌ KB linked-agents error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Delete a file from the library — its vectors and its record, in one transaction
app.delete('/api/library/files/:id', async (req, res) => {
  try {
    const gone = await kbLibrary.deleteFileByRowId(req.params.id);
    if (!gone) return res.status(404).json({ error: 'File not found' });
    res.json({ success: true, fileName: gone.fileName });
  } catch (err) {
    console.error('❌ Delete library file error:', err.message);
    res.status(kbErrorStatus(err)).json({ error: err.message });
  }
});

// ─── Error center catch-all (task #903, #8) ──────────────────────────────────
// Records what nothing else caught, then behaves exactly as before:
//  - a route error still goes to Express's default handler (next(err));
//  - an unhandled rejection / uncaught exception still ends the process
//    with exit code 1, as Node's default does — after the record is
//    written (or 2 s at most).
const errorCenterCatchAll = require('./builder/services/errorCenter');
// Email Shlomi when a serious error first appears in a customer conversation (#903, step 6).
require('./builder/services/errorAlerts').register();
app.use(errorCenterCatchAll.expressCatchAll());
errorCenterCatchAll.installCrashHandlers();

// ─────────────────────────────────────────────────────────────────────────────
// Initialize database and start server
async function startServer() {
  try {
    // Initialize database connection
    console.log('🔄 Initializing database connection...');
    await db.initialize();
    console.log('✅ Database connected successfully');

    // Initialize email scheduler with db pool (for batch email queries)
    emailScheduler.initialize(db);

    // Initialize DataReloadService — register all agent-specific reloaders
    const dataReloadService = new DataReloadService(db);
    require('./agents/zer4u/data-reload').register(dataReloadService);
    require('./agents/newdeli/data-reload').register(dataReloadService);
    require('./agents/thestock/data-reload').register(dataReloadService);
    require('./agents/hypertoy/data-reload').register(dataReloadService);
    require('./agents/zolstock/data-reload').register(dataReloadService);
    require('./agents/tevanaot/data-reload').register(dataReloadService);
    require('./agents/superhist/data-reload').register(dataReloadService);
    require('./agents/bigud/data-reload').register(dataReloadService);
    require('./agents/idan2000/data-reload').register(dataReloadService);
    app.set('dataReloadService', dataReloadService);
    // Aspect Intelligence reuses this same service's getDataInfo() for its
    // per-dataset "data through" freshness lookup (see
    // insights/services/investigation.service.js) instead of a bespoke query.
    require('./insights/services/investigation.service').setDataReloadService(dataReloadService);
    await dataReloadService.cleanupStaleRuns();
    // Auto-complete a swap if a worker died right after MVs (no manual re-run needed).
    dataReloadService.startSelfHealLoop();
    dataReloadService.startPeriodicCleanup();
    dataReloadService.installShutdownHook();

    // Pre-load provider config (API keys) into memory
    await providerConfigService.initialize();
    console.log('✅ Provider config loaded into memory');

    // Seed default assignees for task board
    await taskService.seedDefaultAssignees();

    // Same for the Aspect task board, in its own database. Wrapped because it
    // is an optional module: a board nobody has switched on must not be able to
    // stop the server booting.
    try {
      const seeded = await require('./taskboard/services/people.service').seed();
      if (seeded) console.log(`✅ Seeded ${seeded} people on the Aspect task board`);
    } catch (err) {
      console.error('[taskboard] could not seed people (non-fatal):', err.message);
    }

    // Configure GCS CORS for direct browser uploads (podcast signed URLs).
    // Not in adc mode: that identity holds files, not bucket settings — the
    // environment's bucket gets its CORS when it is created.
    if (!require('./services/storageAuth').adcOnly()) try {
      const storageService = require('./services/storage.service');
      await storageService.getBucket().setCorsConfiguration([{
        maxAgeSeconds: 3600,
        method: ['GET', 'PUT', 'HEAD'],
        origin: [
          'https://aspect-agents.web.app',
          'https://freeda.ai',
          'https://www.freeda.ai',
          'http://localhost:5173',
          'http://localhost:3000',
        ],
        responseHeader: ['Content-Type', 'Authorization'],
      }]);
      console.log('✅ GCS CORS configured for direct browser uploads');
    } catch (corsErr) {
      console.warn('⚠️ Could not set GCS CORS (non-critical):', corsErr.message);
    }

    // ── Local trigger clock ────────────────────────────────────────
    // In production the clock is driven by a Cloud Scheduler job hitting
    // POST /api/admin/triggers/tick. Locally there is no Cloud
    // Scheduler, so this runs the same tick on an interval — opt-in via
    // TRIGGERS_CLOCK_LOCAL_SEC in .env (e.g. 30).
    //
    // Deliberately NOT enabled by default and NOT on in production: an
    // in-process interval would run on every one of the 1–3 Cloud Run
    // copies at once. The DB lease would stop them overlapping, but
    // three servers all waking up to do the same job is not a design,
    // it's a coincidence that happens to be survivable.
    //
    // It also still respects the clock's own master switch, so setting
    // this alone does not start nudging anybody — you turn the clock on
    // from the Triggers screen when you actually want it running.
    // `TRIGGERS_CLOCK_LOCAL_SEC=<n>` pins the cadence; `TRIGGERS_CLOCK_LOCAL=true`
    // follows whatever interval is set in the Triggers UI.
    const pinnedSec  = parseInt(process.env.TRIGGERS_CLOCK_LOCAL_SEC || '0', 10);
    const localClock = pinnedSec > 0 || /^(1|true|yes)$/i.test(process.env.TRIGGERS_CLOCK_LOCAL || '');
    if (localClock) {
      const triggerClock = require('./services/trigger-clock.service');

      // Self-rescheduling rather than setInterval: the delay is re-read
      // from the clock's settings after every tick, so changing the
      // cadence in the UI takes effect within one cycle without a
      // restart. It also means a slow tick can never overlap itself —
      // the next one is only scheduled once this one has finished.
      const scheduleNext = (ms) => setTimeout(runLocalTick, ms).unref();

      async function runLocalTick() {
        let nextMs = (pinnedSec || 60) * 1000;
        try {
          // The builder-preview restriction is NOT passed from here any
          // more: it lives inside runTick, keyed off the environment, so
          // that every other way of starting a tick (notably the admin
          // "Step once" button) is walled off too.
          const r = await triggerClock.runTick({ holder: 'local-dev' });
          if (!r.skipped) {
            // Closes the tick opened by the clock's own header line, and
            // counts TRIGGERS — the thing that actually did work — not
            // just the agents they were found on.
            const checked = `${r.triggers} trigger${r.triggers === 1 ? '' : 's'} checked`;
            const sent = r.fired === 0 ? 'nothing sent' : `${r.fired} nudge${r.fired === 1 ? '' : 's'} sent`;
            console.log(`⏰ [triggers] tick done — ${checked}, ${sent}, ${r.durationMs}ms`);
          }
          if (!pinnedSec) {
            const s = await triggerClock.getSettings();
            nextMs = s.intervalSeconds * 1000;
          }
        } catch (err) {
          console.error('⏰ [triggers] local tick failed:', err.message);
        }
        scheduleNext(nextMs);
      }

      scheduleNext(2000);   // let the DB settle before the first one
      console.log(pinnedSec
        ? `⏰ Local trigger clock: every ${pinnedSec}s (pinned by TRIGGERS_CLOCK_LOCAL_SEC)`
        : '⏰ Local trigger clock: following the interval set in the Triggers screen');
      console.log('   Still gated by the clock\'s own on/off switch — this only permits it to run.');
    }

    // Data retention: on Cloud Run only, a check every 15 min that sweeps when a period is set
    // and the last sweep is 6 h old — one copy at a time (builder/services/dataRetention.js).
    require('./builder/services/dataRetention').startAutoSweep();

    // Start Express server
    app.listen(PORT, () => {
      console.log(`✅ Agent server running at http://localhost:${PORT}`);
      console.log(`📊 Health check available at http://localhost:${PORT}/health`);
    });
  } catch (error) {
    console.error('❌ Failed to start server:', error.message);
    console.error('💡 The server will continue running, but database features will be unavailable');

    // Start server anyway (allows it to run without database for backward compatibility)
    app.listen(PORT, () => {
      console.log(`⚠️  Agent server running at http://localhost:${PORT} (without database)`);
    });
  }
}

startServer();
