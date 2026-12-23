const { OpenAI } = require('openai');
const functionRegistry = require('./function-registry');
const conversationService = require('./conversation.service');
const providerConfigService = require('./provider-config.service');
const webSearchLib = require('./webSearch');
const modelRoute = require('./modelRoute');
const providerRefusal = require('./providerRefusal');

// Some tool handlers (BI crews' fetch_*_data — see table-format.service.js)
// attach a `_fullData` field carrying the COMPLETE row set purely so server.js
// can build the data_table popup/export step from the SAME raw result object.
// That field must never reach the model itself: a large result (thousands of
// rows) serialized into the tool output overflows the model's context and
// causes the call to fail outright. Strip it right before stringifying for
// the API; the unstripped object is still yielded as-is for the SSE consumer.
/** Agent display name ("ZolStock") -> per-customer key scope ("zolstock").
 *  Matches the ENV_FALLBACKS naming in provider-config.service.js exactly. */
function normalizeScope(agentName) {
  return agentName ? String(agentName).toLowerCase().replace(/[^a-z0-9]/g, '') : null;
}

function stripInternalFields(result) {
  // Every underscore-prefixed top-level key is internal by contract: _fullData
  // (the untruncated table for the data viewer) and _chatAction (the module
  // action envelope for the chat card) ride the raw function_result event to
  // the SSE layer but never enter the model's context.
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const keys = Object.keys(result);
  if (!keys.some(k => k.startsWith('_'))) return result;
  const rest = {};
  for (const k of keys) { if (!k.startsWith('_')) rest[k] = result[k]; }
  return rest;
}

/**
 * OpenAI service using Responses API with Prompt ID
 * Migrated from Assistants API (deprecated August 2026)
 * Using Responses API with stored prompts for configuration and versioning
 *
 * Function call handling:
 * - Detects function_call in response output
 * - Uses function-registry to execute functions (provider-agnostic)
 * - Supports both regular and streaming responses
 */
class OpenAIService {
  constructor() {
    this._client = null;
    this._clientApiKey = null;

    // You can configure these in .env if needed
    this.model = process.env.OPENAI_MODEL || 'gpt-4';
    this.promptId = process.env.OPENAI_PROMPT_ID || null;

    // Store OpenAI conversation objects: conversationId -> OpenAI conversation ID
    this.conversations = new Map();

    // Reference to function registry for executing function calls
    this.functionRegistry = functionRegistry;
  }

  /** Legacy single-client accessor — the shared key only, used by the older
   *  Assistants-API-style methods below that are not customer-scoped. */
  get client() {
    const currentKey = providerConfigService.getCached('openai_api_key') || process.env.OPENAI_API_KEY;
    if (currentKey !== this._clientApiKey || !this._client) {
      this._clientApiKey = currentKey;
      this._client = new OpenAI({ apiKey: currentKey });
    }
    return this._client;
  }

  /**
   * Resolve the OpenAI client for this call, keyed by the resolved API key
   * (not `agentName`, so the shared key and any per-customer key each get
   * their own SDK instance rather than thrashing one cached client).
   * `agentName`, when given and a `<scope>_openai_api_key` is configured for
   * it, uses that customer's own key ("Talking module", task #61) —
   * otherwise the shared key, byte-identical to before this existed.
   */
  _clientFor(agentName) {
    const scope = normalizeScope(agentName);
    const apiKey = providerConfigService.getScopedCached('openai_api_key', scope) || process.env.OPENAI_API_KEY;
    if (!this._scopedClients) this._scopedClients = new Map();
    let client = this._scopedClients.get(apiKey);
    if (!client) {
      client = new OpenAI({ apiKey });
      this._scopedClients.set(apiKey, client);
    }
    return client;
  }

  /**
   * The client for one call on a model route (#984). Direct → `_clientFor`,
   * exactly as before. Vertex → the OpenAI SDK pointed at Vertex AI's
   * OpenAI endpoint (Responses API) with a Google access token as the
   * bearer — fetched per call (google-auth-library caches and refreshes
   * it), so an hour-old token is never used. Never a direct client.
   */
  async _clientForRoute(agentName, route) {
    if (!modelRoute.isVertex(route)) return this._clientFor(agentName);
    return this._vertexClient();
  }

  async _vertexClient() {
    const { projectId } = modelRoute.vertexConfig();
    const token = await modelRoute.googleAccessToken();
    const baseURL = modelRoute.openaiBaseURL(projectId);
    if (!this._vertexClients) this._vertexClients = new Map();
    const key = `${baseURL}|${token}`;
    let client = this._vertexClients.get(key);
    if (!client) {
      // A new token = a new client; drop the old ones (one live token at a time).
      for (const k of this._vertexClients.keys()) if (k.startsWith(`${baseURL}|`)) this._vertexClients.delete(k);
      // organization / project null ON PURPOSE: the SDK otherwise sends
      // OPENAI_ORG_ID / OPENAI_PROJECT_ID from the environment to Google.
      client = new OpenAI({ apiKey: token, baseURL, organization: null, project: null });
      this._vertexClients.set(key, client);
    }
    return client;
  }

  /**
   * Vertex (#984) has the Responses API but no hosted tools: no web search,
   * no file search / vector stores. A Vertex call that needs one fails
   * loudly before anything is sent.
   */
  _assertVertexRequest({ webSearch, knowledgeBase }) {
    if (webSearch) throw modelRoute.unsupported('Web search on an OpenAI model');
    const storeIds = knowledgeBase?.storeIds?.length > 0
      ? knowledgeBase.storeIds
      : (knowledgeBase?.storeId ? [knowledgeBase.storeId] : []);
    if (knowledgeBase?.enabled && storeIds.length > 0) {
      throw modelRoute.unsupported('OpenAI file search (vector stores)');
    }
  }

