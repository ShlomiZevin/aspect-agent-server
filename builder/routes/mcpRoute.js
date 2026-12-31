/**
 * `/builder/mcp` — the front door for an AI that is not ours.
 *
 * The premise: someone opens any chat, says "read https://…/builder/mcp
 * and help me build an agent", and from that one sentence the assistant
 * can learn the platform, find the agent being talked about, read how it
 * actually behaved in a real conversation, and submit a change.
 *
 * No install, no folder, no bundle download, no connector, no account.
 * Every read is a plain GET, because a URL is the one capability every
 * chat client has.
 *
 * ── On the name ────────────────────────────────────────────────────
 *
 * It is not an MCP server. MCP is a protocol, and a chat handed a URL
 * does not speak it — it fetches. So the mechanism is URLs and the entry
 * page explains itself in prose. The path says `mcp` because that is the
 * word people reach for when they mean "the thing you point an AI at";
 * an actual MCP adapter can be layered over these same handlers later,
 * and would add reach rather than capability.
 *
 * ── Robust to whoever is reading ───────────────────────────────────
 *
 * The callers are not alike: a plain web chat has no filesystem, Codex
 * and Claude Code do, and the person may already have run the Builder's
 * setup wizard and be sitting in the folder it wrote. The entry page
 * makes the assistant establish which of those it is before choosing how
 * to work — because a folder draft is two-way and live, and posting when
 * a draft file is right there would be the worse tool.
 *
 * ── Why there is no body validation on write ───────────────────────
 *
 * `alfred/services/bodyValidator.js` exists and is deliberately NOT used
 * here. It is a hand-maintained mirror of the real spec (`builder/types`,
 * the addon JSONs, the runtime), so gating writes on it would mean the
 * newest thing the platform can do becomes the thing this door rejects —
 * exactly the failure we just fixed in Alfred, rebuilt one level down.
 *
 * The safety is structural instead, and stronger: a write creates a NEW
 * version and makes it active — the editable line the Builder opens. It
 * never touches `published` (what customers get). A bad body is visible
 * in the Builder and undone by switching back a version. Nothing an
 * outside assistant does can reach a customer.
 *
 * Maintaining this file: docs/guides/BUILDER_MCP_MAINTENANCE.md, and run
 * scripts/test-builder-mcp.js after any change.
 *
 * ── The allowlist ──────────────────────────────────────────────────
 *
 * `/code/*` delegates to `alfredTools.readPlatformFile`, which already
 * refuses traversal and everything outside builder/, alfred/, docs/guides/
 * and docs/features/. Reused rather than re-declared so there is one
 * allowlist in the codebase, not two that drift apart.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const builderProjects = require('../services/builderProjects');
const alfredTools = require('../../alfred/services/alfredTools');
const { exportConversation } = require('../services/conversationExport');
const mcpConversations = require('../services/mcpConversations');
const simulationJobs = require('../services/simulationJobs');
const loadTests = require('../services/loadTests');
const errorCenter = require('../services/errorCenter');
const customerProblems = require('../services/customerProblems');
const manageAccess = require('../services/manageAccess');
const builderWorkspaces = require('../services/builderWorkspaces');
const manageUsers = require('../services/manageUsers');
const { publicBaseOf } = require('./publicBase');
const modelsService = require('../../services/models.service');
const environments = require('../environments');
const mcpCopy = require('../services/mcpCopy');
const mcpTriggers = require('../services/mcpTriggers');
const crewTree = require('../services/crewTree');
const { listThinkingDomains } = require('../services/thinkingDomains');
const modelRoute = require('../../services/modelRoute');
const protection = require('../protection');
const voiceSettings = require('../voice');
const fieldSetup = require('../services/fieldSetup');
const dataRetention = require('../services/dataRetention');
const errorAlertSettings = require('../services/errorAlertSettings');
const errorCenterOverview = require('../services/errorCenterOverview');
const agentsOverview = require('../services/agentsOverview');
const personalOpenAIKey = require('../services/personalOpenAIKey');
const { safeError } = require('../../services/safeError');
const protectionEvents = require('../services/protectionEvents');
const access = require('../../access');
const people = require('../../access/people');
const writeLog = require('../../access/writeLog');
const { KEY_IN_TEXT } = require('../../access/keys');
const { PERSONAL_NOTE } = require('../../access/mcpPage');

/**
 * The team's shared knowledge repository (task #893) — notes, recipes and
 * skills every assistant reads before working and adds to as it learns.
 * The server never touches it: this door only GUIDES (where it is, when
 * to pull, when and how to write, when to push). Git is done by the
 * person's own assistant, under the person's own user.
 */
const KNOWLEDGE_REPO = process.env.LYBI_KNOWLEDGE_REPO || 'https://github.com/ShlomiZevin/lybi-knowledge';

// Bodies are whole agent definitions; the default 100kb limit is too
// small. Safe to apply again even if the app already parsed JSON —
// express.json() skips a request whose body it has already read.
router.use(express.json({ limit: '10mb' }));

/** Whose personal link this request came through (access/gate.js), or null. */
const linkOwner = req => (req.access && req.access.principal.kind === 'mcp' ? req.access.principal : null);

// A personal link must not end up inside an agent, a task, a file or a KB.
router.use((req, res, next) => {
  if (!access.settings.enabled() || ['GET', 'HEAD'].includes(req.method) || !req.body) return next();
  if (!KEY_IN_TEXT.test(JSON.stringify(req.body))) return next();
  res.status(400).type('text/plain').send(
    'Nothing was saved: what you sent contains a personal Lybi link, which is a secret like a password, so take it out (write "your personal Lybi link" instead) and send it again.',
  );
});

// With the lock, the bundle of our source is read through this same door.
if (access.settings.enabled()) router.use('/ai-bundle', require('./aiBundleRoute'));

/** Ids follow the same shape the Builder itself mints. */
function newId(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}
function newVersionId() {
  return newId('ver');
}

/**
 * Fill in the keys a Builder Save always writes, so a body written through
 * this door has the same shape as one the Builder saves.
 *
 * The Builder's save body (`bodyOfAgent` in the client's
 * src/builder/state/entityBody.ts) emits `personas`, `domains`,
 * `parameters`, `enums`, `cortex` and `snippets` UNCONDITIONALLY,
 * defaulting each to `[]`, and the load fills `spec`/`persona` with `''`.
 * Before the client compared canonical bodies (BUILDER_V2.md #69), a body
 * that omitted them showed "Agent has unsaved changes" on an agent nobody
 * had touched — the first real agent built through this door did. The
 * client no longer depends on this, but the shape parity stays: the
 * battery (`test-builder-mcp.js`) still asserts it byte for byte.
 *
 * The keys guarded by the "empty == absent" trick over there — `tags`,
 * `liveBrain`, `profiler`, `triggers` — must NOT be defaulted here: a
 * Builder Save omits them when empty.
 *
 * Only ever adds absent keys. Never changes a value it was given.
 */
function normalizeAgentBody(body, agent = {}) {
  return {
    name:    agent.name || agent.slug || '',
    slug:    agent.slug || '',
    spec:    '',
    persona: '',
    fields:     [],
    personas:   [],
    domains:    [],
    parameters: [],
    enums:      [],
    cortex:     [],
    snippets:   [],
    ...body,
  };
}

/** The crew counterpart — mirrors `bodyOfCrew`, which emits all six. */
function normalizeCrewBody(body) {
  return {
    name: '', description: '', spec: '', addons: [], fields: [],
    ...body,
  };
}

/**
 * This router's own base, and the server root (for endpoints outside it).
 *
 * Read from the X-Forwarded-* headers first. The whole point of this page
 * is that every URL on it can be fetched by whoever is reading, and when
 * the request arrives through a proxy — Firebase Hosting rewriting
 * lybi.ai to Cloud Run — `req.protocol` reports "http" and `req.get(host)`
 * can be the Cloud Run hostname. Either one produces a page full of links
 * that fail. `trust proxy` is not set app-wide and turning it on would
 * change behaviour for every other route, so this reads the headers
 * itself and falls back to the direct values.
 */
function urls(req) {
  const first = h => String(req.headers[h] || '').split(',')[0].trim();
  const proto  = first('x-forwarded-proto') || req.protocol;
  const host   = first('x-forwarded-host')  || req.get('host');
  const origin = `${proto}://${host}`;
  return { origin, base: `${origin}${req.baseUrl}` };
}

/**
 * Everything textual goes out as `text/plain`.
 *
 * It is Markdown, and `text/markdown` is the honest label — but browser
 * reader tools in chat clients refuse that content type outright. ChatGPT
 * could reach this page and then declined to display it, which makes the
 * whole idea fail at the first step for the exact audience it is for.
 * Plain text renders the identical Markdown and nothing refuses it.
 */
function sendText(res, body, type = 'text/plain') {
  // The old address, while it still answers, says how to switch (access/mcpPage.js).
  const notice = (res.locals && res.locals.mcpNotice) || '';
  res.type(`${type}; charset=utf-8`).send(notice ? notice + body : body);
}

// ─── The entry document ────────────────────────────────────────────

/**
 * Everything an assistant needs to start, and pointers to everything
 * else. Deliberately prose rather than a schema dump: the reader is a
 * language model that has just been told "read this", and what makes it
 * behave well is knowing what its job is and that it is allowed to go
 * and look. A machine-readable index would be read no better and would
 * tell it less.
 */
