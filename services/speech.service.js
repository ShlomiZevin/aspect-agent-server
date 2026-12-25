/**
 * Spoken answers — the ONE text-to-speech path of the server (board #1072).
 * Used by the voice pages (voiceChannel/: the Ido page's chat, its live face)
 * and by every Builder agent's chats (builder/voice/: the play button on an
 * answer in the customer chat and the Builder chat).
 *
 * The reply, as it streams (or a saved one), cut into pieces, cleaned of what
 * shouldn't be read aloud, and turned into audio by ElevenLabs text-to-speech
 * — one piece at a time, in order, the first one as soon as its sentence is
 * complete (so the voice starts while the agent is still writing).
 *
 *   forSpeech(text)            what may be read aloud: no stage directions
 *                              ([בחיוך]), links, emoji, markdown, list bullets
 *   pronounce(text, say)       the pronunciation table: written word → spoken spelling
 *   new Splitter()             .push(piece) → pieces ready to speak; .end() → the rest.
 *                              First piece = the first sentence; then whole
 *                              paragraphs (or ~MAX_PIECE chars), which read better
 *                              and cost fewer calls — the text runs far ahead of the voice.
 *   speaker({ speech, onAudio }) .say(text) per piece (calls run up to 2 at a time,
 *                              audio is handed out in order), .done() → waits for all.
 *                              format: 'mp3' (the browser plays it) or 'pcm' (16-bit 24 kHz
 *                              mono, for the live face — voiceChannel/avatar.js).
 *
 * `speech` = { voiceId, model, language, say } — a voice page's `speech` config
 * (voiceChannel/config.js) or an agent's voice setting (builder/voice/voiceSettings.mjs).
 * What made Hebrew sound right (the Ido page, 2026-12-16/17): a native Hebrew
 * voice (Danit), eleven_v4_turbo, a "..." lead (below), the cleaning above, and a
 * pronunciation table for the names and words it gets wrong — a value may carry
 * niqqud or a Latin spelling. Automatic niqqud was tried and NOT taken: without
 * context it picks wrong forms (אצלֵךְ for a man) and adds a pause per sentence.
 * The ElevenLabs key (ELEVENLABS_API_KEY) never leaves this file's requests.
 */

/** The server can speak at all: an ElevenLabs key is set. */
function hasKey() {
  const k = process.env.ELEVENLABS_API_KEY;
  return typeof k === 'string' && !!k.trim();
}
const keyOf = () => (hasKey() ? process.env.ELEVENLABS_API_KEY.trim() : null);

const ELEVEN = 'https://api.elevenlabs.io';
const FORMAT = 'mp3_44100_96';
const FORMATS = {
  mp3: { query: FORMAT, mime: 'audio/mpeg' },
  pcm: { query: 'pcm_24000', mime: 'audio/L16;rate=24000' },
};
const MIN_FIRST = 12;            // a first "sentence" shorter than this waits for more
const MAX_PIECE = 320;           // a piece longer than this is cut at a comma / space
const TTS_TIMEOUT_MS = 20000;
const IN_FLIGHT = 2;

// ── what may be read aloud ─────────────────────────────────────────────
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}︎️‍⃣]/gu;

