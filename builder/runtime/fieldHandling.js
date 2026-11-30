/**
 * Field setup (board #1022) — what happens to a field AFTER it was
 * collected. The ONE place that decides it, whatever the field came from
 * (a message of the chat today; Lybi Gate later, with source 'gate').
 *
 * A field definition may carry `handling`:
 *   steps    what the next steps get from the field
 *            'value' | 'part' | 'code' | 'nothing'
 *   save     what is kept of it in the conversation's memory
 *            'value' | 'steps' (only what the steps got) | 'none'
 *   message  the customer's message it was written in
 *            'keep' | 'hide' | 'remove'      → runtime/messageHandling.js
 * Absent = 'value' / 'value' / 'keep' = exactly as before this existed.
 *
 * Collecting the field does not change: the model reads the message when it
 * arrives. During that turn the real value is in the turn's memory object,
 * so rules, transitions, filters and formulas work on it.
 *
 *   accept(blob, writes, …)   the only way a write to a handled field gets in
 *   promptReaders(blob, …)    the only way a prompt reads a field
 *   persist(blob)             the only way the memory is written down
 *
 * ── What is kept beside the value ───────────────────────────────────
 * `blob.handled[name] = { domain, steps, save, code?, held? }` — stamped when
 * the value was accepted, so a crew's field stays handled after the
 * conversation moved to a crew that does not declare it. `held` appears only
 * in what was written down: 'steps' = memory holds only what the steps got,
 * 'none' = memory holds nothing, only that it was collected. The key exists
 * only when some field is handled: an agent without field setup has the very
 * same memory, prompts and queries as before.
 *
 * Not handled here, on purpose: a Rule that copies the field into another
 * field, and text a model wrote (thinking, summaries, panels, replies).
 */

const crypto = require('crypto');
const { valuesOf } = require('./multiValue');

const STEPS = ['value', 'part', 'code', 'nothing'];
const SAVE = ['value', 'steps', 'none'];
const MESSAGE = ['keep', 'hide', 'remove'];
const DEFAULTS = { steps: 'value', save: 'value', message: 'keep' };

/** What a prompt shows instead of a value it may not have. */
const COLLECTED = '[collected]';

/** What stands in a message where words were hidden, or in place of one that was removed. */
const hiddenMark = name => `[${name} hidden]`;
const REMOVED_MESSAGE = '[message removed]';

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// ─── Settings ──────────────────────────────────────────────────────

/** Pinned fields are set by the author, never collected: nothing to handle. */
const canHandle = def => !!def && def.source !== 'pinned';
/** Only words the customer wrote can be found in what they wrote. */
const canHide = def => canHandle(def) && def.source === 'explicit' && (def.type === 'string' || def.type === 'int');

/** The settings that really apply to a field, or null when all are the defaults. */
function handlingOf(def) {
  const h = def && def.handling;
  if (!isObject(h) || !canHandle(def)) return null;
  const out = {
    steps: STEPS.includes(h.steps) ? h.steps : DEFAULTS.steps,
    save: SAVE.includes(h.save) ? h.save : DEFAULTS.save,
    message: MESSAGE.includes(h.message) ? h.message : DEFAULTS.message,
  };
  if (out.message === 'hide' && !canHide(def)) out.message = 'keep';
  if (out.save === 'steps' && out.steps === 'value') out.save = 'value'; // the same thing
  if (out.steps === 'value' && out.save === 'value' && out.message === 'keep') return null;
  return out;
}

/** What is wrong with a `handling` someone is trying to save. [] = fine. */
function problemsOf(def) {
  const name = (def && def.name) || 'field';
  const h = def && def.handling;
  if (h === undefined || h === null) return [];
  if (!isObject(h)) return [`${name}: handling is an object { steps, save, message }`];
  const out = [];
  const unknown = Object.keys(h).filter(k => !has(DEFAULTS, k));
  if (unknown.length) out.push(`${name}: handling has unknown key(s) ${unknown.join(', ')}`);
  const oneOf = (key, list) => { if (has(h, key) && !list.includes(h[key])) out.push(`${name}: handling.${key} is one of ${list.join(' | ')}`); };
  oneOf('steps', STEPS); oneOf('save', SAVE); oneOf('message', MESSAGE);
  if (!canHandle(def) && Object.keys(h).some(k => h[k] !== DEFAULTS[k])) out.push(`${name}: a pinned field is set by the author, so it has no handling`);
  else if (h.message === 'hide' && !canHide(def)) out.push(`${name}: "hide" needs an Explicit String or Integer field (use "remove" or "keep")`);
  return out;
}

