/**
 * Where customer data lives (board #1029) — the ONE declared list.
 *
 * `customerDeletion.js` deletes by walking PLACES in order;
 * `scripts/test-customer-deletion.js` fails when a table with a column that
 * points at a person, a conversation or a message exists in the schema, a
 * migration or inline DDL and is declared neither here nor in NOT_CUSTOMER.
 * Adding such a table = add it to one of the two lists, in the same change.
 *
 * A place is done to rows found `by`:
 *   conversation  rows of the conversations being deleted
 *   user          rows of the person being deleted
 *   message       rows of the single messages being deleted
 * Each is { match, set? }: `match` is the WHERE; with `set` the row is kept
 * and unlinked / blanked, without it the row is deleted.
 *
 * Parameters in the SQL (bound by name, see customerDeletion.bind):
 *   :conv     int[]   conversation ids
 *   :convKey  text[]  the same ids as text (llm_usage, test_runs keep text)
 *   :convExt  text[]  their external ids (V1 conversations only)
 *   :user     int     the person
 *   :userKey  text[]  the person as llm_usage spells them: id or external id
 *   :userExt  text[]  their external id alone
 *   :userPhone text[] the phone of a WhatsApp user (digits, from 'wa_<phone>'), else none
 *   :msg      int[]   message ids
 *
 * `columns` = every identifying column of the table. A step whose table or
 * column does not exist in this database is skipped (Aspect's database has
 * none of the Lybi-only tables) — except `core`, without which nothing runs.
 *
 * ── Retention (dataRetention.js) ─────────────────────────────────────
 * An environment may keep each KIND of data for a set number of days
 * (RETENTION_KINDS). Its sweep reads THIS list, so deleting and retention
 * can never disagree about where the data is:
 *   conversations  the place's `conversation` step — the whole conversation
 *                  goes, exactly as a person deleting it
 *   fields / context / runs
 *                  `retention[kind]` — { match, set? } on rows of conversations
 *                  that have been quiet for that kind's period; only `:conv`
 *                  may be used there
 * Every place with a `conversation` step declares `retention`: those steps,
 * or a sentence saying why only the conversations period reaches it.
 * `scripts/test-retention.js` fails when one does not.
 */

const RETENTION_KINDS = ['conversations', 'fields', 'context', 'runs'];

// The Builder memory blob (runtime/builderMemory.js): `memory` (+ `handled`,
// field setup) are the FIELDS; these sections are the CONTEXT. `runCounts`
// is bookkeeping (numbers per add-on, the AddonFilter cap) and stays, as do
// the offline counters (namespace builder_offline).
const CONTEXT_SECTIONS = ['thinking', 'summary', 'retrieval', 'panels', 'profilerPanels'];
const KEEPS_WITHOUT_FIELDS = [...CONTEXT_SECTIONS, 'runCounts'];
const sqlList = list => `ARRAY[${list.map(k => `'${k}'`).join(', ')}]::text[]`;
const MEMORY_ROW = `conversation_id = ANY(:conv) AND namespace = 'builder_memory' AND jsonb_typeof(data) = 'object'`;

// HQ and other internal tools write llm_usage rows whose conversation_id is a
// number from ANOTHER table (hq_worker_conversations). Never match those.
const USAGE_OURS = `agent_name IS DISTINCT FROM 'hq'`;
const MESSAGES_OF_CONV = 'SELECT id FROM messages WHERE conversation_id = ANY(:conv)';

