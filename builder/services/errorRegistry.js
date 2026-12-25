/**
 * The error registry (task #1046): every kind of error the platform catches,
 * every area it can happen in, and every report point that records one.
 * Written down ONCE, here.
 *
 *   KINDS     what went wrong (out of credit, database, our code…): its names
 *             (English for Admin, Hebrew for the management center), severity,
 *             retry, the sentence a customer sees, and the management center's
 *             plain words.
 *   AREAS     where in the platform it happened (a whole turn, an add-on, a
 *             model call…).
 *   CODES     the report points: each `code` a hook passes to
 *             errorCenter.record() is registered here, with what it means.
 *             scripts/test-error-registry.js fails on a code that isn't.
 *   STATUSES  how far handling an error got (New → Looking at it → Handled,
 *             or Ignored), in English for Admin and Hebrew for the
 *             management center (#1065).
 *
 * Everything else is built from this file: errorCenter.KINDS / AREAS,
 * errorRules.RULES, customerProblems' tables, the alerts (errorAlerts.js), the
 * management center's error-center page, the Builder's labels
 * (GET /api/errors/registry) and the Builder MCP's /error-center. Change a
 * kind here, nowhere else.
 *
 * ── Severity ───────────────────────────────────────────────────────
 *
 * Each kind has a severity (critical > high > medium > low). One error's
 * severity is its kind's when it happened where a customer is (a customer
 * conversation, or with no conversation at all: the server, a background
 * job), and `severityInTests` (default low) in the Builder's test chat and
 * simulations, where the author is watching the screen. Who gets an email
 * and from which severity is a setting per kind (errorAlertSettings.js); the
 * default — "high and up" to ERROR_ALERT_EMAIL — is exactly the alerting the
 * platform had before #1046.
 */

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const SEVERITY_NAMES = {
  critical: { label: 'Critical', name: 'קריטי' },
  high: { label: 'High', name: 'גבוה' },
  medium: { label: 'Medium', name: 'בינוני' },
  low: { label: 'Low', name: 'נמוך' },
};

// The management center's sentences pass a "for dummies" test: what the
// CUSTOMER experienced, never how the agent works inside. One short sentence.
const SMALL_GLITCH = 'הלקוח קיבל תשובה, אבל משהו קטן מאחורי הקלעים לא עבד';
const TEMP_GLITCH = 'הייתה תקלה זמנית, והלקוח קיבל תשובה בכל זאת';
const BUSY_WAIT = 'הלקוח חיכה קצת יותר מהרגיל בגלל עומס';

/**
 * Per kind:
 *   label, title        English — Admin → Errors, load tests, simulations
 *   name, about         Hebrew — the management center's error-center page
 *   severity            in a customer conversation / the server
 *   severityInTests     in the Builder test chat and simulations (default 'low')
 *   retry               { times, waitMs[] } — services/llm.js retries a model call
 *   userMessage         what a CUSTOMER sees when a turn fails (default below)
 *   customer            the management center's customer-problems words:
 *     problem             what happened, when the customer got NO answer
 *     handled             what happened, when the customer got an answer anyway
 *     ask                 who should act when there was no answer: 'customer' | 'shlomi'
 *     transient           passes by itself (an answered turn reads "fixed automatically")
 *     icon                the row's picture
 *     reason              the detail line's "why", when no report point says it better
 */
