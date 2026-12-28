/**
 * Base CrewMember Class
 *
 * All crew members inherit from this class. Each crew member represents
 * a specialized role within an agent (e.g., Receptionist, Profiler, Specialist).
 *
 * Crew members define:
 * - guidance: The prompt text that defines behavior
 * - model: Which LLM model to use
 * - tools: Available function tools
 * - knowledgeBase: Knowledge base configuration (provider-agnostic)
 * - collectFields: Fields to gather from the user
 * - fieldsToCollect: Structured field definitions for micro-agent extraction
 * - transitionTo: Target crew member for automatic transitions
 * - oneShot: If true, delivers one response then auto-transitions on next message
 * - persona: Shared character/voice text injected into context for all crews of an agent
 * - isDefault: Whether this is the default crew member for the agent
 * - usesThinker: Whether to auto-run ThinkingAdvisorAgent in buildContext
 * - thinkingPrompt: System prompt for the thinker
 * - thinkingModel: LLM model for the thinker
 *
 * Thinker hooks (override in subclasses for domain-specific behavior):
 * - buildThinkerContext(params): What context to send to the thinker (default: conversation history)
 * - onThinkingComplete(advice, params): Called after thinker returns (default: no-op)
 * - getAdditionalContext(params): Extra context merged before returning (default: empty)
 *
 * Context methods (available after dispatcher sets _userId):
 * - getContext(namespace): Read context data from DB
 * - writeContext(namespace, data): Write context data to DB
 * - mergeContext(namespace, data): Merge data into existing context
 */
const contextService = require('../../services/context.service');
const thinkingAdvisor = require('../micro-agents/ThinkingAdvisorAgent');
const conversationService = require('../../services/conversation.service');
const kbResolver = require('../../services/kb.resolver');
const requestContext = require('./request-context');

/**
 * Returns true if a thinker (one-shot) error is worth retrying with a fallback model.
 * Retryable: 429 rate limit, 5xx server errors, network timeouts.
 * Non-retryable: 400 validation/prompt errors.
 * @param {Error} err
 */
function _isThinkerRetryable(err) {
  const status = err.status || err.statusCode;
  if (status) {
    return status === 429 || (status >= 500 && status <= 599);
  }
  const msg = (err.message || '').toLowerCase();
  return msg.includes('timeout') || msg.includes('rate limit') ||
    msg.includes('service unavailable') || msg.includes('overloaded');
}

