/**
 * Talking to an agent through the `/builder/mcp` door (task #894).
 *
 * The building blocks that let an outside AI simulate conversations BY
 * ITSELF — the server never runs a simulation, it only offers:
 *
 *   startConversation  a fresh conversation with an agent
 *   sendMessage        one user message in, the WHOLE reply out (no stream)
 *   readState          the conversation's fields / memory / current crew
 *   userReply          "what would this persona say next?" — a stateless
 *                      helper for scripts that run without a model
 *
 * ── Why it calls our own HTTP endpoints ────────────────────────────
 *
 * A turn is ~150 lines of route logic in runtimeRoute.js (persist the
 * message, auto-name, reserve the reply row, run the chain, offline
 * addons, triggers…). Re-implementing it here would give simulated
 * conversations a slightly different turn from real ones — the one thing
 * a test must never have. So `sendMessage` posts to the very endpoint the
 * live chat uses and collects its event stream into one answer. A
 * simulated conversation is therefore an ordinary conversation: same
 * logs, same addon trail, opens in the Builder like any other.
 *
 * ── What keeps it safe ─────────────────────────────────────────────
 *
 *   - Conversations born here are stamped `metadata.kind = 'simulation'`
 *     and belong to a synthetic user, so they never mix with real ones.
 *   - `sendMessage` only accepts a conversation with that stamp: this
 *     door can never put words into a real customer's conversation.
 *   - Only versions saved on the server run (active, or published) —
 *     never an unsaved working copy.
 *   - A daily cap on turns and on user-reply calls (shared counters in
 *     provider_config, so they hold across instances).
 *   - Conversations born here are TEST (#968): triggers never reach them
 *     by themselves. `setAudience` can mark one of THEM real to test a
 *     trigger end to end — only a simulation, never anyone else's.
 */

const db = require('../../services/db.pg');
const { eq } = require('drizzle-orm');
const { conversations, users, providerConfig } = require('../../db/schema');
const builderProjects = require('./builderProjects');
const { exportConversation } = require('./conversationExport');
const llmService = require('../../services/llm');
const models = require('../../services/models.service');

const VERSIONS = ['active', 'published'];
// Daily caps come from simulationLimits (set in Admin → Simulations → Limits, #926).
const simulationLimits = require('./simulationLimits');
const conversationAudience = require('../runtime/conversationAudience');
const { mergeMetadata } = require('../runtime/conversationMeta');
const internal = require('../../access/internal');

function drizzle() {
  return db.getDrizzle();
}