const KINDS = {
  model_no_credit: {
    label: 'Out of credit',
    title: 'The model provider account ran out of prepaid credit — nothing on that provider runs until credit is added',
    name: 'נגמר הקרדיט אצל ספק ה־AI',
    about: 'החשבון אצל ספק ה־AI נשאר בלי קרדיט, ושום דבר לא רץ עליו עד שמוסיפים',
    // Stops every conversation until someone adds credit — the Builder's and
    // simulations' included (task #925). Never retried.
    severity: 'critical',
    severityInTests: 'critical',
    userMessage: 'Sorry — I can\'t answer right now. Please try again a little later.',
    customer: { problem: 'הסוכנת הפסיקה לענות ללקוחות', handled: SMALL_GLITCH, ask: 'shlomi', transient: false, icon: 'alert', reason: 'נגמרה המכסה אצל ספק ה־AI' },
  },
  model_rate_limit: {
    label: 'Rate limit',
    title: 'The model provider said "too many requests" — retried automatically',
    name: 'עומס אצל ספק ה־AI',
    about: 'ספק ה־AI ביקש להאט, והמערכת ניסתה שוב לבד',
    severity: 'medium',
    retry: { times: 2, waitMs: [2000, 6000] },
    userMessage: 'I\'m getting a lot of messages right now — please send that again in a moment.',
    customer: { problem: 'הלקוח לא קיבל תשובה בגלל עומס', handled: BUSY_WAIT, ask: 'customer', transient: true, icon: 'busy', reason: 'עומס אצל ספק ה־AI' },
  },
  model_timeout: {
    label: 'Timeout',
    title: 'A call took too long and was cut off',
    name: 'ספק ה־AI לא ענה בזמן',
    about: 'פנייה ל־AI לקחה יותר מדי זמן ונקטעה',
    severity: 'medium',
    userMessage: 'That took too long on my side — please send it again.',
    customer: { problem: 'הלקוח חיכה ולא קיבל תשובה', handled: 'הלקוח חיכה לתשובה יותר מהרגיל', ask: 'customer', transient: true, icon: 'clock', reason: 'עבר הזמן ולא חזרה תשובה' },
  },
  model_refusal: {
    label: 'Refusal',
    title: 'The model refused to answer',
    name: 'ה־AI סירב לענות',
    about: 'ספק ה־AI סירב לבקשה של אחד החלקים של הסוכן',
    severity: 'low',
    customer: { problem: 'הסוכנת לא הסכימה לענות ללקוח', handled: SMALL_GLITCH, ask: 'customer', transient: false, icon: 'alert', reason: 'ה־AI סירב לענות' },
  },
  // The provider refused a Talker's call for policy / safety reasons and the
  // customer got the fixed reply instead (builder/runtime/refusalTurn.js) —
  // the conversation goes on. Nothing to fix.
  model_refusal_handled: {
    label: 'Refused · fixed reply',
    title: 'The model provider refused the message (policy / safety); the customer got the fixed reply and the turn was left out of later history',
    name: 'הודעה נחסמה ונשלחה תשובה קבועה',
    about: 'ספק ה־AI חסם הודעה של לקוח מסיבות בטיחות, והלקוח קיבל תשובה מנומסת קבועה',
    severity: 'low',
    customer: { problem: 'הלקוח לא קיבל תשובה, כי ההודעה שלו נחסמה מסיבות בטיחות', handled: 'ההודעה של הלקוח נחסמה מסיבות בטיחות, והוא קיבל תשובה מנומסת קבועה', ask: 'customer', transient: false, icon: 'alert', reason: 'ספק ה־AI חסם את ההודעה מסיבות בטיחות, ונשלחה תשובה קבועה' },
  },
  // An add-on run that returned but failed our checks (#920) — the answer was
  // cut off, empty or not JSON. A setup problem, not a bug.
  model_bad_answer: {
    label: 'Bad answer',
    title: 'The model answered in a shape we could not use',
    name: 'תשובה לא שמישה מה־AI',
    about: 'ה־AI החזיר תשובה ריקה, קטועה או לא תקינה',
    severity: 'medium',
    customer: { problem: 'הלקוח קיבל תשובה ריקה או חלקית', handled: SMALL_GLITCH, ask: 'customer', transient: false, icon: 'alert', reason: 'חזרה תשובה ריקה או לא תקינה' },
  },
  model_other: {
    label: 'Model error',
    title: 'Any other error from the model provider',
    name: 'תקלה אחרת אצל ספק ה־AI',
    about: 'כל תקלה אחרת שחזרה מספק ה־AI',
    severity: 'high',
    customer: { problem: 'הסוכנת לא הצליחה לענות בגלל תקלה זמנית', handled: TEMP_GLITCH, ask: 'customer', transient: true, icon: 'busy', reason: 'תקלה זמנית אצל ספק ה־AI' },
  },
  database: {
    label: 'Database',
    title: 'Reading or writing the database failed',
    name: 'תקלה בשמירת נתונים',
    about: 'קריאה או שמירה של נתונים נכשלה',
    severity: 'high',
    customer: { problem: 'הלקוח לא קיבל תשובה בגלל תקלה במערכת', handled: SMALL_GLITCH, ask: 'shlomi', transient: false, icon: 'alert', reason: 'תקלה בשמירת הנתונים' },
  },
  external: {
    label: 'External service',
    title: 'Another service could not be reached',
    name: 'שירות חיצוני לא זמין',
    about: 'לא הצלחנו להגיע לשירות אחר',
    severity: 'high',
    customer: { problem: 'הלקוח לא קיבל תשובה בגלל תקלה זמנית', handled: TEMP_GLITCH, ask: 'customer', transient: true, icon: 'busy', reason: 'תקלה בשירות חיצוני' },
  },
  // Our own server / its front door could not take the request (Cloud Run
  // 429/5xx under load) — set by the caller that knows, never guessed.
  server_unavailable: {
    label: 'Server unavailable',
    title: 'Our server could not take the request — busy or down',
    name: 'השרת שלנו היה עמוס',
    about: 'השרת לא הצליח לקבל את הבקשה, בגלל עומס או נפילה',
    severity: 'high',
    userMessage: 'I\'m very busy right now — please try again in a minute.',
    customer: { problem: 'המערכת הייתה עמוסה וההודעה של הלקוח לא נקלטה', handled: BUSY_WAIT, ask: 'shlomi', transient: true, icon: 'busy', reason: 'השרת היה עמוס' },
  },
  // The customer's browser lost the reply stream mid-turn (#978) — reported by
  // the customer chat itself (POST /api/errors/client-drop), never guessed.
  // The turn ran on; the chat fetches the saved reply by itself.
  connection_lost: {
    label: 'Connection lost',
    title: "The customer's connection dropped while the reply was on its way — the chat fetched the saved reply by itself",
    name: 'האינטרנט של הלקוח התנתק',
    about: 'החיבור של הלקוח נפל באמצע התשובה, והצ׳אט הביא את התשובה השמורה לבד',
    severity: 'low',
    customer: { problem: 'האינטרנט של הלקוח התנתק באמצע, והוא לא קיבל תשובה', handled: 'האינטרנט של הלקוח התנתק באמצע, והתשובה הגיעה אליו בכל זאת', ask: 'customer', transient: true, icon: 'message', reason: 'האינטרנט של הלקוח התנתק' },
  },
  code: {
    label: 'Our code',
    title: 'A bug or a broken setup on our side',
    name: 'תקלה בקוד שלנו',
    about: 'באג או הגדרה שבורה אצלנו',
    severity: 'high',
    customer: { problem: 'הלקוח לא קיבל תשובה בגלל תקלה במערכת', handled: SMALL_GLITCH, ask: 'shlomi', transient: false, icon: 'alert', reason: 'תקלה בקוד של המערכת' },
  },
};