  /**
   * Build tools array including registered functions
   * @param {boolean} useKnowledgeBase - Whether to include file_search
   * @param {string} vectorStoreId - Vector store ID for file_search
   * @returns {Array} - Tools array for OpenAI API
   */
  buildToolsArray(useKnowledgeBase, vectorStoreId) {
    const tools = [];

    // Add file_search if needed
    if (useKnowledgeBase && vectorStoreId) {
      tools.push({
        type: 'file_search',
        vector_store_ids: [vectorStoreId]
      });
    }

    // Add registered functions as tools
    // Function names use snake_case format: report_symptom -> call_report_symptom
    // Responses API format: { type: 'function', name: '...', description: '...', parameters: {...} }
    const functionSchemas = this.functionRegistry.getSchemas();
    for (const schema of functionSchemas) {
      tools.push({
        type: 'function',
        name: `call_${schema.name}`,
        description: schema.description || '',
        parameters: schema.parameters || { type: 'object', properties: {} }
      });
    }

    return tools;
  }

  /**
   * Handle function call from OpenAI response
   * @param {Object} functionCall - The function call object from OpenAI
   * @returns {Promise<Object>} - Result of function execution
   */
  async handleFunctionCall(functionCall) {
    const { name, arguments: argsString } = functionCall;

    // Parse arguments from JSON string
    let params = {};
    try {
      params = JSON.parse(argsString || '{}');
    } catch (e) {
      console.error(`❌ Failed to parse function arguments: ${argsString}`);
      throw new Error(`Invalid function arguments: ${e.message}`);
    }

    // Execute via function registry (provider-agnostic)
    return this.functionRegistry.execute(name, params);
  }

  /**
   * Get or create OpenAI conversation object
   * @param {string} conversationId - Unique conversation identifier
   * @returns {Promise<string>} - OpenAI conversation ID
   */
  async getOrCreateConversation(conversationId) {
    // Check if we already have this conversation
    let openaiConversationId = this.conversations.get(conversationId);

    if (!openaiConversationId) {
      // Create a new conversation object in OpenAI
      const conversation = await this.client.conversations.create();
      openaiConversationId = conversation.id;
      this.conversations.set(conversationId, openaiConversationId);
      console.log(`✅ Created new OpenAI conversation: ${openaiConversationId}`);
    }

    return openaiConversationId;
  }

  /**
   * Send a message and get a response using Responses API with Conversation object
   * Handles function calls automatically - will execute functions and continue conversation
   * @param {string} message - The user message
   * @param {string} conversationId - Unique conversation identifier
   * @param {Object} agentConfig - Agent configuration (promptId, vectorStoreId, etc.)
   * @returns {Promise<Object>} - Object with reply text and any function call results
   */
  async sendMessage(message, conversationId, agentConfig = {}) {
    try {
      // Get or create OpenAI conversation
      const openaiConversationId = await this.getOrCreateConversation(conversationId);

      // Use agent-specific config or fallback to defaults
      const promptId = agentConfig.promptId || this.promptId;
      const promptVersion = agentConfig.promptVersion || '1';
      const vectorStoreId = agentConfig.vectorStoreId || 'vs_695e750fc75481918e3d76851ce30cae';
      const useKnowledgeBase = agentConfig.useKnowledgeBase !== false;

      // Build tools array including registered functions
      const tools = this.buildToolsArray(useKnowledgeBase, vectorStoreId);

      // Track function call results
      const functionResults = [];

      // Loop to handle multiple function calls (tool use loop)
      let currentInput = [{
        role: 'user',
        content: [{
          type: 'input_text',
          text: message
        }]
      }];

      let finalReply = '';
      let maxIterations = 10; // Prevent infinite loops

      while (maxIterations > 0) {
        maxIterations--;

        // Create response with conversation object for automatic state management
        const response = await this.client.responses.create({
          prompt: {
            id: promptId,
            version: promptVersion
          },
          conversation: openaiConversationId,
          input: currentInput,
          text: {
            format: {
              type: 'text'
            }
          },
          reasoning: {},
          tools: tools,
          max_output_tokens: 2048,
          store: true,
          include: ['web_search_call.action.sources']
        });

        // Check for function calls in output
        const functionCallItems = response.output.filter(
          item => item.type === 'function_call'
        );

        if (functionCallItems.length > 0) {
          // Process all function calls
          const toolResults = [];

          for (const funcItem of functionCallItems) {
            try {
              const result = await this.handleFunctionCall({
                name: funcItem.name,
                arguments: funcItem.arguments
              });

              functionResults.push({
                name: funcItem.name,
                params: JSON.parse(funcItem.arguments || '{}'),
                result
              });

              toolResults.push({
                type: 'function_call_output',
                call_id: funcItem.call_id,
                output: JSON.stringify(stripInternalFields(result))
              });
            } catch (error) {
              console.error(`❌ Function call failed: ${funcItem.name}`, error.message);

              toolResults.push({
                type: 'function_call_output',
                call_id: funcItem.call_id,
                output: JSON.stringify({ error: error.message })
              });
            }
          }

          // Continue conversation with function results
          currentInput = toolResults;
        } else {
          // No function calls - extract final reply
          const outputItem = response.output.find(
            item => item.role === 'assistant' && item.type === 'message'
          );
          finalReply = outputItem?.content.find(c => c.type === 'output_text')?.text || '';
          break;
        }
      }

      // Return structured response
      return {
        reply: finalReply,
        functionCalls: functionResults
      };
    } catch (error) {
      console.error('❌ OpenAI Service Error:', error.message);
      throw new Error(`Failed to get response: ${error.message}`);
    }
  }

