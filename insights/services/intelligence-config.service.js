/**
 * Aspect Intelligence per-dataset config storage.
 *
 * Same shape as services/schedule-config.service.js: one JSON blob per
 * dataset in the generic `provider_config` key/value table, written via
 * insert().onConflictDoUpdate() — no dedicated migration/table needed.
 * Registry defaults (../datasets/registry.js) are layered underneath a
 * stored override, so a dataset with no row yet still resolves to sensible
 * (but disabled) values.
 *
 * Version history is scoped PER SECTION, not one combined dataset-wide
 * history — "Config" (brandLabel/dataModelDescription) and "Prompts"
 * (bootstrapPrompts/examplePrompts) are edited and saved independently (see
 * DatasetConfigPage/DatasetPromptsPage), so each gets its own history array
 * on the same blob (`configHistory`, `promptsHistory`) rather than one
 * combined list where restoring one section would be entangled with the
 * other's edits. setConfig() snapshots the PRE-write state of whichever
 * section(s) the patch actually touches (newest first, capped at
 * HISTORY_LIMIT). restoreVersion() re-applies a past snapshot via
 * setConfig() itself, so restoring is itself snapshotted too — nothing is
 * ever destructively lost.
 *
 * Every write is a compare-and-swap on the stored blob (task #127): three
 * editors now write the quick questions (the admin page, the client's
 * Settings page and the chat-editor MCP), and a plain read-modify-write let
 * two saves landing together silently drop one. A write that loses the race is
 * re-run on the fresh row, unless the caller pinned the version it read
 * (`expectedRev`), in which case it is refused with 409 so a person re-reads
 * instead of overwriting a change they never saw.
 */

const db = require('../../services/db.pg');
const { providerConfig } = require('../../db/schema');
const { and, eq } = require('drizzle-orm');
const registry = require('../datasets/registry');

const HISTORY_LIMIT = 20;
// Undo for the chat welcome screen is step by step (one MCP call = one
// version), so it needs a deeper history than a form saved now and then.
const HISTORY_LIMITS = { quickQuestions: 30 };

// Which config fields belong to each independently-versioned section.
const SECTION_FIELDS = {
  config: ['brandLabel', 'dataModelDescription'],
  prompts: ['bootstrapPrompts', 'examplePrompts'],
  // Per-client Data Chat quick questions (task #63) — {icon, title, question}[].
  // Separate section (own history) because it's edited from its own hidden
  // admin page, on its own schedule, independent of the other two.
  // chatCategories (task #127) are the welcome screen's tabs; they share the
  // section, so one undo brings the tabs and the questions in them back together.
  quickQuestions: ['quickQuestions', 'chatCategories'],
};

/** Sections that carry a version number, who changed them, and when (task #127). */
const TRACKED_SECTIONS = ['quickQuestions'];

const EMPTY_META = { rev: 0, changedAt: null, by: null, note: null };

function keyFor(datasetId) {
  return `intel_config_${datasetId}`;
}

function defaultsFor(datasetId) {
  const entry = registry.get(datasetId);
  if (!entry) return null;
  return {
    // Verified/live by default: hypertoy (reconciled to the client's own Qlik
    // dashboard) and zolstock (33/33 figures matched in the 2026-08-11
    // accuracy suite — the best result of the 6 datasets — after the
    // items/stores dimension tables and schema-rules landed). The other four
    // still default off until they get the same pass. realestate is the
    // seeded real-estate demo — live by default, it exists only to be shown.
    enabled: entry.id === 'hypertoy' || entry.id === 'zolstock' || entry.id === 'realestate',
    dataModelDescription: entry.defaultDataModelDescription,
    brandLabel: entry.defaultBrandLabel,
    bootstrapPrompts: entry.defaultBootstrapPrompts,
    examplePrompts: entry.defaultExamplePrompts,
    // Empty by default, not sourced from the registry: the client's Data
    // Chat welcome screen (ChatWelcome.tsx) falls back to the agent's own
    // hardcoded quickQuestions (src/agents/<slug>.config.ts) whenever this
    // is empty, so an unconfigured dataset is unaffected.
    quickQuestions: [],
    // Empty = the welcome screen guesses each tile's tab from its words, as it
    // always has (ChatWelcome.tsx). Set = the client's own tabs, in this order.
    chatCategories: [],
  };
}

async function getRawValue(datasetId) {
  const drizzle = db.getDrizzle();
  const [row] = await drizzle.select().from(providerConfig).where(eq(providerConfig.key, keyFor(datasetId))).limit(1);
  return row?.value || null;
}

/**
 * Stores `value` only if the row still holds `expected` (null = no row yet).
 * @returns {Promise<boolean>} false when another write landed in between.
 */
