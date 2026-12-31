# WhatsApp webhook (#1037)

Where Meta's WhatsApp Cloud API delivers on a Lybi environment: incoming messages and the status updates of messages we sent. Each of the environment's numbers is answered by the Builder agent connected to it. A number with no agent sends a fixed **default reply**.

| File | What |
|---|---|
| `route.js` | `/api/whatsapp`, mounted in `server.js` **before** the JSON body parser, because Meta signs the raw bytes. |
| `signature.js` | Meta's two checks: the verify token (GET) and `X-Hub-Signature-256` (POST). Both fail closed. |
| `events.js` | Meta's body → one row per event in `whatsapp_events`, the store, and the list. Also records what we sent (`kind 'sent'`) and who handled a message. |
| `meta.js` | Calls to Meta (`WHATSAPP_ACCESS_TOKEN`, Graph v22.0): the WABA's numbers (`WHATSAPP_WABA_ID`), and sending a text (formatted, RTL-marked), and marking a message read with "typing…". |
| `format.js` | Markdown → WhatsApp formatting, for every text we send. |
| `voice.js` | Voice notes: download from Meta, the 5-minute limit, speech-to-text, the short replies when it can't. |
| `numbers.js` | Which agent answers each number: the list, connect, switch and disconnect, the confirm rule, the warning, the history. Used by `/api/manage/whatsapp` and the Builder MCP's `/whatsapp`. |
| `replier.js` | Answers new messages after the 200: the connected agent, or `DEFAULT_REPLY`. |
| `agentTurn.js` | One turn of the connected Builder agent: the WhatsApp user, the conversation, the turn through the real runtime endpoint, one turn at a time per phone. Also `reset` (a fresh conversation). |
| `outbox.js` | Trigger messages written on a WhatsApp conversation → the phone (#1087), after every trigger clock tick. |
| `team.js` | Our team's phones (`provider_config` key `whatsapp`) and the hidden `#reset` command (#1077). |
| `templates.js` | The templates a number sends when the customer hasn't written for over a day (#1094): Meta's live list, each number's picks (`provider_config` key `whatsapp`, `awayTemplates`), which one to send now. Also a template's blanks: checking values, Meta's `components`, the words sent (#1101). |
| `phones.js` | Customers' phones answered by another agent on a number (#1092): the list, match / move / remove. `numbers.agentFor(number, phone)` reads it first. |
| `delivery.js` | Where each message of a WhatsApp conversation got to (#1100): sent / delivered / read / failed, from `sent` rows joined to Meta's statuses by `wamid`. |
| `sendTemplate.js` | One approved template sent on its own from a conversation in the management center (#1101). |
| `db/migrations/082_whatsapp_events.sql`, `083_whatsapp_numbers.sql`, `085_whatsapp_phone_agents.sql` | The tables (`run-08x-… --env <id>`). |
| `scripts/test-whatsapp-webhook.js`, `scripts/test-whatsapp-numbers.js`, `scripts/test-whatsapp-triggers.js`, `scripts/test-whatsapp-delivery.js` | Offline batteries. |
| `scripts/whatsapp-profile-photo.js` | Sets a number's Business profile picture (resumable upload → `profile_picture_handle`). |

## Addresses

| | Door | |
|---|---|---|
| `GET /api/whatsapp/webhook` | public | Meta's verify call. It answers `hub.challenge` when `hub.verify_token` = `WHATSAPP_VERIFY_TOKEN`. |
| `POST /api/whatsapp/webhook` | public, locked by the signature | It checks the signature with `WHATSAPP_APP_SECRET`, stores the events, then answers 200. A wrong or missing signature gets 401, and nothing is stored. With no secret set the answer is 503. If the events can't be stored the answer is 500, Meta re-sends, and the error center gets `whatsapp / whatsapp_webhook_failed`. |
| `GET /api/whatsapp/events` | staff | Newest first. Filters: `?kind=message\|sent\|status\|error\|other&from=<phone>&limit=&before=`. |

## Numbers and agents (083)

- **The rule.** A number has at most one agent (`whatsapp_numbers`, keyed by Meta's `phone_number_id`). An agent may hold several numbers.
- **The warning.** Taking a number from an agent (switching or disconnecting) needs `confirm: true`. Without it the answer is a 409 `confirm_needed` carrying `warning: { he, en }`. Every door shows that same warning: the management center page and the Builder MCP. The UI never decides this on its own.
- **History.** Every change is a row in `whatsapp_number_changes`: from, to, who, and via (`manage`, `mcp` or `agent-deleted`).
- **Deleting an agent** returns its numbers to the default reply (`builderProjects.deleteProject`).
- **Copying and duplicating.** The link isn't part of the agent body, so a copy or duplicate never carries it.

## A customer's phone with its own agent (#1092, 085)

- **The rule.** On a number, a phone can be matched to another agent (`whatsapp_phone_agents`, keyed by `phone_number_id` + the phone's digits): that phone is answered by its agent, every other phone by the number's own agent. One agent per phone per number. The match holds even while the number has no agent of its own.
- **Who answers** is always `numbers.agentFor(phoneNumberId, phone)`: the phone's agent when it is matched and not archived, else the number's. Replies, trigger messages (`outbox.js`) and the template send all ask it, so they never disagree.
- **Moving a phone** to another agent: its next message starts a conversation with the new agent (or goes on with an earlier one with it), the same as switching a number. A trigger message of the old agent is not sent any more (`whatsapp_trigger_not_sent`, "this phone is no longer answered by this agent on the number").
- **Where.** The management center's WhatsApp page ("ניתוב לפי מספר הלקוח", `PUT /api/manage/whatsapp/numbers/:phoneNumberId/phones { phone, agentId }`, `DELETE …/phones/:phone`) and the Builder MCP (`POST /whatsapp/<phoneNumberId>/phones { phone, agent }`, `agent: null` removes). The phone is normalized like the team's phones (`050-…` → `97250…`). At most 500 per number. No confirmation and no history table: `updated_by` / `updated_at` on the row.
- **Deleting an agent** removes its matches (`ON DELETE CASCADE` to `builder_agents`); an archived agent's matches stay but don't answer. Not in the agent body: never copied.

## Answering

The answer goes out after the webhook has stored the delivery and sent Meta its 200, and only for rows that were new (a re-send is never answered twice).

- **What gets answered.** Every customer message type: text, image, voice, document, location and so on. These are never answered: reactions, system and unsupported events, statuses, messages from our own number, and anything older than Meta's 24-hour window.
- **A number with no agent** gets `DEFAULT_REPLY` through Meta. That reply is stored as a `sent` row with `reply_to` set to the message, so its sent → delivered → read statuses link to it by `wamid`. The message itself gets `handled_by = 'default-reply'`.
- **A number with an agent** runs a real turn of that agent (`agentTurn.js`):
  - **The user.** One platform user per WhatsApp phone: `users.external_id = 'wa_<phone>'`, `source = 'whatsapp'`, with the phone and the contact's name. It is created on the first message.
  - **The conversation.** One ongoing conversation per phone and agent: the newest conversation of that user with `channel = 'whatsapp'`, the agent's slug, and the same number in `metadata.whatsapp`. If there is none, it is created through `POST /api/agents/:slug/conversations` (`source: 'live'`). Switching the number to another agent starts a new conversation with the new agent; switching back resumes the old one. It shows in the Builder and Admin like any live conversation.
  - **The turn** goes through the runtime's own endpoint, `POST /api/agents/:slug/conversations/:id/messages` (`version: 'published'`, which falls back to active when nothing is published), called with the server's internal headers, like the MCP's test conversations. Nothing of the turn is re-implemented here.
  - **Sending.** Each `assistant.message` is sent as soon as it arrives, while the stream's tail (background add-ons) is still running. A blocked reply (`protection.blocked`) sends its block message. A reply longer than 4,000 characters is split (`whatsapp/message-utils.js`). Every part is a `sent` row with `reply_to`, `handled_by = 'agent'`, the agent and the conversation.
  - **"typing…".** Before the turn starts, the message is marked read with Meta's typing indicator (`meta.markRead`). Meta drops it after about 25 seconds or when we send, so it is refreshed every 20 seconds until the first reply goes out, and never during the tail. It's best-effort: it isn't awaited, and a failure is only logged (no error center). On the default-reply path the message is only marked read.
  - **One turn at a time per phone.** A second message waits for the first turn to end, including its tail: overlapping turns overwrite the conversation's memory. Within one server instance it waits in memory; across instances, a Postgres advisory lock on the phone and number.
  - **Voice notes** (`voice.js`, any `audio` message) are heard first. The file comes from Meta (`GET /{media-id}` → its address → the file, same token) and goes through our speech-to-text (`transcriptionService.transcribeWithOpenAI`, Whisper; Ogg/Opus goes in as `voice.ogg` / `audio/ogg`). The words go to the agent as if typed, and from there everything is as with a text. It happens inside the phone's turn, so a text sent right after a voice note is still answered after it. "typing…" shows from arrival, during the transcription too. The transcription becomes the message's `text` in `whatsapp_events`, with `payload._voice` = `{ transcribed, seconds, bytes, mimeType, model }` (`voice` in `/api/whatsapp/events`); the conversation itself holds the words only.
    - **Up to 5 minutes.** The length comes from Meta's `duration` when it's given (then a longer one isn't even downloaded), otherwise from the Ogg file itself, otherwise from the size (over 5 MB). A longer note gets a short reply ("ההודעה ארוכה מדי, אפשר לשלוח קצרה יותר או לכתוב?") and no transcription. `handled_by = 'voice-reply'`, not an error.
    - **Download or transcription fails**, or no words are heard: "לא הצלחתי לשמוע את ההודעה, אפשר לכתוב?", `handled_by = 'voice-reply'`, and `whatsapp / whatsapp_voice_failed` in the error center (`detail.step` = download / transcribe).
    - **The language of these two replies** is the language of the person's last words to the number (Hebrew letters → Hebrew, Latin → English), and Hebrew when there are none.
    - A number with no agent: a voice note gets `DEFAULT_REPLY`, as before. No voice replies (TTS).
  - **No words** (a picture without a caption, a sticker): the agent can't read it yet, so the customer gets `DEFAULT_REPLY`, and the message keeps `handle_error` = "No words for the agent to read".
  - **A failed turn** records `whatsapp / whatsapp_agent_failed`. If nothing was sent yet, the customer gets `DEFAULT_REPLY`. If part of the answer was already sent, nothing more is sent. Either way, the message keeps the error.
  - **Audience (#1086).** A WhatsApp conversation is born REAL (`metadata.audience = 'real'`, set with its channel): a real person on a real phone is a customer, so the agent's triggers reach it. Our team switches one to Test from the tag in the Builder chat header.
  - **`#reset` (#1077).** A message that is exactly `#reset` (case and spaces ignored) from one of our team's phones starts a fresh conversation with the number's agent (`agentTurn.reset`, in the phone's turn order) and gets a fixed confirmation (`RESET_REPLY`); no agent turn runs, and the message gets `handled_by = 'team-reset'`. From any other phone, or inside a sentence, it is an ordinary message. The agent knows nothing about it, so it has nothing to reveal: never put it in a prompt. The team's phones are set on the management center's WhatsApp page ("מספרי הצוות", `PUT /api/manage/whatsapp/team { phones }`) or the Builder MCP (`POST /whatsapp/team`); stored as digits with the country code, `050-…` becomes `97250…`.
- **Formatting.** Models write Markdown, and WhatsApp would show it raw. `meta.sendText` converts it first (`format.js`): `**bold**` → `*bold*`, `*italic*` → `_italic_`, `~~x~~` → `~x~`, bullets → `•`, `# heading` → a bold line, `[text](url)` → `text: url`, tables → plain lines, rules and HTML tags dropped. Code, numbered lists and `>` quotes stay. Like the RTL mark, it applies to the text sent, not the stored `text`.
- **Hebrew goes out right-to-left.** WhatsApp sets each line's direction from its first strong character, so a Hebrew line that opens with "Lybi" would show left-to-right. `meta.sendText` puts U+200F (RLM) at the start of every line that holds Hebrew letters; English-only lines are untouched. It runs on every text we send (agents and the default reply) after splitting, so every part gets it. The `sent` row's `text` is stored without the mark (the words as written); `payload.request` holds exactly what Meta got.
- **If Meta refuses**, the message gets `handle_error`, and the error center records `whatsapp / whatsapp_reply_failed`.

## Trigger messages (#1087)

The trigger engine knows nothing about channels: a trigger that speaks saves its message in the conversation. `outbox.deliver()` runs after every trigger clock tick (`POST /api/admin/triggers/tick`, its result under `whatsapp`) and reads what the engine recorded: `trigger_events` with outcome `spoke` and a `message_id`, on a conversation with `channel = 'whatsapp'`, matched in the last 30 minutes (nothing older is ever sent). A "Run now" on a trigger card is carried by the next tick.

- **Once per trigger event.** The event is claimed by a `sent` row (`handled_by = 'trigger'`, `payload.triggerEventId`, `messageId`) inside a transaction holding an advisory lock on the event, before Meta is called. A crash between the two loses that message rather than sending it twice. Long messages are split; every part is a `sent` row tied to the event.
- **Inside Meta's 24-hour window** (the person's last message to that number): sent as normal text.
- **Outside it** (#1094): the trigger's text is never tried. One of the number's picked templates goes instead (`templates.js`), and the row keeps its wamid, `payload.template` and the template's words:
  - only templates Meta APPROVED are sent — the status is read live from Meta (cached a minute), never stored;
  - **at most one per customer until they write again**: a later trigger while they are still silent is recorded as waiting (`handle_error` says a template already went out) — not an error;
  - **rotation per conversation**: the Nth template this conversation gets is the picked list's (N mod count)-th approved one;
  - when they reply the window is open again and the next trigger goes as text; missed triggers are not sent later;
  - **nothing picked** for the number: not sent, one `whatsapp / whatsapp_trigger_not_sent` (as before #1094);
  - **picked but none approved** (pending, rejected, deleted at Meta), Meta's template list unreachable, or Meta refusing the template: `whatsapp / whatsapp_trigger_failed` with the templates in its detail, and the row keeps why.
- **The number is no longer connected to the agent that spoke**: not sent, `whatsapp_trigger_not_sent`.
- **Meta refuses** a text: `whatsapp / whatsapp_trigger_failed`, and the row keeps the error.

## Sending a template from a conversation (#1101)

In the management center's conversation page, a WhatsApp conversation has "שליחת תבנית" (every-agent grant only): pick one of the WhatsApp account's APPROVED templates, fill its blanks (header, body, a URL button's ending; numbered or named), confirm, and it is sent to the conversation's phone from the conversation's number (`sendTemplate.js`, `GET / POST /api/manage/agents/:slug/conversations/:id/whatsapp-templates { name, language, values }`).

- **Like a trigger template**, it becomes the agent's message in the conversation (`messages`, role `assistant`, the filled words, `metadata.whatsappTemplate = { name, language, by }`), so the agent reads it from its next turn, and a `sent` row (`handled_by = 'manage'`, `msg_type = 'template'`, `payload.template` + `values`) joined to that message. Message and row are written in one transaction after Meta accepts; if that write fails the answer is 500 `sent_not_recorded` with the wamid (it went out: never send it again).
- **Only when the person's answer would come back here**: the phone must be answered by this conversation's agent on that number now, and this must be the person's newest conversation with it — else 409 `phone_elsewhere` / `newer_conversation` (the window says so before anything is picked). It runs in the phone's turn order (`agentTurn.inPhoneOrder`), so it never lands in the middle of a reply.
- **Not sendable from here**: templates with a media header, authentication (code) templates, and buttons other than quick replies, phone and URL. Meta's window rule doesn't apply to templates: one can go any time.
- Not in the Builder MCP: the MCP never puts words into a customer conversation.

## Where a message got to (#1100)

Every `sent` row carries `message_id`, the conversation message it carries (085): an agent reply's parts (the runtime's `assistant.message` gives its id), a trigger message, a template sent from the management center. Default replies and voice replies are not conversation messages and have none. `delivery.forConversation(id)` joins those rows to Meta's `status` rows by `wamid`: **sent** (Meta took it), **delivered**, **read**, or **failed** with Meta's reason (`errors[0]` title, details, code). A row without a wamid never reached Meta (a trigger message not sent): failed, with our own reason. A message in several parts is as far as its least advanced part; any failed part fails it. Shown next to each agent message in the management center's conversation page, and in the Builder MCP's transcript (`GET /conversations/<id>`). Migration 085 linked what was sent before it (trigger rows by `payload.triggerEventId`, agent replies by their words).

Picking the templates: the management center (WhatsApp → "כשהלקוח לא כתב יותר מיממה", `PUT /api/manage/whatsapp/numbers/:phoneNumberId/templates { templates: [{ name, language }] }`) or the Builder MCP (`POST /whatsapp/<phoneNumberId>/templates { "templates": ["<name>", ...] }`) — the whole list each time. Each one is checked against Meta's list; a template with variables, media or a dynamic button is refused (we send templates as they are). Any status may be picked: a pending one is shown as pending and is sent once Meta approves it. The templates themselves are written and approved in Meta.

## Environment

`WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_APP_SECRET` are both set in the environment's env file; the verify token is also pasted into the Meta app's WhatsApp → Configuration page. `WHATSAPP_ACCESS_TOKEN` is the system user's token, used for sending and for reading the numbers. `WHATSAPP_WABA_ID` is the WhatsApp Business Account whose numbers are listed.

## The record

`whatsapp_events` holds one row per event: `kind`, `wamid`, `status`, our number (`phone_number_id`), `from_phone` / `to_phone`, `contact_name`, `msg_type`, `text` (the words of a text, a caption, or a button or list reply), `occurred_at` (Meta's time) and `payload` (the object as Meta sent it).

- **Re-sends.** Meta re-sends until it gets a 200. The unique index on `(kind, wamid, status)` keeps a re-sent event as one row.
- **Who handled a message**: `handled_by`, `agent_id`, `conversation_id`, `handled_at` and `handle_error` on the message row; what we sent is a `sent` row with `reply_to` and `message_id` (the conversation message it carries, #1100).
- **An incoming message's own row** carries `message_id` too since #1118: the conversation message it became (the runtime's `conversation` event gives its id). Older rows have none.
- **Deleting (#1118).** `whatsapp_events` is a place in `builder/services/customerDataMap.js`: a deleted conversation or message takes its rows and their statuses, a deleted person every row of their phone and their match in `whatsapp_phone_agents`. Older rows are found by phone, number and exact words; when two rows have the same words both go, and a message whose row can't be found is counted as `whatsapp_not_found` in the result and the evidence. `events.js` writes nothing of a conversation or message that was deleted meanwhile.

## The old `/webhook`

`server.js` still has `GET/POST /webhook` (Freeda-era). It feeds `whatsapp/bridge.service.js`, which runs the legacy crew agent. On Lybi environments it is `hidden` (404). It stays as it is until a Builder agent answers WhatsApp here; then it is retired along with the bridge and `user-map.service.js`.