/** What a customer sees when a turn fails with a kind that has no sentence of its own. */
const DEFAULT_USER_MESSAGE = 'Sorry — something went wrong on my side. Please send that again.';

/**
 * Per area:
 *   label, phrase   English — Admin's column, and the subject of its "What happened" sentence
 *   part            Hebrew — the management center's detail line, when no add-on / trigger is named
 *   background      runs after the reply (the customer does not notice)
 *   codeIsCallName  this area's code is the model call's own name (the add-on type
 *                   or caller, e.g. 'thinker'), not a registered report point
 */
const AREAS = {
  turn: { label: 'Whole turn', phrase: 'A whole turn', part: 'הטיפול בהודעה' },
  addon: { label: 'Add-on', phrase: 'An add-on', part: 'אחד החלקים של הסוכן' },
  model: { label: 'Model call', phrase: 'A model call', part: 'הפנייה לספק ה־AI', codeIsCallName: true },
  offline: { label: 'Offline add-on', phrase: 'An offline add-on', part: 'עיבוד ברקע', background: true },
  trigger: { label: 'Trigger', phrase: 'A trigger', part: 'הודעה מתוזמנת' },
  profiler: { label: 'Profiler', phrase: 'A Profiler panel', part: 'הפרופיילר', background: true },
  'live-brain': { label: 'Live Brain', phrase: 'A Live Brain panel', part: 'ה־Live Brain', background: true },
  simulation: { label: 'Simulation', phrase: 'A simulation', part: 'סימולציה' },
  'live-data': { label: 'Live data', phrase: 'A live data source', part: 'מידע חי', background: true },
  whatsapp: { label: 'WhatsApp', phrase: 'The WhatsApp webhook', part: 'וואטסאפ', background: true },
  voice: { label: 'Live voice', phrase: 'A live voice conversation', part: 'שיחה קולית' },
  server: { label: 'Server', phrase: 'The server', part: 'השרת' },
};

