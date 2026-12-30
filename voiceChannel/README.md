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
| `conversation.js` | one user per page visitor (`voice_<page>_<visitorId>`; a page makes the id as `v` + 24 hex digits — any other shape counts as our own check on the Users page, manageUsers.js), one ongoing conversation per visitor and agent (channel `voice`) |
| `sessionToken.js` | the signed voice session: which agent and which conversation a call belongs to |
| `providers.js` | ElevenLabs alone (WebRTC token) or HeyGen LiveAvatar LITE + its ElevenLabs connector (LiveKit room). Swapped in config |
| `config.js` | everything from env (below) |
| `speech.js` | spoken answers on the page's own chat (turn by turn, no live session): the shared core `services/speech.service.js` (what may be read aloud, cutting the stream into pieces, ElevenLabs text-to-speech — mp3, or PCM for the face — audio in order; also used by every Builder agent's chats, #1072) plus this channel's per-visitor daily cap |
| `avatar.js` | the live face: HeyGen LiveAvatar LITE lip-syncs OUR spoken answers (session start/stop, the sealed ticket, PCM to its control socket) |

Doors: `access/manifest.js` (all public; the lock is the secret plus the signed session). Mounted in `server.js` after the JSON parser.
Battery (offline): `node scripts/test-voice-channel.js`.

## Settings (env, server only)

- `VOICE_LLM_SECRET` (≥ 24 chars). The key ElevenLabs sends us; it also signs voice sessions. Not set means the channel is off (503).
- `ELEVENLABS_API_KEY`: for conversation tokens. It needs Agents permissions (convai_read and convai_write).
- `LIVEAVATAR_API_KEY`: only for `provider: "liveavatar"`.
- `VOICE_PAGES`: JSON, one entry per page:
  ```json
  { "ido": { "slug": "lybi-for-ido-welcome", "provider": "liveavatar", "elevenAgentId": "agent_...",
             "liveAvatar": { "avatarId": "...", "secretId": "...", "sandbox": false, "maxSeconds": 600 },
             "speech": { "voiceId": "s0T0DT6EAPeX57MQpn3I", "model": "eleven_v4_turbo", "language": "he",
                         "dailyAnswers": 30, "say": { "עידו": "אידו", "פיד חדשות": "feed חדשות" } } } }
  ```
  `speech` (optional) turns on spoken answers for the page chat; it only needs an `ELEVENLABS_API_KEY` with text-to-speech permission. Changing the voice or the model is a config change.

## Spoken answers on the page chat (`speech`)

Turn by turn, no live session: the visitor records, the server answers in writing exactly as for typed text, and speaks the answer as it is written.

```
POST /api/voice/chat  multipart { page, visitorId, audio }
  → speech-to-text (transcriptionService.transcribeWithOpenAI, the one WhatsApp voice notes use)
  → { type:'heard', text }, { type:'speech', on }           on:false + reason 'off' | 'limit'
  → the same turn as typed text (turn.js), { type:'text' } pieces as they stream
  → each piece of the answer → ElevenLabs TTS → { type:'audio', seq, mime, data(base64 mp3) }, in order
  → { type:'saved', messageId }                              as soon as the answer is saved (typed messages too)
  → { type:'done', conversationId, messageId, timing:{ heardMs, firstTextMs, firstAudioMs, doneMs, pieces } }

POST /api/voice/speak  JSON { page, visitorId, messageId }    "play this answer" — typed or spoken
  → the text is READ from the visitor's own conversation (conversation.answer: an assistant message of
    this visitor's conversation on this page); the page never sends text to be spoken
  → 400 bad input · 404 no such answer for this visitor · 409 no voice on this page · 429 { reason:'limit' }
  → SSE { type:'audio', seq, mime, data } … { type:'done', pieces }   (same pieces, cleaning, voice)
```

