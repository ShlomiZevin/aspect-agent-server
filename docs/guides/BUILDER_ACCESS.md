# Builder sign-in — the access lock (board #1027, #1028)

Who may reach the Builder, Admin and the Builder MCP, enforced by the server
on every request. Code: `access/` (server). It exists only on an environment
that sets `LYBI_ACCESS`; everywhere else (Aspect) the gate is not mounted and
nothing changes, except that `GET /api/access/config` answers `{"mode":"off"}`.

## The switches (environment variables, nowhere else)

| Variable | Values | What it does |
|---|---|---|
| `LYBI_ACCESS` | unset / `off` · `report` · `on` | off: no lock. report: nobody is refused, what would be is logged, the Builder offers sign-in. on: default-deny |
| `LYBI_ACCESS_MCP_OPEN_UNTIL` | ISO time | while `on` and before it, the old `/builder/mcp` address answers reads only and says how to switch |
| `LYBI_ACCESS_CUSTOMER` | `on` | a customer's conversation is served only to its owner. Turned on last |
| `LYBI_ACCESS_CUSTOMER_TABS_UNTIL` | ISO time | until then, a `/go` tab open since before pages had tokens goes on writing in the conversation it is in |
| `LYBI_ENV_KEY_<ENV>` | a `read` service key | this server may copy agents from that (locked) environment |

**Emergency off:** `LYBI_ACCESS=off` on the Cloud Run service. A value that is
none of the above stops the new revision from starting, so the previous one
keeps serving.

## Who gets in

- **A Lybi person**: Google sign-in, address exactly `@lybi.ai`, verified, and
  Google's `hd` claim says `lybi.ai` (`builder_access`, a `domain` row). A
  named address is an `email` row — the room for a customer environment.
- **The management center is another permission** (`manage_access`). It never
  opens the Builder, and the Builder never reads it.
- One sign-in serves both. The Builder asks again after 7 days
  (`access/policy.js`); the management center after 30.
- **Blocking** someone, or removing their rule, acts within 30 seconds:
  `node scripts/access-admin.js block --env <env> --email <address>`.

## Which door each address has

`access/manifest.js`, one ordered list. **An address that is not listed needs
a Builder session**; `scripts/test-access-lock.js` fails when the server mounts
a route nobody classified. Product choices that may flip are one line each in
`access/policy.js` (the panels an outsider sees, the V1 chats, the days).

Open for now, by decision: the LYBI board and control center (`/api/tasks`,
assignees, notifications, board stream, agenda comments) and the review notes
on pages shared by link (`/api/page-comments`, `/api/doc-comments`).

## The V1 chats (/freeda, /banking, /:agent/chat, ...)

Open, as before the lock (`V1_CHATS: 'open'`): the 'v1' lines of the manifest
are exactly what a visitor's page calls, and `access/v1Guard.js` stands in
front of them. For someone with no Builder session:

- **Never a Builder conversation.** The two share `conversations` and
  `messages` (`services/v1Conversations.js` says which row is whose): a Builder
  agent's or Alfred's conversation, message or feedback answers 404 by whatever
  id it is asked for, and lists and "delete all" know only V1 ones.
- **Only the agents in `V1_AGENTS`.** The data agents (Aspect, Zer4U, ...) and
  `/api/data-query/**` run SQL, and a server with no data database of its own
  runs it on the Builder's: they need a Builder session.
- **The debug tools of those pages** (prompts, KB list, profiler settings,
  context, crew logic) need a Builder session, in the same browser.

What this leaves open, as it was: whoever knows a V1 conversation's or user's
id can read, rename and delete it (no V1 page proves who the visitor is); a V1
message may carry the debug overrides (another prompt or model for that agent);
and writing to a V1 agent costs model calls. `V1_CHATS: 'staff'` closes it all.

## The Builder MCP

Each person has a personal link, `<server>/builder/mcp/k/<key>`, from the
Builder → "Work with your AI" → "My AI link". The key is in the address
because an AI chat only makes plain GETs. It opens the MCP and nothing else.

- Every address the pages print carries it (the router is mounted under the
  key, so `req.baseUrl` has it).
- Writes are made in the link's owner's name, whatever name is sent, and are
  recorded in `builder_write_log` (the shape of the address, never a
  conversation, user or file id); `/agents/<slug>/log` shows them.
- It stops when it is replaced or turned off, when its person is blocked, or
  when they have not signed in for 30 days.
- A save whose content contains a key is refused, with one sentence.
- Code that logs, stores or shows a request's address must pass it through
  `access/redact.js`.

## Cloud Run's request log (optional)

Cloud Run logs every request's full address, so its log holds the keys; whoever
reads this project's logs can read them. Not required (decided 2026-11-30). To
keep them out, once per environment (untested command):

