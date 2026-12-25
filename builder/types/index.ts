/**
 * Builder JSON document types — CANONICAL source of truth.
 *
 * Edit THIS file. The client gets a synced copy at
 * `aspect-react-client/src/builder/types/index.ts` via the client's
 * `sync-types` script (runs on postinstall / predev / prebuild). The
 * client copy is gitignored — don't edit it; your changes will be
 * overwritten on the next sync.
 *
 * Why server-owned: Alfred's `patchGenerator.js` and the runtime
 * `BUILDER_V2_SCHEMA.md` doc both reference these types; making the
 * server the canonical home means the file ships inside the Docker
 * build context (no cross-folder reads). The client mirrors at build
 * time — it's the consumer, not the owner.
 *
 * Storage model: each ProjectDoc / AgentDoc / CrewDoc is a single JSON
 * document persisted as one row in its own table. During the builder
 * session they live in memory and localStorage as drafts.
 *
 * Plugin configs live INSIDE the crew doc as opaque `config` blobs keyed
 * by `pluginId`. The plugin registry knows how to render/validate each.
 */

export type ID = string;

// ─── Provider / Model ──────────────────────────────────────────────

export interface ModelRef {
  providerId: string;
  modelId: string;
}

/** Where an agent's model calls go — see {@link AgentDoc.modelRoute} (task #984). */
export type ModelRoute = 'direct' | 'vertex';

// ─── Data protection (task #986) ───────────────────────────────────
// Code-only detectors (no model) that stop a customer message holding
// sensitive personal data BEFORE it is saved or reaches any model — in the
// browser before sending, and on the server for every channel. The
// detector list itself is builder/protection/detectors.mjs (shared by
// server and client). See BUILDER_V2.md #62.

/** One detector of builder/protection/detectors.mjs. */
export type DataProtectionDetectorId =
  | 'il_id' | 'credit_card' | 'iban' | 'bank_account' | 'passport' | 'phone' | 'email';

/**
 * Agent-level data protection — `AgentBody.dataProtection`. Absent = off
 * (empty == absent, so agents saved before #986 never look dirty).
 */
export interface DataProtectionSettings {
  /** Master switch. Off (or absent) = no message is ever stopped. */
  enabled: boolean;
  /**
   * Per-detector switches. A detector not listed takes its default:
   * on for il_id / credit_card / iban, off for bank_account / passport /
   * phone / email (passport and bank account match only right after a
   * word such as "דרכון" / "חשבון", they have no check digit).
   */
  detectors?: Partial<Record<DataProtectionDetectorId, boolean>>;
  /** The fixed message the customer sees. Empty / absent → the built-in text. */
  blockedMessage?: { he?: string; en?: string };
}

/**
 * Crew-level override — `CrewBody.dataProtection`. Only detector switches,
 * laid over the agent's for messages that arrive while this crew is the
 * current one (e.g. `{ detectors: { il_id: false } }` in the crew that
 * collects the ID). It can't turn protection on when the agent has it off.
 * Absent = follow the agent.
 */
export interface CrewDataProtection {
  detectors?: Partial<Record<DataProtectionDetectorId, boolean>>;
}

// ─── Voice in the chats (board #1072) ───────────────────────────────
// Not live voice: turn by turn, in the agent's customer chat and Builder chat.
// The rules (defaults, checks, the stored form) are builder/voice/voiceSettings.mjs,
// shared by server and client. See BUILDER_V2.md (Voice in the chats).

/**
 * Agent-level voice — `AgentBody.voice`. Absent = off (empty == absent, so
 * agents saved before #1072 never look dirty).
 */
export interface VoiceSettings {
  /** Master switch. Off (or absent) = no microphone, no "Listen". */
  enabled: boolean;
  /** The microphone in the message box: a recording is written out and sent as the person's message. Absent = on. */
  record?: boolean;
  /** "Listen" on every answer of the agent: the saved answer read aloud. Absent = on. */
  readAloud?: boolean;
  /** ElevenLabs voice id. Absent = Danit (a native Hebrew voice). */
  voiceId?: string;
  /** 'he' (absent) or 'en'. */
  language?: 'he' | 'en';
  /** Pronunciation: written word or phrase → how the voice should get it (may carry niqqud or a Latin spelling). */
  say?: Record<string, string>;
}

// ─── Fields (used by Field Extractor and any future addon that produces fields) ──

export type FieldType = 'string' | 'int' | 'enum' | 'boolean';

/** Where a field value comes from.
 *
 *  - 'explicit' — only when the user literally says it (collected at
 *                 runtime by an extractor).
 *  - 'inferred' — can be concluded from conversation patterns
 *                 (collected at runtime by an extractor).
 *  - 'pinned'   — pre-set at authoring time via `FieldDef.defaultValue`.
 *                 NOT collected at runtime; the runtime seeds the
 *                 field's memory slot with `defaultValue` at the start
 *                 of every turn if no value is already present.
 *                 Conversation-level overrides (the chat header swap
 *                 chip, the brain panel value picker) win because the
 *                 seed only fires when the slot is empty.
 *                 Used for organizational KB selectors (e.g. which
 *                 bank the agent is acting as). Only meaningful when
 *                 `type === 'enum'`; readers should treat a non-enum
 *                 pinned field as a no-op. */
export type FieldSource =
  | 'explicit'
  | 'inferred'
  | 'pinned';

/**
 * Where the field lives in the JSON.
 *  - 'agent': stored on `AgentBody.fields[]` — visible from any crew.
 *  - 'crew':  stored on `CrewBody.fields[]` — visible only in its
 *             owning crew.
 *
 * Scope is determined by *location* (which array the FieldDef lives
 * in), not by a tag on the field itself. So `FieldDef` doesn't carry
 * `scope` — that would let it drift from reality. Hooks compute it
 * by asking "where did I find this field?".
 */
export type FieldScope = 'agent' | 'crew';

export interface FieldDef {
  id: ID;
  name: string;                 // canonical key, snake_case
  type: FieldType;
  source: FieldSource;
  /** Free-text guidance on how to extract this field. Field-specific
   *  copy (e.g. "find the customer's PRIMARY motive"); shared
   *  per-value knowledge belongs on the enum's sections, not here. */
  howToExtract: string;
  /** Only for `type: 'enum'` — references an `EnumTypeDef.id` on
   *  `AgentDoc.enums[]`. Multiple fields can point at the same enum
   *  type; the per-value knowledge (values list, umbrella, sections)
   *  lives on the enum, not duplicated per field. Empty/undefined
   *  while type === 'enum' means "type is enum but no concrete enum
   *  picked yet" — the field is authoring-only until wired. */
  enumType?: ID;
  /**
   * Several values (task #947). Only for `type: 'enum'` (a Choice or a
   * Targeted KB); ignored on a `pinned` field. Absent / false = one value,
   * exactly as before.
   *
   * When true the field's memory value is a LIST of the enum's values
   * (`string[]`), de-duplicated and kept in the enum's authored order —
   * no ranking. An empty selection is never stored.
   *
   *  - Writing (any add-on, Rules included): what is written is the WHOLE
   *    new selection and replaces the old one. Update / remove a value =
   *    write the list without it; `[]` (or the Rules Clear action) clears
   *    the field; leaving the key out changes nothing. A single string is
   *    a list of one. Each member must be one of the enum's values — a
   *    wrong member is dropped (shown under `rejectedWrites` on the run),
   *    the right ones are kept.
   *  - `{{dc:FIELD}}` / `{{dc:FIELD:SECTION}}` / `{{dc:FIELD:*}}` render one
   *    block per selected value, each headed with its value
   *    (`### value` / `### value — SECTION`); unselected values are never
   *    injected. `{{field:FIELD}}` reads `a, b`.
   *  - Conditions treat the list as "contains" — see {@link FieldOp}.
   *  - A stored single value read through a multi field is a list of one,
   *    so switching the flag needs no migration.
   */
  multiple?: boolean;
  /**
   * Optional memory grouping. Blank/undefined = "(no domain)" — the
   * field is still captured to a `general` bucket at runtime, just
   * not surfaced under a named group.
   */
  domain?: string;
  /**
   * Free-text author note. Builder-side ONLY — the runtime never
   * reads it, never injects it into a prompt, never sends it to the
   * LLM. Just a place for the user to write down what this field
   * means in their head. Useful when the field name is terse and
   * the "how to extract" is about extraction mechanics, not meaning.
   */
  definition?: string;
  /**
   * Cross-domain grouping tags. Each entry is a name in `agent.tags`.
   * A field can carry several tags; a tag can be shared across fields
   * from different domains. The `{{tag:NAME}}` family of tokens walks
   * the agent's fields filtered by tag membership.
   *
   * Lowercased, trimmed, no spaces — same validator as field name.
   * Order preserved; deduped on save.
   */
  tags?: string[];
  /**
   * Pre-set value used when `source === 'pinned'`. Read at conversation
   * start: the runtime seeds memory[domain][name] with this value if
   * the slot is empty. Conversation-level memory writes (e.g. the
   * builder chat header swap chip) override it because the seed only
   * fires when the slot is undefined.
   *
   * Only meaningful for `type === 'enum'` + `source === 'pinned'`.
   * For other combinations, readers should treat this as a no-op;
   * it's optional so the schema stays back-compat with every existing
   * FieldDef on the wire.
   */
  defaultValue?: string;
  /**
   * Field setup (#1022): what happens to the field AFTER it was collected.
   * Absent, or a key left out = as always. Collecting it does not change: the
   * model reads the message when it arrives. Runtime: fieldHandling.js and
   * messageHandling.js. Not for pinned fields.
   */
  handling?: FieldHandling;
}

export interface FieldHandling {
  /** What the next steps get from the field. `part` = the last 4 digits or the
   *  first word; `code` = a code that stands for it in this conversation;
   *  `nothing` = only that it was collected. Rules, transitions and filters
   *  read what is saved, not this. `{{dc:FIELD}}` injects only on `value`. */
  steps?: 'value' | 'part' | 'code' | 'nothing';
  /** What is kept in the conversation's memory. `steps` = only what the steps
   *  got; `none` = only that it was collected. The turn that collected it has
   *  the value until it ends. */
  save?: 'value' | 'steps' | 'none';
  /** The customer's message it was written in, when the turn is over. `hide` =
   *  the words, where they are found as collected (Explicit String / Integer
   *  only); `remove` = its whole text. */
  message?: 'keep' | 'hide' | 'remove';
}

// ─── Parameters (static agent-wide values) ────────────────────────

/**
 * A static, agent-scoped value the user declares once and references
 * from any prompt-based addon. Parameters are the static counterpart
 * to fields: fields come from the conversation (extracted/inferred per
 * turn), parameters come from configuration and never change at runtime.
 *
 * Examples: the bank's display name, a support phone number, a
 * regulatory disclaimer string.
 *
 * Picker UX: rendered alongside fields in the `#` mention menu so users
 * can mix them into prompts the same way (`#bankName`).
 */
export interface ParameterDef {
  id: ID;
  /** Canonical key — lowerCamelCase, used as the `#` mention token. */
  name: string;
  /** The configured value substituted into prompts at runtime. Plain
   *  string today; extend to typed values later if a real need shows up. */
  value: string;
  /** Optional one-line description shown in the picker. */
  description?: string;
}

// ─── Addons (plugins inside a crew) ────────────────────────────────

/**
 * Where an addon instance runs. Chosen by the user when adding the
 * instance — not a fixed property of the plugin. A single plugin
 * (e.g. Field Extractor) may run in different lanes in different
 * crews.
 */
export type AddonLane = 'main' | 'background' | 'offline';

