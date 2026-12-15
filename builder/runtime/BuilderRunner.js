/**
 * Builder V2 — BuilderRunner (engine).
 *
 * Plugin-agnostic. One run per HTTP request. Loops the crew's
 * blocking-lane addons in order, looks each plugin up in the
 * registry, and delegates the LLM-shape concerns (streaming vs
 * one-shot, output parsing, memory write extraction) to the plugin
 * descriptor's `run()`.
 *
 * The engine owns:
 *   - resolving the addons list for the requested version
 *   - loading the conversation memory blob (builderMemory)
 *   - fetching message history per addon's context.history config
 *   - assembling the prompt (promptAssembler)
 *   - emitting SSE events (addon.start / .prompt / .output / .error)
 *   - merging memory writes back into the blob and persisting it
 *   - persisting an addon_runs row per execution (P2)
 *
 * Plugins own:
 *   - the LLM call shape (which provider method, streaming vs not)
 *   - usage logging when the call streams (one-shot is auto-logged by llm.js)
 *   - output parsing
 *   - memoryWrites extraction from the parsed output
 *
 * See docs/guides/BUILDER_V2_ADDONS.md for the full plugin contract.
 *
 * SSE events emitted by the engine (per turn):
 *   conversation, addon.start, addon.prompt, addon.token (from plugin),
 *   addon.output, addon.error, assistant.message, done
 */

const llmService = require('../../services/llm');
const { eq } = require('drizzle-orm');
const db = require('../../services/db.pg');
const stopRegistry = require('./stopRegistry');
const { loadLiveReader } = require('../../liveData/promptReader');
const { conversations, messages } = require('../../db/schema');
const { mergeMetadata } = require('./conversationMeta');
const { buildReplyTiming, saveReplyTiming } = require('./replyTiming');
const { resolveRunnable } = require('../services/builderProjects');
const { logUsage } = require('../../services/usageLogger');
const builderMemory = require('./builderMemory');
const fieldHandling = require('./fieldHandling');
const messageHandling = require('./messageHandling');
const { seedPinnedFields } = require('./pinnedFields');
const { runAddon, saveTransition } = require('./addonRunner');
const guardrail = require('../plugins/guardrail/addon.guardrail');
const addonRunsStore = require('./addonRunsStore');
const conversationPush = require('../../services/conversation-push.service');
const { dispatchOfflineAddons } = require('./offlineDispatcher');
const { dispatchLiveBrainPanels } = require('./liveBrainDispatcher');
const { dispatchProfilerPanels } = require('./profilerDispatcher');
const refusalTurn = require('./refusalTurn');
const errorCenter = require('../services/errorCenter');
const modelsService = require('../../services/models.service');

// Provider-id → display label, pre-indexed so the per-addon resolve
// is O(1). Source of truth is services/models.service.js; mirror in
// the addon-run payload so the chat UI can show "OpenAI · GPT-4o mini"
// without a separate lookup.
const PROVIDER_LABELS_BY_ID = Object.fromEntries(
  modelsService.PROVIDERS.map(p => [p.id, p.label]),
);

function resolveModelLabel(modelRef) {
  if (!modelRef || !modelRef.modelId) return null;
  const m = modelsService.getModel(modelRef.modelId);
  if (!m) return null;
  return {
    providerName: PROVIDER_LABELS_BY_ID[m.providerId] || m.providerId,
    modelName:    m.name,
  };
}

// Side-effect: ensure built-in plugins are registered.
require('../plugins');

/**
 * Map the runtime `version` arg to the resolver `mode`.
 *   'active'    → builder/admin marker
 *   'published' → customer-facing pointer (falls back to active→viewing
 *                 inside resolveRunnable)
 *   anything else (incl. 'viewing' / undefined) → the editor working copy
 */
function versionToMode(version) {
  if (version === 'active') return 'active';
  if (version === 'published') return 'published';
  return 'viewing';
}

/**
 * The crewId → working-copy body map of a turn: `overrideCrewBodies` with
 * the legacy single `overrideCrewBody` folded in under the current crew
 * (the map wins when both exist — caller intent).
 */
function crewBodyOverridesFor({ currentCrewId, overrideCrewBody, overrideCrewBodies }) {
  const map = { ...(overrideCrewBodies || {}) };
  if (overrideCrewBody && currentCrewId && !map[currentCrewId]) {
    map[currentCrewId] = overrideCrewBody;
  }
  return map;
}

/**
 * Resolve the agent + crew a user turn starts on — THE one definition, used
 * by `runOnce` and by the chat route, which needs the same bodies BEFORE it
 * saves the message (the data protection gate, #986) and then hands the
 * result to `runOnce` so the turn never resolves twice or differently.
 *
 * `currentCrewId` = the per-turn override, else the conversation's
 * `metadata.currentCrewId`, else null (→ the agent's default crew).
 */
async function resolveTurnRunnable({
  agentSlug, ownerUserId, version, currentCrewId,
  overrideAgentBody = null, overrideCrewBody = null, overrideCrewBodies = null,
}) {
  const map = crewBodyOverridesFor({ currentCrewId, overrideCrewBody, overrideCrewBodies });
  return resolveRunnable({
    agentSlug,
    ownerUserId,
    mode: versionToMode(version),
    overrideCrewId: currentCrewId,
    overrideAgentBody,
    overrideCrewBody: (currentCrewId && map[currentCrewId]) || overrideCrewBody,
  });
}

