/**
 * The voice channel's settings — all from the environment, read on every call
 * (so a test or a redeploy with new values needs no restart of this module).
 *
 *   VOICE_LLM_SECRET   the shared secret ElevenLabs' "Custom LLM" sends us, and
 *                      the key that signs voice sessions. No secret = the
 *                      channel is off (every route answers 503).
 *   ELEVENLABS_API_KEY server-side only (conversation tokens).
 *   LIVEAVATAR_API_KEY server-side only (HeyGen LiveAvatar sessions).
 *   VOICE_PAGES        JSON: which page talks to which agent, through what:
 *     {
 *       "ido": {
 *         "slug": "lybi-for-ido-welcome",          // the Lybi agent that answers
 *         "provider": "liveavatar" | "elevenlabs" | null,  // who draws / plays the voice (null: text chat only)
 *         "elevenAgentId": "agent_...",             // the ElevenLabs Agent (its LLM = our /llm)
 *         "liveAvatar": { "avatarId": "...", "secretId": "...", "sandbox": false, "maxSeconds": 600 }
 *       }
 *     }
 *   A page is a public name (it is in the page's own code); everything that
 *   costs money or names a key stays here.
 */

const PROVIDERS = ['elevenlabs', 'liveavatar'];

function secret() {
  const s = process.env.VOICE_LLM_SECRET;
  return typeof s === 'string' && s.trim().length >= 24 ? s.trim() : null;
}

function enabled() {
  return !!secret();
}

/** All pages, validated. A bad entry is left out (and named in `problems`). */
function pages() {
  const raw = process.env.VOICE_PAGES;
  const out = {};
  const problems = [];
  if (!raw) return { pages: out, problems };
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { return { pages: out, problems: [`VOICE_PAGES is not JSON: ${err.message}`] }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { pages: out, problems: ['VOICE_PAGES must be an object of pages'] };
  for (const [name, p] of Object.entries(parsed)) {
    if (!/^[a-z0-9-]{1,40}$/.test(name)) { problems.push(`page "${name}": the name is lowercase letters, digits and dashes`); continue; }
    if (!p || typeof p.slug !== 'string' || !p.slug) { problems.push(`page "${name}": slug is missing`); continue; }
    // No provider = the page has the text chat only (voice comes later).
    const provider = p.provider === undefined ? (p.elevenAgentId ? 'elevenlabs' : null) : p.provider;
    if (provider !== null && !PROVIDERS.includes(provider)) { problems.push(`page "${name}": provider is one of ${PROVIDERS.join(', ')}, or null for text only`); continue; }
    if (provider && (typeof p.elevenAgentId !== 'string' || !p.elevenAgentId)) { problems.push(`page "${name}": elevenAgentId is missing`); continue; }
    const la = p.liveAvatar || {};
    if (provider === 'liveavatar' && (!la.avatarId || !la.secretId)) { problems.push(`page "${name}": liveAvatar.avatarId and liveAvatar.secretId are needed`); continue; }
    out[name] = {
      name,
      slug: p.slug,
      provider,
      elevenAgentId: provider ? p.elevenAgentId : null,
      liveAvatar: provider === 'liveavatar'
        ? { avatarId: String(la.avatarId), secretId: String(la.secretId), sandbox: la.sandbox === true, maxSeconds: Number(la.maxSeconds) > 0 ? Number(la.maxSeconds) : 600 }
        : null,
    };
  }
  return { pages: out, problems };
}

function page(name) {
  return pages().pages[String(name || '')] || null;
}

function keyOf(provider) {
  const k = provider === 'liveavatar' ? process.env.LIVEAVATAR_API_KEY : process.env.ELEVENLABS_API_KEY;
  return typeof k === 'string' && k.trim() ? k.trim() : null;
}

module.exports = { PROVIDERS, secret, enabled, pages, page, keyOf };
