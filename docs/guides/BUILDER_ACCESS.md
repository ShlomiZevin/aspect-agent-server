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
| `LYBI_PUBLIC_LIMITS` | unset / `off` · `on` | per-IP limits on the public customer chat, only while `LYBI_ACCESS=on` (see "Public chat limits") |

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

## Who may grant what — the management center's "צוות" page

`/lybi/manage/all/team` (also under any agent's address — the same list).
Only an **every-agent manager** (`manage_access` row with `agent_id` NULL)
sees it in the menu, and the server answers anyone else `403 not_all`
(`GET/POST/PATCH/DELETE /api/manage/team`, `builder/services/manageTeam.js`).
One row per address: the `email` rules of `builder_access` + every address in
`manage_access`; name and last sign-in from `builder_people`.

| Switch | What it writes | Through |
|---|---|---|
| **Builder** | an `email` row in `builder_access` (`granted_by` = the manager's address) | `access/people.js` `grantEmail` / `revokeEmail` — drops this instance's 30 s cache at once; other instances follow within 30 s |
| **Management center** | the every-agent row in `manage_access` (`agent_id` NULL) | `builder/services/manageAccess.js` `grantAll` / `revokeAll` — read on every request, so it acts at once |

- **Never changed there:** a domain rule (shown as one read-only line, e.g. "כל
  מי שבכתובת @lybi.ai נכנס/ת לבילדר"; a person it covers shows the Builder
  switch on and locked), and per-agent grants (a customer's manager — shown as
  a read-only "מנהל/ת של: …" line). Those stay rows added by the team.
- **The address:** trimmed + lowercased, exactly one address (one @, a dotted
  domain, no spaces). A bare domain (`lybi.ai`, `@lybi.ai`) is refused
  (`domain_not_email`). A company address or a Gmail is fine.
- **Guards, on the server** (each with a Hebrew sentence the page shows):
  nobody turns off their own switch or removes themselves (`own_switch`);
  never the last Builder rule, domain rules counted (`last_builder` — with
  the lybi.ai domain rule in place any named address can go); never the last
  every-agent manager (`last_manager`). The last two are checked inside the
  DELETE itself, under a transaction-level advisory lock
  (`access/lastRowGuard.js`), so two removals at the same moment cannot leave
  none. Removing a person checks both before deleting either.
- **Sign-ins:** only someone the Builder lets in is written to `builder_people`,
  so a management-only person shows "—", never "עוד לא נכנס/ה".
- **Lock off** (`LYBI_ACCESS` unset): `builder_access` is not read or written;
  the Builder switch is off and locked, and only the every-agent switch works.
- **The MCP only reads it** (`/access`: the domain and named-address rules, the
  every-agent managers, every grant). There is no grant through the MCP.
- Test: `node scripts/test-manage-team.js` (offline).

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

## Public chat limits (#1039)

Basic flood protection for the public customer chat, per visitor IP:
`access/publicLimits.js`, mounted once in server.js right after the gate.
Nothing else: no cost caps, no captcha, no Cloud Armor.

**The switch:** `LYBI_PUBLIC_LIMITS=on`. Unset or `off`: nothing of it exists,
not even `trust proxy` (Aspect). It is active only while `LYBI_ACCESS=on`,
because only then is "no staff credential" the same as "a visitor". With the
lock off or in report it stays inert and says so once at boot, so the
emergency `LYBI_ACCESS=off` always starts. A mistyped value stops the new
revision from starting.

| What | Default | Override |
|---|---|---|
| Messages (V2 `POST /api/agents/:slug/conversations/:id/messages` + V1 `POST /api/finance-assistant/stream`, one count) | 20 a minute | `LYBI_PUBLIC_LIMITS_MESSAGES_PER_MINUTE` |
| New V2 conversations (`POST /api/agents/:slug/conversations`) | 20 an hour | `LYBI_PUBLIC_LIMITS_CONVERSATIONS_PER_HOUR` |
| Uploads (`POST /api/voice/transcribe`, `POST /api/chat-attachments`) | 20 a minute | `LYBI_PUBLIC_LIMITS_UPLOADS_PER_MINUTE` |
| Cooldown once over (never shorter than until a place in the window is free) | 120 s | `LYBI_PUBLIC_LIMITS_COOLDOWN_SECONDS` |
| Body of the three JSON routes above | 1 MB | `LYBI_PUBLIC_LIMITS_JSON_BODY_KB` |
| Voice clip (by Content-Length) | 25 MB | `LYBI_PUBLIC_LIMITS_UPLOAD_MB` |
| Proxies that append to X-Forwarded-For | 1 | `LYBI_PUBLIC_LIMITS_PROXY_HOPS` |

The routes are lines of `access/manifest.js` (a renamed line fails at boot).
Chat attachments keep their own 15 MB; every other route keeps 50 MB.

- **Over the limit:** `429 {"error":"Too many requests. Please try again in a
  few minutes.","code":"rate_limited","retryAfter":<s>}` + `Retry-After`.
  Too big: `413 {"code":"too_large"}`.
- **Never counted:** a signed-in Builder session, a service key (any scope),
  and our own server's calls (simulations, load tests, the MCP's
  conversations carry `access/internal.js`). What the gate decided; nothing
  is checked twice. The V1 pages and the CCO deck send no Builder token, so
  a Lybi person there counts as a visitor.
- **The address:** Cloud Run's front end appends the caller to
  X-Forwarded-For, so `trust proxy = 1` makes `req.ip` its last entry and a
  made-up header changes nothing. IPv6 is counted by its /64.
- **In memory, per instance.** Each Cloud Run instance counts on its own and a
  new one starts from zero: with N instances a visitor gets up to N times the
  numbers. Enough against one noisy caller; not a hard ceiling.

**Verify on staging** (after the deploy, from two networks, e.g. office Wi-Fi
and a phone hotspot):

```bash
# 21 quick calls, each a 400 (no file) — no model call, no cost. The 21st is the 429.
for i in $(seq 1 21); do curl -s -o /dev/null -w '%{http_code} ' -X POST -H 'X-Forwarded-For: 1.2.3.4' <server>/api/voice/transcribe; done
gcloud logging read 'textPayload:"[public-limits]"' --project=lybi-staging --freshness=1h --limit=50
```

Each instance logs its first visitor (`first visitor on this instance`) and
every block (`429`) with `key: "a.b.c.x #<tag>"`: the first three parts must
be YOUR address (never `1.2.3.4`, never a Google one), the two networks get
two different keys, and `forwarded` is the number of X-Forwarded-For entries
that arrived (2 with the made-up one: the front end added exactly one). The
tag is per instance; compare tags within one instance (`labels.instanceId`).

## Tests

- `node scripts/test-public-limits.js` (offline): the public chat limits on the real
  `server.js` (unset, inert, on) and who is never counted.
- `node scripts/test-manage-team.js` (offline): the management center's team
  page — validation, the every-agent door, the guards, the MCP listing.
- `node scripts/test-access-lock.js` (offline): boots the real `server.js` off /
  report / on and asks every mounted route; then the lock's own code over stand-ins.
- `TEST_PG_URL=… node scripts/test-access-db.js`: migration 076, every statement
  and the real routers on a real Postgres — a local one, or the empty `lybi_test`;
  a schema of its own, which is all it drops.
- `node scripts/test-access-client.js --dist <built client> [--old-dist <the
  client before>]`: a real browser, the lock switched under the open pages.
