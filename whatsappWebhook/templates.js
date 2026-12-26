/**
 * Templates for a customer who hasn't written for over a day (#1094).
 *
 * Meta allows a free-form message only within 24 hours of the person's last
 * message to that number. After that, only an APPROVED template may go out.
 * Per number, the team picks which of the WABA's templates may be sent then;
 * the trigger outbox (outbox.js) sends one of them in place of a trigger
 * message that can't go as text — at most one until the person writes again,
 * rotating between the picked ones per conversation.
 *
 * The templates themselves live at Meta (read live, never hardcoded — their
 * status changes there). The choice lives in provider_config, key 'whatsapp'
 * (the same JSON as the team phones, team.js):
 *
 *   awayTemplates: { "<phoneNumberId>": { templates: [{ name, language }], updatedBy, updatedAt } }
 *
 * A picked template that is not approved (yet) is kept and shown with its
 * status; it is simply not sent until Meta approves it.
 */
const db = require('../services/db.pg');
const meta = require('./meta');

const KEY = 'whatsapp';
const CACHE_MS = 60 * 1000;
const MAX_PICKED = 10;
const APPROVED = 'APPROVED';

class TemplatesError extends Error {
  constructor(message, status = 400, code = 'bad_request') {
    super(message);
    this.name = 'TemplatesError';
    this.status = status;
    this.code = code;
  }
}

// ─── Meta's templates (cached briefly) ─────────────────────────────

let cache = { at: 0, list: null };

async function listAll({ fresh = false } = {}) {
  if (!fresh && cache.list && Date.now() - cache.at < CACHE_MS) return cache.list;
  const list = await meta.listTemplates();
  cache = { at: Date.now(), list };
  return list;
}

// ─── The choice ────────────────────────────────────────────────────

async function readConfig() {
  const { rows } = await db.query('SELECT value FROM provider_config WHERE key = $1 LIMIT 1', [KEY]);
  let v = rows[0] ? rows[0].value : null;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  return v && typeof v === 'object' ? v : {};
}

const cleanPick = t => ({ name: String(t.name), language: String(t.language) });

/** Every number's choice: { "<phoneNumberId>": { templates, updatedBy, updatedAt } } */
async function allChoices() {
  const v = await readConfig();
  const out = {};
  const all = v.awayTemplates && typeof v.awayTemplates === 'object' ? v.awayTemplates : {};
  for (const [pnid, c] of Object.entries(all)) {
    const templates = c && Array.isArray(c.templates) ? c.templates.filter(t => t && t.name && t.language).map(cleanPick) : [];
    out[pnid] = { templates, updatedBy: (c && c.updatedBy) || null, updatedAt: (c && c.updatedAt) || null };
  }
  return out;
}

/** The templates picked for one number, in the order they were picked. */
async function choicesFor(phoneNumberId) {
  const c = (await allChoices())[String(phoneNumberId)];
  return c ? c.templates : [];
}

/**
 * Replace a number's picked templates. Each item is a name, or { name, language }
 * (needed when the name exists in several languages). Any status may be picked —
 * only approved ones are ever sent. One that needs parameters is refused.
 */
async function setChoices(phoneNumberId, items, { actor = null } = {}) {
  const pnid = String(phoneNumberId || '');
  if (!Array.isArray(items)) throw new TemplatesError('templates must be a list of template names.', 400, 'templates_required');
  if (items.length > MAX_PICKED) throw new TemplatesError(`At most ${MAX_PICKED} templates per number.`, 400, 'too_many');
  let numbers;
  let list;
  try {
    [numbers, list] = await Promise.all([meta.listNumbers(), listAll({ fresh: true })]);
  } catch (err) {
    if (err && err.code === 'whatsapp_not_configured') throw new TemplatesError(err.message, 503, 'whatsapp_not_configured');
    throw new TemplatesError(`Can't read the templates from Meta right now: ${err.message}`, 502, 'meta_unreachable');
  }
  const number = numbers.find(n => n.phoneNumberId === pnid);
  if (!number) throw new TemplatesError(`No number "${pnid}" in this environment's WhatsApp account.`, 404, 'number_not_found');

  const picked = [];
  for (const raw of items) {
    const name = String((raw && typeof raw === 'object' ? raw.name : raw) || '').trim();
    const language = raw && typeof raw === 'object' && raw.language ? String(raw.language).trim() : null;
    const found = list.filter(t => t.name === name && (!language || t.language === language));
    if (!found.length) throw new TemplatesError(`No template "${name}"${language ? ` in "${language}"` : ''} in this WhatsApp account.`, 404, 'template_not_found');
    if (found.length > 1) {
      throw new TemplatesError(`"${name}" exists in ${found.map(t => t.language).join(', ')}. Say which: { "name": "${name}", "language": "<code>" }.`, 400, 'template_ambiguous');
    }
    const t = found[0];
    if (t.needsParams) throw new TemplatesError(`"${t.name}" has variables, media or a dynamic button; only templates that send as they are can be used here.`, 400, 'template_needs_params');
    if (!picked.some(p => p.name === t.name && p.language === t.language)) picked.push({ name: t.name, language: t.language });
  }

  const current = await readConfig();
  const away = current.awayTemplates && typeof current.awayTemplates === 'object' ? { ...current.awayTemplates } : {};
  away[pnid] = { templates: picked, updatedBy: actor, updatedAt: new Date().toISOString() };
  await db.query(
    `INSERT INTO provider_config (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [KEY, JSON.stringify({ ...current, awayTemplates: away })]);
  return { number, ...(await view()).choices[pnid] };
}

// ─── Reading for the screens (manage page, MCP) ────────────────────

/**
 * { list, choices, metaError, metaErrorCode } — every template on the WABA
 * with Meta's status, and per number its picked ones with their status now
 * ('MISSING' = deleted at Meta). Meta unreachable → the choices without status.
 */
async function view() {
  let list = null;
  let metaError = null;
  let metaErrorCode = null;
  try {
    list = await listAll();
  } catch (err) {
    metaError = err.message;
    metaErrorCode = err.code || 'meta_failed';
  }
  const raw = await allChoices();
  const choices = {};
  for (const [pnid, c] of Object.entries(raw)) {
    choices[pnid] = {
      ...c,
      templates: c.templates.map(p => {
        const t = list ? list.find(x => x.name === p.name && x.language === p.language) : null;
        return { ...p, status: list ? (t ? t.status : 'MISSING') : null, text: t ? t.text : null };
      }),
    };
  }
  return { list: list || [], choices, metaError, metaErrorCode };
}

// ─── Sending (the trigger outbox) ──────────────────────────────────

/** When a template last went to this person on this number since they last wrote — or null. */
async function sentSinceLastWords(phone, phoneNumberId) {
  const { rows } = await db.query(
    `SELECT max(occurred_at) AS at FROM whatsapp_events
      WHERE kind = 'sent' AND handled_by = 'trigger' AND wamid IS NOT NULL AND payload ? 'template'
        AND to_phone = $1 AND phone_number_id = $2
        AND occurred_at > COALESCE((SELECT max(occurred_at) FROM whatsapp_events
                                     WHERE kind = 'message' AND from_phone = $1 AND phone_number_id = $2), '-infinity'::timestamp)`,
    [phone, phoneNumberId]);
  return rows[0] && rows[0].at ? rows[0].at : null;
}

/** How many templates this conversation got so far (the rotation's position). */
async function sentInConversation(conversationId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM whatsapp_events
      WHERE kind = 'sent' AND handled_by = 'trigger' AND wamid IS NOT NULL AND payload ? 'template' AND conversation_id = $1`,
    [conversationId]);
  return rows[0] ? Number(rows[0].n) || 0 : 0;
}