- **Pieces.** The first piece is the first complete sentence, so she starts speaking while the agent is still writing. After that come whole paragraphs or up to ~320 characters, because the text runs far ahead of the voice. At most 2 voice calls run at once, and the audio is handed out in order.
- **Not read aloud:** `[stage directions]`, links, e-mail addresses, emoji, markdown, list bullets and numbers.
- **Pronunciation (`say`).** A table from the written word or phrase to the spelling the voice gets, matched whole, also behind a Hebrew prefix letter.
  - Use a phrase when the bare word is ambiguous: "פיד חדשות" changes, but "יאיר לפיד" doesn't.
  - Each piece also gets a "..." lead, because `eleven_v4_turbo` often swallows the first word of an audio.
  - There is no general fix for ב/כ/פ (dagesh/rafe) on words we can't list. The model reads text without vowel marks.
- **Daily cap.** `dailyAnswers` spoken answers per visitor per UTC day, counted in memory per server instance. Every `/speak` counts too. It's a safety net against a loop, nothing more. Over the cap the answer is still written.
- **Failures.** A refused key or no credit stops the voice for the rest of that answer, while the text goes on. Other failed pieces are skipped. Typed messages are not spoken unless the visitor presses play (`/speak`).
- **Models.** Only `eleven_v3` and `eleven_v4_turbo` accept Hebrew. `eleven_v4_turbo` takes ~1.2 s per sentence; v3 takes ~5 s and misread more in our tests.

## The opening (`/opening`, the page's big play)

