/**
 * Aspect Intelligence admin API — mounted at /api/admin/intelligence (see
 * server.js). Same no-real-auth convention as every other /api/admin/* route
 * in this codebase (not linked from public nav) — nothing new introduced here.
 *
 * Endpoints:
 *   GET  /api/admin/intelligence/agents                            — the Aspect agents for the All screen: registered datasets with an active agents row
 *   GET  /api/admin/intelligence/datasets                          — every registered dataset (enabled or not) + config + insight counts + usage (conversations, Otto / MCP apps)
 *   GET  /api/admin/intelligence/datasets/:id/overview             — one project's Overview page: usage, apps, data range + last load cycle, newest insights
 *   GET  /api/admin/intelligence/datasets/:id/conversations        — its real chat conversations (test traffic excluded), most recent first
 *   GET  /api/admin/intelligence/datasets/:id/apps                 — its custom apps (Otto + MCP-built), archived included
 *   PUT  /api/admin/intelligence/datasets/:id                      — update a dataset's config (enabled, dataModelDescription, brandLabel, bootstrapPrompts, examplePrompts) — auto-snapshots the pre-write content into version history
 *   GET  /api/admin/intelligence/datasets/:id/versions/:section     — version history for one section ('config' | 'prompts'), newest first — see intelligence-config.service.js
 *   POST /api/admin/intelligence/datasets/:id/versions/:section/:savedAt/restore — restores a past version of that section (itself snapshotted first, so undoable)
 *   DELETE /api/admin/intelligence/datasets/:id/versions/:section/:savedAt — removes one version entry (doesn't touch the live config)
 *   POST /api/admin/intelligence/datasets/:id/chat-editor-link       — a named person's link to edit the chat welcome screen with their own AI (task #127; super-admin)
 *   POST /api/admin/intelligence/chat-editor-link                    — the same for EVERY client on one short link, for Aspect's own people (super-admin)
 *   POST /api/admin/intelligence/datasets/:id/generate-description — introspects the real DB schema and drafts a plain-language dataModelDescription (not saved — caller reviews then PUTs it)
 *   POST /api/admin/intelligence/datasets/:id/generate-example-prompt — proposes one new example/hero-chip prompt, distinct from the ones already listed (not saved — caller reviews then adds it)
 *   GET  /api/admin/intelligence/datasets/:id/insights             — full generated-insight list for monitoring/cleanup, across every user session
 *   DELETE /api/admin/intelligence/datasets/:id/insights/:insightId — removes any generated insight regardless of which session owns it
 *   POST /api/admin/intelligence/datasets/:id/insights/:insightId/track — toggles "tracked" on any insight regardless of owner
 *
 * The public /api/insights/* routes are per-session (see storeKey in
 * investigation.service.js) and can't be reused here: this admin page has no
 * single userId to scope by, since it manages content across every
 * anonymous session at once — hence the cross-user delete/track duplicates
 * above (deleteGeneratedAny/setTrackedAny) instead of just forwarding to the
 * public ones. Bootstrap/investigate still reuse the public routes directly.
 */

const express = require('express');
const { and, desc, eq, inArray } = require('drizzle-orm');
const router = express.Router();
const db = require('../../services/db.pg');
const { agents } = require('../../db/schema');
const registry = require('../datasets/registry');
const intelligenceConfigService = require('../services/intelligence-config.service');
const chatWelcome = require('../services/chat-welcome.service');
const chatEditorTokens = require('../services/chat-editor-token.service');
const chatEditorRoutes = require('./chat-editor-mcp.routes');
const { requireSuperAdmin } = require('../../services/super-admin');
const investigationService = require('../services/investigation.service');
const datasetActivityService = require('../services/dataset-activity.service');
const schemaDescriptorService = require('../../services/schema-descriptor.service');
const llmService = require('../../services/llm');

function handleError(res, err, context) {
  const status = err.status || 500;
  if (status >= 500) console.error(`❌ Insights admin ${context}:`, err.message);
  res.status(status).json({ error: err.message });
}

