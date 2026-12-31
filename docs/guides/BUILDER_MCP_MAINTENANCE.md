# Builder MCP — maintaining the AI front door

> **Who this is for:** any session (or human) that changed Builder V2 and
> needs outside AI assistants to know about it — or that found an
> assistant getting something wrong through `lybi.ai/builder/mcp`.
>
> **When:** after the feature is approved, in the same session as the
> Alfred update (`ALFRED_UPDATE_PROTOCOL.md`). The two overlap a lot —
> this door serves Alfred's own knowledge — but not completely, and the
> gaps are listed below.
>
> **Why this exists:** the door is the one place where an AI we did not
> build, with no memory of us, has to learn the whole platform from a
> single URL. Anything it cannot read, it guesses. Anything it guesses in
> an agent body saves cleanly and then silently does nothing at runtime.

---

## 1. What it is, in one minute

A person pastes **`https://lybi.ai/builder/mcp`** into any AI chat (Claude,
ChatGPT, Codex, Claude Code) and says "help me build an agent". The page
teaches the assistant the platform in prose and hands it URLs for
everything else. Reads are plain GETs; changes are one POST.

**It is not an MCP server.** MCP is a protocol and a chat handed a URL
does not speak it — it fetches. The path is called `mcp` because that is
the word people reach for. A real MCP adapter could wrap these same
handlers later; it would add reach, not capability.

**Everything lives in one file:** `builder/routes/mcpRoute.js`, mounted in
`server.js` at `/builder/mcp` — deliberately outside `/api`, because
people type and paste this URL.