The agent opens the conversation, nobody having written (board #1089).

```
POST /api/voice/opening  JSON { page, visitorId, face? }
  first time for this visitor → turn.opening: the runtime's PROACTIVE turn (runProactive — the one triggers and
    "Run it now" use) on the agent's DEFAULT crew, published version, no brief. Nothing is saved as a user
    message; the reply is saved as an assistant message with metadata { proactive: true, reason: 'Page opening' }
    (the Builder chat shows it with that badge).
  every later time → conversation.savedOpening finds that message (by its reason) and it is spoken again:
    no new model call, the conversation doesn't fill up with openings
  → SSE as /chat: { type:'speech', on, reason?, face? } · { type:'text' } · 'audio' | 'face' · { type:'saved', messageId }
    · { type:'done', conversationId, messageId, replay, timing } · { type:'error', message }
```

- **What she says** is the default crew's own prompt on that conversation's history: Hila and Noa change it in the Builder.
- **`openingBrief`** (VOICE_PAGES, per page) fills the model's message slot for that turn — never saved, never shown. It is needed: with no brief the model sees an EMPTY user message and answers that ("looks like you sent me an empty message…" — what staging did on the first try). Make it what the Builder test sends as the first message (for Ido: "היי"), so the page's opening is the same first turn Hila and Noa see in the Builder. A situation brief ("Ido just opened his gift page… open it as your instructions say") made the model run through ALL its instructions in one monologue instead of stopping where the prompt says to wait (2026-12-19).
- **The same rules as the rest:** one at a time per conversation (two quick presses = one opening, the second replays it), the same `dailyAnswers` cap (over it: written only), the same voice, cleaning and face. The page never sends text to be spoken.
- **A silent crew** (the proactive turn chose not to speak) → `error`, nothing saved; the next press tries again.
- **Errors** are filed under the agent and conversation in the trigger lane (a proactive turn), detail `voice.opening`.

## The live face (`face`, `avatar.js`)

HeyGen LiveAvatar in LITE mode with no agent ("broadcast"): it only draws and lip-syncs audio **we** send. The spoken answers above stay exactly as they are (our transcription, our agent, our ElevenLabs voice and pronunciation table); only the destination of the audio changes. No ElevenLabs agent, no LiveAvatar secret, no connector.

```
POST /api/voice/face/start { page, visitorId }      → { face: ticket, livekitUrl, livekitClientToken, maxSeconds }
     LiveAvatar: POST /v1/sessions/token { mode:'LITE', avatar_id, is_sandbox, max_session_duration, video_settings }
                 POST /v1/sessions/start → livekit_url + client token (to the page) and ws_url (kept in the ticket)
     the page joins the LiveKit room only to watch and listen (`avatar` video, `avatar-audio`)
POST /api/voice/chat  … + face: ticket   (multipart field)   or   /speak { … , face: ticket }
     → { type:'speech', on, face:true }; ElevenLabs as PCM 16-bit 24 kHz (output_format=pcm_24000)
     → each piece → the session's control socket: agent.speak (≤1 s chunks, base64), then agent.speak_end
     → the page gets { type:'face', seq, ms } instead of 'audio' (it hears her through the room)
     → face:false on 'speech' = the ticket is dead (ended / another visitor's): the audio comes to the page as usual
     → { type:'face', lost:true } = the face went away mid-answer: the rest of that answer is written only
POST /api/voice/face/interrupt { page, visitorId, face } → agent.interrupt (the page's stop button)
POST /api/voice/face/stop      { page, visitorId, face } → POST /v1/sessions/stop (JSON, or a text/plain beacon on page hide)
```

- **Config.** `"face": { "avatarId": "<uuid>", "sandbox": false, "maxSeconds": 600, "quality": "high", "dailyStarts": 20 }` on the page, next to `speech` (which it needs), plus `LIVEAVATAR_API_KEY`. `/pages/:page` says `face: true`.
- **The ticket.** AES-256-GCM with a key derived from `VOICE_LLM_SECRET`: the session id + control address, bound to the page and visitor, expiring with the session. The page never sees the control address, the agent token or the session id. Any server instance can open it: LiveAvatar keeps one control socket per session, and a new one replaces the old.
- **Cost.** Billed per session minute (LITE = 1 credit a minute). The page starts a session as it opens (staging scales to zero, and a cold server took 8–13 s to start one: an answer that leaves without the ticket is spoken by the page while the face stands still), waits up to 20 s for it before the opening and 12 s before a spoken reply, and ends it after 3 min of quiet before her first answer / 90 s after, on page hide, and at `maxSeconds`. Why the face stays a photo is logged in the console (`[libi-face]`) and shown on the page with `&debug=1`. `dailyStarts` caps new sessions per visitor per day (in memory, like `dailyAnswers`). LiveAvatar's own idle timeout (5 min without activity) is the last backstop.
- **Sandbox.** `"sandbox": true` costs nothing but works only with the avatar "Wayne" (`dd73ea75-1218-4ef3-92ce-606d5f7fbc0a`), one session at a time, ~1 minute each.
- **Plans (2026-12-17).** Free: 10 credits a month, 2-minute sessions, a watermark, no custom avatars. Essential ($99/month): 1,100 credits, 20-minute sessions, no watermark, 1 custom avatar at 720p. A photo avatar: `POST /v1-alpha/avatars/image` (16:9 or 9:16, short side ≥ 1080 px), poll `GET /v1/avatars/{id}` until `ACTIVE`.
- **The page.** `aspect-react-client/public/lybi-site/ido/heygen.js` (`/lybi/for-ido?face=heygen`), with `vendor/livekit-client.umd.js`.

## Notes (`/note`, `notify`)

What the visitor writes on the page is emailed as written. No agent, no reply (#1098, Ido's page since 2026-12-19).

```
POST /api/voice/note  JSON { page, visitorId, text }   → { ok: true }
```

- **Config.** `"notify": { "to": ["hila@freeda.ai", "noa@lybi.ai"], "subject": "...", "dailyNotes": 30 }` on the page. No `notify` = 404. The addresses and the subject come only from here, never from the page.
- **Sent by** the server's Gmail (`GMAIL_USER` / `GMAIL_APP_PASSWORD`, `services/email.service.js` → `sendPageNoteEmail`), one email per sent message, with the time (Israel) and the visitor id.
- **Caps.** `dailyNotes` per visitor and 200 per page per UTC day (in memory, per instance): over it 429, not emailed. Text 1–2000 characters.
- **A failed email** → 502 and an Error Center entry (area voice, detail `note email`). The page says nothing to the visitor.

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