function forSpeech(text) {
  return String(text || '')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')           // markdown links → their words (before stage directions)
    .replace(/\[[^\]\n]*\]?/g, ' ')                          // stage directions (also one cut off at the end)
    .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, ' ')           // bare links
    .replace(/\S+@\S+\.\w+/g, ' ')                           // e-mail addresses
    .replace(EMOJI, '')
    .replace(/^[ \t]*(?:[-*•▪◦·]|\d{1,2}[.)])[ \t]+/gm, '')  // list bullets / numbers
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, '')                    // headings
    .replace(/^[ \t]*>[ \t]?/gm, '')                         // quotes
    .replace(/(\*\*|__|\*|_|~~|`+)(?=\S)([^\n]*?\S)\1/g, '$2') // bold / italic / code
    .replace(/[*_`#|]+/g, ' ')                               // stray markdown marks
    .replace(/[ \t]*\n+[ \t]*/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * The page's pronunciation table (page.speech.say): written word → how to
 * write it for the voice, e.g. { "עידו": "אידו" } — eleven_v4_turbo swallows
 * "עידו" after "היי" but says "אידו" (the same sound) right. Whole words,
 * also behind Hebrew one-letter prefixes (ו ב כ ל מ ש ה).
 */
function pronounce(text, table) {
  let out = String(text || '');
  // Longest first, so a phrase ("פיד חדשות") wins over a word inside it.
  const entries = Object.entries(table || {}).filter(([w, s]) => w && typeof s === 'string').sort((a, b) => b[0].length - a[0].length);
  for (const [word, say] of entries) {
    const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ +/g, '\\s+');
    out = out.replace(new RegExp(`(^|[^\\p{L}\\p{M}])([ובכלמשה]{0,2})${esc}(?![\\p{L}\\p{M}])`, 'gu'),
      // a Latin spelling behind a Hebrew prefix is joined with a dash: "ל-feed", as "ב-Lybi" reads right
      (m, before, prefix) => `${before}${prefix}${prefix && /^[A-Za-z]/.test(say) ? '-' : ''}${say}`);
  }
  return out;
}

/**
 * What goes to the voice for one piece: the table applied, and a "..." lead —
 * without it eleven_v4_turbo often swallows the first word of an audio
 * (2 of 3 tries on "עידו, בקצרה"; 0 of 3 with the lead; an SSML <break> did not help).
 */
const LEAD = '... ';
function voiceText(piece, speechConfig) {
  return LEAD + pronounce(piece, speechConfig && speechConfig.say);
}

/** Something a voice can say (letters or digits, not only punctuation). */
const sayable = t => /[\p{L}\p{N}]/u.test(t || '');

// ── cutting the stream into pieces ─────────────────────────────────────
// A sentence ends at . ! ? … (one or more, maybe a closing quote) and a space,
// or at a line break. Never inside an open [stage direction].
const END = /([.!?…]+["'”’»)]*)(?=\s)|\n/g;

class Splitter {
  constructor() { this.buf = ''; this.first = true; }

  /** The cut positions in this.buf (index just after each sentence end), outside brackets. */
  ends(from = 0) {
    const out = [];
    let depth = 0;
    let last = 0;
    END.lastIndex = from;
    let m;
    while ((m = END.exec(this.buf))) {
      const at = m.index + m[0].length;
      for (let i = last; i < m.index; i++) { const c = this.buf[i]; if (c === '[') depth++; else if (c === ']' && depth) depth--; }
      last = m.index;
      if (!depth) out.push({ at, para: m[0] === '\n' });
    }
    return out;
  }

  take(at) {
    const piece = this.buf.slice(0, at);
    this.buf = this.buf.slice(at);
    return piece;
  }

  push(piece) {
    this.buf += String(piece || '');
    const ready = [];
    for (;;) {
      const cuts = this.ends();
      let cut = null;
      if (this.first) {
        // The first sayable sentence, as soon as it is complete.
        for (const c of cuts) {
          const said = forSpeech(this.buf.slice(0, c.at));
          if (!sayable(said)) { cut = c; break; }        // a stage direction line: drop it, keep waiting
          if (said.length >= MIN_FIRST) { cut = c; break; }
        }
      } else {
        // Then: a whole paragraph, or as many sentences as fit in MAX_PIECE.
        const para = cuts.find(c => c.para);
        const fit = cuts.filter(c => c.at <= MAX_PIECE).pop();
        if (para && para.at <= MAX_PIECE) cut = para;
        else if (this.buf.length > MAX_PIECE) cut = fit || null;
      }
      if (!cut && this.buf.length > MAX_PIECE * 1.5) cut = { at: this.softCut() };
      if (!cut) break;
      const said = forSpeech(this.take(cut.at));
      if (sayable(said)) { ready.push(said); this.first = false; }
    }
    return ready;
  }

  /** A long run with no sentence end: cut at the last comma, else the last space. */
  softCut() {
    const head = this.buf.slice(0, MAX_PIECE);
    const comma = Math.max(head.lastIndexOf(', '), head.lastIndexOf('، '), head.lastIndexOf(' — '), head.lastIndexOf(' - '));
    if (comma > MAX_PIECE / 3) return comma + 1;
    const space = head.lastIndexOf(' ');
    return space > 0 ? space + 1 : MAX_PIECE;
  }

  end() {
    const said = forSpeech(this.buf);
    this.buf = '';
    return sayable(said) ? [said] : [];
  }
}

// ── ElevenLabs text-to-speech ──────────────────────────────────────────
class SpeechError extends Error {
  constructor(message, status) { super(message); this.name = 'SpeechError'; this.status = status; }
}

/** One piece → mp3 bytes. */
async function tts(speech, text, { signal, format = 'mp3' } = {}) {
  const key = keyOf();
  if (!key) throw new SpeechError('ELEVENLABS_API_KEY is not set', 503);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TTS_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  if (signal) { if (signal.aborted) ctrl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  try {
    return await ttsCall(key, speech, text, ctrl.signal, FORMATS[format] || FORMATS.mp3);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function ttsCall(key, speech, text, signal, fmt) {
  const res = await fetch(`${ELEVEN}/v1/text-to-speech/${encodeURIComponent(speech.voiceId)}?output_format=${fmt.query}`, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: fmt.query === FORMAT ? 'audio/mpeg' : '*/*' },
    body: JSON.stringify({ text: voiceText(text, speech), model_id: speech.model, language_code: speech.language }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let why = body.slice(0, 200);
    try { const j = JSON.parse(body); why = (j.detail && (j.detail.message || j.detail)) || why; } catch { /* not JSON */ }
    throw new SpeechError(`ElevenLabs refused (${res.status}): ${typeof why === 'string' ? why : JSON.stringify(why).slice(0, 200)}`, res.status);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * The pieces of one answer → audio, handed out in order.
 * onAudio({ seq, mime, data(Buffer), text }) — one per piece; a piece that
 * fails is skipped (onError(err, seq)) and the rest still play.
 */
function speaker({ speech, onAudio, onError = () => {}, signal, synth = tts, format = 'mp3' }) {
  const mime = (FORMATS[format] || FORMATS.mp3).mime;
  const jobs = [];          // { seq, text, promise }
  let next = 0;             // the next seq to hand out
  let running = 0;
  let started = 0;          // jobs started so far
  let waiting = null;       // done()'s resolver, once asked

  const pump = () => {
    while (running < IN_FLIGHT && started < jobs.length) {
      const job = jobs[started++];
      running++;
      job.promise = synth(speech, job.text, { signal, format })
        .then(data => { job.data = data; }, err => { job.err = err; })
        .finally(() => { running--; job.ready = true; flush(); pump(); });
    }
  };
  const flush = () => {
    while (next < jobs.length && jobs[next].ready) {
      const job = jobs[next++];
      if (signal && signal.aborted) continue;
      if (job.err) { if (!(signal && signal.aborted)) onError(job.err, job.seq); continue; }
      onAudio({ seq: job.seq, mime, data: job.data, text: job.text });
    }
    if (waiting && next >= jobs.length) { const w = waiting; waiting = null; w(); }
  };

  return {
    say(text) { jobs.push({ seq: jobs.length, text }); pump(); },
    count: () => jobs.length,
    /** Resolves when every piece said so far has been handed out (or skipped). */
    done() {
      if (next >= jobs.length) return Promise.resolve();
      return new Promise(resolve => { waiting = resolve; });
    },
  };
}

module.exports = { hasKey, forSpeech, sayable, pronounce, voiceText, Splitter, tts, speaker, SpeechError, FORMAT, FORMATS, MAX_PIECE };