/**
 * How much past conversation to inject into the step's prompt.
 *
 *  - `none`               — no history.
 *  - `last_n`             — last N messages.
 *  - `full`               — every message (legacy alias for `all`).
 *  - `all`                — every message in the conversation.
 *  - `since_transition`   — messages strictly after the last crew
 *                           transition (falls back to `all` if no
 *                           transition has happened yet).
 *  - `since_summarizer`   — messages strictly after the named
 *                           summarizer's last run watermark (falls
 *                           back to `all` if the summarizer has
 *                           never fired or doesn't exist).
 *                           `summarizerName` holds the summarizer's
 *                           DOMAIN (its `brain.summary` slot — see
 *                           `SummarizerConfig.domain`), not its label.
 *
 * Resolution lives in `historyService.js`. New modes apply to EVERY
 * addon, not just summarizers — a regular Thinker can read
 * `since_summarizer: main` to see just the messages a checkpoint
 * hasn't covered yet.
 */
export type HistoryMode =
  | { mode: 'none' }
  | { mode: 'all' }
  | { mode: 'last_n'; n: number }
  | { mode: 'full' }                                          // legacy alias for `all`
  | { mode: 'since_transition' }
  | { mode: 'since_summarizer'; summarizerName: string };

/**
 * Why and when an OFFLINE-lane addon fires. Required for any addon
 * on the `offline` lane; ignored on `main` / `background` lanes.
 *
 *  - `every_n_messages` — fire after every N user-message-plus-reply
 *                         pairs (default 1 — every message). Counter
 *                         lives in `context_data` per (conversation,
 *                         instance).
 *  - `on_transition`    — fire whenever a crew transition is emitted
 *                         in the same turn. `fromCrewId` (optional)
 *                         limits it to transitions OUT of that crew
 *                         (#921); unset = from any crew. The target
 *                         crew is not filtered (yet).
 *
 * Designed as a discriminated union so future kinds (`when_field_equals`,
 * `time_elapsed`, …) can be added without breaking existing data.
 */
export type OfflineTrigger =
  | { kind: 'every_n_messages'; n: number }
  | { kind: 'on_transition'; fromCrewId?: ID | null };

/**
 * Universal reading knobs every addon has, regardless of plugin.
 *
 * Phase B collapsed the per-section toggles (`persona`, `memoryReads`,
 * `thinkingReads`) into the `promptTemplate` itself: the user controls
 * placement of `{{memory}}` / `{{memory:domain}}` / `{{persona}}` /
 * `{{thinking}}` / `{{field:X}}` / `{{param:X}}` / `{{enum:X[:S]}}` /
 * `{{dc:X[:S|*]}}` inline. `history` controls which raw messages
 * reach the LLM as a separate parameter; `trigger` controls when an
 * offline-lane addon fires at all.
 */
export interface AddonContext {
  history: HistoryMode;
  /** Required when this instance sits on the `offline` lane. The
   *  runtime ignores it on `main` / `background` lanes — those run
   *  once per turn unconditionally. */
  trigger?: OfflineTrigger;
  /** Optional gate that decides whether THIS turn's run of this
   *  addon happens at all. Evaluated by the engine against the brain
   *  blob BEFORE prompt assembly / LLM call. When the addon is
   *  skipped, the chain still runs (skip just means "this one
   *  step"); the SSE timeline shows the skipped card with the
   *  filter's evaluation so the author sees why. Absent / no
   *  conditions → always runs (legacy behaviour). */
  filter?: AddonFilter;
}

/**
 * Per-addon run filter — the gate the engine evaluates before
 * deciding whether to run this addon on the current turn.
 *
 * `conditions` is an AND-of-conditions, identical in shape to
 * `TransitionRouterConfig.conditions`. Reuses the same `conditionMatcher`
 * implementation so a single vocabulary covers both "should this
 * router fire?" and "should this addon run at all?".
 *
 * `mode` flips the polarity:
 *  - `'include'` (default) — addon runs ONLY when every condition
 *    evaluates `ok`.
 *  - `'exclude'` — addon runs ONLY when at least one condition
 *    evaluates not-ok (i.e., when the conditions DON'T hold).
 *
 * Empty `conditions` → no gate (the engine treats it as "always
 * run", same as omitting the filter property entirely).
 */
export interface AddonFilter {
  conditions: TransitionCondition[];
  mode: 'include' | 'exclude';
  /**
   * Optional per-conversation run cap — the addon runs at most `cap`
   * times in a single conversation, independent of `conditions`. Absent
   * / undefined / 0 = no cap. The counter lives in `context_data` per
   * (conversation, instance). Surfaced in the Filter editor as
   * "Run at most N times per conversation".
   */
  cap?: number;
}

/**
 * What this addon produces at runtime. Conceptually independent
 * from how it produces it — kept extensible so future plugins can
 * declare new kinds (UI cards, audio, tool calls, …).
 */
export type OutputType =
  | 'text-to-user'      // Talker — text response sent to the chat
  | 'json-to-memory'    // Field Extractor, future Strategic / Vibe — structured fields written to memory
  | 'transition'        // Transition Router — emits a next-crew handoff signal
  | 'guardrail-verdict'; // Guardrail (#963) — a verdict on the reply / message

export interface AddonInstance<TConfig = unknown> {
  /** Unique within the crew. */
  instanceId: ID;
  /** Refers to a registered plugin (e.g. "field-extractor"). */
  pluginId: string;
  /** Lane this instance runs in. Set per-instance by the user. */
  lane: AddonLane;
  enabled: boolean;
  /**
   * Parallel-step marker (Blocking lane only). The blocking chain is a
   * sequence of STEPS; each step is a set of addons that run
   * concurrently, and steps run one after another with a barrier
   * between them. Storage stays the flat, ordered `addons[]` array —
   * steps are DERIVED by walking it: a maximal run of adjacent addons
   * where every addon after the first has `joinsPreviousStep === true`
   * collapses into a single step.
   *
   *   A (false) · B (false) · C (true) · D (true) · Talker (false)
   *   → step[A] · step[B, C, D] · step[Talker]
   *
   * The link between two adjacent cards is thus typed: a barrier (the
   * default `→`) when the right card is `false`/absent, or a parallel
   * join (`‖`) when it's `true`. Semantics inside a step:
   *   - execution order is meaningless (Promise.all); the UI drops the
   *     sequence arrow between members accordingly.
   *   - members read the SAME pre-step memory snapshot; they can't see
   *     each other's writes this turn (barrier is between steps, not
   *     within). Wiring an intra-step dependency is the author's
   *     responsibility to avoid.
   *
   * Normalization (enforced on load + edit): the FIRST addon of a lane
   * is always `false` (can't join nothing); a Talker is always `false`
   * (a reply sink is its own step). Absent is treated as `false`, so
   * every pre-flag crew keeps its exact sequential behavior with no
   * migration. Ignored outside the Blocking (`main`) lane.
   */
  joinsPreviousStep?: boolean;
  /**
   * Crews this addon does NOT run in (task #857). Meaningful only for
   * addons on the agent-level cortex (`AgentDoc.cortex`), which otherwise
   * run before every crew's chain on every turn.
   *
   * Stored as an EXCLUSION list on purpose: absent / empty = runs in all
   * crews, so every existing agent keeps its behaviour, and a crew added
   * later is covered automatically — an include list would make a new
   * crew silently miss the addon until someone remembered to tick it.
   *
   * At runtime an excluded addon is not executed; it emits
   * `addon.skipped` with `filter.kind: 'crew'` so the run card says why.
   * Ids that no longer match a crew are harmless (never equal the
   * current crew) — no cleanup needed on crew delete.
   */
  excludedCrewIds?: ID[];
  /** Plugin-defined config blob. */
  config: TConfig;
  /** Universal reading knobs (history / persona / memory). */
  context: AddonContext;
  /**
   * What this instance produces — chosen from the plugin's
   * `allowedOutputTypes` list. Default snapshotted from
   * `defaultOutputType` at create time. User-configurable.
   */
  outputType: OutputType;
  /**
   * Prompt template the runtime uses to assemble this step's prompt.
   * Snapshotted from the plugin's `defaultPromptTemplate` at create
   * time so it travels with the addon and stays stable across plugin
   * updates. Placeholders are interpolated by the runtime — see
   * `KNOWN_PROMPT_PLACEHOLDERS` below for the full set.
   *
   * Source-of-truth contract: this exact string is what the server
   * uses as the *prompt* parameter to the LLM. **History is NOT in
   * this string** — it's passed separately as the LLM's message-
   * history parameter (varies per provider).
   */
  promptTemplate: string;
}

/**
 * Reference: full token vocabulary lives in
 * `aspect-agent-server/builder/promptPlaceholders.json` — read by the
 * server prompt assembler, by Alfred, and by the client MentionTextarea.
 * The constants below are the flat (no-parameter) tokens only; tokens
 * with a `:name` segment (e.g. `{{memory:customer}}`) are matched by
 * pattern in the assembler.
 */
export const KNOWN_PROMPT_PLACEHOLDERS = {
  /** The user-written prompt (`config.prompt`). */
  prompt: '{{prompt}}',
  /** Agent persona text block (empty if persona is blank). */
  persona: '{{persona}}',
  /** Full `## Memory` dump — every domain with values. */
  memory: '{{memory}}',
  /** Full `## Thinking` dump. */
  thinking: '{{thinking}}',
  /** Full `## Summary` dump — every declared summarizer with text. */
  summary: '{{summary}}',
  /** Schema block for an extractor's fields. Extractor plugins only. */
  fields_schema: '{{fields_schema}}',
  /** Currently-collected values for an extractor's fields. Extractor plugins only. */
  fields_current: '{{fields_current}}',
  /** Literal NAME of the (first) field this extractor populates. Designed
   *  for single-field extractors (Field Reasoner). Empty for non-extractor
   *  plugins or when the extractor has no fields. */
  this_field: '{{this_field}}',
  /** Comma-separated list of the (first) extracted field's enum values.
   *  Resolved from the field's `enumType` → that EnumTypeDef's
   *  `values[].value`. Source of truth lives on the enum so the prompt
   *  can't drift from the bible. */
  enum_values: '{{enum_values}}',
} as const;

// ─── Plugin-specific config shapes ─────────────────────────────────

export interface FieldExtractorConfig {
  prompt: string;
  model: ModelRef;
  /**
   * "Max output" (tasks #889, #920): the most the model may write in ONE
   * run, its thinking included. Unset = 16,000 (the default — leave it
   * unset unless there is a reason). Allowed 256–64,000; the Builder offers
   * 4,000 / 8,000 / 16,000 / 32,000 / 64,000.
   *
   * A run that reaches it FAILS (nothing saved, previous memory kept, the
   * run card shows "Stopped at the output limit") — it is never saved as a
   * partial answer. So raise it when an addon writes long JSON (e.g. several
   * product objects in Hebrew) or uses a model that thinks first (Claude
   * Opus/Sonnet 5+, GPT-5.x/6.x); lower it only to cap the cost of a
   * runaway answer. You pay for what is written, not for the limit.
   */
  maxOutputTokens?: number;
  /**
   * User-editable name for this extractor instance. Lets users
   * distinguish "Date Extractor" from "Intent Extractor" in the
   * chain canvas. Empty → falls back to "Field Extractor [#N]".
   */
  name?: string;
  /**
   * IDs of FieldDefs (from `agent.fields` or owning `crew.fields`)
   * that this extractor pulls out of the conversation. The same
   * field id can appear in multiple extractors' lists; memory writes
   * are keyed by name and the last write wins per turn.
   */
  extractsFields: ID[];
}

