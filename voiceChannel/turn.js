/**
 * One spoken turn: the visitor's words go through the customer chat's own
 * runtime endpoint (the same turn web and WhatsApp get, published version),
 * and the reply comes back as it is written — token by token — so the voice
 * can start speaking before the agent has finished.
 *
 * What counts as "the reply": the tokens of the talker add-on(s) of this turn
 * (addon.start tells which instance is a talker). If no tokens streamed but
 * a reply arrived (assistant.message), that whole text is the reply. A data
 * protection block's fixed message is a reply too.
 *
 * If the caller goes away (ElevenLabs interrupts: the visitor spoke over it),
 * the turn is stopped through the runtime's own stop endpoint.
 */
const internal = require('../access/internal');
const { selfUrl, BY } = require('./conversation');

const TURN_TIMEOUT_MS = 2 * 60 * 1000;

async function readEvents(body, onEvent) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try { onEvent(JSON.parse(line.slice(5).trim())); } catch { /* keep-alive or partial */ }
      }
    }
  }
}

async function stop(slug, conversationId) {
  const url = selfUrl(`/api/agents/${encodeURIComponent(slug)}/conversations/${conversationId}/stop`);
  try {
    await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await internal.headersFor(url, BY)) }, body: '{}' });
  } catch { /* the turn ends by itself anyway */ }
}

/**
 * The reply as the runtime's events write it — the same reading for a user turn (run) and for the
 * agent speaking first (opening): talker tokens as they stream, else the saved reply's whole text.
 */
function replyReader({ onText, onSaved, started = Date.now() }) {
  const talkers = new Set();
  const r = { said: '', firstTextMs: null, streamed: false, blocked: false, failure: null, messageId: null };
  const say = piece => {
    if (!piece) return;
    if (r.firstTextMs === null) r.firstTextMs = Date.now() - started;
    r.said += piece;
    onText(piece);
  };
  r.event = ev => {
    if (ev.type === 'addon.start' && ev.pluginId === 'talker') talkers.add(ev.instanceId);
    else if (ev.type === 'addon.token' && talkers.has(ev.instanceId) && typeof ev.token === 'string') {
      r.streamed = true;
      say(ev.token);
    } else if (ev.type === 'addon.output' && talkers.has(ev.instanceId) && r.streamed && r.said && !/\s$/.test(r.said)) {
      // A talker finished; if another talks after it (a transition), keep the words apart.
      say(' ');
    } else if (ev.type === 'protection.blocked') { r.blocked = true; say(String(ev.message || '')); }
    else if (ev.type === 'assistant.message') {
      if (!r.streamed && !r.blocked) say(String(ev.text || ''));
      if (Number.isInteger(ev.messageId) && ev.messageId > 0 && r.messageId === null) {
        r.messageId = ev.messageId;
        if (onSaved) onSaved(r.messageId);
      }
    }
    else if (ev.type === 'addon.error' && ev.instanceId == null) r.failure = (ev.error && ev.error.message) || 'the turn failed';
  };
  return r;
}

/**
 * @param {{ slug, conversationId, ownerUserId, text, onText: (piece:string)=>void, onSaved?: (messageId:number)=>void, signal?: AbortSignal }} a
 *   onSaved: the reply was saved (assistant.message) — its message id, as soon as it is known
 *   (the turn's stream goes on a few seconds after it, for the offline add-ons).
 * @returns {Promise<{ text: string, messageId: number|null, blocked: boolean, stopped: boolean, firstTextMs: number|null }>}
 * throws when the runtime refused the message or the turn failed before any reply.
 */
async function run({ slug, conversationId, ownerUserId, text, onText, onSaved, signal }) {
  const started = Date.now();
  const url = selfUrl(`/api/agents/${encodeURIComponent(slug)}/conversations/${conversationId}/messages`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TURN_TIMEOUT_MS);
  let stopped = false;
  const onAbort = () => { stopped = true; ctrl.abort(); stop(slug, conversationId); };
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }

  const reply = replyReader({ onText, onSaved, started });

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await internal.headersFor(url, BY)) },
      body: JSON.stringify({ ownerUserId, userMessage: text, version: 'published', surface: 'go', lang: 'he' }),
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '');
      throw new Error(`the agent did not accept the message (${res.status}) ${body.slice(0, 200)}`);
    }
    await readEvents(res.body, reply.event);
  } catch (err) {
    if (!stopped) throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  if (reply.failure && !reply.said.trim()) throw new Error(`the agent's turn failed: ${reply.failure}`);
  return { text: reply.said.trim(), messageId: reply.messageId, blocked: reply.blocked, stopped, firstTextMs: reply.firstTextMs };
}

/**
 * The agent speaks FIRST, nobody having written: the runtime's own proactive turn (the one triggers
 * and "Run it now" use) on the agent's DEFAULT crew, published version. `brief` (the page's
 * openingBrief) fills the model's message slot for this turn only and is never saved — without one
 * the model sees an empty message and answers that. Nothing is put in the visitor's mouth; the reply is saved as an
 * assistant message whose metadata.reason is `reason` (conversation.opening finds it again).
 * Not stoppable (as any proactive turn): a visitor who leaves mid-way finds it saved next time.
 * @returns {Promise<{ text, messageId, firstTextMs }>} throws when the crew stayed silent or the turn failed.
 */
async function opening({ slug, conversationId, user, reason, brief = '', onText, onSaved }) {
  const { runProactive, resolveTurnRunnable } = require('../builder/runtime/BuilderRunner');
  const reply = replyReader({ onText, onSaved });
  const runnable = await resolveTurnRunnable({ agentSlug: slug, ownerUserId: user.externalId, version: 'published', currentCrewId: null });
  const go = () => runProactive({
    agentSlug: slug,
    ownerUserId: user.externalId,
    userId: user.id,
    conversationId,
    crewId: runnable.crew.id,
    brief: brief || '',
    version: 'published',
    reason,
    emit: (type, payload) => reply.event({ type, ...(payload || {}) }),
  });
  let errorCenter = null;
  try { errorCenter = require('../builder/services/errorCenter'); } catch { /* optional in tests */ }
  const result = errorCenter
    ? await errorCenter.withContext({ agentSlug: slug, conversationId, lane: 'trigger', detail: { voice: { opening: reason } } }, go)
    : await go();
  if (result.outcome !== 'spoke' || !reply.said.trim()) throw new Error(reply.failure ? `the opening failed: ${reply.failure}` : 'the agent stayed silent');
  if (reply.messageId === null && result.assistantMessageId) { reply.messageId = result.assistantMessageId; if (onSaved) onSaved(reply.messageId); }
  return { text: reply.said.trim(), messageId: reply.messageId, firstTextMs: reply.firstTextMs };
}

module.exports = { run, opening, _internals: { readEvents, stop, replyReader } };