router.get('/datasets', async (_req, res) => {
  try {
    const configs = await intelligenceConfigService.getAllConfigs();
    // Usage counts are extra columns on the overview — if they fail, the
    // datasets (and their on/off switches) must still load.
    const activity = await datasetActivityService.getActivityCounts(configs.map(c => c.id)).catch(err => {
      console.warn(`⚠️  Insights admin activity counts failed: ${err.message}`);
      return {};
    });
    const datasets = await Promise.all(configs.map(async config => {
      const entry = registry.get(config.id);
      const generated = await investigationService.listGeneratedAll(config.id);
      return {
        id: entry.id,
        name: entry.defaultMeta.name,
        description: entry.defaultMeta.description,
        logoText: entry.defaultMeta.logoText,
        gradientFrom: entry.defaultMeta.gradientFrom,
        gradientTo: entry.defaultMeta.gradientTo,
        config,
        insightCount: generated.length,
        trackedCount: generated.filter(i => i.tracked).length,
        activity: activity[config.id] || null,
      };
    }));
    res.json({ datasets });
  } catch (err) {
    handleError(res, err, 'datasets list');
  }
});

/**
 * The Aspect agents, for the All screen (task #123): every registered
 * Intelligence dataset that has an active row in the `agents` table, newest
 * first. The registry is what makes an agent an Aspect one — the same database
 * still holds other platforms' agents, and none of them has an Intelligence
 * dataset, so none of them can appear here.
 */
router.get('/agents', async (_req, res) => {
  try {
    const rows = await db.getDrizzle()
      .select({ id: agents.id, slug: agents.urlSlug, name: agents.name })
      .from(agents)
      .where(and(eq(agents.isActive, true), inArray(agents.urlSlug, registry.all().map(e => e.id))))
      .orderBy(desc(agents.id));
    const configs = new Map((await intelligenceConfigService.getAllConfigs()).map(c => [c.id, c]));
    res.json({
      agents: rows.map(row => {
        const entry = registry.get(row.slug);
        return {
          slug: row.slug,
          name: row.name,
          about: entry.about || entry.defaultMeta.description,
          demo: Boolean(entry.demo),
          intelligence: Boolean(configs.get(row.slug)?.enabled),
        };
      }),
    });
  } catch (err) {
    handleError(res, err, 'agents list');
  }
});

/**
 * One project's own Overview (Intelligence > Overview in that client's admin):
 * usage, apps, data freshness, and the newest insights — everything the
 * cross-client table has for it, plus what only fits on a page of its own.
 */
router.get('/datasets/:id/overview', async (req, res) => {
  try {
    const id = req.params.id;
    const entry = registry.get(id);
    if (!entry) return res.status(404).json({ error: `Unknown dataset: ${id}` });

    const dataReloadService = req.app.get('dataReloadService');
    const hasLoader = !!dataReloadService?.reloaders?.[id];
    const [generated, activity, dataInfo, cycles] = await Promise.all([
      investigationService.listGeneratedAll(id),
      datasetActivityService.getActivityCounts([id]).then(a => a[id]).catch(() => null),
      hasLoader ? dataReloadService.getDataInfo(id).catch(() => null) : null,
      hasLoader ? dataReloadService.getLastCycles().catch(() => ({})) : {},
    ]);

    // Generated ids are `investigate-<ms>` — the only creation time they carry.
    const createdMs = i => Number(String(i.id).split('-')[1]) || 0;
    const recentInsights = [...generated]
      .sort((a, b) => createdMs(b) - createdMs(a))
      .slice(0, 5)
      .map(i => ({
        id: i.id,
        headline: i.headline,
        category: i.category,
        categoryLabel: i.categoryLabel,
        impactValue: i.impactValue,
        impactDirection: i.impactDirection,
        tracked: !!i.tracked,
        createdAt: createdMs(i) || null,
      }));

    res.json({
      id,
      insightCount: generated.length,
      trackedCount: generated.filter(i => i.tracked).length,
      activity,
      data: dataInfo && {
        firstDataDate: dataInfo.firstDataDate || null,
        lastDataDate: dataInfo.lastDataDate || null,
        lastLoadAt: dataInfo.lastRun?.completed_at || null,
      },
      lastCycle: cycles?.[id] || null,
      recentInsights,
    });
  } catch (err) {
    handleError(res, err, 'dataset overview');
  }
});

router.get('/datasets/:id/conversations', async (req, res) => {
  try {
    if (!registry.get(req.params.id)) return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 300, 1), 1000);
    res.json({ conversations: await datasetActivityService.listConversations(req.params.id, { limit }) });
  } catch (err) {
    handleError(res, err, 'dataset conversations');
  }
});

router.get('/datasets/:id/apps', async (req, res) => {
  try {
    if (!registry.get(req.params.id)) return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });
    res.json({ apps: await datasetActivityService.listApps(req.params.id) });
  } catch (err) {
    handleError(res, err, 'dataset apps');
  }
});