/** A problem the caller can fix — carries the HTTP status and a sentence. */
function refuse(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/**
 * Our own server. By default straight from inside it; with `base` (a load
 * test, task #902) through that address instead — the public front door,
 * like a real user, so routing between instances is part of the test.
 */
function selfUrl(pathname, base) {
  if (base) return `${String(base).replace(/\/+$/, '')}${pathname}`;
  return `http://127.0.0.1:${process.env.PORT || 3000}${pathname}`;
}

// ─── Daily caps ────────────────────────────────────────────────────

function todayKey() {
  return `mcp_sim_usage:${new Date().toISOString().slice(0, 10)}`;
}

/** Count one use of `kind`; throws 429 once today's cap (or dollar budget) is reached. */
async function countUse(kind) {
  const limits = await simulationLimits.getLimits();
  const cap = kind === 'turns' ? limits.turnsPerDay : limits.userRepliesPerDay;
  await simulationLimits.checkBudget();
  const d = drizzle();
  const key = todayKey();
  const [row] = await d.select().from(providerConfig).where(eq(providerConfig.key, key)).limit(1);
  let usage = {};
  try { usage = JSON.parse(row?.value || '{}') || {}; } catch { usage = {}; }
  const used = Number(usage[kind]) || 0;
  if (used >= cap) {
    throw refuse(429, `Today's limit for simulated ${kind === 'turns' ? 'conversation turns' : 'user replies'} (${cap}) is used up. It resets at midnight UTC — tell the person; the limit is set in Admin → Simulations → Limits.`);
  }
  const value = JSON.stringify({ ...usage, [kind]: used + 1 });
  await d.insert(providerConfig).values({ key, value })
    .onConflictDoUpdate({ target: providerConfig.key, set: { value, updatedAt: new Date() } });
}

// ─── Start ─────────────────────────────────────────────────────────

/**
 * @param {object} a
 * @param {string} a.slug
 * @param {string} a.by        roster name of the person whose AI is asking
 * @param {string} [a.version] 'active' (default) | 'published'
 * @param {string} [a.label]   free text shown on the conversation
 * @param {string} [a.startCrew] crew id or name to begin in
 * @param {object} [a.fields]  { fieldName: value } the conversation is born with
 * @param {string} [a.base]    send through this address (see selfUrl)
 */
async function startConversation({ slug, by, version, label, startCrew, fields, base }) {
  const project = await builderProjects.hydrateProject({ agentSlug: slug });
  const agent = project && project.agents[0];
  if (!agent) throw refuse(404, `No agent with slug "${slug}". Fetch ../agents for the list.`);

  const ver = version == null || version === '' ? 'active' : String(version).toLowerCase();
  if (!VERSIONS.includes(ver)) {
    throw refuse(400, `"version" is "active" (the default — the version the Builder opens) or "published" (what customers get). Unsaved changes cannot be tested here; save them first.`);
  }

  let crew = null;
  if (startCrew) {
    const wanted = String(startCrew).trim().toLowerCase();
    crew = (agent.crews || []).find(c => c.id === startCrew || String(c.name || '').toLowerCase() === wanted);
    if (!crew) {
      const list = (agent.crews || []).map(c => `${c.name} (${c.id})`).join(', ');
      throw refuse(404, `No crew "${startCrew}" on this agent. Its crews: ${list}.`);
    }
  }

  let seedMemory;
  if (fields != null) {
    if (typeof fields !== 'object' || Array.isArray(fields)) {
      throw refuse(400, '"fields" is an object of starting values, e.g. { "age": 19, "customer_type": "student" }.');
    }
    seedMemory = Object.entries(fields).map(([field, value]) => ({ field, value }));
  }

  // A fresh synthetic user per conversation: an agent's memory of a user
  // carries across that user's conversations, and a test should start clean.
  const tag = Math.random().toString(36).slice(2, 10);
  const ownerUserId = `sim-${String(by).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${tag}`;

  const url = selfUrl(`/api/agents/${encodeURIComponent(slug)}/conversations`, base);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await internal.headersFor(url, by)) },
    body: JSON.stringify({ ownerUserId, source: 'simulation', ...(seedMemory ? { seedMemory } : {}) }),
  });
  const created = await res.json().catch(() => ({}));
  if (!res.ok || !created.conversationId) {
    throw new Error(created.error || `could not create the conversation (${res.status})`);
  }
  const conversationId = created.conversationId;

  const d = drizzle();
  const [conv] = await d.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  const cleanLabel = String(label || '').trim().slice(0, 80);
  // Only the keys this adds, merged in the database (#968).
  await d.update(conversations).set({
    metadata: mergeMetadata({
      ...(cleanLabel ? { name: cleanLabel } : {}),
      ...(crew ? { currentCrewId: crew.id } : {}),
      simulation: { by, version: ver, ownerUserId, ...(cleanLabel ? { label: cleanLabel } : {}) },
    }),
  }).where(eq(conversations.id, conversationId));
  // Shows as the owner in the admin Conversations list.
  await d.update(users).set({ name: `Simulated · ${by}` }).where(eq(users.id, conv.userId));

  return {
    conversationId,
    agent: slug,
    version: ver,
    crew: crew ? { id: crew.id, name: crew.name } : null,
    by,
  };
}

// ─── One turn ──────────────────────────────────────────────────────

async function loadSimulation(conversationId) {
  const id = Number(conversationId);
  if (!Number.isInteger(id) || id <= 0) throw refuse(400, 'The conversation id is a number.');
  const [conv] = await drizzle().select().from(conversations).where(eq(conversations.id, id)).limit(1);
  if (!conv) throw refuse(404, `No conversation ${conversationId}.`);
  const meta = conv.metadata || {};
  if (meta.kind !== 'simulation' || !meta.simulation) {
    throw refuse(403, `Conversation ${conversationId} is a real conversation, not a simulation — it can be read, never written to. Start your own with POST ../agents/<slug>/conversations.`);
  }
  return { id, meta, sim: meta.simulation, slug: meta.agentSlug };
}