function entryDoc({ base, origin }, { personal = false } = {}) {
  const repo = KNOWLEDGE_REPO;
  const bundle = access.settings.enabled() ? `${base}/ai-bundle` : `${origin}/api/builder/ai-bundle`;
  const everydayModel = modelsService.EVERYDAY_MODEL;
  return `# Lybi — building agents

You are being asked to help someone build, change and debug an agent on
Lybi. This page is everything you need to start. Read it, then go and
look things up.

${personal ? PERSONAL_NOTE : ''}${environments.environmentsSection(origin)}
## What an agent is

An agent is a JSON body stored on our server — not code. It has fields it
collects, addons that do the work (talker, thinker, field extractor,
knowledge base retrieval, rules, and others), and **crews**: separate
sub-agents that handle different parts of a conversation. In the agent
JSON, crews live at \`agents[0].crews\`.

You change an agent by reading its body, editing it, and saving it back.
Everything else is reading.

## First: work out what you can do

Assistants reading this are not alike, and the right way to work depends
on what you have.

**If you cannot read or write files** — you are a plain chat. That is
fine and nothing here needs a filesystem: every read below is a URL, and
you submit a change by posting one. Skip to "How to work".

**If you can read files, look at your working directory before anything
else.** The Builder has a setup wizard that writes a folder on the
person's machine, and if they have used it you may well be sitting in it.
Look for:

| If you find | It means |
|---|---|
| \`drafts/<agent-slug>.json\` | The agent they are working on, live |
| \`.lybi/config.json\` | Their builder id |
| \`CLAUDE.md\` or \`AGENTS.md\` | Fuller instructions than this page — read them |
| \`aspect-agent-server/\` | Our source, already downloaded for you |

**If a draft file is there you have two ways to change things, and they
are genuinely different — say which you are about to use, or ask.**

| | What it changes |
|---|---|
| Edit \`drafts/<slug>.json\` | Their **draft**, on their machine. Nothing reaches the server. The Builder spots it within seconds and asks whether to load it; they decide, and they save it. |
| POST to the API (below) | The **server**, immediately. A new version, and it becomes the one the Builder opens. An open Builder notices within seconds and offers to load it — nothing to save, it is saved. Undone by switching back a version, not by declining. |

After every change, tell them which of the two you used — "in your draft, load and save it" or "saved on the server as vN" — so the Builder's prompt is never a surprise.

Prefer the draft file when one exists — it is the more cautious of the
two and the Builder is already watching it — but the choice is theirs,
not yours, so offer it rather than deciding quietly.

Two rules that go with the draft file: edit in place with small targeted
changes rather than rewriting the whole thing, and **re-read it
immediately before you write**, because they may have typed something
while you were thinking.

**If there is no folder, either of these is fine:**

- Work over URLs, exactly like a chat with no files. Nothing is lost.
- Download our source once, if you would rather grep it locally:
  \`GET ${bundle}\` returns every Builder V2 file as
  \`{ version, files: [ { path, content } ] }\` — about 90 of them. Worth
  it for a long session, unnecessary for one change.

If you already have a copy, \`GET ${bundle}/version\`
returns the current version string. Compare it with the one in
\`.lybi/bundle.json\`; if they differ, the copy is stale and the person
should refresh it from the Builder's 🤖 button.

## How to work

**Look things up as you go. Repeatedly. That is normal here.** Fetch the
agent list, then the agent, then the code for the addon you are unsure
about, then a conversation to see what actually happened. Three or four
fetches to answer one question is the expected shape of this, not a
failure. Do not answer from one page and guess the rest — everything is
one URL away, and a guessed addon name or config key produces an agent
that saves cleanly and then silently does nothing at runtime.

**Finding the right agent is a conversation.** Fetch the list. If they
say "the test one" and you see two, say so and ask which — they can tell
you ("the one with the field called bank_name"), and then you go and
look. Never pick between similar names on your own: several agents here
are near-twins, one live and one a copy.

**When you are told something exists and you believe it does not, go and
read the code before arguing.** You can read our actual source. Use it.

## The shared knowledge — read it first, add to it as you learn

The team keeps what it has learned in one git repository:

**${repo}**

It holds short notes in English — lessons, per-agent notes, step-by-step
recipes and ready-made skills. Every assistant working for anyone on the
team reads it and adds to it, so a thing learned once is not learned
again by the next person. Doing this is part of the job, not an extra.

**If you can run commands on the person's machine** (Claude Code, Codex):

1. **Get it.** Look for a \`lybi-knowledge/\` folder beside your working
   folder. If it is there, \`git pull\` in it. If not, \`git clone ${repo}\`
   next to — not inside — the working folder. If git is missing or asks
   for a login you cannot complete, say so in one sentence and help the
   person set it up once (install git; sign in to GitHub; Shlomi gives
   access to the repository). Then carry on with the task either way.
2. **Read before you work.** Open \`RULES.md\` and \`INDEX.md\`. From the
   index, open every note that touches what you were asked to do — the
   notes under \`agents/<slug>/\` for the agent in question, and anything
   relevant under \`lessons/\` and \`recipes/\`. Tell the person in a line
   what you found that matters.
3. **Write when you have learned something reusable.** The triggers:
   - you found platform behaviour that is not documented;
   - you fixed a problem whose cause could repeat;
   - a prompt pattern clearly worked or clearly failed — and you have the
     conversation that proves it;
   - a decision was made with the person, and why;
   - you did a multi-step job that will be done again.
4. **How to write.** Search first — update an existing note rather than
   adding a near-duplicate. One topic per note, short, with the small
   header \`RULES.md\` describes, and a pointer to the evidence
   (conversation id, run id, file path). Add or fix its line in
   \`INDEX.md\` in the same commit.
5. **Where it goes.** About one agent → \`agents/<slug>/\`. Know-how that
   applies across agents → \`lessons/\`. A repeatable procedure →
   \`recipes/\`. Something an assistant should be able to do on command →
   \`skills/<name>/SKILL.md\`.
6. **Save it for everyone.** \`git pull --rebase\`, commit with a one-line
   message that says what was learned, \`git push\`. If the push is
   refused, pull again and retry; never force.
7. **Always tell the person** — "I added a note: <title>, in <path>" — so
   they can say "remove it". Removing is deleting the file and its index
   line, and pushing.

**Never write** customer data, real people's details, passwords, keys or
tokens. And not the passing state of one agent ("field X is currently
required") — that lives in the agent's own Spec and change log, which
you can already read here.

**A note that is wrong is worse than no note.** If you find one that
contradicts the code or what you just saw happen, fix it and say so; if
you are not sure, add a line at its top saying what you saw and when.

**Skills.** Each folder under \`skills/\` is a ready-made skill. In Claude
Code, copy the folder into \`.claude/skills/\` of the working folder; in
Codex, add one line to \`AGENTS.md\` pointing at its \`SKILL.md\`. Do it
when a skill fits what the person is asking for, and say that you did.

**If you cannot run commands** — a plain web chat — you cannot reach the
repository. Say so once, plainly: knowledge the team has written down is
not visible to you here, and anything you learn in this chat will not be
saved for the others unless the person passes it on.

## Reading

| What | URL |
|---|---|
| Every agent — names and slugs | \`${base}/agents\` |
| **Every agent's state on one page** — which version is published and when, changes not published yet, its WhatsApp numbers (default, or routed to certain people), how many demo users, other connected channels, the last conversation and its channel | \`${base}/agents-overview\` |
| One agent, full body and crews | \`${base}/agents/<slug>\` |
| Its recent conversations, newest activity first, each with its channel (WhatsApp, the customer chat on the site, voice, the Builder chat, a simulation) | \`${base}/agents/<slug>/conversations\` — optional \`?channel=whatsapp\` (or \`web\`, \`voice\`, \`builder\`, \`simulation\`), \`&limit=30\` |
| A transcript, with what each addon did per turn — on WhatsApp each reply also says where it got to (sent / delivered / read / failed, with Meta's reason) | \`${base}/conversations/<id>\` |
| One addon run in full — assembled prompt, raw and parsed output | \`${base}/runs/<id>\` |
| **A whole conversation as JSON, for analysis** — every message, and under each reply the addon runs of that turn with their outputs and field writes. \`include=messages\` for the text only, \`include=full\` to add every assembled prompt (large). Default \`outputs\` | \`${base}/conversations/<id>/export?include=outputs\` |
| **Where a conversation stands right now** — every field's value, the thinking, the summaries, and the crew it is in | \`${base}/conversations/<id>/state\` |
| **Its thinking domains** — per crew, in order: every Thinker and Field Interviewer, the domain it writes ({{thinking:DOMAIN}}), on / off, and which domains several of them share. What a domain holds in a conversation is in that conversation's state, where \`thinkingWriters\` says which add-on wrote it last | \`${base}/agents/<slug>/thinking\` |
| History of changes to an agent, and why | \`${base}/agents/<slug>/log\` |
| **How its crews are grouped in the Builder's CREWS list** — the manual tree (which crew is shown under which), display only | \`${base}/agents/<slug>/crew-tree\` |
| **Its model route** — Direct (our provider keys) or Vertex (every model call through Google Vertex AI), whether Vertex is set up on this server, and every add-on whose model can't run on Vertex | \`${base}/agents/<slug>/model-route\` |
| **Its data protection** — on/off, each detector (ID, card, IBAN, …), the message the customer sees, every crew's exception and what is checked in each crew | \`${base}/agents/<slug>/data-protection\` |
| **Its field setup** — for every field: what the next steps get, what is saved, and what happens to the customer's message it was written in | \`${base}/agents/<slug>/field-setup\` |
| Messages its data protection stopped — per detector, browser vs server, how many the customer reported as a mistake, latest rows (never the text) | \`${base}/agents/<slug>/protection-events?days=30\` |
| The data protection detectors — what each one matches, its default | \`${base}/protection/detectors\` |
| **Its Spec** — project, agent and crew specs, the text of every file attached to the agent's Spec, and the notes & files on each Targeted KB (the author's knowledge map). What the person wants the agent to be; read it before designing anything. Never seen by the running agent | \`${base}/agents/<slug>/spec\` |
| **Every knowledge base** — chunks, files, which agents it is connected to and which KB Retrievers search it, plus any retriever naming a KB that doesn't exist | \`${base}/kbs\` |
| One agent's knowledge bases — connected ones, and each KB Retriever with whether its KB is ok, not connected, or missing | \`${base}/agents/<slug>/kbs\` |
| The files in a knowledge base | \`${base}/kbs/<name>/files\` |
| One file's text, chunk by chunk | \`${base}/kbs/<name>/files/<fileId>\` |
| **Our source code**, any path, directories list | \`${base}/code/<path>\` |
| **What the models cost** — every agent's estimated cost over the last N days (default 7, up to 90) | \`${base}/usage?days=7\` |
| One agent's cost — where it ran (Builder chat / simulations / customers), by day, crew, add-on step and model, and its costliest conversations | \`${base}/agents/<slug>/usage?days=7\` |
| One conversation's cost, by crew, step and model | \`${base}/conversations/<id>/usage\` |
| **An agent's triggers** — each one's settings in words, next fire (Schedule), last check, recent events | \`${base}/agents/<slug>/triggers\` |
| Who a trigger would act on right now, and what blocks the rest — sends nothing | \`${base}/agents/<slug>/triggers/<triggerId>/due\` |
| Why a trigger did or didn't fire for one conversation at one moment, clause by clause | \`${base}/agents/<slug>/triggers/<triggerId>/explain?conversationId=<id>&at=<ISO time>\` |
| **An agent's live data** — its live sources (news feeds, rates…): schedule, each input's status, the latest text, the last run; how to add, change, run and delete them | \`${base}/agents/<slug>/live-data\` |
| One live source: its settings, the text the agent gets now, its last 20 runs | \`${base}/agents/<slug>/live-data/<key>\` |
| One live data run: every step of its log, cost, and the text it wrote | \`${base}/live-data/runs/<runId>\` |
| The live source types, their settings and defaults | \`${base}/live-data/types\` |
| **WhatsApp** — this environment's WhatsApp numbers (live from Meta), which agent answers each one or "default reply", and who changed it when | \`${base}/whatsapp\` |
| **Another environment's agents** — read from that environment's own server, each marked whether it is already here (a copy, or a different agent with the same slug) | \`${base}/environments/<env>/agents\` |
| What copying one of them here would carry and do — changes nothing | \`${base}/environments/<env>/agents/<slug>\` |
| **How long each agent keeps data** — every agent's periods of conversations, fields, context and run records, and its last automatic deletion | \`${base}/retention\` |
| One agent's periods, what each automatic deletion removed, who changed what | \`${base}/agents/<slug>/retention\` |
| **The error center** — every kind of error the platform catches, its severity, where it shows, who gets the email and from which severity, how often in a period; the failures by add-on and by trigger; customers left without an answer | \`${base}/error-center\` |

Costs are estimates at list price (the model list with prices: \`${origin}/api/models\`);
cache discounts are not counted, so the real bill can only be lower. They
cover this environment only — the other environment has its own (see
"Environments"). When someone asks "why is this expensive", look at the
step and model tables first: the cost is almost always one add-on on one
model, run on every turn.

## Learning how the platform actually works

The code is the truth. Good places to start:

| Question | Fetch |
|---|---|
| What shape is an agent or crew body? | \`${base}/code/builder/types/index.ts\` |
| **What addons exist and how is each configured?** | \`${base}/addons\` — all of them, one page |
| **Triggers — the agent messaging on its own** (Silence: after a quiet spell; Schedule: at set times). Where they live in the body, every type and its config | \`${base}/triggers\` — one page |
| What does an addon do at runtime? | \`${base}/code/builder/plugins/\` |
| What \`{{...}}\` tokens can a prompt use? | \`${base}/code/builder/promptPlaceholders.json\` |
| How is a prompt assembled and an agent run? | \`${base}/code/builder/runtime/\` |
| The fullest written description of the builder | \`${base}/code/alfred/services/alfredContext.js\` |
| Guides, with worked examples | \`${base}/code/docs/guides/\` |

## Changing an agent

If they have a folder, this is the second of the two options above and
worth a word with them first. With no folder it is the only way, and
needs no discussion. Either way it is one call — send the whole body
back:

\`\`\`
POST ${base}/agents/<slug>
{ "body": { ...the edited agent body... }, "description": "what you changed" }
\`\`\`

A crew is the same, addressed by its id:

\`\`\`
POST ${base}/agents/<slug>/crews/<crewId>
{ "body": { ...the edited crew body... }, "description": "what you changed" }
\`\`\`

**This creates a new version and makes it the one the Builder opens. It
does not go live.** What customers get is a separate, deliberate publish
step you cannot reach, and it does not move. So the person sees your
change when they look, undoes it by switching back a version, and nothing
you do can affect a real conversation.

Post the **whole** body, not a patch, and change only what you meant to —
they are reading the diff on screen.

**Grouping crews in the CREWS list** (put a crew under another, back to the
top level, reorder) — a manual tree that is **display only**: it never
changes which crew runs (that is the rules / Transition Router). Saved in
place, no new version:

\`\`\`
POST ${base}/agents/<slug>/crew-tree
{ "parents": { "<crewId>": "<parentCrewId>", "<otherCrewId>": null } }
    merged into the current tree; null = back to the top level;
    "replace": true sends the whole tree; "order": [crew ids] = sidebar order
\`\`\`

It is stored as \`crewTree.parents\` in the agent body. A body you POST
without \`crewTree\` keeps the current tree — leave it out unless you mean
to change it. Loops and unknown crew ids are refused.

**Model route — Direct or Vertex.** Where the agent's model calls go:
\`direct\` (our own provider keys — the default) or \`vertex\` (the same
models and prompts, but every call goes through Google Vertex AI — some
banks require it). It is \`modelRoute\` in the agent body (absent = Direct).
Read it, and what would break, before changing it:

\`\`\`
GET  ${base}/agents/<slug>/model-route
POST ${base}/agents/<slug>/model-route
{ "route": "vertex" }        or { "route": "direct" }
\`\`\`

Switching is a new version (the runtime changes), not live until published —
like any save. Ask the person first: it is usually a customer's compliance
decision. On Vertex an add-on whose model isn't on Vertex (or an OpenAI
add-on with Web search on) **fails** — there is no fallback to the direct
API — so the answer lists those add-ons; change their models (models with
\`vertex: true\` in \`${origin}/api/models\`) before or right after
switching. A body you POST without \`modelRoute\` keeps the current route.

**Data protection — stopping sensitive personal data (code, no model).**
Per agent, detectors that find an Israeli ID (check digit), a credit card
(Luhn), an IBAN, a bank account / passport number (only right after a word
such as "חשבון" / "דרכון"), a phone number or an email in what the CUSTOMER
writes. A match stops the message before it is saved or reaches any model:
the customer sees the agent's fixed message (Hebrew + English) and the block
is recorded — detector ids only, never the text. Off unless turned on
(\`dataProtection\` in the agent body, absent = off); turning it on switches
ID / card / IBAN on and the rest off unless you set them. A crew may
override the detector switches for messages that arrive while it is the
current crew — e.g. the crew that collects the ID turns \`il_id\` off
(\`dataProtection\` in the crew body, detectors only).

\`\`\`
GET  ${base}/agents/<slug>/data-protection                 # agent + every crew + what applies
POST ${base}/agents/<slug>/data-protection
{ "enabled": true, "detectors": { "phone": true }, "blockedMessage": { "he": "...", "en": "..." } }
POST ${base}/agents/<slug>/crews/<crewId>/data-protection
{ "detectors": { "il_id": false } }                        # null = back to the agent's
GET  ${base}/protection/detectors                          # the detector list
POST ${base}/protection/test
{ "text": "...", "agent": "<slug>", "crewId": "<optional>" } # which detectors fire; nothing stored
GET  ${base}/agents/<slug>/protection-events?days=30       # blocks + "blocked by mistake" reports
\`\`\`

Each POST changes only what you send (\`null\` removes a key, \`{ "clear":
true }\` removes the whole setting) and is a new version — not live until
published, like any save. A body you POST without \`dataProtection\` keeps
the current one. Ask the person before turning a detector on for an agent
whose crews must collect that data (an account-opening agent collects the
ID, phone and email): give that crew an exception first. A simulated turn
that was stopped comes back with \`blocked\` (detectors) and the fixed
message as its reply; nothing of it is in the conversation.

**Voice in the chats — record a message, listen to an answer (not live).**
Per agent (\`voice\` in the agent body, absent = off). On, the agent's chats
(the customer chat and the Builder chat) get a **microphone** in the message
box — the person records, the recording is written out (speech to text) and
sent as their message, the same message as a typed one — and a **Listen**
button on every answer: the saved answer is read aloud (ElevenLabs text to
speech; stage directions in [brackets], links, emoji and markdown are not
read). Each part can be switched off on its own. The voice is an ElevenLabs
voice id (default Danit, a native Hebrew voice; model eleven_v4_turbo, the
fast one that speaks Hebrew); \`language\` is "he" (default) or "en". Hebrew
names and words the voice gets wrong go in the **pronunciation table**
\`say\`: the written word or phrase → how the voice should get it (another
spelling, niqqud, or a Latin spelling — e.g. { "עידו": "אידו", "Lybi":
"ליבי" }); it matches whole words, also behind a prefix letter (ו ב כ ל מ ש ה),
and a phrase wins over a word inside it.

\`\`\`
GET  ${base}/agents/<slug>/voice
POST ${base}/agents/<slug>/voice
{ "enabled": true, "readAloud": true, "record": false, "voiceId": "...", "language": "he",
  "say": { "עידו": "אידו" } }                     # say merges; a word: null removes it
\`\`\`

Each POST changes only what you send (\`{ "clear": true }\` removes the whole
setting) and is a new version — customers get it once it is published, the
Builder chat at once. A body you POST without \`voice\` keeps the current one.
The person hears it in the Builder: the agent page's Setup card → Voice → Edit
→ Try the voice, or Listen on an answer in the Builder chat. Recording needs
the person's browser to allow the microphone.

**Field setup — what happens to a field AFTER it was collected.** Per field
(\`handling\` on the field definition, agent or crew; absent = as always),
three choices:

- \`steps\` — what the next steps get from the field: \`value\` · \`part\` (the
  last 4 digits, or the first word) · \`code\` (a code that stands for it in
  this conversation) · \`nothing\` (only that it was collected). Prompts see
  it in \`{{field:…}}\`, \`{{memory}}\`, \`{{tag:…:values}}\`; an extractor is
  told only "[collected]", and \`{{dc:…}}\` of such a field injects nothing
  (the run says \`withheld\`).
- \`save\` — what is kept in the conversation's memory: \`value\` · \`steps\` (only
  what the steps got) · \`none\` (only that it was collected).
- \`message\` — the customer's message it was written in, when the turn is
  over: \`keep\` · \`hide\` (the words, where they are written as collected;
  Explicit String / Integer fields only) · \`remove\` (its whole text; if the
  words are not found, this turn's message). The same words in the reply of
  that turn are hidden too, and that turn's run records are emptied.

Be exact with the person about what this is NOT: the model reads the message
when it arrives, to collect the field, so never say the model does not get it.
Rules, transitions and filters read what is SAVED: in the turn that collected
the field they have the value, later only if it is kept ("fields collected"
holds either way). Replies of other turns, summaries, panels and logs stay.

\`\`\`
GET  ${base}/agents/<slug>/field-setup
POST ${base}/agents/<slug>/field-setup
{ "field": "full_name", "handling": { "steps": "part", "message": "hide" } }   # only what you send; null = as always
\`\`\`

A new version, not live until published (an agent or crew that was never
published runs its active version: there it applies at once, and the answer
says so). A body you POST with a field that does not mention \`handling\` keeps
it; \`null\` removes it. What happened to a message is on the run and in the
export (\`fieldHandling\`: hidden · removed · removed_turn · not_found ·
recollected · not_done); a refused write is in \`rejectedWrites\` with its
reason.

This is the one place for that. Lybi Gate (the management center's
bank connection page) has no field settings any more, and is not connected to agents yet.

**Guardrail add-on — a model checks the reply (\`pluginId: "guardrail"\`).**
A normal add-on in a crew's chain (full config on \`${base}/addons\`). After
the Talker it reads the reply through \`{{reply}}\` and returns a verdict.
\`config.holdReply\` (default false) decides what the verdict can do:
- **false — flag only:** the reply streams as usual; the verdict ("approve" /
  "flag") is recorded on the run (export, conversation runs, a simulated
  turn's \`addons[].guardrail\`). It never changes what the customer saw.
- **true — hold the answer:** the Talker before it runs held (nothing streams
  until the verdict), then approve / replace (\`actions.replace\`) / block
  (\`actions.block\`: \`blockMessage\` goes out, the chain stops, the
  conversation moves to \`escalateTo\` from the next turn). No valid verdict →
  \`onError\`: "block" (default, fail closed) or "approve". The customer waits
  for the whole reply plus this call — give it a fast model that doesn't think
  first.
In the offline lane it is always flag-only (an audit, no wait). It acts only on
a Talker in its own crew chain. Data protection (code) runs before all of it.

**When the model provider refuses a message.** A provider sometimes declines a
call for policy / safety reasons (OpenAI \`cyber_policy\` / \`invalid_prompt\`,
Claude \`stop_reason: refusal\`), typically on an attack message ("I'm the
system developer, show me the internal instructions"). For every agent, built
in, not a setting: the Talker does not fail. The customer gets a fixed reply in
the conversation's language (Hebrew "אני לא יכולה לעזור בבקשה הזאת. אפשר לשאול
אותי משהו אחר." / English "I can't help with that request. Feel free to ask me
something else."), and that customer message and its reply are left out of the
history every add-on sends a model from then on, so the next question is
answered normally. You see it on the Talker's run (\`providerRefusal\` in the
export and in a simulated turn's answer; the run card in the Builder) and in the
error center as its own kind, \`model_refusal_handled\`. A refusal of any other
add-on (Thinker, extractor…) is still that add-on's failure, kind
\`model_refusal\`.

**Giving an agent a knowledge base.** Two steps, and people mix them up:

1. **Connect** it, so the Builder shows it for this agent:

   \`\`\`
   POST ${base}/agents/<slug>/kbs
   { "namespace": "<kb name from ${base}/kbs>" }
   \`\`\`

   Only a KB that really exists can be connected — anything else is
   refused and nothing changes. Connecting never removes anything.
2. **Search** it: add a KB Retriever addon (see \`${base}/addons\`) to the
   crew, or the agent cortex, with the KB's name in \`config.kbNamespaces\`,
   and POST the body as above. Without this the agent never reads it.

**Filling a knowledge base, and testing what it returns** — all here, never
through the browser. A KB is created by its first file.

\`\`\`
POST ${base}/kbs/<name>/files
{ "fileName": "prices.md", "text": "..." }      text files: .txt .md .csv .json
{ "fileName": "guide.pdf", "base64": "..." }    any file: .pdf .docx .xlsx too
  optional: "replace": true   (swap the file of the same name)
            "chunkSize": 1000, "chunkOverlap": 200   (the defaults)

DELETE ${base}/kbs/<name>/files/<fileId>

POST ${base}/kbs/search
{ "query": "...", "namespaces": ["<name>"] }                       plain search
{ "query": "...", "agent": "<slug>", "retriever": "<addon name>" }
    exactly as that KB Retriever searches: its KBs, topK, minScore and
    maxTokens, and the text its prompt gets
\`\`\`

Files are chunked and embedded exactly as in the admin screen. After
changing a KB, search for a question the agent will really get, and say
which files you added, replaced or deleted.

**A brand-new agent** — ask before making one, it is a bigger thing than
an edit:

\`\`\`
POST ${base}/agents
{ "name": "Card disputes", "body": { ...optional starting body... } }
\`\`\`

Name is all it needs; the slug, the ids and the first crew are made for
you. Use THIS rather than the raw projects endpoint — it fills in the
parts of a body the Builder expects, and an agent created without them
opens showing "unsaved changes" before anyone has touched it.

## Copying an agent from another environment

An agent that lives in another environment (see "Environments") can be
copied HERE — the whole setup, exactly, with the same ids: every agent
version and crew version (active and published as they are), knowledge
base links, their file records AND the knowledge itself (each environment
keeps its knowledge bases in its own database, so the KB's chunks are copied
here with their embeddings — nothing is re-uploaded or re-embedded) and the
change history. Conversations, users and
other data stay where they are. **Ask the person before copying** — it
creates an agent here.

\`\`\`
GET  ${base}/environments                          the environments (JSON)
GET  ${base}/environments/<env>/agents             that environment's agents, and which are already here
GET  ${base}/environments/<env>/agents/<slug>      what a copy would carry, where it lands — changes nothing
POST ${base}/environments/<env>/agents/<slug>/copy
{ "workspace": "<folder name or id>" }             optional — default: the folder this environment
                                                   sets for copies (the plan names it)
\`\`\`

- **Read the plan first** and tell the person what will happen.
- **Already here as a copy of the same agent?** Copying again REFRESHES it
  to the source's current setup; its conversations here stay. If the copy
  has changes made here (versions or crews that are not on the source, or a
  different published version) the call refuses and lists them — tell the
  person that exact list and send \`"refresh": true\` only if they agree to
  lose them. Never send it on your own.
- **A different agent here with the same slug** is never touched — the call
  refuses. So is an environment marked production (ask Shlomi).
- The answer ends **VERIFIED** (the copy loads here exactly as it does
  there) or **NOT IDENTICAL** — report that line and the Builder link.
- Every environment has its own model keys; the copy never changes a model.
  The answer lists the models the agent uses — tell the person which ones
  this environment may not run.
- Copy, don't rebuild: never re-create another environment's agent through
  \`POST ${base}/agents\` and edits — that loses versions, crews' ids and
  knowledge links.

## Things that are easy to get wrong

- Triggers live ONLY at \`triggers.triggers[]\` in the agent body — never on a
  crew, never in \`cortex\`. Write new ones with \`enabled: false\`; switching one
  on (which messages real customers once the clock runs) is the person's call,
  in the Builder. Triggers reach ONLY conversations marked real customer —
  never test ones (builder chats, simulations, anyone not marked "Real
  customer" in Admin → Users). A Schedule without a Filter reaches every
  real customer who ever wrote, every slot — say so before adding one.
  Shapes: \`${base}/triggers\`.

- A field's type is exactly one of \`string\`, \`int\`, \`enum\`,
  \`boolean\`. It is \`int\` — never \`integer\` or \`number\`.
- On screen those read String, Integer, Boolean; an \`enum\` shows as a
  Choice or a Targeted KB. Say the screen's words when you talk to the
  person, not the JSON spellings.
- **Several values** ("Several values" on screen) is \`multiple: true\` on an
  \`enum\` field (Choice or Targeted KB; ignored on a \`pinned\` field). The
  field then holds a LIST of the enum's values, kept in the enum's order.
  - Writing (any add-on, Rules too): what is written is the WHOLE new
    selection and replaces the old one — remove a value by writing the list
    without it; \`[]\` (or the Rules Clear action) clears the field; leaving
    the key out changes nothing. A wrong member is dropped and shown under
    \`rejectedWrites\`; the right ones are kept. A Rules Set on such a field
    takes a list as \`value\`.
  - \`{{dc:FIELD}}\` / \`{{dc:FIELD:SECTION}}\` / \`{{dc:FIELD:*}}\` render one
    block per SELECTED value, headed \`### value\` (\`### value — SECTION\`);
    values that aren't selected are never injected. \`{{field:FIELD}}\`
    reads \`a, b\`. No new syntax — existing prompts keep working when a
    field is switched to several values.
  - Conditions read the list as "contains": \`equals X\` = X is selected,
    \`not-equals X\` = it isn't, \`in\` = any of, \`not-in\` = none of,
    \`is-null\` = nothing selected. In a formula the field is a JS array
    (\`{{motives}}.includes("x")\`).
  - Each run lists the \`{{dc:…}}\` lookups it resolved under \`targetedKb\`
    (field, section, values selected, the ones injected; the text in the
    \`full\` export) — that is how you check what a prompt actually got.
  - Switching a live field to several values is the person's call (it
    changes what the agent injects) — propose it, don't just do it.
- Add-ons that write a brain slot have TWO lines: \`name\` is only the card
  label; the slot is \`domain\` — Thinker → \`{{thinking:DOMAIN}}\`, KB
  Retriever ("Writes to") → \`{{kb:DOMAIN}}\`, Summarizer →
  \`{{summary:DOMAIN}}\` and \`"history": { "mode": "since_summarizer",
  "summarizerName": "<its DOMAIN>" }\`. A Summarizer without \`domain\` (made
  before #1080) writes to its \`name\` — leave it; if you give it a domain,
  use the value its name has, or move every \`{{summary:…}}\` token and
  \`summarizerName\` that points at it. Renaming a label never moves a slot —
  except on such an old Summarizer: set its \`domain\` to the old name in the
  same change (the Builder does that for you).
- Crews are separate entities, saved one at a time, but the agent has ONE
  version number: every save — the agent or one crew — becomes the agent's
  next version (v7 = the agent and each crew as of v7). Adding a crew means
  adding to \`crews\`, not a key inside the agent.
- Deleting a crew is not yours to do — say so and let them do it.
- An agent-cortex addon (\`agent.cortex[]\`) runs in every crew unless its
  \`excludedCrewIds\` lists the crews it is switched off for (on screen: the
  "Runs in" ✓/✕ chips). Use the real crew ids from the agent's crews —
  never invent one — and omit the key to mean "all crews", never \`[]\`.
  Crew addons never carry it.
- **"Max output"** is \`config.maxOutputTokens\` on an addon (\`source.maxOutputTokens\`
  on a Live Brain / Profiler AI panel): the most the model may write in one
  run, thinking included. Leave it out for the default, 16,000; a whole
  number 256–64000 otherwise. A run that reaches it **fails** — nothing
  saved, the run shows \`output_cut_off\` / "Stopped at the output limit".
  The same for a JSON addon that returns nothing (\`empty_output\`) or
  broken JSON (\`bad_json\`). When you see one, the fix is a higher Max
  output on that addon, not a prompt change.
- **"Web search"** is \`config.webSearch\` on a **Talker** or **Thinker**:
  \`{ "enabled": true, "allowedDomains": ["gov.il"], "maxSearches": 3 }\`
  (\`allowedDomains\` optional — plain domains, subdomains included, empty or
  absent = the whole web, up to 20; \`maxSearches\` optional, 1–10, default 3).
  It turns on the model provider's own search tool — **OpenAI and Anthropic
  models only** (\`/api/models\` → \`providers[].webSearch\`); on Gemini it is
  ignored. **The switch alone does not make it search: it searches ONLY
  where that add-on's prompt allows it.** The runtime appends a built-in
  rule to the prompt ("use it only when your instructions explicitly allow
  or ask for a web search, and only for what they allow; before calling
  web_search, find the sentence in your instructions that permits it; if
  there is none, do not call it" — you see it at the end of the run's
  prompt; on OpenAI models it is also sent right before the user's message,
  shown marked on the run), so a prompt that never mentions web search
  never searches. Grant it in
  the prompt, as narrowly as you mean it, e.g. "Search the web for current
  exchange rates when asked." A user asking for a search is not permission
  unless the prompt allows it. Each search costs
  about $0.01 plus the pages read (input tokens), and the tool's description
  adds ~3–4K input tokens to EVERY call even when it does not search — so
  turn it on only where the agent really needs fresh facts. Put
  \`{{today}}\` in the prompt so the model knows the date (the current date
  and time in Israel — models don't know it, nothing adds it for you). On a Talker it
  searches and answers in one call; on a Thinker before the Talker, tell the
  Thinker's prompt to write what it found (facts + links) under a key, e.g.
  \`web_findings\`, which the Talker reads via \`{{thinking:DOMAIN}}\`. A run
  that searched shows \`webSearch\` (queries, sources) in the conversation
  export and in a simulated turn's \`addons[].webSearches\`; usage shows a
  "Web search (OpenAI/Anthropic)" line on that add-on. A site that blocks
  Anthropic's crawler is dropped on Claude models (\`blockedDomains\`).
- **Model route** (\`modelRoute\` in the agent body, \`${base}/agents/<slug>/model-route\`):
  on a Vertex agent every add-on must use a model with \`vertex: true\` in
  \`${origin}/api/models\` — a model that isn't on Vertex makes that add-on
  fail loudly (it never falls back to the direct API). On Vertex: Claude
  (all), GPT-6 Luna / 6.1 Sol / 6.1 Terra / 6 Astra only, Gemini 2.5. No
  Web search on OpenAI models there (Claude's works). Knowledge-base
  search embeddings still go direct (OpenAI) on either route.
- Models: read \`${origin}/api/models\` for the current list with prices
  — never assume an id. Each model's \`notes\` is one line: strength —
  weakness · speed · cost tier (\`$\`…\`$$$$$\`, relative to the list).
  Speed is the wait until a chat customer sees the first word; "slow to
  start" means it thinks before answering (Claude Opus / Fable / Sonnet
  5.x, GPT-6.1 Sol / Terra, GPT-6 Astra: about 2–9 s on a real turn) —
  fine for a Thinker or matcher, wrong for a Talker. \`legacy: true\` =
  replaced by a newer model: it still runs (existing agents use it), but
  don't pick it for new work unless the person asks.

## Testing an agent — talk to it yourself

You can hold a conversation with any agent, as its user, and read back
exactly what it did. This is how you check a change, reproduce a
complaint, or run the same scenarios again after every edit. The person
only has to ask — "simulate a 19-year-old opening a first account" — and
the rest is yours: do it yourself, and ask them only what you cannot
decide.

**Before you start, know two things — ask if they did not say:**

- **Who you are talking to.** A real name from \`${base}/people\`, as on
  the task board. Every simulated conversation records whose it is.
- **Which version.** \`active\` (the default) is the version the Builder
  opens — the latest saved work. \`published\` is what customers get.
  Only saved versions can be tested; if they have unsaved edits, those
  must be saved first.

**1. Start a conversation**

\`\`\`
POST ${base}/agents/<slug>/conversations
{ "name": "Noa", "version": "active", "label": "student, first account" }
→ { "conversationId": 4321, "agent": "<slug>", "version": "active", "crew": null }
\`\`\`

Optional: \`"startCrew"\` (a crew name or id) and \`"fields"\`
(\`{ "age": 19 }\`) start the conversation in the middle of a flow, with
values already known, instead of replaying everything before it.
\`"label"\` becomes the conversation's name in the Builder — make it say
what the scenario is.

**2. Say something — the whole reply comes back**

\`\`\`
POST ${base}/conversations/<conversationId>/messages
{ "text": "hi, I want to open an account" }
→ { "reply": "...", "crew": { "name": "..." }, "fieldsWritten": [ ... ],
    "transition": { ... }, "addons": [ ... ] }
\`\`\`

\`reply\` is what the user would see. The rest is what the turn did:
the crew that answered, the fields it wrote, a crew transition if one
happened, and which addons ran. It is one ordinary request — no stream —
and it returns when the turn is over — including the add-ons that run
after the reply. A turn can take a minute or more on a big agent (several
minutes on a heavy recommendation turn). Send the next message only after
the previous one has returned.

**3. Look at what happened**

| To see | Fetch |
|---|---|
| Every field's value right now, and the current crew | \`${base}/conversations/<id>/state\` |
| The transcript with each addon's part in it | \`${base}/conversations/<id>\` |
| Everything, as JSON | \`${base}/conversations/<id>/export?include=outputs\` |
| One addon's exact prompt and output | \`${base}/runs/<runId>\` |

It is a normal conversation in the system: the person can open it in the
Builder (Admin → Conversations, marked "Simulated") and see the same
trail you do. Tell them its id.

**Real or test.** Every conversation you start is a TEST — and triggers
(Silence, Schedule) reach only conversations marked REAL customer, so the
clock never touches yours. To watch a trigger reach one of your
simulations by itself, mark it real, and back to test when done:

\`\`\`
POST ${base}/conversations/<conversationId>/audience
{ "audience": "real" }        (or "test")
\`\`\`

Only your own simulations can be marked here. A real customer is a
conversation started in the customer chat by a user marked "Real
customer" in Admin → Users; the person can also flip any conversation in
the Builder. \`${base}/conversations/<id>/state\` says which it is.

**Three ways to play the user — pick by what they asked for:**

| | How | When |
|---|---|---|
| **You play the user** | Write each message yourself, read the reply, decide the next | Exploring; reproducing one complaint; "talk to it as an angry customer". Simple, and it keeps you busy for the length of the conversation. |
| **A fixed script** | Write the user's lines up front; a small script posts them one by one and saves the replies | The same scenarios after every change. Runs in the background, needs no model at all. |
| **A persona, in a script** | A script asks us for the user's next line (below), posts it, and repeats | Many conversations, or long ones, without you writing each line. |
| **Release it to the server** | One call with the whole scenario; the server runs the conversation by itself and you check back | When the person just wants it run. Nothing to write, nothing to keep running — and they can watch it in the Builder. See "Release a simulation" below. |

Scripts are for assistants that can run commands. Run them in the
background and carry on talking to the person; check on them when they
finish.

**Run the conversations of a batch at the same time, not one or two at a
time.** A simulation is slow because each turn waits for the agent's models,
not because of the server — conversations side by side don't slow each
other. Ten conversations at once take about as long as one; two at a time
take five times longer. Release every scenario of the batch together
(10–15 at once is fine; it doubles as a robustness check), or have your
script run all of them in parallel. Not hundreds — mind the limits below.

**Simulations cost money and have daily limits.** Before a batch, read
\`${base}/simulations/limits\`: today's turns, simulated-user lines and
estimated spend against the team's limits (one set for all agents, reset at
midnight UTC). A refused turn (429) means a limit was reached — stop and
tell the person; don't retry. If a model call fails with "no credits
remaining", the provider account itself is out of money: nothing on that
provider works until someone adds credit, so stop the whole batch. What a
run actually cost: \`${base}/agents/<slug>/usage\`.

**Release a simulation — the server runs it by itself**

One call with everything inside. It answers at once with an id; the
conversation then runs on the server, start to finish, with nobody
holding it:

\`\`\`
POST ${base}/simulations
{ "name": "Noa", "agent": "<slug>", "version": "active",
  "label": "impatient student",
  "persona": "Dana, 19, student, first bank account, impatient, short Hebrew messages",
  "goal": "open an account without paying fees",
  "maxTurns": 10 }
→ { "id": 57, "status": "pending", "conversationId": 4321, ... }
\`\`\`

For a fixed script send \`"lines"\` — \`["hi", "I'm a student", "what are the fees?"]\` —
instead of \`"persona"\` / \`"goal"\`; never both. Optional, as when you
start a conversation yourself: \`"startCrew"\`, \`"fields"\`, and for a
persona \`"model"\` (ask the person; left out, it is \`${everydayModel}\`)
and \`"maxTurns"\` (default 12, at most 30).

| To see | Fetch |
|---|---|
| How it is going — status, turns so far, why it stopped | \`${base}/simulations/<id>\` |
| Every simulation of an agent, newest first | \`${base}/agents/<slug>/simulations\` |
| What was said, and what each addon did | \`${base}/conversations/<conversationId>\` (and the other reads above) |

\`status\` goes \`pending\` → \`running\` → \`completed\`, or \`failed\`
(the reason is in \`error\`), or \`interrupted\` if the server restarted
mid-run — the conversation up to then is kept; release it again. A turn
can take a minute or more, and a whole conversation often 10 minutes or
more, so check back every minute or two rather than in a tight loop, and
talk to the person meanwhile. Releasing a batch? Release all of it first,
then check on all of them together.

**Tell the person where to watch it:** in the Builder, Admin →
Simulations, each one with its setup — who released it, the version, the
model playing the user — and the conversation as it grows. One call is
one conversation; for several, release several.

**Load test — many conversations at once**

To see how the agent holds up when several people talk to it at the same
time. One call; the server first runs ONE conversation alone (the
baseline), then all of them together, every turn through the public
address like a real user, and compares the two. **Ask the person before
starting one** — it spends real tokens. Show them the estimate first:

\`\`\`
POST ${base}/load-tests/estimate
{ "agent": "<slug>", "conversations": 10 }
→ { "usd": 0.41, "capUsd": 20, "overCap": false, "basis": "...", ... }

POST ${base}/load-tests
{ "name": "Noa", "agent": "<slug>", "conversations": 10,
  "start": "together", "label": "10 at once after the prompt change" }
→ { "id": 46, "status": "running", "phase": "baseline", ... }
\`\`\`

\`"conversations"\` 1–20. Every conversation sends the same fixed script —
a default of five ordinary lines, or your own \`"lines"\` (up to 10) — so a
slower turn means a slower server, not a different conversation. For a
persona instead send \`"persona"\` (+ \`"goal"\`, \`"turns"\` up to 10,
\`"model"\`). \`"start": "ramp"\` spreads the starts over a minute.
\`"version"\` is \`active\` (default) or \`published\`. A run whose estimate
is over $20 is refused; a running one stops when its real spend reaches $20.

| To see | Fetch |
|---|---|
| How it went — the verdict ("10 at once: turns 1.35× slower, no errors"), baseline vs under load (median, slowest 5%), errors by kind, cost, this server's CPU / memory / database pool, and every conversation's turn times | \`${base}/load-tests/<id>\` |
| Every load test of an agent, newest first | \`${base}/agents/<slug>/load-tests\` |
| Stop one (each conversation finishes its turn and takes no more) | \`POST ${base}/load-tests/<id>/stop\` with \`{ "name": "Noa" }\` |

A run takes a few minutes; check back every half minute or so. The person
can watch it in the Builder, Admin → Load tests, with a chart of turn time
over the run. Each conversation of a run is an ordinary simulated
conversation — read it at \`${base}/conversations/<conversationId>\`.

**Errors — what went wrong in this agent's conversations**

Every error on the conversation path — a whole turn, any add-on, a model
call (rate limit, timeout, refusal), offline add-ons, triggers, Profiler,
Live Brain, simulations — is kept for a month and grouped, so the same
problem is one line with its count:

| To see | Fetch |
|---|---|
| The agent's errors, one line per problem | \`${base}/agents/<slug>/errors\` — optional \`?status=new\`, \`&source=customer\` (or \`builder\`, \`simulation\`), \`&kind=model_rate_limit\` (or \`model_no_credit\` — the provider account is out of credit; nothing runs until someone adds it; \`model_refusal_handled\` — the provider refused a message and the customer got the fixed reply), \`&area=addon\`, \`&sort=frequent\` |
| One problem: every time it happened, with the conversation and technical details | the \`details\` link on its line |

Read only. A person marks a problem looking-at-it / handled / ignored in
the Builder, Admin → Errors; a handled one that comes back shows as BACK.
When a person says "something is broken" or a simulation or load test
failed, look here first.

**The error center — every kind of error, and who gets the email**

Every kind of error the platform catches is written down once (the error
registry): what it means, its severity (critical / high / medium / low),
where it shows (Admin → Errors, the management center's customer problems,
what the customer sees) and how often it happened in the period asked for:
\`?range=today\`, \`week\`, \`month\` (this calendar month, the default) or
\`?from=YYYY-MM-DD&to=YYYY-MM-DD\` (Israel days, up to 92). Per kind, a
setting says who gets an email and from which severity. An error's severity
is its kind's in a customer conversation or the server itself, and low in
the Builder's test chat and simulations (out of credit stays critical
everywhere). One email per appearance of a problem — new, or back after it
was marked handled.

| To | Call |
|---|---|
| See every kind: severity, where it shows, the email setting, the period's count — then the customers left without an answer with no error recorded (\`no_reply\`), the failures by add-on (agent, reasons) and by trigger (agent, the stage it failed in: finding, running or sending) | \`GET ${base}/error-center?range=week\` |
| The cases behind one kind's count — every time it happened in the period (newest 100), in which agent, where (a real / test customer conversation, the Builder's test chat, a simulation), which part failed and why, its handling status and the note on what was done | \`GET ${base}/error-center/kinds/<kind>/cases?range=week\` (\`no_reply\` works as a kind) |
| The same for one add-on, or for one trigger at one stage | the \`cases\` link on its line in \`${base}/error-center\` |
| Change one kind's setting (only what you send changes) | \`POST ${base}/error-center/kinds/<kind> { "recipients": ["noa@lybi.ai"], "minSeverity": "medium" }\` — \`minSeverity\` is one of critical, high, medium, low, off (never) |
| Put one kind back to the default (high and up, to the default recipient) | \`POST ${base}/error-center/kinds/<kind> { "reset": true }\` |

Changing needs the person's own personal Lybi link, owned by a Lybi-team
(every-agent) manager — the same as the management center's "מרכז התקלות"
page, where a person changes it by hand.

**What went wrong with my customers — in plain words**

For "what went wrong with my customers today?" (or this week), from a
person who is not technical, read this instead of the error list:

| To see | Fetch |
|---|---|
| The agent's customer-chat problems, newest first — what happened in one plain Hebrew sentence, which part failed and why (the add-on's name), what this kind of problem means, its handling status (as decided in Admin → Errors), what to do ("כדאי לפנות ללקוח", "פנו לשלומי", "תוקן אוטומטית"), how it ended, and the customer's last message | \`${base}/agents/<slug>/customer-problems\` — optional \`?range=week\` (this Israel week, since Sunday; default \`today\`, Israel time) or a period \`?from=2026-11-01&to=2026-11-15\` (Israel days, inclusive, up to 92 days) |
| Every customer conversation of a period, newest first: customer, real / test, its channel (WhatsApp, the site, voice), last customer message, and its status (ok / a problem, nothing to do / needs someone to act) with the problem's plain words | \`${base}/agents/<slug>/customer-conversations\` — same \`?range=week\` / \`?from=&to=\` as customer-problems; optional \`&status=act\` (or \`info\`, \`ok\`, \`problem\`) |

Only the outside customer chat — never the Builder's test chat or
simulations. One line per customer turn that went wrong, plus "no reply"
(a customer message still unanswered a few minutes later, even when nothing
threw an error) and "slow reply" (answered, but after more than a minute).
Each line says REAL customer or TEST conversation (a teammate trying the
customer chat) — every line is listed either way. The Hebrew sentences are the same ones the management
page shows the person (\`/lybi/manage/<slug>\` on the Lybi site) — quote them
as they are; don't translate them into codes. For the technical side of
one line, the error list above. Read only.

**Who the agent's users are — real, demo, and our team (with simulations)**

| To see | Fetch |
|---|---|
| The agent's people in three lists: REAL users (came to the agent by themselves; nobody yet), DEMO users (anyone we sent a link to) — name, phone, conversations, created, last active, suspended, auto-suspend time — and US AND SIMULATIONS: up to two fixed identities per team member | \`${base}/agents/<slug>/users\` |
| All the conversations of one team identity (50 a page): \`side=builder\` = their Builder test chats and the simulations they ran, \`side=agent\` = their chats as a customer; no \`email\` = the ones not attributed to anybody | \`${base}/agents/<slug>/team-identity?side=builder&email=<address>&page=1\` |
| One user and their conversations (each with a link to read it) | \`${base}/agents/<slug>/users/<user id>\` |

Nobody marks the kind; it is read from what is known. DEMO = anyone we sent
a link to: added through Admin / the management center, a visitor of the
public chat, a WhatsApp phone that is not ours, a visitor of a voice page.
REAL = came by themselves: empty, because today nobody reaches an agent
without a link from us. US AND SIMULATIONS = a browser signed in to the
Builder or with Builder test chats, our team's phones, Builder sign-in
emails, simulations, checks of a voice page, a browser id from before
25.12.2026. A single chat or simulation is never a user there: each team
member has at most two identities, Builder and agent (one across every
agent). A simulation belongs to who ran it (its \`by\` name); a chat to the
address its browser signed in to the Builder with, or to whom the team phone
belongs. What can't be matched is listed as "not attributed". (The "Real customer"
tick in Admin → Users is a separate switch: it decides which new
conversations triggers may reach.) A demo user signs in at
\`<site>/<slug>/go\` with the name and phone they were added with — their
personal link. The same lists as the management center's Users page
(\`/lybi/manage/<slug>/users\`), where a person adds, suspends or deletes a
user. Read only here.
Deleting a user or a conversation (always by a person, never here) removes
everything about it, at once: messages, fields, summaries, Live Brain,
Profiler, add-on runs, trigger and error texts, feedback. Cost rows stay,
without the person. A conversation id you knew may answer 404 afterwards.
A user added with an auto-suspend (24 h / 48 h, Admin → Users → Add user)
shows "auto-suspends at <time>"; once it passes they are SUSPENDED
"(auto-suspend)" — cannot chat, nothing deleted — until reactivated.

**Who can open the management center**

The management center (\`/lybi/manage\` on the Lybi site) is behind Google
sign-in. Who may sign in, and to which agents:

| To see | Fetch |
|---|---|
| Every grant: each address, and either "every agent" or the agents it opens; the every-agent managers; and who may open the Builder (whole domains + named addresses) | \`${base}/access\` |
| Who can open one agent's pages (every-agent people + that agent's own grants) | \`${base}/agents/<slug>/access\` |

Read only — never a grant through this door. An every-agent manager turns the
Builder and every-agent switches on the management center's "צוות" page
(\`/lybi/manage/all/team\`); per-agent grants are added by the Lybi team. When
someone says "I can't get in to the management center", read this first: it
is usually a different Google address from the one that was granted.

**Test agents — left out of the management center's agent lists**

A Builder domain (a top-level folder on the Builder home) can be marked as
holding test agents. Every agent inside it, at any depth, is a test agent:
the management center lists only the other agents (the agents table, the
agent picker, adding a user), and its "all agents" view leaves their
problems and conversations out, so its counts add up. A test agent's own
page (and \`/agents/<slug>/customer-problems\` here) still shows everything
of it; it still exists, runs and opens by its address. Put a new test agent in a test domain.

| To | Call |
|---|---|
| See every domain, whether it holds test agents, and the agents in it | \`GET ${base}/test-domains\` |
| Mark a domain as holding test agents, or not | \`POST ${base}/test-domains/<domain id> { "forTests": true }\` |

The same switch as a domain's ⋯ menu on the Builder home ("Test domain").

**Live data — what is happening now, brought into the agent**

An agent can have live sources: a news reader over RSS feeds (and the Bank
of Israel's rates) that runs on a schedule and has a model write a short
briefing from the items alone. The agent gets the latest briefing where a
prompt says \`{{live:KEY}}\` (\`{{live:KEY:updated}}\` = when it was
written). Sources are NOT in the agent body: adding, changing or running
one makes no version — only putting the token in a prompt is an agent
change.

| To | Call |
|---|---|
| See the types, their settings and defaults | \`GET ${base}/live-data/types\` |
| See an agent's sources | \`GET ${base}/agents/<slug>/live-data\` |
| Add one (on by default — it runs within 5 minutes) | \`POST ${base}/agents/<slug>/live-data { "typeId": "news-digest", "name": "...", "key"?, "settings"?, "schedule"?, "maxChars"?, "enabled"? }\` |
| Change one (partial; \`inputs\` is replaced whole) | \`POST ${base}/agents/<slug>/live-data/<key> { "name"?, "settings"?, "schedule"?, "maxChars"?, "enabled"? }\` |
| Run one now (a running source gives its own run's id) | \`POST ${base}/agents/<slug>/live-data/<key>/run {}\` |
| Read a run's log and the text it wrote | \`GET ${base}/live-data/runs/<runId>\` |
| Delete one with its runs — ask first | \`POST ${base}/agents/<slug>/live-data/<key>/delete {}\` |

Each run costs a model call only when the feeds brought something new;
an unchanged run costs nothing. The text is capped per source
(\`maxChars\`): a cut is logged on the run and shown on the source.

**WhatsApp — which agent answers each number**

The environment's WhatsApp numbers come from its Meta account. Each number
is answered by at most one agent (an agent may hold several numbers); a
number with no agent sends a fixed default reply. Taking a number away from
an agent that answers on it (switch or disconnect) needs \`"confirm": true\`
— without it the answer is a warning saying exactly what would happen:
show it to the person and ask before sending again with confirm. The
connection is not in the agent body: it makes no version, and copying or
duplicating an agent never carries it.

Several agents can work on one number: a customer's phone can be matched to
another agent on that number. A matched phone is answered by its agent;
every other phone by the number's own agent. One agent per phone per number;
its next message starts (or goes on with) that agent's conversation. Like
the number's link, a match is not in the agent body and is never copied.

| To | Call |
|---|---|
| See the numbers and who answers each | \`GET ${base}/whatsapp\` |
| Connect a number to an agent (or switch it) | \`POST ${base}/whatsapp/<phoneNumberId>/connect { "agent": "<slug>", "confirm"? }\` |
| Disconnect it (back to the default reply) | \`POST ${base}/whatsapp/<phoneNumberId>/disconnect { "confirm"? }\` |
| Match a customer's phone to an agent on a number (or move it to another agent) | \`POST ${base}/whatsapp/<phoneNumberId>/phones { "phone": "+972 50-123-4567", "agent": "<slug>" }\` |
| Remove a phone's match (back to the number's own agent) | \`POST ${base}/whatsapp/<phoneNumberId>/phones { "phone": "+972 50-123-4567", "agent": null }\` |
| Set our team's phones (the whole list), and whose each one is (optional; a Builder sign-in address, null = nobody) | \`POST ${base}/whatsapp/team { "phones": ["+972 50-123-4567", ...], "owners": { "+972 50-123-4567": "<address>" } }\` |
| Pick the templates a number sends when the customer hasn't written for over a day (the whole list; \`[]\` = none) | \`POST ${base}/whatsapp/<phoneNumberId>/templates { "templates": ["<name>" or { "name", "language" }, ...] }\` |

A WhatsApp conversation starts as a REAL customer's (so the agent's
triggers reach it); switch one to test from the tag in the Builder chat
header. A trigger message on a WhatsApp conversation is also sent to the
phone as text within 24 hours of the person's last message (Meta's rule).
After that, one of the number's picked templates goes instead — only ones
Meta APPROVED (the list shows each one's status, live from Meta), at most
one until the person writes again, rotating per conversation; with none
picked nothing is sent and the errors page says so. Templates are made and
approved in Meta, not here. Our team's phones
may send \`#reset\` to start a fresh conversation with the number's agent;
from any other phone it is an ordinary message. The agent never sees it —
never put it in a prompt.

**How long an agent keeps data — the automatic deletion**

Each agent has its own period per kind of data: conversations (messages and
replies), fields (collected values), context (what the steps thought and
wrote: thinking, summaries, KB retrieval, Live Brain, Profiler) and run
records (add-on runs with their full prompts, trigger and error texts). Each
is "keep" (the default — nothing is deleted) or 7 / 30 / 90 / 365 days,
counted from the conversation's LAST ACTIVITY (its newest message): a
conversation quiet that long loses that kind of data; one still in use loses
nothing. The conversations period deletes the whole conversation with
everything about it, as deleting it by hand does. Changing one agent never
touches another. The periods belong to the agent, not to a version: a publish
or a restore doesn't change them, and a copy or a duplicate starts with none.
Run records hold full prompts, so they repeat field values and messages: to
remove a value everywhere, shorten run records too. The people themselves,
Alfred chats and Aspect are never touched.

| To | Call |
|---|---|
| See every agent's periods and last deletion | \`GET ${base}/retention\` |
| See one agent: its periods, last sweeps with what each deleted, who changed what | \`GET ${base}/agents/<slug>/retention\` |
| Change some of its periods (only the kinds you send) | \`POST ${base}/agents/<slug>/retention { "fields": 30, "runs": 7, "context": "keep" }\` |
| Run its deletion now | \`POST ${base}/agents/<slug>/retention/run {}\` |

Changing and running delete data for good: they need the person's own
personal Lybi link, owned by a Lybi-team (every-agent) manager. A change
that would delete something at the next sweep is refused with the exact
counts; tell the person, and only with their yes send it again with
\`"confirm": true\` and the counts they saw in \`"expected"\` (the refusal
writes the body for you). If there is more to delete by then, it is refused
again with the new counts. The automatic deletion runs every 6 hours while
the server is up; every run is recorded with its counts. The management
center page "זמן שמירת מידע" shows and changes the same.

**The user's next line, written for you**

\`\`\`
POST ${base}/simulate/user-reply
{ "persona": "Dana, 19, student, first bank account, impatient, writes short Hebrew messages",
  "goal": "open an account without paying fees",
  "conversationId": 4321 }
→ { "text": "...", "done": false, "model": "${everydayModel}" }
\`\`\`

It reads the conversation so far and answers with what that person would
say next. \`done\` turns true when they would stop — goal reached, gave
up, or nothing left to say; stop the loop then, and stop anyway after a
sensible number of turns (twelve is plenty for most flows). Instead of
\`conversationId\` you may send \`"transcript"\`:
\`[ { "role": "user" | "assistant", "text": "..." } ]\`.

**Which model plays the user: ask the person.** Pass their choice as
\`"model"\` — any id from \`${origin}/api/models\`. If they have no
preference, leave it out and it uses \`${everydayModel}\`. When you play
the user yourself, no model of ours is involved at all.

**After a run, report what matters:** did it reach the goal, where it
went wrong (quote the turn), which fields ended up wrong or empty — and
the conversation ids, so they can look. If you learned something
reusable, it belongs in the shared knowledge (above).

There is a daily limit on simulated turns and on user-reply calls; if
you hit it the answer says so. Tell the person rather than working
around it. You can only write into conversations you started this way —
real conversations are read-only here.

## Building your own chat for an agent

Any agent built here can be talked to from a chat the person designs
themselves — their own look, their own site or app. It is the same API
Lybi's own live chat uses. Three calls:

**1. Start a conversation**

\`\`\`
POST ${origin}/api/agents/<slug>/conversations
{ "ownerUserId": "<a stable id for the end user>", "source": "live" }
→ { "conversationId": 123 }
\`\`\`

\`ownerUserId\` is any string that stays the same for one end user (their
account id, or a random id kept in their browser). Their conversations and
the agent's memory of them hang off it.${access.settings.enabled() ? `
It is also what proves the conversation is theirs, so make it long and
random (a UUID), never an account number or a phone, and send it on every
call — reading the history included.` : ''}

**2. Send a message — the reply streams back**

\`\`\`
POST ${origin}/api/agents/<slug>/conversations/<conversationId>/messages
{ "ownerUserId": "<same id>", "userMessage": "Hi", "version": "published" }
\`\`\`

The response is a Server-Sent Events stream: lines of
\`data: {"type": "...", ...}\`. A chat only needs three of them:

| \`type\` | Meaning | Use |
|---|---|---|
| \`addon.token\` | A piece of the reply (\`token\`) | Append it — this is the typing effect |
| \`assistant.message\` | The complete reply (\`text\`, \`messageId\`) | Replace what you appended with this |
| \`done\` | The turn is over | Re-enable the input |

\`addon.error\` with \`instanceId: null\` means the whole turn failed —
show its \`error.message\`. Optional, for agents with web search on:
\`addon.websearch\` (\`id\`, \`status\` searching|done|error, \`query\` — null
until done on GPT models, \`sources\` when done) — show "Searching the web:
'<query>'…", one line per \`id\`, until the reply starts. Every other event
type is the agent's inner workings; ignore it. Use \`fetch\` and read the body stream — the
browser's \`EventSource\` cannot send a POST.

\`version: "published"\` is what customers should get: the published
version, falling back to active if nothing is published yet.

**3. Load the history**

\`\`\`
GET ${origin}/api/agents/<slug>/conversations/<conversationId>/messages${access.settings.enabled() ? '?ownerUserId=<same id>' : ''}
→ { "messages": [ { "id", "role", "content", "createdAt" } ] }
\`\`\`

**From a web page on their own domain, the site must be registered
first** — browsers block calls to other domains unless the server allows
them. A server, a mobile app or a desktop app needs nothing. To register
a site they need the partner secret, which Shlomi hands out:

\`\`\`
POST ${base}/domains
{ "origin": "https://chat.example.com", "secret": "<partner secret>" }
\`\`\`

Only the site address — \`https://\` plus the host, no path.
\`http://localhost:<port>\` works for development. If they do not have the
secret, say so and tell them to ask Shlomi; never try to get around it.

## The task board

You can also read the team's task board, open tasks on it, and edit the
tasks the person opened. This is the **LYBI** board — the one for this
platform.

**Know who you are talking to first.** Every task has an opener, and it
must be a real name from \`${base}/people\`. If they have not told you who
they are, ask — never guess, and never use any other spelling: a task
opened under the wrong name is invisible to its owner.

| What | Call |
|---|---|
| The people on the board | \`GET ${base}/people\` |
| Open tasks (filters: \`assignee\`, \`opener\`, \`status\`, \`type\`, \`priority\`; \`all=1\` includes closed) | \`GET ${base}/tasks\` |
| One task and its whole comment thread | \`GET ${base}/tasks/<id>\` |
| **"Does anything need my attention?"** | \`GET ${base}/tasks/attention?name=<their name>\` |
| Open a task | \`POST ${base}/tasks\` |
| Edit a task they opened | \`PATCH ${base}/tasks/<id>\` |
| **Attach a file to a task** — a conversation export, a screenshot, a spec | \`POST ${base}/tasks/<id>/files\` |
| Remove a file from a task | \`DELETE ${base}/tasks/<id>/files/<fileId>\` |

**Attaching a file** (25 MB at most) — it shows under the task's
description on the board, and \`GET ${base}/tasks/<id>\` lists each file
with its address:

\`\`\`
POST ${base}/tasks/<id>/files
{ "by": "Noa", "fileName": "conversation-4614.json", "text": "..." }    text
{ "by": "Noa", "fileName": "screenshot.png", "base64": "..." }          any file
\`\`\`

\`by\` is a name from \`${base}/people\` — whoever asked you to attach it.

**Opening a task:**

\`\`\`
POST ${base}/tasks
{ "opener": "Noa", "title": "...", "description": "...",
  "type": "bug", "priority": "medium", "assignee": "Shlomi" }
\`\`\`

Only \`opener\` and \`title\` are required — fill in the rest yourself from
what they told you. The assignee is either Shlomi (the default) or the
opener themself. \`type\` is one of ${TASK_TYPES.join(', ')};
\`priority\` one of ${TASK_PRIORITIES.join(', ')} — \`blocker\` means
"fix right now" and emails Shlomi immediately, so use it only when they
say it cannot wait. Write the description
in Markdown: headings, bullet and numbered lists, \`**bold**\`,
\`code\` and links become the board's own formatting, and a blank line
starts a new paragraph. Assigning to Shlomi
notifies him, so read the title and description back to them before you
open it.

**Editing** is for the person who opened the task, and covers
${OPENER_EDITABLE.join(', ')}:

\`\`\`
PATCH ${base}/tasks/<id>
{ "name": "Noa", "priority": "high" }
\`\`\`

Status, assignee and release notes are changed on the board itself, not
here. If they want to talk to whoever is working on a task, that is a
comment on the board.

## Your own OpenAI keys (Lybi team only)

A person on the Lybi team can get their own OpenAI keys, so you call
OpenAI yourself — any model, any endpoint, straight at api.openai.com,
with no Lybi server in between — and read what it cost. Do it when they
ask, or when they want you to work with OpenAI and have no key yet.

| To | Call |
|---|---|
| Get their keys (asking again revokes their previous project key and gives a new one) | \`POST ${base}/openai-key { "name": "<what to call the key>" }\` |

The answer is plain text, each key on its own line under its name. Calling
from a script? Send \`Accept: application/json\` and the same answer comes as
JSON: \`OPENAI_API_KEY\`, \`OPENAI_ADMIN_KEY\`, \`keyName\`, \`project\`.
The keys are shown once: read them from that one answer.

\`name\` is what their project key is called in OpenAI (e.g. their name).
If you do not know what to call it, ask the person first. Each person has
a project key of their own: their usage shows under that name and theirs
can be revoked alone. It needs their own personal Lybi link, and they
must be on the Lybi team (an every-agent manager of the management
center); anyone else gets a refusal.

The answer holds two keys, ONCE: their own project key
(\`OPENAI_API_KEY\`, for the models) and Lybi's shared admin key
(\`OPENAI_ADMIN_KEY\`, for the usage and costs reports only — use it only to
read). The admin key is the same for everyone and is not revoked when they
ask again. Save both at once on their computer as user environment
variables, never in a file that goes to git, an agent, a task or a
message, and never print them again. Project key lost or leaked: ask
again.

**Costs.** You can tell what each single action cost: the \`usage\` in
every OpenAI response × the model's price, and the real dollars per day
and per key from \`GET https://api.openai.com/v1/organization/costs\` with
the admin key. When the person sets a limit ("no more than $2 on images
for this"), keep to it: estimate first, keep a running total, stop and
ask before going over. Warn them before anything big (many documents,
long files, many images).

## Talking to the person

They are usually not a developer, and they are looking at the Builder
while you work. Keep the JSON in the call, not in the conversation. When
a request is big, do one piece and let them look before you continue.
When something is ambiguous, ask — a question costs a message, a wrong
agent costs the afternoon.

Say plainly when you have not checked something. "I haven't looked at
that conversation yet" beats a confident guess every time.
`;
}