  /**
   * Send a message and get a streaming response using Conversation object
   * Handles function calls automatically - yields special events for function calls
   * @param {string} message - The user message
   * @param {string} conversationId - Unique conversation identifier
   * @param {boolean} useKnowledgeBase - Whether to use file_search tool
   * @param {Object} agentConfig - Agent configuration (promptId, vectorStoreId, etc.)
   * @returns {AsyncGenerator} - Stream of text chunks or function call events
   *   Yields: { type: 'text', content: string } for text
   *           { type: 'function_call', name: string, params: object } for function calls
   *           { type: 'function_result', name: string, result: any } for function results
   */
  async *sendMessageStream(message, conversationId, useKnowledgeBase = true, agentConfig = {}) {
    try {
      // Get or create OpenAI conversation
      const openaiConversationId = await this.getOrCreateConversation(conversationId);

      // Use agent-specific config or fallback to defaults
      const promptId = agentConfig.promptId || this.promptId;
      const promptVersion = agentConfig.promptVersion || '1';
      const vectorStoreId = agentConfig.vectorStoreId || 'vs_695e750fc75481918e3d76851ce30cae';

      // Build tools array including registered functions
      const tools = this.buildToolsArray(useKnowledgeBase, vectorStoreId);
      console.log(tools);

      let maxIterations = 10; // Prevent infinite loops
      let currentInput = [{
        role: 'user',
        content: [{
          type: 'input_text',
          text: message
        }]
      }];

      while (maxIterations > 0) {
        maxIterations--;

        // Use Responses API with stored prompt and conversation object
        const stream = await this.client.responses.create({
          prompt: {
            id: promptId,
            version: promptVersion
          },
          conversation: openaiConversationId,
          input: currentInput,
          text: {
            format: {
              type: 'text'
            }
          },
          reasoning: {},
          tools: tools,
          max_output_tokens: 2048,
          store: true,
          include: ['web_search_call.action.sources'],
          stream: true
        });

        let fullReply = '';
        const pendingFunctionCalls = [];
        let currentFunctionCall = null;

        // Yield each chunk as it arrives
        for await (const chunk of stream) {
          // Handle text delta events
          if (chunk.type === 'response.output_text.delta') {
            const delta = chunk.delta;
            if (delta) {
              fullReply += delta;
              yield delta; // Keep backward compatible - just yield string for text
            }
          }

          // Handle function call events
          if (chunk.type === 'response.function_call_arguments.start') {
            currentFunctionCall = {
              name: chunk.name,
              call_id: chunk.call_id,
              arguments: ''
            };
          }

          if (chunk.type === 'response.function_call_arguments.delta' && currentFunctionCall) {
            currentFunctionCall.arguments += chunk.delta || '';
          }

          if (chunk.type === 'response.function_call_arguments.done' && currentFunctionCall) {
            pendingFunctionCalls.push({ ...currentFunctionCall });
            currentFunctionCall = null;
          }

          // Alternative: handle complete function_call in output
          if (chunk.type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
            pendingFunctionCalls.push({
              name: chunk.item.name,
              call_id: chunk.item.call_id,
              arguments: chunk.item.arguments
            });
          }
        }

        // If we have function calls, execute them and continue
        if (pendingFunctionCalls.length > 0) {
          const toolResults = [];

          for (const funcCall of pendingFunctionCalls) {
            // Yield function call event
            const params = JSON.parse(funcCall.arguments || '{}');
            yield {
              type: 'function_call',
              name: funcCall.name,
              params
            };

            try {
              const result = await this.handleFunctionCall({
                name: funcCall.name,
                arguments: funcCall.arguments
              });

              // Yield function result event
              yield {
                type: 'function_result',
                name: funcCall.name,
                result
              };

              toolResults.push({
                type: 'function_call_output',
                call_id: funcCall.call_id,
                output: JSON.stringify(stripInternalFields(result))
              });
            } catch (error) {
              console.error(`❌ Function call failed: ${funcCall.name}`, error.message);

              yield {
                type: 'function_error',
                name: funcCall.name,
                error: error.message
              };

              toolResults.push({
                type: 'function_call_output',
                call_id: funcCall.call_id,
                output: JSON.stringify({ error: error.message })
              });
            }
          }

          // Continue conversation with function results
          currentInput = toolResults;
        } else {
          // No function calls - we're done
          console.log(`✅ Streaming complete. Total reply length: ${fullReply.length}`);
          break;
        }
      }
    } catch (error) {
      console.error('❌ OpenAI Streaming Error:', error.message);
      console.error('Error details:', error);
      throw new Error(`Failed to stream response: ${error.message}`);
    }
  }

