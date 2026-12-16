/**
 * Meta's WhatsApp Cloud API — the calls Lybi makes (#1037).
 *
 *   listNumbers()                         the WABA's numbers (WHATSAPP_WABA_ID), live
 *   sendText(phoneNumberId, to, text)     one text message from one of our numbers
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

module.exports = { MetaError, listNumbers, sendText, markRead, mediaInfo, fetchMedia, rtl, GRAPH };