```bash
gcloud logging sinks update _Default --project=<project> \
  --add-exclusion=name=builder-mcp-links,filter='logName:"run.googleapis.com%2Frequests" AND httpRequest.requestUrl:"/builder/mcp/k/"'
```

That also hides a leaked link being abused from that log, so the server keeps
its own record of every call through a link — who, key id, method, path, never
the key:

```bash
gcloud logging read 'textPayload:"[mcp]"' --project=<project> --freshness=1d --limit=200
```

## Turning it on (per environment)

1. `node db/migrations/run-076-builder-access.js --env <env>`.
2. Google Cloud → the OAuth web client → authorised JavaScript origins must
   list every site of the environment (for staging: https://lybi.ai **and**
   https://lybi-staging.web.app).
3. `node scripts/access-admin.js key --env <env> --label "team scripts"` — the
   key for scripts and `curl -K .env.access.<env>.curl <url>`. It is written to
   the git-ignored `.env.access.<env>`, which the build's secrets check
   (`deploy/lybi/prepare-build.js`) reads: a key that lands in a tracked file
   stops the deploy.
4. Deploy the server, then the client. Then `LYBI_ACCESS=report`.
5. Watch what would be refused. **Go on only when a full working day shows no
   unsigned Builder use**: a Builder tab opened before the client shipped
   cannot hold a refused save, and would lose it.

   ```bash
   gcloud logging read 'textPayload:"[access-report]" AND textPayload:"/api/builder"' --project=<project> --freshness=1d --limit=500
   ```
6. `LYBI_ACCESS=on` with `LYBI_ACCESS_MCP_OPEN_UNTIL` three days ahead.
7. Last, and by itself: `LYBI_ACCESS_CUSTOMER=on` with
   `LYBI_ACCESS_CUSTOMER_TABS_UNTIL` two weeks ahead. Not before the log shows
   no `customer: sign_in` from pages loaded since (they all hold a token):

   ```bash
   gcloud logging read 'textPayload:"[access-report]" AND textPayload:"customer: "' --project=<project> --freshness=1d --limit=500
   ```

Copying agents into another environment from this one: give that environment's
server a read key — `access-admin.js key --env <this> --scope read --label
"copy to acme" --into .env.production.acme`, then deploy it.

## When the check itself fails

- **report**: the request goes through.
- **on**: a closed route answers `503 access_unavailable` (the client holds
  the call and retries, like a 401 — a save is never lost). Public routes, the
  board and customers without a staff credential never wait for the check.

## Conversations

`access/runtimeGuard.js`, in front of every `/api/agents/:slug/conversations…`
router while the lock exists:

- The conversation is found first; a deleted one is a 404 before any stream.
- An account row is made in one place only — a visitor with no account
  starting a conversation. A deleted account is never re-created (#1029).
- On, for an outsider: live conversations only, the published version only,
  and no unsaved bodies, crew override or starting values.
- The stream of an outsider is a whitelist chosen by the server
  (`builder/runtime/streamSurface.js`); `surface` from the browser can only
  make it smaller.

**Whose it is** (`access/customer.js`, with `LYBI_ACCESS_CUSTOMER`): the
conversation's owner is who is asking. Never the slug in the address —
renaming an agent leaves its conversations under the old one.

- A customer with an account (`/go`) sends the token `POST /api/auth/login`
  gave them. A page without one asks for it by itself, with the name and phone
  it already keeps; nobody types anything. Tokens are given out from `report`.
- A visitor with no account (`/live`, the embed, a partner's chat) is known by
  the random id their browser made, and must send it on every call — reading
  the history included. A partner that reads it without `ownerUserId` (what our
  page documented before) gets 404: the log above shows them.
- Not theirs and not there are the same answer, 404 `conversation_not_found`.
- **A `/go` tab from before all this** has no token and cannot get one until
  it is refreshed. Until the date it may write in the conversation it is in
  (used in the last 24 hours) or start one, never read, rename or delete.
  Otherwise it gets a sentence it can show: refresh the page.

Known, and older than the lock: two FIRST conversations of a brand-new agent at
the same moment collide on `agents_name_key` (`resolveLegacyAgentId`), and one
of them fails. The next one works.

`req.builderUser` = `{ email, name, picture, via, keyId? }` is who is signed
in, for anything that keeps evidence. `email` is null for a service key and
for our own calls.

## Tests

- `node scripts/test-access-lock.js` (offline): boots the real `server.js` off /
  report / on and asks every mounted route; then the lock's own code over stand-ins.
- `TEST_PG_URL=… node scripts/test-access-db.js`: migration 076, every statement
  and the real routers on a real Postgres — a local one, or the empty `lybi_test`;
  a schema of its own, which is all it drops.
- `node scripts/test-access-client.js --dist <built client> [--old-dist <the
  client before>]`: a real browser, the lock switched under the open pages.