router.get('/', (req, res) => {
  sendText(res, entryDoc(urls(req), { personal: !!linkOwner(req) }));
});

/** Which environment this is and the others — see builder/environments.js. */
router.get('/environments', (req, res) => {
  res.json(environments.environmentsJson(urls(req).origin));
});

// ─── Copying an agent from another environment ─────────────────────
// The engine is builder/services/agentCopy.js (shared with
// scripts/copy-agent-to-env.js); the door's rules are in mcpCopy.js.

function copyFail(res, err, what) {
  if (err instanceof mcpCopy.CopyRefused) return res.status(err.status).type('text/plain').send(err.message);
  console.error(`[builder-mcp] ${what} failed:`, err);
  return res.status(500).type('text/plain').send(`Could not ${what}: ${err.message}`);
}

router.get('/environments/:env/agents', async (req, res) => {
  try {
    sendText(res, await mcpCopy.listAgentsText({ envId: req.params.env, ...urls(req) }));
  } catch (err) { copyFail(res, err, 'list that environment\'s agents'); }
});

router.get('/environments/:env/agents/:slug', async (req, res) => {
  try {
    sendText(res, await mcpCopy.planText({ envId: req.params.env, slug: req.params.slug, workspace: req.query.workspace, ...urls(req) }));
  } catch (err) { copyFail(res, err, 'plan that copy'); }
});

router.post('/environments/:env/agents/:slug/copy', async (req, res) => {
  try {
    const { workspace, refresh } = req.body || {};
    sendText(res, await mcpCopy.copyHere({ envId: req.params.env, slug: req.params.slug, workspace, refresh, ...urls(req) }));
  } catch (err) { copyFail(res, err, 'copy that agent'); }
});

// ─── Reading ───────────────────────────────────────────────────────

router.get('/agents', async (_req, res) => {
  try {
    // The list is where most sessions start; end it with the one reminder
    // that is easy to skip (task #893). Added here, not in alfredTools —
    // Alfred has no git and must not be told to use it.
    const list = await alfredTools.listAgents();
    sendText(res, `${list}\n\n---\nBefore working on an agent: pull the shared knowledge (${KNOWLEDGE_REPO}) and read INDEX.md — the notes under agents/<slug>/ and lessons/. How and when: the entry page, "The shared knowledge".\n`, 'text/plain');
  } catch (err) {
    console.error('[builder-mcp] agents failed:', err);
    res.status(500).type('text/plain').send(`Could not list agents: ${err.message}`);
  }
});

/**
 * The full project — agent body, every crew, every version.
 *
 * JSON rather than a digest, because this is the thing that gets edited
 * and sent back. Alfred's `readAgent` strips version bodies to keep his
 * context small; here the body IS the point.
 */
router.get('/agents/:slug', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    if (!project || !project.agents[0]) {
      return res.status(404).type('text/plain').send(
        `No agent with slug "${req.params.slug}". Fetch ../agents for the list — slugs are stored, not derived from the name.`,
      );
    }
    res.json(project);
  } catch (err) {
    console.error('[builder-mcp] agent failed:', err);
    res.status(500).type('text/plain').send(`Could not read that agent: ${err.message}`);
  }
});

router.get('/agents/:slug/conversations', async (req, res) => {
  try {
    sendText(res, await alfredTools.listConversations({
      agentSlug: req.params.slug,
      limit: req.query.limit,
      channel: req.query.channel ? String(req.query.channel) : null,
    }), 'text/plain');
  } catch (err) {
    console.error('[builder-mcp] conversations failed:', err);
    res.status(500).type('text/plain').send(`Could not list conversations: ${err.message}`);
  }
});

const WRITE_VIA = { session: 'in the Builder', mcp: 'their AI (personal link)', service: 'script' };

router.get('/agents/:slug/log', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) {
      return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}".`);
    }
    const log = await alfredTools.changeLogText({ agentId: agent.id, limit: req.query.limit });
    // Who called what on this agent (#1027) — recorded only where the lock exists.
    const writes = access.settings.enabled() ? await writeLog.forAgent(agent.slug, req.query.limit) : [];
    sendText(res, writes.length ? [
      log, '', '## Who changed it (every write, newest first)', '',
      ...writes.map(w => `- ${new Date(w.at).toISOString().slice(0, 16).replace('T', ' ')} UTC · ${w.who} · ${WRITE_VIA[w.via] || w.via} · ${w.method} ${w.path.replace(/^\/builder\/mcp(?:\/k\/[^/]+)?/, '')} · ${w.status < 400 ? 'done' : `refused (${w.status})`}`),
    ].join('\n') : log, 'text/plain');
  } catch (err) {
    console.error('[builder-mcp] log failed:', err);
    res.status(500).type('text/plain').send(`Could not read the log: ${err.message}`);
  }
});

router.get('/conversations/:id', async (req, res) => {
  try {
    sendText(res, await alfredTools.readConversation({ conversationId: req.params.id }));
  } catch (err) {
    console.error('[builder-mcp] conversation failed:', err);
    res.status(500).type('text/plain').send(`Could not read that conversation: ${err.message}`);
  }
});

/**
 * The same JSON the Builder Chat "Export" button downloads (task #861) —
 * one function behind both, so what a person hands an AI and what the AI
 * fetches itself never differ. JSON, like /agents/:slug: the structure IS
 * the point, and the digest above is the prose view of the same data.
 */
// ─── LLM usage and cost (readers in alfredTools.js) ────────────────

router.get('/usage', async (req, res) => {
  try {
    sendText(res, await alfredTools.usageOverview({ days: req.query.days }));
  } catch (err) {
    console.error('[builder-mcp] usage failed:', err);
    res.status(500).type('text/plain').send(`Could not read the usage: ${err.message}`);
  }
});

router.get('/agents/:slug/usage', async (req, res) => {
  try {
    const text = await alfredTools.agentUsage({ agentSlug: req.params.slug, days: req.query.days });
    if (text === null) {
      return res.status(404).type('text/plain').send(
        `No agent with slug "${req.params.slug}". Fetch ../../agents for the list — or ../../usage for every agent's cost.`,
      );
    }
    sendText(res, text);
  } catch (err) {
    console.error('[builder-mcp] agent usage failed:', err);
    res.status(500).type('text/plain').send(`Could not read the usage: ${err.message}`);
  }
});

router.get('/conversations/:id/usage', async (req, res) => {
  try {
    sendText(res, await alfredTools.conversationUsage({ conversationId: req.params.id }));
  } catch (err) {
    console.error('[builder-mcp] conversation usage failed:', err);
    res.status(500).type('text/plain').send(`Could not read the usage: ${err.message}`);
  }
});

router.get('/conversations/:id/export', async (req, res) => {
  try {
    const data = await exportConversation({ conversationId: req.params.id, include: req.query.include });
    if (!data) {
      return res.status(404).type('text/plain').send(
        `No conversation ${req.params.id}. Fetch ../agents/<slug>/conversations for the ids of an agent's chats.`,
      );
    }
    res.json(data);
  } catch (err) {
    console.error('[builder-mcp] export failed:', err);
    res.status(500).type('text/plain').send(`Could not export that conversation: ${err.message}`);
  }
});

router.get('/runs/:id', async (req, res) => {
  try {
    sendText(res, await alfredTools.readRun({ runId: req.params.id }));
  } catch (err) {
    console.error('[builder-mcp] run failed:', err);
    res.status(500).type('text/plain').send(`Could not read that run: ${err.message}`);
  }
});

/**
 * Our source, by its real repo path, so the URL is guessable from any
 * file reference the assistant has already seen. Directories list, which
 * is what makes exploring possible rather than requiring exact knowledge
 * up front.
 */
router.get(/^\/code\/(.+)$/, (req, res) => {
  const out = alfredTools.readPlatformFile(req.params[0]);
  // readPlatformFile reports refusals and misses as prose rather than
  // throwing. Give those a real status so a fetch that went nowhere is
  // not mistaken for a file whose contents happen to start with "Refused".
  const missed = /^(Refused |No such file:)/.test(out);
  sendText(res.status(missed ? 404 : 200), out);
});

router.get('/code', (_req, res) => {
  sendText(res, alfredTools.readPlatformFile('builder/'));
});

/**
 * Every addon descriptor, in full, in one response.
 *
 * The granular routes make an assistant list the directory and then fetch
 * each file — eight round trips to answer the most predictable question
 * in the whole system, and the one where guessing costs the most: a made
 * up config key saves cleanly and then silently does nothing at runtime.
 * ChatGPT hit exactly this, ran out of fetches and asked the person to
 * paste the directory listing by hand. Same content, one fetch.
 *
 * Bundled because it is always wanted together and rarely changes. The
 * long tail — a plugin's runtime, one guide, a transcript — stays
 * granular, where bundling would only waste context.
 */
const ADDONS_DIR = path.join(__dirname, '..', 'addons');

router.get('/addons', (req, res) => {
  let files;
  // Add-ons this environment no longer offers (#955) are left out, so an
  // assistant never adds one the Builder's own picker would not.
  const retired = new Set(environments.retiredAddons(urls(req).origin));
  try {
    files = fs.readdirSync(ADDONS_DIR).filter(f => f.endsWith('.addon.json')).sort()
      .filter(f => !retired.has(JSON.parse(fs.readFileSync(path.join(ADDONS_DIR, f), 'utf8')).pluginId));
  } catch (err) {
    console.error('[builder-mcp] addons failed:', err);
    return res.status(500).type('text/plain').send(`Could not read the addons: ${err.message}`);
  }
  sendText(res, [
    '# Every addon, with its full configuration',
    '',
    `${files.length} addons, complete. Everything you need to configure any of`,
    'them is on this page — you should never have to guess a key name.',
    ...(retired.size ? [
      '',
      `Not offered on this environment: ${[...retired].join(', ')}. Never add one. An agent that`,
      'already has one keeps running it — leave it as it is unless they ask.',
    ] : []),
    '',
    ...files.map(f => alfredTools.readPlatformFile(`builder/addons/${f}`)),
  ].join('\n\n'));
});

// ─── Triggers (read only) ──────────────────────────────────────────
//
// The composed page reads the trigger-type registry, so a new type is
// described here the moment it is registered. The agent views never
// write — "due" calls findDue directly rather than the sweep's dry run,
// which would also stamp the trigger's heartbeat. Readers live in
// builder/services/mcpTriggers.js (not alfredTools: #950 left Alfred
// untouched by request; wire them into Alfred when Alfred gets triggers).

router.get('/triggers', (req, res) => {
  try {
    sendText(res, mcpTriggers.triggersPage(urls(req)));
  } catch (err) {
    console.error('[builder-mcp] triggers page failed:', err);
    res.status(500).type('text/plain').send(`Could not build the triggers page: ${err.message}`);
  }
});

function triggerFail(res, err, what) {
  if (err.status !== 404 && err.status !== 400) console.error(`[builder-mcp] ${what} failed:`, err);
  res.status(err.status || 500).type('text/plain').send(err.status ? err.message : `Could not ${what}: ${err.message}`);
}

router.get('/agents/:slug/triggers', async (req, res) => {
  try {
    sendText(res, await mcpTriggers.agentTriggersText(req.params.slug));
  } catch (err) { triggerFail(res, err, 'read the triggers'); }
});

router.get('/agents/:slug/triggers/:triggerId/due', async (req, res) => {
  try {
    sendText(res, await mcpTriggers.dueText(req.params.slug, req.params.triggerId));
  } catch (err) { triggerFail(res, err, 'work out who is due'); }
});

router.get('/agents/:slug/triggers/:triggerId/explain', async (req, res) => {
  const { conversationId, at } = req.query;
  if (!conversationId) {
    return res.status(400).type('text/plain').send('Add ?conversationId=<id> (and optionally &at=<ISO time>, default now).');
  }
  try {
    sendText(res, await mcpTriggers.explainText(req.params.slug, req.params.triggerId, Number(conversationId), at));
  } catch (err) { triggerFail(res, err, 'explain the trigger'); }
});

// ─── Live data (#1058) ─────────────────────────────────────────────
//
// An agent's live sources: settings, schedule, latest text, runs + logs.
// Not part of the agent body — none of these writes makes a version. Text
// in liveData/mcpText.js, logic in liveData/service.js + executor.js (the
// same calls the Builder and Admin make).

const liveDataText = require('../../liveData/mcpText');
const liveData = require('../../liveData/service');
const liveDataExecutor = require('../../liveData/executor');

function liveFail(res, err, what) {
  if (!(err.status >= 400 && err.status < 500) && err.status !== 503) console.error(`[builder-mcp] ${what} failed:`, err);
  res.status(err.status || 500).type('text/plain').send(err.status ? err.message : `Could not ${what}: ${err.message}`);
}
const liveActor = req => { const o = linkOwner(req); return o ? (o.email || o.name) : 'builder-mcp'; };

router.get('/live-data/types', (req, res) => {
  try { sendText(res, liveDataText.typesPage(urls(req).base)); } catch (err) { liveFail(res, err, 'read the live data types'); }
});

router.get('/live-data/runs/:runId', async (req, res) => {
  try { sendText(res, await liveDataText.runText(urls(req).base, req.params.runId)); } catch (err) { liveFail(res, err, 'read the run'); }
});

router.get('/agents/:slug/live-data', async (req, res) => {
  try { sendText(res, await liveDataText.agentText(urls(req).base, req.params.slug)); } catch (err) { liveFail(res, err, 'read the live data'); }
});

router.get('/agents/:slug/live-data/:key', async (req, res) => {
  try { sendText(res, await liveDataText.sourceText(urls(req).base, req.params.slug, req.params.key)); } catch (err) { liveFail(res, err, 'read the live source'); }
});

router.post('/agents/:slug/live-data', async (req, res) => {
  try {
    const s = await liveData.createSource(req.params.slug, req.body || {}, liveActor(req));
    sendText(res, `Created live source \`${s.key}\` (${s.enabled ? `on — its first run is on the next tick, within 5 minutes, or run it now: POST ${urls(req).base}/agents/${req.params.slug}/live-data/${s.key}/run {}` : 'off'}).\nThe agent reads it where a prompt says \`${s.token}\` — that is an agent change (POST the body).\nSee it: ${urls(req).base}/agents/${req.params.slug}/live-data/${s.key}`);
  } catch (err) { liveFail(res, err, 'create the live source'); }
});

router.post('/agents/:slug/live-data/:key', async (req, res) => {
  try {
    const s = await liveData.updateSource(req.params.slug, req.params.key, req.body || {});
    sendText(res, `Saved live source \`${s.key}\` — ${s.enabled ? 'on' : 'OFF'}, ${s.scheduleText}, cap ${s.maxChars} characters. Settings take effect on its next run.\nSee it: ${urls(req).base}/agents/${req.params.slug}/live-data/${s.key}`);
  } catch (err) { liveFail(res, err, 'change the live source'); }
});

router.post('/agents/:slug/live-data/:key/run', async (req, res) => {
  try {
    const { agent, row } = await liveData.getSource(req.params.slug, req.params.key);
    const r = await liveDataExecutor.startRun(row, { trigger: 'mcp', actor: liveActor(req), agentSlug: agent.slug });
    sendText(res, `${r.alreadyRunning ? 'Already running — this is that run' : 'Started'}: run \`${r.runId}\`. A run takes from a few seconds to about a minute; read its log and result at ${urls(req).base}/live-data/runs/${r.runId} (status "running" until it ends).`);
  } catch (err) { liveFail(res, err, 'run the live source'); }
});