async function swapValue(datasetId, expected, value) {
  const drizzle = db.getDrizzle();
  const key = keyFor(datasetId);
  const rows = expected === null
    ? await drizzle.insert(providerConfig).values({ key, value }).onConflictDoNothing().returning({ key: providerConfig.key })
    : await drizzle.update(providerConfig).set({ value, updatedAt: new Date() })
      .where(and(eq(providerConfig.key, key), eq(providerConfig.value, expected)))
      .returning({ key: providerConfig.key });
  return rows.length > 0;
}

function metaOf(parsed, section) {
  const m = parsed[`${section}Meta`];
  return m && typeof m === 'object' ? { ...EMPTY_META, ...m } : { ...EMPTY_META };
}

/** Parses the stored blob (or defaults if none) into every field, INCLUDING the section histories — internal use only, see parseEntry() for the public (history-stripped) shape. */
function parseFull(raw, datasetId) {
  const defaults = defaultsFor(datasetId);
  const empty = { ...defaults, configHistory: [], promptsHistory: [], quickQuestionsHistory: [], quickQuestionsMeta: { ...EMPTY_META } };
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw);
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
      dataModelDescription: parsed.dataModelDescription || defaults.dataModelDescription,
      brandLabel: parsed.brandLabel || defaults.brandLabel,
      bootstrapPrompts: Array.isArray(parsed.bootstrapPrompts) ? parsed.bootstrapPrompts : defaults.bootstrapPrompts,
      examplePrompts: Array.isArray(parsed.examplePrompts) ? parsed.examplePrompts : defaults.examplePrompts,
      quickQuestions: Array.isArray(parsed.quickQuestions) ? parsed.quickQuestions : defaults.quickQuestions,
      chatCategories: Array.isArray(parsed.chatCategories) ? parsed.chatCategories : defaults.chatCategories,
      configHistory: Array.isArray(parsed.configHistory) ? parsed.configHistory : [],
      promptsHistory: Array.isArray(parsed.promptsHistory) ? parsed.promptsHistory : [],
      quickQuestionsHistory: Array.isArray(parsed.quickQuestionsHistory) ? parsed.quickQuestionsHistory : [],
      quickQuestionsMeta: metaOf(parsed, 'quickQuestions'),
    };
  } catch {
    return empty;
  }
}

/** Public shape (no history — kept out of the hot list/get paths to avoid bloating every dataset-list response with old text blobs). */
function parseEntry(raw, datasetId) {
  const { configHistory, promptsHistory, quickQuestionsHistory, ...rest } = parseFull(raw, datasetId);
  return rest;
}

/** @returns {Object|null} resolved config (stored override merged over registry defaults), or null for an unknown dataset. */
async function getConfig(datasetId) {
  if (!registry.get(datasetId)) return null;
  return parseEntry(await getRawValue(datasetId), datasetId);
}

function sectionKey(c, section) {
  return JSON.stringify(SECTION_FIELDS[section].map(f => c[f]));
}

function conflict(currentRev, expectedRev) {
  const err = new Error(Number(expectedRev) > currentRev
    ? `There is no version ${expectedRev} of the questions yet (they are now version ${currentRev}). Read them again and redo the change.`
    : `The questions were changed by someone else since they were read (now version ${currentRev}). Read them again and redo the change.`);
  err.status = 409;
  err.currentRev = currentRev;
  return err;
}

/**
 * @param {Object} patch  fields to change; unknown fields are ignored.
 * @param {Object} [opts]
 * @param {string} [opts.by]          who is saving — shown in the quick-questions history.
 * @param {string} [opts.note]        one line on what changed — same.
 * @param {number} [opts.expectedRev] the quick-questions version the caller read; a
 *   newer stored one refuses the write (409) instead of overwriting it.
 * @returns {Object|null} the updated config (no history fields), or null for an unknown dataset.
 */
