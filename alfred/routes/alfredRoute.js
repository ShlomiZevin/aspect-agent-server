/**
 * Alfred — chat CRUD + streaming + apply + manual log endpoints.
 *
 * Mounted at /api/builder/alfred.
 *
 * Chat (P5.1):
 *   POST   /chats
 *   GET    /chats?agentSlug&ownerUserId
 *   PATCH  /chats/:chatId
 *   DELETE /chats/:chatId
 *   GET    /chats/:chatId/messages
 *   POST   /chats/:chatId/messages                      (SSE)
 *
 * Apply (P5.2):
 *   POST   /chats/:chatId/apply/preview                 consolidator only
 *   POST   /chats/:chatId/apply/generate                patch + validate, returns
 *                                                       new bodies; does NOT save
 *                                                       or log — the client puts
 *                                                       them in the working copy
 *                                                       and writes the log row
 *                                                       on Save.
 *
 * Manual log + Validate & Log (P5.2):
 *   POST   /agents/:agentId/log/validate                LLM diff-vs-claim check
 *   POST   /agents/:agentId/log                         write a manual log entry
 *   POST   /agents/:agentId/log/apply                   write an Alfred-attributed
 *                                                       log row (one per target,
 *                                                       sharing apply_group_id)
 *   GET    /agents/:agentId/log                         list log rows
 */

const express = require('express');
const { eq, and } = require('drizzle-orm');
const db = require('../../services/db.pg');
const {
  builderAgents,
  builderAgentVersions,
  builderCrews,
  builderCrewVersions,
} = require('../../db/schema');
const applyJobs = require('../services/applyJobsStore');
const alfredChats = require('../services/alfredChats');
const alfredFiles = require('../services/alfredFiles');
const stopRegistry = require('../../builder/runtime/stopRegistry');
const alfredRunner = require('../services/alfredRunner');
const applyConsolidator = require('../services/applyConsolidator');
const patchGenerator   = require('../services/patchGenerator');
const bodyValidator    = require('../services/bodyValidator');
const changeValidator  = require('../services/changeValidator');
const changeLog        = require('../services/changeLog');
const router = express.Router();

function drizzle() {
  return db.getDrizzle();
}

// ─── Helpers: read viewing-version body for an entity ───────────────

async function loadAgentViewingBody(agentId) {
  const d = drizzle();
  const [agent] = await d.select().from(builderAgents)
    .where(eq(builderAgents.id, agentId)).limit(1);
  if (!agent) throw new Error(`Agent ${agentId} not found`);
  const [version] = await d.select().from(builderAgentVersions)
    .where(and(
      eq(builderAgentVersions.id, agent.viewingVersionId),
      eq(builderAgentVersions.agentId, agentId),
    )).limit(1);
  if (!version) throw new Error(`Agent ${agentId} has no viewing version`);
  return { agent, version, body: version.body };
}

/**
 * `[{ id, name }]` for every crew of an agent — handed to the patch
 * generator on AGENT targets (#857), whose body carries no crews at all.
 * Without it "switch this cortex addon off in the onboarding crew" would
 * have to invent a crew id. Working-copy names win over the saved ones so
 * a rename the user hasn't saved yet still resolves.
 */
async function crewRosterForAgent(agentId, workingCrews) {
  const d = drizzle();
  const rows = await d.select().from(builderCrews).where(eq(builderCrews.agentId, agentId));
  const out = [];
  for (const c of rows) {
    let name = workingCrews?.get(c.id)?.name;
    if (!name) {
      try { name = (await loadCrewViewingBody(c.id)).body?.name; } catch { /* no version — id only */ }
    }
    out.push({ id: c.id, name: name || c.id });
  }
  return out;
}

async function loadCrewViewingBody(crewId) {
  const d = drizzle();
  const [crew] = await d.select().from(builderCrews)
    .where(eq(builderCrews.id, crewId)).limit(1);
  if (!crew) throw new Error(`Crew ${crewId} not found`);
  const [version] = await d.select().from(builderCrewVersions)
    .where(and(
      eq(builderCrewVersions.id, crew.viewingVersionId),
      eq(builderCrewVersions.crewId, crewId),
    )).limit(1);
  if (!version) throw new Error(`Crew ${crewId} has no viewing version`);
  return { crew, version, body: version.body };
}

/**
 * Resolve the parent agent id for a target so logs can be keyed on
 * the agent (crew rows don't have agent_id in their primary key).
 */
async function agentIdForTarget(target) {
  if (target.entity === 'agent') return target.entityId;
  const [crew] = await drizzle().select().from(builderCrews)
    .where(eq(builderCrews.id, target.entityId)).limit(1);
  if (!crew) throw new Error(`Crew ${target.entityId} not found`);
  return crew.agentId;
}

