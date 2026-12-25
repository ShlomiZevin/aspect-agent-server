/**
 * Admin → Conversations (tasks #922, #917, #924) — the list screen and the
 * conversation screen with its three tabs (Conversation · Profiler · Add-ons).
 * Mounted under /api/agents (see runtimeRoute.js). Read-only. The engine is
 * builder/services/conversationReader.js — the management center's
 * conversations page (#1066) reads the same.
 *
 *   GET /:slug/admin/conversation-list   ?q &from &to &source &channel &userId &limit &offset
 *       q      — a conversation id (#4707 or 4707), or part of a user's name / id
 *       from/to — ISO dates on LAST ACTIVITY (the last message, #1066), inclusive days
 *       source — live | builder | simulation
 *       channel — whatsapp | web | voice | builder | simulation (#1066)
 *       → { conversations, total, counts: { all, live, builder, simulation }, channelCounts, agent }
 *       each conversation carries `audience`: 'real' | 'test' (#968) — the
 *       mark is changed through PATCH /:slug/conversations/:id/audience —
 *       its `channel`, and `lastActivityAt` (what the list sorts by).
 *
 *   GET /:slug/admin/conversations/:id/overview
 *       → { conversation, profile: { fields, panels }, runs }
 *       runs are summaries in turn order — the Add-ons tab lists them and
 *       fetches one in full on demand:
 *   GET /:slug/admin/runs/:runId          → { run }  (the full addon_runs row)
 *
 * Designed with Leonardo: lybi-website/art-source/ui/admin-conversations/.
 */

const express = require('express');
const reader = require('../services/conversationReader');

const router = express.Router({ mergeParams: true });

router.get('/:slug/admin/conversation-list', async (req, res) => {
  try {
    const { from, to } = req.query;
    let toTs = null;
    if (to) { toTs = new Date(to); toTs.setDate(toTs.getDate() + 1); }
    const page = await reader.listPage({
      slug: String(req.params.slug),
      q: req.query.q,
      fromTs: from ? new Date(from) : null,
      toTs,
      source: req.query.source,
      channel: req.query.channel,
      userId: req.query.userId,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    res.json({
      agent: page.agent,
      total: page.total,
      counts: page.counts.bySource,
      channelCounts: page.counts.byChannel,
      conversations: page.conversations,
    });
  } catch (err) {
    console.error('[admin-conversations] list failed:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/:slug/admin/conversations/:id/overview', async (req, res) => {
  try {
    const data = await reader.overview({ slug: String(req.params.slug), conversationId: req.params.id });
    if (!data) return res.status(404).json({ error: `No conversation ${req.params.id} for this agent.` });
    res.json(data);
  } catch (err) {
    console.error('[admin-conversations] overview failed:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/:slug/admin/runs/:runId', async (req, res) => {
  try {
    const run = await reader.runOf({ slug: String(req.params.slug), runId: req.params.runId });
    if (!run) return res.status(404).json({ error: `No run ${req.params.runId} for this agent.` });
    res.json({ run });
  } catch (err) {
    console.error('[admin-conversations] run failed:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