/** `handling` as it is stored: defaults left out, nothing set = undefined. */
function tidy(h) {
  if (!isObject(h)) return undefined;
  const out = {};
  for (const k of Object.keys(DEFAULTS)) if (has(h, k) && h[k] !== DEFAULTS[k]) out[k] = h[k];
  return Object.keys(out).length ? out : undefined;
}

/** The fields declared where the conversation is now: the agent's and the current crew's. */
function defsOf(runnable) {
  const list = b => (b && Array.isArray(b.fields) ? b.fields : []);
  return [...list(runnable && runnable.agent && runnable.agent.body), ...list(runnable && runnable.crew && runnable.crew.body)];
}

const stampsOf = blob => (blob && isObject(blob.handled) ? blob.handled : null);
const stampOf = (blob, name) => { const s = stampsOf(blob); return s && has(s, name) ? s[name] : null; };

/**
 * Anything handled at all? The fast no of every agent without field setup.
 */
function isActive(blob, defs) {
  const s = stampsOf(blob);
  return (!!s && Object.keys(s).length > 0) || defs.some(d => handlingOf(d));
}

/** A field's own definition wins while it is in scope; else how it was stamped. */
function ruleFor(blob, defs, name) {
  const def = defs.find(d => d && d.name === name);
  return def ? handlingOf(def) : stampOf(blob, name);
}

// ─── Reading the memory section ────────────────────────────────────

function valueIn(blob, name) {
  const sec = blob && blob.memory;
  if (!sec) return undefined;
  for (const d of Object.keys(sec)) {
    const b = sec[d];
    if (b && has(b, name) && b[name] !== null && b[name] !== undefined) return b[name];
  }
  return undefined;
}

/** Collected, though nothing of it was kept. */
function isCollected(blob, name) {
  const s = stampOf(blob, name);
  return !!s && s.held === 'none';
}

/** Names that were collected and are not in the memory any more. */
function collectedNames(blob) {
  const s = stampsOf(blob);
  return s ? Object.keys(s).filter(n => s[n].held === 'none').sort() : [];
}

// ─── Part, code ────────────────────────────────────────────────────

/** "Part of it": the last 4 digits, or the first word. null = there is no smaller part. */
function partOf(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  const digits = text.replace(/\D/g, '');
  const letters = /\p{L}/u.test(text);
  if (!letters && digits.length >= 5) return digits.slice(-4);
  if (!letters) return null;
  const first = text.split(/\s+/)[0];
  return first && first !== text ? first : null;
}

