/**
 * The Data Chat welcome screen as something people edit (task #127): its tabs
 * (`chatCategories`) and the quick-question tiles in them (`quickQuestions`).
 *
 * Both live in the client's Intelligence config (intelligence-config.service),
 * in one versioned section, so a single undo brings the tabs and their tiles
 * back together. Three editors write them — the internal admin page, the
 * client's Settings page and the chat-editor MCP (Itzik's own AI) — and all of
 * them go through this file, so a tile saved from any of them keeps its tab.
 *
 * Shapes as stored:
 *   category  { id, title, i18n: { he: { title } } }        order = array order
 *   question  { id, icon, text, question, category?, group?, i18n: { he: { text, question, group? } } }
 * `text` / `question` / `title` are the English base; `i18n.he` the Hebrew one.
 *
 * A category only steers which tab a tile sits under. The chat itself never
 * sees it: a tile sends its question text and nothing else (ChatWelcome.tsx).
 *
 * The web pages are lenient (they trim to the limits, as they always did); the
 * MCP is strict and answers every broken rule with a sentence the AI can act on.
 */

const crypto = require('crypto');
const intelligenceConfigService = require('./intelligence-config.service');

// `icon` is in UTF-16 units: one emoji can take 11 (a family) — see needIcon.
const LIMITS = { categories: 6, perCategory: 12, title: 40, label: 60, question: 300, icon: 16, group: 40 };

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Every text here is one line on a tile or a tab, so line breaks and runs of
// spaces fold to one space.
const str = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const newId = prefix => `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

const graphemes = v => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(v)].map(s => s.segment);

/** Whole characters only, up to `max` code units — slicing a string can cut an emoji in half. */
function clip(v, max) {
  let out = '';
  for (const g of graphemes(v)) {
    if (out.length + g.length > max) break;
    out += g;
  }
  return out;
}

// ── shared normalisation (every editor) ─────────────────────────────────────

function cleanCategory(c) {
  if (!c || typeof c !== 'object') return null;
  const title = str(c.title).slice(0, LIMITS.title);
  if (!title) return null;
  const he = str(c.i18n?.he?.title).slice(0, LIMITS.title);
  return {
    id: ID_RE.test(str(c.id)) ? str(c.id) : newId('c'),
    title,
    ...(he ? { i18n: { he: { title: he } } } : {}),
  };
}

function cleanQuestion(q) {
  if (!q || typeof q !== 'object') return null;
  const text = str(q.text).slice(0, LIMITS.label);
  const question = str(q.question).slice(0, LIMITS.question);
  if (!text || !question) return null;
  const out = {
    id: ID_RE.test(str(q.id)) ? str(q.id) : newId('q'),
    icon: clip(str(q.icon), LIMITS.icon),
    text,
    question,
  };
  const category = str(q.category);
  if (category) out.category = category;
  // `group` is the topic heading inside a tab (task #112). Untouched here.
  const group = str(q.group).slice(0, LIMITS.group);
  if (group) out.group = group;
  const i18n = {};
  for (const [lang, v] of Object.entries(q.i18n && typeof q.i18n === 'object' ? q.i18n : {})) {
    if (!/^[a-z]{2}$/.test(lang) || !v || typeof v !== 'object') continue;
    const t = str(v.text).slice(0, LIMITS.label);
    const qq = str(v.question).slice(0, LIMITS.question);
    const g = str(v.group).slice(0, LIMITS.group);
    if (t && qq) i18n[lang] = { text: t, question: qq, ...(g ? { group: g } : {}) };
  }
  if (Object.keys(i18n).length) out.i18n = i18n;
  return out;
}

/**
 * What every editor's save goes through: drops blank rows, gives every tile and
 * tab a stable id, keeps ids unique, and — when the client has tabs — puts any
 * tile whose tab is missing or unknown into the first tab, so no tile can fall
 * off the screen, and stores the tiles grouped in tab order (the Settings page
 * lists them as stored). Without tabs the category field means nothing and is
 * dropped.
 */
function normalize(quickQuestions, chatCategories) {
  const seen = new Set();
  const unique = (item, prefix) => {
    while (seen.has(item.id)) item.id = newId(prefix);
    seen.add(item.id);
    return item;
  };
  const categories = (Array.isArray(chatCategories) ? chatCategories : [])
    .map(cleanCategory).filter(Boolean).map(c => unique(c, 'c'));
  const catIds = new Set(categories.map(c => c.id));
  const questions = (Array.isArray(quickQuestions) ? quickQuestions : [])
    .map(cleanQuestion).filter(Boolean).map(q => unique(q, 'q'))
    .map(q => {
      if (!categories.length) { const { category, ...rest } = q; return rest; }
      return catIds.has(q.category) ? q : { ...q, category: categories[0].id };
    });
  const tabIndex = new Map(categories.map((c, i) => [c.id, i]));
  // Array.prototype.sort is stable: the order inside each tab is kept.
  if (categories.length) questions.sort((a, b) => tabIndex.get(a.category) - tabIndex.get(b.category));
  return { quickQuestions: questions, chatCategories: categories };
}

// ── the screen as the MCP shows it ──────────────────────────────────────────

const bilingual = (en, he) => ({ en, he: he || '' });

function view(config) {
  const meta = config.quickQuestionsMeta || {};
  const categories = (config.chatCategories || []).map(c => ({
    id: c.id,
    title: bilingual(c.title, c.i18n?.he?.title),
    questions: (config.quickQuestions || []).filter(q => q.category === c.id).map(q => ({
      id: q.id,
      icon: q.icon || '',
      label: bilingual(q.text, q.i18n?.he?.text),
      question: bilingual(q.question, q.i18n?.he?.question),
    })),
  }));
  const empty = !(config.quickQuestions || []).length;
  return {
    version: meta.rev || 0,
    lastChange: meta.changedAt ? { at: meta.changedAt, by: meta.by, what: meta.note } : null,
    categories,
    shownInChat: categories.filter(c => c.questions.length).map(c => c.id),
    // Saved empty from the Settings page: the chat then shows its built-in tiles, not these tabs.
    ...(empty ? { notice: 'No questions are saved, so the chat shows its built-in questions instead of these categories. Adding a question brings the categories back.' } : {}),
    ...(config.notEditedYet ? { notice: 'Nobody has edited this screen yet: this is how it shows today. The first change saves it; nothing else on it moves.' } : {}),
    limits: { categories: LIMITS.categories, questionsPerCategory: LIMITS.perCategory, categoryTitle: LIMITS.title, label: LIMITS.label, question: LIMITS.question },
  };
}

// ── a client's screen before anyone edited it ───────────────────────────────

// Until a client's screen is edited, its tiles are the agent's built-in ones,
// written in the client app's code (src/agents/<slug>.config.ts). The client
// exports them, already under the tabs they show under, with
// scripts/export-chat-welcome.cjs; re-export when an agent's built-in tiles change.
const BUILTIN = require('./chat-welcome-builtin.json');

const WORLDS = ['sales', 'inventory', 'customers', 'general'];
// The client's chatWorlds.ts WORLD_WORDS, copied: it picks the tab of a saved
// tile while a client has no tabs of its own. The battery checks the two agree.
const WORLD_WORDS = [
  ['general', /רווח והפסד|מאזן|תזרים|הוצאות תפעול|profit (&|and) loss|p&l|balance sheet|cash ?flow|operating cost/],
  ['customers', /לקוח|מועדון|נטיש|customer|club|member|churn|loyal/],
  ['inventory', /מלאי(?![םת])|הזמנות דחופות|הזמנות רכש|העבר|רכש|חוסר|איטי|ספק|stock|inventor|reorder|transfer|purchas|slow|supplier|shortage/],
  ['sales', /מכיר|נמכר|רווח|הכנס|סל |מבצע|קופון|סניפ|השוואה|sales|sell|revenue|profit|margin|basket|promotion|coupon|branch|store|year over year|ytd|top products/],
];

function worldOf(q) {
  if (WORLDS.includes(q.world)) return q.world;
  const parts = [q.text, q.question];
  for (const loc of Object.values(q.i18n && typeof q.i18n === 'object' ? q.i18n : {})) parts.push(loc?.text, loc?.question);
  const words = parts.filter(Boolean).join(' ').toLowerCase();
  return WORLD_WORDS.find(([, re]) => re.test(words))?.[0] ?? 'general';
}

/** Same tile, same id on every read — the AI reads ids and writes with them in the next call. */
const stableId = (datasetId, i, q) => `q-${crypto.createHash('sha1').update(`${datasetId}\n${i}\n${q.text}\n${q.question}`).digest('hex').slice(0, 8)}`;

/**
 * The screen as it shows today, as editable tabs — the same thing the admin
 * page's "Make the tabs editable" saves (client chatWorlds.ts
 * startTabsFromScreen): the client's saved tiles if it has any, else the
 * agent's built-in ones. null = the client shows no tiles at all.
 */
function startingScreen(datasetId, config) {
  const saved = config.quickQuestions || [];
  const start = saved.length
    ? (() => {
      const worlds = saved.map(worldOf);
      return {
        chatCategories: WORLDS.filter(w => worlds.includes(w)).map(w => ({ id: w, title: BUILTIN._worldTitles[w].en, i18n: { he: { title: BUILTIN._worldTitles[w].he } } })),
        quickQuestions: saved.map((q, i) => { const { world, ...rest } = q; return { ...rest, category: worlds[i] }; }),
      };
    })()
    : BUILTIN[datasetId] && { chatCategories: BUILTIN[datasetId].chatCategories, quickQuestions: BUILTIN[datasetId].quickQuestions };
  if (!start?.quickQuestions?.length) return null;
  return { ...start, quickQuestions: start.quickQuestions.map((q, i) => ({ ...q, id: ID_RE.test(str(q.id)) ? q.id : stableId(datasetId, i, q) })) };
}

// ── MCP operations (strict) ─────────────────────────────────────────────────

/**
 * The client's screen to edit. One never edited before is shown as it is
 * today, and the first change saves it together with that change (the version
 * the AI read is still the stored one, so the write is pinned as usual) —
 * nothing on the screen moves until someone changes something.
 */
async function load(datasetId) {
  const config = await intelligenceConfigService.getConfig(datasetId);
  if (!config) throw fail(404, `There is no Intelligence Center client called '${datasetId}'.`);
  if (config.chatCategories?.length) return config;
  const start = startingScreen(datasetId, config);
  if (!start) throw fail(404, `'${datasetId}' shows no quick questions on its chat welcome screen, so there is nothing here to edit.`);
  return { ...config, ...normalize(start.quickQuestions, start.chatCategories), notEditedYet: true };
}

function needVersion(version) {
  if (!Number.isInteger(version) || version < 0) {
    throw fail(400, 'Every change needs `version`: the number get_welcome_screen (or your last change) returned.');
  }
  return version;
}

const count = (v, re) => (v.match(re) || []).length;
const HEBREW = /[א-ת]/g;
const LATIN = /[A-Za-z]/g;

/**
 * Both languages, each in its own field. An English field that is mostly
 * Hebrew is a swap (a Hebrew store name inside an English question is fine),
 * and a Hebrew question with no Hebrew in it was never translated. A short
 * Hebrew label or title may be Latin only ("VIP"), so only questions are held
 * to that.
 */
function needBilingual(value, field, max, { hebrewRequired = false } = {}) {
  const en = str(value?.en);
  const he = str(value?.he);
  if (!en || !he) throw fail(400, `${field} needs both English (en) and Hebrew (he).`);
  for (const [lang, v] of [['en', en], ['he', he]]) {
    if (v.length > max) throw fail(400, `${field}.${lang} is ${v.length} characters; the most is ${max}. Shorten it.`);
  }
  if (count(en, HEBREW) > count(en, LATIN)) {
    throw fail(400, `${field}.en is written in Hebrew. Put the English wording in ${field}.en and the Hebrew in ${field}.he.`);
  }
  if (hebrewRequired && !count(he, HEBREW)) {
    throw fail(400, `${field}.he has no Hebrew in it. Translate it into Hebrew, as a store manager would say it.`);
  }
  return { en, he };
}

function needIcon(icon) {
  const v = str(icon);
  if (!v) return v;
  // One character as a person sees it, never a word or a number (a keycap 7️⃣ is an emoji).
  if (graphemes(v).length !== 1 || v.length > LIMITS.icon || (/[\p{L}\p{N}]/u.test(v) && !v.includes('⃣'))) {
    throw fail(400, `icon must be one emoji, like 📈; got "${v}".`);
  }
  return v;
}

/** No two tiles in one tab with the same label, in either language. */
function uniqueLabel(config, categoryId, label, exceptId) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const twin = config.quickQuestions.find(q => q.category === categoryId && q.id !== exceptId
    && (same(q.text, label.en) || same(q.i18n?.he?.text || '', label.he)));
  if (twin) {
    const tab = config.chatCategories.find(c => c.id === categoryId);
    throw fail(400, `Category "${tab?.title}" already has a tile "${twin.text}" / "${twin.i18n?.he?.text || ''}" (${twin.id}). Give this one a different label, or edit that one.`);
  }
}

function findCategory(config, id) {
  const c = config.chatCategories.find(x => x.id === id);
  if (!c) {
    throw fail(404, `There is no category '${id}'. Categories now: ${config.chatCategories.map(x => `${x.id} (${x.title})`).join(', ')}.`);
  }
  return c;
}

function findQuestion(config, id) {
  const q = config.quickQuestions.find(x => x.id === id);
  if (!q) throw fail(404, `There is no question '${id}'. Read the screen with get_welcome_screen for the current ids.`);
  return q;
}

function uniqueTitle(config, title, exceptId) {
  for (const c of config.chatCategories) {
    if (c.id === exceptId) continue;
    if (c.title.toLowerCase() === title.en.toLowerCase() || (c.i18n?.he?.title || '') === title.he) {
      throw fail(400, `A category with this title already exists: ${c.id} ("${c.title}" / "${c.i18n?.he?.title || ''}"). Titles must be unique.`);
    }
  }
}

/** 1-based position into a 0-based index; past the end = the end. */
function indexFor(position, length) {
  if (position === undefined || position === null) return length;
  if (!Number.isInteger(position) || position < 1) throw fail(400, '`position` is 1 for the first place, 2 for the second, and so on.');
  return Math.min(position - 1, length);
}

/** The questions of one category, in screen order, with every other question kept where it was. */
function withCategoryOrder(questions, categoryId, ordered) {
  const others = questions.filter(q => q.category !== categoryId);
  return [...others, ...ordered];
}

async function save(datasetId, config, next, { by, note, version }) {
  const { quickQuestions, chatCategories } = normalize(next.quickQuestions, next.chatCategories);
  const saved = await intelligenceConfigService.setConfig(datasetId, { quickQuestions, chatCategories }, { by, note, expectedRev: version });
  // The config service makes no version when nothing differs; say so rather than "done".
  const changed = saved.quickQuestionsMeta.rev !== version;
  return { done: changed ? note : 'Nothing changed: the screen already looks like that.', ...view({ ...saved }) };
}

const ops = {
  async getScreen(datasetId) {
    return view(await load(datasetId));
  },

  async createCategory(datasetId, by, { title, position, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const t = needBilingual(title, 'title', LIMITS.title);
    if (config.chatCategories.length >= LIMITS.categories) {
      throw fail(400, `This screen already has ${LIMITS.categories} categories, the most allowed. Delete or merge one first.`);
    }
    uniqueTitle(config, t);
    const cats = [...config.chatCategories];
    const cat = { id: newId('c'), title: t.en, i18n: { he: { title: t.he } } };
    cats.splice(indexFor(position, cats.length), 0, cat);
    const result = await save(datasetId, config, { quickQuestions: config.quickQuestions, chatCategories: cats },
      { by, version, note: `Added category "${t.en}"` });
    // An empty category is not shown in the chat; say so, or the person looks for it.
    return { ...result, createdId: cat.id, notice: 'The new category is empty, so the chat does not show it until it has a question.' };
  },

  async renameCategory(datasetId, by, { id, title, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const c = findCategory(config, id);
    const t = needBilingual(title, 'title', LIMITS.title);
    uniqueTitle(config, t, id);
    const cats = config.chatCategories.map(x => (x.id === id ? { ...x, title: t.en, i18n: { he: { title: t.he } } } : x));
    return save(datasetId, config, { quickQuestions: config.quickQuestions, chatCategories: cats },
      { by, version, note: `Renamed category "${c.title}" to "${t.en}"` });
  },

  async deleteCategory(datasetId, by, { id, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const c = findCategory(config, id);
    const inside = config.quickQuestions.filter(q => q.category === id);
    if (inside.length) {
      throw fail(400, `Category "${c.title}" still has ${inside.length} question(s): ${inside.map(q => `${q.id} ("${q.text}")`).join(', ')}. Move them to another category or delete them first.`);
    }
    if (config.chatCategories.length === 1) throw fail(400, 'This is the last category. The screen needs at least one.');
    const cats = config.chatCategories.filter(x => x.id !== id);
    return save(datasetId, config, { quickQuestions: config.quickQuestions, chatCategories: cats },
      { by, version, note: `Deleted category "${c.title}"` });
  },

  async reorderCategories(datasetId, by, { order, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const ids = config.chatCategories.map(c => c.id);
    if (!Array.isArray(order) || order.length !== ids.length || new Set(order).size !== ids.length || !order.every(id => ids.includes(id))) {
      throw fail(400, `\`order\` must list every category id exactly once. Current ids: ${ids.join(', ')}.`);
    }
    const cats = order.map(id => config.chatCategories.find(c => c.id === id));
    return save(datasetId, config, { quickQuestions: config.quickQuestions, chatCategories: cats },
      { by, version, note: 'Reordered categories' });
  },

  async createQuestion(datasetId, by, { category, label, question, icon, position, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const c = findCategory(config, category);
    const l = needBilingual(label, 'label', LIMITS.label);
    const q = needBilingual(question, 'question', LIMITS.question, { hebrewRequired: true });
    const inside = config.quickQuestions.filter(x => x.category === category);
    if (inside.length >= LIMITS.perCategory) {
      throw fail(400, `Category "${c.title}" already has ${LIMITS.perCategory} questions, the most allowed. Delete or move one first.`);
    }
    uniqueLabel(config, category, l);
    const tile = { id: newId('q'), icon: needIcon(icon), text: l.en, question: q.en, category, i18n: { he: { text: l.he, question: q.he } } };
    inside.splice(indexFor(position, inside.length), 0, tile);
    const result = await save(datasetId, config, { quickQuestions: withCategoryOrder(config.quickQuestions, category, inside), chatCategories: config.chatCategories },
      { by, version, note: `Added question "${l.en}" to "${c.title}"` });
    return { ...result, createdId: tile.id };
  },

  async updateQuestion(datasetId, by, { id, label, question, icon, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const old = findQuestion(config, id);
    if (label === undefined && question === undefined && icon === undefined) {
      throw fail(400, 'Nothing to change: pass label, question and/or icon.');
    }
    const he = { ...(old.i18n?.he || {}) };
    const next = { ...old };
    if (label !== undefined) {
      const l = needBilingual(label, 'label', LIMITS.label);
      uniqueLabel(config, old.category, l, id);
      next.text = l.en; he.text = l.he;
    }
    if (question !== undefined) { const q = needBilingual(question, 'question', LIMITS.question, { hebrewRequired: true }); next.question = q.en; he.question = q.he; }
    if (icon !== undefined) next.icon = needIcon(icon);
    // Hebrew is stored only as a pair (label + question). A tile typed in
    // English only on the Settings page has neither, so half a pair would be
    // dropped on save — refuse instead of reporting a change that did not land.
    if (Boolean(he.text) !== Boolean(he.question)) {
      throw fail(400, `This tile has no Hebrew ${he.text ? 'question' : 'label'} yet, so its Hebrew cannot be saved alone. Pass label and question together, each in English and Hebrew.`);
    }
    next.i18n = { ...(old.i18n || {}), ...(he.text && he.question ? { he } : {}) };
    const questions = config.quickQuestions.map(x => (x.id === id ? next : x));
    return save(datasetId, config, { quickQuestions: questions, chatCategories: config.chatCategories },
      { by, version, note: `Edited question "${next.text}"` });
  },

  async moveQuestion(datasetId, by, { id, category, position, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const q = findQuestion(config, id);
    const target = findCategory(config, category);
    const rest = config.quickQuestions.filter(x => x.id !== id);
    const inside = rest.filter(x => x.category === category);
    if (q.category !== category && inside.length >= LIMITS.perCategory) {
      throw fail(400, `Category "${target.title}" already has ${LIMITS.perCategory} questions, the most allowed.`);
    }
    if (q.category !== category) uniqueLabel(config, category, { en: q.text, he: q.i18n?.he?.text || '' }, id);
    inside.splice(indexFor(position, inside.length), 0, { ...q, category });
    const from = config.chatCategories.find(c => c.id === q.category);
    const result = await save(datasetId, config, { quickQuestions: withCategoryOrder(rest, category, inside), chatCategories: config.chatCategories },
      { by, version, note: q.category === category ? `Moved question "${q.text}" within "${target.title}"` : `Moved question "${q.text}" from "${from?.title || '?'}" to "${target.title}"` });
    const emptied = from && from.id !== category && !rest.some(x => x.category === from.id);
    return emptied ? { ...result, notice: `Category "${from.title}" is now empty, so the chat no longer shows it.` } : result;
  },

  async reorderQuestions(datasetId, by, { category, order, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const c = findCategory(config, category);
    const inside = config.quickQuestions.filter(q => q.category === category);
    const ids = inside.map(q => q.id);
    if (!Array.isArray(order) || order.length !== ids.length || new Set(order).size !== ids.length || !order.every(id => ids.includes(id))) {
      throw fail(400, `\`order\` must list every question id of "${c.title}" exactly once. Its ids now: ${ids.join(', ') || '(none)'}.`);
    }
    const ordered = order.map(id => inside.find(q => q.id === id));
    return save(datasetId, config, { quickQuestions: withCategoryOrder(config.quickQuestions, category, ordered), chatCategories: config.chatCategories },
      { by, version, note: `Reordered questions in "${c.title}"` });
  },

  async deleteQuestion(datasetId, by, { id, version }) {
    const config = await load(datasetId);
    needVersion(version);
    const q = findQuestion(config, id);
    const rest = config.quickQuestions.filter(x => x.id !== id);
    // With no tiles saved, the chat shows the agent's built-in ones (ChatWelcome.tsx),
    // so deleting the last one would bring back tiles nobody chose.
    if (!rest.length) {
      throw fail(400, `"${q.text}" is the last question on the screen. With none, the chat would show its built-in questions instead. Add another question first, then delete this one.`);
    }
    const from = config.chatCategories.find(c => c.id === q.category);
    const result = await save(datasetId, config, { quickQuestions: rest, chatCategories: config.chatCategories },
      { by, version, note: `Deleted question "${q.text}"` });
    const emptied = from && !rest.some(x => x.category === from.id);
    return emptied ? { ...result, notice: `Category "${from.title}" is now empty, so the chat no longer shows it.` } : result;
  },

  async listVersions(datasetId) {
    const config = await load(datasetId);
    const history = await intelligenceConfigService.getHistory(datasetId, 'quickQuestions');
    const summary = (qs, cs) => `${(cs || []).length} categories, ${(qs || []).length} questions`;
    const meta = config.quickQuestionsMeta || {};
    return {
      current: { version: meta.rev || 0, at: meta.changedAt, by: meta.by, what: meta.note, holds: summary(config.quickQuestions, config.chatCategories) },
      earlier: (history || []).map(h => ({
        version: h.meta?.rev ?? null,
        at: h.meta?.changedAt || new Date(h.savedAt).toISOString(),
        by: h.meta?.by || null,
        what: h.meta?.note || null,
        holds: summary(h.quickQuestions, h.chatCategories),
        restorable: Number.isInteger(h.meta?.rev) && (h.chatCategories || []).length > 0 && (h.quickQuestions || []).length > 0,
      })),
    };
  },

  async restoreVersion(datasetId, by, { restore, version }) {
    const config = await load(datasetId);
    needVersion(version);
    if (!Number.isInteger(restore)) throw fail(400, '`restore` is the version number to bring back, from list_versions.');
    if (restore === (config.quickQuestionsMeta?.rev || 0)) {
      throw fail(400, `Version ${restore} is the screen as it is now; there is nothing to restore. list_versions shows the earlier ones.`);
    }
    const history = await intelligenceConfigService.getHistory(datasetId, 'quickQuestions');
    const entry = (history || []).find(h => h.meta?.rev === restore);
    if (!entry) throw fail(404, `Version ${restore} is not in the history. list_versions shows the ones that can be restored.`);
    // A state from before the screen had categories would take the tabs away
    // entirely; that is a decision for Aspect, not an undo.
    if (!(entry.chatCategories || []).length) {
      throw fail(400, `Version ${restore} is from before this screen had editable categories and cannot be restored here.`);
    }
    if (!(entry.quickQuestions || []).length) {
      throw fail(400, `Version ${restore} has no questions; restoring it would show the chat's built-in questions instead. Pick another version.`);
    }
    return save(datasetId, config, { quickQuestions: entry.quickQuestions, chatCategories: entry.chatCategories },
      { by, version, note: `Restored version ${restore}` });
  },
};

module.exports = { LIMITS, normalize, view, ops, worldOf, startingScreen };
