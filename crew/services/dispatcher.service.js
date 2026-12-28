/**
 * Dispatcher Service
 *
 * Routes messages to the appropriate crew member and handles transitions.
 * Supports parallel field extraction via micro-agents with buffered streaming.
 *
 * The dispatcher determines which crew member should handle a message based on:
 * 1. Override provided in the request (for testing)
 * 2. Current crew member stored in conversation metadata
 * 3. Default crew member for the agent
 *
 * When a crew member has fieldsToCollect, the dispatcher runs a FieldsExtractorAgent
 * in parallel with the main crew response. Crew chunks are buffered until the extractor
 * completes, then either flushed (no transfer) or discarded (pre-transfer triggered).
 */
const crewService = require('./crew.service');
const conversationService = require('../../services/conversation.service');
const agentContextService = require('../../services/agentContext.service');
const llmService = require('../../services/llm');
const fieldsExtractor = require('../micro-agents/FieldsExtractorAgent');
const promptService = require('../../services/prompt.service');
const CrewMember = require('../base/CrewMember');
const requestContext = require('../base/request-context');
const kbResolver = require('../../services/kb.resolver');

class DispatcherService {
  constructor() {
    // No state management needed - override comes with each request
  }

  /**
   * Get the current crew member for a conversation
   *
   * Priority:
   * 1. Override provided in request
   * 2. currentCrewMember from conversation metadata
   * 3. Default crew for the agent
   *
   * @param {string} agentName - Name of the agent
   * @param {string} conversationId - External conversation ID
   * @param {string} overrideCrewName - Optional override crew name
   * @returns {Promise<CrewMember>} - The crew member to use
   */
  async getCurrentCrew(agentName, conversationId, overrideCrewName = null) {
    // 1. Check for override
    if (overrideCrewName) {
      const overrideCrew = await crewService.getCrewMember(agentName, overrideCrewName);
      if (overrideCrew) {
        console.log(`🔄 Using override crew: ${overrideCrewName}`);
        return overrideCrew;
      }
      console.warn(`⚠️ Override crew not found: ${overrideCrewName}, falling back`);
    }

    // 2. Check conversation metadata for current crew
    if (conversationId) {
      const conversation = await conversationService.getConversationByExternalId(conversationId);
      if (conversation?.currentCrewMember) {
        const crew = await crewService.getCrewMember(agentName, conversation.currentCrewMember);
        if (crew) {
          console.log(`📍 Using conversation's current crew: ${conversation.currentCrewMember}`);
          return crew;
        }
      }
      // Also check metadata (backward compatibility)
      if (conversation?.metadata?.currentCrewMember) {
        const crew = await crewService.getCrewMember(agentName, conversation.metadata.currentCrewMember);
        if (crew) {
          console.log(`📍 Using crew from metadata: ${conversation.metadata.currentCrewMember}`);
          return crew;
        }
      }
    }

    // 3. Fall back to default crew
    const defaultCrew = await crewService.getDefaultCrew(agentName);
    if (defaultCrew) {
      console.log(`🏠 Using default crew: ${defaultCrew.name}`);
      return defaultCrew;
    }

    throw new Error(`No crew member found for agent: ${agentName}`);
  }

