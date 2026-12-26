-- 085 — WhatsApp: a customer's phone matched to an agent (#1092 / #1095), and
-- which conversation message each message we sent carries (#1100 / #1101).
-- See aspect-agent-server/whatsappWebhook/README.md. Needs 082 + 083 first.

-- ── A phone ↔ agent on one of our numbers ─────────────────────────────
-- A message from a matched phone is answered by its agent; any other phone
-- by the number's own agent (whatsapp_numbers), as before. One agent per
-- phone per number (the primary key). Deleting an agent removes its matches
-- (the foreign key). Not in the agent document: a copy never carries it.
CREATE TABLE IF NOT EXISTS whatsapp_phone_agents (
  phone_number_id  varchar(64)  NOT NULL,          -- our number (Meta's id)
  phone            varchar(32)  NOT NULL,          -- the customer's phone: digits with the country code, as Meta sends `from`
  agent_id         varchar(64)  NOT NULL REFERENCES builder_agents(id) ON DELETE CASCADE,
  created_by       varchar(255),
  created_at       timestamp    NOT NULL DEFAULT now(),
  updated_by       varchar(255),
  updated_at       timestamp    NOT NULL DEFAULT now(),
  PRIMARY KEY (phone_number_id, phone)
);
CREATE INDEX IF NOT EXISTS whatsapp_phone_agents_agent ON whatsapp_phone_agents (agent_id);

-- ── A sent row → the conversation message it carries ──────────────────
-- An agent reply (each of its parts), a trigger message, a template sent
-- from the management center. Delivery statuses join the sent row by wamid.
-- NULL = not a conversation message (the default reply, the #reset answer).
ALTER TABLE whatsapp_events ADD COLUMN IF NOT EXISTS message_id integer;   -- messages.id
CREATE INDEX IF NOT EXISTS whatsapp_events_conversation ON whatsapp_events (conversation_id) WHERE conversation_id IS NOT NULL;

-- What was sent before 085:
-- 1. trigger messages: the first part carries payload.messageId, every part its trigger event.
UPDATE whatsapp_events SET message_id = (payload->>'messageId')::int
 WHERE kind = 'sent' AND message_id IS NULL AND payload->>'messageId' ~ '^[0-9]+$';
UPDATE whatsapp_events w SET message_id = te.message_id
  FROM trigger_events te
 WHERE w.kind = 'sent' AND w.message_id IS NULL AND w.handled_by = 'trigger'
   AND te.id = w.payload->>'triggerEventId' AND te.message_id IS NOT NULL;
-- 2. agent replies: the reply in the same conversation that holds the part's words,
--    the newest written before it went out.
UPDATE whatsapp_events w SET message_id = (
    SELECT m.id FROM messages m
     WHERE m.conversation_id = w.conversation_id AND m.role = 'assistant'
       AND position(w.text in m.content) > 0
       AND m.created_at <= w.received_at + interval '5 minutes'
     ORDER BY m.created_at DESC, m.id DESC LIMIT 1)
 WHERE w.kind = 'sent' AND w.message_id IS NULL AND w.handled_by = 'agent'
   AND w.conversation_id IS NOT NULL AND w.text IS NOT NULL AND w.text <> '';