/**
 * The report points: every `code` passed to errorCenter.record() /
 * swallowed() / recordNow(), and what it means. `kind` = the kind the hook
 * always gives (else classify() decides from the error). `reason` = the
 * management center's plain "why" for it (else the kind's).
 * An add-on's codes can land in any lane (addon / offline / profiler /
 * live-brain / trigger) — the lane, not the code, sets the area.
 */
const CODES = {
  // A whole turn — builder/routes/runtimeRoute.js, builder/runtime/*
  runtime_failed: { about: 'A whole turn failed (customer chat, Builder chat or a simulation)' },
  refusal_mark_failed: { about: 'Marking a refused turn in the database failed', kind: 'database' },
  protection_record_failed: { about: 'Writing a data-protection block row failed (the message was still blocked)' },
  field_handling_note_failed: { about: 'Noting a turn\'s pending field changes failed' },
  field_handling_failed: { about: 'Settling the fields at the end of a turn failed' },
  client_stream_dropped: { about: "The customer's browser lost the reply stream (reported by the chat)", kind: 'connection_lost' },

  // Any add-on — builder/runtime/addonRunner.js
  unknown_plugin: { about: 'The add-on\'s type is not known to the platform', reason: 'סוג החלק לא מוכר למערכת' },
  assemble_failed: { about: 'Building the add-on\'s prompt failed', reason: 'לא הצלחנו להרכיב את ההנחיות' },
  no_model: { about: 'The add-on has no model chosen', reason: 'לא נבחר מודל' },
  bad_output_type: { about: 'The add-on returned the wrong type of output', reason: 'חזרה תשובה לא תקינה' },
  plugin_run_failed: { about: 'Running the add-on threw', reason: 'תקלה בהרצה' },
  output_cut_off: { about: 'The model\'s answer was cut off (output limit)', reason: 'התשובה נקטעה באמצע' },
  empty_output: { about: 'The model returned nothing', reason: 'חזרה תשובה ריקה' },
  no_verdict: { about: 'The model returned no valid verdict', reason: 'חזרה תשובה לא תקינה' },
  bad_json: { about: 'The model\'s answer is not valid JSON', reason: 'חזרה תשובה לא תקינה' },
  provider_refusal: { about: 'The provider refused a Talker\'s call; the customer got the fixed reply', kind: 'model_refusal_handled' },

  // Profiler / Live Brain panels — builder/runtime/profilerDispatcher.js, liveBrainDispatcher.js
  text_run_log_failed: { about: 'Logging a text panel\'s run failed' },
  text_panel_resolve_failed: { about: 'Resolving a text panel failed' },
  text_panel_memory_save_failed: { about: 'Saving a panel\'s memory failed' },
  trigger_state_save_failed: { about: 'Saving a panel\'s cadence counter failed' },
  unexpected_throw_from_runaddon: { about: 'A panel\'s add-on run threw unexpectedly' },
  refresh_text_resolve_failed: { about: 'Manual refresh: resolving a text panel failed' },
  refresh_runaddon_failed: { about: 'Manual refresh: the panel\'s add-on run threw' },
  refresh_save_failed: { about: 'Manual refresh: saving the panel\'s memory failed' },

  // Offline add-ons — builder/runtime/offlineDispatcher.js
  trigger_state_save: { about: 'Saving an offline add-on\'s run counter failed' },
  unexpected_throw: { about: 'An offline add-on run threw unexpectedly' },

  // Triggers — builder/runtime/triggerDispatcher.js, runtimeRoute.js
  trigger_fire_failed: { about: 'Firing a proactive trigger failed' },
  trigger_find_due: { about: 'Finding the conversations a trigger is due in failed' },
  proactive_failed: { about: 'A proactive test fire from the Builder failed' },

  // Live data — liveData/executor.js (#1058): a source's run failed; the agent keeps its last text.
  live_data_failed: { about: 'A live data source\'s run failed (feeds unreachable, or the model call failed) — the agent keeps the text it had', reason: 'עדכון המידע החי נכשל' },

  // WhatsApp — whatsappWebhook/route.js (#1037): a signed delivery from Meta could not be stored; Meta re-sends it.
  whatsapp_webhook_failed: { about: 'A WhatsApp delivery from Meta could not be stored (Meta sends it again later)', reason: 'הודעת וואטסאפ נכנסת לא נשמרה' },
  // whatsappWebhook/replier.js: the answer to an incoming message could not be sent through Meta.
  whatsapp_reply_failed: { about: 'An incoming WhatsApp message could not be answered (Meta refused or did not answer)', reason: 'התשובה בוואטסאפ לא נשלחה' },
  // whatsappWebhook/replier.js: the connected agent's turn failed; the default reply went out instead.
  whatsapp_agent_failed: { about: 'The agent connected to a WhatsApp number could not answer a message — the default reply went out instead', reason: 'הסוכן לא ענה בוואטסאפ' },
  // whatsappWebhook/replier.js + voice.js: a voice note could not be downloaded from Meta or transcribed; the person was asked to write.
  whatsapp_voice_failed: { about: 'A WhatsApp voice message could not be downloaded or transcribed — the person was asked to write instead', reason: 'הודעה קולית בוואטסאפ לא תומללה' },
  // whatsappWebhook/outbox.js (#1087): a trigger spoke on a WhatsApp conversation but the message was not sent — the person had not written in 24 h (Meta's window), or the number left the agent.
  whatsapp_trigger_not_sent: { about: 'A trigger message on a WhatsApp conversation was not sent to the phone — the person had not written in the last 24 hours, or the number is no longer the agent\'s', reason: 'הודעת טריגר לא נשלחה לוואטסאפ' },
  // whatsappWebhook/outbox.js (#1087, #1094): Meta refused or did not answer when a trigger message or its template was sent, or none of the number's picked templates is approved.
  whatsapp_trigger_failed: { about: 'A trigger message could not be sent on WhatsApp (Meta refused or did not answer, or — outside the 24 hours — none of the number\'s picked templates is approved)', reason: 'שליחת הודעת טריגר לוואטסאפ נכשלה' },
  // voiceChannel/route.js: a live voice turn or a voice session on a web page failed.
  voice_failed: { about: 'A live voice conversation on a web page failed (the agent turn or the voice session)', reason: 'שיחה קולית חיה נכשלה' },
  // builder/voice/route.js (#1072): a recorded message could not be written out, or an answer could not be read aloud, in an agent's chat.
  chat_voice_failed: { about: 'Recording a message or reading an answer aloud failed in an agent\'s chat (speech to text or text to speech)', reason: 'הקלטה או הקראה בצ\'אט נכשלה' },

  // Simulations — builder/services/simulationJobs.js (also http_<status>, below)
  job_failed: { about: 'A simulated conversation failed around its turn' },

  // The server — builder/services/errorCenter.js catch-alls
  route_error: { about: 'A request failed and nothing else caught it' },
  unhandled_rejection: { about: 'The server crashed (unhandled promise rejection) and restarted' },
  uncaught_exception: { about: 'The server crashed (uncaught exception) and restarted' },
};