  /**
   * Dispatch a message to the appropriate crew member (streaming)
   *
   * If the crew member has fieldsToCollect, runs the fields extractor in parallel
   * with the main crew response using a buffered streaming strategy.
   *
   * @param {Object} params - Dispatch parameters
   * @param {string} params.message - User's message
   * @param {string} params.conversationId - External conversation ID
   * @param {string} params.agentName - Name of the agent
   * @param {string} params.overrideCrewMember - Optional crew override
   * @param {Object} params.kbOverrides - Debug panel KB overrides: { crewName: string[] }
   * @param {Object} params.agentConfig - Agent config from database (provider-specific details)
   * @returns {AsyncGenerator} - Stream of response chunks
   */
  async *dispatch(params) {
    const {
      conversationId,
      agentName,
      overrideCrewMember = null
    } = params;

    // Get current crew member
    const crew = await this.getCurrentCrew(agentName, conversationId, overrideCrewMember);

    console.log(`🚀 Dispatching to crew: ${crew.name} (${crew.displayName})`);

    // Ensure currentCrewMember is set in DB (important for fields endpoint)
    // This handles the case where default crew is used but never explicitly set
    if (conversationId) {
      const conversation = await conversationService.getConversationByExternalId(conversationId);
      if (conversation && !conversation.currentCrewMember) {
        await conversationService.updateCurrentCrewMember(conversationId, crew.name);
        console.log(`📝 Set initial currentCrewMember to: ${crew.name}`);
      }
    }

    // Always yield crew_info at the start so client knows current crew
    // This is essential for the fields panel to load the correct field definitions
    yield { type: 'crew_info', crew: crew.toJSON() };

    // ========== ONE-SHOT CREW CHECK ==========
    // If crew is oneShot and has already delivered, skip to transitionTo
    if (crew.oneShot && crew.transitionTo) {
      const conversation = await conversationService.getConversationByExternalId(conversationId);
      const oneShotDelivered = conversation?.metadata?.oneShotDelivered || {};

      if (oneShotDelivered[crew.name]) {
        console.log(`⚡ OneShot crew ${crew.name} already delivered, transitioning to ${crew.transitionTo}`);

        // Update conversation's current crew member BEFORE yielding (prevents race condition)
        await conversationService.updateCurrentCrewMember(conversationId, crew.transitionTo);

        // Yield transition event
        yield {
          type: 'crew_transition',
          transition: {
            from: crew.name,
            to: crew.transitionTo,
            reason: 'OneShot crew already delivered',
            timestamp: new Date().toISOString()
          }
        };

        // Get target crew and stream its response
        const targetCrew = await crewService.getCrewMember(agentName, crew.transitionTo);
        if (targetCrew) {
          yield { type: 'crew_info', crew: targetCrew.toJSON() };
          yield* this._streamCrew(targetCrew, params);
        }
        return;
      }
    }

    // Check if crew has fields to collect (triggers parallel extraction)
    const hasFieldsToCollect = crew.fieldsToCollect && crew.fieldsToCollect.length > 0;

    if (!hasFieldsToCollect) {
      // No fields to collect → original streaming path (zero overhead)
      yield* this._streamCrew(crew, params);
      return;
    }

    // Thinker crews with fields: skip extractor, extract fields from thinker output instead
    if (crew.usesThinker && hasFieldsToCollect) {
      yield* this._streamCrewWithThinkerFields(crew, params);
      return;
    }

    // ========== EARLY PRE-TRANSFER CHECK ==========
    // If all fields were already collected (from previous messages),
    // transition immediately without starting the crew stream or extractor.
    if (crew.transitionTo) {
      // Set context user early for crews that may use getContext in preMessageTransfer
      const conversation = await conversationService.getConversationByExternalId(conversationId);
      if (conversation?.userId) {
        crew.setContextUser(conversation.userId, conversation.id, conversationId);
        crew._agentName = agentName;
      }

      const existingFields = await agentContextService.getCollectedFields(conversationId);
      const missingFields = await agentContextService.getMissingFields(conversationId, crew.fieldsToCollect);

      if (missingFields.length === 0) {
        const shouldTransferEarly = await crew.preMessageTransfer(existingFields);
        if (shouldTransferEarly) {
          console.log(`⚡ Early pre-transfer: all fields already collected, transitioning ${crew.name} → ${crew.transitionTo}`);

          // Update conversation's current crew member BEFORE yielding (prevents race condition)
          await conversationService.updateCurrentCrewMember(conversationId, crew.transitionTo);

          yield { type: 'crew_transition', transition: {
            from: crew.name,
            to: crew.transitionTo,
            reason: 'All required fields already collected',
            timestamp: new Date().toISOString()
          }};

          const targetCrew = await crewService.getCrewMember(agentName, crew.transitionTo);
          if (targetCrew) {
            yield { type: 'crew_info', crew: targetCrew.toJSON() };
            yield* this._streamCrew(targetCrew, params);
          }
          return;
        }
      }
    }

    // ========== BUFFERED PARALLEL EXECUTION ==========
    // Run extractor and crew stream in parallel, buffer crew chunks
    // until extractor completes, then decide to flush or discard.

    console.log(`🔍 Crew ${crew.name} has ${crew.fieldsToCollect.length} fields to collect, running extractor in parallel`);

    // Start extractor in background (non-blocking)
    let extractorDone = false;
    let extractorResult = null;

    const extractorPromise = this._runExtractor(crew, params)
      .then(result => {
        extractorDone = true;
        extractorResult = result;
        return result;
      })
      .catch(err => {
        console.error('❌ Extractor failed:', err.message);
        extractorDone = true;
        extractorResult = { newFields: {}, allCollected: {}, remainingFields: crew.fieldsToCollect.map(f => f.name) };
        return extractorResult;
      });

    // Start crew stream in parallel
    const crewStream = this._streamCrew(crew, params);

    const buffer = [];
    let bufferProcessed = false;
    let shouldTransfer = false;

    for await (const chunk of crewStream) {
      if (!extractorDone) {
        // Extractor still running → buffer this chunk
        buffer.push(chunk);
        continue;
      }

      // Extractor finished → process results once
      if (!bufferProcessed) {
        bufferProcessed = true;

        // Check preMessageTransfer
        shouldTransfer = await crew.preMessageTransfer(extractorResult.allCollected);

        if (shouldTransfer) {
          // Discard buffer - don't yield any buffered chunks
          console.log(`🔄 preMessageTransfer triggered for ${crew.name}, discarding response`);
          break;
        }

        // Check if any ditchIfCollected field was newly extracted
        // If so, ditch the buffered response and re-run with updated fields in context
        const ditchFields = crew.fieldsToCollect.filter(f => f.ditchIfCollected);
        const shouldDitch = ditchFields.some(f => f.name in extractorResult.newFields);

        if (shouldDitch) {
          const ditchedFieldNames = ditchFields.filter(f => f.name in extractorResult.newFields).map(f => f.name);
          console.log(`🔄 ditchIfCollected triggered for fields [${ditchedFieldNames.join(', ')}], discarding response and re-running`);

          // Yield field events before re-run so client sees the update
          for (const [field, value] of Object.entries(extractorResult.newFields)) {
            yield { type: 'field_extracted', field, value };
          }

          // Re-run crew stream — it will pick up the newly collected fields from DB
          yield* this._streamCrew(crew, params);
          return;
        }

        // No transfer, no ditch → yield field events, flush buffer, continue streaming
        for (const [field, value] of Object.entries(extractorResult.newFields)) {
          yield { type: 'field_extracted', field, value };
        }

        for (const buffered of buffer) {
          yield buffered;
        }
        buffer.length = 0;
      }

      // Normal streaming (buffer already flushed)
      yield chunk;
    }

    // ========== POST-LOOP PROCESSING ==========
    // If extractor wasn't done when crew stream ended, wait for it now
    if (!extractorDone) {
      console.log('⏳ Crew stream ended, waiting for extractor...');
      await extractorPromise;
    }

    // Process extractor results if the buffer wasn't processed during the loop
    // (this covers: crew stream ended before extractor, or crew produced no chunks)
    if (!bufferProcessed) {
      bufferProcessed = true;
      shouldTransfer = await crew.preMessageTransfer(extractorResult.allCollected);

      if (!shouldTransfer) {
        // Check ditchIfCollected (same logic as in-loop)
        const ditchFields = crew.fieldsToCollect.filter(f => f.ditchIfCollected);
        const shouldDitch = ditchFields.some(f => f.name in extractorResult.newFields);

        if (shouldDitch) {
          const ditchedFieldNames = ditchFields.filter(f => f.name in extractorResult.newFields).map(f => f.name);
          console.log(`🔄 ditchIfCollected (post-loop) triggered for fields [${ditchedFieldNames.join(', ')}], re-running`);

          for (const [field, value] of Object.entries(extractorResult.newFields)) {
            yield { type: 'field_extracted', field, value };
          }

          yield* this._streamCrew(crew, params);
          return;
        }

        // Yield field events and flush buffer
        for (const [field, value] of Object.entries(extractorResult.newFields)) {
          yield { type: 'field_extracted', field, value };
        }
        for (const buffered of buffer) {
          yield buffered;
        }
      }
    }

    // ========== DEBUG: POST-EXTRACTION CONTEXT ==========
    if (params.debug && extractorResult) {
      yield {
        type: 'debug_context_update',
        data: {
          extractedFields: extractorResult.newFields,
          allCollectedFields: extractorResult.allCollected,
          remainingFields: extractorResult.remainingFields,
        }
      };
    }

    // ========== HANDLE TRANSITION ==========
    if (shouldTransfer && crew.transitionTo) {
      // Yield field events for any newly extracted fields
      for (const [field, value] of Object.entries(extractorResult.newFields)) {
        yield { type: 'field_extracted', field, value };
      }

      // Update conversation's current crew member BEFORE yielding (prevents race condition)
      await conversationService.updateCurrentCrewMember(conversationId, crew.transitionTo);

      // Yield transition event
      const transition = {
        from: crew.name,
        to: crew.transitionTo,
        reason: 'Required fields collected',
        timestamp: new Date().toISOString()
      };
      yield { type: 'crew_transition', transition };

      // Get target crew and stream its response
      const targetCrew = await crewService.getCrewMember(agentName, crew.transitionTo);
      if (targetCrew) {
        console.log(`🎯 Streaming response from target crew: ${targetCrew.name}`);

        // Send updated crew info
        yield { type: 'crew_info', crew: targetCrew.toJSON() };

        yield* this._streamCrew(targetCrew, params);
      }
    }
  }