async function setConfig(datasetId, patch, opts = {}) {
  if (!registry.get(datasetId)) return null;
  for (let attempt = 1; ; attempt++) {
    const raw = await getRawValue(datasetId);
    const current = parseFull(raw, datasetId);
    if (opts.expectedRev !== undefined && opts.expectedRev !== null
      && Number(opts.expectedRev) !== current.quickQuestionsMeta.rev) {
      throw conflict(current.quickQuestionsMeta.rev, opts.expectedRev);
    }
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      dataModelDescription: typeof patch.dataModelDescription === 'string' ? patch.dataModelDescription : current.dataModelDescription,
      brandLabel: typeof patch.brandLabel === 'string' ? patch.brandLabel : current.brandLabel,
      bootstrapPrompts: Array.isArray(patch.bootstrapPrompts) ? patch.bootstrapPrompts : current.bootstrapPrompts,
      examplePrompts: Array.isArray(patch.examplePrompts) ? patch.examplePrompts : current.examplePrompts,
      quickQuestions: Array.isArray(patch.quickQuestions) ? patch.quickQuestions : current.quickQuestions,
      chatCategories: Array.isArray(patch.chatCategories) ? patch.chatCategories : current.chatCategories,
    };

    const histories = {};
    const metas = {};
    for (const [section, fields] of Object.entries(SECTION_FIELDS)) {
      const historyField = `${section}History`;
      const touched = fields.some(f => f in patch);
      const changed = touched && sectionKey(current, section) !== sectionKey(next, section);
      const tracked = TRACKED_SECTIONS.includes(section);
      const snapshot = { savedAt: Date.now(), ...Object.fromEntries(fields.map(f => [f, current[f]])) };
      // A tracked snapshot keeps who made the state it holds, so the history
      // reads "version 7, by Itzik" rather than an anonymous timestamp.
      if (tracked) snapshot.meta = current[`${section}Meta`];
      histories[historyField] = changed
        ? [snapshot, ...current[historyField]].slice(0, HISTORY_LIMITS[section] || HISTORY_LIMIT)
        : current[historyField];
      if (tracked) {
        const meta = current[`${section}Meta`];
        metas[`${section}Meta`] = changed
          ? { rev: meta.rev + 1, changedAt: new Date().toISOString(), by: opts.by || null, note: opts.note || null }
          : meta;
      }
    }

    const value = JSON.stringify({ ...next, ...histories, ...metas });
    if (await swapValue(datasetId, raw, value)) return { ...next, ...metas };
    // Someone saved in between: redo on top of it. A pinned version is checked
    // again at the top — refused if the questions moved on, retried if the
    // write that landed was another field (the prompts, the brand label...).
    if (attempt >= 5) throw new Error('The configuration kept changing while saving; try again.');
  }
}

/** @returns {Array|null} version history for one section ('config' | 'prompts' | 'quickQuestions'), newest first — or null for an unknown dataset/section. */
async function getHistory(datasetId, section) {
  if (!registry.get(datasetId) || !SECTION_FIELDS[section]) return null;
  return parseFull(await getRawValue(datasetId), datasetId)[`${section}History`];
}

/** Re-applies a past snapshot (by its savedAt timestamp) for one section via setConfig() — the state right before restoring is itself snapshotted, so this is undoable too. @returns {Object|null} the updated config, or null if the dataset/section/version doesn't exist. */
async function restoreVersion(datasetId, section, savedAt, opts = {}) {
  const history = await getHistory(datasetId, section);
  if (!history) return null;
  const entry = history.find(h => h.savedAt === savedAt);
  if (!entry) return null;
  const patch = {};
  // An entry saved before a field existed (chatCategories, task #127) restores
  // it as empty, which is what the screen showed at the time.
  for (const f of SECTION_FIELDS[section]) patch[f] = Array.isArray(entry[f]) ? entry[f] : (f === 'chatCategories' ? [] : entry[f]);
  return setConfig(datasetId, patch, opts);
}

/** Removes one version entry from a section's history (doesn't touch the live config). @returns {boolean|null} true if removed, false if not found, null for an unknown dataset/section. */
async function deleteVersion(datasetId, section, savedAt) {
  if (!registry.get(datasetId) || !SECTION_FIELDS[section]) return null;
  for (let attempt = 1; ; attempt++) {
    const raw = await getRawValue(datasetId);
    const current = parseFull(raw, datasetId);
    const historyField = `${section}History`;
    const before = current[historyField].length;
    const filtered = current[historyField].filter(h => h.savedAt !== savedAt);
    if (filtered.length === before) return false;
    if (await swapValue(datasetId, raw, JSON.stringify({ ...current, [historyField]: filtered }))) return true;
    if (attempt >= 5) throw new Error('The configuration kept changing while saving; try again.');
  }
}

/** All dataset configs in one query — used by the admin datasets list and by insights.routes.js to filter enabled datasets. */
async function getAllConfigs() {
  const drizzle = db.getDrizzle();
  const rows = await drizzle.select().from(providerConfig);
  const byKey = new Map(rows.map(r => [r.key, r.value]));
  return registry.all().map(entry => ({
    id: entry.id,
    ...parseEntry(byKey.get(keyFor(entry.id)), entry.id),
  }));
}

module.exports = { getConfig, setConfig, getAllConfigs, getHistory, restoreVersion, deleteVersion };
