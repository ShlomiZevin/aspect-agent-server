/**
 * Set the WhatsApp Business profile picture of one of our numbers (#1076 / #1096).
 *
 *   node scripts/whatsapp-profile-photo.js --env .env.production.staging --image <file.jpg|png> [--number <phone_number_id | display phone>] [--dry]
 *
 * Meta's way (Cloud API, Graph v22.0):
 *   1. POST /{app-id}/uploads?file_length&file_type   → an upload session
 *   2. POST /{upload-session}  (bytes, file_offset: 0) → a handle
 *   3. POST /{phone-number-id}/whatsapp_business_profile { profile_picture_handle }
 * The app id comes from the token itself (debug_token). Without --number the
 * WABA must have exactly one number. --dry stops before anything changes.
 * Square, ~640px: WhatsApp crops it to a circle. Lybi's spiral, ready:
 * lybi-website/design-system/assets/lybi-whatsapp-profile-640.jpg (set on the
 * staging number +972 55-988-0607 on 2026-12-17).
 *
 * Only reads the env file it is given (WHATSAPP_ACCESS_TOKEN, WHATSAPP_WABA_ID);
 * never prints the token.
 */
const fs = require('fs');
const path = require('path');

const GRAPH = 'https://graph.facebook.com/v22.0';

function args() {
  const a = process.argv.slice(2);
  const get = k => { const i = a.indexOf(k); return i === -1 ? null : a[i + 1]; };
  return { env: get('--env'), image: get('--image'), number: get('--number'), dry: a.includes('--dry') };
}

function readEnv(file) {
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .filter(l => /^[A-Z0-9_]+=/.test(l))
    .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
}

async function graph(token, method, url, { body = null, headers = {}, raw = null } = {}) {
  const res = await fetch(url.startsWith('http') ? url : `${GRAPH}/${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: raw || (body ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new Error(`Meta refused ${method} ${url.split('?')[0]}: ${e.message || `HTTP ${res.status}`}${e.code ? ` (code ${e.code})` : ''}`);
  }
  return data;
}

(async () => {
  const o = args();
  if (!o.env || !o.image) throw new Error('usage: --env <env file> --image <file> [--number <id|phone>] [--dry]');
  const env = readEnv(o.env);
  const token = env.WHATSAPP_ACCESS_TOKEN;
  if (!token || !env.WHATSAPP_WABA_ID) throw new Error(`${o.env} has no WHATSAPP_ACCESS_TOKEN / WHATSAPP_WABA_ID`);
  const bytes = fs.readFileSync(o.image);
  const ext = path.extname(o.image).toLowerCase();
  const type = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : null;
  if (!type) throw new Error('the image must be .jpg or .png');

  const { data: nums } = await graph(token, 'GET', `${env.WHATSAPP_WABA_ID}/phone_numbers?fields=id,display_phone_number,verified_name`);
  const digits = s => String(s || '').replace(/\D/g, '');
  const pick = o.number
    ? nums.filter(n => n.id === o.number || digits(n.display_phone_number) === digits(o.number))
    : nums;
  if (pick.length !== 1) throw new Error(`${pick.length} numbers match (${nums.map(n => `${n.id} ${n.display_phone_number}`).join('; ')}) — pass --number`);
  const num = pick[0];

  const dbg = await graph(token, 'GET', `debug_token?input_token=${encodeURIComponent(token)}`);
  const appId = dbg.data && dbg.data.app_id;
  if (!appId) throw new Error('could not read the app id from the token');

  const before = await graph(token, 'GET', `${num.id}/whatsapp_business_profile?fields=profile_picture_url`);
  const had = before.data && before.data[0] && before.data[0].profile_picture_url;
  console.log(`number ${num.display_phone_number} (${num.verified_name}), app ${appId}, picture now: ${had ? 'set' : 'none'}`);
  console.log(`image ${path.basename(o.image)}: ${bytes.length} bytes, ${type}`);
  if (o.dry) { console.log('--dry: nothing changed'); return; }

  const session = await graph(token, 'POST', `${appId}/uploads?file_name=${encodeURIComponent(path.basename(o.image))}&file_length=${bytes.length}&file_type=${encodeURIComponent(type)}`);
  // The upload call takes the token as "OAuth", not "Bearer".
  const up = await graph(token, 'POST', session.id, { raw: bytes, headers: { Authorization: `OAuth ${token}`, file_offset: '0' } });
  if (!up.h) throw new Error('the upload returned no handle');
  await graph(token, 'POST', `${num.id}/whatsapp_business_profile`, { body: { messaging_product: 'whatsapp', profile_picture_handle: up.h } });

  const after = await graph(token, 'GET', `${num.id}/whatsapp_business_profile?fields=profile_picture_url`);
  const now = after.data && after.data[0] && after.data[0].profile_picture_url;
  console.log(now ? `done — the picture is set (${now.split('?')[0].slice(0, 80)}…)` : 'set, but Meta does not show a picture url yet');
})().catch(err => { console.error(err.message); process.exit(1); });