  /**
   * Stream response from a crew member (extracted from original dispatch logic)
   *
   * @param {Object} crew - CrewMember instance
   * @param {Object} params - Dispatch parameters
   * @returns {AsyncGenerator} - Stream of response chunks
   * @private
   */
  async *_streamCrew(crew, params) {
    const {
      message,
      conversationId,
      agentName,
      agentConfig = {},
      promptOverrides = {},        // Session overrides: { crewName: prompt }
      modelOverrides = {},         // Session overrides: { crewName: modelName }
      fallbackOverrides = {},      // Session overrides: { crewName: fallbackModelName }
      personaOverride,             // Session override: string (agent-level, applies to all crews)
      kbOverrides = {},            // Session override: { crewName: string[] } - same pattern as modelOverrides
      thinkingPromptOverrides = {}, // Session override: { crewName: thinkingPrompt }
      thinkingModelOverrides = {},  // Session override: { crewName: thinkingModel }
      thinkerDisabled = {},         // Session override: { crewName: true } to disable thinker
      temperatureOverrides = {},    // Session override: { crewName: number }
      topKOverrides = {},           // Session override: { crewName: number }
      agentId,                     // Agent DB ID for KB resolver
      restrictedMode = false       // True for outside-user chat: use published version, not active
    } = params;

    // Get conversation for context
    const conversation = await conversationService.getConversationByExternalId(conversationId);
    const collectedData = conversation?.metadata?.collectedData || {};

    // Get collected fields from context service
    const collectedFields = await agentContextService.getCollectedFields(conversationId);

    // Set context user for crew's getContext/writeContext methods. An anonymous
    // chat (no userId — the public Intelligence chat Itzik used on 2026-12-23)
    // still gets the conversation and agent: tools need them for thinking steps,
    // usage logging and the data-query long run. getContext/writeContext guard
    // on the missing userId themselves.
    if (conversation?.userId) {
      crew.setContextUser(conversation.userId, conversation.id, conversationId);
      crew._agentName = agentName;
    } else {
      crew.setContextUser(null, conversation?.id ?? null, conversationId);
      crew._agentName = agentName;
    }
    // The crew instance is shared by every conversation of this agent, so the
    // fields set above can be overwritten by a concurrent turn. buildContext and
    // the tool handlers run inside this turn's own request context instead.
    const turn = {
      userId: conversation?.userId ?? null,
      conversationId: conversation?.id ?? null,
      externalConversationId: conversationId,
      agentName,
      // The user's own words: tools read the reply language from here, never
      // from the model's paraphrase (table headers, 2026-12-28).
      userMessage: typeof message === 'string' ? message : null,
    };

    // ========== LOAD DB PROMPT (needed for persona + prompt resolution) ==========
    // restrictedMode (outside-user chat) → published version; admin/debug → active version.
    let dbPrompt = null;
    if (!promptOverrides[crew.name]) {
      try {
        dbPrompt = restrictedMode
          ? await promptService.getPublishedPrompt(agentName, crew.name)
          : await promptService.getActivePrompt(agentName, crew.name);
      } catch (err) {
        // DB not available - will fall back to code default
      }
    }

    // ========== RESOLVE PERSONA ==========
    // Priority: 1. Session override → 2. DB prompt persona → 3. Crew code persona
    const dbPersona = dbPrompt?.persona || null;
    const resolvedPersona = personaOverride || dbPersona || crew.persona || null;
    const personaSource = personaOverride ? 'session_override' : (dbPersona ? 'database' : (crew.persona ? 'code' : 'none'));
    console.log(`🎭 Persona resolution: sessionOverride=${!!personaOverride}, dbPersona=${!!dbPersona}, crewPersona=${!!crew.persona}, source=${personaSource}`);

    // Temporarily apply persona override for buildContext
    const originalPersona = crew.persona;
    if (personaOverride || dbPersona) {
      crew.persona = personaOverride || dbPersona;
    }

    // ========== RESOLVE THINKING PROMPT ==========
    // Session override replaces the crew's thinkingPrompt for this request
    const originalThinkingPrompt = crew.thinkingPrompt;
    const originalUsesThinker = crew.usesThinker;

    // Debug panel can disable thinker entirely for this session
    if (crew.usesThinker && thinkerDisabled[crew.name]) {
      crew.usesThinker = false;
      console.log(`   🧠 Thinker DISABLED by debug override for "${crew.name}"`);
    }

    // Apply DB thinking prompt if no session override
    if (crew.usesThinker && dbPrompt?.thinkingPrompt && !thinkingPromptOverrides[crew.name]) {
      crew.thinkingPrompt = dbPrompt.thinkingPrompt;
      console.log(`   🧠 Using DB thinking prompt for "${crew.name}"`);
    }

    if (crew.usesThinker && thinkingPromptOverrides[crew.name]) {
      crew.thinkingPrompt = thinkingPromptOverrides[crew.name];
      console.log(`   🧠 Thinking prompt override applied for "${crew.name}"`);
    }

    // Apply DB thinking model if no session override
    if (crew.usesThinker && dbPrompt?.thinkingModel && !thinkingModelOverrides[crew.name]) {
      crew.thinkingModel = dbPrompt.thinkingModel;
      console.log(`   🧠 Using DB thinking model for "${crew.name}": ${crew.thinkingModel}`);
    }

    if (crew.usesThinker && thinkingModelOverrides[crew.name]) {
      crew.thinkingModel = thinkingModelOverrides[crew.name];
      console.log(`   🧠 Thinking model override applied for "${crew.name}": ${crew.thinkingModel}`);
    }

    // Emit thinking start event so client can show indicator during buildContext
    if (crew.usesThinker) {
      yield { type: 'thinking_advisor_start' };
    }

    // ========== RESOLVE THINKER KB ==========
    // Resolve KB for the thinker model BEFORE buildContext so the thinker can use it.
    // Uses the crew's configured KB sources (respects kbOverrides).
    let resolvedThinkerKB = null;
    if (crew.usesThinker && crew.knowledgeBase?.enabled !== false) {
      const thinkerModel = crew.thinkingModel || 'claude-sonnet-4-6';
      const hasKBOverride = kbOverrides != null && crew.name in kbOverrides;
      const rawThinkerSources = hasKBOverride
        ? (kbOverrides[crew.name] || [])
        : (crew.knowledgeBase?.sources || []);
      const thinkerKBSources = rawThinkerSources.map(s => typeof s === 'string' ? s : s.name);
      if (thinkerKBSources.length > 0) {
        resolvedThinkerKB = await this._resolveKBForModel(crew, thinkerKBSources, thinkerModel, agentId);
        if (resolvedThinkerKB) {
          console.log(`📚 [${crew.name}] Thinker KB resolved for ${kbResolver.getModelProvider(thinkerModel)}: ${JSON.stringify(resolvedThinkerKB.storeIds || resolvedThinkerKB.corpusIds || resolvedThinkerKB.kbIds || resolvedThinkerKB.anthropicFileIds)}`);
        }
      }
    }

    // Build context from crew member
    const context = await requestContext.run(turn, () => crew.buildContext({
      conversation,
      user: {},
      collectedData,
      collectedFields,
      metadata: {},
      resolvedThinkerKB,
    }));

    // Restore original persona, thinking prompt, and thinker flag
    crew.persona = originalPersona;
    crew.thinkingPrompt = originalThinkingPrompt;
    crew.usesThinker = originalUsesThinker;

    // Emit thinking advisor step if context contains thinking advice
    if (context.thinkingAdvice && !context.thinkingAdvice.error) {
      yield { type: 'thinking_advisor', advice: context.thinkingAdvice };
    }

    // ========== POST-THINKING TRANSFER ==========
    // For thinker crews: check if thinker decided to transition before the talker responds
    if (crew.transitionTo) {
      const shouldTransfer = await crew.postThinkingTransfer(context);
      if (shouldTransfer) {
        console.log(`🧠 Post-thinking transfer: ${crew.name} → ${crew.transitionTo}`);

        // Update conversation's current crew member BEFORE yielding (prevents race condition)
        await conversationService.updateCurrentCrewMember(conversationId, crew.transitionTo);

        yield {
          type: 'crew_transition',
          transition: {
            from: crew.name,
            to: crew.transitionTo,
            reason: 'Post-thinking transfer',
            timestamp: new Date().toISOString()
          }
        };

        const targetCrew = await crewService.getCrewMember(agentName, crew.transitionTo);
        if (targetCrew) {
          yield { type: 'crew_info', crew: targetCrew.toJSON() };
          yield* this._streamCrew(targetCrew, params);
        }
        return;
      }
    }

    // Pre-process message
    const processedMessage = await crew.preProcess(message, context);

    // ========== RESOLVE PROMPT ==========
    // Priority: 1. Session override → 2. DB active → 3. Code default
    let resolvedPrompt = crew.guidance;
    let promptSource = 'code';

    // Debug: log received overrides and current crew
    console.log(`🔍 Prompt resolution for crew: "${crew.name}"`);
    console.log(`🔍 Received promptOverrides keys:`, Object.keys(promptOverrides));
    if (Object.keys(promptOverrides).length > 0) {
      console.log(`🔍 Override for "${crew.name}" exists:`, crew.name in promptOverrides);
    }

    // Check for session override
    if (promptOverrides[crew.name]) {
      resolvedPrompt = promptOverrides[crew.name];
      promptSource = 'session_override';
      console.log(`📝 Using session override prompt for ${crew.name} (${resolvedPrompt.substring(0, 50)}...)`);
    } else if (dbPrompt) {
      resolvedPrompt = dbPrompt.prompt;
      promptSource = 'database';
      console.log(`📝 Using DB prompt for ${crew.name} (v${dbPrompt.version})`);
    } else {
      console.log(`📝 Using code-defined prompt for ${crew.name}`);
    }

    // Append crew-level promptSuffix (always present, overrides nothing).
    // Used for crew-specific guardrails that must survive playground edits.
    if (crew.promptSuffix) {
      resolvedPrompt = `${resolvedPrompt}\n\n${crew.promptSuffix}`;
      console.log(`📌 Appended promptSuffix for ${crew.name} (${crew.promptSuffix.length} chars)`);
    }

    // ========== RESOLVE MODEL ==========
    // Priority: 1. Session override → 2. DB active version → 3. Crew default
    let resolvedModel = crew.model;
    let modelSource = 'crew_default';

    // Debug: log received model overrides
    console.log(`🔍 Model resolution for crew: "${crew.name}"`);
    console.log(`🔍 Received modelOverrides:`, modelOverrides);
    console.log(`🔍 Crew default model: ${crew.model}`);
    console.log(`🔍 DB prompt model: ${dbPrompt?.model || 'none'}`);

    if (modelOverrides[crew.name]) {
      resolvedModel = modelOverrides[crew.name];
      modelSource = 'session_override';
      console.log(`✅ Using session override model for ${crew.name}: ${resolvedModel}`);
    } else if (dbPrompt?.model) {
      resolvedModel = dbPrompt.model;
      modelSource = 'database';
      console.log(`📝 Using DB model for ${crew.name}: ${resolvedModel}`);
    } else {
      // Propagate override from a transitioning crew: if any session override exists but
      // not for this specific crew, inherit it so the model persists across transitions.
      const overrideValues = Object.values(modelOverrides);
      if (overrideValues.length > 0) {
        resolvedModel = overrideValues[0];
        modelSource = 'session_override';
        console.log(`🔀 Inherited session override model for ${crew.name} (transition): ${resolvedModel}`);
      }
    }

    console.log(`🤖 Final model for ${crew.name}: ${resolvedModel} (source: ${modelSource})`)

    // ========== RESOLVE FALLBACK MODEL ==========
    // Priority: 1. Session override → 2. DB active version → 3. Crew default (fallbackModel property)
    let resolvedFallbackModel = crew.fallbackModel || 'gpt-4o';
    let fallbackModelSource = 'crew_default';
    if (fallbackOverrides[crew.name]) {
      resolvedFallbackModel = fallbackOverrides[crew.name];
      fallbackModelSource = 'session_override';
      console.log(`✅ Using session override fallback model for ${crew.name}: ${resolvedFallbackModel}`);
    } else if (dbPrompt?.fallbackModel) {
      resolvedFallbackModel = dbPrompt.fallbackModel;
      fallbackModelSource = 'database';
      console.log(`📝 Using DB fallback model for ${crew.name}: ${resolvedFallbackModel}`);
    }

    // ========== RESOLVE TEMPERATURE & TOP_K ==========
    // Priority: 1. Session override → 2. DB version → 3. undefined (use provider default)
    let resolvedTemperature = undefined;
    let resolvedTopK = undefined;

    if (temperatureOverrides[crew.name] != null) {
      resolvedTemperature = temperatureOverrides[crew.name];
    } else if (dbPrompt?.temperature != null) {
      resolvedTemperature = dbPrompt.temperature;
    }

    if (topKOverrides[crew.name] != null) {
      resolvedTopK = topKOverrides[crew.name];
    } else if (dbPrompt?.topK != null) {
      resolvedTopK = dbPrompt.topK;
    }

    if (resolvedTemperature != null || resolvedTopK != null) {
      console.log(`🌡️ LLM params for ${crew.name}: temperature=${resolvedTemperature ?? 'default'}, topK=${resolvedTopK ?? 'default'}`);
    }

    // ========== RESOLVE TRANSITION SYSTEM PROMPT ==========
    // Priority: DB value > code value (same as regular prompt)
    let resolvedTransitionPrompt = crew.transitionSystemPrompt || null;
    if (dbPrompt?.transitionSystemPrompt) {
      resolvedTransitionPrompt = dbPrompt.transitionSystemPrompt;
    }

    // Detect if this is a new crew transition (need to inject system prompt)
    const lastCrewWithPrompt = conversation?.metadata?.lastCrewWithTransitionPrompt;
    const isNewCrewTransition = resolvedTransitionPrompt && lastCrewWithPrompt !== crew.name;

    if (isNewCrewTransition) {
      console.log(`🔄 Transition system prompt will be injected for ${crew.name} (previous: ${lastCrewWithPrompt || 'none'})`);
    }

    // ========== RESOLVE KNOWLEDGE BASE ==========
    // Priority: debug session override > context dynamic selection > crew file config
    // Model-aware: openai→storeIds, google→corpusIds, anthropic→skip
    const crewKBEnabled = crew.knowledgeBase?.enabled !== false;

    // Determine KB sources: debug panel override > context dynamic > crew file sources
    // Uses same pattern as modelOverrides: { crewName: sources[] }
    // Check key presence (not length) so an empty array [] means "disable KB for this session"
    const hasKBOverride = kbOverrides != null && crew.name in kbOverrides;
    const hasDynamicKB = Array.isArray(context.knowledgeBaseSources) && context.knowledgeBaseSources.length > 0;
    const rawKBSources = hasKBOverride
      ? (kbOverrides[crew.name] || [])
      : hasDynamicKB
        ? context.knowledgeBaseSources
        : (crew.knowledgeBase?.sources || []);
    // Normalize: sources can be strings or { name: string } objects
    const kbSources = rawKBSources.map(s => typeof s === 'string' ? s : s.name);

    if (hasDynamicKB && !hasKBOverride) {
      console.log(`🧠 [${crew.name}] Dynamic KB selection: [${kbSources.join(', ')}]`);
    }

    if (hasKBOverride) {
      console.log(`🔧 [${crew.name}] KB override active: [${kbSources.join(', ') || 'none — KB disabled'}]`);
    }

    let resolvedKB = null;

    if (crewKBEnabled && kbSources.length > 0 && agentId) {
      resolvedKB = await this._resolveKBForModel(crew, kbSources, resolvedModel, agentId);

      if (!resolvedKB) {
        console.warn(`⚠️ [${crew.name}] No KB IDs resolved for ${kbResolver.getModelProvider(resolvedModel)} model`);
      } else {
        console.log(`📚 [${crew.name}] KB resolved for ${kbResolver.getModelProvider(resolvedModel)}: ${JSON.stringify(resolvedKB.storeIds || resolvedKB.corpusIds || resolvedKB.kbIds)}`);
      }
    } else if (!hasKBOverride && crewKBEnabled && kbSources.length === 0 && crew.knowledgeBase?.storeId) {
      // Legacy fallback: crew still has old-style storeId hardcoded (not yet migrated)
      console.log(`⚠️ [${crew.name}] Using legacy storeId (not yet migrated to sources[])`);
      resolvedKB = {
        enabled: true,
        provider: 'openai',
        storeIds: [crew.knowledgeBase.storeId],
        resolvedSources: [{ name: 'legacy', resolved: true, id: crew.knowledgeBase.storeId }]
      };
    }

    // Auto-inject knowledge base note into context when KB is active
    if (resolvedKB?.enabled) {
      context.knowledgeBaseNote = 'You have access to an internal knowledge base for reference. These are NOT files uploaded by the user - never mention seeing uploaded files or documents. Use this information to answer questions accurately without referencing the source files directly.';
    }

    // Aspect Modules: a live module may contribute crew tools (structured
    // args, never generated SQL). MUST run before the handler map below —
    // attaching after it would give the model a tool schema with no handler
    // behind it. Idempotent and reversible: a module switched off loses its
    // tool on the very next turn. A crew with no datasetSchema, or a dataset
    // with no live module, is untouched.
    //
    // A SCOPED turn (Smart Tune: params.moduleScope) swaps the tool set for
    // the scope's own and hands back a prompt fragment, injected below after
    // the data-discipline block.
    const moduleAttach = await require('../../modules/services/module-tools.service')
      .attachTo(crew, params.moduleScope || null, { conversationId: params.conversationId });

    // A scope may pin the turn's temperature (Smart Tune runs at 0: the same
    // "move the umbrellas" must resolve to the same filter every time). Only
    // a validated scoped turn can set this, and an explicit session override
    // still wins — it is the debug panel's knob.
    if (moduleAttach.scoped && moduleAttach.temperature != null
        && temperatureOverrides[crew.name] == null) {
      resolvedTemperature = moduleAttach.temperature;
      console.log(`🌡️ [modules] scoped turn pins temperature=${resolvedTemperature}`);
    }

    // Files attached in chat (task #100): with a spreadsheet in this
    // conversation, any agent gets `query_attached_file` to work over the
    // file's own rows exactly. Like module tools, attached before the handler
    // map and removed again on turns without one.
    await require('../../chat-attachments/services/file-tool.service')
      .attachTo(crew, params.conversationId);

    // Build tool handler map from crew member tools
    const toolHandlers = {};
    for (const tool of crew.tools) {
      if (tool.handler) {
        const handler = tool.handler;
        toolHandlers[`call_${tool.name}`] = (...args) => requestContext.run(turn, () => handler(...args));
      }
    }

    // ========== ASSEMBLE FINAL PROMPT ==========
    // Build the complete prompt string once — all providers receive the same text.
    // Order: guidance → persona → context JSON → promptNotes
    // Re-read guidance after buildContext — crews may switch to a minimal prompt dynamically
    if (promptSource === 'code' && crew.guidance !== resolvedPrompt) {
      resolvedPrompt = crew.guidance;
      crew._useMinimalGuidance = false; // Reset after reading
    }
    const { characterGuidance, dataDiscipline, promptNotes, thinkingAdvice, ...remainingContext } = context;
    let assembledPrompt;

    // === thinkerOnly override DISABLED — talker now uses full guidance ===
    // const advice = remainingContext.thinkingAdvice;
    // const talkerProvider = kbResolver.getModelProvider(resolvedModel);
    // if (crew.thinkerOnly && advice && !advice.fallback && talkerProvider === 'openai') {
    //   console.log(`🧠 [${crew.name}] thinkerOnly mode (OpenAI) — using persona + thinker advice only`);
    //   assembledPrompt = '';
    //   if (characterGuidance) {
    //     assembledPrompt += `## Persona\n${characterGuidance}\n\n`;
    //   }
    //   assembledPrompt += `## Follow this guidance for your next response:\n${JSON.stringify(advice, null, 2)}`;
    //   if (advice.nextAction) {
    //     assembledPrompt += `\n\nIf anything is not clear, always follow this: ${advice.nextAction}`;
    //   }
    //   const state = advice.conversationState;
    //   if (state === 'recommendation' || state === 'objection') {
    //     assembledPrompt += '\n\nIMPORTANT: Always reference the knowledge base for product details, programs, terms, and pricing. Do not rely on memory — look up the actual details before presenting to the customer.';
    //   }
    // } else {
      // Normal prompt assembly: guidance → persona → context → notes
      assembledPrompt = resolvedPrompt;
      if (characterGuidance) {
        assembledPrompt += `\n\n## Persona\n${characterGuidance}`;
      }
      if (dataDiscipline) {
        assembledPrompt += `\n\n## Data discipline\n${dataDiscipline}`;
      }
      if (moduleAttach?.scoped && moduleAttach.fragment) {
        // The scope's own rules ride ABOVE the generic context: this turn's
        // whole tool set came from the scope, and the fragment is what tells
        // the model how to use it (ask-and-act, preview-first, never claim a
        // change happened).
        assembledPrompt += `\n\n## Scoped session\n${moduleAttach.fragment}`;
      }
      if (Object.keys(remainingContext).length > 0) {
        assembledPrompt += `\n\n## Current Context\n${JSON.stringify(remainingContext, null, 2)}`;
      }
      if (thinkingAdvice && !thinkingAdvice.fallback) {
        assembledPrompt += `\n\n## Thinker Advice\n${JSON.stringify(thinkingAdvice, null, 2)}`;
      }
      if (promptNotes) {
        assembledPrompt += `\n\n${promptNotes}`;
        if (params.debug) {
          yield { type: 'debug_prompt_notes', data: { notes: promptNotes } };
        }
      }
      const uiInstruction = crew.getUIElementsInstruction();
      if (uiInstruction) {
        assembledPrompt += `\n\n${uiInstruction}`;
      }
    // }

    // Build LLM config from crew member (provider-agnostic)
    const llmConfig = {
      prompt: assembledPrompt,
      model: resolvedModel,
      maxTokens: crew.maxTokens,
      tools: crew.getToolSchemas(),
      toolHandlers,
      knowledgeBase: resolvedKB,
      anthropicDocuments: resolvedKB?.provider === 'anthropic' ? (resolvedKB.anthropicFileIds || []) : [],
      // Per-customer LLM key routing (task #61) — llm.claude.js/llm.openai.js
      // resolve a <agent>_anthropic_api_key / <agent>_openai_api_key override
      // when one is configured; every agent without one is unaffected.
      agentName,
      agentConfig,
      transitionSystemPrompt: resolvedTransitionPrompt,
      isNewCrewTransition,
      temperature: resolvedTemperature,
      topK: resolvedTopK,
    };

    // Emit debug data if requested (before LLM call)
    if (params.debug) {

      // Build transition logic debug data
      const transitionLogic = this._buildTransitionDebugData(crew, collectedFields);

      yield {
        type: 'debug_prompt',
        data: {
          crewName: crew.name,
          crewDisplayName: crew.displayName,
          fullInstructions: assembledPrompt,
          promptSource,
          model: resolvedModel,
          modelSource, // 'session_override' or 'crew_default'
          defaultModel: crew.model, // Original hardcoded model for comparison
          fallbackModel: resolvedFallbackModel,
          fallbackModelSource, // 'session_override' or 'crew_default'
          maxTokens: crew.maxTokens,
          tools: crew.getToolSchemas(),
          knowledgeBase: resolvedKB ? {
            sources: resolvedKB.resolvedSources,
            provider: resolvedKB.provider,
            activeIds: resolvedKB.storeIds || resolvedKB.corpusIds || resolvedKB.anthropicFileIds || [],
          } : null,
          processedMessage,
          persona: resolvedPersona,
          personaSource,
          transitionSystemPrompt: resolvedTransitionPrompt,
          transitionPromptInjected: isNewCrewTransition,
          transitionLogic,
          thinkingAdvice: context.thinkingAdvice || null,
          temperature: resolvedTemperature,
          topK: resolvedTopK,
        }
      };
    }

    // Stream response from LLM using inline prompt — with fallback retry on retriable errors
    let usedModel = resolvedModel;
    let fallbackUsed = false;
    let textYielded = false;

    const primaryStream = llmService.sendMessageStreamWithPrompt(
      processedMessage,
      conversationId,
      llmConfig
    );

    try {
      for await (const chunk of primaryStream) {
        if (typeof chunk === 'string') textYielded = true;
        yield chunk;
      }
    } catch (err) {
      // Attach flag so server.js can distinguish mid-stream vs. immediate failures
      err.textYielded = textYielded;
      throw err;
    }

    // Emit model_used event so server.js can persist it to message metadata
    yield { type: 'model_used', model: resolvedModel, modelUsed: usedModel, fallbackUsed };

    // Update metadata after successful streaming if transition prompt was injected
    if (isNewCrewTransition) {
      try {
        await conversationService.updateConversationMetadata(conversationId, {
          lastCrewWithTransitionPrompt: crew.name
        });
        console.log(`✅ Updated lastCrewWithTransitionPrompt to ${crew.name}`);
      } catch (err) {
        console.warn('⚠️ Could not update transition prompt metadata:', err.message);
      }
    }

    // ========== MARK ONE-SHOT AS DELIVERED ==========
    // If this is a oneShot crew, mark it as delivered so next message transitions
    if (crew.oneShot && crew.transitionTo) {
      try {
        const existingMetadata = conversation?.metadata || {};
        const oneShotDelivered = existingMetadata.oneShotDelivered || {};
        oneShotDelivered[crew.name] = true;

        await conversationService.updateConversationMetadata(conversationId, {
          oneShotDelivered
        });
        console.log(`✅ Marked oneShot crew ${crew.name} as delivered`);
      } catch (err) {
        console.warn('⚠️ Could not update oneShot metadata:', err.message);
      }
    }

    // ========== POST-MESSAGE TRANSFER CHECK ==========
    // For crews that use tools/context instead of fieldsToCollect,
    // check postMessageTransfer after streaming completes
    if (crew.transitionTo && typeof crew.postMessageTransfer === 'function') {
      const shouldTransfer = await crew.postMessageTransfer(collectedFields);

      if (shouldTransfer) {
        console.log(`🔄 postMessageTransfer triggered: ${crew.name} → ${crew.transitionTo}`);

        // Update conversation's current crew member BEFORE yielding (prevents race condition)
        await conversationService.updateCurrentCrewMember(conversationId, crew.transitionTo);

        // Yield transition event
        yield {
          type: 'crew_transition',
          transition: {
            from: crew.name,
            to: crew.transitionTo,
            reason: 'Post-message transfer condition met',
            timestamp: new Date().toISOString()
          }
        };

        // Get target crew and stream its response
        const targetCrew = await crewService.getCrewMember(agentName, crew.transitionTo);
        if (targetCrew) {
          console.log(`🎯 Streaming response from target crew: ${targetCrew.name}`);
          yield { type: 'crew_info', crew: targetCrew.toJSON() };
          yield* this._streamCrew(targetCrew, params);
        }
      }
    }
  }

