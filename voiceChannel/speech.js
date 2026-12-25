/**
 * The voice pages' spoken answers: the shared text-to-speech path
 * (services/speech.service.js — cleaning, pronunciation, pieces, ElevenLabs,
 * audio in order) plus what only a voice page has:
 *
 *   allowance.take(page, visitor, limit)  the per-visitor daily cap on spoken answers.
 *
 * The page config (config.js) holds the voice: page.speech = { voiceId, model, language, say, dailyAnswers }.
 */
const shared = require('../services/speech.service');

// ── the daily cap ──────────────────────────────────────────────────────
// Per server instance, in memory: a safety net against a loop burning the
// credits, nothing more. Counts spoken answers per page + visitor per UTC day.
const allowance = {
  used: new Map(),
  day: null,
  today: () => new Date().toISOString().slice(0, 10),
  /** true = this answer may be spoken (and is counted). */
  take(page, visitorId, limit) {
    const day = this.today();
    if (day !== this.day) { this.used.clear(); this.day = day; }
    const key = `${page}:${visitorId}`;
    const n = this.used.get(key) || 0;
    if (n >= limit) return false;
    this.used.set(key, n + 1);
    return true;
  },
  reset() { this.used.clear(); this.day = null; },
};

module.exports = { ...shared, allowance };
