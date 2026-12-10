/**
 * Aspect Intelligence API — mounted at /api/insights (see server.js).
 *
 * A standalone product, separate from /api/bi: proactive "Aspect investigates
 * your data" findings, rather than user-driven ad-hoc queries. All insight
 * and tracked-metric content is real — no illustrative/seed content. Every
 * dataset registered in ../datasets/registry.js and enabled via
 * ../services/intelligence-config.service.js (see the admin panel) is served
 * generically here; insights themselves come from
 * insights/services/investigation.service.js (a real plan -> query ->
 * synthesize LLM/DB pipeline).
 *
 * "Tracked by you" is genuinely user-curated, not a separately
 * auto-computed metric set: it's whichever generated insights have been
 * marked `tracked` via their own "Track" button, condensed into strip cards
 * (see investigationService.listTracked/setTracked) — there is no other
 * source for it.
 *
 * Endpoints:
 *   GET  /api/insights                                — list enabled datasets (auto-discovered from the registry + config)
 *   GET  /api/insights/:datasetId/insights             — real generated insight summaries (fast, in-memory)
 *   GET  /api/insights/:datasetId/tracked              — the subset of insights marked "tracked", as strip cards
 *   POST /api/insights/:datasetId/tracked/reorder       — { insightIds: string[] } -> persists "Manage tracking" drag-to-reorder
 *   GET  /api/insights/:datasetId/:insightId           — full insight detail (generated only)
 *   PUT  /api/insights/:datasetId/quick-questions      — customer-editable, quickQuestions only (task #69)
 *   POST /api/insights/:datasetId/classify-prompt      — { prompt } -> { isSimpleQuery } — is this a quick lookup or a real investigation?
 *   POST /api/insights/:datasetId/investigate          — { prompt? } -> runs a real investigation, returns its result (no prompt = Aspect picks the angle itself)
 *   POST /api/insights/:datasetId/bootstrap            — runs a curated set of real investigations to populate an empty feed
 *   POST /api/insights/:datasetId/:insightId/track     — { tracked: boolean } -> toggles "Tracked by you" membership
 *   POST /api/insights/:datasetId/:insightId/plan      — generates (or returns cached) the "Open <cta> plan" action plan
 *   DELETE /api/insights/:datasetId/:insightId         — removes a generated insight
 *
 * `insights` and `tracked` are separate endpoints (not one combined
 * response) so the client can render/load each independently.
 */

const express = require('express');
const router = express.Router();
const investigationService = require('../services/investigation.service');
const registry = require('../datasets/registry');
const intelligenceConfigService = require('../services/intelligence-config.service');

function toSummary(insight) {
  const { id, category, categoryLabel, tag, confidence, confidenceLabel, foundAgo, headline,
    impactValue, impactLabel, impactDirection, ctaLabel, chart, isGenerated, tracked,
    createdAt, origin, viewed, evidence, revision, version } = insight;
  return {
    id, category, categoryLabel, tag, confidence, confidenceLabel, foundAgo, headline,
    impactValue, impactLabel, impactDirection, ctaLabel, isGenerated, tracked,
    // My Reports (11a) / Report history (12a) fields — see
    // investigation.service.js's migrateLegacyBlocks for defaults on older
    // records. askedPrompt is what the user actually typed (or, for an
    // Aspect-proposed report, what Aspect chose to investigate). An updated
    // report (#124) ran its question plus the changes; what was asked is
    // still the original question.
    createdAt, origin, viewed,
    askedPrompt: revision?.basePrompt || evidence?.prompt || headline, shared: !!insight.shared,
    ...(version > 1 ? { version } : {}),
    chartPreview: { categories: chart.categories, series: chart.series.map(s => ({ key: s.key, points: s.points, color: s.color, dashed: !!s.dashed })) },
  };
}

/**
 * Every report/tracked-metric endpoint below is scoped to the anonymous
 * browser session that owns it (see investigation.service.js's storeKey) —
 * same identity (users.externalId) the chat's own conversations already use,
 * so "your reports" and "your chats" are the same session. Throws a
 * 400-shaped error rather than silently falling back to a shared bucket,
 * which would leak one user's reports into another's view.
 */
function requireUserId(value) {
  if (!value || typeof value !== 'string') {
    const err = new Error('A userId is required');
    err.status = 400;
    throw err;
  }
  return value;
}