/**
 * The handling status of an error (#903 — decided per agent + group in
 * Admin → Errors, kept in `error_groups`): New → Looking at it → Handled, or
 * Ignored. `back` is never stored: it is a group marked Handled whose error
 * happened again after that (errorCenter.statusOfOccurrence).
 *   label   English — Admin → Errors
 *   name    Hebrew — the management center's "סטטוס טיפול" (#1065)
 */
const STATUSES = ['new', 'looking', 'handled', 'ignored'];
const STATUS_NAMES = {
  new: { label: 'New', name: 'לא טופל' },
  back: { label: 'Back after handled', name: 'חזר אחרי טיפול' },
  looking: { label: 'Looking at it', name: 'בטיפול' },
  handled: { label: 'Handled', name: 'טופל' },
  ignored: { label: 'Ignored', name: 'לא מטפלים' },
};

/** Report points whose code carries a number. */
const CODE_PATTERNS = [
  { pattern: /^http_\d{3}$/, about: 'A simulated turn got this HTTP status from the server', example: 'http_503' },
];

// ─── Reads ─────────────────────────────────────────────────────────

const KIND_IDS = Object.keys(KINDS);
const AREA_IDS = Object.keys(AREAS);

function kindOf(id) {
  return KINDS[id] || null;
}

/** Is `code` a registered report point (for this area)? A null code always is. */
function isRegisteredCode(code, area) {
  if (code == null || code === '') return true;
  if (area && AREAS[area] && AREAS[area].codeIsCallName) return true;
  if (Object.prototype.hasOwnProperty.call(CODES, code)) return true;
  return CODE_PATTERNS.some(p => p.pattern.test(String(code)));
}