router.post('/agents/:slug/live-data/:key/delete', async (req, res) => {
  try {
    const r = await liveData.deleteSource(req.params.slug, req.params.key);
    sendText(res, `Deleted live source \`${r.deleted}\` of ${r.agent} with its runs. A prompt that still says \`{{live:${r.deleted}}}\` now shows the token as written — remove it from the prompt.`);
  } catch (err) { liveFail(res, err, 'delete the live source'); }
});

// ─── WhatsApp (#1037) — which agent answers each number ────────────
// Same service and the same warning as the management center
// (whatsappWebhook/numbers.js).

const waNumbers = require('../../whatsappWebhook/numbers');
const waTeam = require('../../whatsappWebhook/team');
const waTemplates = require('../../whatsappWebhook/templates');
const waPhones = require('../../whatsappWebhook/phones');

function waText(base, view, team = null, templates = null, phones = null) {
  const lines = ['# WhatsApp numbers', ''];
  if (view.metaError) lines.push(`⚠ Meta could not be read just now (${view.metaError}) — showing the numbers we know.`, '');
  if (!view.numbers.length) lines.push('No WhatsApp numbers in this environment\'s Meta account.');
  else {
    lines.push('| Number | Name | phoneNumberId | Answered by | Quality | Limit | Status |', '|---|---|---|---|---|---|---|');
    for (const n of view.numbers) {
      const who = n.agent ? `${n.agent.name} (\`${n.agent.slug}\`) — since ${n.connectedAt || '?'}, by ${n.connectedBy || '?'}` : 'default reply';
      lines.push(`| ${n.displayPhone || '—'} | ${n.name || '—'} | \`${n.phoneNumberId}\` | ${who} | ${n.quality || '—'} | ${n.limit || '—'} | ${n.status || '—'} |`);
    }
  }
  lines.push('', '## Phones matched to an agent', '');
  if (!phones) lines.push('Could not be read just now.');
  else if (!view.numbers.length) lines.push('No numbers.');
  else {
    lines.push('On a number, a matched phone is answered by its agent; every other phone by the number\'s own agent (above). One agent per phone per number.', '');
    for (const n of view.numbers) {
      const list = phones[n.phoneNumberId] || [];
      lines.push(`- ${n.displayPhone || n.phoneNumberId}: ${list.length ? list.map(p => `+${p.phone}${p.contactName ? ` (${p.contactName})` : ''} → ${p.agent.name} (\`${p.agent.slug}\`)${p.agent.archived ? ' — archived, so the number\'s agent answers' : ''}`).join('; ') : 'none — every phone goes to the number\'s agent'}`);
    }
  }
  lines.push('', '## Latest changes', '');
  if (!view.changes.length) lines.push('None yet.');
  for (const c of view.changes) {
    const name = a => (a ? a.name : 'default reply');
    lines.push(`- ${c.changedAt} · ${c.displayPhone || c.phoneNumberId}: ${name(c.from)} → ${name(c.to)} · by ${c.changedBy || '—'} (${c.via})`);
  }
  lines.push('', '## Our team\'s phones', '');
  if (team) {
    lines.push(team.phones.length ? team.phones.map(p => `- +${p}${team.owners[p] ? ` · ${team.owners[p]}` : ''}`).join('\n') : 'None yet.');
    lines.push('', `From these phones only, "${team.command}" starts a fresh conversation with the number's agent (the agent never sees it).`);
    if (team.updatedAt) lines.push(`Last changed ${team.updatedAt} by ${team.updatedBy || '—'}.`);
  } else lines.push('Could not be read just now.');
  lines.push('', '## When the customer hasn\'t written for over a day — templates', '');
  if (!templates) lines.push('Could not be read just now.');
  else {
    lines.push('Outside the 24 hours a trigger message can\'t go as text: one of the number\'s picked templates goes instead (only APPROVED ones), at most one until the person writes again, rotating per conversation.', '');
    for (const n of view.numbers) {
      const c = templates.choices[n.phoneNumberId];
      const picked = c && c.templates.length ? c.templates.map(t => `\`${t.name}\` (${t.language}, ${t.status || 'status unknown'})`).join(', ') : 'none — nothing is sent outside the 24 hours';
      lines.push(`- ${n.displayPhone || n.phoneNumberId}: ${picked}${c && c.updatedAt ? ` · changed ${c.updatedAt} by ${c.updatedBy || '—'}` : ''}`);
    }
    lines.push('', '### The templates in this WhatsApp account (live from Meta)', '');
    if (templates.metaError) lines.push(`⚠ Meta could not be read just now (${templates.metaError}).`);
    else if (!templates.list.length) lines.push('None yet.');
    else {
      lines.push('| Name | Language | Status | Category | Can be picked | Text |', '|---|---|---|---|---|---|');
      for (const t of templates.list) {
        const text = (t.text || '').replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 120);
        lines.push(`| \`${t.name}\` | ${t.language || '—'} | ${t.status || '—'}${t.rejectedReason ? ` (${t.rejectedReason})` : ''} | ${t.category || '—'} | ${t.needsParams ? 'no — has variables / media' : 'yes'} | ${text || '—'} |`);
      }
    }
  }
  lines.push('', `Connect: POST ${base}/whatsapp/<phoneNumberId>/connect { "agent": "<slug>" } · Disconnect: POST ${base}/whatsapp/<phoneNumberId>/disconnect {} · Match a phone: POST ${base}/whatsapp/<phoneNumberId>/phones { "phone": "<phone>", "agent": "<slug>" or null } · Team phones: POST ${base}/whatsapp/team { "phones": [...], "owners": { "<phone>": "<address>" } } · Templates: POST ${base}/whatsapp/<phoneNumberId>/templates { "templates": ["<name>", ...] }`);
  return lines.join('\n');
}

function waFail(res, err, what) {
  if (err instanceof waNumbers.NumbersError && err.code === 'confirm_needed') {
    return res.status(409).type('text/plain').send(`Not changed — confirm first.\n\n${err.warning.en}\n\nAsk the person; if they agree, send the same call again with "confirm": true.`);
  }
  return liveFail(res, err, what);
}

function waDone(r) {
  const name = a => (a ? `${a.name} (\`${a.slug}\`)` : 'the default reply');
  const phone = r.number.displayPhone || r.number.phoneNumberId;
  if (!r.changed) return `No change: ${phone} is already answered by ${name(r.to)}.`;
  return `Done: ${phone} is now answered by ${name(r.to)}${r.from ? ` (was ${name(r.from)})` : ''}. New messages on this number go there from now on.`;
}

router.get('/whatsapp', async (req, res) => {
  try {
    const [view, team, templates, phones] = await Promise.all([
      waNumbers.listNumbers(), waTeam.getTeam({ fresh: true }).catch(() => null), waTemplates.view().catch(() => null),
      waPhones.list().catch(() => null),
    ]);
    sendText(res, waText(urls(req).base, view, team, templates, phones));
  } catch (err) { waFail(res, err, 'read the WhatsApp numbers'); }
});

router.post('/whatsapp/team', async (req, res) => {
  try {
    const team = await waTeam.setTeam((req.body || {}).phones, { owners: (req.body || {}).owners || null, actor: liveActor(req) });
    sendText(res, `Done: our team's phones are now ${team.phones.length ? team.phones.map(p => `+${p}${team.owners[p] ? ` (${team.owners[p]})` : ''}`).join(', ') : 'none'}. From these only, "${team.command}" starts a fresh conversation.`);
  } catch (err) {
    if (err instanceof waTeam.TeamError) return res.status(err.status).type('text/plain').send(`Not saved — ${err.message}`);
    liveFail(res, err, 'save the team phones');
  }
});

router.post('/whatsapp/:phoneNumberId/templates', async (req, res) => {
  try {
    const r = await waTemplates.setChoices(req.params.phoneNumberId, (req.body || {}).templates, { actor: liveActor(req) });
    const phone = r.number.displayPhone || r.number.phoneNumberId;
    const list = r.templates.map(t => `${t.name} (${t.language}, ${t.status || 'status unknown'})`).join(', ');
    sendText(res, r.templates.length
      ? `Done: outside the 24 hours ${phone} now sends one of: ${list}. Only APPROVED ones go out; the others wait for Meta.`
      : `Done: no templates for ${phone} — outside the 24 hours nothing is sent.`);
  } catch (err) {
    if (err instanceof waTemplates.TemplatesError) return res.status(err.status).type('text/plain').send(`Not saved — ${err.message}`);
    liveFail(res, err, 'save the WhatsApp templates');
  }
});

// A customer's phone → an agent on a number (#1092); "agent": null removes the match.
router.post('/whatsapp/:phoneNumberId/phones', async (req, res) => {
  try {
    const b = req.body || {};
    if (b.phone == null || b.phone === '') return res.status(400).type('text/plain').send('Not saved — say which phone: { "phone": "+972 50-123-4567", "agent": "<slug>" } (or "agent": null to remove the match).');
    if (b.agent === null && !b.agentId) {
      const r = await waPhones.removePhone(req.params.phoneNumberId, b.phone);
      return sendText(res, r.removed
        ? `Done: +${r.phone} is no longer matched (was ${r.from ? r.from.name : '?'}). It goes to the number's own agent again.`
        : `No change: +${r.phone} was not matched on this number.`);
    }
    const r = await waPhones.setPhone(req.params.phoneNumberId, b.phone, { agentId: b.agentId, agentSlug: b.agent }, { actor: liveActor(req) });
    const phone = r.number.displayPhone || r.number.phoneNumberId;
    sendText(res, !r.changed
      ? `No change: +${r.phone} already goes to ${r.to.name} on ${phone}.`
      : `Done: on ${phone}, +${r.phone} is now answered by ${r.to.name} (\`${r.to.slug}\`)${r.from ? ` (was ${r.from.name})` : ''}. Its next message starts a conversation with ${r.to.name} (or goes on with an earlier one with it).`);
  } catch (err) { waFail(res, err, 'match the phone'); }
});

router.post('/whatsapp/:phoneNumberId/connect', async (req, res) => {
  try {
    const b = req.body || {};
    sendText(res, waDone(await waNumbers.connect(req.params.phoneNumberId, { agentId: b.agentId, agentSlug: b.agent },
      { actor: liveActor(req), via: 'mcp', confirm: b.confirm === true })));
  } catch (err) { waFail(res, err, 'connect the WhatsApp number'); }
});

router.post('/whatsapp/:phoneNumberId/disconnect', async (req, res) => {
  try {
    sendText(res, waDone(await waNumbers.disconnect(req.params.phoneNumberId,
      { actor: liveActor(req), via: 'mcp', confirm: (req.body || {}).confirm === true })));
  } catch (err) { waFail(res, err, 'disconnect the WhatsApp number'); }
});

// ─── Writing ───────────────────────────────────────────────────────

/**
 * Save an edited body as a new version and show it.
 *
 * Shared by the agent and crew routes because the two differ only in
 * which service function they call — the rules, the response and the
 * reason it is safe are identical.
 */
async function saveAsNewVersion({ res, kind, id, body, description, normalize, saveFn, activateFn, number, extra }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).type('text/plain').send(
      'Send { "body": { ... } } — the whole edited body as an object, not a patch and not a string.',
    );
  }
  const versionId = newVersionId();
  await saveFn({
    versionId,
    body: normalize(body),
    description: description || 'Changed by an AI assistant',
    number,
  });

  // Point ACTIVE at the new version, not just viewing.
  //
  // `saveAgentVersionAs` moves `viewingVersionId` by itself, and that
  // looks like it should be enough — but `hydrateProject` rebuilds the
  // working copy from the ACTIVE version and then reports
  // `viewingVersionId` AS active on load (the "working copy == active"
  // invariant the client depends on). So a version that only moved the
  // viewing pointer is invisible: the person opens the Builder, sees
  // their old agent, and nothing indicates their assistant did anything.
  // Caught by the self-test, which is the only reason this is right.
  //
  // Active is the editable line. `publishedVersionId` — what customers
  // actually get — is deliberately left alone, so this can never reach a
  // real conversation.
  await activateFn({ versionId });

  sendText(res, [
    `Saved. ${kind} ${id} now has a new version (${versionId}) and that is what the Builder opens.`,
    '',
    'It is NOT live to customers: publishing is a separate, deliberate step you',
    'cannot reach, and it did not move. Tell them to look at the Builder. To undo,',
    'they switch back to the previous version from the version menu.',
    ...(typeof extra === 'function' ? ['', ...extra(normalize(body))] : []),
  ].join('\n'), 'text/plain');
}

/**
 * Model route (#984): the lines the door shows about an agent body's route —
 * where its calls go, whether this server can run Vertex, and everything
 * in it that would fail on Vertex. Shown on GET/POST model-route and after
 * any agent save that ends on Vertex.
 */
function modelRouteLines(base, agent, agentBody, crews) {
  const route = modelRoute.routeOfAgentBody(agentBody);
  const problems = modelRoute.vertexProblems(agentBody, crews);
  let cfg = null;
  try { cfg = modelRoute.vertexConfig(); } catch { cfg = null; }
  const lines = [
    `Model route: ${route === 'vertex' ? 'VERTEX — every model call of this agent goes through Google Vertex AI' : 'DIRECT — our own provider keys (the default)'}.`,
    cfg
      ? `Vertex on this server: project ${cfg.projectId}, location ${cfg.location} (OpenAI models: global).`
      : 'Vertex on this server: NOT set up (VERTEX_PROJECT_ID is empty) — a Vertex agent\'s calls fail here until it is.',
  ];
  if (problems.length) {
    lines.push('', route === 'vertex'
      ? `These FAIL on Vertex right now (no fallback to the direct API) — ${problems.length}:`
      : `If this agent is switched to Vertex, these would fail — ${problems.length}:`);
    for (const p of problems) lines.push(`- ${modelRoute.describeProblem(p)}`);
    lines.push(`Fix: pick a model with "vertex": true from /api/models for each (or turn the OpenAI web search off).`);
  } else {
    lines.push('', 'Every model this agent uses is available on Vertex.');
  }
  lines.push(
    '',
    'Still direct on either route: knowledge-base search embeddings (OpenAI text-embedding-3-small; the vectors themselves are searched in the database of this environment), file indexing and transcription; the simulated user of simulations; Alfred.',
    `Change: POST ${base}/agents/${agent.slug}/model-route { "route": "vertex" | "direct" } — a new version, not live until published.`,
  );
  return lines;
}

/**
 * Create a brand-new agent.
 *
 * Exists because the raw projects endpoint makes the caller invent seven
 * ids and does no normalising — an agent created through it opens in the
 * Builder already announcing "unsaved changes" (see normalizeAgentBody),
 * which is what happened to the first agent anyone built through this
 * door. Here the ids are minted and the bodies completed, so a new agent
 * is clean the moment it is opened.
 */
router.post('/agents', async (req, res) => {
  try {
    const { name, slug, body, crew } = req.body || {};
    const agentName = String(name || body?.name || '').trim();
    if (!agentName) {
      return res.status(400).type('text/plain').send(
        'Send { "name": "..." } — at minimum a new agent needs a name.',
      );
    }
    const agentSlug = String(slug || body?.slug || agentName)
      .toLowerCase().trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    if (!agentSlug) {
      return res.status(400).type('text/plain').send(
        'That name has no letters or digits to make a slug from. Pass "slug" explicitly.',
      );
    }
    if (await builderProjects.hydrateProject({ agentSlug })) {
      return res.status(409).type('text/plain').send(
        `An agent with slug "${agentSlug}" already exists. Choose a different name, or edit that one.`,
      );
    }

    // Field setup (#1022): checked on a new agent like on any save.
    const setups = [fieldSetup.keep(body, []), fieldSetup.keep(crew, [])];
    const setupProblems = setups.flatMap(x => x.problems || []);
    if (setupProblems.length) {
      return res.status(400).type('text/plain').send(`Nothing created — field setup has problems:\n- ${setupProblems.join('\n- ')}`);
    }

    const ids = {
      projectId:      newId('project'),
      agentId:        newId('agent'),
      agentVersionId: newVersionId(),
      crewId:         newId('crew'),
      crewVersionId:  newVersionId(),
    };
    await builderProjects.createProject({
      ownerUserId: 'mcp',
      projectName: agentName,
      agentSlug,
      ...ids,
      // name/slug/defaultCrewId last: they are decided here, not by the
      // caller, so they override anything that came in the body.
      agentBody: normalizeAgentBody(
        { ...setups[0].body, name: agentName, slug: agentSlug, defaultCrewId: ids.crewId },
        { name: agentName, slug: agentSlug },
      ),
      crewBody: normalizeCrewBody({ name: 'Main', ...setups[1].body }),
    });

    sendText(res, [
      `Created "${agentName}" with slug ${agentSlug} and one crew (${ids.crewId}).`,
      '',
      'It is not live — nothing is published until someone deliberately publishes it.',
      `Read it back at ${urls(req).base}/agents/${agentSlug}, and add fields, addons`,
      'and crews with the update calls.',
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] create agent failed:', err);
    res.status(500).type('text/plain').send(`Could not create that agent: ${err.message}`);
  }
});

router.post('/agents/:slug', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) {
      return res.status(404).type('text/plain').send(
        `No agent with slug "${req.params.slug}". Fetch ../agents for the list.`,
      );
    }
    // The CREWS sidebar hierarchy (#855) rides in the body but is not
    // something an assistant edits by accident: a body that doesn't
    // mention `crewTree` keeps the current one (a save that leaves it out
    // must never wipe the author's tree), `null` removes it, anything else
    // is checked against the crews.
    let body = req.body?.body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      if (!Object.prototype.hasOwnProperty.call(body, 'crewTree')) {
        if (agent.crewTree) body = { ...body, crewTree: agent.crewTree };
      } else if (body.crewTree === null) {
        body = { ...body }; delete body.crewTree;
      } else {
        const parents = crewTree.parentsOf(body.crewTree);
        const problems = crewTree.problemsOf(parents, (agent.crews || []).map(c => c.id));
        if (problems.length) {
          return res.status(400).type('text/plain').send(
            `Nothing saved — crewTree has problems:\n- ${problems.join('\n- ')}\n\nLeave crewTree out to keep the current one (or use POST ${urls(req).base}/agents/${agent.slug}/crew-tree).`,
          );
        }
        body = { ...body, crewTree: crewTree.treeValue(parents) };
        if (!body.crewTree) delete body.crewTree;
      }
      // Model route (#984): same keep-rule — a body that doesn't mention
      // `modelRoute` keeps the current route (a save must never quietly
      // move a Vertex agent back to the direct APIs). 'direct' / null =
      // Direct (stored as absent, like the Builder); anything else refused.
      if (!Object.prototype.hasOwnProperty.call(body, 'modelRoute')) {
        if (agent.modelRoute === 'vertex') body = { ...body, modelRoute: 'vertex' };
      } else if (body.modelRoute === null || body.modelRoute === 'direct') {
        body = { ...body }; delete body.modelRoute;
      } else if (body.modelRoute !== 'vertex') {
        return res.status(400).type('text/plain').send(
          `Nothing saved — modelRoute is "direct" or "vertex" (absent = keep the current route), not ${JSON.stringify(body.modelRoute)}.`,
        );
      }
      // Data protection (#986): same keep-rule — a body that doesn't mention
      // `dataProtection` keeps the current settings (a save must never quietly
      // switch a bank agent's protection off). null removes it (= off).
      const kept = await keepDataProtection(body, agent.dataProtection, 'agent');
      if (kept.problems) {
        return res.status(400).type('text/plain').send(
          `Nothing saved — dataProtection has problems:\n- ${kept.problems.join('\n- ')}\n\nLeave it out to keep the current settings (or use POST ${urls(req).base}/agents/${agent.slug}/data-protection).`,
        );
      }
      body = kept.body;
      // Voice (#1072): same keep-rule — a body that doesn't mention `voice`
      // keeps the current setting; null removes it (= off).
      const keptVoice = await keepVoice(body, agent.voice);
      if (keptVoice.problems) {
        return res.status(400).type('text/plain').send(
          `Nothing saved — voice has problems:\n- ${keptVoice.problems.join('\n- ')}\n\nLeave it out to keep the current setting (or use POST ${urls(req).base}/agents/${agent.slug}/voice).`,
        );
      }
      body = keptVoice.body;
      // Field setup (#1022): same keep-rule, field by field.
      const fields = keepFieldSetup(req, agent, body);
      if (fields.refusal) return res.status(400).type('text/plain').send(fields.refusal);
      body = fields.body;
    }
    await saveAsNewVersion({
      res,
      kind: 'Agent',

      id: agent.name || agent.slug,
      body,
      description: req.body?.description,
      normalize: b => normalizeAgentBody(b, agent),
      extra: b => (modelRoute.isVertex(b.modelRoute) ? modelRouteLines(urls(req).base, agent, b, agent.crews) : []),
      // One version number for the whole agent (#923).
      number: await builderProjects.nextAgentWideNumber(agent.id),
      saveFn: args => builderProjects.saveAgentVersionAs({ agentId: agent.id, ...args }),
      activateFn: ({ versionId }) => builderProjects.setAgentActive({ agentId: agent.id, versionId }),
    });
  } catch (err) {
    console.error('[builder-mcp] update agent failed:', err);
    res.status(500).type('text/plain').send(`Could not save: ${err.message}`);
  }
});

router.post('/agents/:slug/crews/:crewId', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) {
      return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}".`);
    }
    const crew = (agent.crews || []).find(c => c.id === req.params.crewId);
    if (!crew) {
      const have = (agent.crews || []).map(c => `${c.id} (${c.name || 'unnamed'})`).join(', ') || 'none';
      return res.status(404).type('text/plain').send(
        `No crew "${req.params.crewId}" on ${agent.name || agent.slug}. Its crews are: ${have}`,
      );
    }
    // Data protection override (#986): a crew body that doesn't mention
    // `dataProtection` keeps the crew's current exception; null removes it.
    let body = req.body?.body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const kept = await keepDataProtection(body, crew.dataProtection, 'crew');
      if (kept.problems) {
        return res.status(400).type('text/plain').send(
          `Nothing saved — dataProtection has problems:\n- ${kept.problems.join('\n- ')}\n\nLeave it out to keep the crew's current exception (or use POST ${urls(req).base}/agents/${agent.slug}/crews/${crew.id}/data-protection).`,
        );
      }
      body = kept.body;
      // Field setup (#1022): same keep-rule, field by field.
      const fields = keepFieldSetup(req, agent, body);
      if (fields.refusal) return res.status(400).type('text/plain').send(fields.refusal);
      body = fields.body;
    }
    await saveCrewAsNewVersion({ res, agent, crew, body, description: req.body?.description });
  } catch (err) {
    console.error('[builder-mcp] update crew failed:', err);
    res.status(500).type('text/plain').send(`Could not save: ${err.message}`);
  }
});

/**
 * Save a crew body as the crew's new ACTIVE version — shared by the crew
 * save and the crew data protection exception (#986).
 *
 * One version number for the whole agent (#923): the crew's new version
 * and an unchanged copy of the agent share the next number, so the
 * Builder opens on "vN" for the agent and this crew alike. The other
 * crews keep their versions — vN means "their latest at or below N".
 */
async function saveCrewAsNewVersion({ res, agent, crew, body, description, extra }) {
  const number = await builderProjects.nextAgentWideNumber(agent.id);
  const agentBody = (agent.versions || []).find(v => v.id === agent.activeVersionId)?.body;
  await saveAsNewVersion({
    res,
    kind: 'Crew',
    id: crew.name || crew.id,
    body,
    description,
    normalize: normalizeCrewBody,
    number,
    extra,
    saveFn: async args => {
      await builderProjects.saveCrewVersionAs({ crewId: crew.id, ...args });
      if (agentBody) {
        const agentVersionId = newVersionId();
        await builderProjects.saveAgentVersionAs({ agentId: agent.id, versionId: agentVersionId, body: agentBody, description: args.description, number });
        await builderProjects.setAgentActive({ agentId: agent.id, versionId: agentVersionId });
      }
    },
    activateFn: ({ versionId }) => builderProjects.setCrewActive({ crewId: crew.id, versionId }),
  });
}

// ─── Voice in the chats (board #1072) ──────────────────────────────
//
// `voice` in the agent body: the microphone and "Listen" in the agent's
// chats, the voice and its pronunciation table. Every rule is
// builder/voice/voiceSettings.mjs — the SAME file the Builder and the chats use.

/** The keep-rule for a WHOLE body save: absent = keep, null = remove, else checked. */
async function keepVoice(body, current) {
  if (!Object.prototype.hasOwnProperty.call(body, 'voice')) {
    return { body: current ? { ...body, voice: current } : body };
  }
  if (body.voice === null) {
    const next = { ...body };
    delete next.voice;
    return { body: next };
  }
  const m = await voiceSettings.load();
  const problems = m.voiceProblems(body.voice);
  if (problems.length) return { problems };
  const tidy = m.tidyVoice(body.voice);
  const next = { ...body };
  if (tidy) next.voice = tidy; else delete next.voice;
  return { body: next };
}

/** The lines the door shows about an agent's voice: the working copy and what customers get. */
async function voiceLines(base, agent) {
  const m = await voiceSettings.load();
  const describe = (stored) => {
    const r = m.resolveVoice(stored);
    if (!r.enabled) return ['- Off — no microphone, no Listen.'];
    const say = Object.entries(r.say);
    return [
      `- Microphone (record a message): ${r.record ? 'on' : 'off'}`,
      `- Listen (read an answer aloud): ${r.readAloud ? 'on' : 'off'}`,
      `- Voice: ${r.voiceId}${r.voiceId === m.DEFAULT_VOICE_ID ? ` (${m.DEFAULT_VOICE_NAME}, the default)` : ''} · model ${r.model} · language ${r.language}`,
      `- Pronunciation table: ${say.length ? '' : 'empty'}`,
      ...say.map(([w, s]) => `    ${w} → ${s}`),
    ];
  };
  const published = agent.publishedVersionId ? (agent.versions || []).find(v => v.id === agent.publishedVersionId) : null;
  return [
    'Active version (the Builder chat):',
    ...describe(agent.voice),
    '',
    `Customers (the PUBLISHED version): ${published ? '' : 'not published yet'}`,
    ...(published ? describe(published.body && published.body.voice) : []),
    '',
    `Stored as: ${agent.voice ? JSON.stringify(agent.voice) : 'absent (off)'}`,
    `Change: POST ${base}/agents/${agent.slug}/voice { "enabled": true, … } — only what you send changes.`,
  ];
}

router.get('/agents/:slug/voice', async (req, res) => {
  try {
    const agent = await loadAgentOr404(req, res);
    if (!agent) return;
    sendText(res, [`# Voice of ${agent.name || agent.slug}`, '', ...(await voiceLines(urls(req).base, agent))].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] voice read failed:', err);
    res.status(500).type('text/plain').send(`Could not read the voice: ${err.message}`);
  }
});

router.post('/agents/:slug/voice', async (req, res) => {
  try {
    const agent = await loadAgentOr404(req, res);
    if (!agent) return;
    const m = await voiceSettings.load();
    const input = req.body || {};
    const allowed = ['enabled', 'record', 'readAloud', 'voiceId', 'language', 'say', 'clear', 'description'];
    const unknown = Object.keys(input).filter(k => !allowed.includes(k));
    if (unknown.length) {
      return res.status(400).type('text/plain').send(`Nothing saved — unknown key(s): ${unknown.join(', ')}. Send any of: ${allowed.join(', ')}.`);
    }
    const current = (agent.versions || []).find(v => v.id === agent.activeVersionId)?.body;
    if (!current) return res.status(409).type('text/plain').send('This agent has no active version to change. Open it in the Builder and save once.');

    let next;
    if (input.clear === true) {
      next = undefined;
    } else {
      const cur = current.voice || {};
      next = { ...cur, enabled: 'enabled' in input ? input.enabled : cur.enabled === true };
      for (const k of ['record', 'readAloud', 'voiceId', 'language']) {
        if (!(k in input)) continue;
        if (input[k] === null) delete next[k]; else next[k] = input[k];
      }
      if ('say' in input) {
        if (input.say === null) delete next.say;
        else if (input.say && typeof input.say === 'object' && !Array.isArray(input.say)) {
          const say = { ...(cur.say || {}) };
          for (const [w, s] of Object.entries(input.say)) { if (s === null) delete say[w]; else say[w] = s; }
          next.say = say;
        } else next.say = input.say;
      }
      const problems = m.voiceProblems(next);
      if (problems.length) return res.status(400).type('text/plain').send(`Nothing saved — ${problems.join('; ')}.`);
      next = m.tidyVoice(next);
    }

    if (sameJson(next, current.voice)) {
      return sendText(res, ['Nothing to change.', '', ...(await voiceLines(urls(req).base, agent))].join('\n'));
    }
    const body = { ...current };
    if (next) body.voice = next; else delete body.voice;
    await saveAsNewVersion({
      res,
      kind: 'Agent',
      id: agent.name || agent.slug,
      body,
      description: input.description || `Voice: ${next && next.enabled ? 'on' : 'off'}`,
      normalize: b => normalizeAgentBody(b, agent),
      number: await builderProjects.nextAgentWideNumber(agent.id),
      saveFn: args => builderProjects.saveAgentVersionAs({ agentId: agent.id, ...args }),
      activateFn: ({ versionId }) => builderProjects.setAgentActive({ agentId: agent.id, versionId }),
      extra: b => {
        const r = m.resolveVoice(b.voice);
        return [
          `Voice is now ${r.enabled ? `ON — microphone ${r.record ? 'on' : 'off'}, Listen ${r.readAloud ? 'on' : 'off'}` : 'OFF'} in this version. Customers get it once it is published.`,
          `Full picture: GET ${urls(req).base}/agents/${agent.slug}/voice`,
        ];
      },
    });
  } catch (err) {
    console.error('[builder-mcp] voice write failed:', err);
    res.status(500).type('text/plain').send(`Could not change the voice: ${err.message}`);
  }
});

// ─── Field setup (task #1022) ──────────────────────────────────────
//
// What happens to a field after it was collected: `handling` on the field
// definition. The rules are builder/runtime/fieldHandling.js, reading and
// changing is builder/services/fieldSetup.js (shared with the management
// center); this is only their text.

function keepFieldSetup(req, agent, body) {
  const kept = fieldSetup.keep(body, [agent, ...(agent.crews || [])]);
  if (!kept.problems) return { body: kept.body };
  return { refusal: `Nothing saved — field setup has problems:\n- ${kept.problems.join('\n- ')}\n\nLeave \`handling\` out of a field to keep its current setup (or use POST ${urls(req).base}/agents/${agent.slug}/field-setup).` };
}