/**
 * Field Reasoner — single-field, complex-reasoning extractor.
 *
 * Storage shape is identical to FieldExtractorConfig (same
 * `extractsFields: ID[]` array, same prompt/model/name slots) so the
 * runtime reuses the existing extractor pipeline unchanged. The UI
 * constrains `extractsFields` to exactly one entry — that field is
 * "this field" for the {{this_field}} / {{enum_values}} tokens. The
 * fused modal also drives a parallel FieldDef create/update on the
 * agent or crew schema; that write is independent of the AddonInstance
 * (the FieldDef lives where every other field lives — on
 * agent.fields[] or crew.fields[]).
 */
export interface FieldReasonerConfig {
  prompt: string;
  model: ModelRef;
  /**
   * "Max output" (tasks #889, #920): the most the model may write in ONE
   * run, its thinking included. Unset = 16,000 (the default — leave it
   * unset unless there is a reason). Allowed 256–64,000; the Builder offers
   * 4,000 / 8,000 / 16,000 / 32,000 / 64,000.
   *
   * A run that reaches it FAILS (nothing saved, previous memory kept, the
   * run card shows "Stopped at the output limit") — it is never saved as a
   * partial answer. So raise it when an addon writes long JSON (e.g. several
   * product objects in Hebrew) or uses a model that thinks first (Claude
   * Opus/Sonnet 5+, GPT-5.x/6.x); lower it only to cap the cost of a
   * runaway answer. You pay for what is written, not for the limit.
   */
  maxOutputTokens?: number;
  /** Instance display name. Empty → falls back to "Field Reasoner [#N]". */
  name?: string;
  /** Length-1 array referencing the FieldDef this Reasoner populates.
   *  Same shape as FieldExtractor for runtime compatibility. */
  extractsFields: ID[];
}

/**
 * Field Interviewer — Thinker + bound field, in one LLM call.
 *
 * Use when the atomic decision is BOTH "what should the talker ask
 * next to make progress toward filling this field" AND "if the user
 * just gave me the answer, commit it". Splitting those into a Thinker
 * + Field Reasoner forces two LLM runs that can disagree about the
 * same exchange. Field Interviewer keeps them together.
 *
 * Storage shape: identical to FieldReasoner (single-id `extractsFields`)
 * so the runtime reuses the extractor pipeline unchanged. Plus a
 * `domain` like Thinker — every NON-bound-field key in the parsed
 * JSON is treated as a thinking write under that domain (default
 * `'interview'`).
 */
export interface FieldInterviewerConfig {
  prompt: string;
  model: ModelRef;
  /**
   * "Max output" (tasks #889, #920): the most the model may write in ONE
   * run, its thinking included. Unset = 16,000 (the default — leave it
   * unset unless there is a reason). Allowed 256–64,000; the Builder offers
   * 4,000 / 8,000 / 16,000 / 32,000 / 64,000.
   *
   * A run that reaches it FAILS (nothing saved, previous memory kept, the
   * run card shows "Stopped at the output limit") — it is never saved as a
   * partial answer. So raise it when an addon writes long JSON (e.g. several
   * product objects in Hebrew) or uses a model that thinks first (Claude
   * Opus/Sonnet 5+, GPT-5.x/6.x); lower it only to cap the cost of a
   * runaway answer. You pay for what is written, not for the limit.
   */
  maxOutputTokens?: number;
  /** Instance display name. Empty → falls back to "Field Interviewer [#N]". */
  name?: string;
  /** Length-1 array referencing the FieldDef this Interviewer populates. */
  extractsFields: ID[];
  /** Thinking domain for the free-form keys (everything that isn't the
   *  bound field). Defaults to `'interview'`. */
  domain: string;
}

/**
 * "Web search" switch on the Talker and the Thinker (task #967). Turns on
 * the model provider's OWN web search tool — OpenAI Responses `web_search`,
 * Anthropic server tool `web_search`; no search engine or key of ours.
 * OpenAI and Anthropic models only: on a Gemini model the setting is kept
 * but ignored (the Builder shows the switch disabled).
 *
 * The switch only makes the tool available: the model searches ONLY where
 * the add-on's prompt allows it (e.g. "Search the web for current exchange
 * rates when asked."). The runtime appends a built-in rule saying so
 * (`WEB_SEARCH_RULE`, services/webSearch.js); a prompt that never mentions
 * web search never searches. A turn that
 * does not search pays no search fee — but the tool's description is sent
 * with every request (measured 2026-11-08: about 2,800 input tokens on
 * Claude, 4,400 on GPT), so leave it off where it is never needed.
 *
 * Cost: about $0.01 per search (both providers, list price) plus the pages
 * read, billed as input tokens. Searches show live in the chat ("Searching
 * the web: '…'"), on the run card (queries, sources, count) and in Admin →
 * LLM Usage as a "Web search" line on the add-on.
 *
 * Talker: searches, reads and answers in one call. Thinker: put it on a
 * Thinker BEFORE the Talker and tell its prompt to write what it found (facts
 * + links) under a key — the Talker reads it via `{{thinking:DOMAIN}}`.
 */
export interface WebSearchConfig {
  /** On / off. Absent config = off. */
  enabled: boolean;
  /**
   * Only search these sites — plain domains ("gov.il", "bankofisrael.org.il");
   * subdomains are included. Empty / absent = the whole web. A scheme, "www."
   * or a path is stripped. Up to 20. A site that blocks Anthropic's crawler
   * is dropped for Claude models (shown on the run card); if none is left the
   * turn runs without search — never "the whole web" instead.
   */
  allowedDomains?: string[];
  /** Most searches per turn. Default 3, allowed 1–10. */
  maxSearches?: number;
}

export interface TalkerConfig {
  /** User-editable instance name shown on the chain card. */
  name?: string;
  /** The voice prompt — what the crew is supposed to say and how. */
  prompt: string;
  model: ModelRef;
  /** Web search switch (task #967) — see WebSearchConfig. */
  webSearch?: WebSearchConfig;
  /**
   * "Max output" (tasks #889, #920): the most the model may write in ONE
   * run, its thinking included. Unset = 16,000 (the default — leave it
   * unset unless there is a reason). Allowed 256–64,000; the Builder offers
   * 4,000 / 8,000 / 16,000 / 32,000 / 64,000.
   *
   * A run that reaches it FAILS (nothing saved, previous memory kept, the
   * run card shows "Stopped at the output limit") — it is never saved as a
   * partial answer. So raise it when an addon writes long JSON (e.g. several
   * product objects in Hebrew) or uses a model that thinks first (Claude
   * Opus/Sonnet 5+, GPT-5.x/6.x); lower it only to cap the cost of a
   * runaway answer. You pay for what is written, not for the limit.
   */
  maxOutputTokens?: number;
}

/**
 * Thinker — produces strategic guidance for the Talker. The output is
 * a free-form JSON object (keys defined by the prompt, NOT a declared
 * field list) written to the brain's `thinking` section under a
 * configurable domain. Talker reads via `context.thinkingReads`.
 *
 * Why no declared fields: thinking output is freeform advice consumed
 * only by the Talker. Forcing a field schema would constrain what the
 * Thinker can say and clutter the FieldsPanel with strings that
 * nothing else reads. The prompt is the contract — the LLM emits keys
 * the user asked for; the server writes whatever lands.
 */
export interface ThinkerConfig {
  prompt: string;
  model: ModelRef;
  /** Web search switch (task #967) — see WebSearchConfig. */
  webSearch?: WebSearchConfig;
  /**
   * "Max output" (tasks #889, #920): the most the model may write in ONE
   * run, its thinking included. Unset = 16,000 (the default — leave it
   * unset unless there is a reason). Allowed 256–64,000; the Builder offers
   * 4,000 / 8,000 / 16,000 / 32,000 / 64,000.
   *
   * A run that reaches it FAILS (nothing saved, previous memory kept, the
   * run card shows "Stopped at the output limit") — it is never saved as a
   * partial answer. So raise it when an addon writes long JSON (e.g. several
   * product objects in Hebrew) or uses a model that thinks first (Claude
   * Opus/Sonnet 5+, GPT-5.x/6.x); lower it only to cap the cost of a
   * runaway answer. You pay for what is written, not for the limit.
   */
  maxOutputTokens?: number;
  /** User-editable instance name shown on the chain card. */
  name?: string;
  /**
   * Where Thinker writes its output in the brain's `thinking` section.
   * Defaults to `'strategy'`. Multiple Thinkers in the same crew can
   * write to different domains (e.g. `'strategy'`, `'tone'`).
   */
  domain: string;
}

/**
 * Guardrail (task #963) — a model-based check of the reply (`{{reply}}`)
 * or of the customer's message, returning a verdict. See the descriptor's
 * `purpose` (builder/addons/guardrail.addon.json) and BUILDER_V2.md #63.
 *
 *   holdReply false (default), or the offline lane → FLAG ONLY: the verdict
 *     ("approve" | "flag") is recorded on the run card; nothing changes.
 *   holdReply true, main lane → the Talker before it runs HELD (nothing
 *     streams) and the verdict applies: approve | replace | block.
 */
export interface GuardrailConfig {
  prompt: string;
  model: ModelRef;
  maxOutputTokens?: number;
  /** User-editable instance name shown on the chain card. */
  name?: string;
  /** "Hold the answer". Off (default) = flag only, after the fact. */
  holdReply?: boolean;
  /** What a held verdict may do. Both default to true. Ignored when hold is off. */
  actions?: { replace?: boolean; block?: boolean };
  /** Sent instead of the reply on a block (and on a fail-closed failure).
   *  Empty → a built-in Hebrew sentence. */
  blockMessage?: string;
  /** Crew the conversation moves to from the NEXT turn after a block. null = stay. */
  escalateTo?: ID | null;
  /** When the Guardrail gives no valid verdict (hold on): 'block' (default, fail closed) or 'approve'. */
  onError?: 'block' | 'approve';
}

/** What a Guardrail run decided — on `addon.output.guardrail` and its addon_run. */
export interface GuardrailVerdict {
  /** What the model said. */
  verdict: 'approve' | 'replace' | 'block' | 'flag';
  /** What actually happened: 'flag' = recorded only (hold off / offline). */
  applied: 'approve' | 'replace' | 'block' | 'flag';
  reason: string;
  /** True when the Talker's reply was held for this verdict. */
  held: boolean;
  escalateTo?: ID;
  /** Why a verdict was not applied as asked (e.g. an action this Guardrail may not take). */
  note?: string;
}

/**
 * Summarizer — distil chat history into a compact checkpoint.
 *
 * Lives on the `offline` lane (`AddonInstance.lane === 'offline'`),
 * fires per its `context.trigger`, writes to `brain.summary[domain]`.
 * Other addons consume the synthesis via `{{summary:DOMAIN}}` and can
 * read "messages since this checkpoint" via the `since_summarizer`
 * history mode (`summarizerName: DOMAIN`).
 *
 * Name vs Domain (task #1080) — the same split as the Thinker and the
 * KB Retriever: `name` is only the card label, `domain` is the slot.
 * The slot is `domain` → else `name` → else `main`: summarizers made
 * before #1080 have no `domain`, and their name WAS their slot, so they
 * keep writing (and being read) exactly where they always did. One rule,
 * `summarySlotOf` (server plugin) / `summarySlot` (client) — keep equal.
 * Give each summarizer its own domain: two on one domain overwrite
 * each other.
 */