  /**
   * Run the fields extractor micro-agent
   *
   * @param {Object} crew - CrewMember instance (with fieldsToCollect)
   * @param {Object} params - Dispatch parameters
   * @returns {Promise<Object>} - { newFields: {}, allCollected: {}, remainingFields: [] }
   * @private
   */
  async _runExtractor(crew, params) {
    const { message, conversationId } = params;

    // Get already collected fields
    const collectedFields = await agentContextService.getCollectedFields(conversationId);

    // Check if extraction is needed
    // Skip only when: all fields collected AND crew doesn't request re-extraction via getFieldsForExtraction
    const isFormMode = crew.extractionMode === 'form';
    const missingFields = await agentContextService.getMissingFields(conversationId, crew.fieldsToCollect);
    const activeFields = crew.getFieldsForExtraction(collectedFields);
    const hasReExtractFields = activeFields.some(f => collectedFields[f.name] != null);
    if (missingFields.length === 0 && !isFormMode && !hasReExtractFields) {
      console.log('✅ All fields already collected, skipping extraction');
      return { newFields: {}, allCollected: collectedFields, remainingFields: [] };
    }

    // Get recent messages for context (last 10 messages)
    // Current user message is already saved to DB before extractor runs
    let recentMessages = [];
    try {
      const history = await conversationService.getConversationHistory(conversationId, 10);
      recentMessages = history.map(m => ({ role: m.role, content: m.content }));
    } catch (err) {
      console.warn('⚠️ Could not load message history for extractor:', err.message);
    }

    // Use getFieldsForExtraction to let crews control which fields are active
    // In form mode, send all active fields (supports corrections like rejected→approved)
    // In conversational mode, send missing fields + any re-extract fields the crew explicitly included
    const fieldsStillNeeded = isFormMode
      ? activeFields
      : activeFields.filter(f => !collectedFields[f.name] || hasReExtractFields);

    // For re-extract fields, remove them from collectedFields so the extractor
    // treats them as new (otherwise it sees them as "already collected" and skips)
    const collectedForExtractor = { ...collectedFields };
    for (const f of activeFields) {
      if (collectedFields[f.name] != null) {
        delete collectedForExtractor[f.name];
      }
    }

    // Run extractor
    console.log(`🔍 Running fields extractor for ${fieldsStillNeeded.length} fields (mode: ${crew.extractionMode || 'conversational'})`);
    const result = await fieldsExtractor.extract({
      recentMessages,
      fieldsToCollect: fieldsStillNeeded,
      collectedFields: collectedForExtractor,
      extractionMode: crew.extractionMode,
      agentName: params.agentName,
      crewMember: crew.name,
      conversationId: params.conversationId,
      userId: crew._userId,
    });

    // Identify newly extracted fields
    // Filter out empty/null/undefined values - these are not real extractions
    // Allow overwrites when: form mode OR crew explicitly re-requested the field via getFieldsForExtraction
    const reExtractFieldNames = new Set(activeFields.filter(f => collectedFields[f.name] != null).map(f => f.name));
    const newFields = {};
    for (const [field, value] of Object.entries(result.extractedFields)) {
      if (value !== null && value !== undefined && value !== '') {
        const isNew = !collectedFields[field];
        const isOverwrite = collectedFields[field] !== value && (isFormMode || reExtractFieldNames.has(field));
        if (isNew || isOverwrite) {
          newFields[field] = value;
        }
      }
    }

    // Handle corrections (form mode only - fields user explicitly corrected)
    // Also filter out empty values from corrections
    const corrections = {};
    for (const [field, value] of Object.entries(result.corrections || {})) {
      if (value !== null && value !== undefined && value !== '') {
        corrections[field] = value;
      }
    }
    if (Object.keys(corrections).length > 0) {
      console.log(`✏️ User corrected ${Object.keys(corrections).length} fields:`, Object.keys(corrections).join(', '));
    }

    // Merge new fields and corrections
    const fieldsToUpdate = { ...newFields, ...corrections };

    // Update collected fields in context service
    let allCollected = collectedFields;
    if (Object.keys(fieldsToUpdate).length > 0) {
      allCollected = await agentContextService.updateCollectedFields(conversationId, fieldsToUpdate);
      if (Object.keys(newFields).length > 0) {
        console.log(`📝 Extracted ${Object.keys(newFields).length} new fields:`, Object.keys(newFields).join(', '));
      }
    }

    // Post-extraction hook: let crews derive additional fields from extracted values
    // (e.g., infer gender from user_name)
    const derivedFields = await crew.onFieldsExtracted(fieldsToUpdate, allCollected);
    if (derivedFields && Object.keys(derivedFields).length > 0) {
      console.log(`🔗 Derived ${Object.keys(derivedFields).length} fields from extraction:`, Object.keys(derivedFields).join(', '));
      allCollected = await agentContextService.updateCollectedFields(conversationId, derivedFields);
      // Merge derived fields into newFields so ditchIfCollected sees them
      Object.assign(fieldsToUpdate, derivedFields);
    }

    return {
      newFields: fieldsToUpdate,
      allCollected,
      remainingFields: result.remainingFields
    };
  }