function newCode(name) {
  const tag = String(name).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase().slice(0, 16) || 'FIELD';
  return `${tag}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

/** The field's code in this conversation: made once, kept for as long as the value is. */
function codeFor(blob, name, rule) {
  if (!stampsOf(blob)) blob.handled = {};
  const s = has(blob.handled, name) ? blob.handled[name]
    // A value saved before the field had this setup stays saved.
    : (blob.handled[name] = { domain: null, steps: rule.steps, save: 'value' });
  if (!s.code) s.code = newCode(name);
  return s.code;
}

/** What the steps get: the text shown in place of the value. */
function shownFor(blob, name, rule, value) {
  const stamp = stampOf(blob, name);
  if (rule.steps === 'nothing') return COLLECTED;
  if (rule.steps === 'code') return codeFor(blob, name, rule);
  if (rule.steps === 'part') {
    // What was written down is already the part; a part of a part says less than promised.
    if (stamp && stamp.held === 'steps') return stamp.steps === 'part' ? String(value) : COLLECTED;
    return partOf(value) ?? COLLECTED;
  }
  return value;
}

// ─── Prompts ───────────────────────────────────────────────────────

/**
 * How a prompt reads fields. `runnable()` is read at call time: a transition
 * inside the turn changes the crew, and with it the fields in scope.
 *
 *   fieldValueOf      {{field}}, {{tag:…:values}}
 *   fieldCurrentOf    {{fields_current}} — what an extractor is told it
 *                     already has. A masked field is only ever "[collected]"
 *                     there, so there is no part or code to write back.
 *   fieldDcOf         {{dc:…}} — text CHOSEN BY the value would reveal it,
 *                     so a field the steps do not get whole selects nothing.
 *   withheld(name)    true when {{dc:name}} was held back for that reason
 *   memoryValuesByDomain / memoryDomainList    {{memory}}
 */
function promptReaders(blob, runnable, raw) {
  const defs = () => defsOf(runnable());
  const ruleOf = name => ruleFor(blob, defs(), name);
  const real = raw.fieldValueOf;
  const masks = rule => !!rule && rule.steps !== 'value';
  const seen = name => {
    const rule = ruleOf(name);
    const v = real(name);
    if (v === undefined || v === null) return isCollected(blob, name) ? COLLECTED : v;
    return masks(rule) ? shownFor(blob, name, rule, v) : v;
  };
  const hidden = name => isCollected(blob, name) || masks(ruleOf(name));
  const active = () => isActive(blob, defs());
  return {
    fieldValueOf: name => (active() ? seen(name) : real(name)),
    fieldCurrentOf: name => {
      if (!active() || !hidden(name)) return real(name);
      const v = real(name);
      return (v === undefined || v === null) && !isCollected(blob, name) ? v : COLLECTED;
    },
    fieldDcOf: name => (active() && hidden(name) ? undefined : real(name)),
    withheld: name => {
      if (!active() || !hidden(name)) return false;
      const v = real(name);
      return (v !== undefined && v !== null) || isCollected(blob, name);
    },
    memoryValuesByDomain: domain => {
      const bucket = raw.memoryValuesByDomain(domain);
      if (!active()) return bucket;
      const out = {};
      for (const name of Object.keys(bucket)) {
        const rule = ruleOf(name);
        const v = bucket[name];
        out[name] = masks(rule) && v !== undefined && v !== null ? shownFor(blob, name, rule, v) : v;
      }
      const key = domain || null;
      for (const name of collectedNames(blob)) if ((blob.handled[name].domain || null) === key && !has(out, name)) out[name] = COLLECTED;
      return out;
    },
    memoryDomainList: () => {
      const list = raw.memoryDomainList();
      if (!active()) return list;
      const out = [...list];
      for (const name of collectedNames(blob)) {
        const d = blob.handled[name].domain || null;
        if (!out.includes(d)) out.push(d);
      }
      return out;
    },
  };
}

// ─── Writing ───────────────────────────────────────────────────────

const norm = v => String(v ?? '').normalize('NFKC').toLowerCase().replace(/[\s"'`״׳.,;:!?()[\]{}<>_-]+/gu, ' ').trim();
const membersOf = v => (Array.isArray(v) ? v : [v]).filter(x => typeof x === 'string' || typeof x === 'number');

/** Every mark this conversation's messages may show, as it would come back. */
function marksIn(blob, defs) {
  const names = new Set([...defs.filter(d => handlingOf(d)).map(d => d.name), ...Object.keys(stampsOf(blob) || {})]);
  return [...names].map(hiddenMark).map(norm);
}

/** Our marks as they are written, whatever field they name. */
const MARK_WRITTEN = /\[(?:collected|message removed|[^\][]{1,80} hidden)\]/i;

/**
 * Is it one of our marks? Asked for EVERY field of an agent that has any field
 * with setup: the marks stand in the messages all of them are collected from.
 * As written they are never a value. Without the brackets only the mark of a
 * field of this conversation counts, and only for free text: "collected" may
 * be a real choice of a list, and the list itself was already checked.
 */
