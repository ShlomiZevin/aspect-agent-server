# Documentation Index

> All documentation for the Aspect Agent Server, organized by category.

---

## Folder Structure

```
aspect-agent-server/
├── docs/
│   ├── INDEX.md              ← You are here
│   ├── guides/               ← How-to guides for building and understanding the platform
│   ├── features/             ← Documentation of existing features in the system
│   ├── product/              ← Product-level overview and client dataset reference (business-facing)
│   ├── setup/                ← Deployment logs, setup instructions, and infrastructure notes
│   └── reference/            ← Fixes, testing notes, and changelog
├── tasks/
│   ├── pending/              ← Tasks and plans to be implemented
│   └── done/                 ← Completed task specs (kept for reference)
├── agents/
│   └── {name}/AGENT.md       ← Agent-specific documentation (stays with its agent)
└── scripts/, db/, utils/
    └── README.md             ← Stay alongside their code
```

## Category Descriptions

### `docs/guides/`
How-to guides for building and understanding the platform. Covers agent building, crew architecture, playground usage, and data loading.

- **BUILDER_V2.md** — Plugin-based agent builder at `/<agent>/builder`. Current architecture, JSON document model, Cortex (chain of addons), Fields panel, versioning, Addon Repository, and a decisions journal. Read this before touching anything under `aspect-react-client/src/builder/`.
- **BUILDER_V2_RUNTIME_PLAN.md** — Plan for wiring the V2 builder to a real LLM runtime. Server-side persistence, `/api/builder/run` SSE endpoint, per-addon execution + logging (`addon_runs` table), live + historical views. Phased (P1–P4). Read alongside `BUILDER_V2.md` before starting the runtime work.
- **BUILDER_V2_ADDONS.md** — How to author a new addon end-to-end. Plugin descriptor contract (client + server), the engine's `run()` context, prompt-template byte-equality contract, worked example. Read this before adding a plugin.
- **BUILDER_V2_DYNAMIC_CONTEXT.md** — Agent-level switch-by-value mechanism that replaces the retired Triggered Context. Three-level hierarchy (field → value → sections), authored on a dedicated screen with URL routes, tree + columns view toggle. Tokens: `{{dynamic:FIELD}}`, `{{dynamic:FIELD:SECTION}}`, `{{dynamic:FIELD:*}}`.
- **BUILDER_V2_FIELD_REASONER.md** — Planning doc for the Field Reasoner addon: single-field complex-reasoning extractor with a fused field-declaration + prompt modal. New extractor-only tokens `{{this_field}}` and `{{enum_values}}`. Pairs naturally with Dynamic Context.
- **BUILDER_V2_SUMMARIZER.md** — Planning doc for the Summarizer addon: multi-level (agent + crew scopes), checkpoint triggers (after N msgs, after crew finishes), background lane, prompt-token consumption (`{{summary[:NAME]}}`), `%` sigil, third brain section.
- **BUILDER_V2_TRIGGERS.md** — Planning doc for Triggers (proactive): agents that act with no user message. Agent-level `agent.triggers[]` — a third surface beside Live Brain / Profiler, **not** an addon. One system clock, per-type clause declarations shared by the tick and the explainer, `trigger_events` with five outcomes, `LISTEN/NOTIFY` live push. First type: Silence.
- **BUILDER_V2_EXAMPLE_CARDLY.md** — End-to-end worked example agent (Cardly, a credit-card sales rep). Single-crew agent that exercises every shipped V2 feature: agent cortex, Persona-as-card, Field Extractor / Vibe Extractor / Field Reasoner / Thinker / Talker, 4 Dynamic Contexts with sections, parameters, domains, every token form. Includes 5 test scenarios and a feature-validation checklist.
- **CREW_CHAIN_ARCHITECTURE.md** — Runtime architecture: dispatcher, `CrewMember` base, personas, dynamic context, thinker/talker pattern. Describes what the V2 builder ultimately configures.

### `docs/features/`
Documentation of existing features in the system. Each file describes what a feature does, how it works, and how to use it.

- **modules.md** — **Aspect Modules**: the generic per-client module framework. Two switches (`enabled` + `status`), the init pipeline (audit → LLM binding → build → verify, ≤5 rounds), the nightly build hook, notifications, and the guarantee that a dataset with no module is byte-identical to before. Read this before adding a module or touching `modules/`.
- **otto.md** — **Otto**, client-built custom screens: chat → structured plan → approved build. The model emits a validated screen SPEC (never HTML, never SQL); the server compiles and probe-verifies; the client's block catalog renders natively. Per-client via the `otto` module; the dataset brief is its binding. Read before touching `otto/`.
- **ai-builder.md** — **Build with your own AI** (task #96): the `/intelligence/:slug/mcp/:token` door a client's own Claude Code / Codex reads to build apps on Otto's engine. Per-client signed links, never publishes. Read before touching `otto/routes/mcp.routes.js`.
- **chat-editor.md** — **Chat welcome screen editor** (task #127): a named person's own AI edits a client's Data Chat tabs and quick questions through the MCP at `/intelligence/:slug/chat-mcp/:token`. Versioned, undoable, compare-and-swap writes. Read before touching `chat-welcome.service.js` or the quick-questions routes.
- **replenishment.md** — **Smart Replenishment**, module #1: what to order, how much, when. The engine and its eight named edge cases, the three surfaces (client page, chat tool, Intelligence report), the settings resolution chain, and the data limitations every surface must carry.

### `docs/product/`
Business-facing overview docs — not how-to guides. What Aspect is, its architecture at a glance, and per-client data reference.

- **ASPECT_OVERVIEW.md** — What Aspect is, core idea, architecture building blocks, agent inventory, what's shipped vs. planned, and grounded (code-verified, not market-researched) strengths.
- **ARR_TECHNOLOGY.md** — Technology & innovation positioning (investors + customers, internal draft). The **Adaptive Reasoning Runtime (ARR), powered by Signal** — its four named subsystems (Signal Layer, Cortex, Active KB / SAG, Live Context Synthesis), the SAG-vs-RAG contrast, tech stack, and an internal talk track. Every claim is mapped to real code.
- **CLIENT_DATASETS.md** — Zer4U and Hyper Toy data: tables, scale, canonical source files, documented data-quality rules, and what questions each dataset can answer.

### `docs/setup/`
Deployment logs, setup summaries, and infrastructure setup instructions. Includes Cloud SQL quickstart and deployment history.

### `docs/reference/`
One-off references: bug fixes, testing instructions, and the platform changelog.

### `tasks/pending/`
Specs and plans for work that still needs to be done.

### `tasks/done/`
Completed task specs, kept for historical reference.

### `agents/{name}/AGENT.md`
Each agent has its own `AGENT.md` describing its purpose, crew members, tools, and configuration. These stay in the agent folder they belong to. Compass also has knowledge base content files in `agents/compass/kb/`.