| Route | What it gives | Backed by |
|---|---|---|
| `GET /` | The entry page — the whole teaching, as prose | `entryDoc()` in the route file |
| `GET /agents` | Every agent, names + slugs | `alfredTools.listAgents` |
| `GET /agents/:slug` | Full project JSON — body, crews, versions. The thing that gets edited | `builderProjects.hydrateProject` |
| `GET /agents/:slug/conversations` `?channel=whatsapp\|web\|voice\|builder\|simulation&limit=30` | Recent chats, **newest activity first** (`conversations.last_message_at`, task #1066 — `updated_at` does not move on a turn, so an old WhatsApp conversation sank), each with its channel | `alfredTools.listConversations` (channel rule: `builder/services/conversationChannel.js`) |
| `GET /agents/:slug/log` | Change history and reasons | `alfredTools.changeLogText` |
| `GET /conversations/:id` | Transcript + per-turn addon digest; on WhatsApp each agent message also says where it got to — sent / delivered / read / failed with Meta's reason (#1100) | `alfredTools.readConversation` (delivery: `whatsappWebhook/delivery.js`) |
| `GET /kbs` · `GET /agents/:slug/kbs` · `GET /kbs/:name/files` · `GET /kbs/:name/files/:fileId` | Knowledge bases (task #868): every KB with connected agents + which KB Retrievers search it (and retrievers naming a KB that doesn't exist); one agent's KBs with per-retriever status; a KB's files; one file's chunk text. `hq` (Lybi HQ's own brain, same index) is never listed | `alfredTools.listKnowledgeBases` / `agentKnowledgeBases` / `listKbFiles` / `readKbFile` — also Alfred's `list_knowledge_bases` / `list_kb_files` / `read_kb_file` |
| `POST /agents/:slug/kbs` `{ namespace }` | **Connect** an existing KB to an agent (a `kb_links` row). Add-only, idempotent; refuses a name that isn't a real KB in this environment (or `hq`) and changes nothing. Saves no version | inline in `mcpRoute.js`, `alfredTools.kbExists` |
| `GET /conversations/:id/export?include=messages\|outputs\|full` | The conversation as **JSON** for handing to another AI — messages, each reply's addon runs (outputs, field writes, transitions) and, since #985, `replyTiming` (how long the reply took), and `providerRefusal` on a refused turn's messages and Talker run (BUILDER_V2.md §77), `full` adds prompts. Byte-for-byte the Builder Chat "Export" button's file | `builder/services/conversationExport.js` (shared with `GET /api/agents/:slug/conversations/:convId/export`) |
| `GET /runs/:id` | One addon run in full — assembled prompt, raw/parsed output | `alfredTools.readRun` |
| `POST /agents/:slug/conversations` `{ name, version?, label?, startCrew?, fields? }` | **Start a simulated conversation** (task #894) — a real conversation stamped `metadata.kind = 'simulation'`, owned by a fresh synthetic user. `name` is a roster name; `version` is `active` (default) or `published` | `builder/services/mcpConversations.js` → `startConversation` |
| `POST /conversations/:id/messages` `{ text }` | **One turn, whole reply, no stream** — `{ reply, crew, fieldsWritten, transition, addons }`. Refuses any conversation without the simulation stamp | `mcpConversations.sendMessage` — posts to the live chat's own endpoint and collects its events |
| `GET /conversations/:id/state` | Fields / memory / thinking / summaries, the current crew and `audience` (`real` / `test`), for ANY Builder conversation (read-only) | `mcpConversations.readState` |
| `POST /conversations/:id/audience` `{ audience: "real" \| "test" }` | **Mark one of the door's OWN simulations real or test** (task #968) so an outside AI can watch a trigger reach it by itself. Refuses any conversation without the simulation stamp. Jsonb merge, no other change | `mcpConversations.setAudience` |
| `POST /simulations` `{ name, agent, version?, label?, persona+goal? \| lines?, maxTurns?, model?, startCrew?, fields? }` | **Release a simulation job** (task #897) — answers at once with `{ id, status: "pending", conversationId }`; the server then runs that ONE conversation by itself | `builder/services/simulationJobs.js` → `releaseJob` |
| `GET /simulations/:id` · `GET /agents/:slug/simulations` | A job's status / result (JSON); an agent's jobs, newest first (text) | `simulationJobs.getJob` / `listJobs` |
| `POST /load-tests/estimate` `{ agent, conversations, … }` | **What a load test would cost** (task #902) — `{ usd, capUsd, overCap, basis, unpriced }`; nothing starts | `builder/services/loadTests.js` → `estimate` |
| `POST /load-tests` `{ name, agent, conversations, version?, start?, lines? \| persona+goal?+turns?+model?, label? }` | **Release a load test** — one conversation alone (baseline), then N at once through the public address; refused over $20, stops at $20 spent. Answers with the run digest | `loadTests.releaseRun` |
| `GET /load-tests/:id` · `POST /load-tests/:id/stop` `{ name }` · `GET /agents/:slug/load-tests` | A run's digest — verdict, baseline vs under load, errors by kind, cost, server vitals, every conversation's turn times (JSON); stop it; an agent's runs (text) | `loadTests.getRun` / `stopRun` / `listRuns` |
| `GET /agents/:slug/errors` `?status&source&kind&area&sort` · `GET /agents/:slug/errors/:fingerprint` | **The error center, read only** (task #903) — one line per problem with its count; one problem's occurrences with conversation + technical details (text) | `builder/services/errorCenter.js` → `listGroups` / `listOccurrences` |
| `GET /agents/:slug/customer-problems` `?range=today\|week` | **Customer-chat problems in plain Hebrew** (task #985) — for "what went wrong with my customers today": one line per customer turn that went wrong (Error Center `source = customer`, ignored groups left out) plus "no reply" (a customer message unanswered after 3 minutes, computed at read time), each with what happened / what to do / how it ended / the customer's last message. The SAME sentences as the management page `/lybi/manage/<slug>` — the table lives in the service, change wording only there (text) | `builder/services/customerProblems.js` → `listProblems` (also `GET /api/manage/...`, `builder/routes/manageRoute.js`). Not in `alfredTools` — Alfred untouched by request |
| `GET /agents/:slug/customer-conversations` `?range=today\|week&status=act\|info\|ok\|problem` | The period's customer conversations with their status; since #1066 each line names its channel ("on WhatsApp", "in the site chat") | `customerProblems.listConversations` (the management center's conversations page reads the same statuses) |
| `GET /access` · `GET /agents/:slug/access` | **Who can open the management center** (`/lybi/manage`, task #985) — every grant (address → EVERY agent, or one agent), a line naming the every-agent managers, and **Builder sign-in**: the whole-domain and named-address rules of `builder_access` (only where the access lock is on; otherwise one line says the Builder is open); for one agent its own grants + the every-agent ones (text). **Read only by decision:** the door has no identity, so a grant tool here would let anyone give themselves access. The Builder switch (a named address) and the every-agent switch are turned on the management center's "צוות" page by an every-agent manager (`builder/services/manageTeam.js`); per-agent grants are rows in `manage_access` (migration 070), added by the Lybi team | `builder/services/manageAccess.js` → `listGrants`, `access/people.js` → `listRules` (the same tables `builder/routes/manageRoute.js` and the access lock check) |
| `GET /retention` · `GET/POST /agents/:slug/retention` `{ conversations?, fields?, context?, runs?, confirm?, expected? }` · `POST /agents/:slug/retention/run` | **Data retention per agent** (BUILDER_V2.md §76) — every agent's periods; one agent's periods ("keep" or 7 / 30 / 90 / 365 days after a conversation's last activity), ready (migrations 079, 092) / automatic / running, its last 10 sweeps with what each deleted per kind and table, who changed what, and the conversations of unknown agent (never deleted) (text). A deleted agent: its id instead of the slug. **Writes delete data for good:** only through a personal link whose owner has an every-agent grant (403 otherwise — also on an environment without the access lock); a change that would delete something answers 409 with the counts until it is sent with `confirm: true` and those counts in `expected`; run now waits up to 50 s. The old `POST /retention` and `/retention/run` answer 410 and change nothing | `builder/services/dataRetention.js` (`overview`, `status`, `setSettings`, `sweep` — the management center's "זמן שמירת מידע" page, `builder/routes/retentionRoute.js`, uses the same). Offline proof `node scripts/test-retention.js` (section I mounts the door alone) |
| `GET /agents-overview` | **Every agent on one page** (task #1118, BUILDER_V2.md §91) — published version and when, changes not published yet, WhatsApp numbers (default / routed for certain phones), demo users, other connected channels, last customer conversation and its channel; test and archived agents left out (text) | `builder/services/agentsOverview.js` (the management center's "סוכנים" page) |
| `GET /error-center` · `POST /error-center/kinds/:kind` `{ recipients?, minSeverity? }` or `{ reset: true }` | **The error center** (task #1046) — every kind of error the platform catches, from the error registry: its severity, where it shows (Admin → Errors, the management center's customer problems with their sentences, what a customer sees, retries), who gets the email and from which severity (saved or default), and the count by source in a period — `?range=today\|week\|month` (default) or `?from=&to=` — then the customers left without an answer (`no_reply`), the failures by add-on and by trigger + stage, each with its cases link: `/kinds/:kind/cases`, `/addon-cases`, `/trigger-cases` (#1118, BUILDER_V2.md §90) (text). **Writes** change one kind's alert setting (only the keys sent; `minSeverity` critical / high / medium / low / off), or put it back to the default — only through a personal link whose owner has an every-agent grant (403 otherwise), as data retention | `builder/services/errorCenterOverview.js` (reads `errorRegistry.js` + `errorAlertSettings.js` + `error_events`; the management center's "מרכז התקלות" page uses the same). Offline proof `node scripts/test-error-registry.js` (section F mounts the door alone) |
| `POST /openai-key` `{ name }` | **Personal OpenAI keys for the Lybi team** (BUILDER_V2.md §89) — so a person's own assistant calls OpenAI directly and reads its own costs. Only through a personal link whose owner has an every-agent grant (403 otherwise, OpenAI never called); no `name` → 400 "ask the person first". Answers ONCE, `Cache-Control: no-store`, with the person's own project key (a service account in the OpenAI project of this environment's `OPENAI_API_KEY`, named `<name> [personal <email>]`) and Lybi's ONE shared admin key — the server's own `OPENAI_ADMIN_API_KEY`, the same for everyone, for reading usage and costs only (full — OpenAI's API has no read-only kind; the text says read only). No admin key is ever made or revoked (Shlomi, 2026-12-30). Asking again makes the new project key first, then revokes only that address's older project keys. `revokeAll` also cleans up old personal admin keys from before 2026-12-30 (`sk-admin…` marked `[personal <email>]`, never the server's own). Nothing stored or logged. The entry page also teaches per-action cost and keeping to a limit the person sets | `builder/services/personalOpenAIKey.js` (OpenAI Admin API with `OPENAI_ADMIN_API_KEY`; the project is found by `providerSpend.hintMatches`). Battery `node scripts/test-personal-openai-key.js` (offline, fake OpenAI; `--live` once against the real one, cleans up) |
| `GET /agents/:slug/users` · `GET /agents/:slug/users/:id` · `GET /agents/:slug/team-identity?side=&email=&page=` | **The agent's people: real / demo / us** (tasks #999, #1067, #1118, BUILDER_V2.md §92) — real (nobody yet) and demo users with name, phone, conversations, created, last active, suspended, "also on other agents"; our team as up to two identities per person; one user or one identity + the conversations with links (text). **Read only** — a person suspends / marks / deletes on the management center's Users page | `builder/services/manageUsers.js` → `listUsers`, `identityPage`, `getUser`, `listConversations`; `teamIdentities.js` (also `GET /api/manage/agents/:slug/users…`, `builder/routes/manageRoute.js`) |
| `POST /simulate/user-reply` `{ persona, goal?, conversationId \| transcript, model? }` | "What would this persona say next" → `{ text, done, model }`. Stateless; default model is `EVERYDAY_MODEL` | `mcpConversations.userReply` |
| `GET /addons` | **Every addon descriptor, in one page** | reads `builder/addons/*.addon.json` |
| `GET /triggers` | **Triggers, in one page** (task #950) — where they live in the body, the envelope (real customers only — #968 — quiet hours, limits, filter), every trigger type with its `purpose`, `configReference` and defaults | `builder/services/mcpTriggers.js` → `triggersPage`, reading the trigger-type registry (`builder/triggers/*.trigger.json`) |
| `GET /agents/:slug/thinking` | **The agent's thinking domains** (task #1073, BUILDER_V2.md §93) — per crew, in order: each Thinker / Field Interviewer, its domain key, on / off, shared or not (text). Definitions only; results and `thinkingWriters` (who wrote each domain last) are in `GET /conversations/:id/state`. Offline battery: `scripts/test-thinking-domains.js` | `builder/services/thinkingDomains.js` |
| `GET /agents/:slug/crew-tree` · `POST /agents/:slug/crew-tree` `{ parents?, replace?, order? }` | **The CREWS sidebar hierarchy** (task #855) — read it as an indented tree; change which crew is shown under which (`parents` merges, `null` = top level, `replace: true` = whole tree) and the sidebar order (`order`). Display only — the runtime never reads it. Refuses unknown crew ids and loops. **Written in place** into the active (and viewing) agent version — no new version (§4 exception) | `builder/services/crewTree.js` (validate / render) + `builderProjects.setAgentCrewTree` (jsonb_set of the one key) + `reorderCrews` |
| `GET /agents/:slug/model-route` · `POST /agents/:slug/model-route` `{ route: "direct" \| "vertex" }` | **The model route** (task #984; live since 2026-12-08) — Direct (our provider keys) or Vertex (every model call through Google Vertex AI). Read: the route, whether THIS server has `VERTEX_PROJECT_ID`, and every add-on that would fail on Vertex (model not on Vertex, or OpenAI web search). Write: a **new active version** with `modelRoute` set (Direct = key removed, as the Builder stores it), answer lists what now fails. `POST /agents/:slug` keeps the current route when the body omits `modelRoute` (same keep-rule as `crewTree`); `"direct"`/`null` clears it; anything else 400 | `services/modelRoute.js` (`vertexProblems`, `vertexConfig`) + `saveAsNewVersion`; offline proof `node scripts/test-vertex-route.js` (section E mounts the door alone) |
| `GET /agents/:slug/field-setup` · `POST /agents/:slug/field-setup` `{ field, handling, crew? }` or `{ changes: [...] }` | **Field setup** (task #1022) — per field: what the next steps get, what is saved, the customer's message. Write: a **new active version** of the agent (and of the crews whose fields changed) from the latest active one; only the keys sent change, `null` = as always. `POST /agents/:slug` and `POST …/crews/:crewId` keep a field's `handling` when the body does not mention it | `builder/services/fieldSetup.js` (`read`, `change`, `keep` — the management center uses the same service); rules: `builder/runtime/fieldHandling.js`. Offline proof `node scripts/test-field-handling.js` (section K mounts the door alone) |
| `GET /agents/:slug/voice` · `POST /agents/:slug/voice` `{ enabled?, record?, readAloud?, voiceId?, language?, say?, clear?, description? }` | **Voice in the chats** (#1072, BUILDER_V2.md §80) — the microphone and the Listen button of the customer chat and the Builder chat, the ElevenLabs voice, the pronunciation table (`say`: merge; a word set to null is removed; `clear` empties it). Read in words; a change saves a new active version (publish to reach customers). Also the `voice` key in `POST /agents/:slug` (absent = kept, null = removed) | `builder/voice/voiceSettings.mjs` (`voiceProblems` / `tidyVoice`) + `saveAsNewVersion` |
| `GET /agents/:slug/triggers` · `GET /agents/:slug/triggers/:id/due` · `GET /agents/:slug/triggers/:id/explain?conversationId&at` | One agent's triggers (settings in words, next fire, heartbeat, recent events); who a trigger would act on now (calls `findDue` directly — never the dry-run sweep, which writes the heartbeat); why it did / didn't fire for one conversation at one moment. All read only | `mcpTriggers.agentTriggersText` / `dueText` / `explainText`. Not in `alfredTools` — #950 left Alfred untouched by request; move them there when Alfred learns triggers |
| `GET /live-data/types` · `GET /agents/:slug/live-data` · `GET /agents/:slug/live-data/:key` · `GET /live-data/runs/:runId` | **Live data** (#1058, BUILDER_V2.md §79) — the source types with their settings and defaults; an agent's sources (token, schedule, each input's last status, the text's size and age, cut, last / next run); one source (settings JSON, the text the agent gets now, the last 20 runs); one run (every log step, tokens, cost, the text it wrote) | `liveData/mcpText.js` over `liveData/service.js` — the same service the Builder and Admin use through `/api/live-data`. Not in `alfredTools` (no Alfred work since 2026-11-18) |
| `POST /agents/:slug/live-data` `{ typeId, name?, key?, settings?, schedule?, maxChars?, enabled? }` · `POST /agents/:slug/live-data/:key` `{ name?, settings?, schedule?, maxChars?, enabled? }` · `POST …/:key/run` · `POST …/:key/delete` | Add (on by default — due at once), change (settings / schedule partial, `inputs` replaced whole, the key never changes), run now (returns the run id; a running source returns ITS run), delete (with its runs). **None makes an agent version** — sources are not in the body; only putting `{{live:KEY}}` in a prompt is an agent change | `liveData/service.js` (`createSource`, `updateSource`, `deleteSource`) + `liveData/executor.js` (`startRun`). Errors are sentences: unknown setting / type / key named, the list of what exists on 404 |
| `GET /whatsapp` · `POST /whatsapp/:phoneNumberId/connect` `{ agent, confirm? }` · `POST /whatsapp/:phoneNumberId/disconnect` `{ confirm? }` | **WhatsApp** (#1037) — the environment's numbers live from Meta, which agent answers each (or the default reply), the latest changes; connect / switch / disconnect. Taking a number from an agent needs `confirm: true` — without it a 409 with the SAME warning the management center shows. Makes no agent version (the link is not in the body) | `whatsappWebhook/numbers.js` — the same service as `/api/manage/whatsapp`. Offline battery: `scripts/test-whatsapp-numbers.js` |
| `POST /whatsapp/:phoneNumberId/phones` `{ phone, agent }` (`agent: null` removes) | **A customer's phone answered by another agent on a number** (#1092) — one agent per phone per number; every other phone goes to the number's agent. `GET /whatsapp` lists the matches under "Phones matched to an agent". No confirmation, no version | `whatsappWebhook/phones.js` — the same service as `PUT/DELETE /api/manage/whatsapp/numbers/:id/phones`. Offline battery: `scripts/test-whatsapp-numbers.js` (section E) |
| `GET /environments` · `GET /environments/:env/agents` · `GET /environments/:env/agents/:slug` | The environments (JSON, never the `db` entries); another environment's agents read from ITS server, each marked here / a copy / a different agent with the slug / not here; what copying one here would carry, where it lands, what a refresh would discard, the models it uses — changes nothing (text) | `builder/environments.js` + `builder/services/mcpCopy.js` → `listAgentsText` / `planText` |
| `POST /environments/:env/agents/:slug/copy` `{ workspace?, refresh? }` | **Copy an agent from another environment INTO this one** — the whole setup, same ids (agent + every version, crews + every version, KB links + file records + the KBs' chunks with their embeddings — each environment keeps its knowledge in its own database since #1014 — change history), in one transaction, then checked against the source's own API: the answer ends `VERIFIED` / `NOT IDENTICAL`. Source read through its public Builder API — no other environment's DB credentials on this server. Lands in `workspace` (folder name or id) or the environment's `copyInto` folder (staging: "Shlomi"); a refresh keeps the copy's folder. Same agent (same id) here → refreshed, automatically only when nothing made here would be lost, else 409 listing it until `refresh: true`. A different agent with the slug → 409, never touched. Refused into an `isProduction` environment (403) and on a server that doesn't know its environment (409 — a local server sets `LYBI_ENV`) | `mcpCopy.copyHere` → **`builder/services/agentCopy.js`** — the ONE copy engine, shared with `scripts/copy-agent-to-env.js` (skill `copy-agent`) |
| `GET /code/<path>` | Any allowlisted source file; directories list | `alfredTools.readPlatformFile` |
| `POST /agents` | Create an agent (name is enough) | `builderProjects.createProject` |
| `POST /agents/:slug` | Save an edited agent body | `saveAgentVersionAs` + `setAgentActive` |
| `POST /agents/:slug/crews/:crewId` | Save an edited crew body | `saveCrewVersionAs` + `setCrewActive` |
| `GET /people` | The LYBI board roster | `taskService.getAssignees` |
| `GET /tasks` | Open tasks, filterable; `all=1` adds closed | `taskService.getTasks` (+ opener filter in the route) |
| `GET /tasks/attention?name=` | "Needs my attention" | `commentsService.getTasksNeedingAttention` — the board's own definition |
| `GET /tasks/:id` | One task + comment thread | `getTask` + `getComments` |
| `POST /tasks` | Open a task (opener required; assignee Shlomi or the opener) | `taskService.createTask` |
| `PATCH /tasks/:id` | Edit — opener only; title, description, priority, type, due date | `taskService.updateTask` |

| `GET/POST/DELETE /domains` | List / add / remove a partner website allowed to call us from a browser. Needs `secret` = env `PARTNER_DOMAIN_SECRET`; unset → 503, feature off | `services/partner-origins.service.js` |

**Partner domains and the chat API:** the entry page's "Building your own
chat" section documents the EXISTING runtime chat calls
(`/api/agents/:slug/conversations[/…/messages]`, SSE) — nothing new there.
The only new piece is CORS: `server.js`'s production allowlist runs first
and unchanged, and only an origin it rejects is checked against the
partner list (one row in `provider_config`, key `partner_cors_origins`,
refreshed per instance every 30s). That check can only add, never block,
and never throws. Proof: `node scripts/test-partner-cors.js` — it runs the
literal CORS block from `server.js` through the real `cors` package. Run it
after ANY change to the CORS setup. If the hardcoded list or the stream
events change, update the entry page section.

**Simulated conversations (task #894) — the server never runs a
simulation.** The door hands an outside assistant four building blocks and
the assistant orchestrates: it writes the user's lines itself, replays a
fixed script, or loops `user-reply`. Things to keep true:

- **A simulated turn IS a real turn.** `sendMessage` posts to
  `/api/agents/:slug/conversations/:id/messages` — the endpoint the live
  chat uses — over loopback (`127.0.0.1:$PORT`) and folds the event stream
  into one answer. Do not re-implement the turn in the service: a test
  whose turn differs from production is worse than no test. Consequence:
  any harness that mounts the door for these routes must also mount
  `runtimeRoute` and set `process.env.PORT` to its own port (the battery
  does).
- **The stamp is the guard.** `metadata.kind = 'simulation'` +
  `metadata.simulation = { by, version, ownerUserId, label }`. Writing is
  refused without it, so this door can never put words into a customer's
  conversation. The stamp also keeps simulations out of the Users tab and
  usage queries (`admin.service` lists only `builder-preview` / `live`).
- **Simulations are TEST, and triggers reach only REAL conversations**
  (task #968). That — not the simulation stamp — is what keeps triggers
  away: every trigger, Silence included, requires `metadata.audience =
  'real'` (gate-1 SQL + the `real customer` clause), and a conversation
  born through this door is `test`. (Before #968 this guide said triggers
  skip simulations; only Schedule did, Silence still reached them.) The
  door may flip ITS OWN simulations with `POST /conversations/:id/audience`;
  never anything else. Keep the entry page's "Real or test" paragraph,
  the "Things that are easy to get wrong" trigger line and `/triggers`'
  envelope list in step with `BUILDER_V2_TRIGGERS.md` "Real customers only".
- **Saved versions only** — `active` or `published`. Never `viewing`, and
  never override bodies: unsaved work cannot be tested from outside.
- **Daily caps** live in `provider_config` under `mcp_sim_usage:<date>`
  (`turns`, `userReplies`); limits from env `MCP_SIM_DAILY_TURNS` /
  `MCP_SIM_DAILY_USER_REPLIES`, default 2000 each.
- **The default model for the simulated user is ONE constant** —
  `EVERYDAY_MODEL` in `services/models.service.js`. When the everyday GPT
  model changes, change it there; the entry page reads it.
- **The model list is `/api/models`, never a copy** (task #975). The entry
  page only explains how to read it: `notes` = strength — weakness · speed
  · cost tier, `legacy: true` = replaced (still runs; not for new work).
  When the tagline format or the legacy meaning changes, change the
  "Models:" paragraph in `mcpRoute.js` and the #975 checks in
  `test-builder-mcp.js` ("talking to an agent").
- **The Admin Conversations screen** shows the kind (`source:
  'simulation'` from `GET /api/agents/:slug/admin/conversations`) as a
  "Simulated" tag and filter.

**Simulation jobs (task #897, phase 1) — the server runs one conversation
by itself.** `POST /simulations` creates the conversation and a job row,
answers, and then runs the job in the same process (`setImmediate`).
Things to keep true:

- **This relies on the service being always-on** — `--no-cpu-throttling`
  and `--min-instances 1` in `deploy.sh`. Remove either and a released job
  stalls the moment the request has answered.
- **A job only composes the building blocks** in `mcpConversations.js`
  (`userReply` + `sendMessage`), so a job's turn is the same real turn,
  with the same stamp, caps and logs. Do not give jobs their own turn.
- **Storage is the existing `test_runs` table**, `type = 'simulation'`
  (`input` = the setup, `output` = turns / stop reason / result). No
  schema change; the old Test Runner's rows (`individuals`, …) share the
  table and are never returned as simulations.
- **Interrupted jobs are detected at read time**, not at startup: every
  turn bumps `updatedAt`, and a job still running with no heartbeat for
  10 minutes is saved as `interrupted` when next read. A startup sweep
  would let one instance mark another instance's live job.
- **A separate simulation service, later:** deploy the same code as a
  second Cloud Run service and set `SIMULATION_SERVICE_URL` on the main
  one. `releaseJob` then forwards to `POST <url>/api/simulations`
  (`builder/routes/simulationsRoute.js`) and that service runs the job;
  both share the database, so reading jobs works from either. Nothing
  else changes — not the door, not the Admin screen.
- **Admin → Simulations** (`SimulationsTab.tsx`) reads
  `GET /api/simulations?agentSlug=` and can release a job itself — the
  "New simulation" form posts `{ slug, by, body }` to `POST
  /api/simulations`, the same call the main server uses to forward. The
  form's "Released by" is free text; only the door checks the name
  against the roster.
- **Phase 1 limits, on purpose:** one conversation per job, no cancel, no
  grading, no saved scenarios.
- **Verify:** `node scripts/test-simulation-jobs.js` (offline — job logic
  with stand-ins), then release one real job against a test agent.

**The shared knowledge repository (task #893) — guidance only.** The door
does not read or write `lybi-knowledge`; it tells assistants where it is
and when to pull, read, write and push (`KNOWLEDGE_REPO` in the route, env
`LYBI_KNOWLEDGE_REPO` to override). The same text lives in
`AGENT_BUILDING_INSTRUCTIONS.md`; the full rules live in the repository's
own `RULES.md`, so they change without a deploy. `GET /agents` ends with a
one-line reminder — added in the route, not in `alfredTools.listAgents`,
because Alfred has no git and must not be told to use it. Alfred's brief
says the repository exists and that he cannot reach it.

**Task board rules:** the **LYBI** board only (`task.service`, platform
DB) — never `/api/taskboard`, which is the IC board. Every name is
resolved against the roster and stored in its exact spelling, because
attention, notifications and the digest email all match on it. What an
opener may edit is the `OPENER_EDITABLE` list in the route; status,
assignee and release notes stay on the board, where they belong to the
assignee and to Shlomi.

**What it deliberately does NOT have:**

- **No auth of its own.** Where the access lock exists (#1027,
  `BUILDER_ACCESS.md`) the gate in front of the server checks each person's
  personal link before this router runs, and `writer()` takes the person from
  it. Build every own address from `urls(req).base` — it carries the key —
  never from `origin`, unless the address is public. Elsewhere: no auth, as
  decided for the pre-launch platform.
- **No body validator.** `alfred/services/bodyValidator.js` is a
  hand-maintained mirror of the real spec. Gating writes on it would make
  the newest platform capability the one thing this door rejects. Safety
  comes from versioning instead (§4).
- **No publish.** Nothing here can reach a customer.

---

## 2. The free tier — reaches the door with no work

The door reads live files and wraps existing readers, so a lot arrives on
its own. **Restart the server** after any of these.

| You changed… | Reaches the door via… |
|---|---|
| Added / edited an addon (`builder/addons/*.addon.json`) | `/addons` and `/code/builder/addons/` — both read the directory |
| Added a trigger type (`builder/triggers/*.trigger.json` + its registered server half) | `/triggers` — reads the registry. Give the descriptor a `configReference` (one line per config key) and a `purpose`; the page prints both. If the type has a one-line summary, add it to `summarize()` in `mcpTriggers.js` |
| Added a live source type (`liveData/types/<typeId>/` — `type.json` + `run.js`, optional `prompt.md`) or a reader (`liveData/readers/`) | `/live-data/types` — reads the registry: `purpose`, the `settings` fields (with `help`), `promptTokens` and `defaults` are printed as they are. Nothing in `mcpRoute.js` changes |
| Plugin, runtime, trigger code | `/code/builder/...` |
| `builder/types/index.ts` | `/code/builder/types/index.ts` — the entry page tells the assistant to read it for shapes |
| `builder/promptPlaceholders.json` | `/code/builder/promptPlaceholders.json` |
| Alfred's brief (`alfredContext.js`) | `/code/alfred/services/alfredContext.js` — the entry page calls it "the fullest written description of the builder" |
| A guide under `docs/guides/` or `docs/features/` | `/code/docs/...` |
| An improvement to an `alfredTools` reader | The matching route, since it calls the same function |

**Consequence:** the best place to teach most things is still where
§2 of the Alfred protocol says — the types file's doc-comments, the addon
descriptor's `purpose`, Alfred's brief. Do that and both Alfred and the
door learn it at once.

---

## 3. The checklist — what to update when

### 3.1 You added a top-level section to AgentBody

- [ ] **`normalizeAgentBody()` in `mcpRoute.js` — decide whether it needs
      a default.** Open the client's `bodyOfAgent` in
      `aspect-react-client/src/builder/state/entityBody.ts`:
  - The key is emitted **unconditionally** (`domains: agent.domains ?? []`)
    → **add it** to `normalizeAgentBody` with the same empty default.
  - The key is behind the **empty == absent** trick
    (`...(x?.length ? { x } : {})`) → **do NOT add it.**

  The goal: a body written through the door has exactly the shape a
  Builder Save writes. (Since #69 in BUILDER_V2.md the Builder's dirty
  check canonicalises both sides, so a shape mismatch no longer shows
  phantom *"Agent has unsaved changes"* — but the battery below still
  asserts the exact shape.)
- [ ] Update the `bodyOfAgent` replica in `scripts/test-builder-mcp.js` to
      match the client, or the battery will test the wrong thing.
- [ ] If the section has a trap an assistant will fall into, add a line to
      **"Things that are easy to get wrong"** in `entryDoc()`.

(The Alfred protocol's §3.1 covers the other places a new section must
go — `hydrateProject`, the client `bodyOfAgent` (`entityBody.ts`), the patch
generator. Those are prerequisites: if `hydrateProject` does not map the
key, the door cannot show it either.)

### 3.2 You added a key to CrewBody

- [ ] `normalizeCrewBody()` mirrors the client's `bodyOfCrew`, which
      currently emits every key unconditionally — add the new one with its
      empty default unless `bodyOfCrew` makes it conditional.
- [ ] Update `bodyOfCrew` in the test replica.

### 3.3 Assistants need to SEE something new
(a new run type, KB files, trigger history, a new panel's output…)

- [ ] **Write the reader in `alfred/services/alfredTools.js`, not in the
      route.** Then Alfred gets it too, and there is one lens instead of
      two drifting ones. Return prose/markdown shaped for a model — look at
      `readConversation` and `readRun` for the pattern (digest first, a
      pointer to the full view second).
- [ ] Add a `GET` route in `mcpRoute.js` that calls it, with the same
      try/catch → `500` + readable message shape as its neighbours.
- [ ] Add a row to the **Reading** table in `entryDoc()`. An endpoint the
      entry page does not mention does not exist, as far as an assistant
      is concerned.
- [ ] Wire it into Alfred as well (`alfredRunner.js` → `TOOLS` +
      `runTool`), per the Alfred protocol §3.5.

### 3.4 Assistants need to DO something new
(delete a crew, reorder crews, duplicate an agent, attach a KB…)

- [ ] Add a `POST` route in `mcpRoute.js`. It must keep every invariant in
      §4 — above all, **nothing here may move `publishedVersionId`**.
- [ ] Body edits go through `saveAsNewVersion()` — never a bare service
      call — so they get normalised, versioned and activated the same way
      as every other write.
- [ ] Unknown ids answer `404` **with a sentence that tells the assistant
      what to do next** (the crew route lists the crews that do exist).
      An assistant that gets a bare 404 guesses.
- [ ] Add it to **Changing an agent** in `entryDoc()`, including whether
      to ask the person first. Anything not undone by switching a version
      (creating, deleting) → "ask before doing this".
- [ ] If it is a deletion or anything irreversible, stop and check with
      Shlomi before building it. Every current write is undoable; that is
      a property worth protecting.
- [ ] Add a test to the battery that proves the change is visible in the
      working copy (§6), not just that the call returned 200.

### 3.5 An assistant keeps getting something wrong

Fix the knowledge where it is cheapest and reaches most readers, in this
order:

1. The **source** it reads — a doc-comment in `builder/types/index.ts`, the
   addon's `purpose`, the relevant section of Alfred's brief. Fixes Alfred
   and the door together.
2. **"Things that are easy to get wrong"** in `entryDoc()` — for traps
   specific to working from outside (JSON spellings vs screen names, where
   crews live, what not to delete).
3. **A composed page** (§3.6), if the mistake comes from the assistant not
   fetching enough.

Test the fix by pasting the URL into a real chat and asking the question
that went wrong.

### 3.6 Something is always needed together

**Rule: bundle what is always fetched together and rarely changes; keep
separate what is fetched occasionally and specifically.**

`/addons` exists because answering "what addons exist and how is each
configured" took a directory listing plus one fetch per addon — eight
round trips — and a web chat gave up partway and asked the person to
paste the files by hand. If you see an assistant making the same run of
fetches every session, that run is a candidate for one page. Add the
route, then point the relevant row of the entry page at it.

Do not bundle the long tail — one plugin's runtime, one guide, one
transcript. That only wastes the reader's context.

### 3.7 You want assistants to read more of the source

- [ ] `READABLE_PREFIXES` in `alfred/services/alfredTools.js` is **the
      single allowlist** for both Alfred and this door. Changing it
      changes both.
- [ ] Never add `services/`, `hq/`, anything holding credentials, or
      another product's folder. `.env` is not under any current prefix;
      keep it that way.

### 3.8 You changed a service the door wraps

`hydrateProject`, `createProject`, `saveAgentVersionAs`,
`saveCrewVersionAs`, `setAgentActive`, `setCrewActive`, or any
`alfredTools` reader.

- [ ] Run the battery (§6). The write tests exist precisely because these
      functions have non-obvious behaviour — see §4, "writes move active".

### 3.9 The URL or domain changes

- [ ] `lybi.ai/builder/mcp` is a **302 redirect** in
      `aspect-react-client/firebase.json`, not a proxy. lybi.ai is the
      `lybi-prod` Firebase project and the server is Cloud Run in
      `aspect-agents`; Firebase can only rewrite to a Cloud Run service in
      its own project. A real same-domain URL needs either a Cloud Run
      domain mapping (e.g. `mcp.lybi.ai`) or the server deployed into
      `lybi-prod`.
- [ ] `MCP_URL` in
      `aspect-react-client/src/builder/components/FolderDrafts/aiSetupContent.ts`
      is what the Builder's AI dialog shows and copies. It follows the
      environment the Builder talks to (`VITE_API_URL`): Origin's server →
      `lybi.ai/builder/mcp`, any other → `<server>/builder/mcp`.
- [ ] Nothing in `mcpRoute.js` needs changing: every URL on the entry page
      is built from the request by `urls(req)`, which honours
      `X-Forwarded-Proto` / `X-Forwarded-Host`.

### 3.10 A new environment (lybi-prod, lybi-<customer>, …)

Each environment serves its own door from its own server, and the entry
page opens with "Environments — which Lybi you are on": this one, the
others, and the rule that agents never cross on their own (the person
may name an agent that lives elsewhere — and an agent can be COPIED here
from any other environment, below). The list is `builder/environments.js` —
**the one registry** (the door, Alfred, the Builder, the copy door and
`scripts/copy-agent-to-env.js` all read it; `scripts/environments.json` is
gone) — **one entry per environment**:

- [ ] Add it: `id`, `name`, `what` (one line, for the assistant), `app`,
      `mcp`, `server`, and `hosts` — every hostname the door can be
      reached on (the Cloud Run hostname is fixed per project, so this
      works with no setting). `LYBI_ENV=<id>` overrides the match.
- [ ] `isProduction` (customers use it — no copies INTO it through the
      door; the script needs `--yes-production`), `copyInto`
      (`{ workspaceId, workspaceName }` — where agents copied INTO it land
      by default; leave it out for the top level) and `db` (`host` = the
      Cloud SQL public IP, `credentialsFrom` = the git-ignored env file,
      `gcpProject`, `sqlInstance` — for the script only, never served).
- [ ] `server` must answer the Builder API with no auth: the copy door
      reads a source through `/api/builder/projects`, `/projects/list`,
      `/workspaces`, `/api/library/kbs`, `/api/library/files` and
      `/api/builder/alfred/agents/:id/log`. If those ever get auth, the
      copy door needs a credential for that source — decide it then.
- [ ] `mcp` is the **server's** address unless that site's hosting really
      reaches its own server. `lybi-staging.web.app/builder/mcp` does not:
      it shares lybi.ai's `firebase.json`, whose redirect goes to Origin.
- [ ] The task board stays on Origin (`BOARD_ENV`) until it moves.
- [ ] Check: `GET <server>/builder/mcp/environments` → `current` is the
      new id.

---

## 4. Invariants — do not break these

| Invariant | Why |
|---|---|
| **Never move `publishedVersionId`.** | It is the customer gate. Everything else here is undoable; that is not. One deliberate exception: a **copy** from another environment carries the source's published pointers as they are (a mirror). A brand-new copy is a new agent; a refresh that would CHANGE a published pointer here counts as a "change made here" and needs `refresh: true` after the person agreed. |
| **Copies: one engine, source read by API.** `builder/services/agentCopy.js` is the only copy implementation (the script reads the source DB, the door reads the source API — same bundle, same write, same check). Never write a second one, and never put another environment's DB credentials on a server. | Two copy paths drift; a server holding Origin's DB password could write to Origin. |
| **A write = new version + `setXActive`.** Never `saveAgentVersion` (in place). One deliberate exception: `POST /agents/:slug/crew-tree` (#855) writes ONLY `crewTree` in place (`setAgentCrewTree`), into active AND viewing — it is display-only organisation, and the Builder saves it the same way when someone drags a crew. | `hydrateProject` builds the working copy from **active** and reports `viewingVersionId` *as* active on load. `saveAgentVersionAs` alone moves only viewing — the version exists but the Builder never shows it. This was a real bug, caught only by testing the working copy. |
| **Normalise every body** (`normalizeAgentBody` / `normalizeCrewBody`), adding absent keys only. | Otherwise the Builder shows phantom "unsaved changes" (§3.1). |
| **No validator on writes.** | See §1. Versioning is the safety. Exception: `crewTree` (#855) is checked (unknown crew ids, loops → `400`, nothing saved) — it is saved in place, so there is no version to undo to. |
| **A body save that leaves a key out must not wipe it — for `crewTree`.** `POST /agents/:slug` carries the current `crewTree` over when the body doesn't mention it; `"crewTree": null` removes it. | The tree is the author's hand-made organisation; an assistant re-posting an older body (the #965 shape — `defaultCrewId` is still exposed to this) would silently flatten it. |
| **Text goes out as `text/plain`.** JSON only for `GET /agents/:slug`. | Chat reader tools refuse `text/markdown` outright. ChatGPT reached the page and then declined to show it. The content is still Markdown. |
| **Every URL on the entry page comes from `urls(req)`.** Never hardcode a host. | The same page is served on the Cloud Run host, through the lybi.ai redirect, and on localhost. |
| **One allowlist** — `alfredTools.READABLE_PREFIXES`. | Two lists drift. |
| **Errors are sentences that say what to do next.** | An assistant that gets a bare status code guesses. |
| **`entryDoc()` is a template literal.** Escape every backtick as `` \` ``; interpolate only `base` and `origin`. | An unescaped backtick ends the string and the module fails to load — the whole door goes down, not just the page. |

---

## 5. Keeping the sibling surfaces in step

There are three ways an outside assistant learns the platform, and they
share facts without sharing files:

| Surface | Audience | File |
|---|---|---|
| **This door** | Any chat, no setup | `builder/routes/mcpRoute.js` → `entryDoc()` |
| **The AI folder** | Claude Code / Codex on the person's machine, via the Builder wizard | `docs/guides/AGENT_BUILDING_INSTRUCTIONS.md` (written into the folder as `CLAUDE.md` / `AGENTS.md`) + `builder/routes/aiBundleRoute.js` (the code bundle and its fingerprint) |
| **Alfred** | Inside the Builder | `alfred/services/alfredContext.js` et al. |

When a fact about **how to work** changes (field types, where crews live,
what not to delete, the draft-vs-server choice), it usually needs saying
in both `entryDoc()` and `AGENT_BUILDING_INSTRUCTIONS.md`. They are
separate on purpose — one is read cold from a URL, the other sits beside a
draft file — so keep them consistent rather than merging them.

| When you change… | Also check… |
|---|---|
| The entry page's rules | `AGENT_BUILDING_INSTRUCTIONS.md` says the same thing |
| What files a folder user should have | `MANIFEST` in `aiBundleRoute.js`. Any change to a file in it changes the fingerprint and marks every folder copy stale — expected, but it happens on every deploy that touches `builder/` or `alfred/services/` |
| What the Builder's AI dialog says about this door | `MCP_NOTE` / `MCP_URL` in `aiSetupContent.ts` |
| The person-facing explanation | `docs/guides/WORK_WITH_CLAUDE_CODE.md` |
| The Claude Code skill | `.claude/skills/build-agent/SKILL.md` only points at the instructions file — keep it that way |

---

## 6. Verify

### The battery

```bash
cd aspect-agent-server
node scripts/test-builder-mcp.js
```

Exits `1` on any failure. What it covers:

- **Surface** — entry page status and content type, `text/plain`,
  URLs built from forwarded headers, `/addons` completeness, the `/code`
  allowlist refusing `services/` and `..` traversal.
- **Reads** — list, one agent, conversations, log, unknown-slug `404`.
- **Conversation export** — read-only, on the newest real conversation with
  addon runs: each `include` level has the right shape, the default is
  `outputs`, and the door returns exactly what the Builder button's
  function returns.
- **Writes, on Claude's own test agent `zz-mcp-test`** (created if absent,
  kept afterwards) — a new version exists; **active moved**; published did
  not; the **working copy shows the edit**; the previous version is
  intact; same for a crew.
- **The phantom-dirty invariant** — replicates the client's
  `bodyOfAgent` / `bodyOfCrew` and asserts the Builder would show *no*
  unsaved changes: after a write, and on an agent created through
  `POST /agents` (that one is deleted afterwards).
- **Refusals** — malformed body `400`, unknown crew `404` with the real
  crew list.
- **Customer problems / management center access (#985)** — the plain-words
  page, and `/access` + `/agents/<slug>/access` (read only, no POST). The
  access pages need migration 070 in that database. Offline twins:
  `node scripts/test-customer-problems.js` and `node scripts/test-manage-access.js`
  (stand-in DB — sign-in, grants, the doors, the conversation window, the
  access pages).
- **Conversation lists (#1066)** — offline twin `node scripts/test-conversation-reader.js`
  (PGlite): last-activity order, channels, `?channel`, the transcript's channel.
- **Data retention (§76)** — `/retention` reads; a change and a run without a
  personal link are `403` (nothing is written to that database). Offline twin:
  `node scripts/test-retention.js` section I — the Lybi team / a bank manager /
  no link, the confirm step, run now.
- **Personal OpenAI keys (§89)** — the entry page teaches `/openai-key`; a call
  without a personal link is `403` with no key (OpenAI is never called). The
  real issue lives in its own battery, `node scripts/test-personal-openai-key.js`
  (offline: who gets keys, the name, the project key and its name, the admin
  key = the server's own and none made, revoke-after-make of project keys
  only, what is never touched, failures, nothing printed); `--live` makes,
  uses and revokes real project keys once with staging's keys — run it after touching
  `personalOpenAIKey.js`.
- **Live data (#1058)** — on `zz-mcp-test` only, with feeds served by the
  harness and a fake model call (no network, no tokens): the entry rows, the
  types page, create (no agent version; stored off; defaults), 409 / 400 / 404
  sentences, run now + "already running" returns the same run, the run's log
  (a 403 feed marked failed, the cap's cut), cost, `{{live:KEY}}` rendering
  the stored text, a second run `unchanged` with no model call, change +
  turning on, the tick limited to that agent, duplicate (off, no text),
  deleting an agent deletes its sources, delete. Needs migration 081 in that
  database. Offline twin: `node scripts/test-live-data.js`.
- **Users (#999, #982)** — `/agents/<slug>/users` (real + test lists) and
  `/agents/<slug>/users/<id>` (unknown agent / user → 404, no POST). Offline
  twin: the "users" part of `node scripts/test-manage-access.js` (the
  management center's Users routes + the MCP pages on a stand-in DB).
  Auto-suspend (#1002): a user's line says "auto-suspends at <time>" while
  the limit is ahead and "SUSPENDED since … (auto-suspend)" once it passed —
  worked out when read (`builder/runtime/userSuspension.js`); offline twin:
  the "auto-suspend" parts of the same battery.
- **Crew tree (#855)** — on two throwaway crews of `zz-mcp-test` (deleted
  in `finally`, tree emptied): write → stored as `crewTree.parents`, **no
  new version**, no phantom dirty; read renders the indented tree; a loop
  and an unknown crew are refused; a whole-body save WITHOUT `crewTree`
  keeps it; a bad `crewTree` in a body is refused; `null` + `order` move
  and reorder; `replace: {}` clears it (empty == absent); nothing under
  `builder/runtime/` mentions it.
- **Copy from another environment** — the entry page teaches it; `/environments`
  serves no `db`; unknown environment 404, this environment as source 400;
  the source's agent list reads (live GET to that server — Origin from
  staging); unknown agent 404. On a known non-production environment it
  copies a tiny source agent (`first`, else `test-3` — whichever is not
  here): the plan changes nothing; a copy pretending to be production is
  403; the copy is VERIFIED, reads back identical through the service and
  the door, lands in `copyInto`, has no phantom dirty; a second copy
  refreshes by itself; after a local edit it is 409 until `refresh: true`;
  an unknown folder is 404; a different agent with the slug is 409 and
  untouched. The probe is removed in `finally`. On a server without
  `LYBI_ENV` (unknown environment) it only checks the refusal. Run it with
  `TZ=UTC` from a laptop: timestamps are written as node-pg Dates, which
  are local time — a non-UTC process writes shifted `created_at`s.
- **Talking to an agent** — a simulated conversation is created with the
  stamp and the right version; unknown person / bad version / unknown crew
  are refused with a sentence; a real conversation cannot be written to;
  state is readable; `user-reply` rejects a missing persona and an unknown
  model. It does NOT run a model turn (that would make the battery slow
  and spend tokens) — after touching `mcpConversations.js`, also do one
  real turn by hand against a test agent.
- **WhatsApp phones and delivery** (#1092 / #1100) — on the environment's
  first WhatsApp number (skipped when there is none): match a phone nobody
  has (`+972500000099`) to `zz-mcp-test`, see it stored and listed on
  `GET /whatsapp`, "no change" twice, an unknown agent refused, remove it,
  "no change" again (the row is deleted in `finally`). The transcript of the
  newest WhatsApp reply with a Meta status says where it got to (skipped
  when there is none). Sending a template from a conversation (#1101) is
  deliberately NOT a door — see §1's rule on customer conversations; it is
  covered by `scripts/test-whatsapp-delivery.js`.

It writes to the platform database (`.env`). It never touches an agent
other than `zz-mcp-test` and the throwaway `zz-mcp-born-clean`.

**The replicas in the script mirror client code.** If `bodyOfAgent` or
`bodyOfCrew` changes, update them, or the invariant test goes quietly
wrong.

### After deploying

```bash
B=https://lybi.ai/builder/mcp
curl -sI  $B                            # 302 → the Cloud Run URL
curl -sL  $B | head -5                  # "# Lybi — building agents"
curl -sL -o /dev/null -w '%{content_type}\n' $B      # text/plain
curl -sL  $B/addons | grep -c '## builder/addons/'   # = number of addons
```

### In a real chat

Paste the URL into ChatGPT and into Claude and ask for something that
exercises your change. This is the only test of whether the prose
actually teaches it — an endpoint can pass every check and still be one
the assistant never thinks to use.

---

## 7. Deploying

- **Server deploy** ships the door itself.
- **Client deploy** (`deploy:lybi-prod`) ships the lybi.ai redirect and the
  AI dialog's link card.
- Neither is ever done without Shlomi saying so.

---

## 8. Incident gallery — why each rule exists

| What happened | Root cause | Rule |
|---|---|---|
| A write returned 200 but the Builder showed the old agent | `saveAgentVersionAs` moves viewing; `hydrateProject` reports viewing as active | §4 writes move active |
| First agent built through the door opened with "unsaved changes" | Created without `cortex`, `domains`, `enums`, `parameters`, `snippets`; the client always emits them as `[]` | §3.1, §4 normalise |
| ChatGPT reached the page but would not display it | Served as `text/markdown` | §4 text/plain |
| A web chat gave up and asked the person to paste the addon folder | Eight fetches to answer one routine question | §3.6 `/addons` |
| The assistant refused to guess addon config keys and stalled | Right instinct, no single page to read them from | §3.6 |
| Codex on Windows concluded the server was down | Folder instructions used `curl -s`; in PowerShell `curl` is `Invoke-WebRequest` and `-s` swallows the URL | §5 — the instructions file now lists endpoints, no shell syntax |
| Folder copy flagged stale "with no deploy" | Another session deployed at 17:24 | §5 fingerprint note |
| Page links would have been `http://…` behind a proxy | `trust proxy` is not set app-wide | §4 `urls(req)` |
| A task Codex opened (#920) showed on the board as one unformatted block (#931) | Its text held a `<messageId>` placeholder; the "already HTML?" test matched any tag-shaped text, so the description was stored raw. Assistants also write Markdown whatever they are told | Task text goes through `builder/services/boardHtml.js`: HTML only if it holds a real board tag, otherwise Markdown → board HTML with everything else escaped. Battery asserts it |

---

## 9. Known gaps

- **Folder + door in one session drift apart.** If an assistant edits the
  folder draft *and* posts to the server, the browser holds the old copy
  and the next Builder edit writes it back into the folder. Proposed: the
  entry page should say "pick one route per session"; a post made while a
  folder exists should also rewrite the draft file; the Builder should
  notice when the server's active version changes under it.
- **Plain web chats probably cannot POST.** Their browsing tools fetch;
  reading works everywhere, submitting likely needs Claude Code, Codex, a
  connector or a Custom GPT action.
- **No real MCP adapter.** Would let Claude.ai connectors attach natively.
- **The lybi.ai URL is a redirect**, not a same-domain page (§3.9).
- **`aiBundleRoute.collectDir` does not pass `exclude` into its recursive
  call.** Harmless today — the only `exclude` is on a non-recursive entry.

---

## 10. File map

```
aspect-agent-server/
  builder/routes/mcpRoute.js          THE DOOR — entryDoc, reads, /code, /addons, writes,
                                      normalizeAgentBody / normalizeCrewBody, urls(), sendText()
  server.js                           app.use('/builder/mcp', …)
  builder/environments.js             the environments (Origin, Lybi Staging, …) — the one registry, §3.10
  builder/services/agentCopy.js       THE copy engine: read (DB / API) · plan · inspect target · write · compare
  builder/services/mcpCopy.js         the door's copy rules: source by API, guards, placement, refresh, answer text
  scripts/copy-agent-to-env.js        the same engine from Shlomi's machine, source read from its DB
  alfred/services/alfredTools.js      the readers it wraps + READABLE_PREFIXES (shared allowlist)
  builder/services/builderProjects.js hydrateProject · createProject · save*VersionAs · set*Active · setAgentCrewTree
  builder/services/crewTree.js        the CREWS sidebar tree (#855): validate · merge · remap · render
  builder/services/mcpConversations.js  talking to an agent: start · one turn · state · user-reply
  builder/services/simulationJobs.js    simulation jobs: release · run in the background · status
  builder/routes/simulationsRoute.js    /api/simulations — Admin's list + the forward target
  scripts/test-simulation-jobs.js       offline battery for the job logic
  builder/services/loadTests.js         load tests: estimate · $20 cap · baseline → N at once · vitals · verdict
  builder/routes/loadTestsRoute.js      /api/load-tests — Admin's Load tests + the forward target
  scripts/test-load-tests.js            offline battery for the run logic (limits, cap, stop, verdict)
  builder/services/errorCenter.js       the error center: record · group · status (read here by /agents/:slug/errors)
  liveData/mcpText.js                   live data pages (#1058); logic in liveData/service.js + executor.js
  scripts/test-live-data.js             offline battery for live data (readers, run, cap, token)
  scripts/test-whatsapp-numbers.js      offline battery for WhatsApp numbers, the confirm rule, the default reply and customers' phones (#1092)
  scripts/test-whatsapp-delivery.js     offline battery for where a WhatsApp message got to (#1100) and the template send (#1101)
  builder/services/personalOpenAIKey.js personal OpenAI keys (own project key + Lybi's shared admin key) for the Lybi team (§89)
  scripts/test-personal-openai-key.js   its battery (offline; --live once against OpenAI)
  services/models.service.js          EVERYDAY_MODEL — the simulated user's default model
  builder/routes/aiBundleRoute.js     folder route: code bundle + fingerprint (sibling)
  docs/guides/AGENT_BUILDING_INSTRUCTIONS.md   folder route's instructions (sibling)
  docs/guides/WORK_WITH_CLAUDE_CODE.md         person-facing guide
  scripts/test-builder-mcp.js         the battery

aspect-react-client/
  firebase.json                                       lybi.ai/builder/mcp → 302
  src/builder/components/FolderDrafts/aiSetupContent.ts   MCP_URL · MCP_NOTE
  src/builder/components/FolderDrafts/FolderDraftsModal.tsx  the link card
  src/builder/state/entityBody.ts                     bodyOfAgent / bodyOfCrew + canonical forms — what "unsaved" means
```