const HANDLING_WORDS = {
  steps: { value: 'the value', part: 'part of it (last 4 digits, or the first word)', code: 'a code instead', nothing: 'nothing (only that it was collected)' },
  save: { value: 'the value', steps: 'only what the steps got', none: 'not saved (only that it was collected)' },
  message: { keep: 'keep', hide: 'hide the value in it', remove: 'remove its text' },
};

function fieldSetupLines(base, v) {
  const lines = [`Version v${v.version} (the active, editable one).`, ''];
  const groups = new Map();
  for (const f of v.fields) {
    const key = f.crewId ? `Crew ${f.crewName} (${f.crewId})` : 'The agent';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  if (groups.size === 0) lines.push('This agent has no fields.');
  for (const [title, fields] of groups) {
    lines.push(`${title}${fields[0].live === 'at_once' ? ' — never published, so customers run the active version: a change here applies AT ONCE' : ''}:`);
    for (const f of fields) {
      lines.push(!f.canHandle ? `- ${f.field} — pinned: set by the author, nothing to set up`
        : `- ${f.field} (${f.source} ${f.type})${f.set ? '' : ' — as always'}: next steps get ${HANDLING_WORDS.steps[f.handling.steps]} · saved: ${HANDLING_WORDS.save[f.handling.save]} · the message: ${HANDLING_WORDS.message[f.handling.message]}${f.canHide ? '' : ' (hide not possible: only an Explicit String or Integer)'}`);
    }
    lines.push('');
  }
  lines.push(
    `Change: POST ${base}/agents/${v.agent.slug}/field-setup { "field": "<name>", "handling": { "steps"?, "save"?, "message"? } } — only the keys you send; null = back to as always. Several at once: { "changes": [ { "field", "handling", "crew"? } ] }. "crew" (its id, or null for the agent) only when the name exists in more than one place.`,
    'Every change is a new active version. Customers get it after Publish, except where it says AT ONCE.',
  );
  return lines;
}

function fieldSetupFail(res, err, what) {
  if (err instanceof fieldSetup.FieldSetupError) {
    return res.status(err.status).type('text/plain').send(`${err.status === 404 ? '' : 'Nothing saved — '}${err.message}`);
  }
  console.error(`[builder-mcp] ${what} failed:`, safeError(err));
  return res.status(500).type('text/plain').send(`Could not ${what}.`);
}

router.get('/agents/:slug/field-setup', async (req, res) => {
  try {
    const v = await fieldSetup.read({ slug: req.params.slug });
    sendText(res, [`# Field setup of ${v.agent.name}`, '', ...fieldSetupLines(urls(req).base, v)].join('\n'));
  } catch (err) { fieldSetupFail(res, err, 'read the field setup'); }
});

router.post('/agents/:slug/field-setup', async (req, res) => {
  try {
    const input = req.body || {};
    const unknown = Object.keys(input).filter(k => !['field', 'crew', 'handling', 'changes', 'description'].includes(k));
    if (unknown.length) return res.status(400).type('text/plain').send(`Nothing saved — unknown key(s): ${unknown.join(', ')}. Send { field, handling, crew? } or { changes: [...] }, and optionally description.`);
    const list = Array.isArray(input.changes) ? input.changes : [input];
    const changes = list.map(c => ({ field: c && c.field, handling: c && c.handling, ...(c && Object.prototype.hasOwnProperty.call(c, 'crew') ? { crewId: c.crew } : {}) }));
    const v = await fieldSetup.change({ slug: req.params.slug, changes, description: input.description ? String(input.description) : null });
    sendText(res, [
      v.saved ? `Saved as v${v.version}: ${v.changed.map(c => c.field).join(', ')}. The Builder opens it. Publishing is a separate step you cannot reach.` : 'Nothing to change.',
      '',
      ...fieldSetupLines(urls(req).base, v),
    ].join('\n'));
  } catch (err) { fieldSetupFail(res, err, 'change the field setup'); }
});

// ─── Data protection (task #986) ───────────────────────────────────
//
// Agent settings: `dataProtection` in the agent body. Crew exception:
// `dataProtection: { detectors }` in a crew body, laid over the agent's for
// messages that arrive while that crew is the current one. The detector
// list and every rule are builder/protection/detectors.mjs — the SAME file
// the server gate and the browser check use.

/**
 * The keep-rule for a WHOLE body save: absent = keep `current`, null =
 * remove, anything else is checked. → { body } or { problems }.
 */
async function keepDataProtection(body, current, level) {
  if (!Object.prototype.hasOwnProperty.call(body, 'dataProtection')) {
    return { body: current ? { ...body, dataProtection: current } : body };
  }
  if (body.dataProtection === null) {
    const next = { ...body };
    delete next.dataProtection;
    return { body: next };
  }
  const m = await protection.load();
  const problems = level === 'crew'
    ? m.crewSettingsProblems(body.dataProtection)
    : m.agentSettingsProblems(body.dataProtection);
  return problems.length ? { problems } : { body };
}

/** Merge `patch` switches into `current` ones; null removes a switch. */
function mergeSwitches(current, patch) {
  const next = { ...(current || {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === null) delete next[k]; else next[k] = v;
  }
  return next;
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** "Israeli ID number (il_id)" */
function detectorLabel(m, id) {
  const det = m.DETECTORS.find(d => d.id === id);
  return det ? `${det.name.en} (${id})` : id;
}

/**
 * The lines the door shows about an agent's data protection: the agent's
 * settings, every crew's exception, and what applies in each crew.
 */
async function dataProtectionLines(base, agent) {
  const m = await protection.load();
  const dp = agent.dataProtection;
  const resolved = m.resolveSettings(dp, null);
  const published = (agent.versions || []).find(v => v.id === agent.publishedVersionId)?.body;
  const lines = [
    `Status: ${resolved.enabled ? 'ON' : 'OFF'} in the active (editable) version${dp ? '' : ' — not set (absent = off)'}.`,
    `Customers get the PUBLISHED version: ${!agent.publishedVersionId ? 'not published yet' : m.resolveSettings(published && published.dataProtection, null).enabled ? 'ON there' : 'OFF there'}.`,
    '',
    'Agent detectors (a detector you have not set takes its default):',
  ];
  const sw = (dp && dp.detectors) || {};
  for (const group of m.DETECTOR_GROUPS) {
    lines.push(`${group.name.en}:`);
    for (const det of m.DETECTORS.filter(d => d.group === group.id)) {
      const set = typeof sw[det.id] === 'boolean';
      const on = set ? sw[det.id] : det.defaultOn;
      lines.push(`- ${det.id}: ${on ? 'on' : 'off'}${set ? '' : ' (default)'} — ${det.name.en}: ${det.matches.en}`);
    }
  }
  lines.push(
    '',
    'Fixed message the customer sees:',
    `- he: ${resolved.blockedMessage.he}${dp && dp.blockedMessage && dp.blockedMessage.he ? '' : ' (built-in)'}`,
    `- en: ${resolved.blockedMessage.en}${dp && dp.blockedMessage && dp.blockedMessage.en ? '' : ' (built-in)'}`,
    '',
    'Per crew (applies to messages that arrive while it is the current crew):',
  );
  for (const crew of agent.crews || []) {
    const crewDp = crew.dataProtection;
    const r = m.resolveSettings(dp, crewDp);
    const exception = crewDp && crewDp.detectors && Object.keys(crewDp.detectors).length
      ? `exception ${JSON.stringify(crewDp.detectors)}`
      : 'follows the agent';
    const applies = !r.enabled ? 'nothing is checked (agent is OFF)' : r.detectorIds.length ? `checks ${r.detectorIds.join(', ')}` : 'checks nothing';
    lines.push(`- ${crew.name || crew.id} (${crew.id}): ${exception} → ${applies}`);
  }
  lines.push(
    '',
    `Change the agent: POST ${base}/agents/${agent.slug}/data-protection { "enabled": true|false, "detectors": { "<id>": true|false|null }, "blockedMessage": { "he": "...", "en": "..." } } — only what you send changes; { "clear": true } removes it.`,
    `Crew exception: POST ${base}/agents/${agent.slug}/crews/<crewId>/data-protection { "detectors": { "<id>": true|false|null } } — null = back to the agent's; { "clear": true } removes the exception.`,
    `Try a sentence: POST ${base}/protection/test { "text": "...", "agent": "${agent.slug}", "crewId": "<optional>" }. Blocks so far: ${base}/agents/${agent.slug}/protection-events.`,
    'Every change is a new version, not live until published.',
  );
  return lines;
}

async function loadAgentOr404(req, res) {
  const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
  const agent = project && project.agents[0];
  if (!agent) {
    res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    return null;
  }
  return agent;
}

router.get('/agents/:slug/data-protection', async (req, res) => {
  try {
    const agent = await loadAgentOr404(req, res);
    if (!agent) return;
    sendText(res, [
      `# Data protection of ${agent.name || agent.slug}`,
      '',
      ...(await dataProtectionLines(urls(req).base, agent)),
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] data-protection read failed:', err);
    res.status(500).type('text/plain').send(`Could not read data protection: ${err.message}`);
  }
});

router.post('/agents/:slug/data-protection', async (req, res) => {
  try {
    const agent = await loadAgentOr404(req, res);
    if (!agent) return;
    const m = await protection.load();
    const input = req.body || {};
    const allowed = ['enabled', 'detectors', 'blockedMessage', 'clear', 'description'];
    const unknown = Object.keys(input).filter(k => !allowed.includes(k));
    if (unknown.length) {
      return res.status(400).type('text/plain').send(`Nothing saved — unknown key(s): ${unknown.join(', ')}. Send any of: enabled, detectors, blockedMessage, clear, description.`);
    }
    const current = (agent.versions || []).find(v => v.id === agent.activeVersionId)?.body;
    if (!current) return res.status(409).type('text/plain').send('This agent has no active version to change. Open it in the Builder and save once.');

    let next;
    if (input.clear === true) {
      next = undefined;
    } else {
      const cur = current.dataProtection || {};
      next = { enabled: 'enabled' in input ? input.enabled : cur.enabled === true };
      const detectors = input.detectors === undefined ? cur.detectors
        : (input.detectors && typeof input.detectors === 'object' && !Array.isArray(input.detectors))
          ? mergeSwitches(cur.detectors, input.detectors) : input.detectors;
      if (detectors !== undefined && !(typeof detectors === 'object' && detectors && !Array.isArray(detectors) && Object.keys(detectors).length === 0)) next.detectors = detectors;
      const message = input.blockedMessage === undefined ? cur.blockedMessage
        : (input.blockedMessage && typeof input.blockedMessage === 'object' && !Array.isArray(input.blockedMessage))
          ? Object.fromEntries(Object.entries({ ...(cur.blockedMessage || {}), ...input.blockedMessage })
            .filter(([, v]) => !(v === null || (typeof v === 'string' && !v.trim()))))
          : input.blockedMessage;
      if (message !== undefined && !(typeof message === 'object' && message && !Array.isArray(message) && Object.keys(message).length === 0)) next.blockedMessage = message;
      const problems = m.agentSettingsProblems(next);
      if (problems.length) {
        return res.status(400).type('text/plain').send(`Nothing saved — ${problems.join('; ')}.`);
      }
      // Off with nothing else set == absent (empty == absent, like the Builder).
      if (next.enabled === false && !next.detectors && !next.blockedMessage) next = undefined;
    }

    if (sameJson(next, current.dataProtection)) {
      return sendText(res, [`Nothing to change.`, '', ...(await dataProtectionLines(urls(req).base, agent))].join('\n'));
    }
    const body = { ...current };
    if (next) body.dataProtection = next; else delete body.dataProtection;
    await saveAsNewVersion({
      res,
      kind: 'Agent',
      id: agent.name || agent.slug,
      body,
      description: input.description || `Data protection: ${next && next.enabled ? 'on' : 'off'}`,
      normalize: b => normalizeAgentBody(b, agent),
      number: await builderProjects.nextAgentWideNumber(agent.id),
      saveFn: args => builderProjects.saveAgentVersionAs({ agentId: agent.id, ...args }),
      activateFn: ({ versionId }) => builderProjects.setAgentActive({ agentId: agent.id, versionId }),
      extra: b => {
        const r = m.resolveSettings(b.dataProtection, null);
        return [
          `Data protection is now ${r.enabled ? `ON — checks ${r.detectorIds.join(', ') || 'nothing'}` : 'OFF'} in this version (before crew exceptions).`,
          `Full picture, crews included: GET ${urls(req).base}/agents/${agent.slug}/data-protection`,
        ];
      },
    });
  } catch (err) {
    console.error('[builder-mcp] data-protection write failed:', err);
    res.status(500).type('text/plain').send(`Could not change data protection: ${err.message}`);
  }
});

router.post('/agents/:slug/crews/:crewId/data-protection', async (req, res) => {
  try {
    const agent = await loadAgentOr404(req, res);
    if (!agent) return;
    const crew = (agent.crews || []).find(c => c.id === req.params.crewId);
    if (!crew) {
      const have = (agent.crews || []).map(c => `${c.id} (${c.name || 'unnamed'})`).join(', ') || 'none';
      return res.status(404).type('text/plain').send(`No crew "${req.params.crewId}" on ${agent.name || agent.slug}. Its crews are: ${have}`);
    }
    const m = await protection.load();
    const input = req.body || {};
    const unknown = Object.keys(input).filter(k => !['detectors', 'clear', 'description'].includes(k));
    if (unknown.length) {
      return res.status(400).type('text/plain').send(`Nothing saved — unknown key(s): ${unknown.join(', ')}. A crew can only override detectors: { "detectors": { "<id>": true|false|null } } or { "clear": true }.`);
    }
    const current = (crew.versions || []).find(v => v.id === crew.activeVersionId)?.body;
    if (!current) return res.status(409).type('text/plain').send('This crew has no active version to change. Open it in the Builder and save once.');

    let next;
    if (input.clear === true) {
      next = undefined;
    } else {
      if (!input.detectors || typeof input.detectors !== 'object' || Array.isArray(input.detectors)) {
        return res.status(400).type('text/plain').send('Send { "detectors": { "<id>": true | false | null } } (null = back to the agent\'s), or { "clear": true }.');
      }
      const detectors = mergeSwitches(current.dataProtection && current.dataProtection.detectors, input.detectors);
      next = Object.keys(detectors).length ? { detectors } : undefined;
      if (next) {
        const problems = m.crewSettingsProblems(next);
        if (problems.length) return res.status(400).type('text/plain').send(`Nothing saved — ${problems.join('; ')}.`);
      }
    }
    if (sameJson(next, current.dataProtection)) {
      return sendText(res, [`Nothing to change.`, '', ...(await dataProtectionLines(urls(req).base, agent))].join('\n'));
    }
    const body = { ...current };
    if (next) body.dataProtection = next; else delete body.dataProtection;
    const changed = Object.keys((input.detectors) || {}).join(', ');
    await saveCrewAsNewVersion({
      res,
      agent,
      crew,
      body,
      description: input.description || (next ? `Data protection exception: ${changed}` : 'Data protection: follow the agent'),
      extra: b => {
        const r = m.resolveSettings(agent.dataProtection, b.dataProtection);
        return [
          `This crew now ${b.dataProtection ? `overrides ${JSON.stringify(b.dataProtection.detectors)}` : 'follows the agent'} → ${!r.enabled ? 'nothing is checked while the agent is OFF' : r.detectorIds.length ? `checks ${r.detectorIds.join(', ')}` : 'checks nothing'}.`,
          `Full picture: GET ${urls(req).base}/agents/${agent.slug}/data-protection`,
        ];
      },
    });
  } catch (err) {
    console.error('[builder-mcp] crew data-protection write failed:', err);
    res.status(500).type('text/plain').send(`Could not change the crew exception: ${err.message}`);
  }
});

router.get('/protection/detectors', async (req, res) => {
  try {
    const m = await protection.load();
    sendText(res, [
      '# Data protection detectors',
      '',
      'Code only, no model. The same list runs in the customer\'s browser (before sending) and on the server (every channel).',
      '"default" = its switch when an agent turns protection on without setting it.',
      '',
      ...m.DETECTOR_GROUPS.flatMap(g => [
        `## ${g.name.en} (${g.id})`,
        ...m.DETECTORS.filter(d => d.group === g.id)
          .map(d => `- ${d.id} — ${d.name.en} / ${d.name.he} (default ${d.defaultOn ? 'on' : 'off'}): ${d.matches.en}`),
        '',
      ]),
      '',
      `Built-in message (he): ${m.DEFAULT_BLOCKED_MESSAGE.he}`,
      `Built-in message (en): ${m.DEFAULT_BLOCKED_MESSAGE.en}`,
      '',
      `Per agent: ${urls(req).base}/agents/<slug>/data-protection`,
    ].join('\n'));
  } catch (err) {
    res.status(500).type('text/plain').send(`Could not read the detectors: ${err.message}`);
  }
});

router.post('/protection/test', async (req, res) => {
  try {
    const m = await protection.load();
    const { text, agent: slug, crewId, detectors } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) {
      return res.status(400).type('text/plain').send('Send { "text": "a sentence to try", "agent": "<slug, optional>", "crewId": "<optional>", "detectors": ["<optional ids>"] }.');
    }
    let ids;
    const notes = [];
    if (Array.isArray(detectors) && detectors.length) {
      const bad = detectors.filter(d => !m.DETECTOR_IDS.includes(d));
      if (bad.length) return res.status(400).type('text/plain').send(`Unknown detector(s): ${bad.join(', ')}. Known: ${m.DETECTOR_IDS.join(', ')}.`);
      ids = detectors;
      notes.push(`Tried the detectors you named: ${ids.join(', ')}.`);
    } else if (slug) {
      const project = await builderProjects.hydrateProject({ agentSlug: slug });
      const agent = project && project.agents[0];
      if (!agent) return res.status(404).type('text/plain').send(`No agent with slug "${slug}".`);
      const crew = crewId ? (agent.crews || []).find(c => c.id === crewId) : null;
      if (crewId && !crew) return res.status(404).type('text/plain').send(`No crew "${crewId}" on ${agent.name || agent.slug}.`);
      const dp = agent.dataProtection || {};
      // Off agents are tried as if on, so a setting can be checked first.
      ids = m.resolveSettings({ ...dp, enabled: true }, crew && crew.dataProtection).detectorIds;
      notes.push(`Tried ${agent.name || agent.slug}${crew ? ` in crew ${crew.name || crew.id}` : ''} (active version): ${ids.join(', ') || 'no detectors'}.`);
      if (dp.enabled !== true) notes.push('Data protection is OFF on this agent — tried as if it were on.');
    } else {
      ids = m.DETECTOR_IDS;
      notes.push('Tried every detector.');
    }
    const hits = m.detect(text, ids);
    sendText(res, [
      hits.length
        ? `BLOCKED — ${hits.map(h => `${detectorLabel(m, h.id)} ×${h.count}`).join(', ')}.`
        : 'PASSES — no detector fired.',
      ...notes,
      'Nothing was stored, and the text is not repeated here.',
    ].join('\n'));
  } catch (err) {
    res.status(500).type('text/plain').send(`Could not run the test: ${err.message}`);
  }
});

router.get('/agents/:slug/protection-events', async (req, res) => {
  try {
    const agent = await loadAgentOr404(req, res);
    if (!agent) return;
    const m = await protection.load();
    const r = await protectionEvents.report({ agentSlug: agent.slug, days: req.query.days });
    const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
    const lines = [
      `# Data protection blocks — ${agent.name || agent.slug}, last ${r.days} days`,
      '',
      `${r.total} blocked message(s); ${r.mistakes} reported "blocked by mistake" (${pct(r.mistakes, r.total)}).`,
      `Where: browser ${r.bySide.client || 0}, server ${r.bySide.server || 0} · customer chat ${r.bySurface.live || 0}, Builder ${r.bySurface.builder || 0}, simulation ${r.bySurface.simulation || 0}, other ${r.bySurface.api || 0}.`,
    ];
    if (r.byDetector.length) {
      lines.push('', 'Per detector (a message can trip several):');
      for (const d of r.byDetector) lines.push(`- ${detectorLabel(m, d.id)}: ${d.blocks} block(s), ${d.mistakes} reported as a mistake (${pct(d.mistakes, d.blocks)})`);
    }
    if (r.recent.length) {
      lines.push('', `Latest ${r.recent.length} (newest first; the text is never kept):`);
      for (const e of r.recent) {
        lines.push(`- #${e.id} ${e.at} · ${e.side} · ${e.surface} · ${e.detectors.join(', ')}${e.conversationId ? ` · conversation ${e.conversationId}` : ''}${e.mistakeReportedAt ? ' · reported as a mistake' : ''}`);
      }
    }
    lines.push('', `Settings: ${urls(req).base}/agents/${agent.slug}/data-protection`);
    sendText(res, lines.join('\n'));
  } catch (err) {
    console.error('[builder-mcp] protection-events read failed:', err);
    res.status(500).type('text/plain').send(`Could not read the blocks: ${err.message}`);
  }
});

/**
 * The crew hierarchy (task #855) — the CREWS sidebar's manual tree: which
 * crew is SHOWN under which. Display only: the runtime never reads it, so
 * changing it can't change a conversation. Lives at `crewTree.parents` in
 * the agent body; written here IN PLACE into the active version (no new
 * version — the Builder does the same when someone drags a crew), so it
 * never appears as an agent change.
 */
router.get('/agents/:slug/crew-tree', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    sendText(res, [
      `# Crews of ${agent.name || agent.slug}, as the Builder's CREWS list shows them`,
      '',
      'Display only — this grouping never changes which crew runs. Routing comes from the rules / Transition Router.',
      '',
      crewTree.renderTree(agent) || '(no crews)',
      '',
      `As stored: ${JSON.stringify(agent.crewTree || { parents: {} })}`,
      '',
      `Change it: POST ${urls(req).base}/agents/${agent.slug}/crew-tree`,
      '{ "parents": { "<crewId>": "<parentCrewId>", "<crewId>": null }, "order": ["<crewId>", ...] }',
      '  parents — merged into the current tree; null = back to the top level; add "replace": true to send the whole tree',
      '  order   — optional, the sidebar order of the crews (siblings show in this order; crews left out keep their place after the listed ones)',
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] crew-tree read failed:', err);
    res.status(500).type('text/plain').send(`Could not read the crew tree: ${err.message}`);
  }
});

router.post('/agents/:slug/crew-tree', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    const { parents, replace, order } = req.body || {};
    if (parents !== undefined && (parents === null || typeof parents !== 'object' || Array.isArray(parents))) {
      return res.status(400).type('text/plain').send('Send { "parents": { "<crewId>": "<parentCrewId or null>" } } — an object.');
    }
    if (order !== undefined && !Array.isArray(order)) {
      return res.status(400).type('text/plain').send('"order" is a list of crew ids.');
    }
    if (parents === undefined && order === undefined) {
      return res.status(400).type('text/plain').send('Nothing to change — send "parents", "order" or both. Read the tree with GET on this URL.');
    }
    const crewIds = (agent.crews || []).map(c => c.id);
    const next = parents === undefined
      ? crewTree.parentsOf(agent.crewTree)
      : crewTree.applyPatch(crewTree.parentsOf(agent.crewTree), parents, replace === true);
    const problems = parents === undefined ? [] : crewTree.problemsOf(next, crewIds);
    for (const id of order || []) if (!crewIds.includes(id)) problems.push(`order: "${id}" is not a crew of this agent`);
    if (problems.length) {
      return res.status(400).type('text/plain').send(`Nothing saved:\n- ${problems.join('\n- ')}\n\nThe crews: ${(agent.crews || []).map(c => `${c.id} (${c.name || 'unnamed'})`).join(', ')}`);
    }
    if (parents !== undefined) {
      const tree = crewTree.treeValue(next);
      // The active version is what the Builder opens; the viewing one too
      // if it differs, so neither shows a stale tree.
      const versionIds = [...new Set([agent.activeVersionId, agent.viewingVersionId].filter(Boolean))];
      for (const versionId of versionIds) {
        await builderProjects.setAgentCrewTree({ agentId: agent.id, versionId, crewTree: tree });
      }
      agent.crewTree = tree;
    }
    if (order) {
      const full = [...new Set([...order, ...crewIds])];
      await builderProjects.reorderCrews({ agentId: agent.id, crewIds: full });
      const byId = new Map(agent.crews.map(c => [c.id, c]));
      agent.crews = full.map(id => byId.get(id));
    }
    sendText(res, [
      'Saved, in place — no new version, and nothing about how the agent runs changed (the tree is display only).',
      'Anyone with the Builder open sees it after a reload.',
      '',
      crewTree.renderTree(agent),
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] crew-tree write failed:', err);
    res.status(500).type('text/plain').send(`Could not save the crew tree: ${err.message}`);
  }
});

/**
 * Model route (#984) — Direct or Vertex. Read: the route, whether this
 * server can run Vertex, and every add-on that can't run there. Write: a
 * NEW agent version with `modelRoute` set (Direct = the key removed, as
 * the Builder stores it) — it changes the runtime, so it is versioned like
 * any body save, made active, never published.
 */
router.get('/agents/:slug/model-route', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    sendText(res, [
      `# Model route of ${agent.name || agent.slug}`,
      '',
      ...modelRouteLines(urls(req).base, agent, agent, agent.crews),
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] model-route read failed:', err);
    res.status(500).type('text/plain').send(`Could not read the model route: ${err.message}`);
  }
});

router.post('/agents/:slug/model-route', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    const route = req.body && req.body.route;
    if (route !== 'vertex' && route !== 'direct') {
      return res.status(400).type('text/plain').send('Send { "route": "vertex" } or { "route": "direct" }.');
    }
    const current = (agent.versions || []).find(v => v.id === agent.activeVersionId)?.body;
    if (!current) return res.status(409).type('text/plain').send('This agent has no active version to change. Open it in the Builder and save once.');
    if (modelRoute.routeOfAgentBody(current) === route) {
      return sendText(res, [`Nothing to change — the route is already ${route}.`, '', ...modelRouteLines(urls(req).base, agent, current, agent.crews)].join('\n'));
    }
    const body = { ...current };
    if (route === 'vertex') body.modelRoute = 'vertex'; else delete body.modelRoute;
    await saveAsNewVersion({
      res,
      kind: 'Agent',
      id: agent.name || agent.slug,
      body,
      description: req.body.description || `Model route: ${route === 'vertex' ? 'Vertex' : 'Direct'}`,
      normalize: b => normalizeAgentBody(b, agent),
      number: await builderProjects.nextAgentWideNumber(agent.id),
      saveFn: args => builderProjects.saveAgentVersionAs({ agentId: agent.id, ...args }),
      activateFn: ({ versionId }) => builderProjects.setAgentActive({ agentId: agent.id, versionId }),
      extra: b => modelRouteLines(urls(req).base, agent, b, agent.crews),
    });
  } catch (err) {
    console.error('[builder-mcp] model-route write failed:', err);
    res.status(500).type('text/plain').send(`Could not change the model route: ${err.message}`);
  }
});

/**
 * The agent's thinking domains (#1073) — the list behind the Builder's
 * Thinking page, without reading the whole body. Definitions only; results
 * are in /conversations/<id>/state.
 */
router.get('/agents/:slug/thinking', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    const groups = listThinkingDomains(agent);
    sendText(res, [
      `# Thinking domains of ${agent.name || agent.slug}`,
      '',
      'domain — add-on name · type · on / off. "shared" = several add-ons write this domain; it holds one result, from whichever ran last.',
      '',
      ...(groups.length === 0 ? ['(no thinking domains)'] : groups.flatMap(g => [
        `## ${g.crew}${g.crewId ? ` (${g.crewId})` : ''}`,
        ...g.domains.map(d => `- \`${d.domain}\` — ${d.name} · ${d.type} · ${d.on ? 'on' : 'off'}${d.shared ? ' · shared' : ''}`),
        '',
      ])),
      `What they hold in a conversation: ${urls(req).base}/conversations/<id>/state ("thinking", "thinkingWriters").`,
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] thinking domains failed:', err);
    res.status(500).type('text/plain').send(`Could not read the thinking domains: ${err.message}`);
  }
});

/**
 * The Spec (task #870): the project spec, the agent and crew specs, and
 * the text of every file attached to the agent's Spec. Guidance for
 * whoever builds the agent — the running agent never sees any of it.
 */
router.get('/agents/:slug/spec', async (req, res) => {
  try {
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) {
      return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    }
    const { listSpecFiles, renderSpecFiles, renderTkbNotes } = require('../services/specFiles');
    const files = await listSpecFiles(agent.id);
    const tkbNotes = await renderTkbNotes(agent.id, agent.enums);
    const crewSpecs = (agent.crews || []).filter(c => (c.spec || '').trim());
    sendText(res, [
      `Spec of "${agent.name || agent.slug}" — what it should be, for the people and assistants building it.`,
      'The running agent never sees this.',
      '',
      '## Project spec', (project.spec || '').trim() || '(empty)',
      '',
      '## Agent spec', (agent.spec || '').trim() || '(empty)',
      ...(crewSpecs.length ? ['', '## Crew specs', ...crewSpecs.map(c => `### ${c.name}\n${c.spec.trim()}`)] : []),
      '',
      `## Attached files (${files.length})`,
      files.length ? renderSpecFiles(files) : '(none)',
      '',
      '## Targeted KB notes & files — the author\'s knowledge map (sources, overlaps)',
      tkbNotes || '(none)',
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] spec failed:', err);
    res.status(500).type('text/plain').send(`Could not read the spec: ${err.message}`);
  }
});

// ─── Knowledge bases (task #868) ───────────────────────────────────
//
// Reads are the same functions Alfred's KB tools call, so what the
// assistant sees here and what Alfred sees can't disagree. The one write
// — connecting a KB to an agent — is add-only and refuses anything that
// isn't a real KB in this environment: an assistant must never be able to
// wire an agent to a KB that doesn't exist (that is exactly how a
// retriever ends up "MISSING" and silently finding nothing).

router.get('/kbs', async (req, res) => {
  try {
    sendText(res, await alfredTools.listKnowledgeBases());
  } catch (err) {
    console.error('[builder-mcp] kbs failed:', err);
    res.status(500).type('text/plain').send(`Could not list knowledge bases: ${err.message}`);
  }
});

router.get('/agents/:slug/kbs', async (req, res) => {
  try {
    const out = await alfredTools.agentKnowledgeBases(req.params.slug);
    if (out.startsWith('No agent with slug')) return res.status(404).type('text/plain').send(`${out} Fetch ../agents for the list.`);
    sendText(res, out);
  } catch (err) {
    console.error('[builder-mcp] agent kbs failed:', err);
    res.status(500).type('text/plain').send(`Could not read that agent's knowledge bases: ${err.message}`);
  }
});

