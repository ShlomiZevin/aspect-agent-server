/**
 * Voice providers — who listens, speaks and (maybe) draws the face. The page
 * config says which; swapping one is a config change, not a code change.
 *
 *   elevenlabs  ElevenLabs Agent alone (voice, no live face). The browser joins
 *               with a short-lived WebRTC conversation token (@elevenlabs/client:
 *               Conversation.startSession({ conversationToken, dynamicVariables })).
 *   liveavatar  HeyGen LiveAvatar, LITE mode, its ElevenLabs connector: the
 *               avatar's worker talks to the ElevenLabs Agent for us, and the
 *               browser joins a LiveKit room with the url + client token.
 *               (The ElevenLabs key is registered once as a LiveAvatar secret —
 *               liveAvatar.secretId in the page config.)
 *
 * Both get the voice session token as the dynamic variable `voice_session`,
 * which the ElevenLabs Agent's system prompt carries back to our /llm.
 * Keys never leave this file's requests; the page gets only per-session
 * credentials.
 *
 * Docs (2026-12-17): elevenlabs.io/docs/eleven-agents/api-reference/conversations/get-webrtc-token,
 * docs.liveavatar.com/api-reference/sessions/{create-session-token,start-session,stop-session}.md
 */
const config = require('./config');

const ELEVEN = 'https://api.elevenlabs.io';
const LIVEAVATAR = 'https://api.liveavatar.com';

class ProviderError extends Error {
  constructor(provider, message, status) { super(message); this.provider = provider; this.status = status; }
}

async function call(provider, url, init) {
  let res;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) }); } catch (err) {
    throw new ProviderError(provider, `${provider} did not answer: ${err.message}`, 502);
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const why = body && (body.detail && (body.detail.message || body.detail) || body.message || body.error);
    throw new ProviderError(provider, `${provider} refused (${res.status}): ${typeof why === 'string' ? why : text.slice(0, 200)}`, 502);
  }
  return body;
}

async function startElevenLabs(page, voiceSession) {
  const key = config.keyOf('elevenlabs');
  if (!key) throw new ProviderError('elevenlabs', 'ELEVENLABS_API_KEY is not set', 503);
  const body = await call('elevenlabs', `${ELEVEN}/v1/convai/conversation/token?agent_id=${encodeURIComponent(page.elevenAgentId)}`, {
    headers: { 'xi-api-key': key },
  });
  if (!body || !body.token) throw new ProviderError('elevenlabs', 'elevenlabs gave no conversation token', 502);
  return {
    provider: 'elevenlabs',
    conversationToken: body.token,
    dynamicVariables: { voice_session: voiceSession },
  };
}

async function startLiveAvatar(page, voiceSession) {
  const key = config.keyOf('liveavatar');
  if (!key) throw new ProviderError('liveavatar', 'LIVEAVATAR_API_KEY is not set', 503);
  const la = page.liveAvatar;
  const tokenBody = await call('liveavatar', `${LIVEAVATAR}/v1/sessions/token`, {
    method: 'POST',
    headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'LITE',
      avatar_id: la.avatarId,
      is_sandbox: la.sandbox,
      max_session_duration: la.maxSeconds,
      elevenlabs_agent_config: {
        secret_id: la.secretId,
        agent_id: page.elevenAgentId,
        dynamic_variables: { voice_session: voiceSession },
      },
    }),
  });
  const t = (tokenBody && tokenBody.data) || {};
  if (!t.session_token) throw new ProviderError('liveavatar', 'liveavatar gave no session token', 502);
  const started = await call('liveavatar', `${LIVEAVATAR}/v1/sessions/start`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${t.session_token}` },
  });
  const s = (started && started.data) || {};
  if (!s.livekit_url || !s.livekit_client_token) throw new ProviderError('liveavatar', 'liveavatar gave no room to join', 502);
  return {
    provider: 'liveavatar',
    sessionId: s.session_id || t.session_id,
    livekitUrl: s.livekit_url,
    livekitClientToken: s.livekit_client_token,
    maxSeconds: s.max_session_duration || la.maxSeconds,
  };
}

/** → what the page needs to join, per provider. */
function start(page, voiceSession) {
  return page.provider === 'liveavatar' ? startLiveAvatar(page, voiceSession) : startElevenLabs(page, voiceSession);
}

/** Ends a LiveAvatar session early (its credits run by the minute). ElevenLabs ends when the browser hangs up. */
async function stop(page, sessionId) {
  if (page.provider !== 'liveavatar' || !sessionId) return { ok: true };
  const key = config.keyOf('liveavatar');
  if (!key) throw new ProviderError('liveavatar', 'LIVEAVATAR_API_KEY is not set', 503);
  await call('liveavatar', `${LIVEAVATAR}/v1/sessions/stop`, {
    method: 'POST',
    headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: String(sessionId), reason: 'visitor_ended' }),
  });
  return { ok: true };
}

module.exports = { start, stop, ProviderError, ELEVEN, LIVEAVATAR };