/** Throws a 404-shaped error unless the dataset exists and is enabled. */
async function requireEnabled(datasetId) {
  if (!registry.get(datasetId)) {
    const err = new Error(`Unknown dataset: ${datasetId}`);
    err.status = 404;
    throw err;
  }
  const config = await intelligenceConfigService.getConfig(datasetId);
  if (!config.enabled) {
    const err = new Error(`Aspect Intelligence is not enabled for dataset: ${datasetId}`);
    err.status = 404;
    throw err;
  }
}

function handleError(res, err, context) {
  const status = err.status || 500;
  if (status >= 500) console.error(`❌ Insights ${context}:`, err.message);
  res.status(status).json({ error: err.message });
}

// Generic — auto-discovers every dataset registered in ../datasets/registry.js
// that's currently enabled (see ../services/intelligence-config.service.js).
// Adding a new dataset to the registry + enabling it in the admin panel is
// the only step needed for it to appear here.
router.get('/', async (req, res) => {
  try {
    const lang = registry.normalizeLang(req.query.lang);
    const configs = await intelligenceConfigService.getAllConfigs();
    const datasets = configs
      .filter(c => c.enabled)
      .map(c => {
        const entry = registry.get(c.id);
        // `name` follows the viewer's UI language (?lang) where the dataset
        // has a localised label; everything else in defaultMeta is
        // language-neutral (logo mark, gradient).
        return { id: c.id, ...entry.defaultMeta, name: registry.localeName(entry, lang) };
      });
    res.json({ datasets });
  } catch (err) {
    handleError(res, err, 'list datasets');
  }
});

/**
 * The example questions this dataset's hero offers.
 *
 * They were hardcoded in the client — the same three chips for every client —
 * so הסופר החברתי, an online grocery with no branches and no cost data, invited
 * its buyer to ask "which stores will miss Q3 target" and "which product family
 * has the steepest margin decline". Both are refused by that dataset's own
 * manifest. A suggestion the product then declines is worse than no suggestion.
 *
 * Registered above /:datasetId/:insightId so "prompts" is a static segment
 * rather than an insight id.
 */
router.get('/:datasetId/prompts', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const config = await intelligenceConfigService.getConfig(req.params.datasetId);
    const entry = registry.get(req.params.datasetId);
    const examplePrompts = registry.examplePromptsFor(entry, req.query.lang, config.examplePrompts) || [];
    res.json({ examplePrompts });
  } catch (err) {
    handleError(res, err, 'prompts');
  }
});

/**
 * The Data Chat welcome screen's quick-question tiles (task #63) — per
 * client, admin-set via the hidden /intelligence/admin quick-questions
 * editor. `{ icon, title, question }[]`, empty when a client hasn't been
 * configured — ChatWelcome.tsx falls back to its own hardcoded
 * quickQuestions (src/agents/<slug>.config.ts) in that case, so this is
 * additive and cannot regress a client that never gets configured here.
 *
 * Registered above /:datasetId/:insightId for the same reason "prompts" is.
 */
router.get('/:datasetId/quick-questions', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const config = await intelligenceConfigService.getConfig(req.params.datasetId);
    res.json({ quickQuestions: config.quickQuestions || [] });
  } catch (err) {
    handleError(res, err, 'quick-questions');
  }
});

/**
 * Customer-facing write side of the above (task #69) — the Intelligence
 * Center settings page the customer edits their own tiles from. Deliberately
 * NOT a thin passthrough to intelligenceConfigService.setConfig(): that also
 * accepts enabled/brandLabel/dataModelDescription/bootstrapPrompts/
 * examplePrompts, which belong to the internal admin surface
 * (/api/admin/intelligence) only. This route accepts and can only ever
 * change quickQuestions, so a customer's own settings page can't become a
 * path to editing the rest of their dataset's config.
 */
