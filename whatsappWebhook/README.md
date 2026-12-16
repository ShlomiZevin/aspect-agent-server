# WhatsApp webhook (#1037)

Where Meta's WhatsApp Cloud API delivers on a Lybi environment: incoming messages and the status updates of messages we sent. **Receiving only.** Nothing answers yet. Which Builder agent answers is still open (agenda #1056).

| File | What |
|---|---|
| `route.js` | `/api/whatsapp`, mounted in `server.js` **before** the JSON body parser, because Meta signs the raw bytes. |
| `signature.js` | Meta's two checks: the verify token (GET) and `X-Hub-Signature-256` (POST). Both fail closed. |
| `events.js` | Meta's body → one row per event in `whatsapp_events`, the store, and the list. |
| `db/migrations/082_whatsapp_events.sql` | The table (`run-082-whatsapp-events.js --env <id>`). |
| `scripts/test-whatsapp-webhook.js` | An offline battery. |

## Addresses

| | Door | |
|---|---|---|
| `GET /api/whatsapp/webhook` | public | Meta's verify call. It answers `hub.challenge` when `hub.verify_token` = `WHATSAPP_VERIFY_TOKEN`. |
| `POST /api/whatsapp/webhook` | public, locked by the signature | It checks the signature with `WHATSAPP_APP_SECRET`, stores the events, then answers 200. A wrong or missing signature gets 401, and nothing is stored. With no secret set the answer is 503. If the events can't be stored the answer is 500, Meta re-sends, and the error center gets `whatsapp / whatsapp_webhook_failed`. |
| `GET /api/whatsapp/events` | staff | Newest first. Filters: `?kind=message\|status\|error\|other&from=<phone>&limit=&before=`. |

## Environment

`WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_APP_SECRET` are both set in the environment's env file, and both are pasted into the Meta app's WhatsApp → Configuration page. Sending (not this folder) uses `WHATSAPP_ACCESS_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` through `whatsapp/whatsapp.service.js`.

## The record

`whatsapp_events` holds one row per event: `kind`, `wamid`, `status`, our number (`phone_number_id`), `from_phone` / `to_phone`, `contact_name`, `msg_type`, `text` (the words of a text, a caption, or a button or list reply), `occurred_at` (Meta's time) and `payload` (the object as Meta sent it).

- **Re-sends.** Meta re-sends until it gets a 200. The unique index on `(kind, wamid, status)` keeps a re-sent event as one row.
- **Hooking an agent in later.** The answering columns `agent_id`, `conversation_id`, `handled_at` and `handle_error` are empty today. An answerer would pick unhandled messages (index `whatsapp_events_unhandled`), open or continue a Builder conversation for `from_phone`, reply through `whatsapp/whatsapp.service.js`, and fill those columns.

## The old `/webhook`

`server.js` still has `GET/POST /webhook` (Freeda-era). It feeds `whatsapp/bridge.service.js`, which runs the legacy crew agent. On Lybi environments it is `hidden` (404). It stays as it is until a Builder agent answers WhatsApp here; then it is retired along with the bridge and `user-map.service.js`.