/** critical = 0 … low = 3; unknown = after low. */
function severityRank(s) {
  const i = SEVERITIES.indexOf(s);
  return i < 0 ? SEVERITIES.length : i;
}

/** Is severity `s` at or above `min`? */
function atLeast(s, min) {
  if (!SEVERITIES.includes(min)) return false;
  return severityRank(s) <= severityRank(min);
}

/**
 * Where a customer is: a customer conversation, or no conversation and no
 * known source (the server itself, a background job). The Builder's test
 * chat and simulations are not.
 */
function isWhereCustomersAre({ source, area, conversationId }) {
  return source === 'customer' || (source == null && area === 'server') || (source == null && !conversationId);
}

/** One recorded error's severity: { kind, source, area, conversationId } → 'critical' | … | 'low'. */
function severityOf(w) {
  const k = KINDS[w && w.kind];
  if (!k) return 'low';
  return isWhereCustomersAre(w) ? k.severity : (k.severityInTests || 'low');
}

/**
 * Where a kind shows, computed from the fields above (never typed by hand):
 * Admin → Errors (always), the management center's customer problems and
 * what the customer sees when it happens in a customer conversation, and
 * the simulation / load-test results.
 */
function whereItShows(id) {
  const k = KINDS[id];
  if (!k) return null;
  return {
    admin: true,
    customerProblems: {
      noAnswer: { says: k.customer.problem, ask: k.customer.ask },
      answered: { says: k.customer.handled, fixedByItself: !!k.customer.transient },
    },
    customerSees: k.userMessage || DEFAULT_USER_MESSAGE,
    simulations: true,
    retried: k.retry ? k.retry.times : 0,
  };
}

/** Everything above in one plain object — GET /api/errors/registry and the MCP. */
function describe() {
  return {
    severities: SEVERITIES.map(id => ({ id, ...SEVERITY_NAMES[id] })),
    statuses: Object.keys(STATUS_NAMES).map(id => ({ id, ...STATUS_NAMES[id] })),
    kinds: KIND_IDS.map(id => {
      const k = KINDS[id];
      return {
        id, label: k.label, title: k.title, name: k.name, about: k.about,
        severity: k.severity, severityInTests: k.severityInTests || 'low',
        where: whereItShows(id),
      };
    }),
    areas: AREA_IDS.map(id => ({ id, label: AREAS[id].label, phrase: AREAS[id].phrase, background: !!AREAS[id].background })),
    codes: [
      ...Object.entries(CODES).map(([code, c]) => ({ code, about: c.about, kind: c.kind || null })),
      ...CODE_PATTERNS.map(p => ({ code: p.example.replace(/\d+$/, '<status>'), about: p.about, kind: null })),
    ],
  };
}

module.exports = {
  SEVERITIES, SEVERITY_NAMES, STATUSES, STATUS_NAMES, KINDS, KIND_IDS, AREAS, AREA_IDS, CODES, CODE_PATTERNS, DEFAULT_USER_MESSAGE,
  kindOf, isRegisteredCode, severityRank, atLeast, isWhereCustomersAre, severityOf, whereItShows, describe,
};