export interface SummarizerConfig {
  prompt: string;
  model: ModelRef;
  /**
   * "Max output" (tasks #889, #920): the most the model may write in ONE
   * run, its thinking included. Unset = 16,000 (the default — leave it
   * unset unless there is a reason). Allowed 256–64,000; the Builder offers
   * 4,000 / 8,000 / 16,000 / 32,000 / 64,000.
   *
   * A run that reaches it FAILS (nothing saved, previous memory kept, the
   * run card shows "Stopped at the output limit") — it is never saved as a
   * partial answer. So raise it when an addon writes long JSON (e.g. several
   * product objects in Hebrew) or uses a model that thinks first (Claude
   * Opus/Sonnet 5+, GPT-5.x/6.x); lower it only to cap the cost of a
   * runaway answer. You pay for what is written, not for the limit.
   */
  maxOutputTokens?: number;
  /** User-editable addon label (shown on the chain card). Empty → the
   *  plugin's display name, like every other addon. On a summarizer
   *  without `domain` (made before #1080) it is also the slot. */
  name: string;
  /** Where the synthesis is written — `brain.summary[domain]`, read
   *  downstream with `{{summary:DOMAIN}}` and `since_summarizer`
   *  (`summarizerName: DOMAIN`). Absent on summarizers made before
   *  #1080 → the slot is `name`. New ones default to `main`. */
  domain?: string;
}

/**
 * KB Retriever — adaptive RAG retrieval as a chain step. Two
 * independent axes, each Simple or LLM: Trigger (when to fire) and
 * Query (what to ask). Searches the selected KBs (Pinecone namespaces),
 * writes the formatted result (or the empty-sentinel) to a named
 * EPHEMERAL slot, injected into downstream prompts via `{{kb:NAME}}`.
 * Recomputed every turn, never persisted. See
 * `docs/guides/KB_V2_RETRIEVER.md`.
 */
export interface KbRetrieverConfig {
  /** User-editable addon label (shown on the chain card). Empty → the
   *  plugin's display name, like every other addon. */
  name: string;
  /** Where the result is written — the token to inject downstream is
   *  `{{kb:DOMAIN}}`. (Mirrors Thinker's name/domain split.) */
  domain: string;
  /** Pinecone namespaces (KBs) to search. All selected are searched. */
  kbNamespaces: string[];
  /** When to fire. */
  trigger: {
    mode: 'always' | 'llm';
    /** LLM-mode planner prompt — returns fire / skip. Full prompt. */
    prompt: string;
    model: ModelRef;
    /** LLM-mode: how much conversation the decider sees. */
    history: HistoryMode;
    /** Locked output-format contract appended to the prompt at runtime
     *  (the decider MUST answer a clear yes/no). Visible + fixed in the
     *  UI; editable only behind a danger gate — a bad contract silently
     *  breaks the yes/no parse. */
    outputContract: string;
  };
  /** What to ask. */
  query: {
    mode: 'history' | 'llm';
    /** history mode: how many trailing messages to embed (default 1). */
    n: number;
    /** LLM-mode rewrite prompt — returns the query string. Full prompt. */
    prompt: string;
    model: ModelRef;
    /** LLM-mode: how much conversation the rewriter sees. */
    history: HistoryMode;
    /** Locked output-format contract appended at runtime (the rewriter
     *  MUST return only the query text). Same danger-gated UI as the
     *  trigger contract. */
    outputContract: string;
  };
  /** Retrieval knobs (same as the admin Test panel). */
  topK: number;
  minScore: number;
  maxTokens: number;
  /** 'text' = chunk text only; 'structured' = chunks + relevance scores. */
  format: 'text' | 'structured';
  /** What `{{kb:NAME}}` renders when nothing was retrieved. */
  emptyText: string;
  /** On a turn that retrieves nothing: `clear` (write sentinel) or
   *  `keep` (leave the previous result). */
  onNoRetrieval: 'clear' | 'keep';
}

// ─── Brain blob (runtime — written by addons, read by assembler) ───

/**
 * Per-summarizer entry in `brain.summary`. Replaced wholesale on
 * each run (rolling = replace), so reading the slot always gives the
 * current synthesis — no log of past checkpoints in v1.
 */
export interface SummaryEntry {
  /** The synthesis text the LLM produced. */
  text: string;
  /** Highest message index this run included in its history slice.
   *  Used by the `since_summarizer` history mode to filter messages
   *  strictly after the checkpoint. */
  watermark: number;
  /** Epoch ms when the run completed. Surfaced in the brain viewer. */
  ranAt: number;
}

/**
 * Per-conversation brain blob — what the engine reads and the
 * assembler renders into `{{memory}}` / `{{thinking}}` /
 * `{{summary}}` tokens. Storage lives in `context_data` under the
 * `builder_memory` namespace, scoped to the conversation.
 *
 * Mirror of the JS-side shape in `runtime/builderMemory.js`. Kept
 * here so client code consuming the SSE `addon.brain` event has a
 * canonical type to bind to.
 */
export interface Brain {
  /** Facts the brain remembers — extractors write here. */
  memory:   { [domain: string]: Record<string, unknown> };
  /** Current reasoning — Thinker (and Field Interviewer's free-form
   *  keys) write here. */
  thinking: { [domain: string]: Record<string, unknown> };
  /** Summarizer checkpoints, one slot per summarizer domain
   *  (`SummarizerConfig.domain`, else its `name`). */
  summary:  { [name: string]: SummaryEntry };
}

// ─── Enums (agent-level type bible) ───────────────────────────────

/**
 * Enum types live at the agent level (`AgentDoc.enums`) as the bible
 * of value vocabularies the agent reasons over. A FieldDef declares
 * `type: 'enum'` + `enumType: <EnumTypeDef.id>` to bind to one — many
 * fields can share the same enum (e.g. `primary_motive` and
 * `secondary_motive` both bind to the `motive` enum). Per-value
 * knowledge (umbrella prompt + free-form sections like
 * `how_to_identify`, `definition`, `examples`) lives on the enum,
 * not duplicated across fields.
 *
 * Two token families read from this model:
 *
 *  - `{{enum:NAME[:SECTION]}}` (aggregate): renders headed blocks for
 *    every value of the enum — each value's umbrella when SECTION is
 *    absent, otherwise that value's SECTION body. Values with empty
 *    content for the requested slot are omitted. Used for extractor /
 *    reasoner prompts that need every-value identification guidance.
 *
 *  - `{{dc:FIELD[:SECTION|:*]}}` (live-value lookup): given a field of
 *    type=enum, resolves the field's current memory value to a value
 *    record on its enum and renders that value's umbrella (default),
 *    a named section body, or every authored section under it (`:*`).
 *    Resolves to empty when the field has no value or the value isn't
 *    in the enum. On a multi-value field (`FieldDef.multiple`, #947) it
 *    renders one block per selected value, headed `### value` (or
 *    `### value — SECTION`; with `:*`, `#### section` blocks under each
 *    `### value`).
 *
 * No fallback concept on the enum — missing matches resolve to empty.
 * Authors wrap with their own fallback prose in the prompt if needed.
 */
export interface EnumSectionDecl {
  /** The token key (`{{enum:FOO:NAME}}` / `{{dc:bar:NAME}}`). The
   *  editor lints toward snake_case so tokens stay safe, but the
   *  string is otherwise free-form. */
  name: string;
}

export interface EnumValueDef {
  /** Stable id so renames of `value` cascade through `sectionTexts`
   *  keys in a single atomic update. */
  id: ID;
  /** The canonical string compared against memory at runtime — what
   *  the field's value is expected to equal (case-sensitive,
   *  `String(memoryValue) === String(value)`). */
  value: string;
  /** Per-value umbrella prompt. What `{{enum:NAME}}` (no section)
   *  emits for this value, and what `{{dc:field}}` (no section)
   *  emits when the field's current value matches. Empty = omit. */
  umbrellaText?: string;
  /** Per-value section bodies, keyed by the section name declared on
   *  the parent `EnumTypeDef.sections`. Missing keys resolve to empty
   *  at runtime; the editor surfaces every declared section, the
   *  author fills in what's relevant per value. Bodies can be many
   *  paragraphs of comprehensive prose — the assembler renders them
   *  as a single `### value` block under a wrapping `## name` header
   *  (see assembler for the exact template). */
  sectionTexts?: Record<string, string>;
  /** Per-value master switch. When explicitly `false`, this value is
   *  invisible to prompts and to the extractor: it drops out of
   *  `{{enum:NAME}}` / `{{enum:NAME:SECTION}}` aggregates, out of the
   *  `{{enum:NAME:values}}` inline list, out of the extractor's
   *  `values=[…]` schema line, and out of `{{enum_values}}`. A `{{dc:…}}`
   *  lookup whose live memory value equals this value resolves as
   *  no-match ('').
   *
   *  The KB is NOT disabled — other values keep working. Purpose:
   *  narrow the options without deleting (phasing out, gating by
   *  business rule, or hiding a stub value that isn't ready). Missing
   *  is treated as enabled so pre-flag values stay on without a
   *  migration. */
  enabled?: boolean;
}

export interface EnumTypeDef {
  id: ID;
  /** Canonical key used in `{{enum:NAME}}` tokens and in
   *  `FieldDef.enumType` references. Unique per agent. */
  name: string;
  /**
   * Set when this enum was auto-created by the field editor's "Choice"
   * type — a quick one-field value list authored inline on the field
   * instead of on the Targeted KB page. Purely additive metadata: the
   * runtime ignores it; the UI uses it to (a) keep the values editable
   * inline on the owning field, (b) badge the entry on the Targeted KB
   * page, and (c) delete the enum together with its field (unless
   * another field has since bound to it). The enum is NOT renamed when
   * the field renames — rename it on the Targeted KB page anytime.
   */
  ownedByFieldId?: ID;
  /**
   * Folder this Targeted KB is grouped under on the Targeted KB page
   * (task #863) — one level only, free text, absent = no folder. Purely a
   * builder-side grouping: the runtime ignores it, and it is NOT part of
   * the name — tokens (`{{targetedkb:NAME}}`), URLs and renames all key on
   * the flat, agent-unique `name`. Moving a KB between folders changes no
   * prompt. Never set on a field-owned Choice list.
   */
  folder?: string;
  /** Section NAMES declared on this enum — the address space the
   *  `{{enum:NAME:SECTION}}` and `{{dc:field:SECTION}}` tokens
   *  resolve against. Shared across every value so the aggregate
   *  token can aggregate: adding a section makes it referenceable
   *  under every value even if some haven't authored a body. */
  sections?: EnumSectionDecl[];
  /** The declared values. Order is authored — the editor preserves
   *  it; the assembler renders aggregate blocks in this order. */
  values: EnumValueDef[];
}

// ─── Snippets (agent-level reusable prompt content) ───────────────

/**
 * One named, reusable, optionally-gated chunk of prompt content.
 *
 * Inserted into any addon's prompt via `{{snippet:NAME}}`. Renders
 * `content` when:
 *   - no `filter` is set, OR
 *   - `filter.conditions` is empty, OR
 *   - `filter.mode === 'include'` and ALL conditions match, OR
 *   - `filter.mode === 'exclude'` and AT LEAST ONE condition fails.
 *
 * Otherwise resolves to empty string; the assembler's whitespace
 * collapse strips surrounding blank lines the same way it does for
 * every other token that resolves to empty.
 *
 * Snippet content is mention-aware — embedded `{{field:X}}` /
 * `{{param:Y}}` / `{{memory}}` / `{{enum:Z[:S]}}` / `{{dc:Z[:S|*]}}`
 * / etc. tokens resolve on the regular substitution passes because
 * the snippet pass runs FIRST in `promptAssembler` (the snippet's
 * content is inlined into the template before sections / params /
 * enum / dc tokens are resolved). Nested `{{snippet:OTHER}}`
 * references inside `content` are NOT recursively expanded in v1 —
 * they show up as literal text; the validator surfaces a warning.
 *
 * See `docs/guides/BUILDER_V2_SNIPPETS.md` for the full design.
 */