/** Read an SSE response to its end; hand each `data:` event to `onEvent`. */
async function readEvents(res, onEvent) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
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

/**
 * Send one user message; resolve with the whole reply.
 *
 * `base` sends it through that address (see selfUrl); `timeoutMs` gives up
 * on a turn that takes longer. A failure carries what went wrong for a
 * load test to classify: `turnFailure` (the agent's own error) or
 * `upstreamStatus` (the address answered with an HTTP error).
 *
 * @returns {{ conversationId, reply, messageId, crew?, transition?, fieldsWritten?, addons?, export }}
 */
async function sendMessage({ conversationId, text, base, timeoutMs }) {
  const message = String(text || '').trim();
  if (!message) throw refuse(400, 'Send { "text": "what the user says" }.');
  const { id, sim, slug } = await loadSimulation(conversationId);
  await countUse('turns');

  const url = selfUrl(`/api/agents/${encodeURIComponent(slug)}/conversations/${id}/messages`, base);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await internal.headersFor(url, sim.by)) },
    body: JSON.stringify({ ownerUserId: sim.ownerUserId, userMessage: message, version: sim.version }),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    const e = new Error(`the agent did not accept the message (${res.status}) ${body.slice(0, 200)}`);
    e.upstreamStatus = res.status;
    throw e;
  }

  const replies = [];
  let messageId = null;
  let failure = null;
  let stopped = false;
  let blocked = null;
  await readEvents(res, ev => {
    if (ev.type === 'protection.blocked') {
      // Data protection (#986): the message was stopped before it was saved
      // or reached any model — the reply is the agent's fixed message.
      blocked = { detectors: ev.detectors || [], blockId: ev.blockId ?? null, message: ev.message || '' };
    } else if (ev.type === 'assistant.message') {
      if (ev.text) replies.push(ev.text);
      if (ev.messageId) messageId = ev.messageId;
    } else if (ev.type === 'addon.error' && ev.instanceId == null) {
      failure = (ev.error && ev.error.message) || 'the turn failed';
    } else if (ev.type === 'turn.stopped') {
      stopped = true;
    }
  });
  if (failure) {
    const e = refuse(502, `The agent's turn failed: ${failure}. The conversation is intact — open it in the Builder, or fetch ../conversations/${id}, to see which addon broke.`);
    e.turnFailure = failure;
    throw e;
  }

  // Nothing was saved and no add-on ran, so there is no turn to digest —
  // the export's last reply would be the PREVIOUS turn's.
  if (blocked) {
    return {
      conversationId: id,
      reply: blocked.message,
      messageId: null,
      blocked: {
        detectors: blocked.detectors,
        blockId: blocked.blockId,
        note: 'Stopped by data protection: the message was not saved and no add-on or model saw it. The reply is the agent\'s fixed message.',
      },
    };
  }

  const out = {
    conversationId: id,
    reply: replies.join('\n\n'),
    messageId,
    ...(stopped ? { stopped: true } : {}),
  };

  // Everything below is a convenience on top of the reply text: what the
  // turn did, read from the same export the Builder's Export button uses.
  // Never let it fail the turn — the reply is already in the system.
  try {
    const data = await exportConversation({ conversationId: id, include: 'outputs' });
    const last = [...((data && data.messages) || [])].reverse().find(m => m.role === 'assistant');
    if (last) {
      if (last.crew) out.crew = last.crew;
      const runs = last.addonRuns || [];
      const written = runs.flatMap(r => r.fieldWrites || []);
      if (written.length) out.fieldsWritten = written;
      const moved = runs.map(r => r.transition).filter(Boolean);
      if (moved.length) out.transition = moved[moved.length - 1];
      const refused = runs.find(r => r.providerRefusal);
      if (refused) {
        out.providerRefusal = {
          ...refused.providerRefusal,
          note: 'The model provider refused this turn (policy / safety). The customer got the fixed reply above, and this message and its reply are left out of the history every model gets from now on, so the conversation goes on.',
        };
      }
      out.addons = runs.map(r => ({
        label: r.label, pluginId: r.pluginId, lane: r.lane, status: r.status,
        // Web search switch (#967): the queries this addon searched.
        ...(r.webSearch ? { webSearches: r.webSearch.searches.map(s => s.query).filter(Boolean) } : {}),
        // Guardrail (#963): verdict + what was applied (flag / approve / replace / block).
        ...(r.guardrail ? { guardrail: r.guardrail } : {}),
        // The provider refused this Talker's call; the fixed reply went out (refusalTurn.js).
        ...(r.providerRefusal ? { providerRefusal: r.providerRefusal } : {}),
        // Field setup (#1022): refused write-backs, and what was done with the message.
        ...(r.rejectedWrites && r.rejectedWrites.some(w => w.reason) ? { refused: r.rejectedWrites.filter(w => w.reason).map(w => ({ field: w.field, reason: w.reason })) } : {}),
        ...(r.fieldHandling ? { fieldHandling: r.fieldHandling } : {}),
      }));
    }
  } catch (err) {
    console.warn('[builder-mcp] turn digest failed:', err.message);
  }
  return out;
}