router.put('/:datasetId/quick-questions', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const { quickQuestions } = req.body;
    if (!Array.isArray(quickQuestions)) {
      const err = new Error('quickQuestions must be an array');
      err.status = 400;
      throw err;
    }
    // `text`/`question` are the English base; `i18n.<lang>` holds a per-language
    // version (Hebrew today) that the tile shows when the UI is in that
    // language. A tile is a single string otherwise, so an English UI would
    // show whatever language it was typed in.
    const clean = quickQuestions
      .filter(q => q && typeof q === 'object' && String(q.text || '').trim() && String(q.question || '').trim())
      .map(q => {
        const out = { icon: String(q.icon || '').slice(0, 8), text: String(q.text).trim().slice(0, 60), question: String(q.question).trim().slice(0, 300) };
        // `group` is the topic the tile sits under on the welcome screen
        // ("Sales", "Inventory"). Optional: a list where nobody carries one
        // renders as the single grid it always was.
        const group = String(q.group || '').trim().slice(0, 40);
        if (group) out.group = group;
        const i18n = {};
        for (const [lang, v] of Object.entries(q.i18n && typeof q.i18n === 'object' ? q.i18n : {})) {
          if (!/^[a-z]{2}$/.test(lang) || !v || typeof v !== 'object') continue;
          const text = String(v.text || '').trim().slice(0, 60);
          const question = String(v.question || '').trim().slice(0, 300);
          const langGroup = String(v.group || '').trim().slice(0, 40);
          if (text && question) i18n[lang] = { text, question, ...(langGroup ? { group: langGroup } : {}) };
        }
        if (Object.keys(i18n).length) out.i18n = i18n;
        return out;
      });
    const config = await intelligenceConfigService.setConfig(req.params.datasetId, { quickQuestions: clean });
    res.json({ quickQuestions: config.quickQuestions });
  } catch (err) {
    handleError(res, err, 'quick-questions update');
  }
});

// Registered before the generic /:datasetId/:insightId route below so
// "insights" and "tracked" are matched as static segments, not an insightId.
router.get('/:datasetId/insights', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const userId = requireUserId(req.query.userId);
    const insights = (await investigationService.listGenerated(req.params.datasetId, userId)).map(toSummary);
    res.json({ insights });
  } catch (err) {
    handleError(res, err, 'list');
  }
});

router.get('/:datasetId/tracked', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const userId = requireUserId(req.query.userId);
    const tracked = await investigationService.listTracked(req.params.datasetId, userId);
    res.json({ tracked });
  } catch (err) {
    handleError(res, err, 'tracked');
  }
});

// "Manage tracking" drag-to-reorder — { insightIds: string[] } is the
// complete new order, sent by the client that's already rendering the
// draggable list. Registered before /:datasetId/:insightId below so
// "tracked" is matched as a static segment, not an insightId.
router.post('/:datasetId/tracked/reorder', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const userId = requireUserId(req.body?.userId);
    const insightIds = Array.isArray(req.body?.insightIds) ? req.body.insightIds : [];
    const tracked = await investigationService.reorderTracked(req.params.datasetId, userId, insightIds);
    res.json({ tracked });
  } catch (err) {
    handleError(res, err, 'reorder tracked');
  }
});

router.get('/:datasetId/:insightId', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const userId = requireUserId(req.query.userId);
    const detail = await investigationService.getGeneratedById(req.params.datasetId, userId, req.params.insightId);
    if (!detail) return res.status(404).json({ error: `Unknown insight: ${req.params.insightId}` });
    // Opening the detail page IS "viewing" it — drives the History page's
    // "Ready — not viewed yet" highlight (design turn 12a). Fired after the
    // response is built from the still-unviewed `detail` object on purpose,
    // so this page load itself still shows whatever state it was in when
    // the click happened. Not awaited — the response shouldn't wait on this
    // write — but errors are still logged rather than left as an unhandled
    // rejection.
    investigationService.markViewed(req.params.datasetId, userId, req.params.insightId)
      .catch(err => console.error(`❌ Insights markViewed: ${err.message}`));
    res.json(detail);
  } catch (err) {
    handleError(res, err, 'detail');
  }
});

// Toggles whether this insight shows up in "Tracked by you" — the ONLY way
// anything lands in that strip, see file header comment.
router.post('/:datasetId/:insightId/track', async (req, res) => {
  try {
    const userId = requireUserId(req.body?.userId);
    const tracked = !!(req.body && req.body.tracked);
    const insight = await investigationService.setTracked(req.params.datasetId, userId, req.params.insightId, tracked);
    if (!insight) return res.status(404).json({ error: `Unknown insight: ${req.params.insightId}` });
    res.json({ id: insight.id, tracked: insight.tracked });
  } catch (err) {
    handleError(res, err, 'track');
  }
});

// "Open <cta> plan" on the detail page — generates (or returns the cached)
// concrete action plan for this insight. No new query: grounded only in the
// insight's own already-computed fields (see generateActionPlan).
router.post('/:datasetId/:insightId/plan', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const userId = requireUserId(req.body?.userId);
    const plan = await investigationService.generateActionPlan(req.params.datasetId, userId, req.params.insightId);
    if (!plan) return res.status(404).json({ error: `Unknown insight: ${req.params.insightId}` });
    res.json(plan);
  } catch (err) {
    handleError(res, err, 'plan');
  }
});

