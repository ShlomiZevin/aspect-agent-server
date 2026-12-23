-- 083 — WhatsApp numbers ↔ agents (#1037).
--
-- The environment's WhatsApp numbers live at Meta (the WABA's phone_numbers);
-- this table holds only what is ours: which Builder agent answers each one.
-- A number has at most one agent (the primary key); an agent may hold
-- several numbers. No row, or agent_id NULL = nobody answers: the number
-- sends the default reply. Not in the agent document on purpose: a number
-- belongs to the environment (its Meta account), so copying or duplicating
-- an agent never carries it.
-- See aspect-agent-server/whatsappWebhook/README.md.

CREATE TABLE IF NOT EXISTS whatsapp_numbers (
  phone_number_id  varchar(64)  PRIMARY KEY,        -- Meta's id of the number
  agent_id         varchar(64),                     -- builder_agents.id; NULL = default reply
  display_phone    varchar(32),                     -- as Meta showed it when last changed
  connected_by     varchar(255),
  connected_at     timestamp,
  updated_at       timestamp    NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_numbers_agent ON whatsapp_numbers (agent_id) WHERE agent_id IS NOT NULL;

-- Every change of who answers a number: who, when, from where.
CREATE TABLE IF NOT EXISTS whatsapp_number_changes (
  id               varchar(64)  PRIMARY KEY,
  phone_number_id  varchar(64)  NOT NULL,
  display_phone    varchar(32),
  from_agent_id    varchar(64),                     -- NULL = it was on the default reply
  to_agent_id      varchar(64),                     -- NULL = back to the default reply
  changed_by       varchar(255),
  via              varchar(20)  NOT NULL,           -- manage | mcp | builder | agent-deleted
  changed_at       timestamp    NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_number_changes_at ON whatsapp_number_changes (changed_at DESC);

-- What we sent back: kind 'sent' rows in whatsapp_events, linked to the
-- message they answer; who answered (default-reply | agent) on that message.
ALTER TABLE whatsapp_events ADD COLUMN IF NOT EXISTS reply_to   varchar(64);   -- the whatsapp_events.id it answers
ALTER TABLE whatsapp_events ADD COLUMN IF NOT EXISTS handled_by varchar(30);   -- default-reply | agent
CREATE INDEX IF NOT EXISTS whatsapp_events_reply_to ON whatsapp_events (reply_to) WHERE reply_to IS NOT NULL;