// ─── State ─────────────────────────────────────────────────────────

/** Fields / memory / thinking and the current crew — any conversation. */
async function readState({ conversationId, base }) {
  const id = Number(conversationId);
  if (!Number.isInteger(id) || id <= 0) throw refuse(400, 'The conversation id is a number.');
  const d = drizzle();
  const [conv] = await d.select().from(conversations).where(eq(conversations.id, id)).limit(1);
  if (!conv) throw refuse(404, `No conversation ${conversationId}.`);
  const meta = conv.metadata || {};
  if (!meta.agentSlug) throw refuse(404, `Conversation ${conversationId} is not a Builder conversation.`);
  const [user] = await d.select().from(users).where(eq(users.id, conv.userId)).limit(1);
  if (!user || !user.externalId) throw new Error('the conversation has no owner');

  const version = (meta.simulation && meta.simulation.version) || 'active';
  const url = selfUrl(
    `/api/agents/${encodeURIComponent(meta.agentSlug)}/conversations/${id}/memory`
    + `?ownerUserId=${encodeURIComponent(user.externalId)}&version=${version}`,
    base,
  );
  const res = await fetch(url, { headers: await internal.headersFor(url, meta.simulation && meta.simulation.by) });
  const memory = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(memory.error || `could not read the memory (${res.status})`);

  let crew = null;
  const project = await builderProjects.hydrateProject({ agentSlug: meta.agentSlug });
  const agent = project && project.agents[0];
  if (agent) {
    const crewId = meta.currentCrewId || agent.defaultCrewId;
    const c = (agent.crews || []).find(x => x.id === crewId);
    if (c) crew = { id: c.id, name: c.name };
  }
  return {
    conversationId: id, agent: meta.agentSlug, kind: meta.kind || null,
    // 'real' | 'test' (#968) — triggers reach real conversations only.
    audience: conversationAudience.audienceOf(meta),
    crew, ...memory,
  };
}

// ─── Real or test (#968) ───────────────────────────────────────────

/**
 * Mark one of THIS door's simulations real (or back to test), so an
 * outside assistant can watch a trigger reach it by itself — the clock,
 * a Silence after the quiet spell, the next Schedule slot. Refused for
 * any conversation without the simulation stamp: this door marks only
 * what it created, never a customer's or a person's builder chat.
 */
async function setAudience({ conversationId, audience }) {
  const wanted = conversationAudience.parseAudience(audience);
  if (!wanted) throw refuse(400, '"audience" is "real" (triggers may reach it) or "test" (they never do).');
  const { id } = await loadSimulation(conversationId);
  const patch = { audience: wanted, audienceMarkedAt: new Date().toISOString() };
  // Merged in the database, so a turn writing metadata at the same
  // moment keeps its keys.
  await drizzle().update(conversations).set({
    metadata: mergeMetadata(patch),
  }).where(eq(conversations.id, id));
  return { conversationId: id, audience: wanted };
}

// ─── The simulated user ────────────────────────────────────────────

