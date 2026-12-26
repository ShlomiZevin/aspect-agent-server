/**
 * Meta's WhatsApp Cloud API — the calls Lybi makes (#1037).
 *
 *   listNumbers()                         the WABA's numbers (WHATSAPP_WABA_ID), live
 *   sendText(phoneNumberId, to, text)     one text message from one of our numbers
 *   listTemplates() / sendTemplate(...)   the WABA's message templates; send one (#1094)
 *   markRead(phoneNumberId, wamid, {typing})  blue ticks on a customer's message, + "typing…"
 *   mediaInfo(mediaId) / fetchMedia(url)      a file the customer sent (a voice note)
 *
 * Token: WHATSAPP_ACCESS_TOKEN (the system user). Graph v22.0.
 * Errors come back as MetaError with Meta's own message.
 */
const { toWhatsApp } = require('./format');

const GRAPH = 'https://graph.facebook.com/v22.0';
const TIMEOUT_MS = 15000;

class MetaError extends Error {
  constructor(message, status = 502, code = 'meta_failed', meta = null) {
    super(message);
    this.name = 'MetaError';
    this.status = status;
    this.code = code;
    this.meta = meta;
  }
}

function token() {
  const t = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!t) throw new MetaError('WHATSAPP_ACCESS_TOKEN is not set on this server.', 503, 'whatsapp_not_configured');
  return t;
}