// Only ever removes a generated insight — there is no other kind anymore.
router.delete('/:datasetId/:insightId', async (req, res) => {
  try {
    const userId = requireUserId(req.query.userId);
    const removed = await investigationService.deleteGenerated(req.params.datasetId, userId, req.params.insightId);
    if (!removed) return res.status(404).json({ error: `No generated insight: ${req.params.insightId}` });
    res.json({ deleted: true });
  } catch (err) {
    handleError(res, err, 'delete');
  }
});

// Runs a real plan -> query -> synthesize investigation (see
// insights/services/investigation.service.js) against the actual database.
// `prompt` is optional — an empty/omitted prompt means "Request a new
// insight" (no text typed): the service itself picks a fresh, uncovered
// angle (see proposeInvestigationPrompt). No canned fallback either way — a
// failure is a real failure, returned as an error so the UI shows its
// existing error/restart state (JobBadge) rather than a fabricated success.
router.post('/:datasetId/investigate', async (req, res) => {
  const prompt = ((req.body && req.body.prompt) || '').trim();
  // Client-generated id so the browser can poll real stage progress while
  // this long request is still open — see GET /:datasetId/progress/:jobId.
  const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId.slice(0, 64) : null;

  try {
    await requireEnabled(req.params.datasetId);
    const userId = requireUserId(req.body?.userId);
    const insight = await investigationService.investigate(req.params.datasetId, userId, prompt, jobId);
    res.json({
      prompt: insight.evidence.prompt, // the actual prompt used — may be the auto-proposed one
      status: 'ready',
      resultLabel: insight.title,
      findingsCount: 1,
      combinedImpactLabel: insight.impactValue,
      insightIds: [insight.id],
    });
  } catch (err) {
    require('../services/investigation-progress.service').fail(jobId, err.message);
    handleError(res, err, 'investigate');
  }
});

// "Update the report" (task #124): the same report, rebuilt with the change
// the user typed, through the same pipeline and the same progress polling as
// /investigate. `prompt` is the change. The id stays — except for a shared
// suggestion, which is updated as the user's own copy under a new id.
router.post('/:datasetId/:insightId/revise', async (req, res) => {
  const change = ((req.body && req.body.prompt) || '').trim();
  const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId.slice(0, 64) : null;

  try {
    await requireEnabled(req.params.datasetId);
    const userId = requireUserId(req.body?.userId);
    const insight = await investigationService.revise(req.params.datasetId, userId, req.params.insightId, change, jobId);
    res.json({
      prompt: change,
      status: 'ready',
      resultLabel: insight.title,
      findingsCount: 1,
      combinedImpactLabel: insight.impactValue,
      insightIds: [insight.id],
      version: insight.version,
    });
  } catch (err) {
    require('../services/investigation-progress.service').fail(jobId, err.message);
    handleError(res, err, 'revise');
  }
});

// Real stage progress for a running investigation. Three path segments, so it
// can't collide with the two-segment /:datasetId/:insightId detail route
// regardless of registration order. 404 means "no such job on this instance"
// — the client falls back to its own resume-by-diffing path rather than
// treating it as an error.
router.get('/:datasetId/progress/:jobId', (req, res) => {
  const state = investigationService.getProgress(req.params.jobId);
  if (!state) return res.status(404).json({ error: 'Unknown job' });
  res.json(state);
});

// "Gentle helper" (design turn 4c) — before actually starting an
// investigation, the client checks whether the typed prompt is really just a
// quick lookup Data Chat could answer instantly. One short LLM call, no SQL.
router.post('/:datasetId/classify-prompt', async (req, res) => {
  const prompt = ((req.body && req.body.prompt) || '').trim();
  if (!prompt) return res.status(400).json({ error: 'A prompt is required' });
  try {
    await requireEnabled(req.params.datasetId);
    const isSimpleQuery = await investigationService.classifyPrompt(prompt, req.params.datasetId);
    res.json({ isSimpleQuery });
  } catch (err) {
    handleError(res, err, 'classify-prompt');
  }
});

// Populates the feed with a curated set of real investigations — for an
// empty feed (fresh dataset, or right after a restart before the JSON
// persistence file exists) rather than shipping fake placeholder content.
router.post('/:datasetId/bootstrap', async (req, res) => {
  try {
    await requireEnabled(req.params.datasetId);
    const insights = await investigationService.bootstrap(req.params.datasetId);
    res.json({ created: insights.length, insightIds: insights.map(i => i.id) });
  } catch (err) {
    handleError(res, err, 'bootstrap');
  }
});

module.exports = router;