/**
 * Partition an ordered blocking-lane addon array into STEPS.
 *
 * A step is a set of addons that run concurrently; steps run in
 * sequence with a barrier between them. Storage is the flat, ordered
 * array — the step boundaries are derived here from each addon's
 * `joinsPreviousStep` link bit:
 *
 *   - `joinsPreviousStep === true` → this addon shares the PREVIOUS
 *     addon's step (the link is a parallel join `‖`).
 *   - otherwise → this addon starts a NEW step (the link is a
 *     barrier `→`). This is the default, so an array with no flags
 *     yields one addon per step = the original sequential behavior.
 *
 * Defensive normalization (mirrors the editor's rules so a
 * hand-edited body can't produce a nonsense chain):
 *   - the FIRST addon always starts a new step (can't join nothing).
 *   - a Talker always starts a new step (a reply sink is its own
 *     step; it can never be a parallel member).
 *
 * @param {Array} addons — blocking-lane instances, in authored order
 * @returns {Array<Array>} steps, each an array of instances
 */
function deriveSteps(addons) {
  const steps = [];
  for (const inst of Array.isArray(addons) ? addons : []) {
    const isTalker = inst && inst.pluginId === 'talker';
    const joins = inst
      && inst.joinsPreviousStep === true
      && !isTalker
      && steps.length > 0;
    if (joins) {
      steps[steps.length - 1].push(inst);
    } else {
      steps.push([inst]);
    }
  }
  return steps;
}

/**
 * Run ONE crew's main-lane chain, step by step.
 *
 * Extracted to module level (it used to be a closure inside `runOnce`)
 * because the proactive path needs the identical semantics: same step
 * partitioning, same barriers, same break handling, same last-writer-wins
 * aggregation. Two copies of this loop would drift, and the drift would
 * show up as "the chain behaves differently when nobody typed", which is
 * the worst possible bug to debug.
 *
 * Returns:
 *   - `chainText`       the last talker's reply, or ''
 *   - `chainTransition` true if any Transition Router fired
 *   - `cascadeTo`       next crew id when a fireImmediately transition
 *                       matched; else null. Callers decide whether to
 *                       honour it (`runOnce` does, `runProactive` doesn't).
 *   - `refusals`        Talkers whose provider refused and that sent the
 *                       fixed reply instead (refusalTurn.js), with their ids
 *
 * @param {object} ctx   the shared per-turn execution context
 * @param {Array}  blockingForChain  main-lane instances in authored order
 */
async function runChainSteps(ctx, blockingForChain) {
  let chainText = '';
  let chainTransition = false;
  let cascadeTo = null;
  const refusals = [];
  // {{reply}} (#963): this turn's reply so far — what earlier crews of a
  // cascade already said (`replyPrefix`, set by runOnce) plus this chain's.
  const prefix = typeof ctx.replyPrefix === 'string' ? ctx.replyPrefix : '';
  const replyNow = () => (prefix && chainText ? `${prefix}\n\n${chainText}` : (prefix || chainText));
  ctx.replySoFar = replyNow();

  // Partition into steps, then run each step's addons concurrently.
  // A step of one addon (the default for an un-grouped chain) is
  // exactly the old sequential behavior — Promise.all over a
  // single-element array awaits that one addon.
  const chain = Array.isArray(blockingForChain) ? blockingForChain : [];
  const steps = deriveSteps(chain);
  for (const step of steps) {
    // Task #816: Stop pressed — don't start another step.
    if (ctx.isStopped()) break;
    // "Hold the answer" (#963): a Talker runs HELD (nothing streams) when
    // an enabled Guardrail with hold ON comes after it in this chain.
    const talker = step.find(a => a && a.pluginId === 'talker');
    ctx.holdReply = !!talker
      && chain.slice(chain.indexOf(talker) + 1)
        .some(a => a && a.pluginId === guardrail.GUARDRAIL_PLUGIN_ID && a.enabled !== false && guardrail.acts(a));
    // addonRunner stays the single source of truth for how ONE
    // addon executes. Same-step addons all close over the same
    // `ctx`/`memory`: they read the same pre-step snapshot and merge
    // their writes in-place (distinct fields don't collide; a shared
    // field is last-writer-wins, which the author is responsible for
    // not wiring). The barrier lives BETWEEN steps — the next step
    // starts only after every addon in this one has resolved.
    const results = await Promise.all(
      step.map(instance => runAddon({ ctx, instance })),
    );

    // Aggregate in authored (array) order so cascade-target and
    // reply-text resolution stay deterministic ("last writer wins"
    // by the order the author laid the cards out). A break from any
    // member stops the chain AFTER this step completes — every
    // member of a parallel step has already run by the time we see
    // the break, which is the correct barrier semantics.
    let stepBroke = false;
    for (const [i, { result, didTransition, broke }] of results.entries()) {
      // A Guardrail whose verdict applies (hold ON) but that FAILED — model
      // error, cut off, no valid verdict (#963): its "If it fails" setting.
      // Fail closed (the default) = exactly what a block does.
      const inst = step[i];
      if (!result && inst && inst.pluginId === guardrail.GUARDRAIL_PLUGIN_ID && guardrail.acts(inst)
        && guardrail.settingsOf(inst).onError === 'block') {
        const out = guardrail.blockOutcome(inst);
        chainText = out.assistantText;
        stepBroke = true;
        if (out.transition && await saveTransition(ctx, out.transition.to)) chainTransition = true;
        try {
          ctx.emit('warning', {
            code: 'guardrail_failed_closed',
            instanceId: inst.instanceId,
            message: 'The Guardrail gave no verdict, so it failed closed: the block message was sent instead of the reply.',
          });
        } catch { /* emit is best-effort */ }
        continue;
      }
      if (didTransition) {
        chainTransition = true;
        const fireImmediately = result?.transition?.fireImmediately !== false;
        if (fireImmediately && result?.transition?.to) {
          cascadeTo = result.transition.to;
        }
      }
      if (result && typeof result.assistantText === 'string' && result.assistantText) {
        chainText = result.assistantText;
      }
      if (result && result.refusal && inst) refusals.push({ ...result.refusal, instanceId: inst.instanceId });
      if (broke) stepBroke = true;
    }
    ctx.replySoFar = replyNow();
    if (stepBroke) break;
  }
  ctx.holdReply = false;
  return { chainText, chainTransition, cascadeTo, refusals };
}