function markOf(value, marks, { def, handled }) {
  for (const m of membersOf(value)) {
    const text = String(m);
    const n = norm(text);
    if (MARK_WRITTEN.test(text)) return 'this is the mark left in a message or in place of a value, not a value';
    if (def && def.type === 'enum') continue;
    if (marks.some(x => ` ${n} `.includes(` ${x} `))) return 'this is the mark left in a message, not a value';
    if (handled && (n === norm(COLLECTED) || n === norm(REMOVED_MESSAGE))) return 'this is the mark in place of a value, not a value';
  }
  return null;
}

/**
 * Is this only what we showed the model, coming back as if it were a value?
 * A reason in words, or null.
 */
function writeBackOf(blob, name, rule, value) {
  const stamp = stampOf(blob, name);
  const current = valueIn(blob, name);
  for (const m of membersOf(value)) {
    const text = String(m);
    const n = norm(text);
    if (stamp && stamp.code && text.toUpperCase().includes(stamp.code)) return 'this is the code the steps get, not a value';
    // The same as what is saved is no news. But where only a part is kept, the
    // same as THAT is what we showed, and taking it would make a part of a part.
    if (current === undefined || (!(stamp && stamp.held) && sameValue(current, value))) continue;
    const part = stamp && stamp.held === 'steps'
      ? (stamp.steps === 'part' ? String(current) : null)
      : (rule && rule.steps === 'part' ? partOf(current) : null);
    if (part === null) continue;
    if (n && n === norm(part)) return 'this is the part the steps get, not a new value';
    if (n && /\p{L}/u.test(text) && ` ${norm(current)} `.includes(` ${n} `)) return 'this is inside the saved value, not a new value';
  }
  return null;
}

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(valuesOf(a)) === JSON.stringify(valuesOf(b));
  if (isObject(a) || isObject(b)) return JSON.stringify(a) === JSON.stringify(b);
  return String(a).trim() === String(b).trim();
}

/** Forget how a field was handled (it was cleared, or set anew). */
function forget(blob, name) {
  const s = stampsOf(blob);
  if (!s || !has(s, name)) return;
  delete s[name];
  if (Object.keys(s).length === 0) delete blob.handled;
}

/**
 * Let writes into the memory. Returns what may be applied; stamps the handled
 * fields on `blob`. Only fields with handling are looked at — except for our
 * own marks, which no field of such an agent may take as a value.
 *
 * `source`
 *   'model'    an add-on's model answered it — checked for write-back, and the
 *              only source whose message may be acted on
 *   'rule'     deterministic code of the author (Rules)
 *   'person'   set by hand in the Builder, or a value a conversation starts with
 *   'gate'     Lybi Gate (later)
 *
 * @returns {{ writes: Array, rejected: Array<{ field, value, reason, allowed: [] }>,
 *             changes: Array<{ field, value, message, hideable, certain }> }}
 *   changes — fields that became new or changed and whose message must be
 *   acted on. `certain` = we know it is new or changed; false when nothing
 *   comparable was kept (then only a message where the words are found may be
 *   touched).
 */
