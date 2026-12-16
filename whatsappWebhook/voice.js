/**
 * WhatsApp voice notes → words for the agent (#1037).
 *
 *   hear(row) → { status: 'ok', text, seconds, bytes, mimeType }
 *             | { status: 'too-long', seconds, bytes }
 *   throws VoiceError when the download or the transcription fails.
 *
 * The audio comes from Meta (meta.mediaInfo → meta.fetchMedia, same token)
 * and goes through our speech-to-text, transcriptionService.transcribeWithOpenAI —
 * the one behind POST /api/voice/transcribe. Nothing is kept on disk.
 *
 * Length: up to MAX_SECONDS. Meta's duration when the message carries one;
 * otherwise read from the Ogg file itself (WhatsApp voice notes are Ogg/Opus);
 * otherwise the size (MAX_BYTES_UNTIMED ≈ 5 minutes of 128 kbps audio).
 */
const meta = require('./meta');

const MAX_SECONDS = 5 * 60;
const MAX_BYTES_UNTIMED = 5 * 1024 * 1024;
const MAX_DOWNLOAD = 16 * 1024 * 1024;          // WhatsApp's own audio limit

// The formats Whisper reads, by Meta's mime type (parameters like "; codecs=opus" dropped).
const EXT = {
  'audio/ogg': '.ogg', 'audio/opus': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3',
  'audio/mp4': '.m4a', 'audio/m4a': '.m4a', 'audio/x-m4a': '.m4a', 'audio/wav': '.wav', 'audio/x-wav': '.wav',
  'audio/webm': '.webm', 'audio/flac': '.flac',
};

const REPLIES = {
  he: {
    'too-long': 'ההודעה ארוכה מדי, אפשר לשלוח קצרה יותר או לכתוב?',
    failed: 'לא הצלחתי לשמוע את ההודעה, אפשר לכתוב?',
  },
  en: {
    'too-long': 'That voice message is too long. Could you send a shorter one, or write it?',
    failed: "I couldn't hear that voice message. Could you write it?",
  },
};

class VoiceError extends Error {
  constructor(message, step) {
    super(message);
    this.name = 'VoiceError';
    this.step = step;          // 'download' | 'transcribe'
  }
}

const baseMime = m => String(m || '').split(';')[0].trim().toLowerCase();

/** Seconds of an Ogg file (Opus or Vorbis), from its last page's granule position. null if it can't tell. */
function oggSeconds(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64 || buf.toString('latin1', 0, 4) !== 'OggS') return null;
  const last = buf.lastIndexOf('OggS', buf.length - 27, 'latin1');
  if (last < 0 || last + 14 > buf.length) return null;
  const granule = Number(buf.readBigInt64LE(last + 6));
  if (!(granule > 0)) return null;
  const opus = buf.indexOf('OpusHead', 0, 'latin1');
  if (opus >= 0 && opus + 12 <= buf.length) return Math.max(0, granule - buf.readUInt16LE(opus + 10)) / 48000;
  const vorbis = buf.indexOf('\u0001vorbis', 0, 'latin1');
  if (vorbis >= 0 && vorbis + 16 <= buf.length) {
    const rate = buf.readUInt32LE(vorbis + 12);
    return rate ? granule / rate : null;
  }
  return null;
}

/** The language for our short replies: the person's last words to us; Hebrew when unknown. */
function languageOf(text) {
  if (/[\u0590-\u05FF]/.test(text || '')) return 'he';
  if (/[A-Za-z]/.test(text || '')) return 'en';
  return 'he';
}

function replyFor(outcome, lang) {
  return (REPLIES[lang] || REPLIES.he)[outcome];
}

async function hear(row, { transcriber = null } = {}) {
  const audio = (row.payload && row.payload.audio) || {};
  if (!audio.id) throw new VoiceError('The voice message has no media id.', 'download');

  let info, buffer;
  try {
    info = await meta.mediaInfo(audio.id);
  } catch (err) {
    throw new VoiceError(`Could not get the voice message from Meta: ${err.message}`, 'download');
  }
  const declared = Number(audio.duration) > 0 ? Number(audio.duration) : null;
  if ((declared && declared > MAX_SECONDS) || Number(info.fileSize) > MAX_DOWNLOAD) {
    return { status: 'too-long', seconds: declared, bytes: Number(info.fileSize) || null };
  }
  try {
    buffer = await meta.fetchMedia(info.url, { maxBytes: MAX_DOWNLOAD });
  } catch (err) {
    throw new VoiceError(`Could not download the voice message: ${err.message}`, 'download');
  }

  const mimeType = baseMime(info.mimeType || audio.mime_type);
  const seconds = declared || oggSeconds(buffer);
  if (seconds ? seconds > MAX_SECONDS : buffer.length > MAX_BYTES_UNTIMED) {
    return { status: 'too-long', seconds, bytes: buffer.length };
  }
  const ext = EXT[mimeType];
  if (!ext) throw new VoiceError(`Voice messages of type ${mimeType || 'unknown'} can't be transcribed.`, 'transcribe');

  let text;
  try {
    const stt = transcriber || require('../services/transcription.service');
    text = String(await stt.transcribeWithOpenAI(buffer, `voice${ext}`, ext === '.ogg' ? 'audio/ogg' : mimeType) || '').trim();
  } catch (err) {
    throw new VoiceError(`Speech-to-text failed: ${err.message}`, 'transcribe');
  }
  if (!text) throw new VoiceError('Speech-to-text heard no words.', 'transcribe');
  return { status: 'ok', text, seconds, bytes: buffer.length, mimeType };
}

module.exports = { hear, oggSeconds, languageOf, replyFor, VoiceError, MAX_SECONDS, MAX_BYTES_UNTIMED, REPLIES };