export interface SnippetDef {
  id: ID;
  /** Canonical key — used in `{{snippet:NAME}}` tokens. Unique
   *  per agent (validator enforces). Lowercase + underscores by
   *  convention; the editor lints toward that shape. */
  name: string;
  /** Optional human-readable label shown in the snippets list and
   *  picker description. Free-form. */
  displayName?: string;
  /** The prompt content. Mention-aware. */
  content: string;
  /** Optional gate. Same shape as the per-addon Run Filter so the
   *  author learns ONE condition vocabulary across the system. Omit
   *  for "always render" (the snippet then acts as a reusable
   *  multi-line text block — that's intentional, useful even
   *  without gating). */
  filter?: AddonFilter;
}

// ─── Personas (agent-level voice/role blocks) ─────────────────────

/**
 * One named persona — a reusable voice/role text block injected into
 * addon prompts via the `{{persona}}` / `{{persona:NAME}}` tokens.
 *
 * `{{persona}}` (bare) appends every persona whose `appliesTo` includes
 * the addon's plugin id (or the wildcard `'*'`), in the agent's list
 * order. `{{persona:NAME}}` pulls one specific persona regardless of
 * `appliesTo`.
 *
 * Lives on `AgentDoc.personas` (agent-scoped). Names are unique per
 * agent. Replaces the older single `AgentDoc.persona` string for
 * multi-persona agents; the legacy `persona` field is still read as a
 * fallback when no personas are declared.
 */
export interface PersonaDef {
  id: ID;
  /** Canonical key — used in `{{persona:NAME}}` tokens. Unique per agent. */
  name: string;
  /** The persona voice/role text. Mention-aware. */
  content: string;
  /**
   * Which addons receive this persona via the bare `{{persona}}` token.
   * Entries are plugin ids (e.g. `'talker'`); the wildcard `'*'` means
   * "all addons". Empty = this persona is only reachable via the
   * explicit `{{persona:NAME}}` token.
   */
  appliesTo: string[];
}

// ─── Transition Router plugin ─────────────────────────────────────

/**
 * Conditions an instance of the Transition Router can check against
 * the conversation memory. ALL conditions on an instance must match
 * for the router to fire (AND). For OR semantics, drop a second
 * Transition Router with the other condition.
 *
 * Earlier draft had `llm-decide`; cut from v1 — compose an upstream
 * Field Extractor (with an intent-like field) + a `field-equals`
 * rule on the extracted value. Composable, inspectable in the
 * timeline, and the LLM call gets logged in llm_usage like everything else.
 */
/**
 * Operators a `field` condition can use. The UI filters the dropdown
 * based on the selected field's declared `type`:
 *   - enum    → equals | not-equals | in | not-in
 *   - string  → equals | not-equals | contains | starts-with | ends-with | in | not-in
 *   - int     → equals | not-equals | gt | gte | lt | lte
 *   - boolean → equals | not-equals
 * If no field is picked yet (or the field doesn't exist in the
 * registry) the dropdown shows the safe-default set.
 *
 * `in` / `not-in` use the `values` array; everything else uses
 * `value` (scalar). Keeping them on the same condition variant lets
 * the user flip between operators without losing the field choice.
 *
 * On a multi-value field (`FieldDef.multiple`, task #947) the same ops
 * read the selection as "contains" — on screen:
 *   - equals X     → "includes X"        (X is one of the selected values)
 *   - not-equals X → "doesn't include X"
 *   - in [..]      → "includes any of"
 *   - not-in [..]  → "includes none of"
 *   - is-null / is-not-null → "is empty" / "has a value"
 * So a rule written while the field held one value keeps its meaning
 * after the field becomes multi-value.
 */
export type FieldOp =
  | 'equals' | 'not-equals'
  | 'contains' | 'starts-with' | 'ends-with'
  | 'gt' | 'gte' | 'lt' | 'lte'
  | 'in' | 'not-in'
  // No-operand ops: `is-null` matches when the field was never
  // collected (or holds ''), `is-not-null` when it has a value.
  // `value`/`values` are ignored for these — emit neither.
  | 'is-null' | 'is-not-null';

export type TransitionCondition =
  | { type: 'fields-collected'; fields: string[] }
  | {
      type: 'field';
      /** Field NAME, or `#paramName` to compare an agent parameter. */
      field: string;
      op: FieldOp;
      /** Scalar value for binary ops; ignored for `in` / `not-in`.
       *  `#paramName` reads that parameter instead of a literal. */
      value?: unknown;
      /** Multi-value for `in` / `not-in`; ignored for binary ops.
       *  Members may be `#paramName`. */
      values?: unknown[];
    }
  | {
      /**
       * Matches while this addon/router has run at most `max` times in
       * the conversation. Mostly superseded by `AddonFilter.cap` (the
       * actual UX surface), but kept as a condition variant for legacy
       * data and programmatic use.
       */
      type: 'run-count';
      max: number;
    }
  | {
      /**
       * Single JavaScript expression over `{{field}}` tokens, matched
       * by truthiness — the OR / complex-logic escape hatch the
       * AND-only list can't express (e.g. `{{age}} > 50 || {{stage}}
       * == 'post'`). Fenced server-side: single expression only (no
       * loops/statements — linted), evaluated in a vm with a hard
       * timeout. Errors evaluate as not-matched, surfaced in the run
       * card. A field that was never collected substitutes as `null`
       * (check emptiness with `{{x}} == null`); numeric-looking values
       * substitute as numbers so `{{a}} + {{b}}` is math, not concat.
       */
      type: 'formula';
      expr: string;
    };
// `always` was dropped — composing with an upstream extractor +
// field op covers the unconditional pipeline case more inspectably.

export interface TransitionRouterConfig {
  /** User-editable instance name shown on the chain card. */
  name?: string;
  conditions: TransitionCondition[];
  /** Crew to transition to when conditions match. */
  target: ID;
  /** Optional human-readable note shown in the AddonRunCard. */
  reason?: string;
  /**
   * What to do with the rest of THIS crew's chain after a match:
   *  - `'continue'` (default) — remaining addons in the current
   *    crew's chain still run. Combined with `fireImmediately`, the
   *    target crew's chain starts AFTER the current crew finishes.
   *  - `'break'` — remaining addons in the current crew's chain
   *    are skipped. Combined with `fireImmediately`, the target
   *    crew's chain starts RIGHT AWAY in the same turn.
   *
   * `onMatch` only governs the CURRENT crew's chain; whether the
   * target crew runs this turn is `fireImmediately`'s job.
   */
  onMatch: 'continue' | 'break';
  /**
   * Whether the target crew's chain runs in the SAME turn after the
   * transition fires.
   *
   *  - `true` (default) — after the current crew's chain settles
   *    (per `onMatch`), the engine resolves the target crew and runs
   *    its main-lane chain right away. Two talkers in one turn are
   *    allowed (the last assistant text wins on the message row).
   *    Cascading transitions are capped at 4 hops per turn so a
   *    misconfigured graph can't loop forever.
   *  - `false` — the transition is recorded for the NEXT user turn.
   *    Memory + brain still carry over; the target crew sees the
   *    same conversation state on its next chance to run.
   *
   * Optional for back-compat; absence reads as `true`.
   */
  fireImmediately?: boolean;
}

// ─── Rules addon ───────────────────────────────────────────────────
// Deterministic if/then engine over conversation memory — pluginId
// 'rules'. No LLM call: rules run in ~1ms at 0 tokens wherever the
// addon sits in the chain (place it AFTER extractors so it sees this
// turn's fresh values). Rules run top to bottom, EVERY matching rule
// fires, later writes win. Use it for fixed data-driven decisions that
// would otherwise live as if-sentences in prompts (defaults, derived
// values, thresholds, routing); keep judgment and tone in the LLM.

/** The legacy compute-function dropdown for rule set-actions —
 *  superseded by `RuleAction.formula`. NEVER generate new actions with
 *  `valueMode: 'compute'`; it exists only so configs saved before
 *  formulas keep evaluating. */
export interface RuleComputeDef {
  fn: 'years-since' | 'days-since' | 'add' | 'subtract' | 'today';
  /** Source field: the date field for *-since, left operand for math. */
  field?: string;
  /** Right operand as another field (takes precedence over `number`). */
  otherField?: string;
  /** Right operand as a fixed number. */
  number?: number;
}

/** One action inside a rule's THEN list. `type` decides which of the
 *  optional keys apply — emit only the keys for that type. */
export interface RuleAction {
  type: 'set' | 'clear' | 'transition' | 'stop' | 'reply';
  /** set/clear: target field NAME (a declared agent/crew field).
   *  NEVER a `#parameter` — parameters are static config, read-only. */
  field?: string;
  /** set: how the value is produced. Default 'fixed'. */
  valueMode?: 'fixed' | 'copy' | 'formula' | 'compute';
  /** set + fixed: the literal value, or `#paramName` to use an agent
   *  parameter's value. On a multi-value field (`FieldDef.multiple`,
   *  #947) a list of the enum's values — the whole new selection. */
  value?: string | string[];
  /** set + copy: source field NAME, or `#paramName`. */
  fromField?: string;
  /** set + formula: SINGLE JavaScript expression over {{field}} tokens
   *  (e.g. `yearsSince({{birthdate}})`, `{{a}} + {{b}}`,
   *  `{{age}} >= 50 ? "50+" : "under 50"`). No loops, no statements,
   *  no `;`, no assignment, no arrow functions — server lints and
   *  rejects them, and evaluation runs in a vm with a hard timeout.
   *  Helpers in scope: yearsSince(date), daysSince(date), today().
   *  Uncollected fields substitute as `null`; numeric-looking values
   *  substitute as numbers. */
  formula?: string;
  /** set + compute: legacy dropdown functions — superseded by
   *  `formula`, kept for configs saved before it existed. */
  compute?: RuleComputeDef;
  /** transition: target crew id (must be an EXISTING crew on this
   *  agent). */
  target?: ID;
  /** transition: whether the new crew's chain answers in the SAME turn.
   *  Absent = true. Same meaning as `TransitionRouterConfig.fireImmediately`. */
  fireImmediately?: boolean;
  /** transition: what happens to the rest of THIS crew's chain — and to
   *  the later rules in this addon — after the transition fires:
   *  `'break'` skips them, `'continue'` lets them run. Same meaning as
   *  `TransitionRouterConfig.onMatch` (task #833).
   *  Absent = the legacy pairing: `'break'` when `fireImmediately` is on,
   *  `'continue'` when it is off — so the origin and target Talkers don't
   *  both answer (task #828). `'continue'` together with `fireImmediately`
   *  runs BOTH crews' chains this turn, so two Talkers may answer. */
  onMatch?: 'continue' | 'break';
  /** reply: fixed assistant text sent to the user verbatim. Pair with
   *  a `stop` action in the same rule so the Talker doesn't also
   *  answer (last assistant text wins otherwise). */
  text?: string;
}

/** One if/then rule. */
export interface RuleDef {
  /** Client-generated id, format `rule_xxxxxxx`. */
  id: string;
  /** Same AND-condition vocabulary as filters/router — including the
   *  'formula' condition type for OR / complex logic. EMPTY array =
   *  the rule ALWAYS fires (that's how computed fields are expressed:
   *  a THEN with no WHEN, e.g. always recompute `age` from
   *  `{{birthdate}}`). */
  conditions: TransitionCondition[];
  actions: RuleAction[];
  /** false = paused — kept but skipped at runtime. */
  enabled?: boolean;
}

/** Rules addon config (pluginId 'rules'). Rules run top to bottom,
 *  every match fires, later writes win; values set by an earlier rule
 *  are visible to later rules' conditions in the SAME run.
 *  `extractsFields` must mirror the field IDS (not names) of every
 *  field the rules set/clear/copy — the engine resolves them to
 *  FieldDefs so writes land in each field's declared domain. The
 *  config UI maintains it automatically; when generating, list the
 *  ids of all touched fields. */