class CrewMember {
  /**
   * @param {Object} options - Crew member configuration
   * @param {string} options.name - Unique identifier (e.g., "receptionist")
   * @param {string} options.displayName - Human-readable name
   * @param {string} options.description - Description of this crew member's role
   * @param {string} options.guidance - The prompt text defining behavior
   * @param {string} options.model - LLM model to use (default: "gpt-4")
   * @param {number} options.maxTokens - Max tokens for response (default: 2048)
   * @param {Array} options.tools - Array of tool definitions { name, description, parameters, handler? }
   * @param {Object} options.knowledgeBase - Knowledge base config { enabled: boolean, storeId?: string }
   * @param {Array} options.collectFields - Fields to collect from user (legacy, string array)
   * @param {Array} options.fieldsToCollect - Structured fields for extraction [{name, description}]
   * @param {string} options.extractionMode - Field extraction mode: 'conversational' (default) or 'form' (strict, last message only)
   * @param {string} options.transitionTo - Target crew member name for automatic transitions
   * @param {boolean} options.isDefault - Whether this is the default crew member
   * @param {string} options.transitionSystemPrompt - System prompt injected once when transitioning to this crew
   * @param {boolean} options.oneShot - If true, crew delivers one response then auto-transitions on next user message
   * @param {string} options.persona - Shared character/voice text for the agent (injected into context automatically by buildContext)
   * @param {Array} options.transitionRules - Optional structured rules for debug visualization [{id, type, condition: {description, fields, evaluate}, result, priority}]
   * @param {boolean} options.usesThinker - Whether to auto-run ThinkingAdvisorAgent in buildContext (default: false)
   * @param {string} options.thinkingPrompt - System prompt for the thinker (required if usesThinker is true)
   * @param {string} options.thinkingModel - LLM model for the thinker (default: claude-sonnet-4-6)
   */
  constructor(options = {}) {
    // Identity
    this.name = options.name || 'unnamed';
    this.displayName = options.displayName || this.name;
    this.description = options.description || '';

    // Guidance (the prompt that defines this crew member's behavior)
    // Skip if subclass defines a getter (e.g. `get guidance()`)
    const hasGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), 'guidance')?.get;
    if (!hasGetter) {
      this.guidance = options.guidance || '';
    }

    // Model configuration
    this.model = options.model || 'gpt-4';
    this.maxTokens = options.maxTokens || 2048;

    // Tools this crew member can use
    this.tools = options.tools || [];

    // Knowledge base configuration
    // { enabled: boolean, storeId?: string }
    // enabled: whether this crew member uses a knowledge base
    // storeId: the KB store identifier for this crew member
    this.knowledgeBase = options.knowledgeBase || null;

    // Fields to collect from user during conversation (legacy, string array)
    this.collectFields = options.collectFields || [];

    // Structured fields for micro-agent extraction
    // Each entry: { name: string, description: string }
    this.fieldsToCollect = options.fieldsToCollect || [];

    // Field extraction mode:
    // - 'conversational' (default): Uses recent messages, contextual extraction
    // - 'form': Strict mode, only extracts from last user message, better for form-like data collection
    this.extractionMode = options.extractionMode || 'conversational';

    // Target crew member for automatic transitions
    this.transitionTo = options.transitionTo || null;

    // Whether this is the default crew member for the agent
    this.isDefault = options.isDefault || false;

    // System prompt injected once when transitioning to this crew member
    // Used to override historical conversation patterns when switching personas
    this.transitionSystemPrompt = options.transitionSystemPrompt || null;

    // One-shot crews deliver one response then auto-transition on next user message
    this.oneShot = options.oneShot || false;

    // Shared character/voice text for the agent
    // When set, buildContext() automatically includes it as `characterGuidance` in the context.
    // All crews of an agent can share the same persona by importing a shared module.
    this.persona = options.persona || null;

    // Stage 3: dataset this crew fronts (e.g. 'zolstock'). When set AND the
    // dataset has a capability manifest (services/dataset-manifest/), a
    // manifest-rendered "data discipline" block is injected into every turn's
    // prompt (see buildContext / dispatcher's dataDiscipline handling).
    // Optional and inert for crews that don't set it — same opt-in pattern
    // as persona.
    this.datasetSchema = options.datasetSchema || null;

    // Transition rules for debug visualization (optional)
    // If defined, debug panel shows structured pass/fail evaluation
    // If not defined, debug panel shows raw function code as fallback
    this.transitionRules = options.transitionRules || [];

    // Thinker configuration
    // When usesThinker is true and thinkingPrompt is set, buildContext()
    // auto-runs ThinkingAdvisorAgent and injects thinkingAdvice into context.
    this.usesThinker = options.usesThinker || false;
    this.thinkerOnly = options.thinkerOnly || false;
    this.thinkingPrompt = options.thinkingPrompt || null;
    this.thinkingModel = options.thinkingModel || null;
    this.thinkingFallbackModel = options.thinkingFallbackModel || 'gpt-4o';

    // Thinker field categories. Each is an array of strings like 'fieldName (description)'.
    // - blocking: returned every turn. Talker waits for these.
    // - background: runs in parallel, talker does NOT wait. Saved to context when ready.
    // - hybrid: starts as blocking (no value yet), becomes background once a value exists.
    this.thinkerFieldsBlocking = options.thinkerFieldsBlocking || [];
    this.thinkerFieldsBackground = options.thinkerFieldsBackground || [];
    this.thinkerFieldsHybrid = options.thinkerFieldsHybrid || [];

    // Legacy: if crew uses old `thinkerFields`, treat them all as blocking
    if (options.thinkerFields && !options.thinkerFieldsBlocking) {
      this.thinkerFieldsBlocking = options.thinkerFields;
    }

    // Fallback model — used when the primary model fails with a retriable error (429, 5xx, timeout)
    this.fallbackModel = options.fallbackModel || 'gpt-4o';

    // Hardcoded prompt suffix — appended to whatever prompt is resolved
    // (code default, DB version, or session override). Use for crew-level
    // instructions that must always be present regardless of playground edits.
    // Keep it short — long suffixes drown the rest of the prompt.
    this.promptSuffix = options.promptSuffix || null;

    // Context service state (set by dispatcher before use)
    this._userId = null;
    this._conversationId = null; // Internal database conversation ID
    this._externalConversationId = null; // External conversation ID (UUID)
    this._agentName = null; // Agent name (for usage logging)

    // Last thinker advice (stashed by buildContext after the thinker runs).
    // The dispatcher reads it directly to extract fields — no DB round-trip,
    // no namespace lookup, no name-mapping bugs.
    this._lastThinkerAdvice = null;

    // Accumulated background thinker results (in-memory), keyed by conversation ID.
    // Background calls write here when they finish. The next blocking call
    // merges these in — no DB round-trip needed.
    this._backgroundFieldsByConv = {};
  }

  /**
   * Set the user context for context service operations.
   * Called by dispatcher before buildContext.
   *
   * @param {number} userId - User ID
   * @param {number|null} conversationId - Conversation ID (for conversation-level context)
   * @param {string|null} externalConversationId - External conversation ID (UUID)
   */
  setContextUser(userId, conversationId = null, externalConversationId = null) {
    this._userId = userId;
    this._conversationId = conversationId;
    this._externalConversationId = externalConversationId;
  }

  // Identity of the turn being served. Inside a dispatcher turn these come from
  // request-context (this instance is shared by all of the agent's
  // conversations); the instance fields are only the fallback outside a turn.
  get _userId() { const turn = requestContext.get(); return turn ? turn.userId : this._ownUserId; }
  set _userId(value) { this._ownUserId = value; }
  get _conversationId() { const turn = requestContext.get(); return turn ? turn.conversationId : this._ownConversationId; }
  set _conversationId(value) { this._ownConversationId = value; }
  get _externalConversationId() { const turn = requestContext.get(); return turn ? turn.externalConversationId : this._ownExternalConversationId; }
  set _externalConversationId(value) { this._ownExternalConversationId = value; }
  get _agentName() { const turn = requestContext.get(); return turn ? turn.agentName : this._ownAgentName; }
  set _agentName(value) { this._ownAgentName = value; }

  /**
   * Get context data from the database by namespace.
   * Use in buildContext() to load persisted context.
   *
   * @param {string} namespace - Context namespace (e.g., 'journey', 'preferences')
   * @param {boolean} conversationLevel - If true, get conversation-level context instead of user-level
   * @returns {Promise<Object|null>} - Context data or null
   */
  async getContext(namespace, conversationLevel = false) {
    if (!this._userId) {
      console.warn(`⚠️ getContext called without userId set for crew: ${this.name}`);
      return null;
    }
    const convId = conversationLevel ? this._conversationId : null;
    return await contextService.getContext(this._userId, namespace, convId);
  }

  /**
   * Write context data to the database.
   * Use to persist data that should be available across sessions.
   *
   * @param {string} namespace - Context namespace (e.g., 'journey', 'preferences')
   * @param {Object} data - Data to save
   * @param {boolean} conversationLevel - If true, save as conversation-level context
   * @returns {Promise<boolean>} - Success status
   */
  async writeContext(namespace, data, conversationLevel = false) {
    if (!this._userId) {
      console.warn(`⚠️ writeContext called without userId set for crew: ${this.name}`);
      return false;
    }
    const convId = conversationLevel ? this._conversationId : null;
    return await contextService.saveContext(this._userId, namespace, data, convId);
  }

  /**
   * Merge data into existing context (shallow merge).
   * Useful for updating specific fields without overwriting the entire context.
   *
   * @param {string} namespace - Context namespace
   * @param {Object} data - Data to merge
   * @param {boolean} conversationLevel - If true, merge into conversation-level context
   * @returns {Promise<boolean>} - Success status
   */
  async mergeContext(namespace, data, conversationLevel = false) {
    if (!this._userId) {
      console.warn(`⚠️ mergeContext called without userId set for crew: ${this.name}`);
      return false;
    }
    const convId = conversationLevel ? this._conversationId : null;
    return await contextService.mergeContext(this._userId, namespace, data, convId);
  }

  /**
   * Get the fields that should be sent to the extractor for the current message.
   * Override in subclasses to control which fields are active at any point in the conversation.
   * For example, a consent crew can expose only the currently presented consent field.
   *
   * @param {Object} collectedFields - Already collected fields {name: value, ...}
   * @returns {Array} - Fields to extract [{name, description}, ...]
   */
  getFieldsForExtraction(collectedFields) {
    return this.fieldsToCollect;
  }

  /**
   * Build the context string sent to the ThinkingAdvisorAgent.
   * Default: conversation history only.
   * Override in domain crews to add profile, state, catalog, etc.
   *
   * @param {Object} params - Same params passed to buildContext
   * @returns {Promise<string>} - Context string for the thinker
   */
  async buildThinkerContext(params) {
    // Override in subclasses to add domain-specific context (profile, state, etc.).
    // Conversation history is loaded separately as structured objects in buildContext.
    return '';
  }

  /**
   * Called after ThinkingAdvisorAgent returns successfully.
   * Default: no-op.
   * Override in domain crews to persist state (e.g., writeContext('advisor_state', ...)).
   *
   * @param {Object} advice - Parsed JSON advice from the thinker
   * @param {Object} params - Same params passed to buildContext
   * @returns {Promise<void>}
   */
  async onThinkingComplete(advice, params) {
    // No-op by default. Domain crews override to persist state.
  }

  /**
   * Called after the field extractor completes, before the LLM response is flushed.
   * Override to derive additional fields from extracted values (e.g., infer gender from name).
   * Returned fields are saved to collected fields and count for ditchIfCollected.
   * Default: empty object (no derived fields).
   *
   * @param {Object} newFields - Fields extracted in this turn { name: value }
   * @param {Object} allFields - All collected fields including new ones
   * @returns {Promise<Object>} - Additional fields to save { fieldName: value } or empty {}
   */
  async onFieldsExtracted(newFields, allFields) {
    return {};
  }

  /**
   * Return additional context to merge into the LLM context object.
   * Called after thinker (if any) completes, before returning context.
   * Default: empty object (no extra context).
   * Override in domain crews to inject talker-visible data without overriding buildContext.
   *
   * @param {Object} params - Same params passed to buildContext
   * @returns {Promise<Object>} - Object merged into context
   */
  async getAdditionalContext(params) {
    return {};
  }

  /**
   * Build context for the LLM call.
   * Handles persona injection, thinker auto-wiring, and additional context hooks.
   * Prefer overriding the hooks (buildThinkerContext, onThinkingComplete, getAdditionalContext)
   * instead of overriding this method directly.
   *
   * @param {Object} params - Context parameters
   * @param {Object} params.conversation - Conversation data
   * @param {Object} params.user - User data
   * @param {Object} params.collectedData - Data collected so far
   * @param {Object} params.metadata - Additional metadata
   * @returns {Object} - Additional context to include in prompt
   */
  async buildContext(params) {
    const context = {
      collectedData: params.collectedData || {},
      collectedFields: params.collectedFields || {},
      timestamp: new Date().toISOString()
    };

    // Auto-inject persona as characterGuidance when set
    if (this.persona) {
      context.characterGuidance = this.persona;
    }

    // Stage 3: manifest-driven data discipline for dataset-fronting crews.
    // Failure here must never break a turn — the block is guidance, not data.
    if (this.datasetSchema) {
      try {
        const manifestSvc = require('../../services/dataset-manifest');
        // getWithModules, not get: a live module's manifestFragment belongs in
        // what the crew is told, and only while that module is live. With no
        // module enabled this returns exactly what get() returns, which is the
        // byte-identical guarantee the framework rests on.
        const m = await manifestSvc.getWithModules(this.datasetSchema);
        if (m) {
          context.dataDiscipline = manifestSvc.renderForCrew(m);
          // Live data-through, injected EVERY turn — so even a turn that runs
          // no query (a refusal, a clarification) states the current end date
          // rather than a remembered one. Root cause it closes: a hardcoded
          // "data runs to 2026-08-17" in crew guidance went 8 days stale and
          // was quoted to a customer on refusal turns (2026-08-26 incident) —
          // fetch-carrying turns were immune because query results carry
          // latest_available_date. data-through.service caches 30 min, so
          // this adds no measurable per-turn cost.
          try {
            const { getPool } = require(`../../services/db.${this.datasetSchema}`);
            const dataThrough = require('../../services/data-through.service');
            const through = await dataThrough.resolveDataThrough(getPool(), this.datasetSchema);
            if (through) {
              context.dataDiscipline += `\n- Data currently loaded through: ${through} (sales). When stating how fresh the data is, use THIS date or a fetched latest_available_date — never any other date.`;
            }
          } catch { /* pool module missing or DB briefly away — the block above still stands */ }
        }
      } catch (err) {
        console.warn(`   ⚠️ [${this.name}] dataDiscipline injection failed: ${err.message}`);
      }
    }

    // Auto-wire thinker if configured
    if (this.usesThinker && this.thinkingPrompt) {
      const contextStr = await this.buildThinkerContext(params);

      // Load conversation history as structured objects — each provider handles natively
      let historyMessages = [];
      try {
        const externalId = params.conversation?.externalId || this._externalConversationId;
        if (externalId) {
          const convService = require('../../services/conversation.service');
          const history = await convService.getConversationHistory(externalId, 15);
          historyMessages = history
            .filter(m => m.role === 'user' || m.role === 'assistant')
            .map(m => ({ role: m.role, content: m.role === 'assistant' ? convService.stripUIMarkup(m.content) : m.content }));
        }
      } catch (err) {
        console.warn(`   ⚠️ [${this.name}] Could not fetch history for thinker:`, err.message);
      }

      // ========== THINKER FIELD ROUTING ==========
      // Route fields into blocking (talker waits) vs background (fire-and-forget).
      // Hybrid fields start as blocking until they have a value, then become background.
      const prevState = await this.getContext(`${this.name}_state`, true) || {};
      // Strip failure artifacts from previous state
      delete prevState.approach;
      delete prevState.rawTextAdvice;
      delete prevState.fallback;
      delete prevState.error;

      // All fields → blocking (hybrid + fieldsToCollect always treated as blocking)
      const blockingFields = [
        ...this.thinkerFieldsBlocking,
        ...this.thinkerFieldsHybrid,
      ];
      for (const f of this.fieldsToCollect) {
        blockingFields.push(`${f.name}${f.description ? ` (${f.description})` : ''}`);
      }
      const backgroundFields = [...this.thinkerFieldsBackground];

      // ========== BUILD PROMPTS ==========
      const outputRules = `\nReturn valid JSON only — no prose, no markdown, no explanation.\nDo not extract from ASSISTANT messages — those are your own agent's words, not user data.\nDo not return null or false — just omit the field.\nAll string values: short phrase, never full sentences.`;

      // Field list is ADDITIONAL — append to whatever the prompt already asks for, don't override it
      const buildFullThinkerPrompt = (fields) => {
        const fieldInstruction = fields.length > 0
          ? `\n\nIn addition to the fields defined in the prompt above, also extract these if the USER mentioned them (only when changed): ${fields.join(', ')}.`
          : '';
        return `${this.thinkingPrompt}\n\n## Context\n${contextStr}${fieldInstruction}${outputRules}`;
      };

      const blockingPrompt = buildFullThinkerPrompt(blockingFields);
      const backgroundPrompt = backgroundFields.length > 0 ? buildFullThinkerPrompt(backgroundFields) : null;

      console.log(`\n========== 🧠 [${this.name}] THINKER BLOCKING PROMPT ==========\n${blockingPrompt}\n========== END PROMPT ==========\n`);

      // Add "return JSON" as last user message in history to anchor JSON mode
      const thinkerHistory = [
        ...historyMessages,
        { role: 'user', content: 'Analyze the conversation and return JSON.' }
      ];

      let thinkingAdvice = { fallback: true };
      const primaryThinkingModel = this.thinkingModel || 'claude-sonnet-4-6';
      let thinkerModelUsed = primaryThinkingModel;
      let thinkerFallbackUsed = false;
      const thinkerKB = params.resolvedThinkerKB || null;
      const _usageMeta = { agentName: this._agentName, crewMember: this.name, conversationId: this._externalConversationId, userId: this._userId };

      try {
        console.log(`   🧠 [${this.name}] Thinker: ${blockingFields.length} blocking, ${backgroundFields.length} background, history: ${thinkerHistory.length} msgs`);

        const blockingStart = Date.now();

        // BLOCKING CALL — talker waits for this
        const blockingPromise = thinkingAdvisor.think(
          { thinkingPrompt: blockingPrompt, context: null, historyMessages: thinkerHistory },
          { model: primaryThinkingModel, knowledgeBase: thinkerKB, processLabel: 'thinker-blocking', ..._usageMeta }
        );

        // BACKGROUND CALL — fire and forget, results accumulate per conversation
        const convId = this._externalConversationId || 'unknown';
        if (backgroundPrompt) {
          thinkingAdvisor.think(
            { thinkingPrompt: backgroundPrompt, context: null, historyMessages: thinkerHistory },
            { model: primaryThinkingModel, knowledgeBase: thinkerKB, processLabel: 'thinker-background', ..._usageMeta }
          ).then(result => {
            if (result && !result.fallback && !result.error) {
              if (!this._backgroundFieldsByConv[convId]) this._backgroundFieldsByConv[convId] = {};
              this._backgroundFieldsByConv[convId] = { ...this._backgroundFieldsByConv[convId], ...result };
              // Also persist to DB for cross-restart survival
              this.writeContext(`${this.name}_state`, { ...prevState, ...this._backgroundFieldsByConv[convId] }, true)
                .catch(err => console.warn(`   ⚠️ [${this.name}] Background state persist failed: ${err.message}`));
              const keys = Object.keys(result).filter(k => !k.startsWith('_'));
              console.log(`   🧠 [${this.name}] Background completed: ${keys.join(', ') || '(none)'}`);
            }
          }).catch(err => {
            console.warn(`   ⚠️ [${this.name}] Background thinker failed: ${err.message}`);
          });
        }

        // Wait ONLY for the blocking call
        const blockingResult = await blockingPromise;
        const blockingElapsed = Date.now() - blockingStart;

        // Strip fallback from blocking result
        const cleanBlocking = (blockingResult?.fallback || blockingResult?.error) ? {} : blockingResult;

        // Merge: prevState + accumulated background + blocking (blocking wins)
        const bgFields = this._backgroundFieldsByConv[convId] || {};
        thinkingAdvice = { ...prevState, ...bgFields, ...cleanBlocking };

        const blockingKeys = Object.keys(cleanBlocking).filter(k => !k.startsWith('_'));
        console.log(`   🧠 [${this.name}] Blocking returned: ${blockingKeys.join(', ') || '(none)'} (${blockingElapsed}ms)`);
        const mergedKeys = Object.keys(thinkingAdvice).filter(k => !k.startsWith('_'));
        console.log(`   🧠 [${this.name}] Merged total: ${mergedKeys.length} fields`);
      } catch (err) {
        const isRetryable = _isThinkerRetryable(err);
        const fallbackModel = this.thinkingFallbackModel || 'gpt-4o';
        if (isRetryable && fallbackModel !== primaryThinkingModel) {
          console.warn(`   ⚠️ [${this.name}] Thinker primary model "${primaryThinkingModel}" failed (${err.status || err.message}). Retrying with fallback: "${fallbackModel}"`);
          try {
            thinkingAdvice = await thinkingAdvisor.think(
              { thinkingPrompt: strategyPrompt, context: null, historyMessages: thinkerHistory },
              { model: fallbackModel, ..._usageMeta }
            );
            thinkerModelUsed = fallbackModel;
            thinkerFallbackUsed = true;
            console.log(`   ✅ [${this.name}] Thinker fallback "${fallbackModel}" succeeded`);
          } catch (fallbackErr) {
            console.error(`   ❌ [${this.name}] Thinker fallback also failed:`, fallbackErr.message);
          }
        } else {
          console.error(`   ❌ [${this.name}] Thinker error:`, err.message);
        }
      }

      if (thinkingAdvice.fallback || thinkingAdvice.error) {
        if (thinkingAdvice.rawTextAdvice) {
          // Thinker returned text instead of JSON — pass it as guidance to the talker
          thinkingAdvice = {
            _thinkingDescription: thinkingAdvice._thinkingDescription || 'Analysis complete (raw text)',
            approach: thinkingAdvice.rawTextAdvice
          };
        } else {
          thinkingAdvice = {
            _thinkingDescription: 'Analysis complete (fallback)',
            approach: 'Respond naturally to the user message'
          };
        }
      }

      // Annotate which model the thinker actually used (for debug panel)
      thinkingAdvice._thinkerModelUsed = thinkerModelUsed;
      if (thinkerFallbackUsed) thinkingAdvice._thinkerFallbackUsed = true;

      // Stash on the instance so the dispatcher can read it directly after
      // _streamCrew completes — avoids round-tripping through DB context
      // namespaces and avoids name-mapping bugs.
      this._lastThinkerAdvice = thinkingAdvice;

      context.thinkingAdvice = thinkingAdvice;

      // Auto-persist full thinker output to {crewName}_state context
      try {
        await this.writeContext(`${this.name}_state`, thinkingAdvice, true);
      } catch (err) {
        console.error(`   ⚠️ [${this.name}] Failed to auto-persist thinker state:`, err.message);
      }

      await this.onThinkingComplete(thinkingAdvice, params);
    }

    // Merge additional context from domain crews
    const extra = await this.getAdditionalContext(params);
    Object.assign(context, extra);

    return context;
  }

  /**
   * Determine if transition to another crew member should occur
   * Called after each LLM response
   *
   * @param {Object} params - Transition check parameters
   * @param {string} params.message - User's message
   * @param {string} params.response - LLM's response
   * @param {Object} params.conversation - Conversation data
   * @param {Object} params.collectedData - Collected fields data
   * @returns {Object|null} - { targetCrew: string, reason: string } or null for no transition
   */
  async checkTransition(params) {
    // Default: no transition
    return null;
  }

  /**
   * Pre-process user message before sending to LLM
   * Override for custom preprocessing
   *
   * @param {string} message - User's message
   * @param {Object} context - Current context
   * @returns {string} - Processed message
   */
  async preProcess(message, context) {
    return message;
  }

  /**
   * Post-process LLM response before sending to user
   * Override for custom postprocessing
   *
   * @param {string} response - LLM's response
   * @param {Object} context - Current context
   * @returns {string} - Processed response
   */
  async postProcess(response, context) {
    return response;
  }

  /**
   * Determine if a transfer should occur BEFORE the crew response is sent.
   * Called after the fields extractor completes, while crew response is buffered.
   * If returns true, the buffered crew response is discarded and the conversation
   * transitions to the crew member specified by this.transitionTo.
   *
   * @param {Object} collectedFields - All collected fields for this conversation
   * @returns {Promise<boolean>} - true to transfer (using this.transitionTo), false to continue
   */
  async preMessageTransfer(collectedFields) {
    return false;
  }

  /**
   * Determine if a transfer should occur AFTER buildContext completes but BEFORE the talker responds.
   * Only relevant for thinker crews (usesThinker=true). Called with the context returned by buildContext.
   * If returns true, the talker is skipped and the conversation transitions immediately.
   *
   * @param {Object} context - The context object returned by buildContext (includes thinkingAdvice)
   * @returns {Promise<boolean>} - true to transfer (using this.transitionTo), false to continue
   */
  async postThinkingTransfer(context) {
    return false;
  }

  /**
   * Determine if a transfer should occur AFTER the crew response is sent.
   * Called after the crew response has been fully streamed to the client.
   * If returns true, the conversation transitions to this.transitionTo for the next message.
   *
   * @param {Object} collectedFields - All collected fields for this conversation
   * @returns {Promise<boolean>} - true to transfer (using this.transitionTo), false to stay
   */
  async postMessageTransfer(collectedFields) {
    return false;
  }

  /**
   * Generate a prompt instruction block for UI elements based on field configs.
   * Reads `ui` property from fieldsToCollect. Supports any ui.type (buttons, chips, checkbox, etc.).
   *
   * @returns {string|null} - Instruction block to append to the talker prompt, or null if no UI fields
   */
  getUIElementsInstruction() {
    const uiFields = this.fieldsToCollect.filter(f => f.ui);
    if (uiFields.length === 0) return null;

    const lines = uiFields.map(f => {
      const type = f.ui.type || 'buttons';
      if (f.ui.options) {
        const labels = f.ui.options.map(o => o.label).join(' | ');
        return `When asking about "${f.name}", append exactly: [${type}: ${labels}]`;
      }
      if (f.ui.label) {
        return `When asking about "${f.name}", append exactly: [${type}: ${f.ui.label}]`;
      }
      if (f.ui.guidance) {
        return `When asking about "${f.name}", append: [${type}: ${f.ui.guidance}]`;
      }
      return null;
    }).filter(Boolean);

    if (lines.length === 0) return null;

    return `## UI Elements
${lines.join('\n')}
Only append the markup when you are directly asking about that field. Do not include it in any other message.`;
  }

  /**
   * Get tool definitions formatted for the LLM provider
   *
   * @returns {Array} - Tool schemas
   */
  getToolSchemas() {
    return this.tools.map(tool => ({
      type: 'function',
      name: `call_${tool.name}`,
      description: tool.description || '',
      parameters: tool.parameters || { type: 'object', properties: {} }
    }));
  }

  /**
   * Serialize crew member for API responses
   *
   * @returns {Object} - JSON representation
   */
  toJSON() {
    return {
      name: this.name,
      displayName: this.displayName,
      description: this.description,
      isDefault: this.isDefault,
      model: this.model,
      collectFields: this.collectFields,
      fieldsToCollect: this.fieldsToCollect,
      extractionMode: this.extractionMode,
      transitionTo: this.transitionTo,
      oneShot: this.oneShot,
      toolCount: this.tools.length,
      hasKnowledgeBase: this.knowledgeBase?.enabled || false,
      knowledgeBase: this.knowledgeBase ? {
        enabled: this.knowledgeBase.enabled || false,
        sources: this.knowledgeBase.sources || [],
      } : null,
      hasTransitionPrompt: !!this.transitionSystemPrompt,
      persona: this.persona || null,
      source: this.source || 'file',
      usesThinker: this.usesThinker || false,
      thinkingPrompt: this.thinkingPrompt || null,
      thinkingModel: this.thinkingModel || null,
      thinkingFallbackModel: this.thinkingFallbackModel || 'gpt-4o',
      fallbackModel: this.fallbackModel || 'gpt-4o',
    };
  }
}

module.exports = CrewMember;
