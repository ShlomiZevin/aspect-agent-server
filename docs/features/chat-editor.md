# Chat welcome screen editor (task #127)

A named person edits a client's **Data Chat welcome screen** — its tabs ("categories")
and the quick-question tiles in them — by talking to their **own AI** (Claude.ai, ChatGPT,
Claude Desktop, Cursor, Claude Code) through an MCP connector. First user: Itzik, on ONE
short link for every client (Shlomi, 2026-12-17: he names the client in the conversation).

## What it changes, and what it does not

- The welcome screen only: which tabs exist, their order and titles (EN + HE), and which
  tiles sit under each tab, in what order, with what icon, label and question text.
- **The chat never sees a tab.** A tile click sends its question text and nothing else
  (`ChatWelcome.tsx`). A question must therefore be complete on its own — the guide tells
  the AI so. A tab does not filter, scope or steer an answer.
- No data access, no SQL, no model runs on our side. No tokens are spent by us.

## Pieces

| Piece | File |
|---|---|
| Storage: tiles + tabs, one versioned section (`quickQuestions` + `chatCategories`), `quickQuestionsMeta` = version, who, when, what; every write is a compare-and-swap | `insights/services/intelligence-config.service.js` |
| Rules + every operation (strict for the MCP, lenient trim for the web pages) | `insights/services/chat-welcome.service.js` |
| MCP server + text guide at `/intelligence/:slug/chat-mcp/:token` | `insights/routes/chat-editor-mcp.routes.js` |
| Personal links: HMAC over (purpose, slug, person), secret in the module binding | `insights/services/chat-editor-token.service.js` |
| Module switch `chat-editor` (kind `app`): on = links work, off = every link stops | `modules/chat-editor/module.js` |
| Link issuing (super-admin key): one client `POST /api/admin/intelligence/datasets/:id/chat-editor-link {person}`; every client `POST /api/admin/intelligence/chat-editor-link {person}` | `insights/routes/insights-admin.routes.js` |
| Every client's screen as it shows before any edit (built-in tiles, already under their tabs) — generated, re-export when an agent's built-in tiles change: client `node scripts/export-chat-welcome.cjs <slugs...> > ../aspect-agent-server/insights/services/chat-welcome-builtin.json` | `insights/services/chat-welcome-builtin.json` |
| Tabs on the screen (own tabs, else the 4 guessed worlds) | client `src/components/intelligence/chatWorlds.ts`, `ChatWelcome.tsx` |
| "Make the tabs editable" + Tab column + link card | client `IntelligenceAdmin.tsx` (Chat Quick Questions page) |
| Tab column for the client's own Settings page | client `Settings/SettingsPage.tsx` |
| Public path proxied by Firebase Hosting (backend address never handed out) | client `scripts/firebase-aspect-config.cjs` |

## Two kinds of link

| | All clients (Aspect's own people) | One client (the client's own people, later) |
|---|---|---|
| Path | `/chat-mcp/<10 random letters/digits>` | `/intelligence/<slug>/chat-mcp/<token>` |
| Tools | the 13 below, each taking `client` (id or name, EN or HE), + `list_clients` | the 13 below |
| Gate | the key is in provider_config `chat_editor_all_links` ({ key: person }) | signed link + module `chat-editor` on for that client |
| Revoke | remove that key from the row (one link) | module off, or a new client secret |

The person's name is not in the link; it is stored with the key, and changes are recorded under it.
Issuing again for the same name returns the same link.

## A screen nobody edited yet

Shown as it is today: the client's saved tiles (tabs picked from their words, the server's
copy of `worldOf`, checked against the client's by the battery) or else the agent's built-in
tiles from the generated file. Ids are stable between reads. The first change saves that
screen together with the change — nothing else on it moves. Its never-edited state is not a
restorable version (undo the first change by reversing it).

## Turning it on for a client (one-client links)

1. Admin > Intelligence > the client > Chat Quick Questions > **Make the tabs editable**.
   Today's screen is saved as the client's own tabs — same tabs, same order, every tile where
   it is now, built-in tiles copied as EN + HE text. Nothing on the screen moves (verified for
   every client with the same code the screen uses).
2. Switch on the module **Chat questions with your own AI** for the client.
3. Same page > **Edit with your own AI** > the person's name > Create link. Send it privately.
   The person adds it once as a custom connector (no auth).

Step 1 is optional: without it the first MCP change does the same.

## Tools

`get_guide`, `get_welcome_screen`, `create_category`, `rename_category`, `delete_category`,
`reorder_categories`, `create_question`, `update_question`, `move_question`,
`reorder_questions`, `delete_question`, `list_versions`, `restore_version`.

Every write takes `version` (from `get_welcome_screen` or the previous write) and returns the
whole screen with the new `version`. A write on an older version is refused (409), so the MCP
and the two web pages cannot silently overwrite each other.

## Rules

- Title, label and question in **both** English and Hebrew (the AI translates if given one).
  An English field that is mostly Hebrew is refused as a swap; a Hebrew question must contain
  Hebrew (a short Hebrew label/title may be Latin, e.g. "VIP").
- Every text is one line: line breaks and runs of spaces fold to one space (all three editors).
- Limits: 6 tabs, 12 tiles per tab; title 40, label 60, question 300 characters; icon = one emoji
  (one grapheme, any length up to 16 code units — a family emoji is 11; never letters or digits).
- Tab titles unique (English case-insensitive, Hebrew exact); tile labels unique within a tab.
- A tab with tiles cannot be deleted (the error names them); the last tab cannot be deleted.
- The last tile on the screen cannot be deleted, and a version with no tiles cannot be restored:
  with no tiles saved the chat falls back to the agent's built-in ones.
- An English-only tile (typed on the Settings page) gets Hebrew only as a pair — label and
  question together; half a pair is refused rather than silently dropped.
- An empty tab is kept but not shown in the chat (the reply says so).
- A write that changes nothing makes no version and says "Nothing changed".
- Tiles are stored grouped in tab order, so the Settings page lists them tab by tab.
- History: 30 versions, each with who / when / what. `restore_version` saves an old version as
  the newest (undoable). A version from before the tabs existed cannot be restored here.
- A pinned write that races a save of another config field (prompts, brand label) is retried,
  not refused; only a change to the tiles/tabs themselves is a 409.

## Testing

`node scripts/test-chat-editor.js` — offline battery (real routes + services, fake DB and module
switch): gate, guide, every tool and rule, limits, a two-writer race, the web pages' saves.
`node scripts/test-chat-editor.js --live <link>` — reversible live smoke on a real link; restores
the version it started from and checks the screen is back exactly.
