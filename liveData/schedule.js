/**
 * A live source's schedule — when it runs next.
 *
 *   { everyMinutes, activeFrom?, activeTo?, timezone }
 *
 * everyMinutes  one of EVERY (15 … 1440).
 * activeFrom/To "HH:MM" local, optional: runs only between them (both or
 *               neither). activeTo < activeFrom wraps midnight (22:00–06:00).
 * timezone      IANA zone the active hours are read in. Default Asia/Jerusalem.
 *
 * The next run is "every N minutes from the last run"; outside the active
 * hours it moves to the next opening. Returned as a DELAY in ms (callers
 * store `now() + delay` in SQL, so the database clock and the server's
 * time zone can never disagree — see the 2026-11-23 lesson in the
 * lybi-developer skill).
 */

const EVERY = [15, 30, 60, 120, 180, 360, 720, 1440];
const DEFAULT_TZ = 'Asia/Jerusalem';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

class ScheduleError extends Error {
  constructor(message) { super(message); this.name = 'ScheduleError'; this.status = 400; this.code = 'bad_schedule'; }
}

function validTimezone(tz) {
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}

/** A schedule from input (partial allowed over `base`), checked. Throws ScheduleError with one sentence. */
function normalizeSchedule(input, base = null) {
  const src = { ...(base || {}), ...(input && typeof input === 'object' ? input : {}) };
  const every = Number(src.everyMinutes);
  if (!EVERY.includes(every)) {
    throw new ScheduleError(`everyMinutes must be one of ${EVERY.join(', ')}.`);
  }
  const tz = src.timezone ? String(src.timezone) : DEFAULT_TZ;
  if (!validTimezone(tz)) throw new ScheduleError(`"${tz}" is not a time zone. Use an IANA name like Asia/Jerusalem.`);
  const from = src.activeFrom === undefined || src.activeFrom === null || src.activeFrom === '' ? null : String(src.activeFrom);
  const to = src.activeTo === undefined || src.activeTo === null || src.activeTo === '' ? null : String(src.activeTo);
  if (!!from !== !!to) throw new ScheduleError('Give both activeFrom and activeTo ("HH:MM"), or neither to run around the clock.');
  if (from && (!HHMM.test(from) || !HHMM.test(to))) throw new ScheduleError('activeFrom and activeTo are "HH:MM" (24h), e.g. "07:00" and "23:00".');
  if (from && from === to) throw new ScheduleError('activeFrom and activeTo are the same time — leave both out to run around the clock.');
  return { everyMinutes: every, activeFrom: from, activeTo: to, timezone: tz };
}

/** Minutes since local midnight in `tz` at `date`. */
function localMinutes(date, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const h = Number(parts.find(p => p.type === 'hour').value);
  const m = Number(parts.find(p => p.type === 'minute').value);
  return h * 60 + m;
}
const toMin = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

function insideWindow(min, from, to) {
  return from <= to ? (min >= from && min < to) : (min >= from || min < to);
}

/** Is `date` inside the active hours? (Always true without them.) */
function isActive(schedule, date = new Date()) {
  if (!schedule || !schedule.activeFrom) return true;
  return insideWindow(localMinutes(date, schedule.timezone || DEFAULT_TZ), toMin(schedule.activeFrom), toMin(schedule.activeTo));
}

/**
 * Milliseconds from `now` to the next run. A plain step of everyMinutes; if
 * that lands outside the active hours, the next opening instead (found by a
 * minute-accurate walk — at most a day, so cheap and DST-proof).
 */
function nextDelayMs(schedule, now = new Date()) {
  const step = schedule.everyMinutes * 60 * 1000;
  const candidate = new Date(now.getTime() + step);
  if (isActive(schedule, candidate)) return step;
  const tz = schedule.timezone || DEFAULT_TZ;
  const from = toMin(schedule.activeFrom);
  // Walk forward minute by minute (≤ 1440 steps) to the opening minute.
  let t = new Date(Math.floor(candidate.getTime() / 60000) * 60000);
  for (let i = 0; i <= 1440 * 2; i++) {
    if (localMinutes(t, tz) === from) return Math.max(60000, t.getTime() - now.getTime());
    t = new Date(t.getTime() + 60000);
  }
  return step; // cannot happen for a valid window — never stall the source
}

/** One line for people: "every 60 min, 07:00–23:00 (Asia/Jerusalem)". */
function describeSchedule(s) {
  if (!s || !s.everyMinutes) return 'no schedule';
  const every = s.everyMinutes % 60 === 0 ? `every ${s.everyMinutes / 60 === 1 ? 'hour' : `${s.everyMinutes / 60} hours`}` : `every ${s.everyMinutes} min`;
  return s.activeFrom ? `${every}, ${s.activeFrom}–${s.activeTo} (${s.timezone})` : `${every}, around the clock (${s.timezone})`;
}

module.exports = { EVERY, DEFAULT_TZ, ScheduleError, normalizeSchedule, isActive, nextDelayMs, describeSchedule };