// ── whatsapp_events ──
// What Meta sent us and what we sent: a second copy of the words, with the
// phone and the name. A row is found by its conversation / message; what a
// row could not be linked to is found by what it says:
//   status rows   carry the phone and join their 'sent' row by wamid only
//   incoming rows without a message id (written before the link existed), or
//                 whose turn failed: the same phone, number and exact words
// Two rows with the same words can't be told apart: both go.
const trimmed = c => `regexp_replace(${c}, '^\\s+|\\s+$', '', 'g')`;
const WA_SAME_PHONE = `c.metadata->'whatsapp'->>'phone' = whatsapp_events.from_phone AND c.metadata->'whatsapp'->>'phoneNumberId' = whatsapp_events.phone_number_id`;
const WA_SAME_WORDS = `m.role = 'user' AND ${trimmed('m.content')} = ${trimmed('whatsapp_events.text')}`;
const waStatusesOf = sent => `(kind = 'status' AND wamid IN (SELECT s.wamid FROM whatsapp_events s WHERE s.kind = 'sent' AND ${sent}))`;
const WHATSAPP = {
  conversation: `conversation_id = ANY(:conv) OR ${waStatusesOf('s.conversation_id = ANY(:conv)')}
    OR (kind = 'message' AND conversation_id IS NULL AND EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE c.id = ANY(:conv) AND ${WA_SAME_PHONE} AND ${WA_SAME_WORDS}))`,
  message: `message_id = ANY(:msg) OR ${waStatusesOf('s.message_id = ANY(:msg)')}
    OR (kind = 'message' AND message_id IS NULL AND EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = ANY(:msg) AND ${WA_SAME_WORDS}
           AND (whatsapp_events.conversation_id = c.id OR (whatsapp_events.conversation_id IS NULL AND ${WA_SAME_PHONE}))))`,
};

