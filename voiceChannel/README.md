# voiceChannel — talking to a Builder agent live, by voice, on a web page

```
visitor's mic ──► [LiveAvatar room | ElevenLabs WebRTC] ──► ElevenLabs Agent (speech-to-text, turns, voice)
                                                              │  Custom LLM
                                                              ▼
                                      POST /api/voice/llm/v1/chat/completions  (this folder)
                                                              │  the customer chat's own turn,
                                                              ▼  published version, channel 'voice'
                                      POST /api/agents/<slug>/conversations/<id>/messages
```

The Lybi agent is the brain: memory, Cortex and history stay in Lybi. ElevenLabs hears and speaks; LiveAvatar (if the page uses it) draws the face. The talker's tokens stream back as they are written, so the voice starts before the reply ends.

## Files

| File | What |
|---|---|
| `route.js` | `/api/voice`: the Custom LLM (OpenAI-compatible SSE), `/pages/:page`, `/session`, `/session/stop` |
| `turn.js` | one spoken turn through the runtime; talker tokens only; an interruption stops the turn |
| `conversation.js` | one user per page visitor (`voice_<page>_<visitorId>`), one ongoing conversation per visitor and agent (channel `voice`) |
| `sessionToken.js` | the signed voice session: which agent and which conversation a call belongs to |
| `providers.js` | ElevenLabs alone (WebRTC token) or HeyGen LiveAvatar LITE + its ElevenLabs connector (LiveKit room). Swapped in config |
| `config.js` | everything from env (below) |

Doors: `access/manifest.js` (all public; the lock is the secret plus the signed session). Mounted in `server.js` after the JSON parser.
Battery (offline): `node scripts/test-voice-channel.js`.

## Settings (env, server only)

- `VOICE_LLM_SECRET` (≥ 24 chars). The key ElevenLabs sends us; it also signs voice sessions. Not set means the channel is off (503).
- `ELEVENLABS_API_KEY`: for conversation tokens. It needs Agents permissions (convai_read and convai_write).
- `LIVEAVATAR_API_KEY`: only for `provider: "liveavatar"`.
- `VOICE_PAGES`: JSON, one entry per page:
  ```json
  { "ido": { "slug": "lybi-for-ido-welcome", "provider": "liveavatar", "elevenAgentId": "agent_...",
             "liveAvatar": { "avatarId": "...", "secretId": "...", "sandbox": false, "maxSeconds": 600 } } }
  ```

## Setting up the ElevenLabs Agent (once, in its dashboard)

1. **LLM.** Choose Custom LLM:
   - Server URL: `https://<server>/api/voice/llm/v1`. If the API-key field isn't sent as `Authorization: Bearer`, use `https://<server>/api/voice/llm/k/<VOICE_LLM_SECRET>/v1` instead.
   - Model id: anything (e.g. `lybi`).
   - API key: `VOICE_LLM_SECRET`.
2. **System prompt.** It must contain the line `voice_session: {{voice_session}}`. That is how the session reaches us. Its other text is ignored, because Lybi's agent writes the reply.
3. **Voice.** Model `eleven_v4_turbo`, since it is the Agents model that speaks Hebrew. Language: Hebrew. Pick a native Hebrew voice.
4. **Audio output.** PCM 24 kHz when the page uses LiveAvatar (the connector needs it).
5. **LiveAvatar only:** register the ElevenLabs key once as a LiveAvatar secret (`POST https://api.liveavatar.com/v1/secrets`, `secret_type: ELEVENLABS_API_KEY`). Put its id in `liveAvatar.secretId`. LiveAvatar refuses keys from a free ElevenLabs plan.

## What the page does

1. `GET /api/voice/pages/<page>` → `{ voice, provider }`. This decides whether to show "talk now".
2. `POST /api/voice/session { page, visitorId }`, where visitorId is a random id the browser keeps. The response depends on the provider:
   - `elevenlabs` → `{ conversationToken, dynamicVariables }`. Then `Conversation.startSession({ conversationToken, dynamicVariables })` (@elevenlabs/client).
   - `liveavatar` → `{ sessionId, livekitUrl, livekitClientToken }`. Join the room (@heygen/liveavatar-web-sdk or livekit-client). Then `POST /api/voice/session/stop` when done, because LiveAvatar bills by the minute.

## Not verified against the live services yet

These come from the vendors' docs (2026-12-17) and are not yet tested against a real account:
- The exact `/v1/sessions/stop` auth: we send `X-API-KEY`.
- Whether dynamic variables are accepted inline on the connector.
- Whether ElevenLabs sends the API key as `Bearer`.

The first live session will settle all three.
