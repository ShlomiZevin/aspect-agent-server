/**
 * addonRunner — execute ONE addon instance end-to-end.
 *
 * Single source of truth for the per-addon execution path. Both the
 * blocking-lane loop (`BuilderRunner`) and the offline-lane dispatcher
 * (`offlineDispatcher`) call into this module, so:
 *
 *  - SSE event shapes are identical (clients can't tell the lane
 *    apart from event field names alone — only from `addon.start.lane`)
 *  - Memory persistence behaves the same
 *  - addon_runs rows are written with the same payload
 *  - Transition side-effects (currentCrewId, lastTransitionMessageId)
 *    are applied consistently
 *
 * The orchestration concern (which addons to run, in what order, with
 * what concurrency, and whether to short-circuit on `breakChain`) is
 * the caller's. This module only knows how to run a single addon.
 *
 * Inputs:
 *  - `ctx`       — the shared per-turn execution context (built once
 *                  by `BuilderRunner.runOnce` and passed to both the
 *                  blocking loop and the offline dispatcher)
 *  - `instance`  — the AddonInstance to execute
 *  - `addonStart`— wall clock at execution start (caller's choice so
 *                  parallel offline runs can timestamp independently)
 *
 * Returns:
 *  - `{ result, didTransition, broke }`
 *      - `result`        — the plugin's full run() return value, or
 *                          null when the addon was skipped due to a
 *                          known error code (already emitted on the
 *                          SSE stream)
 *      - `didTransition` — true when this addon's output produced a
 *                          crew transition that was successfully
 *                          persisted to conversation metadata
 *      - `broke`         — mirror of `result.breakChain` (only the
 *                          blocking-lane caller honours this — offline
 *                          addons always run to completion regardless)
 *
 * This file never reaches into the LLM directly, never decides which
 * addons exist in the runnable, and never touches the offline trigger
 * state. Those are all caller concerns.
 */

const { eq } = require('drizzle-orm');
const { conversations } = require('../../db/schema');
const { mergeMetadata } = require('./conversationMeta');
const { assemblePrompt } = require('./promptAssembler');
const { getPlugin } = require('./pluginRegistry');
const builderMemory = require('./builderMemory');
const fieldHandling = require('./fieldHandling');
const messageHandling = require('./messageHandling');
const errorCenter = require('../services/errorCenter');
const addonRunsStore = require('./addonRunsStore');
const historyService = require('./historyService');
const { evaluateConditions } = require('./conditionMatcher');
const { isMultiField, valuesOf, orderByEnum } = require('./multiValue');
const { chosenLimitOf, outputLimitOf, STREAM_ABOVE } = require('./outputLimit');
const { webSearchFor, withWebSearchRule, promptAsShown } = require('../../services/webSearch');
const modelRoute = require('../../services/modelRoute');
const refusalTurn = require('./refusalTurn');