/**
 * Run one turn end-to-end.
 *
 * @param {object} args
 * @param {string} args.agentSlug
 * @param {string} args.ownerUserId
 * @param {number} args.userId — internal DB user id; required for memory persistence
 * @param {number} args.conversationId — internal (DB) conversation id; required for usage logs
 * @param {number} args.userMessageId — DB id of THIS turn's just-inserted user message.
 *   Used to cap `historyService` queries so blocking addons don't see the current
 *   turn's own rows.
 * @param {number} args.assistantMessageId — DB id of the (pending) assistant message; addon_runs FK
 * @param {string} args.userMessage
 * @param {'viewing'|'active'} args.version
 * @param {string|null} [args.overrideCrewId] — explicit override (e.g. the user
 *   picked a different crew from the chat header dropdown). When provided, takes
 *   precedence over `conversation.metadata.currentCrewId` and is persisted as the
 *   new pointer so subsequent turns default to it.
 * @param {object|null} [args.overrideAgentBody] — working-copy agent body sent
 *   by the builder UI so unsaved edits run against the draft state. Falls back
 *   to the saved viewing version body when null/missing.
 * @param {object|null} [args.overrideCrewBody] — working-copy crew body. Same
 *   purpose as overrideAgentBody but scoped to the routed crew.
 * @param {function} args.emit — (eventType, payload) → void; writes an SSE event
 * @returns {Promise<{ assistantText: string }>}
 */
async function runOnce(args) {
  return thenSettle(hold => runTurn(args, hold));
}

/**
 * Run a turn, then do what field setup (#1022) asks of the customer's message.
 * Last, whatever happened: the steps of a stopped or failed turn may already
 * have collected the field.
 */
async function thenSettle(run) {
  const hold = { ctx: null };
  try {
    return await run(hold);
  } finally {
    if (hold.ctx) await messageHandling.settle(hold.ctx);
  }
}

