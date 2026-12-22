# Aspect Management 2

Itzik's own management platform: customers, projects, tasks, timesheets, people and load,
profitability, a CEO dashboard, CRM (leads, pipeline, quotes), permissions and an audit log, with
an AI assistant that works through scoped tools. Itzik built it himself with Claude Code and sent it
as a standalone app (Express + TypeScript server, React client, its own database and logins). This
folder is that code **ported into the platform** and kept as close to his as possible. It is
separate from the first management tool (`aspect-management/`, `/aspect/management`), and the two
share nothing.

The UI is at `/aspect/management-2` (Hebrew, RTL), in `aspect-react-client/src/aspect-management-2/`.

## Layout

| Path | What it is |
|---|---|
| `index.js` | The router, mounted with one line in `server.js` at `/api/management-2`. |
| `routes/` | His API: `ops` (dashboard, customers, projects, people), `work` (tasks, time, audit, export), `sales`, `admin` (users & permissions), `ai`, `auth`. |
| `services/actions.js` | Every write: permission check, validation (zod) and audit. The UI and the AI use the same functions. |
| `auth/rbac.js` | Roles, permissions and `scopeFor()`. Every read and every AI tool is filtered through it. |
| `services/metrics.js` | All business formulas (profitability, load, anomalies). |
| `ai/` | The assistant: a tool loop (`agent.js`), its tools (`tools.js`), the Anthropic call (`provider.js`). |
| `db/schema.js` | His Drizzle schema, with every table in the Postgres schema **`am2`**. |
| `db/seed.js`, `db/demo-data.json` | His demo dataset loader. Also used to import his prototype's export. |

## What changed from his package

- **Database:** his 33 tables live in schema `am2` inside the platform DB, because his `users` and `tasks` names would clash with the platform's. Migration `db/migrations/078_aspect_management_2.sql` and `080_am2_partners_lead_steps.sql` are derived from his Drizzle SQL. His numeric money/hours columns read as numbers through a custom type, because the platform's Drizzle 0.36 has no numeric `mode: 'number'`.
- **Sign-in:** the platform's own sign-in on project `aspect` (login + password, or Google). The client then calls `POST /auth/platform` with the session's email, and that returns this tool's own token with no expiry (HS256, `node:crypto`; secret `AM2_JWT_SECRET`, else derived from the DB password). The email must have a live `aspect` grant. An active user row with that email gets in; nobody is added automatically, not even an Aspect admin. The people in the tool are the ones Itzik adds in its admin screen. He was created by hand as the first user (ceo), login `itzik@aspect-tech.com`. His dev, Google and Microsoft modes are gone.
- **Users create their own logins:** creating a user in his `/admin` screen also creates the platform login (`services/signin-accounts.service.js`, the same code as the admin's accounts page) with a password shown once. A generated password is `aspect` + 4 digits; he can also type his own (at least 8 characters). "סיסמה חדשה" resets it. Switching a user off revokes the login and switching them on restores it. A login that also opens other projects is never changed from here.
- **No in-memory cache:** his data snapshot lived per process, which is wrong on a multi-instance service. It now lives for one request (`services/snapshot.js`), and the role matrix is read per call.
- **AI:** his tool loop calls `@anthropic-ai/sdk` directly (`services/llm.js` does not expose a raw tool loop), with the key the platform uses (`provider_config` `anthropic_api_key`, else `ANTHROPIC_API_KEY`). The model is `claude-sonnet-5-5` (`AM2_AI_MODEL` overrides it). Usage is logged through `usageLogger`.
- **"ה-AI שלי" — the tool as an MCP server** (`mcp.js`, screen `/aspect/management-2/my-ai`): each person gets a personal link, `https://aspect-agents.web.app/api/management-2/mcp/<key>`, and per AI app one copy button: a prompt that makes Claude Code / Codex install the MCP itself, or the link plus two steps for Claude.ai and ChatGPT connectors. The key (`signMcpKey`, `use: 'mcp'`) acts as that user with their permissions (needs `ai`), opens nothing else, and dies with the user (switching them off cuts it). Tools: the assistant's own (reads; `create_task`/`update_task`/`log_time`/`create_lead` run at once here, no pending confirmation), `lookup` (names → ids) and `api` — any call of this REST API as the user, so every permission check, validation and audit line is the API's own. The guide (server instructions, also a GET of the link) lists every endpoint and tells the AI to ask before anything that removes or reaches other people. Firebase Hosting proxies `/api/management-2/mcp/**` to the server (client `scripts/firebase-aspect-config.cjs`). Known gap: a link cannot be revoked on its own short of switching the user off or rotating `AM2_JWT_SECRET`.
- **Partial updates** (`parsePatch` in `http.js`): Zod 4 fills a `.partial()` schema's defaults in, so in his code changing only a status also reset the priority, products, participants or project team. A PATCH here writes only the fields that were sent. Editing an hour report also works (`TimePatch`; his `.partial()` on a refined schema throws).
- No helmet or rate limits of its own (the platform has none). `/report` is still his standalone phone screen.

## Taking a new version from Itzik

He sends a whole package (zip). Diff its `server/src` and `web/src` against his **previous** package
and apply only that diff here, so everything in the list above survives. His packages so far:
7.12.2026 (the port) and 13.12.2026 — partners (sales channels) on customers, hour reports and
profitability; a lead's next step, "✓ בוצע" and activity log; the sortable, filterable customers
table; and 22.12.2026 (`aspect-ai-full-code.zip`) — the employee card: add and edit department,
direct manager, weekly hours, job %, skills and hourly cost (no migration; his `deploy/` scripts are
for his own hosting and are not used here). Each new Drizzle migration of his becomes a numbered one
in `db/migrations/`, and new endpoints go into the guide in `mcp.js`.

**December 2026: everything his mock-up shows was built in.** Shlomi's rule: the whole zip is the spec
of what Itzik wants, so screens and buttons that exist only in `prototype/` were added here too (the
"הגדרות" page with Excel paste-import, deletes guarded by "nothing points at it", the richer screens,
the streaming AI). Only the demo's own tools (delete demo data, JSON export, role switcher) were skipped.

**His `prototype/` folder is NOT the product code.** It is the old browser-only demo (data in the browser),
kept for comparison and for exporting its data. Screens he sees only there — e.g. its "הגדרות" page
with Excel import and customer delete — were never in his `web/` code. When he says something is
missing, check which one he is looking at (the prototype's menu ends with "אב-טיפוס · נתוני דמו").

## Setting it up

```bash
node db/migrations/run-078-aspect-management-2.js      # schema am2 + tables; skips when am2 exists
node db/migrations/run-080-am2-partners-lead-steps.js  # partners + lead next steps; only adds, safe to run twice
node db/migrations/run-090-am2-access-requests.js     # sign-in requests of people with no user yet; only adds
node scripts/seed-aspect-management-2.js               # optional: his demo data (REPLACES am2)
node scripts/import-aspect-management-2.js export.json # his real data from the prototype (REPLACES am2)
```

Then an Aspect admin opens `/aspect/management-2`, signs in, and becomes the first user. Everyone
else is added in the users screen (`/aspect/management-2/admin`).

**Known gap, the same as the first tool:** the platform's sign-in gives the server no token to
check, so `/auth/platform` trusts the signed-in email (it does require a live `aspect` grant).
Inside the tool, his own token and RBAC are enforced server-side.