router.put('/datasets/:id', async (req, res) => {
  try {
    const { expectedRev, ...patch } = req.body || {};
    // The chat welcome screen (task #127) saves through the same rules as its
    // other two editors, so a tile saved here keeps its tab.
    if (Array.isArray(patch.quickQuestions) || Array.isArray(patch.chatCategories)) {
      const current = await intelligenceConfigService.getConfig(req.params.id);
      if (!current) return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });
      Object.assign(patch, chatWelcome.normalize(
        Array.isArray(patch.quickQuestions) ? patch.quickQuestions : current.quickQuestions,
        Array.isArray(patch.chatCategories) ? patch.chatCategories : current.chatCategories,
      ));
    }
    const updated = await intelligenceConfigService.setConfig(req.params.id, patch, { by: 'Admin page', expectedRev });
    if (!updated) return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });
    res.json({ id: req.params.id, config: updated });
  } catch (err) {
    handleError(res, err, 'update config');
  }
});

/**
 * A personal link to edit the chat welcome screen with one's own AI (task
 * #127) — issued here, by us, to a named person; their changes are recorded
 * under that name. The link is on the public site (Hosting proxies it), never
 * the backend's address.
 */
// A link is an editing key, so issuing one needs the super-admin key (the
// admin page sends it once unlocked) — the rest of this router is open.
router.post('/datasets/:id/chat-editor-link', requireSuperAdmin, async (req, res) => {
  try {
    if (!registry.get(req.params.id)) return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });
    if (!await chatEditorTokens.isOpen(req.params.id)) {
      return res.status(403).json({ error: 'Switch on the module "Chat questions with your own AI" for this client first.' });
    }
    const token = await chatEditorTokens.issue(req.params.id, req.body?.person);
    res.json({ url: chatEditorRoutes.linkFor(req, req.params.id, token) });
  } catch (err) {
    handleError(res, err, 'chat editor link');
  }
});

/** One short link for every client's screen (Shlomi, 2026-12-17: Itzik names the client in the conversation). */
router.post('/chat-editor-link', requireSuperAdmin, async (req, res) => {
  try {
    const token = await chatEditorTokens.issueForAll(req.body?.person);
    res.json({ url: chatEditorRoutes.allClientsLinkFor(req, token) });
  } catch (err) {
    handleError(res, err, 'chat editor link (all clients)');
  }
});

router.get('/datasets/:id/versions/:section', async (req, res) => {
  const versions = await intelligenceConfigService.getHistory(req.params.id, req.params.section);
  if (versions === null) return res.status(404).json({ error: `Unknown dataset or section: ${req.params.id}/${req.params.section}` });
  res.json({ versions });
});

router.post('/datasets/:id/versions/:section/:savedAt/restore', async (req, res) => {
  try {
    const savedAt = Number(req.params.savedAt);
    const updated = await intelligenceConfigService.restoreVersion(req.params.id, req.params.section, savedAt, { by: 'Admin page', note: 'Restored an earlier version' });
    if (!updated) return res.status(404).json({ error: 'Unknown dataset, section, or version' });
    res.json({ id: req.params.id, config: updated });
  } catch (err) {
    handleError(res, err, 'restore version');
  }
});

router.delete('/datasets/:id/versions/:section/:savedAt', async (req, res) => {
  try {
    const savedAt = Number(req.params.savedAt);
    const removed = await intelligenceConfigService.deleteVersion(req.params.id, req.params.section, savedAt);
    if (removed === null) return res.status(404).json({ error: `Unknown dataset or section: ${req.params.id}/${req.params.section}` });
    if (!removed) return res.status(404).json({ error: 'Unknown version' });
    res.json({ deleted: true });
  } catch (err) {
    handleError(res, err, 'delete version');
  }
});

