/**
 * The voice channel's settings — all from the environment, read on every call
 * (so a test or a redeploy with new values needs no restart of this module).
 *
 *   VOICE_LLM_SECRET   the shared secret ElevenLabs' "Custom LLM" sends us, and
 *                      the key that signs voice sessions. No secret = the
 *                      channel is off (every route answers 503).
 *   ELEVENLABS_API_KEY server-side only (conversation tokens).
 *   LIVEAVATAR_API_KEY server-side only (HeyGen LiveAvatar sessions).
 *   VOICE_PAGES        JSON: which page talks to which agent, through what:
 *     {
 *       "ido": {
 *         "slug": "lybi-for-ido-welcome",          // the Lybi agent that answers
 *         "openingBrief": "עידו פתח עכשיו…",         // the big play (/opening): the proactive turn's brief, never saved
 *         "provider": "liveavatar" | "elevenlabs" | null,  // who draws / plays the voice (null: text chat only)
 *         "elevenAgentId": "agent_...",             // the ElevenLabs Agent (its LLM = our /llm)
 *         "liveAvatar": { "avatarId": "...", "secretId": "...", "sandbox": false, "maxSeconds": 600 },
 *         "face": {                                 // a live face (avatar.js): LiveAvatar LITE lip-syncs OUR spoken answers
 *           "avatarId": "uuid", "sandbox": false, "maxSeconds": 600, "quality": "high", "dailyStarts": 20
 *         },
 *         "speech": {                               // spoken answers on the page's own chat (speech.js)
 *           "voiceId": "s0T0DT6EAPeX57MQpn3I",      // ElevenLabs voice (Danit)
 *           "model": "eleven_v4_turbo",             // ElevenLabs TTS model (must speak `language`)
 *           "language": "he",
 *           "dailyAnswers": 30,                     // spoken answers per visitor per day
 *           "say": { "עידו": "אידו" }               // pronunciation: written → spoken spelling
 *         }
 *       }
 *     }
 *   No "speech" (or no ELEVENLABS_API_KEY) = answers are written only.
 *   "face" needs "speech" (it shows the same voice) and LIVEAVATAR_API_KEY.
 *   "notify": { "to": ["a@x.com"], "subject": "...", "dailyNotes": 30 }
 *                      what the visitor writes on the page (POST /note) is emailed to `to`;
 *                      no notify = notes are off. dailyNotes: per visitor per day.
 *   A page is a public name (it is in the page's own code); everything that
 *   costs money or names a key stays here.
 */

const PROVIDERS = ['elevenlabs', 'liveavatar'];
const DEFAULT_DAILY_ANSWERS = 30;
const FACE_QUALITY = ['very_high', 'high', 'medium', 'low'];
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[A-Za-z]{2,}$/;
const DEFAULT_DAILY_NOTES = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function secret() {
  const s = process.env.VOICE_LLM_SECRET;
  return typeof s === 'string' && s.trim().length >= 24 ? s.trim() : null;
}

function enabled() {
  return !!secret();
}

