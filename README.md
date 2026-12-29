<p align="center">
  <img src="brand/copal-lockup-horizontal.png" alt="Copal" width="380">
</p>

<p align="center"><strong>A self-hosted, headless personal knowledge hub — a persistent memory layer for your LLM assistants.</strong></p>

Copal is an open-source **second brain** that sits *between* your AI assistants (Claude, ChatGPT, agents like **[OpenClaw](https://github.com/openclaw/openclaw)**, n8n) and stores everything they capture, so nothing is ever lost and any assistant can pick up where another left off. It exposes **one tool surface** — an **MCP server** (Model Context Protocol) plus a REST mirror — that *N* conversational clients read and write through. Copal itself doesn't chat; it remembers.

> Named after **copal** — tree resin that hasn't yet fossilized into amber. Like amber, it preserves what falls into it.

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE) ![TypeScript](https://img.shields.io/badge/TypeScript-Node%2022-3178c6) ![Postgres](https://img.shields.io/badge/Postgres-16%20%2B%20pgvector-336791)

**Keywords:** personal knowledge management (PKM), second brain, self-hosted note-taking, LLM memory, AI agent memory, OpenClaw, MCP server, Model Context Protocol, knowledge graph, semantic search, vector search, embeddings, RAG, headless CMS for thoughts, Postgres, pgvector, TypeScript.

---

## The idea

Two regimes joined by one link graph:

- **A rigid spine** — boards of work items with declared statuses (a monday.com-style tracker). Work *has* state.
- **A fluid material** — ideas, conversation sessions, and captured content. Thoughts *flow*; they have no status column, just a trail.

And one promise: **nothing is ever deleted.** Entities can *sink* out of the foreground but stay in the corpus forever — searchable, embeddable, and resurfaceable. Sunk material stays *visible*, too: everywhere it surfaces — connections, search, proposals — it's rendered distinctly, present but marked as *in the material*. Declared state is dangerous for thoughts and correct for work; Copal makes that literal.

## Features

- 🧠 **One memory, many clients.** A single **MCP** + REST surface. Point Claude, ChatGPT, an agent framework, or a script at it — none of them owns your memory. Agents get the full ladder: `search` to find, `get_context` to resume (budgeted summaries), `get_object` to deep-read any object in full.
- 🔗 **Everything is a linkable object.** Ideas, items, sessions, and content connect to anything; explore your knowledge as a graph.
- 🔎 **Semantic search + resonance.** Every capture self-embeds (**pgvector**, HNSW cosine); every night, the **Librarian** compares each entry with its nearest neighbours, and a model decides which pairs really belong together. It links those itself (typed `auto_related`), with the reason shown on each link, and remembers the pairs it turned down. Only merges wait for you to confirm; proposals touching sunk material get their own quieter band ("from the material"), where accepting one can resurrect it.
- 🧭 **The Librarian reads your item's material for you.** A work item's **description** is your framing — the lens. From it, the Librarian compiles the item's **Context**: a chronological synthesis of everything linked to the item (what came first, what superseded what, what has sunk), recompiled automatically as links and descriptions change or a tracked issue moves to a new status, and handed to any agent that resumes on the item via `get_context`. Optionally (`LINEAR_API_KEY`, `SHORTCUT_API_KEY`, or both), every **Linear issue** and **Shortcut story** an item tracks — any number of them, sub-issues and sub-tasks included — joins the reading, kept current automatically. The board's **Issues** column shows them and lets you add or remove them.
- 🔗📤 **Share an item with anyone.** One revocable public link per item (`/s/<token>` — 256-bit token, hashed at rest, shown once) renders a read-only page with the item's identity, description, and Context — never its connections. Links unfurl richly in messaging apps, while the whole app stays **noindex** to search engines.
- 🪶 **A calm background worker.** The **Housekeeper** distills conversation transcripts into resumable handoff summaries and catalogues content — on a configurable model chain with automatic failover and a hard daily spend cap.
- 📝 **Markdown-native reader**, board drag-and-drop, inline-editable cells, file attachments, and a clean Linear-style console.
- 🧾 **Append-only audit log** — every mutation records *who / what / when* (metadata-only, so secrets in free text never land in the log).
- 🩺 **Operable by default** — a `/status` deep health-check (WAL archiving, worker liveness, spend, queues), CI, and a documented backup/restore runbook.
- 🔒 **Yours.** Self-hosted; per-client hashed bearer tokens with `read`/`write`/`admin` scopes; corpus-derived text is treated as inert data, never as instructions.

## How it works

```
LLM clients (Claude · ChatGPT · OpenClaw · n8n)
        │  MCP (Streamable HTTP) + REST
        ▼
   ┌──────────────────────────────┐
   │  Copal core (Node + Fastify) │  ← the one tool surface; never converses
   │  · boards/items (the spine)  │
   │  · ideas/sessions/contents   │
   │  · polymorphic link graph    │
   │  · Housekeeper (summaries)   │
   │  · Librarian (resonance)     │
   └──────────────┬───────────────┘
                  ▼
     PostgreSQL 16 + pgvector  (+ WAL archiving for backups)
```

- **Backend:** Node 22 + TypeScript, Fastify, Drizzle ORM, the official MCP SDK.
- **Store:** PostgreSQL 16 with `pgvector` (full-text now, semantic vectors always).
- **Console:** Vite + React 19 + Tailwind — a fast SPA served by the same process.
- **AI:** a configurable, provider-agnostic model chain (Anthropic Claude / OpenAI / Google Gemini / add your own) for summaries and the Librarian's decisions; OpenAI embeddings for search. All optional — capture works with no keys at all.

## Quick start

See **[SETUP.md](SETUP.md)** for the full walkthrough. In short:

```bash
cp .env.example .env          # set DATABASE_URL (+ optional AI keys)
psql "$DATABASE_URL" -c "CREATE EXTENSION IF NOT EXISTS vector;"
npm ci
npm run db:migrate
npm run db:seed               # optional: a starter workspace + example board
npm run mint-token -- me read,write,admin
npm --prefix console ci && npm run console:build   # the web console
npm run build && npm start    # serves the API + console on :8787
```

Open the console, paste your token, and you're in. Connect any MCP client to `/mcp` (or the REST API at `/api/v1`) with a token.

## Give it a voice — pair it with an agent

Copal is deliberately headless: it remembers, but it doesn't converse. Any MCP-capable client can be its voice: Claude, ChatGPT, or a self-hosted agent such as **[OpenClaw](https://github.com/openclaw/openclaw)**. To connect OpenClaw, mint it a `read,write` token, set it as `COPAL_TOKEN` in OpenClaw's environment, and add this to its config:

```json
{
  "mcp": {
    "servers": {
      "copal": {
        "url": "https://your-copal-host/mcp",
        "transport": "streamable-http",
        "headers": { "Authorization": "Bearer ${COPAL_TOKEN}" }
      }
    }
  }
}
```

Capture works best in two layers:

- during a conversation, the agent writes facts **live** through Copal's MCP tools (ideas, items, links, sessions);
- when it ends, a script or plugin on the agent's side can post the full transcript to `POST /api/v1/sessions`. Sending the same `client_session_id` again updates that session, so nothing is lost even if the model forgot to save.

## Design & docs

- [`DESIGN.md`](DESIGN.md) — the principles (intelligence at the edge, one tool surface, nothing is deleted, corpus inertness).
- [`SETUP.md`](SETUP.md) — install & first run.
- [`docs/DATA-FLOWS.md`](docs/DATA-FLOWS.md) — exactly what data leaves for which AI provider, and why.
- [`ops/`](ops/) — backup / restore runbook.

## Status

Early but daily-driven and hardened: migrations, tests, CI, an audit log, and a `/status` monitor endpoint are in place. APIs may still shift before 1.0; see the [releases](https://github.com/meanwhilelab/copal/releases) for changes and upgrade notes. Contributions and issues welcome.

## License

Code is [MIT](LICENSE). The **Copal name and logo are not covered by the MIT license** — copyright and trademark in the identity belong to the project owner; see [`brand/`](brand/) and [`brand/LICENSE-ASSETS.md`](brand/LICENSE-ASSETS.md).