  /**
   * Stream crew response and extract fields from thinker output.
   * Used when crew has both usesThinker and fieldsToCollect — the thinker
   * acts as the field extractor, no separate extractor call needed.
   *
   * @param {Object} crew - CrewMember instance
   * @param {Object} params - Dispatch parameters
   * @private
   */
  async *_streamCrewWithThinkerFields(crew, params) {
    const { conversationId } = params;

    console.log(`🧠 Crew ${crew.name} uses thinker for field extraction (${crew.fieldsToCollect.length} fields)`);

    // Reset stale thinker advice from a previous turn before streaming
    crew._lastThinkerAdvice = null;

    // Stream the crew response — the thinker runs inside buildContext and
    // stashes its full JSON output on `crew._lastThinkerAdvice`.
    yield* this._streamCrew(crew, params);

    // Read the thinker advice directly from the instance — no DB round-trip,
    // no namespace lookup, no name-mapping shenanigans. The thinker's JSON
    // is the source of truth for fieldsToCollect.
    const thinkerAdvice = crew._lastThinkerAdvice;
    if (!thinkerAdvice) {
      console.warn(`🧠 [${crew.name}] No thinker advice captured — skipping field extraction`);
      return;
    }

    const fieldNames = crew.fieldsToCollect.map(f => f.name);
    const existingFields = await agentContextService.getCollectedFields(conversationId);

    // Map thinker output → collected fields. Only top-level keys matching
    // a field name are taken. The auto-injection in CrewMember tells the
    // thinker to include these as top-level keys in its JSON.
    const newFields = {};
    for (const fieldName of fieldNames) {
      const value = thinkerAdvice[fieldName];
      if (value !== null && value !== undefined && value !== '' && value !== false) {
        if (existingFields[fieldName] !== String(value)) {
          newFields[fieldName] = String(value);
        }
      }
    }

    if (Object.keys(newFields).length > 0) {
      await agentContextService.updateCollectedFields(conversationId, newFields);
      console.log(`🧠 Thinker extracted ${Object.keys(newFields).length} fields:`, Object.keys(newFields).join(', '));

      for (const [field, value] of Object.entries(newFields)) {
        yield { type: 'field_extracted', field, value };
      }
    }
  }