function accept(blob, writes, { defs = [], source = 'model' } = {}) {
  if (!isActive(blob, defs)) return { writes, rejected: [], changes: [] };
  const out = [];
  const rejected = [];
  const changes = [];
  const marks = marksIn(blob, defs);
  for (const w of writes) {
    const toMemory = isObject(w) && (!w.kind || w.kind === 'memory');
    if (toMemory && w.replace === true && !w.field) {
      const s = stampsOf(blob);
      for (const n of s ? Object.keys(s) : []) if ((s[n].domain || null) === (w.domain || null)) forget(blob, n);
      out.push(w);
      continue;
    }
    if (!toMemory || typeof w.field !== 'string' || !w.field) { out.push(w); continue; }
    if (w.clear === true) { forget(blob, w.field); out.push(w); continue; }
    if (w.value === null || w.value === undefined) { out.push(w); continue; }

    const def = defs.find(d => d && d.name === w.field);
    const rule = ruleFor(blob, defs, w.field);
    if (source === 'model') {
      const reason = markOf(w.value, marks, { def, handled: !!rule }) || (rule && writeBackOf(blob, w.field, rule, w.value));
      if (reason) { rejected.push({ field: w.field, value: w.value, allowed: [], reason }); continue; }
    }
    if (!rule) { forget(blob, w.field); out.push(w); continue; } // its own definition says: as always

    const stamp = stampOf(blob, w.field);
    const current = valueIn(blob, w.field);
    const unchanged = current !== undefined && !(stamp && stamp.held) && sameValue(current, w.value);
    // The same again. Without a stamp it was saved before the field had this
    // setup, and what is already saved stays as it is.
    if (unchanged) { out.push(w); continue; }

    // Did it become new or changed, as far as what was kept can tell?
    const keptPart = stamp && stamp.held === 'steps' && stamp.steps === 'part';
    const changed = stamp && stamp.held
      ? (keptPart ? (partOf(w.value) ?? COLLECTED) !== String(current) : null)
      : true;

    if (!stampsOf(blob)) blob.handled = {};
    blob.handled[w.field] = {
      domain: typeof w.domain === 'string' && w.domain.trim() ? w.domain : null,
      steps: rule.steps,
      save: rule.save,
      // Same value → same code. A value that changed gets a new one.
      ...(stamp && stamp.code && changed !== true ? { code: stamp.code } : {}),
    };
    out.push(w);

    const message = rule.message || 'keep';
    if (source === 'model' && message !== 'keep' && changed !== false) {
      changes.push({ field: w.field, value: w.value, message, hideable: canHide(def), certain: changed === true });
    }
  }
  return { writes: out, rejected, changes };
}

/**
 * A value set by a person (the Builder, a conversation's starting values) was
 * just put in the memory: what is saved of it and what the steps get follow
 * the field's setup like any other. Its message is never acted on.
 */
function stampSet(blob, name, domain, defs) {
  forget(blob, name);
  const rule = handlingOf(defs.find(d => d && d.name === name));
  if (!rule) return;
  if (!stampsOf(blob)) blob.handled = {};
  blob.handled[name] = { domain: typeof domain === 'string' && domain.trim() ? domain : null, steps: rule.steps, save: rule.save };
}

// ─── Writing down ──────────────────────────────────────────────────

/**
 * The memory as it may be written to the database. The turn goes on with the
 * object it has; only what is saved is reduced — so a value that is "not
 * saved" never reaches the row, and a stop or a crash leaves nothing to wipe.
 */
function persist(blob) {
  const stamps = stampsOf(blob);
  if (!stamps) return blob;
  const names = Object.keys(stamps).filter(n => !stamps[n].held && stamps[n].save && stamps[n].save !== 'value');
  if (names.length === 0) return blob;
  const memory = {};
  for (const d of Object.keys(blob.memory || {})) memory[d] = { ...(blob.memory[d] || {}) };
  const handled = { ...stamps };
  for (const name of names) {
    const stamp = stamps[name];
    const value = valueIn(blob, name);
    if (value === undefined) continue;
    let kept = null;
    let code = stamp.code;
    if (stamp.save === 'steps') {
      if (stamp.steps === 'part') kept = partOf(value);
      else if (stamp.steps === 'code') { if (!code) code = stamp.code = newCode(name); kept = code; }
    }
    for (const d of Object.keys(memory)) {
      if (!has(memory[d], name)) continue;
      if (kept === null) delete memory[d][name]; else memory[d][name] = kept;
      if (Object.keys(memory[d]).length === 0) delete memory[d];
    }
    handled[name] = { ...stamp, ...(code ? { code } : {}), held: kept === null ? 'none' : 'steps' };
  }
  return { ...blob, memory, handled };
}

module.exports = {
  STEPS, SAVE, MESSAGE, DEFAULTS, COLLECTED, REMOVED_MESSAGE, hiddenMark,
  handlingOf, problemsOf, tidy, canHandle, canHide, defsOf,
  isActive, isCollected, collectedNames, forget, partOf,
  promptReaders, accept, stampSet, persist,
};