/**
 * Which template to send now on this conversation.
 * → { template: { name, language, text } }
 *   | { reason: 'none-picked' }
 *   | { reason: 'none-approved', picked: [{ name, language, status }] }
 * Meta unreachable → throws (the outbox records it as failed).
 */
async function pick(phoneNumberId, conversationId) {
  const picked = await choicesFor(phoneNumberId);
  if (!picked.length) return { reason: 'none-picked' };
  const list = await listAll();
  const withStatus = picked.map(p => {
    const t = list.find(x => x.name === p.name && x.language === p.language);
    return { ...p, status: t ? t.status : 'MISSING', text: t ? t.text : null, needsParams: !!(t && t.needsParams) };
  });
  const ready = withStatus.filter(t => t.status === APPROVED && !t.needsParams);
  if (!ready.length) return { reason: 'none-approved', picked: withStatus.map(({ name, language, status }) => ({ name, language, status })) };
  const n = await sentInConversation(conversationId);
  const t = ready[n % ready.length];
  return { template: { name: t.name, language: t.language, text: t.text } };
}

// ─── Filling a template's variables (#1101) ─────────────────────────

const MAX_VALUE = 1000;

/**
 * Check the values for a template's variables (meta.js `variables`, by key).
 * Every variable needs one; Meta refuses a value with a line break, a tab or
 * more than four spaces in a row. → the clean values, or throws TemplatesError.
 */
function checkValues(t, values) {
  const given = values && typeof values === 'object' ? values : {};
  const clean = {};
  for (const v of t.variables || []) {
    const raw = given[v.key];
    const value = raw == null ? '' : String(raw).trim();
    if (!value) throw new TemplatesError(`Fill "${v.name}" (${v.where}) — every blank of the template needs a value.`, 400, 'template_value_missing');
    if (/[\n\r\t]/.test(value) || / {5,}/.test(value)) {
      throw new TemplatesError(`"${v.name}" can't have a line break, a tab or more than four spaces in a row (Meta's rule).`, 400, 'template_value_bad');
    }
    if (value.length > MAX_VALUE) throw new TemplatesError(`"${v.name}" is longer than ${MAX_VALUE} characters.`, 400, 'template_value_bad');
    clean[v.key] = value;
  }
  return clean;
}

/** The template's components for Meta's send call, from checked values. */
function componentsFor(t, values) {
  const named = t.parameterFormat === 'NAMED';
  const param = v => ({ type: 'text', text: values[v.key], ...(named && v.where !== 'button' ? { parameter_name: v.name } : {}) });
  const vars = t.variables || [];
  const out = [];
  for (const where of ['header', 'body']) {
    const list = vars.filter(v => v.where === where);
    if (list.length) out.push({ type: where, parameters: list.map(param) });
  }
  const buttons = new Map();
  for (const v of vars.filter(x => x.where === 'button')) {
    if (!buttons.has(v.buttonIndex)) buttons.set(v.buttonIndex, []);
    buttons.get(v.buttonIndex).push(v);
  }
  for (const [index, list] of buttons) out.push({ type: 'button', sub_type: 'url', index: String(index), parameters: list.map(param) });
  return out;
}

/** The words the person gets: the header and the body with the values in. */
function render(t, values = {}) {
  const fill = (text, where) => String(text || '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, name) => {
    const v = values[`${where}:${name}`];
    return v == null || v === '' ? m : v;
  });
  return [t.header ? fill(t.header, 'header') : null, t.text ? fill(t.text, 'body') : null].filter(Boolean).join('\n\n');
}

module.exports = {
  TemplatesError, APPROVED, MAX_PICKED, listAll, allChoices, choicesFor, setChoices, view, pick, sentSinceLastWords,
  checkValues, componentsFor, render,
  _resetCache: () => { cache = { at: 0, list: null }; },
};