// ─── Chat CRUD ────────────────────────────────────────────────────

router.post('/chats', async (req, res) => {
  try {
    const { agentSlug, ownerUserId } = req.body || {};
    if (!agentSlug)   return res.status(400).json({ error: 'Missing agentSlug' });
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const created = await alfredChats.createChat({ agentSlug, ownerUserId });
    res.json({ chatId: created.id });
  } catch (err) {
    if (err.code === 'account_not_found') return res.status(404).json({ error: err.message, code: err.code });
    console.error('[alfred] POST /chats failed:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/chats', async (req, res) => {
  try {
    const { agentSlug, ownerUserId } = req.query;
    if (!agentSlug)   return res.status(400).json({ error: 'Missing agentSlug' });
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
    const chats = await alfredChats.listChats({
      agentSlug:   String(agentSlug),
      ownerUserId: String(ownerUserId),
    });
    res.json({ chats });
  } catch (err) {
    console.error('[alfred] GET /chats failed:', err);
    res.status(500).json({ error: err.message });
  }
});

router.patch('/chats/:chatId', async (req, res) => {
  try {
    const { name } = req.body || {};
    if (typeof name !== 'string') return res.status(400).json({ error: 'Missing name' });
    const updated = await alfredChats.renameChat(req.params.chatId, name);
    if (updated === null) return res.status(404).json({ error: 'Chat not found' });
    res.json({ ok: true, name: updated });
  } catch (err) {
    console.error('[alfred] PATCH /chats/:id failed:', err);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/chats/:chatId', async (req, res) => {
  try {
    if (!(await alfredChats.deleteChat(req.params.chatId))) return res.status(404).json({ error: 'Chat not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[alfred] DELETE /chats/:id failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Messages ─────────────────────────────────────────────────────

router.get('/chats/:chatId/messages', async (req, res) => {
  try {
    const chat = await alfredChats.getChat(req.params.chatId);
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    const messages = await alfredChats.listMessages(req.params.chatId);
    res.json({ messages });
  } catch (err) {
    console.error('[alfred] GET messages failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /models — which model each Alfred step actually runs. Read from
 * the services' own constants so the settings popover can never drift
 * from the server truth (the client's BUILDER_HELPER_MODEL constant
 * is only a fallback).
 */
router.get('/models', (_req, res) => {
  res.json({
    steps: [
      { id: 'brainstorm',     label: 'Brainstorm chat',            model: alfredRunner.ALFRED_MODEL },
      { id: 'apply-plan',     label: 'Apply — plan',               model: applyConsolidator.MODEL },
      { id: 'apply-generate', label: 'Apply — generation',         model: patchGenerator.MODEL },
      { id: 'validate-log',   label: 'Validate & Log',             model: changeValidator.MODEL },
    ],
  });
});

// ─── Pinned files ──────────────────────────────────────────────────
// Chat-scoped attachments (chips in BuilderChat). Pins live in the
// conversation's metadata — the ✅ marker slice never touches them.

const multer = require('multer');
const filesUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: alfredFiles.MAX_BYTES },
});

/** POST /chats/:chatId/files — multipart field `file`. */
router.post('/chats/:chatId/files', filesUpload.single('file'), async (req, res) => {
  try {
    const chat = await alfredChats.getChat(req.params.chatId);
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    if (!req.file) return res.status(400).json({ error: 'Missing file' });
    const out = await alfredFiles.addFile({
      chatId: req.params.chatId,
      buffer: req.file.buffer,
      // Busboy decodes the multipart filename as latin1, so a UTF-8 name
      // (Hebrew, emoji) arrives mojibaked — "מסמך.docx" became "×□×¡×...".
      // Re-reading those bytes as UTF-8 restores it; pure-ASCII names are
      // unchanged by the round-trip.
      filename: Buffer.from(req.file.originalname, 'latin1').toString('utf8'),
      mimeType: req.file.mimetype,
    });
    res.json(out);
  } catch (err) {
    console.error('[alfred] file upload failed:', err);
    res.status(400).json({ error: err.message });
  }
});

/** GET /chats/:chatId/files — the pinned list (client-safe). */
router.get('/chats/:chatId/files', async (req, res) => {
  try {
    res.json({ files: await alfredFiles.listFiles(req.params.chatId) });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

/** DELETE /chats/:chatId/files/:fileId — unpin (✕ on the chip). */
router.delete('/chats/:chatId/files/:fileId', async (req, res) => {
  try {
    res.json(await alfredFiles.removeFile(req.params.chatId, req.params.fileId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** GET /chats/:chatId/files/:fileId/content — click-to-open. PDFs and
 *  images stream back from the Files API; text kinds serve the
 *  extracted text. */
router.get('/chats/:chatId/files/:fileId/content', async (req, res) => {
  try {
    const pins = await alfredFiles.forContext(req.params.chatId);
    const entry = alfredFiles.getFile(pins, req.params.fileId);
    if (!entry) return res.status(404).json({ error: 'No such pinned file' });
    if (entry.anthropicFileId) {
      const kbAnthropic = require('../../services/kb.anthropic.service');
      const content = await kbAnthropic.getFileContent(entry.anthropicFileId);
      const buf = Buffer.from(await content.arrayBuffer());
      res.setHeader('Content-Type', entry.mime || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(entry.name)}"`);
      return res.send(buf);
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.send(entry.extractedText || '(no extracted text)');
  } catch (err) {
    console.error('[alfred] file content failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /chats/:chatId/messages/:messageId
 *
 * Apply-marker removal ONLY — regular chat messages can't be deleted.
 * Removing a marker re-opens the consolidator's window back to the
 * previous marker (or the whole chat).
 */
router.delete('/chats/:chatId/messages/:messageId', async (req, res) => {
  try {
    const chat = await alfredChats.getChat(req.params.chatId);
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    const msg = await alfredChats.getMessage(req.params.messageId);
    if (!msg || msg.conversationId !== chat.id)
      return res.status(404).json({ error: 'Message not found in this chat' });
    if (msg.metadata?.kind !== 'apply-marker')
      return res.status(400).json({ error: 'Only apply markers can be deleted' });
    await alfredChats.deleteMessage(msg.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('[alfred] DELETE marker failed:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/chats/:chatId/messages', async (req, res) => {
  const { chatId } = req.params;
  const { ownerUserId, userMessage, agentSlug, activeConversationId, workingBodies } = req.body || {};

  if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });
  if (!userMessage) return res.status(400).json({ error: 'Missing userMessage' });
  if (!agentSlug)   return res.status(400).json({ error: 'Missing agentSlug' });

  // SSE headers — same shape the runtime route uses.
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.write(':ok\n\n');
  if (res.flush) res.flush();

  const emit = (type, payload) => {
    res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
    if (res.flush) res.flush();
  };

  try {
    const chat = await alfredChats.getChat(chatId);
    if (!chat) {
      emit('alfred.error', { error: { code: 'chat_not_found', message: 'Chat not found' } });
      return res.end();
    }

    // Persist the user's turn first so we have an id to emit and so
    // the runner sees it when it loads history.
    const userMsg = await alfredChats.appendMessage({
      chatId,
      role:    'user',
      content: userMessage,
    });

    // Auto-name the chat on its first user message — reads better in
    // the history list than "Chat #N". Mirrors the user-chat behaviour.
    await alfredChats.setChatNameIfBlank(chatId, userMessage);

    emit('conversation', { chatId: Number(chatId), messageId: userMsg.id });

    // Signal the client to open an empty assistant bubble. The real
    // server-side id arrives in `alfred.message` after the run.
    emit('alfred.start', {});

    // Run the brainstorm turn. The runner reads history from the DB —
    // the last row is the user message we just inserted, exactly what
    // it wants.
    // Task #816: register this turn so POST /chats/:chatId/stop can flag it.
    const stopKey = stopRegistry.alfredKey(chatId);
    const stopHandle = stopRegistry.start(stopKey);
    let turn;
    try {
      turn = await alfredRunner.runBrainstormTurn({
        chatId:         Number(chatId),
        agentSlug,
        ownerUserId,
        // The preview conversation the user currently has open in the
        // builder — lets `read_conversation` target "this chat" directly.
        activeConversationId: activeConversationId != null ? Number(activeConversationId) : null,
        // Unsaved working copies — Alfred talks about the DRAFT on screen.
        workingBodies,
        emit,
        stopKey,
      });
    } finally {
      stopRegistry.end(stopKey, stopHandle);
    }
    const { assistantText, stopped } = turn;

    // Stopped by the user: the partial answer is NOT persisted (only
    // the user's message stays in history). Confirm so the client can
    // release the composer.
    if (stopped) emit('alfred.stopped', {});

    // Persist the assistant message only when there's content. Empty
    // replies (network drop, refusal, etc.) leave nothing behind — no
    // ghost rows to clean up.
    if (!stopped && assistantText && assistantText.trim().length > 0) {
      const asstMsg = await alfredChats.appendMessage({
        chatId,
        role:    'assistant',
        content: assistantText,
      });
      emit('alfred.message', { messageId: asstMsg.id, text: assistantText });
    }

    emit('done', { totalMs: 0 });
    res.end();
  } catch (err) {
    console.error('[alfred] POST messages failed:', err);
    emit('alfred.error', { error: { code: 'runtime_failed', message: err.message } });
    res.end();
  }
});

/**
 * POST /chats/:chatId/stop  (task #816)
 *   Flags the in-flight brainstorm turn for this chat. The running
 *   stream notices at its next event, stops, and emits `alfred.stopped`
 *   on its OWN SSE stream — this endpoint only flips the flag.
 */
router.post('/chats/:chatId/stop', (req, res) => {
  const running = stopRegistry.stop(stopRegistry.alfredKey(req.params.chatId));
  res.json({ ok: true, running });
});

// ─── Apply flow ────────────────────────────────────────────────────

/**
 * POST /chats/:chatId/apply/preview
 *   Body: { agentSlug, ownerUserId }
 *   Runs the consolidator. Returns the plan; does NOT apply anything.
 */
router.post('/chats/:chatId/apply/preview', async (req, res) => {
  try {
    const { chatId } = req.params;
    const { agentSlug, ownerUserId, workingBodies } = req.body || {};
    if (!agentSlug)   return res.status(400).json({ error: 'Missing agentSlug' });
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });

    // Pinned files: names go to the consolidator (contents go to the
    // generator); the presented list rides back for the "Based on" row.
    let pins = [];
    try { pins = await alfredFiles.forContext(Number(chatId)); }
    catch { /* chat without pins */ }

    const plan = await applyConsolidator.consolidate({
      chatId: Number(chatId),
      agentSlug,
      ownerUserId,
      // Client working copies — the plan is built against the draft.
      workingBodies,
      pinnedFileNames: pins.map(p => p.name),
    });

    res.json({
      summary:        plan.summary,
      description:    plan.description,
      targets:        plan.targets,
      alreadyApplied: plan.alreadyApplied === true,
      pinnedFiles:    alfredFiles.attachmentsForGenerator(pins).basedOn,
    });
  } catch (err) {
    console.error('[alfred] apply/preview failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /chats/:chatId/apply/generate
 *   Body: {
 *     agentSlug, ownerUserId,
 *     targets: [{ entity, entityId, entityName, what_to_do }, ...]
 *   }
 *
 *   Phase-1 only: for each target, load the viewing-version body,
 *   patch-generate a new body, validate it. Returns all generated
 *   bodies as a draft for the client to drop into the working copy.
 *   Does NOT save and does NOT write log rows — that happens later,
 *   on the user's Save (handled via /log/apply, called by the client
 *   right after Save).
 */
router.post('/chats/:chatId/apply/generate', async (req, res) => {
  const { chatId } = req.params;
  const { agentSlug, ownerUserId, description, reason, targets, workingBodies } = req.body || {};

  if (!agentSlug)             return res.status(400).json({ error: 'Missing agentSlug' });
  if (!ownerUserId)           return res.status(400).json({ error: 'Missing ownerUserId' });
  if (!Array.isArray(targets) || targets.length === 0)
    return res.status(400).json({ error: 'No targets to apply' });

  let jobId;
  try {
    ({ id: jobId } = await applyJobs.createJob({
      chatId, agentSlug, ownerUserId, description, reason, targets, workingBodies,
    }));
  } catch (err) {
    console.error('[alfred] could not create apply job:', err);
    return res.status(500).json({ error: err.message });
  }

  // Hand the id back immediately. Generation takes ~30s per target and a
  // multi-target apply ran past 90s, which the browser reported as
  // "Failed to fetch" - with no record that the work had in fact
  // succeeded. The client polls the job row from here.
  res.status(202).json({ jobId });

  runApplyJob({ jobId, chatId, agentSlug, ownerUserId, description, reason, targets, workingBodies })
    .catch(async (err) => {
      console.error('[alfred] apply job crashed:', err);
      try { await applyJobs.fail(jobId, { error: err.message }); } catch { /* nothing left to do */ }
    });
});

/**
 * The apply itself, run detached from the request. Every exit writes the
 * outcome to the job row instead of to a response - the client is polling.
 *
 * `workingBodies` is the snapshot of what the user could see when they
 * pressed Apply. It travels on the job deliberately: generation must run
 * against that, not against whatever the screen holds by the time this
 * finishes.
 */
async function runApplyJob({ jobId, chatId, agentSlug, ownerUserId, description, reason, targets, workingBodies }) {
  // Client-visible working copies — when present, generation bases on
  // what the user actually SEES (unsaved edits included, chained
  // applies stack). Absent entities fall back to the saved viewing
  // version. Keyed by entity id for O(1) lookup.
  const workingAgent = workingBodies?.agent && workingBodies.agent.id && workingBodies.agent.body
    ? workingBodies.agent : null;
  const workingCrews = new Map(
    (Array.isArray(workingBodies?.crews) ? workingBodies.crews : [])
      .filter(c => c && c.id && c.body)
      .map(c => [c.id, c.body]),
  );

  try {
    // Sort targets so agent runs before its crews. Crew patch generators
    // need the (possibly just-patched) agent body for cross-entity field
    // lookups — if we process a crew first, references to a freshly-added
    // agent field can't be resolved.
    const orderedTargets = [...targets].sort((a, b) => {
      if (a.entity === b.entity) return 0;
      return a.entity === 'agent' ? -1 : 1;
    });

    // Phase 1 — generate + validate every body. Collect successes;
    // bail on first failure so the user sees a focused error.
    // `latestAgentBody` is updated as we go so any subsequent crew
    // target sees the post-patch agent body (with newly added fields).
    const prepared = [];
    // Targets the generator verified as already-done — reported back
    // so the UI can say "already in place" instead of erroring.
    const skipped = [];
    let latestAgentBody = null;

    // Pinned files reach EVERY generator call (per target): PDFs as
    // native document blocks, extracted texts inline. Images are
    // chat-only in v1.
    let generatorAttachments = null;
    let basedOnFiles = [];
    try {
      const pins = await alfredFiles.forContext(Number(chatId));
      if (pins.length > 0) {
        const a = alfredFiles.attachmentsForGenerator(pins);
        basedOnFiles = a.basedOn;
        if (a.anthropicFileIds.length > 0 || a.texts.length > 0) {
          generatorAttachments = { anthropicFileIds: a.anthropicFileIds, texts: a.texts };
        }
      }
    } catch { /* chat without pins */ }

    for (const target of orderedTargets) {
      // Between targets is the only safe place to stop: a half-written
      // body is never handed back.
      if (await applyJobs.isCancelled(jobId)) return;
      await applyJobs.heartbeat(jobId);

      if (!target || !target.entity || !target.entityId) {
        await applyJobs.fail(jobId, { error: 'Malformed target', failedTarget: target });
        return;
      }

      let currentBody;
      let entityNameSnap;

      if (target.entity === 'agent') {
        if (workingAgent && workingAgent.id === target.entityId) {
          currentBody   = workingAgent.body;
          entityNameSnap = currentBody.name || agentSlug;
        } else {
          const { agent, body } = await loadAgentViewingBody(target.entityId);
          currentBody    = body;
          entityNameSnap = body.name || agent.slug;
        }
        if (!latestAgentBody) latestAgentBody = currentBody;
      } else if (target.entity === 'crew') {
        if (workingCrews.has(target.entityId)) {
          currentBody = workingCrews.get(target.entityId);
        } else {
          const { body } = await loadCrewViewingBody(target.entityId);
          currentBody = body;
        }
        entityNameSnap = currentBody.name || target.entityName || target.entityId;
      } else {
        await applyJobs.fail(jobId, {
          error: `Unknown target entity "${target.entity}"`, failedTarget: target,
        });
        return;
      }

      // For crew targets: pass the latest agent body as cross-reference.
      // Prefers (in order): a post-patch agent body from earlier in this
      // queue, the client's working agent body, a fresh DB load.
      let agentBodyContext = null;
      if (target.entity === 'crew') {
        if (latestAgentBody) {
          agentBodyContext = latestAgentBody;
        } else if (workingAgent) {
          agentBodyContext = workingAgent.body;
          latestAgentBody = workingAgent.body;
        } else {
          const parentAgentId = await agentIdForTarget(target);
          const parent = await loadAgentViewingBody(parentAgentId);
          agentBodyContext = parent.body;
          latestAgentBody = parent.body; // cache for siblings
        }
      }

      // For agent targets: the crew list, so cortex `excludedCrewIds` can
      // name real crews (#857). Best-effort — a failed lookup only means
      // the generator is told to leave crew scope alone.
      let crewRoster = null;
      if (target.entity === 'agent') {
        try { crewRoster = await crewRosterForAgent(target.entityId, workingCrews); }
        catch (err) { console.warn('[alfred apply] crew roster lookup failed:', err.message); }
      }

      // Generate new body.
      let newBody;
      const stepStart = Date.now();
      try {
        const out = await patchGenerator.generatePatch({
          entity:       target.entity,
          entityId:     target.entityId,
          entityName:   entityNameSnap,
          currentBody,
          whatToDo:     target.what_to_do || '',
          agentBodyContext,
          crewRoster,
          agentSlug,
          ownerUserId,
          conversationId: Number(chatId),
          attachments: generatorAttachments,
        });
        // Graceful no-op: the generator verified and found nothing to
        // change (already-done request). Skip this target — no
        // validation (body unchanged), no working-copy write.
        if (out.noChange) {
          skipped.push({
            entity:     target.entity,
            entityId:   target.entityId,
            entityName: entityNameSnap,
            what_to_do: target.what_to_do || '',
            reasoning:  out.reasoning || '',
          });
          if (target.entity === 'agent' && !latestAgentBody) latestAgentBody = currentBody;
          await applyJobs.appendStep(jobId, {
            entity: target.entity, entityId: target.entityId, entityName: entityNameSnap,
            phase: 'generate', status: 'no-change', durationMs: Date.now() - stepStart,
          });
          continue;
        }
        newBody = out.newBody;
        await applyJobs.appendStep(jobId, {
          entity: target.entity, entityId: target.entityId, entityName: entityNameSnap,
          phase: 'generate', status: 'ok', durationMs: Date.now() - stepStart,
        });
      } catch (err) {
        // The message carries the truncation case verbatim ("hit the
        // N-token output limit"), which is what distinguishes a cap
        // truncation from an ordinary failure.
        await applyJobs.appendStep(jobId, {
          entity: target.entity, entityId: target.entityId, entityName: entityNameSnap,
          phase: 'generate', status: 'error', durationMs: Date.now() - stepStart,
          error: err.message,
        });
        await applyJobs.fail(jobId, {
          error: `Patch generator failed for ${target.entity} "${entityNameSnap}": ${err.message}`,
          failedTarget: target,
        });
        return;
      }

      // Validate. For crew bodies we use the latest agent body's fields
      // so cross-entity field-id refs validate correctly.
      let validation;
      if (target.entity === 'agent') {
        validation = bodyValidator.validateAgentBody(newBody);
      } else {
        const agentFieldIds = Array.isArray(agentBodyContext?.fields)
          ? agentBodyContext.fields.map(f => f.id).filter(Boolean)
          : [];
        // Enum ids from the (post-patch) agent body so a crew field's
        // enumType can't dangle — a choice field whose enum never made
        // it onto the agent fails HERE instead of corrupting the draft.
        const agentEnumIds = Array.isArray(agentBodyContext?.enums)
          ? agentBodyContext.enums.map(e => e.id).filter(Boolean)
          : [];
        validation = bodyValidator.validateCrewBody(newBody, agentFieldIds, agentEnumIds);
      }

      if (!validation.ok) {
        await applyJobs.appendStep(jobId, {
          entity: target.entity, entityId: target.entityId, entityName: entityNameSnap,
          phase: 'validate', status: 'error', errors: validation.errors,
        });
        await applyJobs.fail(jobId, {
          error: `Generated ${target.entity} body for "${entityNameSnap}" failed validation`,
          errors: validation.errors,
          failedTarget: target,
        });
        return;
      }

      // If this was the agent target, propagate its post-patch body
      // forward so the crews after it see the new state.
      if (target.entity === 'agent') latestAgentBody = newBody;

      prepared.push({
        target,
        currentBody,
        newBody,
        entityNameSnap,
      });
    }

    // No save and no log here. Bodies travel back to the client so
    // they land in the working copy; the user saves manually via the
    // existing Save / Save As buttons. The client follows up with
    // /log/apply on Save to write the log row(s).
    const applyGroupId = changeLog.newApplyGroupId();

    // Apply marker — the boundary row in the chat. The consolidator
    // only reads messages after the last marker, so the next Apply
    // won't re-collect what this one just consumed. The client renders
    // it as a divider with a ✕ (deleting it re-opens the window).
    try {
      const firstLine = String(description || '').split(/\r?\n/)[0].trim().slice(0, 140);
      const label = firstLine || prepared.map(p => p.entityNameSnap).join(', ');
      await alfredChats.appendMessage({
        chatId,
        role: 'assistant',
        content: `✅ Applied: ${label}`,
        metadata: {
          kind: 'apply-marker',
          applyGroupId,
          targets: prepared.map(p => ({ entity: p.target.entity, entityName: p.entityNameSnap })),
        },
      });
    } catch (err) {
      // Marker is bookkeeping — never fail the apply over it.
      console.error('[alfred] apply-marker write failed:', err.message);
    }
    await applyJobs.finish(jobId, {
      ok: true,
      applyGroupId,
      generated: prepared.map(p => ({
        entity:      p.target.entity,
        entityId:    p.target.entityId,
        entityName:  p.entityNameSnap,
        what_to_do:  p.target.what_to_do || '',
        bodyBefore:  p.currentBody,
        newBody:     p.newBody,
      })),
      skipped,
      // What actually reached the generator (honest "Based on" list).
      basedOnFiles,
    });
  } catch (err) {
    console.error('[alfred] apply/generate failed:', err);
    await applyJobs.fail(jobId, { error: err.message });
  }
}

/**
 * GET /chats/:chatId/apply/jobs/:jobId - what the client polls.
 *
 * Deliberately returns the STATUS ONLY while the job runs: the generated
 * bodies are hundreds of KB and there is no reason to ship them every
 * couple of seconds. The full result comes back once, on completion.
 */
router.get('/chats/:chatId/apply/jobs/:jobId', async (req, res) => {
  try {
    const job = await applyJobs.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'No such apply job' });

    if (job.status === 'running') return res.json({ status: 'running' });
    if (job.status === 'done')    return res.json({ status: 'done', result: job.result });

    // failed | cancelled - per-field validation detail rides inside
    // result when the generator produced one.
    return res.json({
      status: job.status,
      error:  job.error || 'Apply failed',
      errors: (job.result && job.result.errors) || undefined,
    });
  } catch (err) {
    console.error('[alfred] apply job read failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/** POST /chats/:chatId/apply/jobs/:jobId/cancel - the modal's Cancel. The
 *  run stops at the next target boundary, never mid-body. */
router.post('/chats/:chatId/apply/jobs/:jobId/cancel', async (req, res) => {
  try {
    const stopped = await applyJobs.cancel(req.params.jobId);
    res.json({ ok: true, stopped });
  } catch (err) {
    console.error('[alfred] apply job cancel failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /agents/:agentId/log/apply
 *   Body: {
 *     entity, entityId, entityName,
 *     applyGroupId,            // shared across rows from one Apply
 *     description, reason,     // user-editable apply metadata
 *     whatChanged,             // this target's what_to_do
 *     bodyBefore, bodyAfter,   // for the audit JSONB columns
 *     sourceChatId,            // optional — the originating Alfred chat
 *     actor,                   // 'alfred' | 'manual'; default 'alfred'
 *                              //   When the user took an Alfred apply
 *                              //   and substantially rewrote it, they
 *                              //   can attribute it as their own.
 *     ownerUserId,
 *   }
 *
 *   Writes one log row tied to a draft-then-saved body. Called by the
 *   client after each Save that commits a body the user prepared via
 *   Alfred Apply. Multiple targets from a single Apply share the same
 *   applyGroupId so the History modal groups them into one card.
 */
router.post('/agents/:agentId/log/apply', async (req, res) => {
  try {
    const { agentId } = req.params;
    const {
      entity, entityId, entityName,
      applyGroupId,
      description, reason,
      whatChanged,
      bodyBefore, bodyAfter,
      sourceChatId,
      actor,
      ownerUserId,
    } = req.body || {};

    if (!entity || !entityId)   return res.status(400).json({ error: 'Missing entity or entityId' });
    if (!bodyBefore || !bodyAfter) return res.status(400).json({ error: 'Missing body snapshots' });
    if (!ownerUserId)           return res.status(400).json({ error: 'Missing ownerUserId' });

    const safeActor = actor === 'manual' ? 'manual' : 'alfred';

    const parent = await loadAgentViewingBody(agentId);
    const agentNameSnap = parent.body.name || parent.agent.slug;

    const row = await changeLog.insert({
      agentId,
      agentName:    agentNameSnap,
      actor:        safeActor,
      reason:       (reason || '').trim() || description || '',
      whatChanged:  (whatChanged || '').trim(),
      bodyBefore,
      bodyAfter,
      entity,
      entityId,
      entityName:   (entityName || '').trim(),
      sourceChatId: sourceChatId != null ? Number(sourceChatId) : null,
      sourceMsgId:  null,
      applyGroupId: applyGroupId || null,
      appliedBy:    ownerUserId,
    });

    res.json({ ok: true, logId: row.id });
  } catch (err) {
    console.error('[alfred] log/apply failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Manual change log + Validate & Log ────────────────────────────

/**
 * POST /agents/:agentId/log/validate
 *   Body: { entity, entityId, claim, ownerUserId }
 *   Runs the LLM change validator. Returns { matches, note, bodyBefore,
 *   bodyAfter, entityName } so the client can show the result and let
 *   the user confirm-and-log without a second body fetch.
 *
 *   bodyBefore = most recent agent_log row's body_after for this entity,
 *                else the first-version body (initial state).
 *   bodyAfter  = current viewing version body.
 */
router.post('/agents/:agentId/log/validate', async (req, res) => {
  try {
    const { agentId } = req.params;
    const { entity, entityId, claim, ownerUserId, agentSlug } = req.body || {};
    if (!entity || !entityId) return res.status(400).json({ error: 'Missing entity or entityId' });
    if (!claim || typeof claim !== 'string' || claim.trim().length === 0)
      return res.status(400).json({ error: 'Missing claim' });
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });

    // Resolve current body.
    let currentBody;
    let entityName;
    if (entity === 'agent') {
      const { agent, body } = await loadAgentViewingBody(entityId);
      currentBody = body;
      entityName  = body.name || agent.slug;
    } else if (entity === 'crew') {
      const { body } = await loadCrewViewingBody(entityId);
      currentBody = body;
      entityName  = body.name || `(crew ${entityId})`;
    } else {
      return res.status(400).json({ error: `Unknown entity "${entity}"` });
    }

    // Resolve previous-state body: last logged body_after for this
    // entity, else fall back to v1 body.
    const prior = await loadPriorBody({ entity, entityId });

    const v = await changeValidator.validateClaim({
      bodyBefore: prior.body,
      bodyAfter:  currentBody,
      claim,
      entity,
      agentSlug:  agentSlug || agentId,
      ownerUserId,
    });

    res.json({
      matches:    v.matches,
      note:       v.note,
      entityName,
      bodyBefore: prior.body,
      bodyAfter:  currentBody,
      priorSource: prior.source,  // 'last-log' | 'v1' | 'empty'
    });
  } catch (err) {
    console.error('[alfred] log/validate failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Load the "before" body for a Validate & Log operation.
 * Returns { body, source } where source is informational.
 */
async function loadPriorBody({ entity, entityId }) {
  // Most recent log entry's body_after, if any.
  const { agentLog } = require('../../db/schema');
  const { desc } = require('drizzle-orm');
  const recent = await drizzle().select().from(agentLog)
    .where(eq(agentLog.entityId, entityId))
    .orderBy(desc(agentLog.appliedAt))
    .limit(1);
  if (recent.length > 0) return { body: recent[0].bodyAfter, source: 'last-log' };

  // Fall back to v1 body.
  const d = drizzle();
  if (entity === 'agent') {
    const versions = await d.select().from(builderAgentVersions)
      .where(and(eq(builderAgentVersions.agentId, entityId), eq(builderAgentVersions.number, 1)))
      .limit(1);
    if (versions.length > 0) return { body: versions[0].body, source: 'v1' };
  } else {
    const versions = await d.select().from(builderCrewVersions)
      .where(and(eq(builderCrewVersions.crewId, entityId), eq(builderCrewVersions.number, 1)))
      .limit(1);
    if (versions.length > 0) return { body: versions[0].body, source: 'v1' };
  }
  return { body: {}, source: 'empty' };
}

/**
 * POST /agents/:agentId/log
 *   Body: { entity, entityId, entityName, reason, whatChanged,
 *           bodyBefore, bodyAfter, ownerUserId }
 *   Writes a manual log row. Caller is responsible for calling
 *   /log/validate first and only proceeding when the user confirms
 *   (matches === 'yes' or 'partial').
 */
router.post('/agents/:agentId/log', async (req, res) => {
  try {
    const { agentId } = req.params;
    const {
      entity, entityId, entityName, reason, whatChanged,
      bodyBefore, bodyAfter, ownerUserId,
    } = req.body || {};

    if (!entity || !entityId) return res.status(400).json({ error: 'Missing entity or entityId' });
    if (!bodyBefore || !bodyAfter) return res.status(400).json({ error: 'Missing body snapshots' });
    if (!ownerUserId) return res.status(400).json({ error: 'Missing ownerUserId' });

    // Snapshot the agent's display name.
    const parent = await loadAgentViewingBody(agentId);
    const agentNameSnap = parent.body.name || parent.agent.slug;

    const row = await changeLog.insert({
      agentId,
      agentName:    agentNameSnap,
      actor:        'manual',
      reason:       (reason || '').trim(),
      whatChanged:  (whatChanged || '').trim(),
      bodyBefore,
      bodyAfter,
      entity,
      entityId,
      entityName:   (entityName || '').trim(),
      appliedBy:    ownerUserId,
    });

    res.json({ ok: true, logId: row.id });
  } catch (err) {
    console.error('[alfred] manual log insert failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /agents/:agentId/log
 *   List log rows for the agent, newest first.
 *   Used by the ChangeLog panel (slice 4 UI).
 */
router.get('/agents/:agentId/log', async (req, res) => {
  try {
    const rows = await changeLog.listForAgent(req.params.agentId, 100);
    res.json({ entries: rows });
  } catch (err) {
    console.error('[alfred] log list failed:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