/** `{}`, `[]`, or blank text — a value that says nothing. */
function isEmptyValue(v) {
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (v && typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

/**
 * Execute one addon. See module doc for ctx shape.
 *
 * @param {object} args
 * @param {object} args.ctx
 * @param {object} args.instance
 * @param {number} [args.addonStart] — wall-clock ms at start of execution.
 *                                     Defaults to `Date.now()` if omitted.
 */
/**
 * Error center (task #903): every add-on failure — all five `addon.error`
 * sites below, main and offline lanes alike — goes through this one
 * wrapper around `emit`. The run happens inside an error context (agent,
 * conversation, reply, which add-on), so a model error recorded deeper
 * down knows where it was; an error already recorded there (passed as the
 * third `emit` argument) is not counted twice. Recording never changes
 * what the add-on emits or returns.
 */
async function runAddon({ ctx, instance, addonStart = Date.now() }) {
  const addon = {
    instanceId: instance.instanceId,
    pluginId: instance.pluginId,
    label: instance.config?.name || instance.pluginId,
    lane: instance.lane,
  };
  const emit = (type, payload, cause) => {
    if (type === 'addon.error' && !errorCenter.wasRecorded(cause)) {
      const e = payload && payload.error ? payload.error : {};
      const lane = errorCenter.currentContext().lane;
      errorCenter.record(cause || new Error(e.message || 'add-on failed'), {
        area: lane || (instance.lane === 'offline' ? 'offline' : 'addon'),
        code: e.code || null,
        group: instance.instanceId,
      });
    }
    return ctx.emit(type, payload);
  };
  return errorCenter.withContext(
    {
      agentSlug: ctx.agentSlug,
      conversationId: ctx.conversationId,
      messageId: ctx.assistantMessageId || null,
      detail: { addon },
    },
    () => runAddonInner({ ctx: { ...ctx, emit }, instance, addonStart }),
  );
}

async function runAddonInner({ ctx, instance, addonStart = Date.now() }) {
  const {
    runnable,
    agentSlug,
    ownerUserId,
    userId,
    conversationId,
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
    emit,
    llm,
    logUsage,
    resolveModelLabel,
  } = ctx;

  const modelLabel = resolveModelLabel(instance.config?.model);
  const meta = {
    instanceId: instance.instanceId,
    pluginId:   instance.pluginId,
    lane:       instance.lane,
    label:      instance.config?.name || instance.pluginId,
    model:      instance.config?.model || null,
    modelLabel,
  };
  emit('addon.start', meta);

  // ── Per-addon filter gate. Runs BEFORE prompt assembly so we don't ──
  // waste an LLM call on an addon the author asked the engine to
  // skip. Reuses the same vocabulary / matcher the Transition Router
  // uses — one condition language across the system.
  //
  // Semantics:
  //   - No filter / empty conditions → always runs (legacy behaviour).
  //   - mode 'include' (default) → runs WHEN every condition matches.
  //   - mode 'exclude'           → runs WHEN at least one condition
  //                                fails (i.e., conditions do NOT all
  //                                hold).
  //
  // When skipped we emit an `addon.skipped` SSE event with the
  // evaluation trail so the run card shows the author exactly why,
  // and persist an addon_runs row with status 'skipped' so the
  // historical view stays consistent.
  // ── Crew scope (task #857) — checked before the filter. An agent- ──
  // cortex addon can be switched off for specific crews. Handled here,
  // not by dropping it from the chain in BuilderRunner, so both lanes
  // (blocking + offline) get it from one place and the run card can say
  // why the addon did not run — a silently missing card reads as broken.
  const excludedCrews = Array.isArray(instance.excludedCrewIds) ? instance.excludedCrewIds : [];
  const currentCrewId = runnable?.crew?.id;
  if (currentCrewId && excludedCrews.includes(currentCrewId)) {
    const skipPayload = {
      instanceId:  instance.instanceId,
      label:       meta.label,
      modelLabel,
      lane:        instance.lane,
      filter:      { kind: 'crew', crewId: currentCrewId, crewName: crewLabel },
      reason:      `Not in this crew — switched off for "${crewLabel}"`,
      durationMs:  Date.now() - addonStart,
    };
    emit('addon.skipped', skipPayload);
    try {
      await addonRunsStore.insertRun({
        conversationId,
        messageId: assistantMessageId,
        instance,
        status: 'skipped',
        startedAt: new Date(addonStart),
        endedAt:   new Date(),
        durationMs: skipPayload.durationMs,
        runData:   skipPayload,
      });
    } catch (err) {
      console.error('[addonRunner] skipped addon_run insert failed:', err.message);
    }
    return { result: null, didTransition: false, broke: false, skipped: true };
  }

  const filter = instance.context?.filter;
  if (filter) {
    // ── Cap check FIRST ──────────────────────────────────────────
    // The cap is independent of the condition list and its
    // include/exclude polarity. Once hit, skip regardless of
    // condition state.
    const cap = Number(filter.cap);
    const hasCap = Number.isFinite(cap) && cap > 0;
    if (hasCap) {
      const counts = (memory && memory.runCounts) || {};
      const seen = Number(counts[instance.instanceId]) || 0;
      if (seen >= cap) {
        // Cap skip — kept distinct from condition skips on the
        // wire so the client can render a cleaner card (no "by
        // filter (mode)" subtitle, no per-condition eval list). The
        // single reason line carries all the detail an author needs.
        const skipPayload = {
          instanceId:  instance.instanceId,
          label:       meta.label,
          modelLabel,
          lane:        instance.lane,
          filter: {
            kind: 'cap',
            cap,
            seen,
          },
          reason:      cap === 1
            ? 'Cap reached — already ran once this conversation'
            : `Cap reached — ran ${seen} of ${cap} allowed times`,
          durationMs:  Date.now() - addonStart,
        };
        emit('addon.skipped', skipPayload);
        try {
          await addonRunsStore.insertRun({
            conversationId,
            messageId: assistantMessageId,
            instance,
            status: 'skipped',
            startedAt: new Date(addonStart),
            endedAt:   new Date(),
            durationMs: skipPayload.durationMs,
            runData:   skipPayload,
          });
        } catch (err) {
          console.error('[addonRunner] skipped addon_run insert failed:', err.message);
        }
        return { result: null, didTransition: false, broke: false, skipped: true };
      }
    }

    // ── Conditions ───────────────────────────────────────────────
    if (Array.isArray(filter.conditions) && filter.conditions.length > 0) {
      // Pass `instanceId` via ctx so legacy `run-count` conditions
      // (transition router) keep working.
      const evalResult = evaluateConditions(memory, filter.conditions, {
        // `#parameter` operands resolve against the agent's parameters (#826)
        parameters: agentParameters,
        instanceId: instance.instanceId,
      });
      const mode = filter.mode === 'exclude' ? 'exclude' : 'include';
      const shouldRun = mode === 'include' ? evalResult.ok : !evalResult.ok;
      if (!shouldRun) {
        const skipPayload = {
          instanceId:  instance.instanceId,
          label:       meta.label,
          modelLabel,
          lane:        instance.lane,
          filter: {
            kind: 'conditions',
            mode,
            evaluations: evalResult.evaluations,
          },
          // Single-line summary the card can use as a tooltip / chip.
          reason: mode === 'include'
            ? `Conditions not met — ${(evalResult.evaluations.find(e => !e.ok) || {}).why || 'no condition matched'}`
            : `Conditions matched (exclude mode) — ${(evalResult.evaluations.find(e => e.ok) || {}).why || ''}`,
          durationMs:  Date.now() - addonStart,
        };
        emit('addon.skipped', skipPayload);
        try {
          await addonRunsStore.insertRun({
            conversationId,
            messageId: assistantMessageId,
            instance,
            status: 'skipped',
            startedAt: new Date(addonStart),
            endedAt:   new Date(),
            durationMs: skipPayload.durationMs,
            runData:   skipPayload,
          });
        } catch (err) {
          console.error('[addonRunner] skipped addon_run insert failed:', err.message);
        }
        return { result: null, didTransition: false, broke: false, skipped: true };
      }
    }
  }

  // ── Resolve the plugin descriptor. Surface unknown ids loudly. ──
  let plugin;
  try {
    plugin = getPlugin(instance.pluginId);
  } catch (err) {
    emit('addon.error', {
      instanceId: instance.instanceId,
      error: { code: 'unknown_plugin', message: err.message },
    }, err);
    return { result: null, didTransition: false, broke: false };
  }

  // ── Resolve this addon's extracted fields, if any. Field defs ──
  // live on `agent.fields` (agent-scoped) and on each crew's
  // `crew.fields` (crew-scoped). The Field Extractor / Reasoner /
  // Interviewer store `extractsFields: ID[]` referencing them.
  const cfg = instance.config || {};
  const extractsIds = Array.isArray(cfg.extractsFields) ? cfg.extractsFields : [];
  const agentFields = Array.isArray(runnable.agent.body?.fields) ? runnable.agent.body.fields : [];
  const crewFields  = Array.isArray(runnable.crew.body?.fields)  ? runnable.crew.body.fields  : [];
  const fieldPool   = [...agentFields, ...crewFields];
  const extractorFields = extractsIds
    .map(id => fieldPool.find(f => f.id === id))
    .filter(Boolean);

  // ── Assemble the prompt. Readers close over the live brain blob ──
  // so writes from upstream addons in the same turn are visible.
  let prompt = '';
  // Every {{dc:…}} lookup this run resolved (#947) — kept on the run so
  // the run card / export show which values were selected and what was
  // actually injected, after a reload too. One entry per distinct token.
  const targetedKb = [];
  try {
    prompt = assemblePrompt({
      instance,
      personas: agentPersonas,
      memoryValuesByDomain,
      memoryDomainList,
      thinkingValuesByDomain,
      thinkingDomainList,
      retrievalValueOf,
      fieldValueOf,
      fieldReaders:     ctx.fieldReaders,
      // {{live:KEY}} (#1058) — the agent's live texts, read once per turn.
      liveValueOf:      ctx.liveValueOf,
      extractorFields,
      parameters:       agentParameters,
      enums:            agentEnums,
      fieldsForDc:      fieldPool,
      summaries:        memory?.summary || {},
      // {{reply}} (#963): this turn's reply so far — empty before a Talker.
      reply:            typeof ctx.replySoFar === 'string' ? ctx.replySoFar : '',
      // Snippet pass: agent-level reusable prompt content + the live
      // brain blob so a snippet's optional filter can be evaluated
      // against current memory. See `promptAssembler.resolveSnippetInline`.
      snippets:         Array.isArray(runnable.agent.body?.snippets)
        ? runnable.agent.body.snippets
        : [],
      brain:            memory,
      onEnumResolved: ({ enumName, section, count, text }) => {
        emit('enum.resolved', {
          instanceId: instance.instanceId,
          enumName,
          section,
          count,
          text,
        });
      },
      onDcResolved: ({ fieldName, section, matched, text, values, multiple, withheld }) => {
        emit('dc.resolved', {
          instanceId: instance.instanceId,
          fieldName,
          section,
          matched,
          text,
          ...(multiple ? { values, multiple: true } : {}),
          ...(withheld ? { withheld: true } : {}),
        });
        if (!targetedKb.some(r => r.fieldName === fieldName && r.section === section)) {
          targetedKb.push({
            fieldName,
            section: section ?? null,
            values: multiple ? (values || []) : (matched === null || matched === undefined ? [] : [String(matched)]),
            injected: matched === null || matched === undefined ? [] : (Array.isArray(matched) ? matched : [String(matched)]),
            text: text || '',
            ...(multiple ? { multiple: true } : {}),
            ...(withheld ? { withheld: true } : {}),
          });
        }
      },
    });
  } catch (err) {
    emit('addon.error', {
      instanceId: instance.instanceId,
      error: { code: 'assemble_failed', message: err.message },
    }, err);
    return { result: null, didTransition: false, broke: false };
  }

  // ── Web search permission rule (#967). With the switch on, the model ──
  // may search only where this prompt allows it — the rule is appended
  // HERE (not in the plugin) so the prompt the run card shows is the one
  // the model got. Same decision as the plugin's tool: webSearchFor().
  // `shownPrompt` = what the run card / export show: on OpenAI it also
  // carries a marked copy of the rule for the extra input item that
  // llm.openai.js sends right before the user's message.
  // ── A plugin's own closing section (#963 — the Guardrail's "Your ──
  // verdict"), appended HERE so the run card shows what the model got.
  if (typeof plugin.promptSuffix === 'function') {
    const suffix = plugin.promptSuffix({ instance, reply: typeof ctx.replySoFar === 'string' ? ctx.replySoFar : '' });
    if (suffix) prompt = `${prompt}\n\n${suffix}`;
  }
  let shownPrompt = prompt;
  if (plugin.webSearch) {
    const m = instance.config?.model;
    const wsModel = typeof m === 'string' ? m : (m?.modelId || null);
    const ws = webSearchFor(instance, wsModel);
    prompt = withWebSearchRule(prompt, ws);
    shownPrompt = promptAsShown(prompt, wsModel, ws);
  }

  // ── Fetch history per the instance's history config. Empty when ──
  // `mode === 'none'`. Passed as a separate LLM parameter — NOT
  // interpolated into the prompt string. The brain blob is passed so
  // the `since_summarizer` resolver can read watermarks. The
  // resolution record carries the requested + effective mode and any
  // fallback reason so the client can surface "why is this prompt so
  // big?" without re-deriving runtime state.
  //
  // `ctx.historyExcludeFromMessageId` is the cutoff that scopes
  // history to messages BEFORE the current turn started. Blocking-
  // chain addons get the cutoff (so they don't see their own turn's
  // user message + assistant placeholder). Offline-lane addons get
  // no cutoff — they fire after the assistant text is persisted, so
  // including the current turn is both correct and what we want.
  const { messages: historyMessages, resolution: historyResolution } =
    await historyService.loadHistory({
      conversationId,
      historyMode:           instance.context?.history,
      brain:                 memory,
      excludeFromMessageId:  ctx.historyExcludeFromMessageId,
      cache:                 ctx.historyCache,
    });

  // Blocking-phase addons receive the current user message OUTSIDE
  // historyMessages (trailing user turn for the Talker; appended as
  // `## Context` for sendOneShot plugins) — so bump the count by 1.
  // Offline addons already have the current turn inside
  // historyMessages (no cutoff), so we don't.
  const visibleCount = historyMessages.length
    + (ctx.historyExcludeFromMessageId !== undefined ? 1 : 0);

  emit('addon.prompt', {
    instanceId:    instance.instanceId,
    prompt: shownPrompt,
    historyCount:  visibleCount,
    historyMode:   historyResolution,
  });

  // ── Resolve the model string. Configs carry { providerId, modelId }; ──
  // llm.js routes by modelId via the central models registry. Some
  // plugins (Transition Router) don't call an LLM and declare
  // `requiresModel: false` — skip the check for those.
  const model = instance.config?.model || {};
  const modelString = typeof model === 'string' ? model : (model.modelId || null);
  const needsModel = plugin.requiresModel !== false;
  if (needsModel && !modelString) {
    emit('addon.error', {
      instanceId: instance.instanceId,
      error: { code: 'no_model', message: 'Addon has no model configured' },
    });
    return { result: null, didTransition: false, broke: false };
  }

  // ── Validate the chosen outputType is allowed for this plugin. ──
  if (
    Array.isArray(plugin.allowedOutputTypes) &&
    plugin.allowedOutputTypes.length > 0 &&
    instance.outputType &&
    !plugin.allowedOutputTypes.includes(instance.outputType)
  ) {
    emit('addon.error', {
      instanceId: instance.instanceId,
      error: {
        code: 'bad_output_type',
        message: `Plugin "${plugin.id}" does not support outputType="${instance.outputType}". Allowed: ${plugin.allowedOutputTypes.join(', ')}`,
      },
    });
    return { result: null, didTransition: false, broke: false };
  }

  // ── The addon's model calls run with its output limit (#889, #920). ──
  // Plugins call `llm` as before; this wrapper adds the limit and notes
  // every call that stopped at it. A plugin that set its own maxTokens
  // keeps it unless the author chose a limit on the addon.
  //
  // ── Model route (#984): the AGENT's setting (`agent.body.modelRoute`) ──
  // rides on EVERY model call this add-on makes — the one place all add-on
  // calls pass through (blocking + offline lanes, cascades, Live Brain /
  // Profiler panels, proactive turns). Direct (the default) adds nothing,
  // so those calls are exactly as before. The add-on's own usage rows
  // (the streaming Talker logs itself) carry the route too.
  const route = modelRoute.routeOfAgentBody(runnable?.agent?.body);
  const routeOpt = route === 'vertex' ? { modelRoute: route } : {};
  // Usage rows name the person by their internal number (#1029): an external
  // id may hold a phone, and a row logged after they were deleted would keep it.
  const usageUser = userId ?? null;
  const outputLimit = outputLimitOf(instance);
  const chosenLimit = chosenLimitOf(instance);
  const modelCalls = { count: 0, cutOff: 0 };
  const addonLlm = Object.create(llm);
  addonLlm.sendOneShot = async (system, message, opts = {}) => {
    const maxTokens = chosenLimit ?? opts.maxTokens ?? outputLimit;
    modelCalls.count++;
    const r = await llm.sendOneShot(system, message, {
      ...opts,
      maxTokens,
      ...(maxTokens > STREAM_ABOVE ? { stream: true } : {}),
      withMeta: true,
      userId: usageUser,
      // The error center: a provider refusal here is `model_refusal` (llm.js).
      builderRuntime: true,
      ...routeOpt,
    });
    if (!r || typeof r !== 'object' || !('stopReason' in r)) return r; // tool-use shape
    if (r.stopReason === 'max_tokens') modelCalls.cutOff++;
    // A plugin that asked for the meta (the Thinker with web search, #967)
    // gets { text, stopReason, usage } — the usage carries the searches.
    return opts.withMeta ? r : r.text;
  };
  addonLlm.sendMessageStreamWithPrompt = (message, convId, config = {}) =>
    llm.sendMessageStreamWithPrompt(message, convId, { ...config, maxTokens: chosenLimit ?? config.maxTokens ?? outputLimit, userId: usageUser, builderRuntime: true, ...routeOpt });
  const addonLogUsage = typeof logUsage === 'function'
    ? row => logUsage({ ...row, userId: usageUser, ...(route === 'vertex' ? { route } : {}) })
    : logUsage;

  // ── Call the plugin. The plugin owns LLM-call shape + parsing. ──
  const usageProcess = instance.pluginId;
  const usageCrew    = crewLabel;
  let result;
  try {
    result = await plugin.run({
      instance,
      prompt,
      modelString,
      userMessage,
      conversationId,
      agentSlug,
      agentNameForLogs,
      ownerUserId,
      userId,
      memory,
      historyMessages,
      emit,
      llm: addonLlm,
      logUsage: addonLogUsage,
      usageProcess,
      usageCrew,
      extractorFields,
      // Mirror the cutoff into the plugin ctx so plugins that derive
      // their own message-id watermark (Summarizer) compute it
      // against the SAME slice the engine just handed them.
      historyExcludeFromMessageId: ctx.historyExcludeFromMessageId,
      // Task #816: lets a streaming plugin (Talker) stop consuming
      // chunks once the builder pressed Stop. Optional — most ignore it.
      isStopped: ctx.isStopped,
      // #963: the reply so far (a Guardrail checks it), and whether a
      // Talker must run HELD — a Guardrail with "hold the answer" comes
      // after it, so nothing streams to the customer until it decided.
      reply: typeof ctx.replySoFar === 'string' ? ctx.replySoFar : '',
      holdTokens: ctx.holdReply === true,
      // A provider refusal on a Builder user turn → the Talker sends the fixed
      // reply (builder/runtime/refusalTurn.js). Unset = fail as before.
      refusalFallback: ctx.refusalFallback === true,
      uiLang: ctx.lang || null,
      // Agent-wide static parameters. Plugins that evaluate conditions
      // (Rules, Transition Router) pass these through so `#name`
      // operands resolve (task #826).
      parameters: agentParameters,
    });
  } catch (err) {
    emit('addon.error', {
      instanceId: instance.instanceId,
      error: { code: 'plugin_run_failed', message: err.message },
    }, err);
    return { result: null, didTransition: false, broke: false };
  }

  // ── A cut-off or empty answer is a failure, never a success (#920). ──
  // Nothing is written: the addon's previous memory stays as it was, so
  // downstream addons never read half an answer. The run is kept, with
  // what the model did return, so the run card shows why.
  const failure = outputFailureOf({ instance, result, modelCalls, outputLimit });
  if (failure) {
    const err = new Error(failure.message);
    err.code = failure.code;
    emit('addon.error', {
      instanceId: instance.instanceId,
      error: failure,
      label: meta.label,
      modelLabel,
      rawOutput: result?.rawOutput ?? '',
      durationMs: result?.durationMs ?? (Date.now() - addonStart),
      ...(result?.webSearch ? { webSearch: result.webSearch } : {}),
    }, err);
    try {
      await addonRunsStore.insertRun({
        conversationId,
        messageId: assistantMessageId,
        instance,
        status: 'error',
        startedAt: new Date(addonStart),
        endedAt: new Date(),
        durationMs: result?.durationMs ?? (Date.now() - addonStart),
        runData: {
          instanceId: instance.instanceId,
          label: meta.label,
          modelLabel,
          prompt: shownPrompt,
          rawOutput: result?.rawOutput ?? '',
          parsedOutput: null,
          memoryWrites: [],
          error: failure,
          ...(result?.parseError ? { parseError: result.parseError } : {}),
          ...(result?.webSearch ? { webSearch: result.webSearch } : {}),
          historyMode: historyResolution,
          historyCount: visibleCount,
          lane: instance.lane,
        },
      });
    } catch (e) {
      console.error('[addonRunner] failed addon_run insert failed:', e.message);
    }
    return { result: null, didTransition: false, broke: false };
  }

  // ── The provider refused and the Talker sent the fixed reply ──
  // (refusalTurn.js): recorded once in the error center as a handled refusal.
  // The runner marks the turn so later turns leave it out of the history.
  if (result.refusal) refusalTurn.recordHandled(result.refusal, { instanceId: instance.instanceId, model: modelString });

  // ── Merge memory writes + persist. Writes are visible to ──
  // downstream addons this same turn (readers close over `memory`).
  //
  // The plugin's own writes go first; then we harvest any SYSTEM
  // field keys (e.g. `moveOn`) from the parsed output. The plugin
  // wasn't required to know about system fields — the engine scans
  // for them universally and writes them to the `_system` domain.
  // Order: plugin writes first → system writes second. If a plugin
  // happens to also write a system-named field (legacy or hand-rolled
  // shape), the harvest pass overrides with the canonical type-coerced
  // value.
  const { harvestSystemFieldWrites, harvestDeclaredFieldWrites } = require('./systemFields');
  const pluginWrites = Array.isArray(result.memoryWrites) ? result.memoryWrites : [];
  // Names the plugin already wrote to the regular memory section.
  // The declared-field harvest skips them so a Field Extractor's
  // targeted writes aren't shadowed by an opportunistic harvest of
  // the same key. Thinking/summary writes don't compete with memory.
  const explicitMemoryNames = new Set();
  for (const w of pluginWrites) {
    if (!w || typeof w !== 'object') continue;
    if (w.kind && w.kind !== 'memory') continue;
    if (typeof w.field === 'string' && w.field) explicitMemoryNames.add(w.field);
  }
  const systemWrites = harvestSystemFieldWrites(result.parsedOutput);
  // Auto-fill any declared field whose name appears as a key in the
  // parsed output. Lets a Thinker (or any json-emitting addon) double
  // as a quiet extractor: the LLM emits `{ moveOn: true, mood: 'sad' }`
  // and `mood` lands in memory automatically if it's a declared field.
  const declaredWrites = harvestDeclaredFieldWrites(
    result.parsedOutput,
    fieldPool,
    explicitMemoryNames,
  );
  const allWrites = [...pluginWrites, ...systemWrites, ...declaredWrites];

  // ── Enum guard (task #805): a write to an enum-bound field must be ──
  // one of the enum's declared values. Any addon can fill fields via
  // the JSON harvest, and an LLM that ignored — or never saw — the
  // value list must not corrupt downstream routing that expects only
  // declared values. A case-insensitive match is coerced to the
  // canonical value; anything else is DROPPED from the writes, kept in
  // `rejectedWrites` for the run card, and logged. rawOutput stays
  // untouched — the card still shows exactly what the model returned.
  const enumById = new Map(
    (Array.isArray(agentEnums) ? agentEnums : []).map(e => [e.id, e]));
  const fieldDefByName = new Map(fieldPool.filter(f => f && f.name).map(f => [f.name, f]));
  const rejectedWrites = [];
  const memoryWrites = [];
  for (const w of allWrites) {
    const isPlainFieldWrite = w && typeof w === 'object'
      && (!w.kind || w.kind === 'memory') && w.clear !== true
      && typeof w.field === 'string' && w.value !== undefined && w.value !== null;
    if (!isPlainFieldWrite) { memoryWrites.push(w); continue; }
    const def = fieldDefByName.get(w.field);
    // ── Empty-int noise (task #856): a model with nothing to extract ──
    // sometimes writes `{}` (or [] / "") instead of leaving the key out,
    // and it landed as the field's "value". For an int that can never be
    // a real answer — not a number, and not a deliberate "decided empty"
    // either — so it is dropped and the field stays unset. Int ONLY on
    // purpose: in other types an empty value can be a meaningful answer.
    // Silent (no rejectedWrites entry): it is noise, not a wrong answer;
    // rawOutput on the run card still shows what the model returned.
    if (def && def.type === 'int' && isEmptyValue(w.value)) continue;
    const en = def && def.type === 'enum' && def.enumType ? enumById.get(def.enumType) : null;
    const allowed = en && Array.isArray(en.values)
      ? en.values.map(v => v && v.value).filter(v => typeof v === 'string' && v)
      : [];
    // ── Multi-value field (#947): the write is the WHOLE new selection. ──
    // Each member is checked like a single value: coerced to the canonical
    // spelling, a wrong member dropped (and shown) while the right ones
    // stay. The kept list is de-duplicated into the enum's order. Nothing
    // left (`[]` written, or every member wrong) clears the field, so an
    // old selection — and its injected context — never stays behind.
    if (isMultiField(def)) {
      const kept = [];
      const wrong = [];
      for (const member of valuesOf(w.value)) {
        const canon = allowed.length === 0
          ? member
          : (allowed.includes(member) ? member : allowed.find(v => v.toLowerCase() === member.toLowerCase()));
        if (canon === undefined) wrong.push(member); else kept.push(canon);
      }
      if (wrong.length > 0) {
        rejectedWrites.push({ field: w.field, value: wrong, allowed });
        console.warn(`⚠️ [addonRunner] rejected ${wrong.length} value(s) for "${w.field}" — not in [${allowed.join(', ')}] (addon: ${meta.label})`);
      }
      const list = orderByEnum(kept, en);
      if (list.length > 0) {
        memoryWrites.push({ ...w, value: list });
      } else if (wrong.length === 0) {
        // A deliberate empty selection — clear the field everywhere.
        memoryWrites.push({ kind: w.kind, field: w.field, clear: true, domain: '*' });
      }
      continue;
    }
    if (allowed.length === 0) { memoryWrites.push(w); continue; }
    const raw = String(w.value).trim();
    const canonical = allowed.includes(raw)
      ? raw
      : allowed.find(v => v.toLowerCase() === raw.toLowerCase());
    if (canonical !== undefined) {
      memoryWrites.push(canonical === w.value ? w : { ...w, value: canonical });
    } else {
      rejectedWrites.push({ field: w.field, value: w.value, allowed });
      console.warn(`⚠️ [addonRunner] rejected field write: "${w.field}" (${typeof w.value}, ${raw.length} chars) — not one of [${allowed.join(', ')}] (addon: ${meta.label})`);
    }
  }

  // ── Field setup (#1022): the one door of a handled field into the ──
  // memory. What we showed a model in place of a value never comes back as
  // the value; a refusal is on the run card. No handled field = the same list.
  const accepted = fieldHandling.accept(memory, memoryWrites, {
    defs: fieldPool,
    source: instance.pluginId === 'rules' ? 'rule' : 'model',
  });
  if (accepted.rejected.length > 0) rejectedWrites.push(...accepted.rejected);
  const appliedWrites = accepted.writes;
  if (accepted.changes.length > 0) {
    await messageHandling.note(ctx, accepted.changes, { instanceId: instance.instanceId });
  }

  if (appliedWrites.length > 0) {
    builderMemory.applyWrites(memory, appliedWrites);
  }

  // ── Bump the per-instance run counter on the brain blob. Drives ──
  // the `run-count` filter condition. Mutates `memory` in place so
  // any downstream addon in this same turn that uses a run-count
  // filter sees this run reflected. Persisted in the same memory
  // save call below.
  if (!memory.runCounts || typeof memory.runCounts !== 'object') {
    memory.runCounts = {};
  }
  memory.runCounts[instance.instanceId] = (Number(memory.runCounts[instance.instanceId]) || 0) + 1;

  // Persist whenever memory was touched — by a write OR by the
  // run-count bump above. Single save covers both.
  try {
    await builderMemory.saveMemory(userId, conversationId, memory);
  } catch (err) {
    console.error('[addonRunner] memory save failed:', err.message);
  }

  // ── Handle transition output (Transition Router). Stamps both ──
  // `currentCrewId` and `lastTransitionMessageId` so the
  // `since_transition` history mode has a cutoff to filter on.
  let didTransition = false;
  if (result.transition && result.transition.to) {
    didTransition = await saveTransition(ctx, result.transition.to);
  }

  // ── Emit addon.output. Same shape live and historical — P3 ──
  // uses the persisted `addon_runs.run_data` verbatim for replay.
  const outputPayload = {
    instanceId:   instance.instanceId,
    label:        meta.label,
    modelLabel,
    prompt:        shownPrompt,
    rawOutput:    result.rawOutput ?? '',
    parsedOutput: result.parsedOutput ?? null,
    memoryWrites: appliedWrites,
    tokens:       result.tokens || { input: 0, output: 0, total: 0 },
    durationMs:   result.durationMs ?? (Date.now() - addonStart),
    // History resolution mirrors what we emitted on addon.prompt so a
    // reloaded conversation can still show "history: last_n=5 → 5
    // msgs" without replaying the per-event stream. `visibleCount`
    // (computed above) bumps by 1 for blocking-phase addons since
    // they see the current user message outside historyMessages.
    historyMode:  historyResolution,
    historyCount: visibleCount,
    ...(typeof result.firstTokenMs === 'number' ? { firstTokenMs: result.firstTokenMs } : {}),
    ...(rejectedWrites.length > 0 ? { rejectedWrites } : {}),
    ...(targetedKb.length > 0 ? { targetedKb } : {}),
    ...(result.parseError ? { parseError: result.parseError } : {}),
    // Web search switch (#967): queries, sources, count — for the run card.
    ...(result.webSearch ? { webSearch: result.webSearch } : {}),
    ...(didTransition ? { transition: { to: result.transition.to, reason: result.transition.reason } } : {}),
    ...(result.breakChain ? { broke: true } : {}),
    // Guardrail (#963): its verdict, what was applied, why — run card,
    // export, conversation state, simulated-turn digest.
    ...(result.guardrail ? { guardrail: result.guardrail } : {}),
    // A provider refusal (refusalTurn.js): who refused, why, the fixed reply
    // that was sent instead — run card, export, MCP.
    ...(result.refusal ? { refusal: result.refusal } : {}),
    // The lane is in addon.start.meta — surfacing it on addon.output
    // too means the UserChat history view can colour offline runs
    // even when rehydrating from `addon_runs.run_data` without the
    // earlier event.
    lane: instance.lane,
  };
  emit('addon.output', outputPayload);

  // ── Persist the addon_run row. Best-effort. ──
  try {
    await addonRunsStore.insertRun({
      conversationId,
      messageId: assistantMessageId,
      instance,
      status: 'success',
      startedAt: new Date(addonStart),
      endedAt: new Date(),
      durationMs: outputPayload.durationMs,
      runData: outputPayload,
    });
  } catch (err) {
    console.error('[addonRunner] addon_run insert failed:', err.message);
  }

  return {
    result,
    didTransition,
    broke: !!result.breakChain,
  };
}

/**
 * Move the conversation to crew `to` from the next turn — stamps both
 * `currentCrewId` and `lastTransitionMessageId` (the `since_transition`
 * history cutoff). THE one transition write: an add-on's transition, and a
 * Guardrail that failed closed and escalates (#963, BuilderRunner).
 * @returns {Promise<boolean>} whether it was saved
 */
async function saveTransition(ctx, to) {
  const { drizzle, conversationId, assistantMessageId, convRow } = ctx;
  try {
    // Only the keys that change, merged in the database (#968) — the
    // turn's copy of metadata is from its start, and spreading it back
    // would undo anything written since (a Real/Test flip included).
    const patch = {
      currentCrewId: to,
      ...(Number.isFinite(assistantMessageId) && assistantMessageId > 0
        ? { lastTransitionMessageId: Number(assistantMessageId) }
        : {}),
    };
    await drizzle.update(conversations)
      .set({ metadata: mergeMetadata(patch), updatedAt: new Date() })
      .where(eq(conversations.id, Number(conversationId)));
    if (convRow) convRow.metadata = { ...(convRow.metadata || {}), ...patch };
    return true;
  } catch (err) {
    console.error('[addonRunner] transition save failed:', err.message);
    return false;
  }
}

/**
 * Why a run that returned must still count as failed, or null (#920).
 * Only judged when the plugin actually called a model — a plugin that
 * skipped its call (nothing to do) returns empty output legitimately.
 */
function outputFailureOf({ instance, result, modelCalls, outputLimit }) {
  if (!modelCalls.count) return null;
  const limit = outputLimit.toLocaleString('en-US');
  if (modelCalls.cutOff > 0) {
    return {
      code: 'output_cut_off',
      message: `Stopped at the output limit (${limit} tokens, thinking included) before finishing. Nothing was saved — raise "Max output" on this addon.`,
    };
  }
  const raw = String(result?.rawOutput ?? '');
  const type = instance.outputType || 'json-to-memory';
  if (type !== 'json-to-memory' && type !== 'guardrail-verdict') return null;
  if (!raw.trim()) {
    return { code: 'empty_output', message: 'The model returned nothing. Nothing was saved.' };
  }
  if (result?.parseError && (result.parsedOutput === null || result.parsedOutput === undefined)) {
    // A Guardrail without a valid verdict (#963) — what happens next is
    // its "If it fails" setting (BuilderRunner; fail closed by default).
    if (type === 'guardrail-verdict') {
      return { code: 'no_verdict', message: `No valid verdict (${result.parseError}).` };
    }
    return { code: 'bad_json', message: `The answer is not valid JSON (${result.parseError}). Nothing was saved.` };
  }
  return null;
}

module.exports = { runAddon, outputFailureOf, saveTransition };