  /**
   * Handle post-response processing (transitions, field updates)
   *
   * @param {Object} params - Post-response parameters
   * @param {string} params.agentName - Name of the agent
   * @param {string} params.conversationId - External conversation ID
   * @param {string} params.message - Original user message
   * @param {string} params.response - LLM's response
   * @param {Object} params.collectedData - Any collected data
   * @param {string} params.currentCrewName - Current crew member name
   * @returns {Promise<Object|null>} - Transition info if transition occurred
   */
  async handlePostResponse(params) {
    const {
      agentName,
      conversationId,
      message,
      response,
      collectedData = {},
      currentCrewName
    } = params;

    // Get current crew member
    const crew = await crewService.getCrewMember(agentName, currentCrewName);
    if (!crew) {
      return null;
    }

    // Check postMessageTransfer if crew has fields
    if (crew.fieldsToCollect && crew.fieldsToCollect.length > 0 && crew.transitionTo) {
      const collectedFields = await agentContextService.getCollectedFields(conversationId);
      const shouldTransfer = await crew.postMessageTransfer(collectedFields);

      if (shouldTransfer) {
        console.log(`🔄 postMessageTransfer triggered: ${crew.name} → ${crew.transitionTo}`);

        const targetCrew = await crewService.getCrewMember(agentName, crew.transitionTo);
        if (!targetCrew) {
          console.warn(`⚠️ Target crew not found: ${crew.transitionTo}`);
          return null;
        }

        await conversationService.updateCurrentCrewMember(conversationId, crew.transitionTo);

        return {
          from: crew.name,
          to: crew.transitionTo,
          reason: 'Post-message transfer: required fields collected',
          timestamp: new Date().toISOString()
        };
      }
    }

    // Check legacy transition mechanism
    const transition = await crew.checkTransition({
      message,
      response,
      conversation: await conversationService.getConversationByExternalId(conversationId),
      collectedData
    });

    if (transition && transition.targetCrew) {
      console.log(`🔄 Transitioning from ${crew.name} to ${transition.targetCrew}: ${transition.reason}`);

      // Verify target crew exists
      const targetCrew = await crewService.getCrewMember(agentName, transition.targetCrew);
      if (!targetCrew) {
        console.warn(`⚠️ Target crew not found: ${transition.targetCrew}`);
        return null;
      }

      // Update conversation's current crew member
      await conversationService.updateCurrentCrewMember(conversationId, transition.targetCrew);

      return {
        from: crew.name,
        to: transition.targetCrew,
        reason: transition.reason,
        timestamp: new Date().toISOString()
      };
    }

    return null;
  }