const PLACES = [
  { // Every add-on run: the full prompt, the output, panels and profiler runs.
    table: 'addon_runs', columns: ['conversation_id', 'message_id'],
    conversation: { match: 'conversation_id = ANY(:conv)' },
    // `message` is special (turns, silent runs) — customerDeletion.deleteMessages.
    retention: { runs: { match: 'conversation_id = ANY(:conv)' } },
  },
  { // Fields, thinking, summaries, Live Brain, Profiler; user-level rows too.
    table: 'context_data', columns: ['user_id', 'conversation_id'],
    conversation: { match: 'conversation_id = ANY(:conv)' },
    user: { match: 'user_id = :user' },
    // The blob stays a blob of the canonical shape: an emptied section is
    // `{}`, never a missing key (a blob without `memory` reads as a legacy
    // one). A legacy blob — domains at the root — is all fields.
    retention: {
      fields: {
        match: `${MEMORY_ROW} AND (data->'memory' IS DISTINCT FROM '{}'::jsonb OR data ? 'handled')`,
        set: `data = jsonb_build_object('memory', '{}'::jsonb) || COALESCE((SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(data) e WHERE e.key = ANY(${sqlList(KEEPS_WITHOUT_FIELDS)})), '{}'::jsonb)`,
      },
      context: {
        match: `${MEMORY_ROW} AND EXISTS (SELECT 1 FROM jsonb_each(data) e WHERE e.key = ANY(${sqlList(CONTEXT_SECTIONS)}) AND e.value <> '{}'::jsonb)`,
        set: `data = data || '${JSON.stringify(Object.fromEntries(CONTEXT_SECTIONS.map(k => [k, {}])))}'::jsonb`,
      },
    },
  },
  { // Freeda symptom tracking.
    table: 'user_symptoms', columns: ['user_id', 'conversation_id'],
    conversation: { match: 'conversation_id = ANY(:conv)' },
    user: { match: 'user_id = :user' },
    retention: 'Freeda (V1) only; a Lybi conversation has none',
  },
  { // What a trigger said and the field values its filter read.
    table: 'trigger_events', columns: ['conversation_id', 'message_id'],
    conversation: { match: 'conversation_id = ANY(:conv)' },
    // The row is also the nudge counter: one deleted message must not make
    // the trigger fire again, so it stays with its words blanked.
    message: { match: 'message_id = ANY(:msg)', set: 'message_id = NULL, brief_used = NULL, filter_result = NULL' },
    // Same for retention: the counter stays (the message is still there), the words go.
    retention: {
      runs: {
        match: 'conversation_id = ANY(:conv) AND (brief_used IS NOT NULL OR filter_result IS NOT NULL OR match_reason IS NOT NULL OR error IS NOT NULL)',
        set: 'brief_used = NULL, filter_result = NULL, match_reason = NULL, error = NULL',
      },
    },
  },
  { // Error texts may quote the conversation.
    table: 'error_events', columns: ['conversation_id', 'message_id'],
    conversation: { match: 'conversation_id = ANY(:conv)' },
    message: { match: 'message_id = ANY(:msg)' },
    retention: { runs: { match: 'conversation_id = ANY(:conv)' } },
  },
  { // Detector ids only, never text: the statistic stays, the link goes.
    table: 'protection_events', columns: ['conversation_id'],
    conversation: { match: 'conversation_id = ANY(:conv)', set: 'conversation_id = NULL' },
    retention: 'detector ids only, no words: unlinked when the conversation goes',
  },
  { // Cost rows: the money stays; the ids (an external id may hold a phone) go.
    table: 'llm_usage', columns: ['conversation_id', 'user_id'],
    conversation: { match: `conversation_id = ANY(:convKey || :convExt) AND ${USAGE_OURS}`, set: 'conversation_id = NULL, user_id = NULL' },
    user: { match: `user_id = ANY(:userKey) AND ${USAGE_OURS}`, set: 'conversation_id = NULL, user_id = NULL' },
    retention: 'cost rows, no words: unlinked when the conversation goes',
  },
  { // Feedback text and contact details.
    table: 'message_feedback', columns: ['assistant_message_id', 'user_message_id', 'created_by'],
    conversation: { match: `assistant_message_id IN (${MESSAGES_OF_CONV}) OR user_message_id IN (${MESSAGES_OF_CONV})` },
    user: { match: 'created_by = :user' },
    message: { match: 'assistant_message_id = ANY(:msg) OR user_message_id = ANY(:msg)' },
    retention: 'feedback on the messages: goes with the conversation',
  },
  {
    table: 'thinking_steps', columns: ['conversation_id', 'message_id'],
    conversation: { match: `conversation_id = ANY(:conv) OR message_id IN (${MESSAGES_OF_CONV})` },
    message: { match: 'message_id = ANY(:msg)' },
    retention: { runs: { match: 'conversation_id = ANY(:conv)' } },
  },
  { // Files attached in a V1 / Aspect chat — the bytes are in the row.
    table: 'chat_attachments', columns: ['conversation_external_id', 'user_external_id'],
    conversation: { match: 'conversation_external_id = ANY(:convExt)' },
    user: { match: 'user_external_id = ANY(:userExt)' },
    retention: 'V1 / Aspect chats only; a Lybi conversation has none',
  },
  { // The WhatsApp log (#1037): before messages and conversations, which it is matched against.
    table: 'whatsapp_events', columns: ['conversation_id', 'message_id'],
    conversation: { match: WHATSAPP.conversation },
    user: { match: 'from_phone = ANY(:userPhone) OR to_phone = ANY(:userPhone)' },
    message: { match: WHATSAPP.message },
    retention: 'a second copy of the messages: goes with the conversation',
  },
  { // Which agent answers this person's phone (#1092).
    table: 'whatsapp_phone_agents', columns: ['phone'],
    user: { match: 'phone = ANY(:userPhone)' },
  },
  { // Simulation jobs: the job and its script are test setup and stay; the
    // pointer to the deleted conversation goes (kept in JSON, no column).
    table: 'test_runs', columns: [],
    conversation: { match: `type = 'simulation' AND input->>'conversationId' = ANY(:convKey)`, set: `input = input - 'conversationId'` },
    retention: 'test setup: its pointer goes when the conversation goes',
  },
  { // Alfred's apply log belongs to an Alfred chat (conversations.kind 'alfred').
    table: 'alfred_apply_jobs', columns: ['chat_id', 'owner_user_id'],
    conversation: { match: 'chat_id = ANY(:conv)' },
    retention: 'Alfred chats are not customer conversations and are never swept',
  },
  // Who wrote a V1 prompt / crew: configuration, kept without the person.
  { table: 'crew_prompts', columns: ['created_by'], user: { match: 'created_by = :user', set: 'created_by = NULL' } },
  { table: 'crew_members', columns: ['created_by'], user: { match: 'created_by = :user', set: 'created_by = NULL' } },
  {
    table: 'messages', core: true, columns: ['conversation_id'],
    conversation: { match: 'conversation_id = ANY(:conv)' },
    message: { match: 'id = ANY(:msg)' },
    retention: 'the conversation itself: its messages go only with it, never one by one',
  },
  {
    table: 'users', core: true, columns: ['external_id', 'email', 'phone', 'whatsapp_conversation_id'],
    conversation: { match: 'whatsapp_conversation_id = ANY(:conv)', set: 'whatsapp_conversation_id = NULL' },
    retention: 'the pointer goes when the conversation goes; the person stays',
  },
  { // After everything that points at it. `metadata.name` starts as the
    // first 60 characters of the customer's first message.
    table: 'conversations', core: true, columns: ['user_id', 'external_id', 'openai_conversation_id'],
    conversation: { match: 'id = ANY(:conv)' },
    retention: 'the conversation itself',
  },
  { table: 'users', core: true, columns: [], user: { match: 'id = :user' } },
];