const USER_PROMPT = `You are role-playing a PERSON who is chatting with a company's AI assistant. You are the customer / end user — never the assistant.

Write ONLY this person's next message in the chat.

Rules:
- Stay in character: their situation, knowledge, mood and way of writing.
- Write the way real people type in a chat: short, natural, in the language the persona would use (if the conversation is already in a language, keep it).
- Answer what the assistant asked the way this person would — including vague, partial or off-topic answers if that fits them.
- Pursue the person's goal, but do not volunteer everything at once.
- Never mention that you are an AI, a test or a simulation. Never write the assistant's lines.
- Set "done" to true when this person would naturally stop: the goal is reached, they got what they needed, they gave up, or the conversation is clearly over. Then "text" is their closing message (it may be an empty string if they would simply leave).

Return JSON only: {"text": "<the message>", "done": true|false}`;

/**
 * @param {object} a
 * @param {string} a.persona   who the user is
 * @param {string} [a.goal]    what they want out of the conversation
 * @param {number|string} [a.conversationId] take the transcript from here…
 * @param {Array<{role:string,text:string}>} [a.transcript] …or pass it
 * @param {string} [a.model]   any id from GET /api/models; default EVERYDAY_MODEL
 */
async function userReply({ persona, goal, conversationId, transcript, model }) {
  const who = String(persona || '').trim();
  if (!who) throw refuse(400, 'Send { "persona": "who the user is — age, situation, mood, how they write" }.');

  const modelId = model ? String(model).trim() : models.EVERYDAY_MODEL;
  if (!models.getModel(modelId)) {
    const ids = models.MODELS.map(m => m.id).join(', ');
    throw refuse(400, `Unknown model "${modelId}". Leave "model" out to use ${models.EVERYDAY_MODEL}, or pick one of: ${ids}.`);
  }

  let turns = [];
  let agentName = null; // for llm_usage — the simulated user's cost counts to the agent
  if (conversationId != null && conversationId !== '') {
    const data = await exportConversation({ conversationId, include: 'messages' });
    if (!data) throw refuse(404, `No conversation ${conversationId}.`);
    turns = (data.messages || []).map(m => ({ role: m.role, text: m.text }));
    agentName = data.agent?.name || data.agent?.slug || null;
  } else if (Array.isArray(transcript)) {
    turns = transcript.map(m => ({ role: m && m.role, text: m && (m.text ?? m.content) }));
  }
  turns = turns.filter(m => (m.role === 'user' || m.role === 'assistant') && String(m.text || '').trim());

  await countUse('userReplies');

  const lines = turns.map(m => `${m.role === 'user' ? 'PERSON' : 'ASSISTANT'}: ${m.text}`).join('\n\n');
  const input = [
    `## The person you are playing\n${who}`,
    goal ? `## What they want\n${String(goal).trim()}` : '',
    lines ? `## The conversation so far\n${lines}` : '## The conversation so far\n(nothing yet — write the opening message)',
    'Write the PERSON\'s next message now.',
  ].filter(Boolean).join('\n\n');

  const raw = await llmService.sendOneShot(USER_PROMPT, input, {
    model: modelId,
    maxTokens: 600,
    jsonOutput: true,
    context: 'mcp_simulated_user',
    // Counted to the agent and conversation it plays in, so the agent's
    // usage shows what its simulations cost (MCP /usage).
    ...(agentName ? { agentName, crewMember: 'Simulated user' } : {}),
    ...(conversationId != null && conversationId !== '' ? { conversationId: String(conversationId) } : {}),
  });
  const rawText = typeof raw === 'string' ? raw : (raw && (raw.text ?? raw.content)) ?? '';
  let parsed = null;
  try { parsed = typeof raw === 'object' && raw && 'done' in raw ? raw : JSON.parse(String(rawText).replace(/^```(?:json)?|```$/g, '').trim()); } catch { parsed = null; }
  if (!parsed || typeof parsed.text !== 'string') {
    // The model answered in prose — that prose is the message.
    const text = String(rawText).trim();
    if (!text) throw new Error('the model returned nothing');
    return { text, done: false, model: modelId };
  }
  return { text: parsed.text.trim(), done: parsed.done === true, model: modelId };
}

module.exports = { startConversation, sendMessage, readState, userReply, setAudience, VERSIONS };