async function runTurn({
  agentSlug,
  ownerUserId,
  userId,
  conversationId,
  // Task #816: registry key of this turn's stop flag (null = not
  // stoppable, e.g. non-builder callers). Read via ctx.isStopped().
  stopKey = null,
  userMessageId,
  assistantMessageId,
  userMessage,
  version,
  overrideCrewId = null,
  overrideAgentBody = null,
  overrideCrewBody  = null,
  // Map of crewId → working-copy crew body. Used by the cascade loop so
  // a Transition Router hop into a non-current crew sees that crew's
  // UNSAVED edits, not the saved DB body. The current crew is still
  // covered by `overrideCrewBody` (backward compat) — we merge it in
  // below so the lookup is uniform.
  overrideCrewBodies = null,
  emit,
  // The conversation row when the caller already read it this turn (the chat
  // route does — #914). Only its `metadata` is used. Omitted → read here.
  convRow: preloadedConvRow = null,
  // When the server received the customer's message (the chat route stamps
  // it first thing) — for the reply timing (#985). Omitted → this call's start.
  receivedAt = null,
  // The runnable the chat route already resolved with `resolveTurnRunnable`
  // and the same arguments (#986 — it checks the message against it before
  // saving). Omitted → resolved here.
  runnable: preResolvedRunnable = null,
  // The customer's UI language ('he' | 'en', from the chat route) — the
  // fixed reply after a provider refusal uses it when the message itself
  // doesn't say which language (refusalTurn.languageOf).
  lang = null,
}, hold) {
  const totalStart = Date.now();

  // Reply timing (#985): note when the first word streamed. Observes the
  // events only — every event still goes out exactly as before.
  let firstTextAt = null;
  const emitRaw = emit;
  emit = (type, payload) => {
    if (firstTextAt === null && type === 'addon.token') firstTextAt = Date.now();
    return emitRaw(type, payload);
  };

  // Resolve the current-crew pointer. Priority:
  //   1. explicit per-turn override from the request (user-picked crew)
  //   2. conversation.metadata.currentCrewId (set by a prior Transition Router firing)
  //   3. null → resolver falls back to the agent's defaultCrewId
  const drizzle = db.getDrizzle();
  const [convRow] = preloadedConvRow
    ? [preloadedConvRow]
    : await drizzle.select().from(conversations)
      .where(eq(conversations.id, Number(conversationId))).limit(1);
  const metaCrewId = (convRow?.metadata && convRow.metadata.currentCrewId) || null;
  const currentCrewId = overrideCrewId || metaCrewId;

  // Persist the override into metadata so subsequent turns default to it.
  // (The route handler also pre-persists before emitting `conversation`
  // so the SSE event already reflects this — kept here as a defensive
  // idempotent retry in case that pre-persist failed.)
  if (overrideCrewId && overrideCrewId !== metaCrewId) {
    try {
      // Merged in the database (#968): never write back the turn's copy.
      const patch = { currentCrewId: overrideCrewId };
      await drizzle.update(conversations)
        .set({ metadata: mergeMetadata(patch), updatedAt: new Date() })
        .where(eq(conversations.id, Number(conversationId)));
      if (convRow) convRow.metadata = { ...(convRow.metadata || {}), ...patch };
    } catch (err) {
      console.error('[BuilderRunner] override crew persist failed:', err.message);
    }
  }

  // Build a uniform crewId → body map. `overrideCrewBody` (the legacy
  // single-crew override) gets folded in under the resolved current
  // crew id so the cascade lookup below covers it without special
  // cases. Map wins over individual when both exist (caller intent).
  const crewBodyOverrides = crewBodyOverridesFor({ currentCrewId, overrideCrewBody, overrideCrewBodies });

  // ── 1. Resolve runnable: which crew + addons for this version. ──
  const runnable = preResolvedRunnable || await resolveTurnRunnable({
    agentSlug,
    ownerUserId,
    version,
    currentCrewId,
    overrideAgentBody,
    overrideCrewBody,
    overrideCrewBodies,
  });

  // Multi-persona: prefer the named `personas[]`; fall back to the
  // legacy single `persona` string (seeded as one general persona
  // applied to all addons) so agents saved before multi-persona keep
  // working. The assembler picks which apply per addon via `appliesTo`.
  const agentPersonas    = Array.isArray(runnable.agent.body?.personas)
    ? runnable.agent.body.personas
    : (runnable.agent.body?.persona
        ? [{ id: 'persona_main', name: 'main', content: runnable.agent.body.persona, appliesTo: ['*'] }]
        : []);
  const agentParameters  = Array.isArray(runnable.agent.body?.parameters) ? runnable.agent.body.parameters : [];
  const agentEnums       = Array.isArray(runnable.agent.body?.enums)      ? runnable.agent.body.enums      : [];
  const agentNameForLogs = runnable.agent.body?.name || agentSlug;
  const crewLabel        = runnable.crew.body?.name || 'crew';
  // Agent-level cortex runs BEFORE the crew's cortex on every turn.
  // Sees the same memory / brain / history; outputs feed into the crew
  // chain that follows. Restricted plugins (Talker, Transition Router)
  // are filtered out at the picker level on the client, but a defensive
  // filter here keeps a hand-edited body from spawning a forbidden one.
  const RESTRICTED_AT_AGENT = new Set(['talker', 'transition-router']);
  const agentCortex = Array.isArray(runnable.agent.body?.cortex) ? runnable.agent.body.cortex : [];
  const crewAddons  = Array.isArray(runnable.crew.body?.addons) ? runnable.crew.body.addons : [];
  const allAddons   = [
    ...agentCortex.filter(a => !RESTRICTED_AT_AGENT.has(a?.pluginId)),
    ...crewAddons,
  ];
  // Build the blocking chain as two SEGMENTS with a hard barrier at the
  // agent-cortex → crew-chain seam. A parallel step must never span the
  // two scopes: agent cortex is "pre-crew" work, and the author edits
  // the two chains on separate canvases, so they can't see (or intend)
  // a cross-scope group. Concretely: the FIRST crew blocking addon
  // always starts its own step, even if it carries a stale
  // `joinsPreviousStep: true` (e.g. the addon it used to run parallel
  // with was deleted). Without this, that stale flag would merge the
  // crew addon into the agent cortex's last step.
  const agentBlocking = agentCortex
    .filter(a => !RESTRICTED_AT_AGENT.has(a?.pluginId))
    .filter(a => a.lane === 'main' && a.enabled !== false);
  const crewBlocking = crewAddons
    .filter(a => a.lane === 'main' && a.enabled !== false)
    .map((a, i) => (i === 0 && a.joinsPreviousStep ? { ...a, joinsPreviousStep: false } : a));
  const blockingAddons = [...agentBlocking, ...crewBlocking];

  // ── 2. Load accumulated brain state + accessors for the prompt. ──
  //
  // The blob is normalized to `{ memory, thinking }` by loadMemory.
  // Extractors write to memory; Thinker writes to thinking; Talker /
  // other prompt-bearing addons read from both. Dynamic Context is
  // resolved against memory field values inside the assembler — no
  // separate brain section.
  const memory = await builderMemory.loadMemory(userId, conversationId);
  // Seed `source: 'pinned'` fields' defaults into memory BEFORE any
  // readers (prompt assembler, addon prompts, …) close over the
  // accessor closures below. Idempotent — only writes when the slot is
  // empty, so existing conversation memory and the chat-header swap
  // chip's per-conversation overrides always win.
  try {
    const seeded = seedPinnedFields(memory, runnable);
    if (seeded > 0) {
      await builderMemory.saveMemory(userId, conversationId, memory);
    }
  } catch (err) {
    console.error('[BuilderRunner] pinned-field seed failed:', err.message);
  }
  // Prompts read fields through field setup (#1022); rules, transitions,
  // filters and formulas read `memory` itself. `ctx.runnable` at call time:
  // a transition inside the turn changes the fields in scope.
  const fieldReaders = fieldHandling.promptReaders(memory, () => ctx.runnable, builderMemory.rawReaders(memory));
  const { fieldValueOf, memoryValuesByDomain, memoryDomainList } = fieldReaders;
  const thinkingValuesByDomain = (domain) => builderMemory.valuesForDomain(memory, domain, 'thinking');
  const thinkingDomainList     = ()       => builderMemory.listDomainsWithValues(memory, 'thinking');
  // KB Retriever slots — read by the {{kb-retrieve:NAME}} token. Closes
  // over the live blob so a Retriever upstream this turn is visible.
  const retrievalValueOf       = (name)   => builderMemory.getRetrieval(memory, name);

  // ── 3. Build the shared per-turn execution context. ──
  // `addonRunner` and `offlineDispatcher` both consume this shape.
  // Anything stable across all addons in this turn lives here so the
  // per-addon callsites stay tiny.
  //
  // `historyExcludeFromMessageId` scopes `historyService` queries to
  // messages strictly BEFORE the current turn's user message id. The
  // route handler inserts BOTH the user message AND an empty
  // assistant placeholder before this function is called (the
  // placeholder is needed up-front so `addon_runs.message_id` has a
  // valid FK target). Without the cutoff, any blocking addon's
  // `history` would see both current-turn rows — the placeholder
  // even arrives empty, which is worse than just being extra context.
  // We FLIP the cutoff between phases below: blocking gets the cap,
  // offline gets none (it runs after we persist the assistant text,
  // so including the current turn is both correct and desired).
  const ctx = {
    runnable,
    agentSlug,
    ownerUserId,
    userId,
    conversationId,
    isStopped: () => !!stopKey && stopRegistry.isStopped(stopKey),
    assistantMessageId,
    userMessage,
    crewLabel,
    agentNameForLogs,
    agentPersonas,
    agentParameters,
    agentEnums,
    memory,
    memoryValuesByDomain,
    memoryDomainList,
    thinkingValuesByDomain,
    thinkingDomainList,
    retrievalValueOf,
    fieldValueOf,
    fieldReaders,
    // {{live:KEY}} (#1058): the agent's live texts, read once for the turn.
    liveValueOf: await loadLiveReader(runnable),
    // Fields that became new or changed this turn and whose message must be
    // acted on when the turn is over (#1022) — see messageHandling.js.
    fieldChanges: [],
    userMessageId: Number(userMessageId) || null,
    drizzle,
    convRow,
    emit,
    llm: llmService,
    logUsage,
    resolveModelLabel,
    // Blocking-phase cutoff. Flipped to `undefined` before the
    // offline phase (see below).
    historyExcludeFromMessageId: Number.isFinite(userMessageId) && userMessageId > 0
      ? Number(userMessageId)
      : undefined,
    // One history read per phase instead of one per add-on (#914). Replaced
    // whenever this turn writes a message (before the offline phase below).
    historyCache: new Map(),
    // A provider refusal on this user turn → the Talker sends the fixed reply
    // in the conversation's language (refusalTurn.js). Proactive turns don't.
    refusalFallback: true,
    lang: lang === 'en' || lang === 'he' ? lang : null,
  };

  hold.ctx = ctx;

  let assistantText = '';
  let anyTransition = false;
  /** Talkers whose provider refused this turn (refusalTurn.js). */
  const refusals = [];
  /** The crews this turn transitioned OUT of — `on_transition` triggers can
   *  be limited to one of them (`fromCrewId`, #921). */
  const transitionFrom = new Set();

  /** Max transition cascades we'll follow in one turn. A guard against
   *  loops, not a soft limit — authors shouldn't be relying on chained
   *  transitions to do anything more sophisticated than "A → B → C". */
  const MAX_TRANSITION_HOPS = 4;

  /** Bound to this turn's ctx — see `runChainSteps` at module level. */
  const runChain = (blockingForChain) => runChainSteps(ctx, blockingForChain);

  // ── 4. Run the blocking chain. addonRunner is the SINGLE source of ──
  // truth for "how one addon executes" — same code path the offline
  // dispatcher uses below. The orchestration here (sequential,
  // honouring `breakChain`) is what makes this the blocking lane.
  //
  // First pass: agent.cortex (filtered) → current crew's main-lane
  // chain. Then, while the last chain finished with a fireImmediately
  // cascade target, swap to that crew's main-lane chain and run it.
  // Agent cortex does NOT re-run on cascades — it already produced its
  // outputs in the first pass, and its purpose is "pre-crew" work.
  {
    const firstCrewId = ctx.runnable?.crew?.id;
    ctx.replyPrefix = '';
    const first = await runChain(blockingAddons);
    if (first.chainText) assistantText = first.chainText;
    refusals.push(...first.refusals);
    if (first.chainTransition) {
      anyTransition = true;
      if (firstCrewId) transitionFrom.add(firstCrewId);
    }

    let cascadeTo = first.cascadeTo;
    let hops = 0;
    while (cascadeTo && hops < MAX_TRANSITION_HOPS && !ctx.isStopped()) {
      hops += 1;
      // Reset crew-transition-scoped system fields (e.g. `moveOn`)
      // BEFORE the next crew's chain runs. Otherwise the new crew's
      // Thinker / Router would see the stale signal from the crew
      // we just left and might trigger again unwarranted.
      const { resetSystemFields } = require('./systemFields');
      resetSystemFields(memory, 'crew-transition');
      try {
        await builderMemory.saveMemory(userId, conversationId, memory);
      } catch (err) {
        console.error('[BuilderRunner] system-field reset save failed:', err.message);
      }

      // Resolve the new crew's runnable and reseat the shared ctx so
      // addonRunner sees the right crew body (fields, name, etc.).
      const nextRunnable = await resolveRunnable({
        agentSlug,
        ownerUserId,
        mode: versionToMode(version),
        overrideCrewId: cascadeTo,
        overrideAgentBody,
        // Pick this crew's working body from the map so cascades respect
        // unsaved edits to the target. `null` falls back to the DB body.
        overrideCrewBody: crewBodyOverrides[cascadeTo] || null,
      });
      ctx.runnable  = nextRunnable;
      ctx.crewLabel = nextRunnable.crew.body?.name || ctx.crewLabel;
      const nextBlocking = (Array.isArray(nextRunnable.crew.body?.addons) ? nextRunnable.crew.body.addons : [])
        .filter(a => a.lane === 'main' && a.enabled !== false);

      ctx.replyPrefix = assistantText; // {{reply}} in the next crew sees what was said
      const next = await runChain(nextBlocking);
      refusals.push(...next.refusals);
      // CONCATENATE cascade-chain talker text instead of clobbering it.
      // Each chain may have its own Talker; both stream tokens into the
      // same chat bubble live (one row per turn), so the persisted /
      // history-reload text MUST mirror what the user already saw — both
      // talkers' contributions, in order, separated by a blank line.
      // Previously `assistantText = next.chainText` dropped the prior
      // crew's reply silently, so the persisted message + history reload
      // only carried the last talker's text.
      if (next.chainText) {
        assistantText = assistantText
          ? `${assistantText}\n\n${next.chainText}`
          : next.chainText;
      }
      if (next.chainTransition) {
        anyTransition = true;
        if (nextRunnable.crew?.id) transitionFrom.add(nextRunnable.crew.id);
      }
      cascadeTo = next.cascadeTo;
    }

    if (cascadeTo) {
      // Hit the cap — emit a warning so authors see the cascade was
      // truncated rather than silently stopping mid-loop.
      try {
        emit('warning', {
          code:    'transition_cascade_limit',
          message: `Stopped transition cascade at ${MAX_TRANSITION_HOPS} hops in one turn. ` +
                   `The last hop wanted to fire crew "${cascadeTo}" but the guard kicked in.`,
        });
      } catch { /* emit is best-effort */ }
    }
  }

  // Task #816: the user pressed Stop while the chain was running.
  // Whatever the chain produced so far is dropped — no reply persisted
  // (the route deletes the empty placeholder), no `assistant.message`,
  // no offline lane, no panels. Memory writes from steps that already
  // completed stay. `turn.stopped` is the client's cue to release the
  // composer.
  if (ctx.isStopped()) {
    emit('turn.stopped', {});
    return { assistantText: '', stopped: true, totalMs: Date.now() - totalStart };
  }

  // ── 5. Persist the assistant text and announce the turn's reply. ──
  // We do this BEFORE the offline phase so:
  //   - the user sees the reply land in the chat right away (the
  //     stream stays open until offline addons finish, but
  //     `assistant.message` already happened)
  //   - offline addons (Summarizer, …) see the FULL assistant message
  //     when they query history, not the empty placeholder the route
  //     handler reserved up-front
  //
  // Best-effort: a DB hiccup here shouldn't break the conversation —
  // the route handler has a fallback cleanup path for an empty
  // placeholder. Errors are logged; the offline phase still runs.
  if (assistantText && Number.isFinite(assistantMessageId) && assistantMessageId > 0) {
    try {
      await drizzle.update(messages)
        .set({ content: assistantText })
        .where(eq(messages.id, Number(assistantMessageId)));
      emit('assistant.message', {
        messageId: Number(assistantMessageId),
        text:      assistantText,
      });
      // Reply timing (#985): kept on the reply message AFTER it was saved
      // and announced — fire-and-forget, never throws, never waits.
      try {
        saveReplyTiming(assistantMessageId, buildReplyTiming({ receivedAt: receivedAt ?? totalStart, firstTextAt, finishedAt: Date.now() }));
      } catch { /* timing is a nicety; the turn goes on */ }
    } catch (err) {
      console.error('[BuilderRunner] assistant text persist failed:', err.message);
    }
  }

  // ── 5b. A provider refused this turn and the customer got the fixed ──
  // reply (refusalTurn.js): mark the customer's message and the reply so no
  // model gets them as history from here on — the offline lane right below
  // included. Otherwise every later turn is refused too.
  if (refusals.length > 0 && assistantText) {
    try {
      const r = refusals[0];
      await refusalTurn.markTurn([userMessageId, assistantMessageId], {
        provider: r.provider,
        code: r.code,
        instanceId: r.instanceId,
        lang: r.lang,
        fallbackSent: true,
        leftOutOfHistory: true,
      });
    } catch (err) {
      console.error('[BuilderRunner] refusal mark failed:', err.message);
      errorCenter.record(err, { area: 'turn', code: 'refusal_mark_failed', kind: 'database' });
    }
  }

  // ── 6. Dispatch the OFFLINE lane. ──
  // Offline addons run AFTER the user-facing reply streams + lands in
  // the DB. They see the full turn (current user message + filled
  // assistant message) — that's the point of the offline phase. We
  // flip the cutoff to `undefined` so `historyService` returns
  // everything up to the present. Each offline addon emits the same
  // SSE event family as a blocking addon via `addonRunner`; only the
  // `addon.start.lane` field distinguishes them on the client. Runs
  // in parallel; awaited here so the request stays open until they
  // finish — which is what lets the chat UI render their cards in
  // the same timeline.
  ctx.historyExcludeFromMessageId = undefined;
  ctx.historyCache = new Map(); // the reply text was just written
  // {{reply}} in the offline lane = the whole reply the customer got (#963 —
  // an offline Guardrail audits it, flag only).
  ctx.replySoFar = assistantText;
  ctx.replyPrefix = '';
  ctx.transitionFromCrewIds = [...transitionFrom];
  await dispatchOfflineAddons({ ctx, didTransition: anyTransition });

  // ── 7. Compute the Live Brain panels. Same non-blocking phase as the
  // offline lane (after the reply lands), and after it so panels can read
  // anything the offline addons just wrote. Never blocks the reply.
  await dispatchLiveBrainPanels({ ctx, didTransition: anyTransition });

  // ── 8. Compute the Profiler panels — the SECOND customer surface.
  // Same non-blocking phase, right after Live Brain so a profiler panel
  // can read anything the brain / offline addons just wrote. Never blocks
  // the reply. No-op unless the agent has `profiler.panels`.
  await dispatchProfilerPanels({ ctx, didTransition: anyTransition });

  return { assistantText, totalMs: Date.now() - totalStart };
}