/** All pages, validated. A bad entry is left out (and named in `problems`). */
function pages() {
  const raw = process.env.VOICE_PAGES;
  const out = {};
  const problems = [];
  if (!raw) return { pages: out, problems };
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { return { pages: out, problems: [`VOICE_PAGES is not JSON: ${err.message}`] }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { pages: out, problems: ['VOICE_PAGES must be an object of pages'] };
  for (const [name, p] of Object.entries(parsed)) {
    if (!/^[a-z0-9-]{1,40}$/.test(name)) { problems.push(`page "${name}": the name is lowercase letters, digits and dashes`); continue; }
    if (!p || typeof p.slug !== 'string' || !p.slug) { problems.push(`page "${name}": slug is missing`); continue; }
    // No provider = the page has the text chat only (voice comes later).
    const provider = p.provider === undefined ? (p.elevenAgentId ? 'elevenlabs' : null) : p.provider;
    if (provider !== null && !PROVIDERS.includes(provider)) { problems.push(`page "${name}": provider is one of ${PROVIDERS.join(', ')}, or null for text only`); continue; }
    if (provider && (typeof p.elevenAgentId !== 'string' || !p.elevenAgentId)) { problems.push(`page "${name}": elevenAgentId is missing`); continue; }
    const la = p.liveAvatar || {};
    if (provider === 'liveavatar' && (!la.avatarId || !la.secretId)) { problems.push(`page "${name}": liveAvatar.avatarId and liveAvatar.secretId are needed`); continue; }
    let speech = null;
    if (p.speech !== undefined && p.speech !== null) {
      const s = p.speech;
      if (!s || typeof s !== 'object' || !/^[A-Za-z0-9]{8,40}$/.test(s.voiceId || '')) { problems.push(`page "${name}": speech.voiceId is missing or not a voice id`); continue; }
      if (typeof s.model !== 'string' || !/^[a-z0-9_]{3,60}$/.test(s.model)) { problems.push(`page "${name}": speech.model is missing`); continue; }
      const say = {};
      if (s.say && typeof s.say === 'object' && !Array.isArray(s.say)) {
        for (const [w, v] of Object.entries(s.say)) if (w && typeof v === 'string') say[w] = v;
      }
      speech = {
        voiceId: s.voiceId,
        model: s.model,
        language: typeof s.language === 'string' && /^[a-z]{2}$/.test(s.language) ? s.language : 'he',
        dailyAnswers: Number.isInteger(s.dailyAnswers) && s.dailyAnswers > 0 ? s.dailyAnswers : DEFAULT_DAILY_ANSWERS,
        say,
      };
    }
    let face = null;
    if (p.face !== undefined && p.face !== null) {
      const f = p.face;
      if (!f || typeof f !== 'object' || !UUID.test(f.avatarId || '')) { problems.push(`page "${name}": face.avatarId is missing or not an avatar id`); continue; }
      if (!speech) { problems.push(`page "${name}": face needs speech (it shows the same voice)`); continue; }
      face = {
        avatarId: f.avatarId,
        sandbox: f.sandbox === true,
        maxSeconds: Number.isInteger(f.maxSeconds) && f.maxSeconds >= 30 ? f.maxSeconds : 600,
        quality: FACE_QUALITY.includes(f.quality) ? f.quality : 'high',
        dailyStarts: Number.isInteger(f.dailyStarts) && f.dailyStarts > 0 ? f.dailyStarts : 20,
      };
    }
    // The big play's opening (/opening): the proactive turn's brief — fills the model's message slot for
    // that turn only, never saved. Without it the model sees an empty message and answers THAT.
    let openingBrief = null;
    if (p.openingBrief !== undefined && p.openingBrief !== null) {
      if (typeof p.openingBrief !== 'string' || !p.openingBrief.trim() || p.openingBrief.length > 1000) { problems.push(`page "${name}": openingBrief is text, 1–1000 characters`); continue; }
      openingBrief = p.openingBrief.trim();
    }
    // What the visitor writes on the page, emailed (POST /note): only to the addresses set here.
    let notify = null;
    if (p.notify !== undefined && p.notify !== null) {
      const n = p.notify;
      const to = n && Array.isArray(n.to) ? n.to.map(a => String(a || '').trim()).filter(Boolean) : [];
      if (!to.length || to.some(a => !EMAIL.test(a))) { problems.push(`page "${name}": notify.to is a list of email addresses`); continue; }
      notify = {
        to,
        subject: typeof n.subject === 'string' && n.subject.trim() ? n.subject.trim().slice(0, 150) : `A message from the "${name}" page`,
        dailyNotes: Number.isInteger(n.dailyNotes) && n.dailyNotes > 0 ? n.dailyNotes : DEFAULT_DAILY_NOTES,
      };
    }
    out[name] = {
      name,
      slug: p.slug,
      openingBrief,
      notify,
      speech,
      face,
      provider,
      elevenAgentId: provider ? p.elevenAgentId : null,
      liveAvatar: provider === 'liveavatar'
        ? { avatarId: String(la.avatarId), secretId: String(la.secretId), sandbox: la.sandbox === true, maxSeconds: Number(la.maxSeconds) > 0 ? Number(la.maxSeconds) : 600 }
        : null,
    };
  }
  return { pages: out, problems };
}

function page(name) {
  return pages().pages[String(name || '')] || null;
}

function keyOf(provider) {
  const k = provider === 'liveavatar' ? process.env.LIVEAVATAR_API_KEY : process.env.ELEVENLABS_API_KEY;
  return typeof k === 'string' && k.trim() ? k.trim() : null;
}

/** The page's spoken answers, when they can run: page.speech and the ElevenLabs key. */
function speechOf(page) {
  return page && page.speech && keyOf('elevenlabs') ? page.speech : null;
}

/** The page's live face, when it can run: page.face, its spoken answers and the LiveAvatar key. */
function faceOf(page) {
  return page && page.face && speechOf(page) && keyOf('liveavatar') ? page.face : null;
}

module.exports = { PROVIDERS, DEFAULT_DAILY_ANSWERS, secret, enabled, pages, page, keyOf, speechOf, faceOf };