async function graph(method, pathAndQuery, body = null, { fetchImpl = globalThis.fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${GRAPH}/${pathAndQuery}`, {
      method,
      headers: { Authorization: `Bearer ${token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof MetaError) throw err;
    throw new MetaError(`Meta did not answer (${err.name === 'TimeoutError' ? 'timed out' : err.message}).`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new MetaError(`Meta refused: ${e.message || `HTTP ${res.status}`}${e.code ? ` (code ${e.code})` : ''}.`, 502, 'meta_refused', e);
  }
  return data;
}

const NUMBER_FIELDS = 'id,display_phone_number,verified_name,quality_rating,messaging_limit_tier,status,name_status,platform_type';

/** The WABA's numbers as Meta has them now. */
async function listNumbers(opts) {
  const waba = process.env.WHATSAPP_WABA_ID;
  if (!waba) throw new MetaError('WHATSAPP_WABA_ID is not set on this server.', 503, 'whatsapp_not_configured');
  const data = await graph('GET', `${encodeURIComponent(waba)}/phone_numbers?fields=${NUMBER_FIELDS}&limit=100`, null, opts);
  return (data.data || []).map(n => ({
    phoneNumberId: String(n.id),
    displayPhone: n.display_phone_number || null,
    name: n.verified_name || null,
    quality: n.quality_rating || null,          // GREEN | YELLOW | RED | UNKNOWN
    limit: n.messaging_limit_tier || null,      // TIER_250 | TIER_1K | ... | TIER_UNLIMITED
    status: n.status || null,                   // CONNECTED | ...
    nameStatus: n.name_status || null,
  }));
}

const TEMPLATE_FIELDS = 'id,name,status,language,category,components,rejected_reason,parameter_format';
const NEEDS_PARAMS = /\{\{\s*[\w.]+\s*\}\}/;
const VAR = /\{\{\s*([\w.]+)\s*\}\}/g;

/** The distinct {{variables}} of a text, in the order they first appear. */
function varsIn(text) {
  const seen = [];
  for (const m of String(text || '').matchAll(VAR)) if (!seen.includes(m[1])) seen.push(m[1]);
  return seen;
}

/**
 * A template's variables (#1101), each a blank the sender fills:
 * { key, where: 'header' | 'body' | 'button', name, buttonIndex?, example }.
 * `key` is how a filled value is named when sending ("body:1", "header:name",
 * "button:0:1"). Positional ones ({{1}}, {{2}}…) come in number order.
 */
function variablesOf(t, comps) {
  const named = t.parameter_format === 'NAMED';
  const order = list => (named ? list : [...list].sort((a, b) => Number(a) - Number(b)));
  const exampleOf = (ex, kind, name, i) => {
    if (!ex) return null;
    if (named) {
      const n = (ex[`${kind}_text_named_params`] || []).find(p => p.param_name === name);
      return n ? String(n.example) : null;
    }
    const raw = ex[`${kind}_text`];
    const list = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
    return Array.isArray(list) && list[i] != null ? String(list[i]) : null;
  };
  const out = [];
  const header = comps.find(c => c.type === 'HEADER' && (!c.format || c.format === 'TEXT'));
  if (header) order(varsIn(header.text)).forEach((name, i) => out.push({ key: `header:${name}`, where: 'header', name, example: exampleOf(header.example, 'header', name, i) }));
  const body = comps.find(c => c.type === 'BODY');
  if (body) order(varsIn(body.text)).forEach((name, i) => out.push({ key: `body:${name}`, where: 'body', name, example: exampleOf(body.example, 'body', name, i) }));
  comps.filter(c => c.type === 'BUTTONS').flatMap(c => c.buttons || []).forEach((b, index) => {
    if (b.type !== 'URL') return;
    order(varsIn(b.url)).forEach((name, i) => out.push({
      key: `button:${index}:${name}`, where: 'button', name, buttonIndex: index,
      example: Array.isArray(b.example) && b.example[i] != null ? String(b.example[i]) : null,
    }));
  });
  return out;
}

/**
 * The WABA's message templates as Meta has them now (#1094) — every status.
 * `needsParams`: the template has a variable, a media header or a dynamic
 * button, so it can't be sent as is (the away templates send without parameters).
 * `variables` / `header` / `fillable` (#1101): the blanks a person fills when
 * sending one from a conversation; `fillable` = every blank is text we can
 * fill (no media or location header, no code / flow / catalog button, not an
 * authentication template).
 */
async function listTemplates(opts) {
  const waba = process.env.WHATSAPP_WABA_ID;
  if (!waba) throw new MetaError('WHATSAPP_WABA_ID is not set on this server.', 503, 'whatsapp_not_configured');
  const out = [];
  let next = `${encodeURIComponent(waba)}/message_templates?fields=${TEMPLATE_FIELDS}&limit=100`;
  for (let page = 0; next && page < 10; page++) {
    const data = await graph('GET', next, null, opts);
    for (const t of data.data || []) {
      const comps = Array.isArray(t.components) ? t.components : [];
      const body = comps.find(c => c.type === 'BODY');
      const header = comps.find(c => c.type === 'HEADER');
      const buttons = comps.filter(c => c.type === 'BUTTONS').flatMap(c => c.buttons || []);
      const mediaHeader = !!(header && header.format && header.format !== 'TEXT');
      out.push({
        id: String(t.id),
        name: t.name,
        language: t.language || null,
        status: t.status || null,                 // APPROVED | PENDING | REJECTED | PAUSED | DISABLED | …
        category: t.category || null,             // MARKETING | UTILITY | AUTHENTICATION
        text: body && body.text ? body.text : null,
        header: header && !mediaHeader && header.text ? header.text : null,
        rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null,
        needsParams: comps.some(c => NEEDS_PARAMS.test(c.text || ''))
          || mediaHeader
          || buttons.some(b => NEEDS_PARAMS.test(b.url || '')),
        parameterFormat: t.parameter_format === 'NAMED' ? 'NAMED' : 'POSITIONAL',
        variables: variablesOf(t, comps),
        fillable: !mediaHeader && t.category !== 'AUTHENTICATION'
          && !buttons.some(b => ['COPY_CODE', 'OTP', 'FLOW', 'CATALOG', 'MPM', 'SPM'].includes(b.type)),
      });
    }
    const after = data.paging && data.paging.cursors && data.paging.next ? data.paging.cursors.after : null;
    next = after ? `${encodeURIComponent(waba)}/message_templates?fields=${TEMPLATE_FIELDS}&limit=100&after=${encodeURIComponent(after)}` : null;
  }
  return out;
}

/**
 * Send one approved template; `components` carries its filled variables
 * (templates.componentsFor, #1101) — none for one that sends as it is.
 * → { wamid, request, response }
 */
async function sendTemplate(phoneNumberId, to, { name, language, components = null }, opts) {
  const template = { name, language: { code: language }, ...(Array.isArray(components) && components.length ? { components } : {}) };
  const request = { messaging_product: 'whatsapp', recipient_type: 'individual', to: String(to), type: 'template', template };
  const response = await graph('POST', `${encodeURIComponent(phoneNumberId)}/messages`, request, opts);
  const wamid = response.messages && response.messages[0] && response.messages[0].id;
  if (!wamid) throw new MetaError('Meta accepted the template but returned no id.', 502, 'meta_no_id', response);
  return { wamid, request, response };
}

const RLM = '‏';
const HEBREW = /[֐-׿]/;

/**
 * WhatsApp lays out each line by its first strong character, so a Hebrew
 * line that opens with a Latin word ("Lybi …") shows left-to-right and reads
 * scrambled. Every line holding Hebrew letters gets a RIGHT-TO-LEFT MARK at
 * its start; lines without Hebrew stay as they are.
 */
function rtl(text) {
  return String(text).split('\n').map(line => (HEBREW.test(line) && !line.startsWith(RLM) ? RLM + line : line)).join('\n');
}

/** Send one text: Markdown → WhatsApp formatting, then Hebrew lines marked RTL. → { wamid, request, response } */
async function sendText(phoneNumberId, to, text, opts) {
  const request = { messaging_product: 'whatsapp', recipient_type: 'individual', to: String(to), type: 'text', text: { body: rtl(toWhatsApp(text)), preview_url: false } };
  const response = await graph('POST', `${encodeURIComponent(phoneNumberId)}/messages`, request, opts);
  const wamid = response.messages && response.messages[0] && response.messages[0].id;
  if (!wamid) throw new MetaError('Meta accepted the message but returned no id.', 502, 'meta_no_id', response);
  return { wamid, request, response };
}

/**
 * Mark a customer's message read (blue ticks), and with `typing` also show
 * "typing…" in their chat. Meta drops the indicator after ~25 s or when we
 * send a message, whichever comes first.
 */
async function markRead(phoneNumberId, wamid, { typing = false } = {}, opts) {
  const request = { messaging_product: 'whatsapp', status: 'read', message_id: String(wamid), ...(typing ? { typing_indicator: { type: 'text' } } : {}) };
  return graph('POST', `${encodeURIComponent(phoneNumberId)}/messages`, request, opts);
}

/** A media object a customer sent (voice note, image…): where to download it. → { url, mimeType, fileSize } */
async function mediaInfo(mediaId, opts) {
  const data = await graph('GET', encodeURIComponent(mediaId), null, opts);
  if (!data.url) throw new MetaError('Meta gave no download address for the media.', 502, 'meta_no_url', data);
  return { url: data.url, mimeType: data.mime_type || null, fileSize: data.file_size || null };
}

/** Download a media file from the address mediaInfo gave (same token). → Buffer */
async function fetchMedia(url, { maxBytes = 16 * 1024 * 1024, fetchImpl = globalThis.fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(30000) });
  } catch (err) {
    if (err instanceof MetaError) throw err;
    throw new MetaError(`Meta did not answer the download (${err.name === 'TimeoutError' ? 'timed out' : err.message}).`);
  }
  if (!res.ok) throw new MetaError(`Meta refused the download: HTTP ${res.status}.`, 502, 'meta_refused');
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new MetaError('Meta sent an empty file.', 502, 'meta_empty');
  if (buf.length > maxBytes) throw new MetaError(`The file is larger than ${Math.round(maxBytes / 1048576)} MB.`, 413, 'too_large');
  return buf;
}

module.exports = { MetaError, listNumbers, listTemplates, sendTemplate, sendText, markRead, mediaInfo, fetchMedia, rtl, GRAPH };