  /**
   * Get crew info for sending to client
   *
   * @param {string} agentName - Name of the agent
   * @param {string} conversationId - External conversation ID
   * @param {string} overrideCrewMember - Optional override
   * @returns {Promise<Object>} - Crew info for client
   */
  async getCrewInfo(agentName, conversationId, overrideCrewMember = null) {
    const crew = await this.getCurrentCrew(agentName, conversationId, overrideCrewMember);
    return crew ? crew.toJSON() : null;
  }

  /**
   * Build transition logic debug data for a crew member.
   * If crew has transitionRules, evaluates them and returns structured results.
   * Otherwise, extracts raw function code as fallback.
   *
   * @param {Object} crew - CrewMember instance
   * @param {Object} collectedFields - Current collected fields
   * @returns {Object|null} - Transition debug data or null if no transition logic
   * @private
   */
  _buildTransitionDebugData(crew, collectedFields) {
    // Check if crew has custom transfer methods (not the base class defaults)
    const hasCustomPre = crew.preMessageTransfer !== CrewMember.prototype.preMessageTransfer;
    const hasCustomPost = crew.postMessageTransfer !== CrewMember.prototype.postMessageTransfer;

    // No transition logic at all
    if (!hasCustomPre && !hasCustomPost && !crew.oneShot && !crew.transitionTo) {
      return null;
    }

    const hasStructuredRules = crew.transitionRules && crew.transitionRules.length > 0;

    // Build structured rules evaluation if available
    let evaluatedRules = null;
    if (hasStructuredRules) {
      evaluatedRules = {
        pre: this._evaluateTransitionRules(crew, 'pre', collectedFields),
        post: this._evaluateTransitionRules(crew, 'post', collectedFields),
      };
    }

    // Extract raw function code as fallback
    let rawCode = null;
    if (!hasStructuredRules) {
      rawCode = {
        pre: hasCustomPre ? crew.preMessageTransfer.toString() : null,
        post: hasCustomPost ? crew.postMessageTransfer.toString() : null,
      };
    }

    return {
      transitionTo: crew.transitionTo,
      oneShot: crew.oneShot,
      hasPreTransfer: hasCustomPre,
      hasPostTransfer: hasCustomPost,
      hasStructuredRules,
      evaluatedRules,
      rawCode,
      collectedFields: collectedFields || {},
    };
  }