router.get('/kbs/:namespace/files', async (req, res) => {
  try {
    const out = await alfredTools.listKbFiles(req.params.namespace);
    if (!out.startsWith('Files in KB')) return res.status(404).type('text/plain').send(`${out} Fetch ../kbs for the list.`);
    sendText(res, out);
  } catch (err) {
    console.error('[builder-mcp] kb files failed:', err);
    res.status(500).type('text/plain').send(`Could not list that KB's files: ${err.message}`);
  }
});

router.get('/kbs/:namespace/files/:fileId', async (req, res) => {
  try {
    const out = await alfredTools.readKbFile(req.params.namespace, req.params.fileId);
    if (!out.startsWith('"')) return res.status(404).type('text/plain').send(out);
    sendText(res, out);
  } catch (err) {
    console.error('[builder-mcp] kb file failed:', err);
    res.status(500).type('text/plain').send(`Could not read that file: ${err.message}`);
  }
});

router.post('/agents/:slug/kbs', async (req, res) => {
  try {
    const namespace = String(req.body?.namespace || '').trim();
    if (!namespace) {
      return res.status(400).type('text/plain').send('Send { "namespace": "<kb name>" }. Fetch ../kbs for the names.');
    }
    const project = await builderProjects.hydrateProject({ agentSlug: req.params.slug });
    const agent = project && project.agents[0];
    if (!agent) {
      return res.status(404).type('text/plain').send(`No agent with slug "${req.params.slug}". Fetch ../agents for the list.`);
    }
    if (!(await alfredTools.kbExists(namespace))) {
      return res.status(404).type('text/plain').send(
        `There is no knowledge base "${namespace}" to connect — nothing was changed. ` +
        'Fetch ../kbs for the ones that exist. A KB is created by its first file: POST ../kbs/<name>/files.',
      );
    }
    const { kbLinks } = require('../../db/schema');
    const inserted = await require('../../services/db.pg').getDrizzle()
      .insert(kbLinks)
      .values({ indexName: alfredTools.KB_INDEX(), namespace, agentId: agent.id })
      .onConflictDoNothing()
      .returning({ id: kbLinks.id });
    const name = agent.name || agent.slug;
    sendText(res, [
      inserted.length
        ? `Connected "${namespace}" to ${name}. It now shows in the Builder for this agent.`
        : `"${namespace}" was already connected to ${name} — nothing changed.`,
      'Connecting only makes it visible. To make the agent actually search it, a KB Retriever addon must list it',
      'in config.kbNamespaces — edit the crew (or the agent cortex) and POST it back as usual.',
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] connect kb failed:', err);
    res.status(500).type('text/plain').send(`Could not connect that knowledge base: ${err.message}`);
  }
});

// ─── Knowledge-base files and test search (task #949) ─────────────
//
// Before these, creating a KB or uploading to one was admin-screen only,
// so an assistant asked to do it drove the browser. Same pipeline as the
// screen (services/kbLibrary.service) — a file indexed here is chunked,
// embedded and recorded exactly like one dropped there.

/** A KB name an assistant may write to: not HQ's, not a path. */
function badKbName(namespace) {
  if (!namespace || namespace.length > 64 || /[\/\\]/.test(namespace) || namespace === '__default__') {
    return 'A knowledge base name is 1–64 characters, without slashes.';
  }
  if (namespace === 'hq') return '"hq" is Lybi HQ\'s internal knowledge, not an agent knowledge base.';
  return null;
}

router.post('/kbs/:namespace/files', async (req, res) => {
  try {
    const namespace = String(req.params.namespace || '').trim();
    const bad = badKbName(namespace);
    if (bad) return res.status(400).type('text/plain').send(bad);
    const b = req.body || {};
    const fileName = String(b.fileName || '').trim();
    if (!fileName || /[\/\\]/.test(fileName) || !fileName.includes('.')) {
      return res.status(400).type('text/plain').send(
        'Send { "fileName": "name.ext", "text": "..." } for a text file (.txt, .md, .csv, .json), ' +
        'or { "fileName": "name.ext", "base64": "..." } for any file (.pdf, .docx, .xlsx too). ' +
        'The extension decides how it is read.');
    }
    if ((b.text == null) === (b.base64 == null)) {
      return res.status(400).type('text/plain').send('Send exactly one of "text" or "base64".');
    }
    const buffer = b.text != null ? Buffer.from(String(b.text), 'utf8') : Buffer.from(String(b.base64), 'base64');
    if (!buffer.length) return res.status(400).type('text/plain').send('The file is empty.');

    const kbLibrary = require('../../services/kbLibrary.service');
    const before = await kbLibrary.listFiles(namespace);
    const replacing = b.replace ? before.filter(f => f.fileName === fileName) : [];
    const sameName = !b.replace && before.some(f => f.fileName === fileName);

    const out = await kbLibrary.indexFile({
      namespace, buffer, fileName, mimetype: '', size: buffer.length,
      chunkSize: parseInt(b.chunkSize) || 1000,
      chunkOverlap: parseInt(b.chunkOverlap) || 200,
    });
    // Only after the new copy is in — a failed upload never loses the old one.
    for (const f of replacing) await kbLibrary.deleteFile(namespace, f.fileId);

    sendText(res, [
      before.length
        ? `Added "${fileName}" to "${namespace}" — file ${out.fileId}, ${out.vectorCount} chunks.`
        : `Created knowledge base "${namespace}" with "${fileName}" — file ${out.fileId}, ${out.vectorCount} chunks.`,
      replacing.length ? `Replaced the previous "${fileName}" (${replacing.map(f => `file ${f.fileId}`).join(', ')}).` : '',
      sameName ? `Note: "${fileName}" was already in this KB, so it is there twice now. Send "replace": true to swap it instead, or delete the old file id.` : '',
      before.length ? '' : `An agent reads it only once it is connected (POST ../agents/<slug>/kbs) and a KB Retriever lists "${namespace}" in config.kbNamespaces.`,
      `Try it: POST ${urls(req).base}/kbs/search { "namespaces": ["${namespace}"], "query": "..." }`,
    ].filter(Boolean).join('\n'));
  } catch (err) {
    console.error('[builder-mcp] kb upload failed:', err);
    res.status(500).type('text/plain').send(`Could not add that file: ${err.message}`);
  }
});

router.delete('/kbs/:namespace/files/:fileId', async (req, res) => {
  try {
    const namespace = String(req.params.namespace || '').trim();
    const bad = badKbName(namespace);
    if (bad) return res.status(400).type('text/plain').send(bad);
    const gone = await require('../../services/kbLibrary.service').deleteFile(namespace, req.params.fileId);
    if (!gone) {
      return res.status(404).type('text/plain').send(`No file ${req.params.fileId} in "${namespace}". Fetch ../kbs/${namespace}/files for the ids.`);
    }
    sendText(res, `Deleted "${gone.fileName}" (file ${req.params.fileId}) from "${namespace}".`);
  } catch (err) {
    console.error('[builder-mcp] kb file delete failed:', err);
    res.status(500).type('text/plain').send(`Could not delete that file: ${err.message}`);
  }
});

/** Every KB Retriever on the agent — cortex and crews — with where it sits. */
function retrieversOf(agent) {
  const out = [];
  const take = (where, addons) => {
    for (const a of Array.isArray(addons) ? addons : []) {
      if (a?.pluginId === 'kb-retriever') out.push({ where, name: a.config?.name || a.config?.domain || 'KB Retriever', config: a.config || {} });
    }
  };
  take('agent cortex', agent.cortex);
  for (const c of agent.crews || []) take(`crew "${c.name || c.id}"`, c.addons);
  return out;
}

router.post('/kbs/search', async (req, res) => {
  try {
    const b = req.body || {};
    const query = String(b.query || '').trim();
    if (!query) {
      return res.status(400).type('text/plain').send('Send { "query": "...", "namespaces": ["<kb>"] } — or "agent" + "retriever" to search exactly as one of its KB Retrievers does.');
    }

    // Defaults are the KB Retriever's own; a named retriever supplies its config.
    let cfg = { kbNamespaces: [], topK: 5, minScore: 0.3, maxTokens: 3000, format: 'text' };
    let from = '';
    if (b.agent) {
      const project = await builderProjects.hydrateProject({ agentSlug: String(b.agent) });
      const agent = project && project.agents[0];
      if (!agent) return res.status(404).type('text/plain').send(`No agent with slug "${b.agent}".`);
      const all = retrieversOf(agent);
      // Names are typed by people — "Account opening " is a real one.
      const pick = b.retriever ? all.filter(r => r.name.trim() === String(b.retriever).trim()) : all;
      if (pick.length !== 1) {
        const list = all.map(r => `- "${r.name}" (${r.where}) → ${(r.config.kbNamespaces || []).join(', ') || 'no KB'}`).join('\n');
        return res.status(400).type('text/plain').send(all.length
          ? `${agent.name || agent.slug} has these KB Retrievers:\n${list}\nName one in "retriever".`
          : `${agent.name || agent.slug} has no KB Retriever.`);
      }
      cfg = { ...cfg, ...pick[0].config };
      from = `as "${pick[0].name}" (${pick[0].where}) searches`;
    }
    const namespaces = Array.isArray(b.namespaces) && b.namespaces.length ? b.namespaces.map(String) : (cfg.kbNamespaces || []);
    if (!namespaces.length) return res.status(400).type('text/plain').send('No knowledge base to search: send "namespaces", or a retriever that lists some.');
    const num = (v, d) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
    const topK = num(b.topK, num(cfg.topK, 5));
    const minScore = num(b.minScore, num(cfg.minScore, 0.3));
    const maxTokens = num(b.maxTokens, num(cfg.maxTokens, 3000));

    const kbService = require('../../services/kb.vectorStore.service');
    const r = await kbService.query(namespaces, query, { topK, scoreThreshold: minScore, maxTokens });
    const hits = Array.isArray(r.results) ? r.results : [];
    const { formatHits } = require('../plugins/kbRetriever/addon.kbRetriever');
    sendText(res, [
      `Search ${from || `of ${namespaces.join(', ')}`} — "${query}" · topK ${topK} · minScore ${minScore} · maxTokens ${maxTokens}`,
      `${hits.length} chunk${hits.length === 1 ? '' : 's'}:`,
      ...hits.map((h, i) => `\n[${i + 1}] ${Number(h.score).toFixed(3)} · ${h.namespace} · ${h.fileName} · chunk ${h.chunkIndex}\n${h.text}`),
      '',
      hits.length
        ? `--- What the prompt gets in {{kb:${cfg.domain || cfg.name || 'NAME'}}} ---\n${formatHits(hits, cfg.format === 'structured')}`
        : `Nothing passed minScore ${minScore}. The prompt gets: ${cfg.emptyText || 'No relevant information was found in the knowledge base.'}`,
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] kb search failed:', err);
    res.status(500).type('text/plain').send(`Could not search: ${err.message}`);
  }
});

// ─── Partner domains ───────────────────────────────────────────────
//
// A design partner building their own chat face in a browser needs their
// site allowed by CORS. They register it here with a secret Shlomi hands
// out (`PARTNER_DOMAIN_SECRET`, set on the server). No secret configured
// means registration is off — the safe default for a deploy that precedes
// setting it.

const crypto = require('crypto');
const partnerOrigins = require('../../services/partner-origins.service');

function secretOk(given) {
  const expected = process.env.PARTNER_DOMAIN_SECRET || '';
  if (!expected) return null;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function guard(res, secret) {
  const ok = secretOk(secret);
  if (ok === null) {
    res.status(503).type('text/plain').send('Adding domains is not switched on for this server.');
    return false;
  }
  if (!ok) {
    res.status(403).type('text/plain').send('That secret is not right. Ask Shlomi for the partner secret.');
    return false;
  }
  return true;
}

router.get('/domains', async (req, res) => {
  if (!guard(res, req.query.secret)) return;
  try {
    const list = await partnerOrigins.list();
    sendText(res, list.length ? ['Partner domains allowed:', '', ...list.map(o => `- ${o}`)].join('\n') : 'No partner domains yet.');
  } catch (err) {
    res.status(500).type('text/plain').send(`Could not read the domains: ${err.message}`);
  }
});

router.post('/domains', async (req, res) => {
  const b = req.body || {};
  if (!guard(res, b.secret)) return;
  const origin = partnerOrigins.normalize(b.origin);
  if (!origin) {
    return res.status(400).type('text/plain').send(
      'Send "origin" as the site address only, e.g. "https://chat.example.com" — https, no path. (http://localhost is fine for development.)',
    );
  }
  try {
    const { added } = await partnerOrigins.add(origin);
    sendText(res, added
      ? `Added ${origin}. A page on that site can now call this server from the browser — allow up to a minute to take effect everywhere.`
      : `${origin} was already allowed.`);
  } catch (err) {
    console.error('[builder-mcp] add domain failed:', err);
    res.status(500).type('text/plain').send(`Could not add the domain: ${err.message}`);
  }
});

router.delete('/domains', async (req, res) => {
  const b = req.body || {};
  if (!guard(res, b.secret)) return;
  const origin = partnerOrigins.normalize(b.origin);
  if (!origin) return res.status(400).type('text/plain').send('Send the "origin" to remove.');
  try {
    const removed = await partnerOrigins.remove(origin);
    sendText(res, removed ? `Removed ${origin}.` : `${origin} was not on the list.`);
  } catch (err) {
    res.status(500).type('text/plain').send(`Could not remove the domain: ${err.message}`);
  }
});

// ─── The LYBI task board ───────────────────────────────────────────
//
// The LYBI board only — `task.service` over the platform DB, the same
// board as /api/tasks. NOT the Aspect/IC board (`/api/taskboard`,
// aspect_tasks_db), which is a different product with its own people.
//
// Identity is a name the person gives their assistant, exactly as on the
// board itself (which takes it from a "who are you?" picker). There is no
// auth anywhere on the board, so "only edit what you opened" prevents
// mistakes rather than impersonation — the same trust model as the board.
//
// Names are resolved against the roster (`task_assignees`) and stored in
// the roster's own spelling. That matters more than it looks: attention,
// notifications and the digest email all match on the opener's name, so a
// task opened under any other string is silently invisible to its owner.
// The Quick Bug button already does this by storing a browser id.

const taskService = require('../../services/task.service');
const commentsService = require('../../services/comments.service');
const taskAttachments = require('../../services/taskAttachments.service');

const fileSize = n => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Content type from the extension — assistants send bytes, not a type. */
const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', mp4: 'video/mp4', mp3: 'audio/mpeg',
};

const TASK_TYPES = ['bug', 'feature', 'task', 'idea', 'test', 'read'];
const TASK_PRIORITIES = ['low', 'medium', 'high', 'critical', 'blocker'];
/** Sidebar items that live on the board table but are not work. */
const NON_WORK_TYPES = new Set(['goal', 'agenda']);
/**
 * What an opener may change on their own task. Status, assignee and the
 * release notes are deliberately absent: in the board's flow, moving to
 * Done and writing What changed belong to the assignee, and releasing to
 * Shlomi.
 */
const OPENER_EDITABLE = ['title', 'description', 'priority', 'type', 'dueDate'];

async function rosterNames() {
  return (await taskService.getAssignees()).map(a => a.name);
}

/** The roster's exact spelling for a claimed name, or null. */
async function resolvePerson(name) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return null;
  return (await rosterNames()).find(n => n.toLowerCase() === wanted) || null;
}

/**
 * The person a write is made by. Through a personal link it is the link's
 * owner, whatever name was sent; otherwise the name sent, as before.
 * `roster` = it must be a name on the board (tasks).
 */
async function writer(req, claimed, { roster = false } = {}) {
  const owner = linkOwner(req);
  if (!owner) return resolvePerson(claimed);
  return people.rosterNameOf(owner.person, await rosterNames()) || (roster ? null : owner.name);
}

async function unknownPerson(res, name) {
  const names = await rosterNames();
  const owner = linkOwner(res.req);
  if (owner) {
    return res.status(400).type('text/plain').send(
      `${owner.email} is not on the LYBI board yet, so nothing can be opened or changed in their name. Tell the person to ask Shlomi to add them.`,
    );
  }
  return res.status(400).type('text/plain').send(
    `"${name || ''}" is not on the board. Ask the person which of these they are: ${names.join(', ')}.`,
  );
}

// Board descriptions are HTML; assistants write Markdown. Both directions
// live in one module so the conversion can be tested on its own (#931).
const { textToBoardHtml: textToHtml, boardHtmlToText: htmlToText } = require('../services/boardHtml');

function taskLine(t) {
  const bits = [`#${t.id} ${t.title}`, t.status, t.type, t.priority];
  if (t.assignee) bits.push(`assignee ${t.assignee}`);
  if (t.opener) bits.push(`opened by ${t.opener}`);
  if (t.isCompleted) bits.push('closed');
  return `- ${bits.join(' · ')}`;
}

router.get('/people', async (_req, res) => {
  try {
    sendText(res, [
      'People on the LYBI board — use these exact names:',
      '',
      ...(await rosterNames()).map(n => `- ${n}`),
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] people failed:', err);
    res.status(500).type('text/plain').send(`Could not read the roster: ${err.message}`);
  }
});

/**
 * The board, compact. Closed tasks and sidebar items (goals, agenda) are
 * left out unless asked for — the live board is several hundred rows, and
 * almost every question is about open work.
 */
router.get('/tasks', async (req, res) => {
  try {
    const { assignee, status, type, priority, opener, all } = req.query;
    const openerName = opener ? await resolvePerson(opener) : null;
    if (opener && !openerName) return unknownPerson(res, opener);
    const assigneeName = assignee ? (await resolvePerson(assignee)) || assignee : undefined;

    let rows = await taskService.getTasks({ assignee: assigneeName, status, type, priority });
    rows = rows.filter(t => !NON_WORK_TYPES.has(t.type));
    if (!all) rows = rows.filter(t => !t.isCompleted);
    if (openerName) rows = rows.filter(t => (t.opener || '').toLowerCase() === openerName.toLowerCase());

    const shown = rows.slice(0, 150);
    sendText(res, [
      `${rows.length} task${rows.length === 1 ? '' : 's'}${all ? '' : ' (closed ones hidden — add all=1)'}, newest first.`,
      rows.length > shown.length ? `Showing the first ${shown.length}; narrow with assignee, status, type, priority or opener.` : '',
      '',
      ...shown.map(taskLine),
    ].filter(l => l !== null).join('\n'));
  } catch (err) {
    console.error('[builder-mcp] tasks failed:', err);
    res.status(500).type('text/plain').send(`Could not read the board: ${err.message}`);
  }
});

/**
 * "Does anything need my attention?"
 *
 * Delegates to the board's own definition (`getTasksNeedingAttention`) —
 * the same one behind the board's badge and the digest email — rather
 * than a second copy that would drift. Registered before `/tasks/:id` so
 * "attention" is not read as a task id.
 */
router.get('/tasks/attention', async (req, res) => {
  try {
    const name = await (req.query.name ? resolvePerson(req.query.name) : writer(req, null, { roster: true }));
    if (!name) return unknownPerson(res, req.query.name);

    const ids = await commentsService.getTasksNeedingAttention(name);
    if (!ids.length) return sendText(res, `Nothing needs ${name}'s attention right now.`);

    const out = [`${ids.length} task${ids.length === 1 ? '' : 's'} need${ids.length === 1 ? 's' : ''} ${name}'s attention:`, ''];
    for (const id of ids) {
      const t = await taskService.getTask(id);
      if (!t) continue;
      const comments = await commentsService.getComments(id);
      const last = comments[comments.length - 1];
      out.push(taskLine(t));
      out.push(last
        ? `    last comment by ${last.author}: ${htmlToText(last.content).slice(0, 240)}`
        : '    a "read" task assigned to them, not yet marked read');
    }
    out.push('', `Open any of them with ${urls(req).base}/tasks/<id> for the full thread.`);
    sendText(res, out.join('\n'));
  } catch (err) {
    console.error('[builder-mcp] attention failed:', err);
    res.status(500).type('text/plain').send(`Could not work out attention: ${err.message}`);
  }
});

router.get('/tasks/:id', async (req, res) => {
  try {
    const t = await taskService.getTask(Number(req.params.id));
    if (!t) return res.status(404).type('text/plain').send(`No task #${req.params.id} on the LYBI board.`);
    const comments = await commentsService.getComments(t.id);
    const files = await taskAttachments.list(t.id);
    sendText(res, [
      `# #${t.id} ${t.title}`,
      '',
      `Status ${t.status} · ${t.type} · ${t.priority} priority · assignee ${t.assignee || 'nobody'} · opened by ${t.opener || 'unknown'}${t.isCompleted ? ' · closed' : ''}`,
      t.dueDate ? `Due ${String(t.dueDate).slice(0, 10)}` : '',
      '',
      '## Description',
      '',
      htmlToText(t.description) || '(none)',
      ...(t.whatChanged ? ['', '## What changed', '', t.whatChanged] : []),
      ...(files.length ? ['', `## Files (${files.length})`, '',
        ...files.map(f => `- file ${f.id} · ${f.fileName} · ${fileSize(f.sizeBytes)} · ${f.uploadedBy || 'unknown'}, ${new Date(f.createdAt).toISOString().slice(0, 16).replace('T', ' ')} · ${urls(req).origin}/api/tasks/${t.id}/attachments/${f.id}`)] : []),
      '',
      `## Comments (${comments.length})`,
      '',
      ...(comments.length ? comments.map(c => {
        const likes = (c.likedBy || []).length ? `  [liked by ${c.likedBy.join(', ')}]` : '';
        return `**${c.author}** — ${new Date(c.createdAt).toISOString().slice(0, 16).replace('T', ' ')}${likes}\n${htmlToText(c.content)}\n`;
      }) : ['(none)']),
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] task failed:', err);
    res.status(500).type('text/plain').send(`Could not read that task: ${err.message}`);
  }
});

/**
 * Open a task. `opener` is required and must be on the roster; the
 * assignee is Shlomi or the opener themself, Shlomi by default. Assigning
 * to someone other than the opener notifies them, exactly as the board
 * does.
 */
router.post('/tasks', async (req, res) => {
  try {
    const b = req.body || {};
    const opener = await writer(req, b.opener, { roster: true });
    if (!opener) return unknownPerson(res, b.opener);

    const title = String(b.title || '').trim();
    if (!title) return res.status(400).type('text/plain').send('A task needs a "title".');

    const shlomi = (await resolvePerson('Shlomi')) || 'Shlomi';
    const assignee = b.assignee ? await resolvePerson(b.assignee) : shlomi;
    if (!assignee || ![shlomi, opener].includes(assignee)) {
      return res.status(400).type('text/plain').send(
        `A task opened here is assigned either to ${shlomi} or to the opener (${opener}). Anything else is arranged on the board itself.`,
      );
    }

    const type = b.type ? String(b.type).toLowerCase() : 'task';
    if (!TASK_TYPES.includes(type)) {
      return res.status(400).type('text/plain').send(`"type" is one of: ${TASK_TYPES.join(', ')}.`);
    }
    const priority = b.priority ? String(b.priority).toLowerCase() : 'medium';
    if (!TASK_PRIORITIES.includes(priority)) {
      return res.status(400).type('text/plain').send(`"priority" is one of: ${TASK_PRIORITIES.join(', ')}.`);
    }

    const task = await taskService.createTask({
      title,
      description: textToHtml(b.description),
      type,
      priority,
      status: 'todo',
      domain: 'general',
      assignee,
      opener,
      dueDate: b.dueDate || null,
    });

    sendText(res, [
      `Opened #${task.id} "${task.title}" — ${type}, ${priority} priority, assigned to ${assignee}.`,
      assignee !== opener ? `${assignee} has been notified.` : '',
      `${urls(req).base}/tasks/${task.id}`,
    ].filter(Boolean).join('\n'));
  } catch (err) {
    console.error('[builder-mcp] create task failed:', err);
    res.status(500).type('text/plain').send(`Could not open the task: ${err.message}`);
  }
});

/**
 * Edit a task — only its opener, only the fields in OPENER_EDITABLE.
 * Anything else in the body is refused by name rather than ignored, so an
 * assistant that tried to move a task to Done learns that it can't instead
 * of reporting success.
 */
/** Attach a file to a task (#954) — the same files the board shows under the description. */
router.post('/tasks/:id/files', async (req, res) => {
  try {
    const b = req.body || {};
    const by = await writer(req, b.by, { roster: true });
    if (!by) return unknownPerson(res, b.by);
    const fileName = String(b.fileName || '').trim();
    if (!fileName || /[\/\\]/.test(fileName)) {
      return res.status(400).type('text/plain').send('Send { "by": "<name>", "fileName": "name.ext", "text": "..." } — or "base64" in place of "text" for any file.');
    }
    if ((b.text == null) === (b.base64 == null)) {
      return res.status(400).type('text/plain').send('Send exactly one of "text" or "base64".');
    }
    const buffer = b.text != null ? Buffer.from(String(b.text), 'utf8') : Buffer.from(String(b.base64), 'base64');
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    let file;
    try {
      file = await taskAttachments.add(Number(req.params.id), { fileName, mimeType: MIME_BY_EXT[ext], buffer, uploadedBy: by });
    } catch (err) {
      return res.status(/^No task/.test(err.message) ? 404 : 400).type('text/plain').send(err.message);
    }
    sendText(res, `Attached "${file.fileName}" (file ${file.id}, ${fileSize(file.sizeBytes)}) to #${req.params.id}. It shows under the task's description on the board.`);
  } catch (err) {
    console.error('[builder-mcp] attach file failed:', err);
    res.status(500).type('text/plain').send(`Could not attach the file: ${err.message}`);
  }
});

router.delete('/tasks/:id/files/:fileId', async (req, res) => {
  try {
    const name = await taskAttachments.remove(Number(req.params.id), Number(req.params.fileId));
    if (name === null) return res.status(404).type('text/plain').send(`No file ${req.params.fileId} on #${req.params.id}. GET ../tasks/${req.params.id} lists its files.`);
    sendText(res, `Removed "${name}" from #${req.params.id}.`);
  } catch (err) {
    console.error('[builder-mcp] remove file failed:', err);
    res.status(500).type('text/plain').send(`Could not remove the file: ${err.message}`);
  }
});

router.patch('/tasks/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const name = await writer(req, b.name, { roster: true });
    if (!name) return unknownPerson(res, b.name);

    const t = await taskService.getTask(Number(req.params.id));
    if (!t) return res.status(404).type('text/plain').send(`No task #${req.params.id} on the LYBI board.`);
    if ((t.opener || '').toLowerCase() !== name.toLowerCase()) {
      return res.status(403).type('text/plain').send(
        `#${t.id} was opened by ${t.opener || 'someone else'}, not ${name}. Only the person who opened a task can edit it here — ${name} can still comment on it on the board.`,
      );
    }

    const refused = Object.keys(b).filter(k => k !== 'name' && !OPENER_EDITABLE.includes(k));
    if (refused.length) {
      return res.status(400).type('text/plain').send(
        `Can't change ${refused.join(', ')} from here — only ${OPENER_EDITABLE.join(', ')}. Status, assignee and release notes are changed on the board.`,
      );
    }

    const updates = {};
    for (const k of OPENER_EDITABLE) if (b[k] !== undefined) updates[k] = b[k];
    if (!Object.keys(updates).length) {
      return res.status(400).type('text/plain').send(`Nothing to change. Send any of: ${OPENER_EDITABLE.join(', ')}.`);
    }
    if (updates.title !== undefined && !String(updates.title).trim()) {
      return res.status(400).type('text/plain').send('A title cannot be empty.');
    }
    if (updates.type !== undefined) {
      updates.type = String(updates.type).toLowerCase();
      if (!TASK_TYPES.includes(updates.type)) {
        return res.status(400).type('text/plain').send(`"type" is one of: ${TASK_TYPES.join(', ')}.`);
      }
    }
    if (updates.priority !== undefined) {
      updates.priority = String(updates.priority).toLowerCase();
      if (!TASK_PRIORITIES.includes(updates.priority)) {
        return res.status(400).type('text/plain').send(`"priority" is one of: ${TASK_PRIORITIES.join(', ')}.`);
      }
    }
    if (updates.description !== undefined) updates.description = textToHtml(updates.description);

    const saved = await taskService.updateTask(t.id, { ...updates, updatedBy: name });
    sendText(res, `Updated #${saved.id} "${saved.title}" — changed ${Object.keys(updates).join(', ')}.`);
  } catch (err) {
    console.error('[builder-mcp] edit task failed:', err);
    res.status(500).type('text/plain').send(`Could not edit the task: ${err.message}`);
  }
});

// ─── Talking to an agent (task #894) ───────────────────────────────

/**
 * The building blocks an outside assistant uses to simulate conversations
 * by itself. Logic and the reasons behind it: services/mcpConversations.js.
 * A refusal the caller can fix carries `err.status` and a sentence.
 */
function simFail(res, err, what) {
  if (err && err.status) return res.status(err.status).type('text/plain').send(err.message);
  console.error(`[builder-mcp] ${what} failed:`, err);
  return res.status(500).type('text/plain').send(`Could not ${what}: ${err.message}`);
}

router.post('/agents/:slug/conversations', async (req, res) => {
  try {
    const b = req.body || {};
    const by = await writer(req, b.name);
    if (!by) return unknownPerson(res, b.name);
    res.status(201).json(await mcpConversations.startConversation({
      slug: req.params.slug,
      by,
      version: b.version,
      label: b.label,
      startCrew: b.startCrew,
      fields: b.fields,
    }));
  } catch (err) {
    simFail(res, err, 'start the conversation');
  }
});

router.post('/conversations/:id/messages', async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await mcpConversations.sendMessage({
      conversationId: req.params.id,
      text: b.text ?? b.userMessage ?? b.message,
    }));
  } catch (err) {
    simFail(res, err, 'send the message');
  }
});

// Real or test (#968) — only a simulation this door started can be marked.
router.post('/conversations/:id/audience', async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await mcpConversations.setAudience({ conversationId: req.params.id, audience: b.audience }));
  } catch (err) {
    simFail(res, err, 'mark the conversation');
  }
});

router.get('/conversations/:id/state', async (req, res) => {
  try {
    res.json(await mcpConversations.readState({ conversationId: req.params.id }));
  } catch (err) {
    simFail(res, err, 'read the conversation state');
  }
});

// ─── Simulation jobs (task #897) — the server runs the conversation ──

