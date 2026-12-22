/**
 * LLM provider abstraction (spec §17: business logic separated from AI model vendors).
 *
 * Aspect: the assistant runs its own tool loop on raw Anthropic messages, which services/llm.js
 * does not expose, so it calls the SDK directly — but with the key resolved exactly like the
 * platform's Claude service (provider_config `anthropic_api_key`, else ANTHROPIC_API_KEY), so
 * switching Aspect to its own keys switches this too. Usage is logged like every platform call.
 */
const Anthropic = require('@anthropic-ai/sdk');
const providerConfigService = require('../../services/provider-config.service');
const { logUsage } = require('../../services/usageLogger');
const { config } = require('../config');

const clients = new Map();
function clientFor(apiKey) {
    let client = clients.get(apiKey);
    if (!client) {
        client = new Anthropic({ apiKey });
        clients.set(apiKey, client);
    }
    return client;
}

const anthropicProvider = {
    name: 'anthropic',
    async complete({ system, messages, tools, maxTokens = 2048, userId }) {
        const apiKey = providerConfigService.getScopedCached('anthropic_api_key', null) || process.env.ANTHROPIC_API_KEY;
        if (!apiKey)
            throw Object.assign(new Error('העוזר AI לא הוגדר (חסר מפתח Anthropic)'), { status: 503 });
        const started = Date.now();
        const r = await clientFor(apiKey).messages.create({ model: config.ai.model, max_tokens: maxTokens, system, messages, tools });
        logUsage({ process: 'aspect_management_2_assistant', model: config.ai.model, provider: 'anthropic', inputTokens: r.usage.input_tokens, outputTokens: r.usage.output_tokens, durationMs: Date.now() - started, agentName: 'aspect', userId });
        return toResult(r);
    },
    /** Same as complete(), but the text arrives piece by piece (onText) and the call stops when `signal` aborts. */
    async stream({ system, messages, tools, maxTokens = 2048, userId, onText, signal }) {
        const apiKey = providerConfigService.getScopedCached('anthropic_api_key', null) || process.env.ANTHROPIC_API_KEY;
        if (!apiKey)
            throw Object.assign(new Error('העוזר AI לא הוגדר (חסר מפתח Anthropic)'), { status: 503 });
        const started = Date.now();
        const st = clientFor(apiKey).messages.stream({ model: config.ai.model, max_tokens: maxTokens, system, messages, tools }, { signal });
        if (onText)
            st.on('text', (delta) => onText(delta));
        const r = await st.finalMessage();
        logUsage({ process: 'aspect_management_2_assistant', model: config.ai.model, provider: 'anthropic', inputTokens: r.usage.input_tokens, outputTokens: r.usage.output_tokens, durationMs: Date.now() - started, agentName: 'aspect', userId });
        return toResult(r);
    },
};
function toResult(r) {
    const content = r.content.flatMap((b) => b.type === 'text' ? [{ type: 'text', text: b.text }] : b.type === 'tool_use' ? [{ type: 'tool_use', id: b.id, name: b.name, input: b.input }] : []);
    return { content, stopReason: r.stop_reason, usage: { input: r.usage.input_tokens, output: r.usage.output_tokens } };
}

let provider = null;
function getProvider() {
    return provider ?? anthropicProvider;
}
/** Test hook. */
const setProvider = (p) => { provider = p; };

module.exports = { getProvider, setProvider };