  /**
   * Evaluate transition rules of a specific type for a crew member.
   *
   * @param {Object} crew - CrewMember instance
   * @param {string} type - Rule type: 'pre' or 'post'
   * @param {Object} fields - Current collected fields
   * @returns {Array} - Evaluated rule results [{id, description, fields, passed, result}]
   * @private
   */
  _evaluateTransitionRules(crew, type, fields) {
    if (!crew.transitionRules) return [];

    const rules = crew.transitionRules
      .filter(r => r.type === type)
      .sort((a, b) => (a.priority || 0) - (b.priority || 0));

    return rules.map(rule => {
      let passed = false;
      try {
        passed = !!rule.condition.evaluate(fields || {}, {});
      } catch (err) {
        console.warn(`⚠️ Error evaluating transition rule ${rule.id}:`, err.message);
      }
      return {
        id: rule.id,
        description: rule.condition.description,
        fields: rule.condition.fields || [],
        passed,
        result: rule.result,
      };
    });
  }

  /**
   * Returns true if an LLM streaming error is worth retrying with a fallback model.
   * Retryable: 429 rate limit, 5xx server errors, network timeouts.
   * Non-retryable: 400 validation/prompt errors (fallback won't help).
   * @param {Error} err
   * @private
   */
  /**
   * Resolve KB for a specific model. Reusable helper for both thinker and talker KB resolution.
   * @param {Object} crew - CrewMember instance
   * @param {string[]} kbSources - Normalized KB source names
   * @param {string} model - Model name to resolve KB for
   * @param {number} agentId - Agent DB ID
   * @returns {Promise<Object|null>} - Resolved KB config or null
   * @private
   */
  async _resolveKBForModel(crew, kbSources, model, agentId) {
    if (!kbSources || kbSources.length === 0 || !agentId) return null;

    const modelProvider = kbResolver.getModelProvider(model);
    const resolvedKB = await kbResolver.resolve(kbSources, modelProvider, agentId);

    if (!resolvedKB.enabled) return null;

    const unresolved = resolvedKB.resolvedSources.filter(s => !s.resolved);
    if (unresolved.length > 0) {
      console.warn(`⚠️ [${crew.name}] Some KB sources could not be resolved:`, unresolved);
    }

    return resolvedKB;
  }

  _isRetryableError(err) {
    const status = err.status || err.statusCode;
    const msg = (err.message || '').toLowerCase();
    if (status) {
      if (status === 429 || (status >= 500 && status <= 599)) return true;
      // 400 "model does not exist" — treat as retryable so fallback kicks in
      if (status === 400 && (msg.includes('does not exist') || msg.includes('model not found'))) return true;
      return false;
    }
    return msg.includes('timeout') || msg.includes('rate limit') ||
      msg.includes('service unavailable') || msg.includes('overloaded') ||
      msg.includes('503') || msg.includes('502') || msg.includes('500');
  }
}

// Export singleton instance
module.exports = new DispatcherService();