export interface RulesAddonConfig {
  /** User-editable instance name shown on the chain card. */
  name?: string;
  rules: RuleDef[];
  extractsFields: string[];
}

// ─── The three-level documents ─────────────────────────────────────

/**
 * The editable fields of a crew — the body that gets snapshotted into
 * a `CrewVersion`. Same fields live at the top of `CrewDoc` as the
 * "working copy" (what the user is currently editing).
 */
export type CrewBody = Pick<
  CrewDoc,
  'name' | 'description' | 'spec' | 'persona' | 'addons' | 'fields'
  | 'dataProtection'
>;

export interface CrewVersion {
  id: ID;
  /** Monotonic, starting at 1. */
  number: number;
  /** Optional human-readable label from Save As. */
  description?: string;
  /** ISO timestamp. */
  createdAt: string;
  /** Frozen snapshot of the crew body at save time. */
  body: CrewBody;
}

export interface CrewDoc {
  id: ID;
  // ── Working copy (currently editable state — tracks the *viewing* version) ──
  name: string;
  description?: string;
  spec: string;
  persona?: string;
  /**
   * Ordered list of addons attached to this crew. The chain of addons
   * IS the crew's behaviour — including the Talker addon, which owns
   * the response prompt. The crew itself has no prompt of its own.
   */
  addons: AddonInstance[];
  /**
   * Field DEFINITIONS scoped to this crew. Visible only when viewing
   * this crew. Extractors in this crew (or in any crew of the agent
   * — though typically the same one) can reference these by id via
   * their `extractsFields` list.
   *
   * Agent-wide fields live on `AgentDoc.fields` instead.
   */
  fields: FieldDef[];
  // ── Versioning ──
  versions: CrewVersion[];
  /**
   * The version the agent actually runs at runtime. Server-side
   * persistence will read this as a column on the crew row. Moves on
   * "Save as new version" (the new version becomes active AND viewing —
   * task #873), on "Set as active" and on "Edit this version" — never
   * when the user merely switches which version they're viewing.
   */
  activeVersionId: ID;
  /**
   * The version currently loaded into the working copy (top-level
   * fields). The user can switch between versions to view/edit
   * different snapshots without changing what's active.
   * Defaults to the active version when a new crew is created.
   */
  viewingVersionId: ID;
  /**
   * The CUSTOMER-facing version, decoupled from `activeVersionId` (the
   * builder/admin marker). The public runtime (version:'published')
   * resolves this per-crew, falling back to active→viewing when null,
   * so live users never see an unpublished draft. Moved only by an
   * explicit Publish action. `null`/undefined = not published yet.
   */
  publishedVersionId?: ID | null;
  /**
   * Data protection override for messages that arrive while this crew is
   * the current one (task #986) — detector switches laid over the agent's.
   * Versioned with the crew body. Absent = follow the agent.
   */
  dataProtection?: CrewDataProtection;
}

/**
 * Editable fields of an agent — the body that gets snapshotted into
 * an `AgentVersion`. Crews are intentionally excluded: they're their
 * own versioned entities with independent histories. Crew membership
 * stays at the top of `AgentDoc`, outside the version body.
 */
export type AgentBody = Pick<
  AgentDoc,
  'name' | 'slug' | 'spec' | 'persona' | 'defaultCrewId'
  | 'fields' | 'domains' | 'tags' | 'parameters' | 'enums'
  | 'cortex' | 'snippets' | 'personas' | 'liveBrain' | 'profiler'
  | 'triggers' | 'crewTree' | 'modelRoute' | 'dataProtection' | 'voice'
>;

/**
 * The crew hierarchy in the Builder's CREWS sidebar (task #855) — a
 * MANUAL, DISPLAY-ONLY organisation: which crew is shown under which.
 *
 * It never changes routing, transitions or anything the runtime does.
 * The runtime does not read it; transitions come from the rules and
 * Transition Router addons exactly as before. It exists only so an
 * author with many crews can see "these come after the routing crew".
 *
 * `parents` maps a crew id to the crew it is shown under. A crew not
 * listed (or whose parent no longer exists, or that sits in a loop) is
 * shown at the top level. Sibling ORDER is not here — it is the crews'
 * order (`AgentDoc.crews`, the `position` column the sidebar drag
 * already writes).
 *
 * Saved IN PLACE into the agent's current version body (no new version,
 * no "unsaved changes") — organising the list is not an edit to the
 * agent. It still travels with the body, so duplicate / copy-agent /
 * new versions carry it. Empty == absent.
 */
export interface CrewTreeDef {
  parents: Record<ID, ID>;
}

// ─── Triggers (proactive) ──────────────────────────────────────────
// Rules that make the agent act with NO user message. Authored on the
// `/:agent/builder/triggers` screen; agent-level and part of the
// versioned agent body. See docs/guides/BUILDER_V2_TRIGGERS.md.
//
// A TRIGGER IS NOT AN ADDON, and the difference is load-bearing:
//   - an addon is conversation-scoped. It is HANDED a conversation and
//     works inside it, once per turn.
//   - a trigger is agent-scoped. It has to FIND conversations, once per
//     clock tick, and its output is a SELECTION — a set of
//     conversations — not content.
// What a trigger LAUNCHES is ordinary: a normal crew chain on a normal
// conversation (`BuilderRunner.runProactive`), with the same addon runs
// and memory writes as any turn.
//
// Alfred: never model a trigger as an addon instance, never put one on
// a crew or on `agent.cortex`. `agent.triggers.triggers[]` is the only
// place a trigger lives.

/**
 * When a trigger is allowed to act. Wall-clock window in `timezone`;
 * a window that wraps midnight (22:00→08:00) is normal and supported.
 *
 * Evaluated AFTER a conversation has already matched the trigger's
 * clauses, deliberately — so a suppressed nudge still records a
 * `quiet_hours` event and the author can see the trigger WANTED to fire
 * all night. Folding it into the matching query would make those hours
 * invisible.
 *
 * There is no "hold until the window opens" mode and none is needed:
 * skipping IS holding. The conversation is still quiet in the morning,
 * so it matches again and fires then.
 */
export interface QuietHours {
  /** "HH:MM", 24h. */
  from: string;
  /** "HH:MM", 24h. Earlier than `from` means the window wraps midnight. */
  to: string;
  /** IANA zone, e.g. "Asia/Jerusalem". */
  timezone: string;
}

/**
 * Config for the `silence` trigger type — "the customer went quiet".
 *
 * TWO numbers on the card, and that is the whole authored surface:
 *
 *   Nudge after  [30] [minutes]  of quiet
 *   Up to        [3]  times, until they reply
 *
 * `maxAttempts` counts ATTEMPTS, not messages sent. A crew can
 * deliberately stay silent, and a silent attempt sends no message — so
 * counting messages would let the counter never advance while the chain
 * relaunched every tick forever, burning tokens invisibly. Counting
 * attempts bounds the worst case on a dead conversation at exactly
 * `maxAttempts` chain runs, ever, and surfaces a silent-every-time crew
 * as the bug it is.
 *
 * There is deliberately NO "unlimited" option and no separate
 * minimum-gap knob: attempts are spaced by `after` (an attempt inside
 * the last `after` window blocks the next one), so one number does both
 * jobs.
 */
export interface SilenceTriggerConfig {
  after: { value: number; unit: 'minutes' | 'hours' | 'days' };
  /** Attempts per silence, reset when the customer speaks. Min 1. */
  maxAttempts: number;
}

/**
 * Config for the `schedule` trigger type — "at set times" (#950).
 *
 *   Repeats   [Weekly | Once]
 *   Days      Sun Mon Tue Wed Thu Fri Sat    (quick picks: every day, Sun–Thu, Mon–Fri)
 *   Times     09:00  17:00  + add
 *   Dates     optional first / last day
 *   Timezone  Asia/Jerusalem (default)
 *
 * WHO: every REAL-customer conversation of the agent where the customer
 * has written at least once, narrowed by the trigger's `filter` and capped
 * by `limits` — a Schedule with no filter talks to every real customer.
 *
 * RULES the author never configures (see trigger.schedule.js):
 *   - at most ONE attempt per conversation per slot — the event log is
 *     the guard, and the sweep claims each slot under an advisory lock;
 *   - a slot more than 60 minutes old is SKIPPED, never sent late, so a
 *     paused clock cannot turn into a burst of old messages;
 *   - a conversation created after a slot is not owed it;
 *   - a slot older than `activeSince` is not sent (switching on at 09:30
 *     does not send the 09:00 slot);
 *   - a slot inside `quietHours` is skipped, not delayed.
 *
 * Days and times are LOCAL to `timezone`; DST is handled (a time that
 * doesn't exist on the spring-forward night runs right after the gap; a
 * time that happens twice on the fall-back night runs once, the first).
 */
export interface ScheduleTriggerConfig {
  /** 'weekly' (default) or 'once'. */
  repeat: 'weekly' | 'once';
  /** Weekly only. Local days, 0 = Sunday … 6 = Saturday. [0,1,2,3,4] = Sun–Thu. */
  days?: number[];
  /** Weekly only. Local "HH:MM" (24h), at most 8. */
  times?: string[];
  /** Once only. Local "YYYY-MM-DDTHH:MM". */
  onceAt?: string;
  /** Weekly only, optional. "YYYY-MM-DD", first day (inclusive). */
  startDate?: string;
  /** Weekly only, optional. "YYYY-MM-DD", last day (inclusive). */
  endDate?: string;
  /** IANA zone. Absent = "Asia/Jerusalem". An unknown zone fires for nobody. */
  timezone?: string;
}

/**
 * One authored trigger. Structurally close to an {@link AddonInstance}
 * — a registered type id plus a type-defined config blob — so a new
 * trigger type never needs an edit to this union.
 *
 * REAL CUSTOMERS ONLY (#968): every trigger, whatever its type, reaches
 * only conversations with `metadata.audience = 'real'` — born real when a
 * user marked "Real customer" (Admin → Users) starts it in the customer
 * chat, or flipped by hand. Builder chats and simulations are test. Not a
 * setting: there is nothing to author.
 *
 * @typeParam TConfig the trigger type's own config (e.g.
 *   {@link SilenceTriggerConfig} for `typeId: 'silence'`).
 */
/**
 * A ceiling on how often a trigger may MESSAGE somebody.
 *
 * Deliberately not part of any trigger type's own config. "How often are
 * we willing to bother this person" is not a fact about silence, or
 * about any other type — it is the same kind of restriction as quiet
 * hours, which is why it lives on the envelope beside it and every type
 * inherits it for free.
 *
 * It counts messages DELIVERED, not attempts, and that difference is the
 * point. `maxAttempts` bounds WORK: it must count silent attempts too,
 * or a crew that never speaks would loop forever. This bounds ANNOYANCE
 * — a promise to a human that they will not hear from us more than this
 * often — and a chain that ran and said nothing did not break it.
 *
 * Unlike `maxAttempts` it does NOT reset when the customer replies. A
 * customer who answers every nudge could otherwise be contacted forever.
 */
export interface TriggerRateLimit {
  /** Delivered messages allowed in the window. */
  max: number;
  /** Rolling window in days — 7 for "a week". Not a calendar week: that
   *  needs a timezone we may not have, and creates a cliff where three
   *  nudges land Saturday night and three more Sunday morning. */
  days: number;
}