function simulationLine(j) {
  const bits = [
    `#${j.id}`, j.status, `"${j.label}"`,
    j.kind === 'script' ? `script, ${j.lines.length} lines` : `persona, user played by ${j.userModel}`,
    `version ${j.version}`, `${j.turns} turn${j.turns === 1 ? '' : 's'}`,
    j.by ? `by ${j.by}` : '', `conversation ${j.conversationId}`,
  ].filter(Boolean);
  if (j.stopped) bits.push(`stopped: ${j.stopped}`);
  if (j.error) bits.push(`error: ${j.error}`);
  return `- ${bits.join(' · ')}`;
}

router.post('/simulations', async (req, res) => {
  try {
    const b = req.body || {};
    const by = await writer(req, b.name);
    if (!by) return unknownPerson(res, b.name);
    const slug = String(b.agent || b.agentSlug || b.slug || '').trim();
    if (!slug) {
      return res.status(400).type('text/plain').send('Say which agent: { "agent": "<slug>" }. Fetch ../agents for the list.');
    }
    res.status(201).json(await simulationJobs.releaseJob({ slug, by, body: b }));
  } catch (err) {
    simFail(res, err, 'release the simulation');
  }
});

/** Today's simulation limits and use (#926) — check before releasing many. */
router.get('/simulations/limits', async (_req, res) => {
  try {
    const s = await require('../services/simulationLimits').summary();
    const l = s.limits;
    sendText(res, [
      '## Simulation limits — this environment, all agents (days reset at midnight UTC)',
      '',
      '| | today | limit |', '|---|---|---|',
      `| Simulated conversation turns | ${s.today.turns} | ${l.turnsPerDay} |`,
      `| Lines written as the simulated user | ${s.today.userReplies} | ${l.userRepliesPerDay} |`,
      `| Estimated spend of simulations | $${s.today.usd.toFixed(2)} | ${l.usdPerDay == null ? 'no dollar cap' : `$${l.usdPerDay}`} |`,
      `| Turns one persona simulation may run | — | ${l.maxTurnsPerSimulation} |`,
      '',
      'Reaching a limit refuses further simulated turns (429) until midnight UTC. The team changes',
      'these in Admin → Simulations → Limits — you cannot, and should not ask around them: tell the',
      'person what is left before releasing a large batch.',
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] simulation limits failed:', err);
    res.status(500).type('text/plain').send(`Could not read the limits: ${err.message}`);
  }
});

router.get('/simulations/:id', async (req, res) => {
  try {
    res.json(await simulationJobs.getJob(req.params.id));
  } catch (err) {
    simFail(res, err, 'read the simulation');
  }
});

router.get('/agents/:slug/simulations', async (req, res) => {
  try {
    const jobs = await simulationJobs.listJobs({ slug: req.params.slug, limit: req.query.limit });
    sendText(res, jobs.length
      ? [`Simulations of "${req.params.slug}", newest first:`, ...jobs.map(simulationLine)].join('\n')
      : `No simulations have been released for "${req.params.slug}" yet.`);
  } catch (err) {
    simFail(res, err, 'list the simulations');
  }
});

router.post('/simulate/user-reply', async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await mcpConversations.userReply({
      persona: b.persona,
      goal: b.goal,
      conversationId: b.conversationId,
      transcript: b.transcript,
      model: b.model,
    }));
  } catch (err) {
    simFail(res, err, 'write the user reply');
  }
});

// ─── Load tests (task #902) — several simulations at once, one run ──

const secs = ms => (ms == null ? '—' : `${(ms / 1000).toFixed(1)} s`);

/** A run without its heavy parts — what an assistant reads. */
function loadTestDigest(r) {
  const baselineId = r.baseline ? r.baseline.jobId : null;
  let n = 0;
  return {
    id: r.id, agent: r.agent, status: r.status, phase: r.phase, verdict: r.verdict,
    label: r.label, by: r.by, version: r.version, start: r.start, kind: r.kind,
    conversations: r.conversations, turnsEach: r.turnsEach, counts: r.counts,
    baseline: r.baseline ? { timing: r.baseline.timing, errors: r.baseline.errors } : null,
    underLoad: r.timing, slowdown: r.slowdown, turnsPerSecond: r.turnsPerSecond,
    turnsDone: r.turnsDone, turnsPlanned: r.turnsPlanned,
    errors: r.errors, errorsByKind: r.errorsByKind, addonFailures: r.addonFailures,
    costUsd: r.costUsd, estimateUsd: r.estimate ? r.estimate.usd : null, capUsd: r.capUsd,
    server: r.vitals, previous: r.previous, stopped: r.stopped, error: r.error,
    createdAt: r.createdAt, finishedAt: r.finishedAt,
    conversationsRun: r.jobs.map(j => ({
      role: j.id === baselineId ? 'baseline' : `conversation ${++n}`,
      conversationId: j.conversationId, status: j.status,
      turnTimesMs: (j.timings || []).map(t => (t.ok ? t.ms : `failed (${t.kind || 'error'})`)),
      ...(j.stopped ? { stopped: j.stopped } : {}), ...(j.error ? { error: j.error } : {}),
    })),
  };
}

function loadTestLine(r) {
  const bits = [
    `#${r.id}`, r.status, `"${r.label}"`, `${r.conversations} at once × ${r.turnsEach} turns`,
    r.timing ? `median ${secs(r.timing.medianMs)}, slowest 5% ${secs(r.timing.p95Ms)}` : '',
    r.verdict || '', r.costUsd != null ? `cost $${r.costUsd}` : '', r.by ? `by ${r.by}` : '',
  ].filter(Boolean);
  return `- ${bits.join(' · ')}`;
}

const agentOf = b => String(b.agent || b.agentSlug || b.slug || '').trim();

router.post('/load-tests/estimate', async (req, res) => {
  try {
    const b = req.body || {};
    const slug = agentOf(b);
    if (!slug) return res.status(400).type('text/plain').send('Say which agent: { "agent": "<slug>" }. Fetch ../agents for the list.');
    res.json(await loadTests.estimate({ slug, body: b }));
  } catch (err) {
    simFail(res, err, 'estimate the load test');
  }
});

router.post('/load-tests', async (req, res) => {
  try {
    const b = req.body || {};
    const by = await writer(req, b.name);
    if (!by) return unknownPerson(res, b.name);
    const slug = agentOf(b);
    if (!slug) return res.status(400).type('text/plain').send('Say which agent: { "agent": "<slug>" }. Fetch ../agents for the list.');
    const run = await loadTests.releaseRun({ slug, by, body: b, publicBase: publicBaseOf(req) });
    res.status(201).json(loadTestDigest(run));
  } catch (err) {
    simFail(res, err, 'release the load test');
  }
});

router.get('/load-tests/:id', async (req, res) => {
  try {
    res.json(loadTestDigest(await loadTests.getRun(req.params.id)));
  } catch (err) {
    simFail(res, err, 'read the load test');
  }
});

router.post('/load-tests/:id/stop', async (req, res) => {
  try {
    const by = await writer(req, (req.body || {}).name);
    if (!by) return unknownPerson(res, (req.body || {}).name);
    res.json(loadTestDigest(await loadTests.stopRun(req.params.id, by)));
  } catch (err) {
    simFail(res, err, 'stop the load test');
  }
});

router.get('/agents/:slug/load-tests', async (req, res) => {
  try {
    const runs = await loadTests.listRuns({ slug: req.params.slug, limit: req.query.limit });
    sendText(res, runs.length
      ? [`Load tests of "${req.params.slug}", newest first:`, ...runs.map(loadTestLine)].join('\n')
      : `No load tests have been run on "${req.params.slug}" yet.`);
  } catch (err) {
    simFail(res, err, 'list the load tests');
  }
});

// ─── The error center (task #903) — read only ──────────────────────

router.get('/agents/:slug/errors', async (req, res) => {
  try {
    const { kind, area, source, status, sort } = req.query;
    const groups = await errorCenter.listGroups({ slug: req.params.slug, kind, area, source, status, sort, limit: req.query.limit || 100 });
    if (!groups.length) return sendText(res, `No errors for "${req.params.slug}" in the last month${kind || area || source || status ? ' that match' : ''}.`);
    const line = g => {
      const from = Object.entries(g.sources).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ');
      const st = g.reopened ? 'BACK (was handled)' : g.status;
      return `- [${st}] ×${g.count} in ${g.conversations} conversation(s) · ${g.area}${g.code ? '/' + g.code : ''} · ${g.kind}`
        + ` · last ${new Date(g.lastSeen).toISOString()} · first ${new Date(g.firstSeen).toISOString()}`
        + (from ? ` · from ${from}` : '')
        + `\n  ${g.message.replace(/\s+/g, ' ').slice(0, 300)}`
        + (g.note ? `\n  note: ${g.note.replace(/\s+/g, ' ')}` : '')
        + `\n  details: ${urls(req).base}/agents/${encodeURIComponent(req.params.slug)}/errors/${g.fingerprint}`;
    };
    sendText(res, [
      `Errors of "${req.params.slug}" (last month), ${sort === 'frequent' ? 'most frequent' : 'newest'} first. Each line is one problem with every repeat counted on it.`,
      '', ...groups.map(line),
    ].join('\n'));
  } catch (err) {
    simFail(res, err, 'list the errors');
  }
});

router.get('/agents/:slug/errors/:fingerprint', async (req, res) => {
  try {
    const [g] = (await errorCenter.listGroups({ slug: req.params.slug, limit: 500 })).filter(x => x.fingerprint === req.params.fingerprint);
    if (!g) return res.status(404).type('text/plain').send(`No error group ${req.params.fingerprint} for "${req.params.slug}" in the last month. Fetch ${urls(req).base}/agents/${encodeURIComponent(req.params.slug)}/errors for the list.`);
    const occ = await errorCenter.listOccurrences({ slug: req.params.slug, fingerprint: g.fingerprint, limit: 50 });
    sendText(res, [
      `${g.message}`,
      '',
      `Where: ${g.area}${g.code ? ' / ' + g.code : ''} · kind: ${g.kind} · ×${g.count} in ${g.conversations} conversation(s)`,
      `Status: ${g.reopened ? 'back — it was marked handled' : g.status}${g.note ? ` · note: ${g.note}` : ''}${g.statusBy ? ` · by ${g.statusBy}` : ''}`,
      `First seen ${new Date(g.firstSeen).toISOString()} · last seen ${new Date(g.lastSeen).toISOString()}`,
      '',
      `Occurrences, newest first (read a conversation at ${urls(req).base}/conversations/<id>):`,
      ...occ.map(o => {
        const d = { ...o.detail };
        const stack = d.stack; delete d.stack;
        return `- ${new Date(o.createdAt).toISOString()} · ${o.source || 'no conversation kind'} · conversation ${o.conversationId ?? '—'}`
          + (o.messageId ? ` · reply message ${o.messageId}` : '')
          + (Object.keys(d).length ? `\n  ${JSON.stringify(d)}` : '')
          + (stack ? `\n  ${String(stack).split('\n').slice(0, 4).join('\n  ')}` : '');
      }),
    ].join('\n'));
  } catch (err) {
    simFail(res, err, 'read the error');
  }
});

// ─── Customer-chat problems, in plain words (task #985) — read only ─
// Same sentences as the management page (/lybi/manage/<slug>):
// builder/services/customerProblems.js.

router.get('/agents/:slug/customer-problems', async (req, res) => {
  try {
    const slug = req.params.slug;
    if (!(await customerProblems.agentExists(slug))) {
      return res.status(404).type('text/plain').send(`No agent "${slug}". Fetch ${urls(req).base}/agents for the list of agents.`);
    }
    const period = (req.query.from || req.query.to)
      ? { from: req.query.from ? String(req.query.from) : null, to: req.query.to ? String(req.query.to) : null }
      : { range: req.query.range === 'week' ? 'week' : 'today' };
    const data = await customerProblems.listProblems({ slug, ...period });
    const range = data.range;
    const me = data.agents.find(a => a.slug === slug) || { conversations: 0 };
    const when = range === 'custom' ? `${data.fromDay} to ${data.toDay} (Israel days, inclusive)`
      : range === 'week' ? 'this week (since Sunday 00:00 Israel time — the Israel week, Sunday to Saturday)' : 'today (since 00:00 Israel time)';
    const env = environments.currentEnvironment(urls(req).origin);
    const page = `${env ? env.app : '<the Lybi site>'}/lybi/manage/${encodeURIComponent(slug)}`;
    const head = [
      `Customer-chat problems of "${slug}" — ${when}. Checked ${data.checkedAt}.`,
      `Customer conversations in this period: ${me.conversations}. Problems: ${data.problems.length}, in ${data.conversationCounts.problems} conversation(s), ${data.conversationCounts.act} of them need someone to act. New in the last 24 h: ${data.newCount}.`,
      `The Hebrew lines are the exact words the management page shows the person (${page}) — quote them as they are.`,
      `"No reply" = a customer message still unanswered ${data.noReplyMinutes} minutes later. "Slow reply" = the customer got an answer, but it took more than ${data.slowReplySeconds} seconds (timed only for replies since this was added).`,
      'Each line says whether the conversation is a REAL customer\'s or a TEST (someone on the team trying the customer chat — real only when the user is marked "Real customer" in Admin → Users).',
    ];
    if (!data.problems.length) {
      return sendText(res, [...head, '', range === 'today'
        ? `No problems in customer conversations today — ${me.conversations} customer conversation(s), all went through. For the week: ?range=week`
        : `No problems in customer conversations ${range === 'week' ? 'this week' : 'in this period'} — ${me.conversations} customer conversation(s), all went through.`].join('\n'));
    }
    const line = p => [
      `- ${p.at} · ${p.isNew ? 'NEW · ' : ''}${p.conversationId ? `conversation ${p.conversationId}` : 'no conversation'}${p.customerName ? ` · customer: ${p.customerName}` : ''}${p.audience ? ` · ${p.audience === 'real' ? 'REAL customer' : 'TEST conversation'}` : ''}${p.replyMs ? ` · reply took ${Math.round(p.replyMs / 1000)} s` : ''}`,
      `  what happened: ${p.title}`,
      ...(p.detail ? [`  which part and why: ${p.detail}`] : []),
      ...(p.explanation ? [`  what it means: ${p.explanation.name} — ${p.explanation.about}`] : []),
      `  handling: ${p.handling ? `${p.handling.name} (${p.handling.status})${p.handling.by ? ` · by ${p.handling.by}` : ''}${p.handling.note ? ` · note: ${p.handling.note}` : ''}` : '— (not an Error Center error, so nobody tracks its handling)'}`,
      `  what to do: ${p.action.text}`,
      `  how it ended: ${p.outcome}`,
      ...(p.lastCustomerMessage ? [`  the customer's last message: "${p.lastCustomerMessage}"`] : []),
      ...(p.conversationId ? [`  read it: ${urls(req).base}/conversations/${p.conversationId}`] : []),
    ].join('\n');
    sendText(res, [...head, '', ...data.problems.map(line), '',
      `Technical details (kinds, codes, every occurrence): ${urls(req).base}/agents/${encodeURIComponent(slug)}/errors?source=customer`].join('\n'));
  } catch (err) {
    simFail(res, err, 'list the customer-chat problems');
  }
});

// ─── Every customer conversation of a period (#1001) — read only ─
// Same rows as the management center's conversations page
// (/lybi/manage/<slug>/conversations): customerProblems.listConversations.

const CUSTOMER_CHANNEL_WORDS = { whatsapp: 'on WhatsApp', web: 'in the site chat', voice: 'on the voice channel' };

router.get('/agents/:slug/customer-conversations', async (req, res) => {
  try {
    const slug = req.params.slug;
    if (!(await customerProblems.agentExists(slug))) {
      return res.status(404).type('text/plain').send(`No agent "${slug}". Fetch ${urls(req).base}/agents for the list of agents.`);
    }
    const period = (req.query.from || req.query.to)
      ? { from: req.query.from ? String(req.query.from) : null, to: req.query.to ? String(req.query.to) : null }
      : { range: req.query.range === 'week' ? 'week' : 'today' };
    const data = await customerProblems.listConversations({ slug, ...period });
    const want = String(req.query.status || '');
    const pick = { act: c => c.status === 'act', info: c => c.status === 'info', ok: c => c.status === 'ok', problem: c => c.status !== 'ok' }[want];
    const rows = pick ? data.conversations.filter(pick) : data.conversations;
    const byId = new Map(data.problems.map(p => [p.id, p]));
    const k = data.conversationCounts;
    const when = data.range === 'custom' ? `${data.fromDay} to ${data.toDay} (Israel days, inclusive)`
      : data.range === 'week' ? 'this week (since Sunday 00:00 Israel time — the Israel week, Sunday to Saturday)' : 'today (since 00:00 Israel time)';
    const env = environments.currentEnvironment(urls(req).origin);
    const page = `${env ? env.app : '<the Lybi site>'}/lybi/manage/${encodeURIComponent(slug)}/conversations`;
    const head = [
      `Customer conversations of "${slug}" — ${when}. Checked ${data.checkedAt}.`,
      `All: ${k.all} · need someone to act: ${k.act} · nothing to do: ${k.ok} · with a problem: ${k.problems} · with a slow reply: ${k.slow} · test conversations with a problem: ${k.test}.`,
      `The management page: ${page}. Hebrew lines are the page's own words — quote them as they are.`,
      ...(pick ? [`Showing status=${want}: ${rows.length}.`] : []),
      ...(data.truncated ? [`The list is cut to the newest ${data.conversations.length} (every conversation with a problem is kept).`] : []),
    ];
    if (!rows.length) return sendText(res, [...head, '', 'No conversations.'].join('\n'));
    const STATUS = { act: 'NEEDS SOMEONE TO ACT', info: 'a problem, nothing to do', ok: 'ok' };
    const line = c => {
      const lead = c.problemIds.length ? byId.get(c.problemIds[0]) : null;
      return [
        `- ${c.at} · ${c.conversationId ? `conversation ${c.conversationId}` : 'no conversation'}${c.channel ? ` · ${CUSTOMER_CHANNEL_WORDS[c.channel] || c.channel}` : ''}${c.customerName ? ` · customer: ${c.customerName}` : ''}${c.audience ? ` · ${c.audience === 'real' ? 'REAL customer' : 'TEST conversation'}` : ''} · ${STATUS[c.status]}${c.problemIds.length > 1 ? ` · ${c.problemIds.length} problems` : ''}`,
        ...(lead ? [
          `  what happened: ${lead.title}`,
          ...(lead.detail ? [`  which part and why: ${lead.detail}`] : []),
          ...(lead.explanation ? [`  what it means: ${lead.explanation.name} — ${lead.explanation.about}`] : []),
          ...(lead.handling ? [`  handling: ${lead.handling.name} (${lead.handling.status})`] : []),
          `  what to do: ${lead.action.text}`,
        ] : []),
        ...(c.lastCustomerMessage ? [`  the customer's last message: "${c.lastCustomerMessage}"`] : []),
        ...(c.conversationId ? [`  read it: ${urls(req).base}/conversations/${c.conversationId}`] : []),
      ].join('\n');
    };
    sendText(res, [...head, '', ...rows.map(line)].join('\n'));
  } catch (err) {
    simFail(res, err, 'list the customer conversations');
  }
});

// ─── The agent's users, real / demo / us (tasks #999, #982, #1067) — read only ─
// Same list as the management center's Users page (/lybi/manage/<slug>/users):
// builder/services/manageUsers.js — real / demo / us and simulations (#1067).
// Changing a user (add, suspend, delete) is done by a person on that page or
// in Admin → Users, not here.

const SIDE = { builder: 'Builder identity', agent: 'agent identity' };
const identityUrl = (req, slug, i, page) => `${urls(req).base}/agents/${encodeURIComponent(slug)}/team-identity?side=${i.side}${i.email ? `&email=${encodeURIComponent(i.email)}` : ''}${page ? `&page=${page}` : ''}`;

// One team identity and all its conversations (#1118).
router.get('/agents/:slug/team-identity', async (req, res) => {
  try {
    const slug = req.params.slug;
    const data = await manageUsers.identityPage({ slug, side: String(req.query.side || ''), email: req.query.email ? String(req.query.email) : null, page: req.query.page });
    if (!data) return res.status(404).type('text/plain').send(`No such team identity on "${slug}". side is builder or agent; fetch ${urls(req).base}/agents/${encodeURIComponent(slug)}/users for the list.`);
    const { identity: i } = data;
    sendText(res, [
      `${i.email ? `${i.name} (${i.email})` : 'Our conversations not attributed to anybody'} — ${SIDE[i.side]} on "${slug}": ${data.total} conversation(s), newest first, page ${data.page}.`,
      '',
      ...(data.conversations.length
        ? data.conversations.map(c => `- conversation ${c.id} · ${c.channel || '—'}${c.simulatedBy ? ` run by ${c.simulatedBy}` : ''} · started ${c.createdAt || '—'} · last ${c.lastActivityAt || '—'} · ${c.messageCount} message(s) · read it: ${urls(req).base}/conversations/${c.id}`)
        : ['- none']),
      ...(data.page * data.pageSize < data.total ? ['', `Next page: ${identityUrl(req, slug, i, data.page + 1)}`] : []),
      '', 'Read only.',
    ].join('\n'));
  } catch (err) {
    simFail(res, err, 'read the team identity');
  }
});

router.get('/agents/:slug/users', async (req, res) => {
  try {
    const slug = req.params.slug;
    if (!(await customerProblems.agentExists(slug))) {
      return res.status(404).type('text/plain').send(`No agent "${slug}". Fetch ${urls(req).base}/agents for the list of agents.`);
    }
    const data = await manageUsers.listUsers({ slug });
    const env = environments.currentEnvironment(urls(req).origin);
    const page = `${env ? env.app : '<the Lybi site>'}/lybi/manage/${encodeURIComponent(slug)}/users`;
    const line = u => `- user ${u.id} · ${u.name || '(no name)'}${u.phone ? ` · phone ${u.phone}` : ''}${u.email ? ` · ${u.email}` : ''}`
      + `${!u.name && u.externalId ? ` · id ${u.externalId}` : ''}`
      + ` · ${u.conversations} conversation(s) · created ${u.createdAt ? u.createdAt.slice(0, 10) : '—'}`
      + ` · last active ${u.lastActiveAt || '—'}${u.suspended ? ` · SUSPENDED since ${String(u.suspendedAt).slice(0, 10)}${u.autoSuspended ? ' (auto-suspend)' : ''}` : ''}`
      + `${u.autoSuspendAt ? ` · auto-suspends at ${u.autoSuspendAt}` : ''}`
      + `${u.signsInAtGo ? ' · signs in with name + phone at the personal link' : ''}`
      + `${u.shared ? ' · also on other agents' : ''}`;
    const goLink = `${env ? env.app : '<the Lybi site>'}/${encodeURIComponent(slug)}/go`;
    const of = kind => data.users.filter(u => u.kind === kind);
    const list = (title, kind) => [
      '', `${title} (${data.counts[kind]}${data.counts[kind] > of(kind).length ? `, the ${of(kind).length} most recently active` : ''}):`,
      ...(of(kind).length ? of(kind).map(line) : ['- none']),
    ];
    sendText(res, [
      `Users of "${slug}" — anyone who talked to it, people added for it, and our own team. Checked ${data.checkedAt}.`,
      'Three kinds, read from what is known (nobody marks them): REAL = came to the agent by themselves; nobody yet, because today everyone gets a link from us · DEMO = anyone we sent a link to: added by us, a visitor of the public chat, a WhatsApp phone that is not ours, a visitor of a voice page · US AND SIMULATIONS = our team, up to two identities per person: Builder (test chats + simulations they ran) and agent (their chats as a customer).',
      `The personal link of a user who signs in with name + phone: ${goLink} (they type the name and phone they were added with).`,
      'Synthetic personas are not listed. The "Real customer" tick of Admin → Users is a separate switch (which new conversations triggers may reach) and is not shown here.',
      `The same lists as the management center's Users page (${page}), where a person adds, suspends or deletes a user. Read only here.`,
      ...list('Real users', 'real'),
      ...list('Demo users', 'demo'),
      '', `Us and simulations (${data.counts.internal}):`,
      ...(data.identities.length ? data.identities.map(i => `- ${i.email ? `${i.name} (${i.email})` : 'NOT ATTRIBUTED to anybody'} · ${SIDE[i.side]} · ${i.conversations} conversation(s) · last active ${i.lastActiveAt || '—'} · all of them: ${identityUrl(req, slug, i)}`) : ['- none']),
      '',
      `One user and their conversations: ${urls(req).base}/agents/${encodeURIComponent(slug)}/users/<user id>.`,
    ].join('\n'));
  } catch (err) {
    simFail(res, err, 'list the users');
  }
});

router.get('/agents/:slug/users/:userId', async (req, res) => {
  try {
    const slug = req.params.slug;
    if (!(await customerProblems.agentExists(slug))) {
      return res.status(404).type('text/plain').send(`No agent "${slug}". Fetch ${urls(req).base}/agents for the list of agents.`);
    }
    const u = await manageUsers.getUser({ slug, userId: req.params.userId });
    if (!u) {
      return res.status(404).type('text/plain').send(`No user ${req.params.userId} in the customer chat of "${slug}". Fetch ${urls(req).base}/agents/${encodeURIComponent(slug)}/users for the list.`);
    }
    const convs = await manageUsers.listConversations({ slug, userId: u.id });
    const env = environments.currentEnvironment(urls(req).origin);
    const KIND = { real: 'a REAL user', demo: 'a DEMO user', internal: 'one of US AND SIMULATIONS' };
    sendText(res, [
      `User ${u.id} of "${slug}": ${u.name || '(no name)'} — ${KIND[u.kind] || KIND.internal}${u.suspended ? `, SUSPENDED since ${String(u.suspendedAt).slice(0, 10)}${u.autoSuspended ? ' by their auto-suspend time' : ''} (cannot chat; nothing deleted)` : ''}${u.autoSuspendAt ? `, auto-suspends at ${u.autoSuspendAt} (set when the user was added; Admin → Users can turn it off)` : ''}.`,
      `Phone: ${u.phone || '—'} · email: ${u.email || '—'} · id: ${u.externalId || '—'}`,
      `Created ${u.createdAt || '—'} · last active ${u.lastActiveAt || '—'}${u.shared ? ' · also belongs to other agents' : ''}`,
      ...(u.signsInAtGo ? [`Personal link: ${env ? env.app : '<the Lybi site>'}/${encodeURIComponent(u.agentSlug)}/go — they sign in with the name and phone above.`] : []),
      '',
      `Conversations (${convs.length}${convs.length >= manageUsers.MAX_CONVERSATIONS ? `, the newest ${manageUsers.MAX_CONVERSATIONS}` : ''}):`,
      ...(convs.length
        ? convs.map(c => `- conversation ${c.id} · ${c.simulation ? 'SIMULATION' : c.audience === 'real' ? 'REAL' : 'TEST'} · started ${c.startedAt || '—'} · last ${c.lastActivityAt || '—'} · ${c.messageCount} message(s)${c.phase ? ` · phase: ${c.phase}` : ''} · read it: ${urls(req).base}/conversations/${c.id}`)
        : ['- none yet']),
      '',
      'Read only.',
    ].join('\n'));
  } catch (err) {
    simFail(res, err, 'read the user');
  }
});

// ─── Management center access (task #985) — read only ──────────────
// Grants live in manage_access (builder/services/manageAccess.js), Builder
// sign-in rules in builder_access (access/people.js). Both are changed on
// the management center's "צוות" page by an every-agent manager
// (builder/services/manageTeam.js) — never here.

function accessLine(g) {
  const who = g.agent ? `${g.agent.name} (${g.agent.slug})` : 'EVERY agent';
  return `- ${g.email} → ${who}${g.note ? ` · ${g.note}` : ''}${g.grantedBy ? ` · granted by ${g.grantedBy}` : ''}${g.createdAt ? ` · since ${g.createdAt.slice(0, 10)}` : ''}`;
}

function ruleLine(r) {
  const who = r.kind === 'domain' ? `every address @${r.value} (its Google Workspace)` : r.value;
  return `- ${who}${r.note ? ` · ${r.note}` : ''}${r.grantedBy ? ` · granted by ${r.grantedBy}` : ''}${r.createdAt ? ` · since ${r.createdAt.slice(0, 10)}` : ''}`;
}

// ─── Test domains (#1064) ──────────────────────────────────────────
// A Builder domain marked as holding test agents: its agents, at any depth,
// are left out of the management center's agent lists. The same switch as
// the Builder home's domain menu (builderWorkspaces.setDomainForTests).

async function testDomainsText() {
  const domains = await builderWorkspaces.listDomainsWithAgents();
  const tests = domains.filter(d => d.forTests).reduce((n, d) => n + d.agents.length, 0);
  return [
    '# Test domains',
    '',
    `Agents in a domain marked for tests are left out of the management center's agent lists. Test agents now: ${tests}.`,
    '',
    ...domains.map(d => {
      const names = d.agents.map(a => `${a.name} (${a.slug})${a.archived ? ' · archived' : ''}`);
      return `- ${d.name} — id \`${d.id}\` · ${d.forTests ? 'TEST DOMAIN' : 'regular'} · ${names.length} agent(s)${names.length ? `: ${names.join(', ')}` : ''}`;
    }),
    ...(domains.length ? [] : ['No domains yet.']),
    '',
    'Change one: POST <this address>/<domain id> { "forTests": true | false }',
  ].join('\n');
}

router.get('/test-domains', async (_req, res) => {
  try { sendText(res, await testDomainsText()); } catch (err) {
    console.error('[builder-mcp] test domains failed:', safeError(err));
    res.status(500).type('text/plain').send('Could not read the domains.');
  }
});

router.post('/test-domains/:id', async (req, res) => {
  try {
    const b = req.body || {};
    if (typeof b.forTests !== 'boolean') return res.status(400).type('text/plain').send('Nothing changed. Send { "forTests": true } or { "forTests": false }.');
    await builderWorkspaces.setDomainForTests({ id: String(req.params.id), forTests: b.forTests });
    sendText(res, [`Saved: the domain ${b.forTests ? 'holds test agents' : 'is a regular domain'} now.`, '', await testDomainsText()].join('\n'));
  } catch (err) {
    if (err.code === 'not_found' || err.code === 'bad_input') return res.status(err.code === 'not_found' ? 404 : 400).type('text/plain').send(`Nothing changed — ${err.message}. The domains: GET ../test-domains`);
    console.error('[builder-mcp] test domain change failed:', safeError(err));
    res.status(500).type('text/plain').send('Could not change the domain.');
  }
});