/**
 * Run a PROACTIVE turn — the agent speaks (or decides not to) without
 * anybody having typed.
 *
 * This is the second half of the Triggers feature: a trigger decides
 * WHICH conversation deserves attention (agent-scoped, see
 * docs/guides/BUILDER_V2_TRIGGERS.md), and this runs the crew chain on
 * it. Deliberately NOT a mode flag on `runOnce` — the user-turn path is
 * production-critical and branching it for a case with different rules
 * at half a dozen points is how both paths end up subtly wrong. The
 * genuinely shared part (how a chain of steps executes) is
 * `runChainSteps`, which both call.
 *
 * How a proactive turn differs from a user turn, and why:
 *
 *   - **Only the named crew's main lane runs.** The agent cortex does
 *     NOT. It exists to do pre-crew work on a user's message, and there
 *     is no user message; running its extractors against nothing would
 *     burn calls to re-derive what it already derived. The author picks
 *     one crew and that is exactly what executes.
 *
 *   - **No transition cascade.** A Transition Router inside the chain
 *     still does its own job (it moves `currentCrewId` for the next
 *     turn — that is `addonRunner`'s side effect, and it is the author's
 *     deliberate choice). But we do not chase `fireImmediately` into a
 *     second crew's chain here. A proactive turn is a one-off visit;
 *     chaining crews with nobody watching multiplies both the cost and
 *     the ways it can surprise you.
 *
 *   - **No offline lane, no Live Brain, no Profiler.** All three are
 *     per-user-turn surfaces. Recomputing them on a turn nobody is
 *     watching spends LLM calls to refresh panels no one is looking at.
 *
 *   - **The assistant message is created LAST, and only if there is
 *     text.** A user turn reserves an empty placeholder up front so
 *     `addon_runs` has a message id to point at, then deletes it if the
 *     chain produced nothing. We can't do that here: staying silent is a
 *     DESIGNED outcome for a proactive turn, and an insert-then-delete
 *     would move `conversations.last_message_at` on every silent
 *     attempt — a permanent lie about when the conversation was last
 *     active, told once per nudge. So the chain runs with
 *     `assistantMessageId: null` and the rows are claimed afterwards via
 *     `addonRunsStore.attachRunsToMessage`.
 *
 *   - **The brief is never persisted.** It fills the LLM's message slot
 *     for this turn and nothing else. Writing it to `messages` would put
 *     words in the customer's mouth — their transcript would contain an
 *     instruction they never typed. It is returned here so the caller
 *     can store it on the trigger event row, where it belongs.
 *
 * @param {object}  args
 * @param {string}  args.agentSlug
 * @param {string}  args.ownerUserId
 * @param {number}  args.userId              internal DB user id
 * @param {number}  args.conversationId
 * @param {string}  args.crewId              the crew whose chain to run. Required —
 *                                           proactive never guesses at a crew.
 * @param {string}  [args.brief]             author text that fills the user-message
 *                                           slot. Blank/absent → the crew runs on
 *                                           history alone (the provider layer already
 *                                           handles a missing current message).
 * @param {'viewing'|'active'|'published'} [args.version]
 * @param {object|null} [args.overrideAgentBody] working-copy bodies, so a Test fire
 * @param {object|null} [args.overrideCrewBody]  from the builder runs unsaved edits.
 * @param {string|null} [args.reason]        why the trigger fired, for the SSE header
 *                                           event (e.g. "quiet for 34 minutes").
 * @param {function} [args.emit]             (eventType, payload) → void. Optional:
 *                                           the clock has no client attached, so it
 *                                           passes nothing and events go nowhere.
 * @returns {Promise<{
 *   outcome: 'spoke'|'silent',
 *   assistantText: string,
 *   assistantMessageId: number|null,
 *   crewId: string,
 *   crewName: string,
 *   briefUsed: string|null,
 *   didTransition: boolean,
 *   totalMs: number,
 * }>}
 */