export interface AgentTrigger<TConfig = unknown> {
  /**
   * Ceilings on how often this trigger may message someone. Absent means
   * no ceiling, so triggers written before this behave exactly as they
   * did.
   *
   * An object rather than a single field because more scopes are
   * coming: `perAgent` (every trigger on the agent counted together,
   * which is what a customer actually experiences) slots in beside this
   * one without changing what is already stored.
   */
  limits?: {
    /** Counted for THIS trigger, in THIS conversation. */
    perConversation?: TriggerRateLimit;
  };

  id: ID;
  /** Author-facing name, e.g. "Re-engage quiet customers". */
  name: string;
  enabled: boolean;
  /**
   * Registered trigger type id (`'silence'` or `'schedule'`). Decides which
   * clauses run and which config UI the card shows.
   */
  typeId: string;
  /** Type-defined blob. See {@link SilenceTriggerConfig}, {@link ScheduleTriggerConfig}. */
  config: TConfig;
  /**
   * ISO timestamp, stamped when the trigger is first switched on.
   *
   * This is what makes backfill impossible: a trigger only ever applies
   * to conversations whose customer has spoken SINCE it was switched
   * on. Without it, enabling a trigger would match every long-dead
   * conversation in the agent's history on the very first tick and nudge
   * all of them at once. Displayed on the card, never hand-edited.
   */
  activeSince: string;
  /** Optional wall-clock suppression window. */
  quietHours?: QuietHours;
  /**
   * Optional state gate, evaluated per matched conversation — the FIRST
   * moment the conversation's memory is read. Same shape and same UI as
   * an addon's filter, and the same `conditionMatcher` implementation.
   *
   * Only the `conditions` + `mode` half applies here. `AddonFilter.cap`
   * is IGNORED: the nudge limit is the trigger type's own concept
   * (`maxAttempts`) with its own meaning, and two competing caps on one
   * card would be a trap.
   *
   * Absent / empty conditions → no gate, no memory load, zero cost.
   */
  filter?: AddonFilter;
  /** What to do with a conversation that matched. */
  run: {
    /** The crew whose main-lane chain runs. Required — proactive never
     *  guesses at a crew. */
    crewId: ID;
    /**
     * Optional author text that fills the LLM's user-message slot for
     * the proactive turn (supports the same `{{tokens}}` as any prompt).
     * Blank → the crew runs on conversation history alone.
     *
     * NEVER persisted as a message. Writing it to the transcript would
     * put words in the customer's mouth — they would appear to have
     * typed an instruction they never sent. It is recorded on the
     * trigger event row instead, where the author can read it back.
     */
    brief?: string;
  };
  /** Internal author note. Never shown to a customer. */
  description?: string;
}

/**
 * Agent-level Triggers configuration. Optional for back-compat;
 * readers treat absence as `{ triggers: [] }`.
 */
export interface TriggersDef {
  triggers: AgentTrigger[];
  /**
   * Master on/off for ALL of this agent's triggers at once. Optional +
   * absent-means-enabled, so pre-flag agents are unaffected.
   */
  enabled?: boolean;
}

// ─── Live Brain ────────────────────────────────────────────────────
// The customer-facing "brain" panel shown beside the chat at
// `/:agent/live`. Authored on the `/:agent/builder/live-brain` screen.
// Agent-level (applies to all crews) and part of the versioned agent
// body. See docs/guides/BUILDER_V2_LIVE_BRAIN.md.

/**
 * How a Live Brain panel draws its resolved content. The six templates
 * (task 754):
 *   text   — free-form prose (Markdown)
 *   html   — sanitized HTML (styled cards, custom layout)
 *   tags   — a row of labels, the active one(s) highlighted
 *   fields — key→value rows (predefined keys, values fill in)
 *   bars   — labelled 0–100 fill meters
 *   cards  — discrete title+body blocks
 *
 * `text`/`html` are free strings. `tags`/`fields`/`bars`/`cards` have a
 * fixed data shape the LLM returns (see the render library). For `tags`
 * and `fields` the author can PREDEFINE the fixed part (labels / keys) so
 * the LLM only returns the dynamic part (active / values).
 */
export type PanelRender =
  | 'text' | 'html' | 'tags' | 'fields' | 'bars' | 'cards' | 'journey';

/**
 * A TEXT panel — the author writes free text and drops in live values
 * with `{{...}}` tokens (`{{field:strategy}}`, `{{memory:profile}}`,
 * `{{summary:main}}`). Resolved by plain token substitution; NOT sent to
 * an LLM. Use the `text` render type with this. Markdown is supported in
 * the text (bold / lists / tables), so this is also the "rich text" path.
 */
export interface PanelTextSource {
  kind: 'text';
  text: string;
}

/**
 * A PROMPT panel — a dedicated non-blocking Live-Brain addon computes the
 * content with an LLM. Reuses the SAME authoring pieces as a regular
 * addon: prompt + model, History (how much conversation it sees), a
 * cadence trigger, and the standard run filter (cap + conditions with
 * enum-value completion). It returns the shape the chosen render type
 * expects (text, or the render's JSON — see the render library).
 */
export interface PanelPromptSource {
  kind: 'prompt';
  prompt: string;
  model: ModelRef;
  /**
   * "Max output" (tasks #889, #920): the most the model may write in ONE
   * run, its thinking included. Unset = 16,000 (the default — leave it
   * unset unless there is a reason). Allowed 256–64,000; the Builder offers
   * 4,000 / 8,000 / 16,000 / 32,000 / 64,000.
   *
   * A run that reaches it FAILS (nothing saved, previous memory kept, the
   * run card shows "Stopped at the output limit") — it is never saved as a
   * partial answer. So raise it when an addon writes long JSON (e.g. several
   * product objects in Hebrew) or uses a model that thinks first (Claude
   * Opus/Sonnet 5+, GPT-5.x/6.x); lower it only to cap the cost of a
   * runaway answer. You pay for what is written, not for the limit.
   */
  maxOutputTokens?: number;
  /**
   * How much conversation the addon sees. Same options as an addon's
   * History. Depth matters for a brain — default is several messages,
   * never just the last one.
   */
  history: HistoryMode;
  /** Cadence — how often it runs (non-blocking, off the reply path). */
  trigger: OfflineTrigger;
}

export type PanelSource = PanelTextSource | PanelPromptSource;

export interface BrainPanel {
  id: ID;
  /**
   * Header text shown as the panel's title in the brain. Free text — the
   * author can paste an emoji, a label, or both (there's no separate icon
   * field).
   */
  title: string;
  render: PanelRender;
  source: PanelSource;
  /**
   * Optional run/show gate — the SAME shape + UI as an addon's filter
   * (cap + conditions). Belongs to the panel, not the source: it decides
   * when the panel applies regardless of whether it's `text` or `prompt`.
   */
  filter?: AddonFilter;
  /**
   * TAGS render config. `predefined` → the author's `labels` are always
   * rendered and the LLM returns only which is active; `generated` → the
   * LLM returns the labels too (author sets nothing).
   */
  tags?: { mode: 'predefined' | 'generated'; labels?: string[] };
  /**
   * FIELDS render config. `predefined` → the author's `keys` are always
   * rendered (in order) and the LLM returns the value for each;
   * `generated` → the LLM returns the whole key/value set itself.
   */
  fields?: { mode: 'predefined' | 'generated'; keys?: string[] };
}

/**
 * Agent-level Live Brain configuration. Optional for back-compat;
 * readers treat absence as `{ panels: [] }`.
 */
export interface LiveBrainDef {
  panels: BrainPanel[];
  /**
   * Master on/off for the WHOLE Live Brain — one switch that runs or skips
   * all its panels at once (like turning every addon off together).
   * Optional + absent-means-enabled, so pre-flag agents stay on.
   */
  enabled?: boolean;
  /**
   * Presentation frame (task 754) — the wrapper's look, kept SEPARATE
   * from panel data so it can be restyled without touching the engine.
   * Optional; defaults: vertical stack, half-screen.
   */
  frame?: {
    arrangement?: 'stack' | 'grid';
    openMode?: 'half' | 'full';
  };
}

// ─── Profiler ──────────────────────────────────────────────────────
// A SECOND customer-facing surface, a sibling of Live Brain: a live,
// LLM-built customer profile shown beside the chat (opens on ~1/3
// screen). It reuses the SAME engine — every panel is an ordinary addon
// (prompt/model/history/render/filter) run through `addonRunner` and
// logged in the run log + `llm_usage` — the only difference from a Live
// Brain panel is the memory slot it writes to (`profiler`, not `brain`).
// Authored on the `/:agent/builder/profiler` screen. See the Profiler
// plan. Ask Profiler (natural-language Q&A over the profile) is a
// separate later addition and is intentionally not modelled yet.

/**
 * One Profiler panel. Structurally a {@link BrainPanel} (so authoring,
 * rendering, shapes and the run engine are all shared), plus two
 * Profiler-only display hints. The three "fixed indicators" Noa's spec
 * describes are simply panels with a `bars` render and `placement:
 * 'header'` — nothing is hard-coded; the author arranges them.
 */
export interface ProfilerPanel extends BrainPanel {
  /**
   * Where the panel renders. `header` → the compact indicators strip
   * pinned above the sections (e.g. the Depth / Engagement / Quality
   * bars); `body` → a normal section card in the scroll area. Default
   * `body`.
   */
  placement?: 'header' | 'body';
  /** Internal author-facing note on the panel's purpose. Never shown to
   *  the customer. */
  description?: string;
}

/**
 * Agent-level Profiler configuration. Optional for back-compat; readers
 * treat absence as `{ panels: [] }`.
 */
export interface ProfilerDef {
  panels: ProfilerPanel[];
  /**
   * Master on/off for the WHOLE Profiler — one switch that runs or skips
   * all its panels (and Ask) at once. Optional + absent-means-enabled.
   */
  enabled?: boolean;
  /**
   * Ask Profiler — the headline feature: the user talks to the profile
   * in natural language and it answers about itself (why it inferred
   * something, what's missing, what to ask next). It's an on-demand LLM
   * run (user-triggered, not cadence): the whole current profiler state
   * is handed to the model as JSON alongside the question, and the answer
   * streams back. Logged like any run. Two authored controls (WYSIWYG):
   * the answering `model` and the `prompt` (how the profile speaks about
   * itself — ships with a sensible default, rarely changed). Optional
   * `chips` are preset questions shown in the drawer.
   */
  ask?: {
    enabled: boolean;
    model: ModelRef;
    /** System prompt for how the profile answers about itself. Has a
     *  built-in default; authors rarely change it. */
    prompt: string;
    /** Preset one-tap questions shown in the Ask drawer. */
    chips?: string[];
  };
  /**
   * Presentation frame, kept separate from panel data (mirrors
   * {@link LiveBrainDef.frame}). The Profiler opens on ~1/3 screen by
   * default — smaller than Live Brain.
   */
  frame?: {
    openMode?: 'third' | 'half' | 'full';
  };
}

export interface AgentVersion {
  id: ID;
  number: number;
  description?: string;
  createdAt: string;
  body: AgentBody;
}

