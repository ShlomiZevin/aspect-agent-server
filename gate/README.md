# Lybi Gate (beta)

The connection between a bank and Lybi: data in, data out, keys, log.

**Gate does not decide what happens to a field.** That is the agent's field setup (#1022, `BUILDER_V2.md` §73), the one place for it. A field that comes from the bank will follow the same setup as one collected in the chat.

**Gate is not connected to agents yet.** Until it is:

- what comes in (a push with a key, a file, a bank API's answer) is checked, counted and logged. **No value is saved.** The answer to the sender says `saved: false`;
- `connections.call` sends only what its caller hands it, and nobody calls it. Lookup and handoff wait for the agent link.

The link will hand incoming records to the field setup's `accept` (source `gate`) and take what goes out from what the setup lets through.

Its own router (`/api/gate`, one line in `server.js`), services and `gate_*` tables (`db/migrations/074_gate.sql`). It does not read or write agents, crews or the runtime. The only shared code it uses, read-only, is the management center's session check (`builder/services/manageSession.js`, `manageAccess.js`).

Client: the management center page (`aspect-react-client/src/manage/pages/GatePage/`).

## Files

| | |
|---|---|
| `routes.js` | the API (every path is listed in its header) |
| `services/intake.js` | what comes in: checked and counted, never saved |
| `services/connections.js` | the bank's APIs Lybi calls (lookup / handoff) |
| `services/keys.js` | inbound keys (`gk_live_…`, shown once, kept as SHA-256) |
| `services/crypto.js` | sealing the bank API's secret (AES-GCM), SHA-256 |
| `services/log.js` | traffic and audit log |
| `services/history.js` | the records of before #1035, read only |
| `mockBank/` | the stand-in bank's API |
| `harness.js` | a local server with this router only |
| `../scripts/test-gate.js` | the battery: no network, a database inside the process |

## Rules

- **No value is stored or logged**, in either direction. The log holds counts and the names our own people gave (a key, a connection). Not the bank's field names, references or file names either: a file without a header row has customer values where its field names should be.
- **Outbound is POST only, without redirects**, so customer values never land in a URL or at another address.

## What is left in the database from before #1035

Gate used to have its own field rules (five actions, draft and signed versions). Nothing was deleted:

- `gate_policy_versions`, `gate_bank_keys`: not read or written any more.
- `gate_records`: read only. Values sealed back then open only with the bank's private key.
- `gate_log`: the old rows show in the log as they were.

## Secrets

`GATE_SECRET_KEY` (base64) lives in `.env.production.<env>`. Without it, the API answers `503 gate_not_configured`. `GATE_TOKEN_KEY` and `GATE_SIGNING_KEY` are not used any more.

## Run it locally

```bash
node scripts/test-gate.js
node db/migrations/run-074-gate.js --env staging     # once per environment
TZ=UTC node gate/harness.js --env staging --port 3917
```

The harness boots express with this router only. No platform background service starts. The management-center door is replaced by `harness@local`; the inbound key check stays real. It uses the named environment's database, so its keys, connections and log rows are real.