  /**
   * Send a message with inline prompt text (for crew members)
   * Uses instructions parameter instead of stored prompt ID
   *
   * @param {string} message - The user message
   * @param {string} conversationId - Unique conversation identifier
   * @param {Object} config - Configuration object
   * @param {string} config.prompt - The prompt/instructions text
   * @param {string} config.model - Model to use (optional, defaults to gpt-4)
   * @param {number} config.maxTokens - Max tokens (optional, defaults to 2048)
   * @param {Array} config.tools - Tools array for OpenAI (optional)
   * @param {boolean} config.useKnowledgeBase - Whether to include file_search
   * @param {string} config.vectorStoreId - Vector store ID for file_search
   * @param {Object} config.context - Additional context to inject into prompt
   * @returns {AsyncGenerator} - Stream of text chunks or function call events
   */
  async *sendMessageStreamWithPrompt(message, conversationId, config = {}) {
    const _streamStart = Date.now();
    try {
      // Extract config
      const {
        prompt: fullInstructions = '',
        model = this.model,
        maxTokens = 2048,
        tools: crewTools = [],
        toolHandlers = {},
        knowledgeBase = null,
        temperature,
        topK,
        // Per-customer key routing (task #61) — see _clientFor.
        agentName,
        // Web search switch (task #967) — normalized settings
        // { allowedDomains, maxSearches } from services/webSearch.js, or null.
        webSearch = null,
        // Model route (#984): 'vertex' = this call goes through Vertex AI.
        modelRoute: route,
      } = config;
      const vertex = modelRoute.isVertex(route);
      if (vertex) this._assertVertexRequest({ webSearch, knowledgeBase });

      // Build tools array
      const tools = [];
      if (webSearch) tools.push(webSearchLib.openaiTool(webSearch));

      // Resolve knowledge base: storeIds array (new) or storeId (legacy fallback)
      const storeIds = knowledgeBase?.storeIds?.length > 0
        ? knowledgeBase.storeIds
        : (knowledgeBase?.storeId ? [knowledgeBase.storeId] : []);

      if (knowledgeBase?.enabled && storeIds.length > 0) {
        tools.push({
          type: 'file_search',
          vector_store_ids: storeIds
        });
      }

      // Add crew-specific tools (crew members define their own tools)
      // No global function registry injection - crew tools are self-contained
      if (crewTools && crewTools.length > 0) {
        tools.push(...crewTools);
      }

      // Conversation history.
      //
      // V2 (builder) path: the caller pre-loads history per the addon's
      //   context.history config (none / last_n / full) and passes it
      //   in `config.historyMessages` as [{ role, content }]. Trust
      //   that shape — re-fetching would override the V2 history mode
      //   (and would fail anyway, because conversation.service looks
      //   up by externalId, while V2 passes a numeric id).
      //
      // V1 path: no historyMessages provided → keep the legacy
      //   "fetch the last 50 messages" behavior.
      let historyMessages = [];
      if (Array.isArray(config.historyMessages)) {
        historyMessages = config.historyMessages.map(m => ({
          role: m.role,
          content: [{
            type: m.role === 'assistant' ? 'output_text' : 'input_text',
            text: m.role === 'assistant' ? conversationService.stripUIMarkup(m.content) : m.content,
          }],
        }));
      } else {
        try {
          const history = await conversationService.getConversationHistory(conversationId, 50);
          if (history.length > 0 && history[history.length - 1].role === 'user') {
            history.pop();
          }
          historyMessages = history.map(m => ({
            role: m.role,
            content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.role === 'assistant' ? conversationService.stripUIMarkup(m.content) : m.content }]
          }));
        } catch (err) {
          console.warn('⚠️ Could not load conversation history from DB:', err.message);
        }
      }

      // Build input: history + current message
      const currentUserMessage = {
        role: 'user',
        content: [{ type: 'input_text', text: message }]
      };

      // Inject transition system prompt if this is a new crew transition
      // This signals to the model that the context has changed and it should follow new instructions
      if (config.transitionSystemPrompt && config.isNewCrewTransition) {
        historyMessages.push({
          role: 'developer',
          content: [{ type: 'input_text', text: config.transitionSystemPrompt }]
        });
        console.log(`🔄 Injected transition system prompt (${config.transitionSystemPrompt.length} chars) as developer message`);
      }


      console.log(`🤖 Crew streaming with inline prompt (${fullInstructions.length} chars), ${tools.length} tools, ${historyMessages.length} history messages`);

      let maxIterations = 10;
      // Web search (#967): the permission rule again as the LAST instruction
      // before the user message — gpt-5.6-terra ignored it in `instructions`
      // alone (staging, 2026-11-10). See services/webSearch.js.
      let currentInput = webSearch
        ? [...historyMessages, webSearchLib.openaiRuleItem(), currentUserMessage]
        : [...historyMessages, currentUserMessage];

      // Accumulated ACROSS every iteration of the tool loop, not reset per
      // iteration — a turn that calls a tool (every BI chat agent's single
      // crew always does) used to log only the FINAL iteration's usage,
      // silently dropping the tokens spent on the call that decided to
      // invoke the tool in the first place (#62).
      let oaiInputTokens = 0;
      let oaiOutputTokens = 0;
      let oaiReasoningTokens = null;
      // Web search (#967): searches billed this turn + the pages the answer cites.
      let webSearchCount = 0;
      const webCitations = [];

