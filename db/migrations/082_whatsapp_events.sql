-- 082 — WhatsApp inbound (#1037): every event Meta's Cloud API sends to our
-- webhook (/api/whatsapp/webhook) — incoming messages and the status
-- updates of messages we sent — one row each, as Meta sent it.
--
-- Receiving only. Nobody answers yet: which Builder agent answers is open
-- (agenda #1056). When one does, it claims a row's message by filling the
-- "answering" columns (agent_id, conversation_id, handled_at, handle_error).
-- See aspect-agent-server/whatsappWebhook/README.md.

CREATE TABLE IF NOT EXISTS whatsapp_events (
  id               varchar(64)  PRIMARY KEY,
  kind             varchar(20)  NOT NULL,        -- message | status | error
  wamid            varchar(255),                 -- Meta's message id (a status: the message it is about)
  status           varchar(30),                  -- a status: sent | delivered | read | failed ...
  phone_number_id  varchar(64),                  -- our number's id (metadata.phone_number_id)
  display_phone    varchar(32),                  -- our number as shown
  waba_id          varchar(64),                  -- the WhatsApp Business Account (entry.id)
  from_phone       varchar(32),                  -- a message: who sent it
  to_phone         varchar(32),                  -- a status: who we sent to (recipient_id)
  contact_name     varchar(255),                 -- the sender's WhatsApp profile name
  msg_type         varchar(30),                  -- text | image | audio | document | button | interactive | reaction | ...
  text             text,                         -- the words: text body, caption, button / list reply title
  occurred_at      timestamp,                    -- Meta's timestamp (UTC)
  received_at      timestamp    NOT NULL DEFAULT now(),
  payload          jsonb        NOT NULL,        -- the message / status / error object as Meta sent it
  -- Answering (later): which agent took the message, in which conversation
  agent_id         varchar(64),                  -- builder_agents.id
  conversation_id  integer,                      -- conversations.id
  handled_at       timestamp,
  handle_error     text
);

-- Meta re-sends an event until it gets a 200: the same message / status twice is one row.
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_events_once
  ON whatsapp_events (kind, wamid, COALESCE(status, ''))
  WHERE wamid IS NOT NULL;
CREATE INDEX IF NOT EXISTS whatsapp_events_received ON whatsapp_events (received_at DESC);
CREATE INDEX IF NOT EXISTS whatsapp_events_from ON whatsapp_events (from_phone, received_at DESC);
CREATE INDEX IF NOT EXISTS whatsapp_events_unhandled ON whatsapp_events (received_at)
  WHERE kind = 'message' AND handled_at IS NULL;