// Lets a non-technical client fill in "Data model description" without
// knowing anything about the database — introspects the dataset's real
// schema (same schemaDescriptorService used for SQL generation) and asks
// the model to condense it into the short, plain-language paragraph shape
// investigation.service.js's prompts expect. Returns a DRAFT only — the
// admin still reviews and clicks Save, nothing is persisted here.
router.post('/datasets/:id/generate-description', async (req, res) => {
  try {
    const entry = registry.get(req.params.id);
    if (!entry) return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });

    const technicalDescription = await schemaDescriptorService.generateSchemaDescription(entry.schemaName, entry.getPool());

    const systemPrompt = `You are helping a non-technical business owner configure an AI data-analysis tool. You are given a detailed, technical description of their database schema (table names, column names, types). Rewrite it as ONE short paragraph (3-5 sentences) in plain business language for an AI planning agent to read — no table names, no column names, no SQL or technical jargon.

Follow this exact shape: start with what the core data represents, then "Common measures: ..." (the business metrics available — e.g. revenue, profit, quantity sold, inventory levels), then "Common dimensions: ..." (the ways the data can be broken down or grouped — e.g. store, product, date, customer).

Example of the target style: "a facts table with sales, inventory, and target rows (record types), joined to products, stores/warehouses, and customers. Common measures: revenue (ex VAT), profit, margin %, units sold, target attainment %, inventory value/units, loyalty signups. Common dimensions: store, region, branch, product, product family, date (day/week/month/quarter), cashier, campaign, customer city."

Respond with ONLY the paragraph text — no preamble, no markdown, no quotes around it.`;

    const draft = await llmService.sendOneShot(systemPrompt, `Technical schema description:\n\n${technicalDescription}`, {
      model: 'claude-sonnet-4-6', maxTokens: 500, context: 'intelligence_generate_description',
    });

    res.json({ dataModelDescription: String(draft).trim() });
  } catch (err) {
    handleError(res, err, 'generate description');
  }
});

// Proposes one new example prompt (hero chip) distinct from whatever's
// already listed — reuses the same "propose something genuinely new" idea
// as investigation.service.js's proposeInvestigationPrompt, just for the
// short, clickable end-user chip shape instead of a full investigation.
// `existingPrompts` in the body lets the caller include prompts it has
// added locally but not saved yet, so the suggestion never duplicates one
// already on screen. Returns a DRAFT only — not saved here.
router.post('/datasets/:id/generate-example-prompt', async (req, res) => {
  try {
    const entry = registry.get(req.params.id);
    if (!entry) return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });

    const config = await intelligenceConfigService.getConfig(req.params.id);
    const existing = Array.isArray(req.body?.existingPrompts) ? req.body.existingPrompts : config.examplePrompts;

    const systemPrompt = `You are picking one new example question to show as a clickable quick-question suggestion in a business intelligence tool. Given the business and what its data covers, and the questions already listed, propose ONE new short question (under 10 words) in the same natural, non-technical style — a real business question a user could click without typing.

It must be meaningfully different from every question already listed below — a different measure, angle, or topic, not a rephrasing of one.

Business: ${config.brandLabel}
What the data covers: ${config.dataModelDescription}

Already listed:
${existing.length ? existing.map(p => `- ${p}`).join('\n') : '(none yet)'}

Respond with ONLY the new question text — no quotes, no markdown, no preamble.`;

    const draft = await llmService.sendOneShot(systemPrompt, 'Propose the next example prompt.', {
      model: 'claude-sonnet-4-6', maxTokens: 64, context: 'intelligence_generate_example_prompt',
    });

    res.json({ prompt: String(draft).trim().replace(/^["']|["']$/g, '') });
  } catch (err) {
    handleError(res, err, 'generate example prompt');
  }
});

router.get('/datasets/:id/insights', async (req, res) => {
  if (!registry.get(req.params.id)) {
    return res.status(404).json({ error: `Unknown dataset: ${req.params.id}` });
  }
  const insights = await investigationService.listGeneratedAll(req.params.id);
  res.json({ insights });
});

// Admin-only cross-user delete/track — the admin monitoring page lists
// insights across every anonymous session at once (see listGeneratedAll
// above) and has no specific userId to scope by, unlike the public
// per-session /api/insights/* routes.
router.delete('/datasets/:id/insights/:insightId', async (req, res) => {
  const removed = await investigationService.deleteGeneratedAny(req.params.id, req.params.insightId);
  if (!removed) return res.status(404).json({ error: `No generated insight: ${req.params.insightId}` });
  res.json({ deleted: true });
});

router.post('/datasets/:id/insights/:insightId/track', async (req, res) => {
  const tracked = !!(req.body && req.body.tracked);
  const insight = await investigationService.setTrackedAny(req.params.id, req.params.insightId, tracked);
  if (!insight) return res.status(404).json({ error: `Unknown insight: ${req.params.insightId}` });
  res.json({ id: insight.id, tracked: insight.tracked });
});

module.exports = router;