async function runProactive(args) {
  return thenSettle(hold => runProactiveTurn(args, hold));
}

async function runProactiveTurn({
  agentSlug,
  ownerUserId,
  userId,
  conversationId,
  crewId,
  brief = '',
  version = 'published',
  overrideAgentBody = null,
  overrideCrewBody  = null,
  reason = null,
  emit,
}, hold) {
  const totalStart = Date.now();
  const startedAt  = new Date();
  // No client attached (the clock) → events go nowhere. Callers that
  // have a stream (Test fire) pass a real emitter.
  const emitEvent = typeof emit === 'function' ? emit : () => {};

  if (!crewId) throw new Error('runProactive requires a crewId — proactive never guesses at a crew');

  const drizzle = db.getDrizzle();
  const [convRow] = await drizzle.select().from(conversations)
    .where(eq(conversations.id, Number(conversationId))).limit(1);
  if (!convRow) throw new Error(`Conversation ${conversationId} not found`);

  // ── Resolve the runnable, pinned to the trigger's chosen crew. ──
  // `overrideCrewId` here is NOT persisted to conversation metadata (as
  // it is on a user turn): a proactive turn is a visit, not a move.
  const runnable = await resolveRunnable({
    agentSlug,
    ownerUserId,
    mode: versionToMode(version),
    overrideCrewId: crewId,
    overrideAgentBody,
    overrideCrewBody,
  });

  const agentPersonas = Array.isArray(runnable.agent.body?.personas)
    ? runnable.agent.body.personas
    : (runnable.agent.body?.persona
        ? [{ id: 'persona_main', name: 'main', content: runnable.agent.body.persona, appliesTo: ['*'] }]
        : []);
  const agentParameters  = Array.isArray(runnable.agent.body?.parameters) ? runnable.agent.body.parameters : [];
  const agentEnums       = Array.isArray(runnable.agent.body?.enums)      ? runnable.agent.body.enums      : [];
  const agentNameForLogs = runnable.agent.body?.name || agentSlug;
  const crewName         = runnable.crew.body?.name || 'crew';

  // Crew main lane only — see the header note on why the agent cortex
  // sits this one out. First-addon normalisation mirrors `runOnce`: a
  // stale `joinsPreviousStep` on the head of the chain would otherwise
  // try to join a step that doesn't exist here.
  const blockingAddons = (Array.isArray(runnable.crew.body?.addons) ? runnable.crew.body.addons : [])
    .filter(a => a.lane === 'main' && a.enabled !== false)
    .map((a, i) => (i === 0 && a.joinsPreviousStep ? { ...a, joinsPreviousStep: false } : a));

  emitEvent('proactive.start', {
    conversationId: Number(conversationId),
    crewId,
    crewName,
    reason,
    brief: brief || null,
    addonCount: blockingAddons.length,
  });

  // ── Brain state + accessors, identical to a user turn. ──
  const memory = await builderMemory.loadMemory(userId, conversationId);
  try {
    const seeded = seedPinnedFields(memory, runnable);
    if (seeded > 0) await builderMemory.saveMemory(userId, conversationId, memory);
  } catch (err) {
    console.error('[runProactive] pinned-field seed failed:', err.message);
  }

  const fieldReaders = fieldHandling.promptReaders(memory, () => ctx.runnable, builderMemory.rawReaders(memory));

  const ctx = {
    runnable,
    agentSlug,
    ownerUserId,
    userId,
    conversationId,
    // Not stoppable: there is no user sitting in front of a Stop button.
    // A Test fire is short enough that the request finishing is the stop.
    isStopped: () => false,
    // No message reserved up front — see the header note.
    assistantMessageId: null,
    userMessage: brief || '',
    crewLabel: crewName,
    agentNameForLogs,
    agentPersonas,
    agentParameters,
    agentEnums,
    memory,
    memoryValuesByDomain:   fieldReaders.memoryValuesByDomain,
    memoryDomainList:       fieldReaders.memoryDomainList,
    fieldReaders,
    fieldChanges: [],
    userMessageId: null, // nobody wrote: there is no message of this turn
    thinkingValuesByDomain: (domain) => builderMemory.valuesForDomain(memory, domain, 'thinking'),
    thinkingDomainList:     ()       => builderMemory.listDomainsWithValues(memory, 'thinking'),
    retrievalValueOf:       (name)   => builderMemory.getRetrieval(memory, name),
    liveValueOf:            await loadLiveReader(runnable),
    fieldValueOf:           fieldReaders.fieldValueOf,
    drizzle,
    convRow,
    emit: emitEvent,
    llm: llmService,
    logUsage,
    resolveModelLabel,
    // No cutoff: there is no current-turn row to hide, and the chain
    // SHOULD see the whole conversation up to now — that history is the
    // entire basis on which it decides what (or whether) to say.
    historyExcludeFromMessageId: undefined,
  };

  hold.ctx = ctx;
  ctx.turnStartedAt = startedAt; // its runs have no message until it spoke

  const { chainText, chainTransition } = await runChainSteps(ctx, blockingAddons);
  const assistantText = chainText || '';

  // ── Silence is a first-class outcome. No text → no message row, and
  // the conversation looks untouched to the customer. The addon_runs
  // rows still exist (unattached), so the run inspector can show WHY it
  // stayed quiet — which is the whole point of logging a silent turn.
  if (!assistantText) {
    emitEvent('proactive.done', {
      conversationId: Number(conversationId),
      outcome: 'silent',
      totalMs: Date.now() - totalStart,
    });
    return {
      outcome: 'silent',
      assistantText: '',
      assistantMessageId: null,
      crewId,
      crewName,
      briefUsed: brief || null,
      didTransition: chainTransition,
      totalMs: Date.now() - totalStart,
    };
  }

  // ── It spoke. Create the message now, then claim this run's rows. ──
  // `metadata.proactive` is what lets the chat badge the bubble
  // ("⚡ Silence · quiet for 34 min") without joining anything.
  const [asstMsg] = await drizzle.insert(messages).values({
    conversationId: Number(conversationId),
    role: 'assistant',
    content: assistantText,
    metadata: {
      proactive: true,
      crewId,
      ...(reason ? { reason } : {}),
    },
  }).returning();
  ctx.assistantMessageId = asstMsg.id;

  try {
    await addonRunsStore.attachRunsToMessage({
      conversationId,
      messageId: asstMsg.id,
      since: startedAt,
    });
  } catch (err) {
    // The customer already has their message; an unattached run row
    // only costs us the historical timeline for this one turn.
    console.error('[runProactive] attaching addon runs failed:', err.message);
  }

  // Tell any open chat, wherever it is connected. Best-effort and
  // deliberately after the row exists: the message is already delivered
  // by being saved, so a failed push costs the customer a refresh and
  // nothing more. Payload stays tiny (ids only) — the client fetches the
  // message, so a long reply can never exceed Postgres' NOTIFY limit.
  try {
    await conversationPush.push(conversationId, {
      type: 'proactive.message',
      messageId: asstMsg.id,
      crewId,
      reason: reason || null,
    });
  } catch (err) {
    console.error('[runProactive] push failed (message is saved):', err.message);
  }

  emitEvent('assistant.message', { messageId: asstMsg.id, text: assistantText });
  emitEvent('proactive.done', {
    conversationId: Number(conversationId),
    outcome: 'spoke',
    messageId: asstMsg.id,
    totalMs: Date.now() - totalStart,
  });

  return {
    outcome: 'spoke',
    assistantText,
    assistantMessageId: asstMsg.id,
    crewId,
    crewName,
    briefUsed: brief || null,
    didTransition: chainTransition,
    totalMs: Date.now() - totalStart,
  };
}

module.exports = { runOnce, runProactive, deriveSteps, resolveTurnRunnable, runChainSteps };