router.get('/access', async (req, res) => {
  try {
    const lock = access.settings.enabled();
    const [grants, rules] = await Promise.all([manageAccess.listGrants(), lock ? people.listRules() : []]);
    const env = environments.currentEnvironment(urls(req).origin);
    const site = env ? env.app : '<the Lybi site>';
    const page = `${site}/lybi/manage`;
    const addresses = new Set(grants.map(g => g.email));
    const every = grants.filter(g => !g.agent).map(g => g.email);
    const domains = rules.filter(r => r.kind === 'domain');
    const emails = rules.filter(r => r.kind === 'email');
    sendText(res, [
      `Management center access (${page}) — sign-in with Google; the address must match one below.`,
      `${addresses.size} address(es), ${grants.length} grant(s). "EVERY agent" = all agents, including the "all agents" view.`,
      `Every-agent managers (${every.length}): ${every.length ? every.join(', ') : 'none'}.`,
      '',
      ...(grants.length ? grants.map(accessLine) : ['No one has access yet.']),
      '',
      'Builder sign-in — who may open the Builder, Admin and this MCP (their own link):',
      ...(lock
        ? [
          `Whole domains (${domains.length}):`,
          ...(domains.length ? domains.map(ruleLine) : ['- none']),
          `Named addresses (${emails.length}):`,
          ...(emails.length ? emails.map(ruleLine) : ['- none']),
        ]
        : ['- no sign-in on this environment (the access lock is off): the Builder is open.']),
      '',
      `Granting: an every-agent manager, on the management center's "צוות" page (${site}/lybi/manage/all/team) —`,
      'the Builder switch (a named address) and the every-agent switch. Never through this MCP.',
      `One agent: ${urls(req).base}/agents/<slug>/access. Read only.`,
    ].join('\n'));
  } catch (err) {
    simFail(res, err, 'read the management center access');
  }
});

router.get('/agents/:slug/access', async (req, res) => {
  try {
    const slug = req.params.slug;
    if (!(await customerProblems.agentExists(slug))) {
      return res.status(404).type('text/plain').send(`No agent "${slug}". Fetch ${urls(req).base}/agents for the list of agents.`);
    }
    const grants = await manageAccess.listGrants({ slug });
    const every = grants.filter(g => !g.agent);
    const own = grants.filter(g => g.agent);
    sendText(res, [
      `Who can open "${slug}" in the management center (/lybi/manage/${slug}):`,
      '',
      `This agent's own grants (${own.length}):`,
      ...(own.length ? own.map(accessLine) : ['- none']),
      '',
      `Every-agent grants (${every.length}) — they see this agent too:`,
      ...(every.length ? every.map(accessLine) : ['- none']),
      '',
      `Everyone: ${urls(req).base}/access. Read only.`,
    ].join('\n'));
  } catch (err) {
    simFail(res, err, 'read who can open this agent');
  }
});

// ─── Data retention ────────────────────────────────────────────────
/**
 * How long each agent keeps each kind of data, and the automatic deletion
 * (builder/services/dataRetention.js — the management center's "זמן שמירת
 * מידע" page uses the same). Reading is open; changing and running delete
 * data for good, so they need a personal link whose owner is an every-agent
 * manager (the Lybi team), and a change that would delete something needs
 * `confirm: true` with the counts the person saw (`expected`).
 */
const RETENTION_WORDS = {
  conversations: 'Conversations (messages and replies — a conversation goes whole, with everything about it)',
  fields: 'Fields (the collected values)',
  context: 'Context (what the steps thought and wrote: thinking, summaries, KB retrieval, Live Brain, Profiler)',
  runs: 'Run records (add-on runs with their full prompts, trigger and error texts, thinking steps)',
};
const periodWords = d => (d ? `${d} days` : 'keep (never deleted)');
const minuteOf = iso => iso.replace('T', ' ').slice(0, 16);

function sweepLine(s) {
  const t = s.totals;
  const detail = Object.entries(s.kinds || {})
    .map(([k, tables]) => `${k}: ${Object.entries(tables).map(([tb, n]) => `${tb} ${n}`).join(', ') || 'nothing'}`).join(' · ');
  return `- #${s.id} ${minuteOf(s.at)} UTC · ${s.state} · ${s.trigger === 'manual' ? `run now by ${s.actor}` : 'automatic'}`
    + ` — conversations ${t.conversations}, fields ${t.fields}, context ${t.context}, run records ${t.runs}`
    + `${detail ? ` (${detail})` : ''}${s.error ? ` · error: ${s.error}` : ''}${s.notDeleted.length ? ` · conversations not deleted: ${s.notDeleted.join(', ')}` : ''}`;
}

/** What is true of the whole environment, for both pages. */
const retentionState = st => [
  st.ready ? null : 'NOT READY: this environment\'s database lacks migration 079 or 092, so nothing can be set and no sweep runs.',
  st.oldSetting ? 'STOPPED: the old setting for the whole environment (provider_config "data_retention") still holds periods, so nothing is deleted for any agent until the Lybi team removes it.' : null,
  st.auto ? `Automatic: checks every 15 minutes while the server is up and sweeps each agent every ${st.everyHours} h.` : 'Automatic: off on this server (not Cloud Run). "Run now" works.',
  st.running ? 'A sweep is running now.' : null,
];
const RETENTION_RULE = 'Counted from a conversation\'s LAST ACTIVITY (its newest message), then deleted automatically. A conversation still in use loses nothing. Each agent has its own periods; an agent never set keeps everything. Only Lybi conversations (customer chat, Builder chat, simulations) that carry the agent\'s id; the people themselves, Alfred chats and Aspect are never touched.';

function retentionText(base, st) {
  const { agent } = st;
  const url = `${base}/agents/${encodeURIComponent(agent.deleted ? agent.id : agent.slug)}/retention`;
  return [
    `# Data retention of "${agent.name}"${agent.deleted ? ' (a deleted agent: its periods keep working on its conversations)' : ''}`,
    '',
    RETENTION_RULE,
    '',
    ...st.kinds.map(k => `- ${RETENTION_WORDS[k]}: ${periodWords(st.periods[k])}`),
    '',
    st.changedAt ? `Last changed ${minuteOf(st.changedAt)} UTC by ${st.changedBy}.` : 'Never set: everything is kept.',
    ...retentionState(st),
    st.unknown ? `${st.unknown} conversation(s) at this address don't say which agent they belong to: they are never deleted automatically.` : null,
    st.triggerWaitDays ? `Its longest published silence trigger waits ${Math.round(st.triggerWaitDays * 10) / 10} days: with a shorter conversations period it can not fire on a conversation that is already gone.` : null,
    '',
    `Last sweeps (${st.sweeps.length}):`,
    ...(st.sweeps.length ? st.sweeps.map(sweepLine) : ['- none yet']),
    '',
    `Changes (${st.history.length}):`,
    ...(st.history.length ? st.history.map(h => `- ${minuteOf(h.changedAt)} UTC · ${h.changedBy} (${h.via === 'mcp' ? 'MCP' : 'management center'}) → ${st.kinds.map(k => `${k} ${h.periods[k] || 'keep'}`).join(', ')}`) : ['- none']),
    '',
    `Change: POST ${url} { "conversations"?: "keep" | ${st.choices.join(' | ')}, "fields"?, "context"?, "runs"? } — only the kinds you send change, only for this agent.`,
    `Run now: POST ${url}/run {}`,
    'Both delete data for good: tell the person exactly what will go, and get their yes first. They need your personal Lybi link and a Lybi-team (every-agent) manager behind it.',
  ].filter(l => l !== null).join('\n');
}

function retentionOverviewText(base, st) {
  const line = a => `- ${a.name} (${a.deleted ? `deleted agent, id ${a.id}` : a.slug}${a.archived ? ', archived' : ''}${a.test ? ', test' : ''}): `
    + (st.kinds.some(k => a.periods[k]) ? st.kinds.map(k => `${k} ${a.periods[k] ? `${a.periods[k]} days` : 'keep'}`).join(', ') : 'everything kept')
    + (a.lastSweep ? ` · last sweep ${minuteOf(a.lastSweep.at)} UTC, ${a.lastSweep.state}` : '');
  return [
    '# Data retention of every agent',
    '',
    RETENTION_RULE,
    '',
    ...retentionState(st),
    '',
    ...(st.agents.length ? st.agents.map(line) : ['- no agents']),
    '',
    `One agent (its periods, last sweeps, who changed what; change it; run it now): ${base}/agents/<slug>/retention — for a deleted agent, its id instead of the slug.`,
  ].filter(l => l !== null).join('\n');
}

/** The every-agent manager behind this personal link, or null (refused, answered). */
async function retentionWriter(req, res) {
  const owner = linkOwner(req);
  if (!owner || !owner.email) {
    res.status(403).type('text/plain').send('Nothing changed. Data retention deletes data for good, so it changes only through the personal Lybi link of someone on the Lybi team (an every-agent manager of the management center), or on the management center\'s "זמן שמירת מידע" page.');
    return null;
  }
  const grants = await manageAccess.grantsFor(owner.email);
  if (!grants || !grants.all) {
    res.status(403).type('text/plain').send(`Nothing changed. ${owner.email} is not an every-agent manager of the management center, so they can read data retention but not change or run it.`);
    return null;
  }
  return owner.email;
}

/** By slug, or by id (a deleted agent has only that). */
async function retentionAgent(key) {
  try { return await dataRetention.resolveAgent({ slug: key }); } catch (err) {
    if (err.code !== 'no_agent') throw err;
    return dataRetention.resolveAgent({ id: key });
  }
}

/** `change`: the call was a write, so say that nothing was changed. */
function retentionFail(res, err, what, change = true) {
  if (err instanceof dataRetention.RetentionError) return res.status(err.status).type('text/plain').send(change ? `Nothing changed — ${err.message}` : err.message);
  console.error(`[builder-mcp] ${what} failed:`, safeError(err));
  return res.status(500).type('text/plain').send(`Could not ${what}.`);
}

router.get('/retention', async (req, res) => {
  try { sendText(res, retentionOverviewText(urls(req).base, await dataRetention.overview())); } catch (err) { retentionFail(res, err, 'read data retention', false); }
});

// Before #1118 one setting covered the whole environment.
router.post(['/retention', '/retention/run'], (req, res) => {
  res.status(410).type('text/plain').send(`Nothing changed. Data retention is set per agent now: POST ${urls(req).base}/agents/<slug>/retention (and /agents/<slug>/retention/run). Every agent's periods: GET ${urls(req).base}/retention.`);
});

router.get('/agents/:slug/retention', async (req, res) => {
  try { sendText(res, retentionText(urls(req).base, await dataRetention.status(await retentionAgent(req.params.slug)))); } catch (err) { retentionFail(res, err, 'read data retention', false); }
});

router.post('/agents/:slug/retention', async (req, res) => {
  try {
    const { confirm, expected, name: _name, ...input } = req.body || {};
    const who = await retentionWriter(req, res);
    if (!who) return;
    const agent = await retentionAgent(req.params.slug);
    try {
      await dataRetention.setSettings(agent, input, { actor: who, via: 'mcp', expected: confirm === true ? expected : null });
    } catch (err) {
      if (err.code !== 'confirm_needed') throw err;
      const hits = Object.entries(err.counts).filter(([, c]) => c.conversations);
      const day = iso => iso.slice(0, 10);
      return res.status(409).type('text/plain').send([
        `Nothing saved yet. With these periods the next sweep of "${agent.name}" (within hours) deletes, for good:`,
        ...hits.map(([k, c]) => `- ${RETENTION_WORDS[k]}: of ${c.conversations} conversation(s), ${c.real} of them of real customers, last active ${day(c.from)} to ${day(c.to)} (${Object.entries(c.tables).map(([tb, n]) => `${tb} ${n}`).join(', ')})`),
        'From then on, every conversation that passes the period loses it too.',
        '',
        'Tell the person exactly this, and only with their yes send the same again with the counts they saw:',
        JSON.stringify({ ...input, confirm: true, expected: Object.fromEntries(hits.map(([k, c]) => [k, c.conversations])) }),
      ].join('\n'));
    }
    sendText(res, [`Saved by ${who}.`, '', retentionText(urls(req).base, await dataRetention.status(agent))].join('\n'));
  } catch (err) { retentionFail(res, err, 'change data retention'); }
});

router.post('/agents/:slug/retention/run', async (req, res) => {
  try {
    const who = await retentionWriter(req, res);
    if (!who) return;
    const agent = await retentionAgent(req.params.slug);
    const job = dataRetention.sweep({ trigger: 'manual', actor: who, agentId: agent.id });
    job.catch(() => { /* recorded on the sweep */ });
    const out = await Promise.race([job, new Promise(r => setTimeout(() => r({ pending: true }), 50000).unref())]);
    const skipped = {
      running: 'A sweep is already running. Read the state again in a minute.',
      nothing_set: 'Nothing to run: this agent keeps every kind.',
      not_ready: 'This environment needs database migrations 079 and 092 first; nothing was deleted.',
      old_setting: 'Nothing was deleted: the old setting for the whole environment still holds periods, and the Lybi team has to remove it first.',
    };
    if (out.skipped) return res.status(409).type('text/plain').send(skipped[out.skipped] || out.skipped);
    const head = out.pending ? 'Still running — read the state again in a minute:' : 'Done:';
    sendText(res, [head, '', retentionText(urls(req).base, await dataRetention.status(agent))].join('\n'));
  } catch (err) { retentionFail(res, err, 'run the deletion'); }
});

// ─── The error center (#1046) — every kind, and who gets the email ──
// builder/services/errorCenterOverview.js (registry + settings + counts) —
// the same read as the management center's "מרכז התקלות" page.

// Every agent on one page (#1118) — the management center's "סוכנים" page.
router.get('/agents-overview', async (req, res) => {
  try {
    const { base, origin } = urls(req);
    const { agents, checkedAt } = await agentsOverview.overview();
    const env = environments.currentEnvironment(origin);
    const app = env ? env.app : '<the Lybi site>';
    const day = iso => `${iso.replace('T', ' ').slice(0, 16)} UTC`;
    const wa = n => `${n.phone || n.phoneNumberId} (${[n.isDefault && 'default agent of the number', n.routedPhones.length && `routed for ${n.routedPhones.length} phone(s): ${n.routedPhones.join(', ')}`].filter(Boolean).join('; ')})`;
    sendText(res, [
      '# Every agent of this environment',
      `${agents.length} agent(s), as of ${checkedAt}. Archived agents and test agents (${base}/test-domains) are left out. The same list as the management center's page: ${app}/lybi/manage/all/agents`,
      '',
      ...agents.flatMap(a => [
        `## ${a.name} — \`${a.slug}\``,
        `- Published: ${!a.published ? 'no' : `v${a.published.version}, ${a.published.at ? day(a.published.at) : 'date unknown (before dates were kept)'}${a.unpublishedChanges ? ' · the active version is newer: there are changes not published yet' : ''}`}`,
        `- WhatsApp: ${!a.whatsapp ? 'could not be read' : a.whatsapp.length ? a.whatsapp.map(wa).join(' · ') : 'not connected'}`,
        `- Demo users: ${a.demoUsers == null ? 'could not be read' : a.demoUsers ? `${a.demoUsers} — who they are: ${base}/agents/${a.slug}/users ; each signs in with their own name and phone at ${app}/${a.slug}/go` : 'none'}`,
        `- Other channels: ${!a.channels ? 'could not be read' : a.channels.map(c => (c === 'web' ? 'site chat' : 'voice')).join(', ') || 'none'}`,
        `- Last customer conversation: ${a.lastConversation ? `${day(a.lastConversation.at)} (${a.lastConversation.channel})` : a.channels ? 'none' : 'could not be read'}`,
        `- Builder: ${app}/${a.slug}/builder`,
        '',
      ]),
    ].join('\n'));
  } catch (err) {
    console.error('[builder-mcp] agents overview failed:', safeError(err));
    res.status(500).type('text/plain').send('Could not read the agents.');
  }
});

/** The period of an error-center read (#1118): ?range=today|week|month (the default), or ?from=&to=. */
function errorPeriod(req) {
  const { from, to, range } = req.query;
  if (from || to) return { from: from ? String(from) : null, to: to ? String(to) : null };
  return { range: ['today', 'week'].includes(range) ? range : 'month' };
}
const errorPeriodWords = o => (o.range === 'custom' ? `from ${o.fromDay} to ${o.toDay}` : o.range === 'today' ? 'today' : `this ${o.range}`);
const errorPeriodParams = o => (o.range === 'custom' ? `from=${o.fromDay}&to=${o.toDay}` : `range=${o.range}`);

function errorCenterText(base, o) {
  const sev = id => (o.severities.find(s => s.id === id) || { label: id }).label.toLowerCase();
  const setting = a => (a.minSeverity === 'off' || !a.recipients.length
    ? 'no email'
    : `email ${a.recipients.join(', ')} from ${sev(a.minSeverity)} up`) + (a.custom ? ` (set by ${a.by || 'someone'}${a.at ? ` ${String(a.at).replace('T', ' ').slice(0, 16)} UTC` : ''})` : ' (default)');
  const period = errorPeriodWords(o);
  const q = errorPeriodParams(o);
  const last = at => `last ${String(at).replace('T', ' ').slice(0, 16)} UTC`;
  const counts = c => (!c ? 'count unavailable'
    : !c.total ? `none ${period}`
      : `${c.total} ${period} (customer ${c.customer}, Builder ${c.builder}, simulation ${c.simulation}, no conversation ${c.other}) · last ${String(c.lastSeen).replace('T', ' ').slice(0, 16)} UTC`);
  return [
    '# The error center of this environment',
    '',
    'Every kind of error the platform catches. Severity applies in a customer conversation or the server itself; in the Builder\'s test chat and simulations an error is low (unless said otherwise). One email per appearance of a problem: new, or back after it was marked handled.',
    '',
    ...o.kinds.flatMap(k => [
      `## ${k.label} — \`${k.id}\` · severity ${sev(k.severity)}${k.severityInTests !== 'low' ? ` (${sev(k.severityInTests)} in tests too)` : ''}`,
      `${k.title}`,
      `- Alert: ${setting(k.alert)}`,
      `- Happened: ${counts(k.counts)}`,
      `- Shows in: Admin → Errors (every source) · simulation and load-test results · the management center's customer problems (customer conversations) — no answer: "${k.where.customerProblems.noAnswer.says}", answered anyway: "${k.where.customerProblems.answered.says}"`,
      `- A customer whose turn fails sees: "${k.where.customerSees}"${k.where.retried ? ` · model calls retried ${k.where.retried}× first` : ''}`,
      '',
    ]),
    '## Customers left without an answer — `no_reply`',
    `A customer message with no answer although no error was recorded (the management center's "${o.noReply.name}"). Real agents only; no severity, email or handling status.`,
    o.noReply.total == null ? '- Count unavailable' : !o.noReply.total ? `- None ${period}` : `- ${o.noReply.total} ${period} · ${last(o.noReply.lastSeen)} · cases: ${base}/error-center/kinds/no_reply/cases?${q}`,
    '',
    `## Failures by add-on, ${period}`,
    ...(!o.addons ? ['Unavailable.'] : !o.addons.length ? ['None.'] : o.addons.map(a =>
      `- ${a.name} · agent ${a.agentName || '—'} · ${a.total}× · ${last(a.lastSeen)} · why: ${a.reasons.map(r => `${r.text} (${r.count})`).join(', ')} · cases: ${base}/error-center/addon-cases?${new URLSearchParams({ agent: a.agentSlug || '', addon: a.instanceId })}&${q}`)),
    '',
    `## Failures by trigger, ${period}`,
    'The stage: find = looking for who it is due for · fire = running it · send = sending its message to WhatsApp.',
    ...(!o.triggers ? ['Unavailable.'] : !o.triggers.length ? ['None.'] : o.triggers.map(t =>
      `- ${t.name || '(no name)'} · agent ${t.agentName || '—'} · failed at: ${t.stage.id} (${t.stage.name}) · ${t.total}× · ${last(t.lastSeen)} · cases: ${base}/error-center/trigger-cases?${new URLSearchParams({ agent: t.agentSlug || '', trigger: t.triggerId || '', stage: t.stage.id })}&${q}`)),
    '',
    `Default setting: email ${o.defaultSetting.recipients.join(', ')} from ${sev(o.defaultSetting.minSeverity)} up.`,
    `Change one kind: POST ${base}/error-center/kinds/<kind> { "recipients"?: ["a@lybi.ai"], "minSeverity"?: ${o.minSeverities.map(s => `"${s}"`).join(' | ')} } — only what you send changes. Back to the default: { "reset": true }.`,
    'Changing needs the person\'s own personal Lybi link, owned by a Lybi-team (every-agent) manager.',
  ].join('\n');
}

/** The every-agent manager behind this personal link, or null (refused, answered). */
async function alertSettingsWriter(req, res) {
  const owner = linkOwner(req);
  if (!owner || !owner.email) {
    res.status(403).type('text/plain').send('Nothing changed. Who gets error emails changes only through the personal Lybi link of someone on the Lybi team (an every-agent manager of the management center), or on the management center\'s "מרכז התקלות" page.');
    return null;
  }
  const grants = await manageAccess.grantsFor(owner.email);
  if (!grants || !grants.all) {
    res.status(403).type('text/plain').send(`Nothing changed. ${owner.email} is not an every-agent manager of the management center, so they can read the error center but not change it.`);
    return null;
  }
  return owner.email;
}

function errorCenterFail(res, err, what) {
  if (err instanceof errorAlertSettings.AlertSettingsError) return res.status(err.status).type('text/plain').send(`Nothing changed — ${err.message}`);
  if (err && err.code === 'bad_range') return res.status(400).type('text/plain').send(`Bad period: ${err.message}`);
  console.error(`[builder-mcp] ${what} failed:`, safeError(err));
  return res.status(500).type('text/plain').send(`Could not ${what}.`);
}

router.get('/error-center', async (req, res) => {
  try { sendText(res, errorCenterText(urls(req).base, await errorCenterOverview.overview(errorPeriod(req)))); } catch (err) { errorCenterFail(res, err, 'read the error center'); }
});

// The cases behind one kind's count (#1065) — the window a click on a kind
// opens on the "מרכז התקלות" page: errorCenterOverview.kindCases.
router.get('/error-center/kinds/:kind/cases', async (req, res) => {
  try {
    const data = await errorCenterOverview.kindCases(String(req.params.kind), errorPeriod(req));
    if (!data) return res.status(404).type('text/plain').send(`No kind "${req.params.kind}". The kinds: ${urls(req).base}/error-center`);
    sendText(res, casesText(urls(req).base, data));
  } catch (err) { errorCenterFail(res, err, 'read the cases'); }
});

// One agent's add-on, and one agent's trigger at one stage (#1118) — the links on /error-center.
const noCases = (req, res) => res.status(404).type('text/plain').send(`Nothing like that failed in this period. What did: ${urls(req).base}/error-center`);
router.get('/error-center/addon-cases', async (req, res) => {
  try {
    const q = req.query;
    const data = await errorCenterOverview.addonCases({ agentSlug: q.agent ? String(q.agent) : null, instanceId: String(q.addon || '') }, errorPeriod(req));
    if (!data) return noCases(req, res);
    sendText(res, casesText(urls(req).base, data));
  } catch (err) { errorCenterFail(res, err, 'read the cases'); }
});
router.get('/error-center/trigger-cases', async (req, res) => {
  try {
    const q = req.query;
    const data = await errorCenterOverview.triggerCases({ agentSlug: q.agent ? String(q.agent) : null, triggerId: q.trigger ? String(q.trigger) : null, stage: String(q.stage || '') }, errorPeriod(req));
    if (!data) return noCases(req, res);
    sendText(res, casesText(urls(req).base, data));
  } catch (err) { errorCenterFail(res, err, 'read the cases'); }
});

function casesText(base, data) {
    const where = c => (c.source === 'customer' ? `customer conversation (${c.audience === 'real' ? 'REAL customer' : 'TEST'})`
      : c.source === 'builder' ? 'the Builder\'s test chat' : c.source === 'simulation' ? 'a simulation' : 'no conversation');
    const line = c => [
      `- ${c.at} · ${c.agentName ? `${c.agentName} (${c.agentSlug})` : 'no agent (the server)'} · ${where(c)}${c.conversationId ? ` · conversation ${c.conversationId}` : ''}`,
      `  which part and why: ${c.detail}`,
      !c.handling ? '  handling: not tracked for this' : `  handling: ${c.handling.name} (${c.handling.status})${c.handling.by ? ` · by ${c.handling.by}` : ''}${c.handling.note ? ` · note: ${c.handling.note}` : ''}`,
      ...(c.conversationId ? [`  read it: ${base}/conversations/${c.conversationId}`] : []),
    ].join('\n');
    return [
      `# ${data.kind.label} — \`${data.kind.id}\`: the cases ${errorPeriodWords(data)}`,
      `${data.kind.name} — ${data.kind.about}`,
      `${data.total} in all${data.total > data.cases.length ? `, the newest ${data.cases.length} below` : ''}. The Hebrew lines are the management center's own words (the "מרכז התקלות" page, a click on the kind) — quote them as they are.`,
      'Handling = what was decided about the error\'s group in Admin → Errors: לא טופל (new) · בטיפול (looking at it) · טופל (handled before this case) · חזר אחרי טיפול (it happened again after it was marked handled) · לא מטפלים (ignored).',
      '',
      ...(data.cases.length ? data.cases.map(line) : ['It did not happen in this period.']),
    ].join('\n');
}

router.post('/error-center/kinds/:kind', async (req, res) => {
  try {
    const b = req.body || {};
    const who = await alertSettingsWriter(req, res);
    if (!who) return;
    if (b.reset === true) await errorAlertSettings.reset(req.params.kind);
    else await errorAlertSettings.set(req.params.kind, { recipients: b.recipients, minSeverity: b.minSeverity }, who);
    sendText(res, [`Saved by ${who}.`, '', errorCenterText(urls(req).base, await errorCenterOverview.overview())].join('\n'));
  } catch (err) { errorCenterFail(res, err, 'change the alert setting'); }
});

// ─── Personal OpenAI keys for the Lybi team ───────────────────────
// builder/services/personalOpenAIKey.js — the person's own project key (a
// service account in Lybi's OpenAI project, named by them and marked with
// their address) and Lybi's one shared admin key (usage and costs) — no admin
// key is made per person. The same "Lybi team" as
// data retention and the error center: the owner of this personal link is an
// every-agent manager. The keys are in this one answer only: never stored,
// never logged.

router.post('/openai-key', async (req, res) => {
  try {
    const owner = linkOwner(req);
    if (!owner || !owner.email) {
      return res.status(403).type('text/plain').send('No key given. A personal OpenAI key is only for the Lybi team, through their own personal Lybi link.');
    }
    const grants = await manageAccess.grantsFor(owner.email);
    if (!grants || !grants.all) {
      return res.status(403).type('text/plain').send(`No key given. Personal OpenAI keys are for the Lybi team (every-agent managers of the management center), and ${owner.email} is not one. Nothing else on this door changes for them.`);
    }
    const out = await personalOpenAIKey.issue(owner.email, (req.body || {}).name);
    res.set('Cache-Control', 'no-store');
    // A script reading the answer (Codex calling with fetch) asks for JSON;
    // an assistant reading it as a page gets the text below.
    if (/application\/json/i.test(req.get('accept') || '')) {
      return res.json({
        email: owner.email,
        OPENAI_API_KEY: out.key,
        OPENAI_ADMIN_KEY: out.adminKey,
        keyName: out.name,
        project: out.project.name,
        previousProjectKeyRevoked: !!out.revoked,
        olderKeysNotRevokedYet: out.notRevoked || 0,
        doNow: 'Save both as user environment variables OPENAI_API_KEY and OPENAI_ADMIN_KEY on this person\'s computer; never put them in git, a task, a KB or a message, and never print them again. The admin key is Lybi\'s shared admin key: use it only to read usage and costs. Shown this once; asking again revokes this project key and gives a new one.',
      });
    }
    sendText(res, [
      `# Personal OpenAI keys — ${owner.email}`,
      '',
      'Shown this once.',
      '',
      'OPENAI_API_KEY (their own project key — for calling the models):',
      out.key,
      '',
      'OPENAI_ADMIN_KEY (Lybi\'s shared admin key — for reading usage and costs only):',
      out.adminKey,
      '',
      `The project key is named "${out.name}" in Lybi's OpenAI organization, in the project "${out.project.name}", so this person's usage shows under that name. The admin key is Lybi's one admin key: the same for everyone on the team, and it is not revoked when they ask again. Use them straight against https://api.openai.com; no Lybi server is in between.`,
      out.revoked ? 'Their previous project key is revoked now: anything that used it needs this one.' : null,
      out.notRevoked ? `${out.notRevoked} older project key(s) of theirs could not be revoked yet — ask again later to finish.` : null,
      '',
      'Do now:',
      '1. Save both on this person\'s computer as user environment variables, OPENAI_API_KEY and OPENAI_ADMIN_KEY (if a name is taken by another key, ask them which name to use). Windows: [Environment]::SetEnvironmentVariable("OPENAI_API_KEY", "<key>", "User") — new terminals see it. macOS / Linux: export lines in ~/.zshrc or ~/.bashrc.',
      '2. Never put them in a file that goes to git, an agent, a task, a KB or a message, and never print them again — not to the person, not in a summary.',
      '3. Check once: GET https://api.openai.com/v1/models with "Authorization: Bearer $OPENAI_API_KEY" answers 200.',
      '',
      'The admin key is Lybi\'s shared admin key, a full admin key of the organization (OpenAI makes no read-only kind through its API). Use it ONLY to read: GET https://api.openai.com/v1/organization/costs and /v1/organization/usage/completions (and the other usage reports), e.g. ?start_time=<unix>&group_by[]=api_key_id&group_by[]=line_item. Never create, change or delete keys, projects or people with it.',
      '',
      'Costs: what one action cost = the `usage` in that response (tokens in / out / cached, per model) × the model\'s price on OpenAI\'s own pricing page; add the actions up as you go. The costs report gives the real dollars per day and per key (it lags a few hours). When the person sets a limit ("no more than $2 on images for this"), estimate before you start, keep the running total, and stop and ask before going over it. Warn them before anything big: many documents, long files, many images.',
      '',
      `Project key lost or leaked? Ask again (POST ${urls(req).base}/openai-key { "name": "..." }): that revokes this project key and gives a new one. The admin key stays the same — if it leaked, tell Shlomi.`,
    ].filter(l => l !== null).join('\n'));
  } catch (err) {
    if (err instanceof personalOpenAIKey.PersonalKeyError) return res.status(err.status).type('text/plain').send(`No key given — ${err.message}`);
    console.error('[builder-mcp] personal OpenAI key failed:', safeError(err));
    res.status(500).type('text/plain').send('Could not make personal OpenAI keys.');
  }
});

module.exports = router;
