/**
 * An agent's voice setting (board #1072) — THE one definition, shared by the
 * server (builder/voice/index.js loads it with `import()`) and the browser
 * (the client imports it through the `@voice` alias, the same one-source
 * trick as @protection). Pure ES module, no dependencies, no I/O.
 *
 * Not live voice: turn by turn, in the agent's chats (the customer chat and
 * the Builder chat).
 *   record     a microphone in the message box: the person records, the
 *              recording is written out (speech to text) and sent as their
 *              message — the same message as a typed one.
 *   readAloud  a "Listen" button on every answer of the agent: the saved
 *              answer is read aloud in the agent's voice (text to speech,
 *              services/speech.service.js — the voice pages' path).
 *
 * Stored in the agent body as `voice` (types: VoiceSettings in
 * builder/types/index.ts). Absent = off. Versioned with the body: the
 * customer chat follows the published version, the Builder chat the screen.
 *
 *   { enabled: true,
 *     record?: false,            absent = on (when enabled)
 *     readAloud?: false,         absent = on (when enabled)
 *     voiceId?: "…",             absent = DEFAULT_VOICE_ID (Danit, a native Hebrew voice)
 *     language?: "en",           absent = "he"
 *     say?: { "עידו": "אידו" } } the pronunciation table: written → spoken spelling
 *
 * The voice model is fixed (VOICE_MODEL): of ElevenLabs' models only
 * eleven_v3 and eleven_v4_turbo speak Hebrew, and v4 turbo is ~4× faster
 * and misread less in the Ido page's tests (2026-12-16).
 */

export const DEFAULT_VOICE_ID = 's0T0DT6EAPeX57MQpn3I';
export const DEFAULT_VOICE_NAME = 'Danit';
export const VOICE_MODEL = 'eleven_v4_turbo';
export const LANGUAGES = ['he', 'en'];
export const DEFAULT_LANGUAGE = 'he';

export const MAX_SAY_ENTRIES = 200;
export const MAX_SAY_WORD = 60;
export const MAX_SAY_SPOKEN = 120;

const VOICE_ID = /^[A-Za-z0-9]{8,40}$/;
const KEYS = ['enabled', 'record', 'readAloud', 'voiceId', 'language', 'say'];

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * What the agent's chats do, from a stored setting (any shape, also absent).
 * @returns {{ enabled: boolean, record: boolean, readAloud: boolean, voiceId: string,
 *             language: string, model: string, say: Record<string, string> }}
 */
export function resolveVoice(settings) {
  const s = isObj(settings) ? settings : {};
  const enabled = s.enabled === true;
  const say = {};
  if (isObj(s.say)) for (const [w, v] of Object.entries(s.say)) if (w.trim() && typeof v === 'string' && v.trim()) say[w.trim()] = v.trim();
  return {
    enabled,
    record: enabled && s.record !== false,
    readAloud: enabled && s.readAloud !== false,
    voiceId: typeof s.voiceId === 'string' && VOICE_ID.test(s.voiceId) ? s.voiceId : DEFAULT_VOICE_ID,
    language: LANGUAGES.includes(s.language) ? s.language : DEFAULT_LANGUAGE,
    model: VOICE_MODEL,
    say,
  };
}

/** The voice the speech service gets: { voiceId, model, language, say }. */
export function speechOf(settings) {
  const r = resolveVoice(settings);
  return { voiceId: r.voiceId, model: r.model, language: r.language, say: r.say };
}

/** Everything wrong with a setting someone sends (the MCP, a script). [] = fine. */
export function voiceProblems(settings) {
  if (settings === undefined || settings === null) return [];
  if (!isObj(settings)) return ['voice is an object: { enabled, record?, readAloud?, voiceId?, language?, say? }'];
  const out = [];
  for (const k of Object.keys(settings)) if (!KEYS.includes(k)) out.push(`voice.${k} is not a setting (known: ${KEYS.join(', ')})`);
  if (typeof settings.enabled !== 'boolean') out.push('voice.enabled is true or false');
  for (const k of ['record', 'readAloud']) if (settings[k] !== undefined && typeof settings[k] !== 'boolean') out.push(`voice.${k} is true or false`);
  if (settings.voiceId !== undefined && (typeof settings.voiceId !== 'string' || !VOICE_ID.test(settings.voiceId))) out.push('voice.voiceId is an ElevenLabs voice id (8–40 letters and digits)');
  if (settings.language !== undefined && !LANGUAGES.includes(settings.language)) out.push(`voice.language is one of ${LANGUAGES.join(', ')}`);
  if (settings.say !== undefined) {
    if (!isObj(settings.say)) out.push('voice.say is an object: { "written word or phrase": "how the voice should get it" }');
    else {
      const entries = Object.entries(settings.say);
      if (entries.length > MAX_SAY_ENTRIES) out.push(`voice.say has at most ${MAX_SAY_ENTRIES} entries`);
      for (const [w, v] of entries) {
        if (!w.trim() || w.length > MAX_SAY_WORD) out.push(`voice.say: "${w.slice(0, 30)}" — the written word is 1–${MAX_SAY_WORD} characters`);
        if (typeof v !== 'string' || !v.trim() || v.length > MAX_SAY_SPOKEN) out.push(`voice.say["${w.slice(0, 30)}"] is text, 1–${MAX_SAY_SPOKEN} characters`);
      }
    }
  }
  return out;
}

/**
 * The stored form: only what differs from the defaults, so an agent that
 * never touched the voice keeps no `voice` key (empty == absent) and a
 * switched-off voice keeps its voice and table for the next time.
 * Returns undefined when nothing is left.
 */
export function tidyVoice(settings) {
  if (!isObj(settings)) return undefined;
  const r = resolveVoice({ ...settings, enabled: true });
  const out = { enabled: settings.enabled === true };
  if (settings.record === false) out.record = false;
  if (settings.readAloud === false) out.readAloud = false;
  if (r.voiceId !== DEFAULT_VOICE_ID) out.voiceId = r.voiceId;
  if (r.language !== DEFAULT_LANGUAGE) out.language = r.language;
  if (Object.keys(r.say).length) out.say = r.say;
  if (!out.enabled && Object.keys(out).length === 1) return undefined;
  return out;
}