/**
 * Tables with an identifying-looking column that hold nothing of a Lybi
 * customer. Each says why — "why" is what the next person checks.
 */
const NOT_CUSTOMER = {
  access_keys: 'sign-in (#1027): MCP keys of the team',
  agent_log: 'change log of agent configuration; source_chat_id / source_msg_id point at Alfred chats',
  allowed_emails: 'staff / client sign-in invitations',
  am_blockers: 'Aspect management: employees',
  am_client_notes: 'Aspect management: business clients',
  am_people: 'Aspect management: employees',
  am_projects: 'Aspect management: business clients',
  am_quotes: 'Aspect management: business clients',
  am_time_entries: 'Aspect management: employees',
  builder_people: 'sign-in (#1027): the people who build agents',
  builder_projects: 'owner = the builder who made the agent',
  builder_workspaces: 'owner = the builder',
  customer_deletions: 'the evidence of deletions: internal numbers and counts only',
  customer_note_seen: 'Aspect task board: release notes seen by a business user',
  gate_records: 'bank records of before #1035 (external_ref); not linked to a user or a conversation, read only — nothing is added any more',
  hq_jobs: 'internal HQ workers; their own conversations table',
  hq_media: 'internal HQ workers; their own conversations table',
  hq_reports: 'internal HQ workers; their own conversations table',
  hq_worker_files: 'internal HQ workers; their own conversations table',
  hq_worker_messages: 'internal HQ workers; their own conversations table',
  hq_worker_conversations: 'internal HQ workers',
  intelligence_insights: 'Aspect Intelligence: business users',
  manage_access: 'staff grants to the management center',
  module_chat_proposals: 'Aspect modules: business users',
  repo_entries: 'owner = the builder',
  task_attachments: 'the task board',
  // Aspect BI schemas (retail data loaded from the client's own systems), not people chatting with an agent:
  'aspect.sales': 'Aspect demo retail data',
};

/** Aspect BI datasets are created per client by these scripts, in their own schemas. */
const NOT_CUSTOMER_SOURCES = [
  /^scripts\/(create|reload|load|seed)-/,
  /^scripts\/cloud-sql\//,
];

module.exports = { PLACES, NOT_CUSTOMER, NOT_CUSTOMER_SOURCES, RETENTION_KINDS, CONTEXT_SECTIONS };