      while (maxIterations > 0) {
        maxIterations--;

        // Use Responses API with inline instructions - stateless (no conversation object)
        const request = {
          model: vertex ? modelRoute.vertexModelId(model) : model,
          instructions: fullInstructions,
          input: currentInput,
          text: {
            format: {
              type: 'text'
            }
          },
          reasoning: {},
          tools: tools.length > 0 ? tools : undefined,
          max_output_tokens: maxTokens,
          temperature: temperature != null ? temperature : undefined,
          top_p: topK != null ? topK : undefined,
          store: false,
          include: webSearch
            ? ['file_search_call.results', 'web_search_call.action.sources']
            : ['file_search_call.results'],
          ...(webSearch ? { max_tool_calls: webSearch.maxSearches } : {}),
          stream: true
        };
        // Vertex (#984): no hosted file search there, so don't ask for its results.
        if (vertex) delete request.include;
        const client = await this._clientForRoute(agentName, route);
        let stream;
        try {
          stream = await client.responses.create(request);
        } catch (err) {
          // Reasoning-family models (gpt-5*, o*) reject sampling params
          // outright with a 400. A caller pinning temperature (Smart Tune
          // pins 0 for determinism) must not kill the turn on such a model —
          // strip the rejected knobs and retry once. Capability by attempt,
          // not by a model-name list that rots.
          const msg = String(err?.message || '');
          if (err?.status === 400 && /'(temperature|top_p)' is not supported/.test(msg)
              && (request.temperature !== undefined || request.top_p !== undefined)) {
            console.warn(`⚠️ ${model} rejects sampling params — retrying without them (${msg.slice(0, 90)})`);
            delete request.temperature;
            delete request.top_p;
            stream = await client.responses.create(request);
          } else {
            throw err;
          }
        }

        let fullReply = '';
        const pendingFunctionCalls = [];
        let currentFunctionCall = null;

        // Yield each chunk as it arrives
        for await (const chunk of stream) {
          // Track usage from completed response — added to the running total
          // (see declaration above the while loop), not overwritten, so a
          // multi-iteration tool turn keeps every leg's tokens.
          if (chunk.type === 'response.completed' && chunk.response?.usage) {
            const u = chunk.response.usage;
            oaiInputTokens += u.input_tokens || 0;
            oaiOutputTokens += u.output_tokens || 0;
            // Reasoning models bill internal "thinking" inside output_tokens
            // without ever emitting it as text. Capturing the split makes an
            // empty-but-billed reply self-explanatory in the run log (#809).
            const rt = u.output_tokens_details && u.output_tokens_details.reasoning_tokens;
            if (typeof rt === 'number') oaiReasoningTokens = (oaiReasoningTokens || 0) + rt;
          }

          // Handle error events from OpenAI stream
          if (chunk.type === 'error') {
            console.error(`❌ OpenAI stream error event:`, JSON.stringify(chunk));
            const streamErr = new Error(`OpenAI stream error: ${chunk.message || JSON.stringify(chunk)}`);
            // A policy refusal sent as a stream event (services/providerRefusal.js).
            const refusal = providerRefusal.fromError({ code: chunk.code, message: chunk.message }, 'openai');
            if (refusal) streamErr.refusal = refusal;
            throw streamErr;
          }

          // Handle text delta events
          if (chunk.type === 'response.output_text.delta') {
            const delta = chunk.delta;
            if (delta) {
              fullReply += delta;
              yield delta;
            }
          }

          // Handle function call events
          if (chunk.type === 'response.function_call_arguments.start') {
            currentFunctionCall = {
              name: chunk.name,
              call_id: chunk.call_id,
              arguments: ''
            };
          }

          if (chunk.type === 'response.function_call_arguments.delta' && currentFunctionCall) {
            currentFunctionCall.arguments += chunk.delta || '';
          }

          if (chunk.type === 'response.function_call_arguments.done' && currentFunctionCall) {
            pendingFunctionCalls.push({ ...currentFunctionCall });
            currentFunctionCall = null;
          }

          // output_item.done is the reliable completion event for function calls
          // deduplicate by call_id to avoid double-execution if both events fire
          if (chunk.type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
            const alreadyAdded = pendingFunctionCalls.some(f => f.call_id === chunk.item.call_id);
            if (!alreadyAdded) {
              pendingFunctionCalls.push({
                name: chunk.item.name,
                call_id: chunk.item.call_id,
                arguments: chunk.item.arguments
              });
            }
          }

          // Web search (#967): one event when a search starts (no query yet —
          // OpenAI only reports it when the call is done), one when it is done.
          if (chunk.item?.type === 'web_search_call'
              && (chunk.type === 'response.output_item.added' || chunk.type === 'response.output_item.done')) {
            const phase = chunk.type === 'response.output_item.added' ? 'started' : 'done';
            if (phase === 'done') webSearchCount += 1;
            yield webSearchLib.fromOpenAIItem(chunk.item, phase);
          }
          if (chunk.type === 'response.output_text.annotation.added' && chunk.annotation?.type === 'url_citation') {
            webSearchLib.addCitations(webCitations, [chunk.annotation]);
          }

          // Handle file_search_call results - yield file names found in KB
          if (chunk.type === 'response.output_item.done' && chunk.item?.type === 'file_search_call') {
            const results = chunk.item.results || [];
            console.log(`🔍 file_search_call done: ${results.length} results, scores: ${results.map(r => r.score).join(', ')}`);
            const files = results
              .filter(r => r.score == null || r.score > 0.1)
              .map(r => ({
                name: r.file_name || r.filename || r.file_id || 'Unknown',
                score: r.score
              }));

            if (files.length > 0) {
              yield { type: 'file_search_results', files: files.slice(0, 8) };
            } else if (results.length > 0) {
              // results exist but all filtered — yield anyway
              yield {
                type: 'file_search_results',
                files: results.slice(0, 8).map(r => ({
                  name: r.file_name || r.filename || r.file_id || 'Unknown',
                  score: r.score
                }))
              };
            }
          }
        }

        // Handle function calls
        if (pendingFunctionCalls.length > 0) {
          // In stateless mode, we need to append function_call + function_call_output to the input
          // so OpenAI can match the outputs to their calls
          for (const funcCall of pendingFunctionCalls) {
            const params = JSON.parse(funcCall.arguments || '{}');
            yield {
              type: 'function_call',
              name: funcCall.name,
              params
            };

            // Add the function_call to input (required for stateless mode)
            currentInput.push({
              type: 'function_call',
              call_id: funcCall.call_id,
              name: funcCall.name,
              arguments: funcCall.arguments
            });

            try {
              let result;

              // Use crew tool handler if available, otherwise fall back to global registry
              const crewHandler = toolHandlers[funcCall.name];
              if (crewHandler) {
                console.log(`🔧 Executing crew tool handler: ${funcCall.name}`);
                result = await crewHandler(params);
              } else {
                result = await this.handleFunctionCall({
                  name: funcCall.name,
                  arguments: funcCall.arguments
                });
              }

              yield {
                type: 'function_result',
                name: funcCall.name,
                result
              };

              // Add the function_call_output to input
              currentInput.push({
                type: 'function_call_output',
                call_id: funcCall.call_id,
                output: JSON.stringify(stripInternalFields(result))
              });
            } catch (error) {
              console.error(`❌ Function call failed: ${funcCall.name}`, error.message);

              yield {
                type: 'function_error',
                name: funcCall.name,
                error: error.message
              };

              // Add error result to input
              currentInput.push({
                type: 'function_call_output',
                call_id: funcCall.call_id,
                output: JSON.stringify({ error: error.message })
              });
            }
          }

          // currentInput now has history + user message + function_call + function_call_output
          // Continue to next iteration
        } else {
          console.log(`✅ Crew streaming complete. Total reply length: ${fullReply.length}`);
          if (oaiInputTokens || oaiOutputTokens) {
            yield {
              type: 'usage',
              inputTokens: oaiInputTokens,
              outputTokens: oaiOutputTokens,
              // null when the provider didn't report a split (non-reasoning models).
              reasoningTokens: oaiReasoningTokens,
              durationMs: Date.now() - _streamStart,
              ...(webSearch ? { webSearches: webSearchCount, webCitations } : {}),
            };
          }
          break;
        }
      }
    } catch (error) {
      console.error('❌ OpenAI Crew Streaming Error:', error.message);
      console.error('Error details:', error);
      const err = new Error(`Failed to stream crew response: ${error.message}`);
      err.status = error.status || error.statusCode || null;
      // A policy / safety refusal keeps saying so through the wrap (services/providerRefusal.js).
      const refusal = error.refusal || providerRefusal.fromError(error, 'openai');
      if (refusal) err.refusal = refusal;
      throw err;
    }
  }

  async *sendMessageStreamWithPromptOldWithConvId(message, conversationId, config = {}) {
    try {
      // Get or create OpenAI conversation
      const openaiConversationId = await this.getOrCreateConversation(conversationId);

      // Extract config
      const {
        prompt: fullInstructions = '',
        model = this.model,
        maxTokens = 2048,
        tools: crewTools = [],
        toolHandlers = {},
        knowledgeBase = null,
      } = config;

      // Build tools array
      const tools = [];

      // Resolve knowledge base: storeIds array (new) or storeId (legacy fallback)
      const storeIdsLegacy = knowledgeBase?.storeIds?.length > 0
        ? knowledgeBase.storeIds
        : (knowledgeBase?.storeId ? [knowledgeBase.storeId] : []);

      if (knowledgeBase?.enabled && storeIdsLegacy.length > 0) {
        tools.push({
          type: 'file_search',
          vector_store_ids: storeIdsLegacy
        });
      }

      // Add crew-specific tools (crew members define their own tools)
      // No global function registry injection - crew tools are self-contained
      if (crewTools && crewTools.length > 0) {
        tools.push(...crewTools);
      }

      console.log(`🤖 Crew streaming with inline prompt (${fullInstructions.length} chars), ${tools.length} tools`);

      let maxIterations = 10;
      let currentInput = [{
        role: 'user',
        content: [{
          type: 'input_text',
          text: message
        }]
      }];

      while (maxIterations > 0) {
        maxIterations--;

        // Use Responses API with inline instructions instead of stored prompt
        const stream = await this.client.responses.create({
          model: model,
          instructions: fullInstructions,
          conversation: openaiConversationId,
          input: currentInput,
          text: {
            format: {
              type: 'text'
            }
          },
          reasoning: {},
          tools: tools.length > 0 ? tools : undefined,
          max_output_tokens: maxTokens,
          store: true,
          include: ['file_search_call.results'],
          stream: true
        });

        let fullReply = '';
        const pendingFunctionCalls = [];
        let currentFunctionCall = null;

        // Yield each chunk as it arrives
        for await (const chunk of stream) {
          // Handle text delta events
          if (chunk.type === 'response.output_text.delta') {
            const delta = chunk.delta;
            if (delta) {
              fullReply += delta;
              yield delta;
            }
          }

          // Handle function call events
          if (chunk.type === 'response.function_call_arguments.start') {
            currentFunctionCall = {
              name: chunk.name,
              call_id: chunk.call_id,
              arguments: ''
            };
          }

          if (chunk.type === 'response.function_call_arguments.delta' && currentFunctionCall) {
            currentFunctionCall.arguments += chunk.delta || '';
          }

          if (chunk.type === 'response.function_call_arguments.done' && currentFunctionCall) {
            pendingFunctionCalls.push({ ...currentFunctionCall });
            currentFunctionCall = null;
          }

          // output_item.done is the reliable completion event for function calls
          // deduplicate by call_id to avoid double-execution if both events fire
          if (chunk.type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
            const alreadyAdded = pendingFunctionCalls.some(f => f.call_id === chunk.item.call_id);
            if (!alreadyAdded) {
              pendingFunctionCalls.push({
                name: chunk.item.name,
                call_id: chunk.item.call_id,
                arguments: chunk.item.arguments
              });
            }
          }

          // Handle file_search_call results - yield file names found in KB
          if (chunk.type === 'response.output_item.done' && chunk.item?.type === 'file_search_call') {
            const results = chunk.item.results || [];
            console.log(`🔍 file_search_call done: ${results.length} results, scores: ${results.map(r => r.score).join(', ')}`);
            const files = results
              .filter(r => r.score == null || r.score > 0.1)
              .map(r => ({
                name: r.file_name || r.filename || r.file_id || 'Unknown',
                score: r.score
              }));

            if (files.length > 0) {
              yield { type: 'file_search_results', files: files.slice(0, 8) };
            } else if (results.length > 0) {
              // results exist but all filtered — yield anyway
              yield {
                type: 'file_search_results',
                files: results.slice(0, 8).map(r => ({
                  name: r.file_name || r.filename || r.file_id || 'Unknown',
                  score: r.score
                }))
              };
            }
          }
        }

        // Handle function calls
        if (pendingFunctionCalls.length > 0) {
          const toolResults = [];

          for (const funcCall of pendingFunctionCalls) {
            const params = JSON.parse(funcCall.arguments || '{}');
            yield {
              type: 'function_call',
              name: funcCall.name,
              params
            };

            try {
              let result;

              // Use crew tool handler if available, otherwise fall back to global registry
              const crewHandler = toolHandlers[funcCall.name];
              if (crewHandler) {
                console.log(`🔧 Executing crew tool handler: ${funcCall.name}`);
                result = await crewHandler(params);
              } else {
                result = await this.handleFunctionCall({
                  name: funcCall.name,
                  arguments: funcCall.arguments
                });
              }

              yield {
                type: 'function_result',
                name: funcCall.name,
                result
              };

              toolResults.push({
                type: 'function_call_output',
                call_id: funcCall.call_id,
                output: JSON.stringify(stripInternalFields(result))
              });
            } catch (error) {
              console.error(`❌ Function call failed: ${funcCall.name}`, error.message);

              yield {
                type: 'function_error',
                name: funcCall.name,
                error: error.message
              };

              toolResults.push({
                type: 'function_call_output',
                call_id: funcCall.call_id,
                output: JSON.stringify({ error: error.message })
              });
            }
          }

          currentInput = toolResults;
        } else {
          console.log(`✅ Crew streaming complete. Total reply length: ${fullReply.length}`);
          break;
        }
      }
    } catch (error) {
      console.error('❌ OpenAI Crew Streaming Error:', error.message);
      console.error('Error details:', error);
      throw new Error(`Failed to stream crew response: ${error.message}`);
    }
  }

  /**
   * Send a stateless, non-streaming one-shot request.
   * Used by micro-agents (e.g., fields extractor) that don't need conversation
   * state, streaming, or tool handling.
   *
   * @param {string} instructions - System instructions/prompt
   * @param {string} message - The user message content
   * @param {Object} options - Configuration options
   * @param {string} options.model - Model to use (default: 'gpt-4o-mini')
   * @param {number} options.maxTokens - Max output tokens (default: 1024)
   * @param {boolean} options.jsonOutput - Request JSON output format (default: false)
   * @returns {Promise<string>} - The response text
   */
  async sendOneShot(instructions, message, options = {}) {
    // agentName: per-customer key routing (task #61) — see _clientFor.
    const { model = 'gpt-4o-mini', maxTokens = 8192, jsonOutput = false, knowledgeBase, historyMessages, agentName } = options;
    // Web search switch (task #967): normalized { allowedDomains, maxSearches }
    // or null. `onWebSearch(event)` hears each search live (the call is then
    // streamed internally; the return shape is unchanged).
    const webSearch = options.webSearch || null;
    const onWebSearch = typeof options.onWebSearch === 'function' ? options.onWebSearch : null;
    // Model route (#984): 'vertex' = this call goes through Vertex AI.
    const route = options.modelRoute;
    const vertex = modelRoute.isVertex(route);
    if (vertex) this._assertVertexRequest({ webSearch, knowledgeBase });

    try {
      // Build instructions. The current user message used to be
      // appended here as `## Context` — that's been replaced with a
      // real user turn at the tail of the input array below, so the
      // model treats it like every other turn.
      let fullInstructions = instructions;
      if (jsonOutput && !fullInstructions.toLowerCase().includes('json')) {
        fullInstructions += '\n\nRespond in JSON.';
      }

      // Build input: history + current user message + trailing
      // code-level prod (the "what to return" instruction). The prod
      // also satisfies OpenAI's json_object requirement that "json"
      // appear somewhere in input.
      const input = [];
      if (historyMessages && historyMessages.length > 0) {
        for (const m of historyMessages) {
          const contentType = m.role === 'assistant' ? 'output_text' : 'input_text';
          input.push({ role: m.role, content: [{ type: contentType, text: m.content }] });
        }
      }
      // Web search (#967): the permission rule again, right before the user
      // message (see the streaming path).
      if (webSearch) input.push(webSearchLib.openaiRuleItem());
      if (message) {
        input.push({ role: 'user', content: [{ type: 'input_text', text: message }] });
      }
      if (jsonOutput) {
        input.push({ role: 'user', content: [{ type: 'input_text', text: 'Respond in valid JSON only.' }] });
      } else if (input.length === 0 || input[input.length - 1]?.role === 'assistant') {
        input.push({ role: 'user', content: [{ type: 'input_text', text: 'Analyze the conversation and respond.' }] });
      }
      console.log(`📜 OpenAI OneShot: ${input.length} input items (history=${historyMessages?.length ?? 0} + current=${message ? 1 : 0} + prod=${input.length - (historyMessages?.length ?? 0) - (message ? 1 : 0)})`);

      const requestParams = {
        model: vertex ? modelRoute.vertexModelId(model) : model,
        instructions: fullInstructions,
        input,
        max_output_tokens: maxTokens,
        store: false
      };

      // OpenAI refuses JSON mode together with web search (400 "Web Search
      // cannot be used with JSON mode", 2026-11-08) — with search on, the JSON
      // comes from the instructions alone ("Respond in JSON" + the prod
      // above); the Builder's parser already reads JSON out of prose (#967).
      if (jsonOutput && !webSearch) {
        requestParams.text = { format: { type: 'json_object' } };
      }

      // Add file_search tool if KB is configured (same as streaming path)
      const storeIds = knowledgeBase?.storeIds?.length > 0
        ? knowledgeBase.storeIds
        : (knowledgeBase?.storeId ? [knowledgeBase.storeId] : []);
      if (knowledgeBase?.enabled && storeIds.length > 0) {
        requestParams.tools = [{ type: 'file_search', vector_store_ids: storeIds }];
        requestParams.include = ['file_search_call.results'];
        console.log(`📚 OpenAI OneShot: file_search enabled with stores: ${storeIds.join(', ')}`);
      }

      if (webSearch) {
        requestParams.tools = [...(requestParams.tools || []), webSearchLib.openaiTool(webSearch)];
        requestParams.include = [...(requestParams.include || []), 'web_search_call.action.sources'];
        requestParams.max_tool_calls = webSearch.maxSearches;
      }

      let response;
      if (webSearch) {
        // Streamed so each search can be shown live; the final event carries
        // the same Response object `.create()` returns.
        const stream = await (await this._clientForRoute(agentName, route)).responses.create({ ...requestParams, stream: true });
        for await (const ev of stream) {
          if (ev.type === 'error') throw new Error(ev.message || 'OpenAI stream error');
          if (ev.item?.type === 'web_search_call' && onWebSearch
              && (ev.type === 'response.output_item.added' || ev.type === 'response.output_item.done')) {
            try { onWebSearch(webSearchLib.fromOpenAIItem(ev.item, ev.type === 'response.output_item.added' ? 'started' : 'done')); } catch { /* listener */ }
          }
          if ((ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed') && ev.response) {
            response = ev.response;
          }
        }
        if (!response) throw new Error('OpenAI stream ended without a response');
        if (response.status === 'failed') throw new Error(response.error?.message || 'OpenAI response failed');
      } else {
        response = await (await this._clientForRoute(agentName, route)).responses.create(requestParams);
      }

      // The answer is the LAST message item (a web-search turn has search
      // calls before it).
      const messages = response.output.filter(item => item.type === 'message');
      const outputItem = messages[messages.length - 1];
      const text = outputItem?.content.find(c => c.type === 'output_text')?.text || '';
      if (!text) {
        console.warn(`⚠️ OpenAI OneShot: empty response. Status: ${response.status}, output types: ${response.output.map(o => o.type).join(', ')}`);
      }
      const usage = response.usage || webSearch ? {
        inputTokens: response.usage?.input_tokens || 0,
        outputTokens: response.usage?.output_tokens || 0,
      } : null;
      if (webSearch) {
        // Searches billed (one per web_search_call) + the pages the answer cites.
        const calls = response.output.filter(item => item.type === 'web_search_call');
        const webCitations = [];
        for (const m of messages) {
          for (const c of m.content || []) {
            webSearchLib.addCitations(webCitations, (c.annotations || []).filter(a => a.type === 'url_citation'));
          }
        }
        usage.webSearches = calls.length;
        usage.webCitations = webCitations;
        usage.webEvents = calls.map(item => webSearchLib.fromOpenAIItem(item, 'done'));
      }
      // Same words as Anthropic's stop_reason, so callers check one value.
      // An `incomplete` response hit max_output_tokens (reasoning counts
      // against it) — the text is cut or empty (task #920).
      const stopReason = response.status === 'incomplete'
        ? (response.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : (response.incomplete_details?.reason || 'incomplete'))
        : 'end_turn';
      return { text, usage, stopReason };
    } catch (error) {
      console.error('❌ OpenAI OneShot Error:', error.message);
      const err = new Error(`Failed to get one-shot response: ${error.message}`);
      // Keep the provider's HTTP status (429 = rate limit) for the error center / retry.
      err.status = error.status || error.statusCode || null;
      // A policy / safety refusal keeps saying so through the wrap (services/providerRefusal.js).
      const refusal = error.refusal || providerRefusal.fromError(error, 'openai');
      if (refusal) err.refusal = refusal;
      throw err;
    }
  }

  /**
   * Clear conversation history for a given conversation ID
   * Note: This only removes the local reference. The OpenAI conversation object persists.
   * @param {string} conversationId - The conversation to clear
   */
  clearConversation(conversationId) {
    if (this.conversations.has(conversationId)) {
      this.conversations.delete(conversationId);
      console.log(`✅ Cleared local conversation reference: ${conversationId}`);
      return true;
    }
    return false;
  }

  /**
   * Get conversation history from OpenAI
   * @param {string} conversationId - The conversation to retrieve
   * @returns {Promise<Object>} - The conversation object with items
   */
  async getConversationHistory(conversationId) {
    try {
      const openaiConversationId = this.conversations.get(conversationId);

      if (!openaiConversationId) {
        throw new Error(`No conversation found for ID: ${conversationId}`);
      }

      // Retrieve the conversation from OpenAI
      const conversation = await this.client.conversations.retrieve(openaiConversationId);
      return conversation;
    } catch (error) {
      console.error('❌ Error retrieving conversation:', error.message);
      throw new Error(`Failed to retrieve conversation: ${error.message}`);
    }
  }

}

module.exports = new OpenAIService();
