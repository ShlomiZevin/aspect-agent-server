# Live data (#1058)

An agent's **live sources** bring outside information in on a schedule — the
first type reads news feeds (and the Bank of Israel's rates) and has a model
write a short briefing from the items alone. The agent reads a source's
latest text with the prompt token **`{{live:KEY}}`** (`{{live:KEY:updated}}`
= when it was written).

| File | What |
|---|---|
| `service.js` | The ONE door to `live_sources` / `live_source_runs` (migration 081): sources CRUD, runs, shapes |
| `executor.js` | A run: claim (lease on the source row) → the type's `run` → cap → record. "Run now" and the tick both use it |
| `tick.js` | `POST /api/live-data/tick` — due sources, active hours, a time budget; prunes runs after 90 days |
| `schedule.js` | `{ everyMinutes, activeFrom, activeTo, timezone }` — validation and the next run |
| `registry.js` | Source types: `types/<typeId>/type.json` (+ `prompt.md`, `run.js`); settings validation |
| `readers/` | The ways in: `rss`, `bank-of-israel`. A new kind = a file + a line in `readers/index.js` |
| `promptReader.js` | Loads the agent's live texts once per turn for `{{live:KEY}}` |
| `route.js` | `/api/live-data` — the Builder and Admin |
| `mcpText.js` | The Builder MCP's pages (routes in `builder/routes/mcpRoute.js`) |

Rules that hold it together:

- **Not in the agent document.** A run every hour would bury the agent's
  history in versions. Settings, schedule and text live in `live_sources`;
  putting `{{live:KEY}}` in a prompt is the only agent change.
- **One run per source at a time.** `executor.claim` is one conditional
  UPDATE (`running_since` + `running_run_id`, a 15-minute lease). "Run now" on a
  running source returns that run's id. A run whose server died is marked
  failed by the next claim.
- **No model call when nothing changed.** A type returns a fingerprint of what
  it read (+ its prompt and model); the same fingerprint → `unchanged`, the
  agent keeps its text, the run costs nothing.
- **Nothing is silent.** Every input's last status is kept on the source
  (`content_meta.inputs`); a run failing records `live_data_failed` in the
  error center (area `live-data`); the cap's cut is logged and shown.
- **Live text is document content.** `{{` inside scraped news never runs
  (held aside like `{{kb:}}` text). A source with no text renders "No live
  data yet"; an unknown key stays as written.
- **Copies carry settings only.** `agentCopy` and duplicate bring the sources
  OFF, without text or runs. Deleting an agent deletes its sources.
- **Its own clock.** A Cloud Scheduler job, every 5 minutes, to
  `POST /api/live-data/tick` with a full-scope service key — independent of the
  trigger clock. No local clock (a local server may point at a shared DB).

Batteries: `scripts/test-live-data.js` (offline) and the "live data" section of
`scripts/test-builder-mcp.js` (database; fake feeds and model).