export interface AgentDoc {
  id: ID;
  /** URL slug used by /:agent/builder routes. */
  slug: string;
  /** Working copy of the agent name (tracks the viewing version). */
  name: string;
  /** Free-text spec at the agent level. */
  spec: string;
  /** Persona shared across all crews. */
  persona: string;
  defaultCrewId?: ID;
  /**
   * Agent-wide field DEFINITIONS. Visible from every crew of this
   * agent. Extractors anywhere in the agent reference these by id
   * via their `extractsFields` list.
   *
   * Crew-private fields live on `CrewDoc.fields` instead.
   */
  fields: FieldDef[];
  /**
   * Declared memory domains for this agent. Lets the builder UI show
   * a domain in the picker before any field is attached to it (so the
   * user can pre-shape their schema). At runtime, a field's `domain`
   * still wins — declared domains are a UX hint, not a constraint.
   *
   * Optional for back-compat with agents stored before this field
   * shipped; readers should treat absence as `[]`. New agents start
   * with `[]`.
   */
  domains?: string[];
  /**
   * Declared field tags for this agent. Tags are an orthogonal
   * grouping to domain — a field keeps its single canonical domain
   * but can belong to N tags for ad-hoc reference (`{{tag:NAME}}`,
   * `{{tag:NAME:values}}`, `{{tag:NAME:names}}`). Same UX hint vs
   * constraint contract as `domains`: at runtime a field's `tags[]`
   * wins; this list is the authoring vocabulary.
   *
   * Optional for back-compat; readers should treat absence as `[]`.
   */
  tags?: string[];
  /**
   * Agent-wide static parameters — values that don't change per
   * conversation (e.g. the bank's display name). Reference from any
   * prompt template via `#paramName`. See {@link ParameterDef}.
   *
   * Optional for back-compat; readers should treat absence as `[]`.
   * New agents start with `[]`.
   */
  parameters?: ParameterDef[];
  /**
   * Agent-wide enum type bible — value vocabularies + per-value
   * knowledge (umbrella prompt, free-form sections like
   * `how_to_identify`). FieldDefs with `type: 'enum'` reference one
   * via `enumType: <EnumTypeDef.id>`. Consumed by the assembler
   * automatically — no addon required. Two token families:
   * `{{enum:NAME[:SECTION]}}` (every value, aggregate) and
   * `{{dc:FIELD[:SECTION|:*]}}` (current matched value of a specific
   * field). See {@link EnumTypeDef}.
   *
   * Optional for back-compat; readers should treat absence as `[]`.
   */
  enums?: EnumTypeDef[];
  /**
   * Agent-level Cortex — a chain of addons that runs BEFORE the crew's
   * cortex on every turn, regardless of which crew is current. Same
   * `AddonInstance` shape as `CrewDoc.addons` so all plugins work
   * unchanged. The runtime concatenates `agent.cortex` then
   * `crew.addons` and walks the merged list per lane (today: blocking
   * lane only). Crew addons can read whatever agent addons wrote to
   * memory / thinking this turn.
   *
   * Restricted plugins at this scope:
   *   - Talker (no crew context — you need a crew to speak).
   *   - Transition Router (no crew transitions to route).
   *
   * Optional for back-compat; readers should treat absence as `[]`.
   */
  cortex?: AddonInstance[];
  /**
   * Agent-level reusable prompt content. Each snippet is a named,
   * optionally-gated chunk that any addon's prompt can inline via
   * `{{snippet:NAME}}`. See {@link SnippetDef} and
   * `docs/guides/BUILDER_V2_SNIPPETS.md`.
   *
   * Optional for back-compat; readers should treat absence as `[]`.
   */
  snippets?: SnippetDef[];
  /**
   * Agent-level personas — named voice/role blocks injected into addon
   * prompts via `{{persona}}` / `{{persona:NAME}}`. See {@link PersonaDef}
   * and `PersonasScreen`. Supersedes the single `persona` string for
   * multi-persona agents (which stays as a fallback).
   *
   * Optional for back-compat; readers should treat absence as `[]`.
   */
  personas?: PersonaDef[];
  /**
   * Agent-level Live Brain — the customer-facing brain panel shown
   * beside the chat at `/:agent/live`. Authored on the
   * `/:agent/builder/live-brain` screen. Part of the versioned agent
   * body (so every version implies its own Live Brain setup).
   *
   * Optional for back-compat; readers should treat absence as
   * `{ panels: [] }`.
   */
  liveBrain?: LiveBrainDef;
  /**
   * Agent-level Profiler — a second customer-facing surface beside the
   * chat (a live, LLM-built customer profile), sibling to `liveBrain`.
   * Authored on the `/:agent/builder/profiler` screen. Part of the
   * versioned agent body. Optional for back-compat; readers treat
   * absence as `{ panels: [] }`.
   */
  profiler?: ProfilerDef;
  /**
   * Agent-level Triggers — the PROACTIVE surface. Rules that watch this
   * agent's conversations and launch a crew on the ones that match, with
   * no user message involved. Authored on the `/:agent/builder/triggers`
   * screen. Part of the versioned agent body.
   *
   * Optional for back-compat; readers treat absence as
   * `{ triggers: [] }`.
   */
  triggers?: TriggersDef;
  /**
   * The CREWS sidebar hierarchy — display only, the runtime ignores it.
   * See {@link CrewTreeDef}. Optional; absence = every crew top level.
   */
  crewTree?: CrewTreeDef;
  /**
   * Model route (task #984) — WHERE this agent's model calls go.
   *   - absent / `'direct'` — our own provider keys, straight to
   *     Anthropic / OpenAI / Google. The default; stored as ABSENT
   *     (empty == absent, so agents saved before #984 never look dirty).
   *   - `'vertex'` — the same models, prompts and request shapes, but every
   *     call goes through Google Vertex AI in the environment's Google Cloud
   *     project (env `VERTEX_PROJECT_ID`, `VERTEX_LOCATION`). For customers
   *     (banks) that require it.
   *
   * Versioned with the body: the customer chat follows the published
   * version, so a switch reaches customers only once that version is
   * published. Every model call made for the agent honours it (Talker,
   * Thinker, extractors / reasoners, KB Retriever steps, Live Brain and
   * Profiler panels, Ask Profiler, proactive turns). NO fallback: on Vertex
   * a model that isn't on Vertex (`vertex` in GET /api/models), an OpenAI
   * add-on with Web search on, or a missing server setting makes the call
   * FAIL loudly — never silently direct. Still direct on both routes:
   * knowledge-base embeddings, transcription, the simulated user, Alfred.
   * See BUILDER_V2.md #60 and services/modelRoute.js.
   */
  modelRoute?: ModelRoute;
  /**
   * Data protection (task #986): code-only detectors that stop a customer
   * message holding sensitive personal data before it is saved or reaches
   * a model. Absent = off. Versioned with the body — the customer chat
   * follows the published version. A crew may override the detector
   * switches (`CrewDoc.dataProtection`). See BUILDER_V2.md #62.
   */
  dataProtection?: DataProtectionSettings;
  /**
   * Voice in the chats (board #1072): the microphone and "Listen" on the
   * agent's answers, the voice and its pronunciation table. Absent = off.
   * Versioned with the body — the customer chat follows the published
   * version, the Builder chat the working copy. See {@link VoiceSettings}.
   */
  voice?: VoiceSettings;
  /**
   * The crews that belong to this agent. NOT part of the agent
   * version body — crews are their own versioned entities and live
   * here as siblings of the version history.
   */
  crews: CrewDoc[];
  /** Snapshot history of the agent body (persona, spec, name, …). */
  versions: AgentVersion[];
  /** The version the runtime uses. Moves on "Save as new version" (new
   *  version = active + viewing, task #873) or "Set as active". */
  activeVersionId: ID;
  /** The version currently loaded into the working copy. */
  viewingVersionId: ID;
  /**
   * The CUSTOMER-facing version, decoupled from `activeVersionId`. The
   * public runtime (version:'published') resolves this, falling back to
   * active→viewing when null. Moved only by an explicit Publish action.
   * `null`/undefined = not published yet.
   */
  publishedVersionId?: ID | null;
}

/**
 * Shared shape for a version's metadata. Both `CrewVersion` and
 * `AgentVersion` satisfy it. Used by the generic version UI
 * components (pill + toolbar) so they can render either kind.
 */
export interface VersionMeta {
  id: ID;
  number: number;
  description?: string;
  createdAt: string;
}

export interface ProjectDoc {
  id: ID;
  name: string;
  /** Free-text spec at the project level. */
  spec: string;
  agents: AgentDoc[];
}

/** Pointer to which slice of the doc the user is currently editing. */
export interface BuilderSelection {
  level: 'project' | 'agent' | 'crew';
  agentId?: ID;
  crewId?: ID;
}

// ─── Live data (#1058) ─────────────────────────────────────────────
//
// An agent's live sources — outside information (news feeds, rates…)
// brought in on a schedule. NOT part of the agent body: they live in their
// own tables (live_sources / live_source_runs, migration 081) and are read
// and written through /api/live-data (liveData/route.js), the management
// center and the Builder MCP. The agent reads a source's latest text with
// the prompt token {{live:KEY}} ({{live:KEY:updated}} = when it was written).

/** One input of a source: a feed or another reader (liveData/readers). */
export interface LiveSourceInput {
  id: string;
  /** Reader kind: 'rss' | 'bank-of-israel'. */
  kind: string;
  name: string;
  url?: string;
}

/** The last status of one input, kept on the source after every run. */
export interface LiveInputStatus {
  name: string;
  kind: string;
  status: 'ok' | 'failed';
  items: number;
  error?: string;
  at: string;
}

export interface LiveSourceSchedule {
  /** 15 | 30 | 60 | 120 | 180 | 360 | 720 | 1440 */
  everyMinutes: number;
  /** "HH:MM" local; both or neither (null = around the clock). */
  activeFrom: string | null;
  activeTo: string | null;
  timezone: string;
}

/** A field of a type's settings form (liveData/types/<typeId>/type.json). */
export interface LiveSettingField {
  key: string;
  kind: 'inputs' | 'number' | 'model' | 'prompt' | 'text';
  label: string;
  help: string;
  min?: number;
  max?: number;
}

/** A source type from the registry (GET /api/live-data/types). */
export interface LiveSourceType {
  typeId: string;
  displayName: string;
  description: string;
  purpose: string;
  icon: string;
  color: string;
  defaultSchedule: LiveSourceSchedule;
  defaultMaxChars: number;
  defaults: Record<string, unknown>;
  settings: LiveSettingField[];
  promptTokens?: Array<{ token: string; what: string }>;
  guide?: { inOneLine: string; goodFor: string[]; notFor: string[] };
}

export interface LiveReaderKind {
  id: string;
  label: string;
  needsUrl: boolean;
}

export type LiveRunStatus = 'running' | 'updated' | 'unchanged' | 'failed';

export interface LiveSource {
  id: string;
  agentId: string;
  /** Unique per agent; the token is {{live:KEY}}. Never changes. */
  key: string;
  token: string;
  name: string;
  typeId: string;
  typeName: string;
  icon: string;
  enabled: boolean;
  settings: Record<string, unknown> & { inputs?: LiveSourceInput[] };
  schedule: LiveSourceSchedule;
  scheduleText: string;
  /** Cap on the text the agent gets, in characters. */
  maxChars: number;
  /** The latest text (absent in list-without-content answers). */
  content?: string | null;
  contentChars: number;
  contentAt: string | null;
  /** Per input id: its last status. */
  inputs: Record<string, LiveInputStatus>;
  /** Set when the latest text was cut by the cap. */
  truncated: { from: number; to: number } | null;
  lastRun: { id: string; status: LiveRunStatus; startedAt: string; error: string | null } | null;
  running: { runId: string; since: string } | null;
  nextRunAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** "all" listings only. */
  agentSlug?: string;
  agentName?: string;
}

export interface LiveRunLogLine {
  at: string;
  step: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  data?: Record<string, unknown>;
}

export interface LiveRun {
  id: string;
  sourceId: string;
  agentId: string;
  sourceKey?: string;
  sourceName?: string;
  agentSlug?: string;
  agentName?: string;
  trigger: 'schedule' | 'manual' | 'mcp';
  startedBy: string | null;
  status: LiveRunStatus;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  itemsRead: number | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  truncated: boolean;
  errorCode: string | null;
  error: string | null;
  /** Full run only (GET /runs/:id). */
  log?: LiveRunLogLine[];
  output?: string | null;
  logLines?: number;
}
