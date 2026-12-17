# Plan: Praetorium, the legion's knowledge hub (rev 3, 2026-12-06)

Status: **adopted 2026-11-24**; Phases 1 (contract) and 2 (engine) are done; Phase 3 (hub UI) is planned and next.
Rev 2 (2026-11-30) adds sources, a lint pass, a current-state view and a benchmark against the LLM Wiki pattern (see
"Sources, lint and current state"). Rev 3 (2026-12-06) splits Phase 3 into tasks, follows the concept art in
`docs/design/concept/`, and moves read-only agent profiles from Phase 4 into Phase 3 (see "Owner decisions"). The
name was chosen from a shortlist checked against
PyPI, npm and GitHub: a praetorium is the commander's headquarters in a legion camp. The CLI is `praetorium`, with
`prae` as a short alias.

The owner's goal: a version of Obsidian built for an agent fleet. One hub where you see your agents and what they
are doing, and a knowledge vault that agents read and write cheaply and safely. It should be Obsidian with what the
legion needs added, not a clone.

## In one paragraph
Praetorium is a **local engine** plus a **web UI** over a plain markdown vault. The engine (`praetoriumd`) is the only
thing that writes the vault and the only way agents read it. It keeps a metadata cache and search index in SQLite,
hands out write leases, checks every write against the vault schema, keeps a version history, and streams an event
for every read and write. Agents use it through the `praetorium` CLI (or a thin MCP server). The UI is served by the
engine: a live graph showing which agent is on which note, agent profiles, logs, the foreman's inbox, a review queue
and, last, an editor. The files stay plain Obsidian-compatible markdown, so Obsidian keeps working on the same
vault throughout.

```
 agents (legion roles)        owner
   │ praetorium CLI / MCP           │ browser (tailnet)
   ▼                            ▼
 ┌─────────────────── praetoriumd (hub host) ───────────────────┐
 │ metadata cache + index (SQLite: FTS5, links, props)       │
 │ leases + wait queues · schema checks · version history    │
 │ event log ──► live stream (SSE) ──► web UI                │
 └──────────────┬────────────────────────────────────────────┘
                ▼ atomic writes, file watcher
         vault (markdown, git repo)  ◄──  Obsidian (optional, same files)
```

## Where it fits in the legion (plan rev 9)
| Legion piece | Praetorium piece |
|---|---|
| The hub (the laptop; the legion in its WSL distro): coordinator, foreman, timers | `praetoriumd` runs here, natively on the laptop's Windows with the vault (decided 2026-12-03, Owner decisions); agents reach it over the tailnet |
| Platform workers (Linux, Windows) | Their agents reach `praetoriumd` over the tailnet with a URL and token, through remote MCP or the CLI. No worker keeps a vault copy or its own Praetorium |
| Legion state lives in git, so `legion resume --takeover` can move the fleet | The engine pushes the vault to GitHub. A takeover host clones it and starts its own `praetoriumd` |
| Agent graph: nodes are roles (`plan`, `test`, `build`, `verify`, `live`, `research`, `vault`, `retro`), each run as a fresh agent per task | **A profile per role**, not per run. "Finch" is the `vault` role; each run of it is a session under that profile |
| The foreman, the only manager agent | The **manager screen** is the foreman's inbox: escalations, reports, your answers |
| Run records, Grafana, OTel | Praetorium logs vault activity only and links out to run records and Grafana; it doesn't duplicate them |
| `vault` loop, the only vault writer today | Keeps its job, but writes through `praetorium append` / `supersede` instead of editing files |
| Guardrail hooks | A new hook stops agents reading or editing vault files directly, so every access shows up and respects leases |

## Principles
1. **Markdown files are the source of truth.** The index can be deleted and rebuilt from them at any time.
2. **One engine.** All agent reads and writes go through `praetoriumd`. That is what makes the graph, locks and logs real.
3. **Limits live in code.** Lease caps, schema rules, review policy: enforced by the engine and covered by tests,
   never left to prompts (the legion's own rule).
4. **Obsidian-compatible syntax.** Same wikilinks, block IDs, callouts, embeds and frontmatter, resolved the same
   way, so the vault opens in Obsidian unchanged.
5. **Agents read bullets, not notes.** Search returns the smallest unit that answers (bullet or section, 20–110
   tokens), with its token cost, before anyone reads a whole note (~1,900 tokens on average today).
6. **Minimal diffs.** A write changes only the bytes it means to. Untouched lines, YAML formatting and comments stay
   byte-identical, so git diffs and reviews stay readable.
7. **The engine is standard-library Python 3.11+**, like the legion: `sqlite3` (FTS5), `http.server`, `tomllib`,
   `hashlib`. It runs wherever the legion runs, with nothing to install but the package. The UI is the only part
   with a JavaScript toolchain.

## What we take from Obsidian
Based on a static read of how Obsidian 1.13.7 implements these features. Obsidian's core idea is one
**metadata cache** (frontmatter, headings, sections, blocks, resolved links) that every view reads. In Praetorium that
cache lives in the engine, so agents and the UI share it.

| Obsidian feature | How Obsidian does it | What Praetorium does | Phase |
|---|---|---|---|
| Wikilink autocomplete | Triggers on an open `[[`; the query after it picks the mode: file, `#` heading, `^` block, `\|` alias. Candidates come from the link cache plus frontmatter aliases; fuzzy matching, recent files first when empty. Picking a block with no ID writes a new ID into the target note | Same trigger and modes, candidates from the engine. Adding a block ID to another note is an engine write that takes a lease, like any other | 5 |
| Backlinks | Built from **resolved** links, not text matches; unlinked mentions are a separate text search for the title and aliases outside existing links | Same split. A `links` table holds every resolved reference with its position; backlinks are a query. Also shows which agents read or cited the note recently | 2 (engine), 3 (UI) |
| Live Preview | Still plain markdown in CodeMirror 6. Decorations from the syntax tree replace markup with rendered widgets, except where the cursor or selection overlaps | Same approach on CodeMirror 6. Built last; Obsidian stays the editor until then | 5 |
| Properties panel | Typed widgets (text, list, number, checkbox, date, tags, aliases) over frontmatter; types stored vault-wide in a config file; saving re-serializes the YAML | Widgets and types come from the vault's machine-readable schema, so the panel also validates. Saves edit only the changed lines instead of re-serializing | 5 |
| Quick switcher, command palette | Suggestion modals over two registries: files and aliases, and commands. Each command reports whether it's available right now; the last 100 used are remembered | Same, with fleet commands ("show leases", "promote draft", "open agent") | 3 |
| Search with filters | A real query grammar: words, quotes, regex, `OR`, `-`, parentheses, `path:` `file:` `tag:` `line:` `block:` `section:` `content:` `task:`, `[property:value]`. Results are matches with no ranking | **The same grammar for people and agents**, plus `type:` `repo:` `status:` `agent:`, and **ranked** by BM25 over bullets, sections and notes | 2 |
| Local graph, color groups | Built from the link cache. Local graph walks N hops with toggles for outgoing, incoming and cross links. Color groups are ordered queries; the first match colors a node | Same model, drawn with sigma.js. Adds **live presence**: nodes glow in an agent's color while read or edited, and edges pulse when an agent walks them | 3 |
| Hover preview | Reuses the embed system to show the linked note in a popover | Shows the target's summary and the linked section first, the same slices agents get | 3 |
| Outline | Headings from the cache, nested by level; follows the cursor; headings can be dragged to move sections | Same, with each section's token cost next to its heading | 3 |
| Rename with link updates | Snapshots how every link resolves **before** the move, then rewrites each reference in place, keeping its syntax, alias and `#`/`^` suffix, frontmatter links included | Same algorithm as an engine operation. It needs leases on every note it touches, and queues if any is held | 2 (engine), 5 (UI) |
| Callouts, embeds | `> [!type]` with `+`/`-` folding; `![[note#section]]` embeds with a depth limit of 5 | Same syntax and depth limit | 3 (render) |
| Split panes and tabs | A tree of directional splits holding tab groups; layout saved per workspace | A docking-layout library (dockview) with saved layouts, e.g. graph left and note right | 3 |
| File recovery, version history | Local snapshots every 5 minutes, kept 7 days, with a diff view; Sync history is a separate paid server feature | **Every write is a version**, attributed to the agent, session and operation, with diff and revert. Per-bullet "who wrote this". No time limit while the vault is small | 2 (engine), 4 (UI) |

Not taken: the plugin marketplace, Sync, Publish, mobile, Canvas (maybe later as the foreman's planning board),
themes beyond light and dark, Vim mode.

## What Praetorium adds
- **Leases and wait queues** so agents never overwrite each other or you (details under Engine).
- **Live presence**: who is reading, editing or waiting on which note, in the graph and the agents list.
- **Agent profiles** per legion role: name, avatar, color, what it does, who it reports to.
- **Foreman inbox**: escalations and reports you answer from the hub.
- **Review queue**: agent edits that need your OK, with diff, accept and revert.
- **Schema enforcement**: writes that break the vault's rules are refused with a message saying how to fix them.
- **Token-aware retrieval**: results carry token costs, fit a token budget, and skip what this session has
  already seen.
- **Recall inspector**: type a message and see which bullets the per-message recall hook would attach, and why.
- **Freshness**: superseded bullets dimmed, old notes tinted on the graph, size warnings past ~250 lines.

## Engine design

### Parsing and the metadata cache
For each markdown file the parser extracts:
- **frontmatter**: a restricted YAML subset (scalars, inline lists `[a, b]`, block lists, quoted strings), with
  the line span of every key, so edits can be line-level;
- **headings** with levels and line ranges, giving **sections**;
- **blocks**: list items and paragraphs, with block IDs (`^b-7f3a`) when present;
- **links**: `[[target#heading^block|alias]]`, `![[…]]` embeds, markdown links, and links inside frontmatter
  values, each with its exact position;
- **tags**, **callouts**, and **code fences** with their language.

Unknown YAML constructs are kept as text and never rewritten. The parser has golden-file tests, and a round-trip
test checks that every byte outside an edited range is unchanged.

**Link resolution** matches Obsidian's: a path from the vault root (with or without `.md`), then relative to the
source note's folder, then a unique basename match, with the shortest path winning ties. Unresolved links are kept
as their own graph nodes. A fixture set checks Praetorium against cases resolved by hand in Obsidian.

**Note identity:** each note gets a stable `id` in its frontmatter (added when a note is created; existing notes
get it in a one-time migration). Leases, history and graph keys use the `id`, so a rename breaks nothing.

### Storage (one SQLite file, WAL mode, in `.praetorium/` inside the vault, git-ignored)
- `notes` (id, path, title, type, status, summary, updated, hash, tokens), `sections`, `blocks`, `links`, `tags`,
  `props`;
- FTS5 tables for notes, sections and blocks, with field weights (title and aliases highest, then summary, then body);
- `versions` (note id, content hash, blob, agent, session, op, time), `leases`, `waits`, `events`;
- the whole index rebuilds from files in well under a second at today's size.

A file watcher (polling modification times, about once a second) picks up edits made outside the engine, such as
Obsidian or a git pull. It reindexes the file and records an `external_change` event.

### Search and reads
```
praetorium search "<query>" [--unit bullet|section|note] [--limit 8] [--budget 1500] [--json]
praetorium read <id-or-path>[#section|^block] [--tier summary|section|full] [--wait 30s]
praetorium neighbors <id> [--hops 1] [--in] [--out]
praetorium backlinks <id> [--unlinked]
```
- The query uses the Obsidian grammar above, plus `type:` `repo:` `status:` `agent:`.
- Results are bullets by default, each with its breadcrumb (`note › section`), block ID, score and token cost.
- `--budget` packs results up to a token budget.
- The session (`PRAETORIUM_SESSION`) remembers what it has been given, and doesn't repeat it unless asked.
- `--tier summary` returns the frontmatter summary, aliases and the outline with a token cost per section (~60–150
  tokens), which is enough to decide what to open.
- Embeddings are not in v1. Hybrid search (BM25 plus vectors) is an optional extra that can start once the Phase 2
  index exists, when the eval shows word-mismatch misses or the vault passes a few thousand bullets. Design and
  sizing, including turbovec as the compressed index for a large vault: `docs/research/scale-and-small-models.md`.

### Writes
Every write is one engine operation:

| Operation | What it does | Lease | Review |
|---|---|---|---|
| `append` | Adds a dated bullet under a section and gives it a block ID | taken and released automatically | no |
| `supersede` | Appends ` **Superseded YYYY-MM-DD:** …` to a bullet; never deletes | automatic | no |
| `set-props` | Changes frontmatter keys, editing only those lines; bumps `updated` | automatic | no |
| `replace-section` | Rewrites one section | must already hold one, plus `--if-match <hash>` | yes |
| `create` | New note from a template, schema-checked, with an `id` | none | yes, unless it's a draft |
| `rename` | Moves a note and rewrites every link to it (Obsidian's algorithm) | on every affected note | yes |
| `draft` | New note in `Inbox/drafts/`, promoted by you | none | promotion is the review |

Every operation:
1. checks the result against the vault schema (folder matches `type`, summary ≤ 200 characters, fixed headings,
   bullets start with a date or task ID) and refuses it with a fix-it message if it fails;
2. writes atomically (temp file, then `os.replace`, retried briefly because Windows refuses while another program
   holds the file);
3. stores a version, records an event and reindexes the file.

The review policy is a table in code with tests, not a prompt.

**Git:** the engine is the only thing that commits the vault.
- It commits in batches: every few minutes, with a message listing the notes and agents.
- It pushes to the vault's GitHub remote, which serves as the backup and the way a takeover host gets the vault.
- It pulls on a timer.
- A merge conflict stops auto-commit and shows up in the UI.

This replaces the `vault` loop's own commits. Agents never push the vault themselves: a push by each agent would
bypass the locks, presence and schema checks and turn every concurrent edit into a merge conflict.

### Leases
- **Write leases only.** Reads never take one and never wait unless asked.
- **Scope:** a note, a section or a block. A note lease conflicts with any lease inside that note.
- **Expiry:** 120 seconds by default (600 at most), renewed while working, so a crashed agent frees its notes.
- **Queue:** writers wait first-in, first-out, each on everything its operation touches (a rename: every note whose
  links it rewrites). This is the "1 waiting" in the UI.
- **Caps** (in code, tested): at most 3 leases per agent and session, a wait gives up after its timeout, and one
  lease is held for 30 minutes at most, renewals included. Together these rule out deadlocks and starvation.
- **Reads during an edit** return the last saved version with a notice ("being edited by Finch since 14:02").
  `--wait` blocks until the lease is released, and shows the agent as "Waiting for access".
- **You win.** Your edits in the hub take an owner lease, which can break an agent's lease. The agent's next write
  then fails its hash check, and it re-reads.
- **A holder's hash is its section's.** A leased section write checks the hash of the section, so writes to the rest
  of the note while the lease is held don't make it stale.
- **Edits in Obsidian or arriving by git pull** aren't leased. They change the hash, so any agent write based on
  the old version is refused.

### Events and presence
- Event kinds: `search`, `read`, `neighbors`, `lease`, `wait`, `release`, `expire`, `write`, `external_change`,
  `rename`, `conflict`.
- Each event carries the agent, role, session, note, section or block, and details.
- `GET /events` streams them (server-sent events). The UI derives presence from them: an agent's latest event
  within ~20 seconds decides its state (reading, editing or waiting) and its node.
- Events are kept 30 days.

### Identity, hosts and access
- Legion sets these when it launches an agent:
  - `PRAETORIUM_URL` and `PRAETORIUM_TOKEN`;
  - `PRAETORIUM_AGENT`: the profile name, e.g. `Finch`;
  - `PRAETORIUM_ROLE`: e.g. `vault`;
  - `PRAETORIUM_SESSION`: the run, i.e. task and iteration.
- Anything without them, such as your own Claude sessions, shows up as `guest`. A guest can read and make short
  writes, but can't take a lease: a lease belongs to one agent and session.
- **Trust (decided 2026-12-01, Task 2d audit M3):** the bearer token is the trust boundary; the identity a client
  states (environment, or headers over HTTP) is taken as given. Leases and attribution guard against mistakes, not
  against a token holder who lies. The agent `external` is reserved for outside changes and refused from clients.
  Binding tokens to agents is a later option (Backlog).
- `praetoriumd` listens on localhost and the tailnet address only, and requires the token. The browser UI asks for it
  once and keeps it in a cookie.
- **When the engine is down:**
  - the CLI falls back to **direct mode**: the same library, reading files in-process, read-only;
  - writes fail with a clear message rather than bypassing the engine;
  - direct mode also gives tests and first-time setup a way to run without a daemon.

### Interfaces
- **HTTP JSON API**, which the CLI, the MCP server and the UI all use:
  - reading: `/search`, `/notes/{id}`, `/notes/{id}/neighbors`, `/backlinks`, `/graph`, `/agents`;
  - writing: `/ops/*`, `/leases`;
  - live and history: `/events`, `/versions`.
- **CLI** `praetorium`: the primary agent interface. It needs no tool schemas in context and prints compact text or
  `--json`.
- **Remote MCP** at `/mcp` on the engine (MCP's streamable HTTP transport, standard library):
  - this is the default way agents on other machines connect: legion adds the URL and token to each agent's MCP
    config, and nothing gets installed on the worker;
  - its tools mirror the CLI one to one;
  - `praetorium mcp` also runs a local stdio bridge to the same tools, for clients that can't reach HTTP MCP.
- **Recall hook:** the existing per-message recall script calls `/search` with the bullet unit, so recall and
  agent search share one index and one tuning.

## UI design
- **Stack:**
  - Vite, React and TypeScript;
  - CodeMirror 6 for the editor, with nested-language highlighting so code blocks work while editing;
  - sigma.js with graphology for the graph (WebGL, with the force layout in a worker);
  - dockview for tabs and splits;
  - markdown-it with wikilink, callout and embed plugins, and Shiki for code in the reading view.
- The engine serves the built UI.
- The browser stays the main way in: the hub usually runs with no one at it, and you watch it from another device.
- **The installable app (later, settled 2026-12-01):** a Tauri app with an installer, for the machine that becomes
  the hub (a server or a spare laptop). On first run it shows a setup wizard; after that, the same window is the hub
  UI. See "Owner decisions".
- **Look:** the concept art in `docs/design/concept/` (six screens) sets the layout: monospace for times, paths and
  roles, a breadcrumb bar that starts with the vault's name, and an avatar for every agent. It is illustrative:
  written behaviour here, in the specs and in the issues wins over it. Its colors don't apply (owner decision
  2026-12-09): the UI is dark, in the Synapse palette (ink-navy ground, ion-teal accent), with Grey Matter and
  Brainbow as further presets. Each preset is a few seed colors and a heading font, every other token is derived
  from them, and readability checks are enforced in code (Task 3d, `ui/src/theme/`). The mark is a neuron. A light
  theme (issue #32) needs more than a preset: the derivation assumes a dark ground (dark letters on the accent and
  badges, the lightness of groups, badges and status colors, a rail darker than the ground, `color-scheme: dark`,
  the graph's label shadow), so it must first learn the ground's polarity.
- **Screens**, matching the concept art's left rail:

| Screen | Contents |
|---|---|
| **Live graph** | The vault graph with filters, color groups and local-graph mode. Live presence: a note's ring shows its state (reading, editing, waiting), with a legend; each agent's badge rides the links it walks and leaves a fading trail, touched notes glow and cool, and a save flashes (Task 3h). Side panel: each agent with its avatar, state and note; picking a note focuses the panel on it (the agents on it, its lease and queue, summary and links each way) until the pick is cleared |
| **Search** | The query box with the grammar and filter menus that add grammar terms, results with breadcrumbs, token costs and why each matched, a preview (summary, links, full note), and the "what an agent would get" toggle. The recall inspector lives here |
| **Notes** | A folder tree and the reading view (rendered markdown, backlinks, outline, hover preview, properties shown read-only with the agents who wrote the note); the editor in Phase 5 |
| **Agents** | Profiles (avatar, color, role, what it does, who it reports to), the current activity and lease for each, its recent sessions and edits. Read-only in Phase 3; editing and the role graph with handoff edges, drawn from legion's graph definition, in Phase 4 |
| **Inbox** (manager) | The foreman's reports and escalations, your replies, drafts waiting for promotion, and edits waiting for review, with diffs (Phase 4) |
| **Activity log** | Vault events in words ("Edit lock acquired", "Revision saved"), filterable by agent, note, kind and time, with links out to legion run records and Grafana |

## Profiles and the foreman inbox (vault conventions)
- **`Agents/<Name>.md`**, one per named agent; several agents may share a role, and a manager picks one by name
  (owner decision 2026-12-08, Task 3b):
  - frontmatter: `type: agent`, `role: vault`, `title: Vault maintainer` (optional), `reports_to: "[[<Foreman name>]]"`,
    `color`, `avatar: Agents/avatars/<name>.png`, `summary` ([schema](docs/schema.md#agent-profiles));
  - bullets needn't be dated (`dated_bullets = false`): a profile lists standing duties, and a history bullet in
    Notes is dated by hand (owner decision 2026-12-08, Task 3b);
  - body: what the role does, and a link to its loop template;
  - agents can read their own profile, and `reports_to` appears as a graph edge.
- **`Inbox/<date>-<slug>.md`** for the foreman's reports and escalations:
  - frontmatter: `type: report`, `from: "[[<Foreman name>]]"`, `status: open | answered | closed`, `asks`, and
    `options` when there's a decision to make;
  - your reply is appended under `## Reply` and recorded as an event;
  - legion's waiting-for-decision state reads answered reports through `praetorium inbox --answered`;
  - Telegram and Remote Control stay as the notification channels.
- Both new `type`s and folders are added to the vault's `Schema.md` and its machine-readable twin
  (`.praetorium/schema.toml`).

## Sources, lint and current state (from the LLM Wiki pattern)
Four pieces taken from the LLM Wiki pattern for LLM-maintained Obsidian wikis. The vault already matches the
pattern's schema file, catalog, log and git repo. It keeps two differences on purpose: bullets are appended and
superseded, never rewritten (rewrites drift), and many agents write under leases and code-enforced rules. The
comparison and reasoning are in `docs/research/llm-wiki.md`.
- **Sources.** `Sources/<date> <title>.md`, `type: source`, with `url`, `kind` (article, paper, gist, report,
  conversation), `retrieved` and `summary`. The body is a faithful summary in the vault's own words plus the link,
  never the full clipped text (owner decision 2026-11-30). For the fleet's own reports the link is the
  repo path or run record that holds the report. The body is fixed once created: the engine refuses body writes to a
  source, and only its frontmatter `status` may change. Bullets cite a source with `Source: [[<source note>]]`, so
  backlinks show what was learned from it. Ingest uses the existing writes: `create` the source, then `append` or
  `supersede` bullets that cite it.
- **Saving answers back.** A legion research or planning run that settles a question saves its report as a source
  (`kind: report`) and distils its lasting facts into bullets. This covers the fleet's own findings and outside
  material with one mechanism.
- **Lint.** `praetorium lint` runs code checks: orphan notes, dead links, notes past the size limit, long supersede
  chains, bullets citing missing sources, and sources nobody cites. A legion lint role on a timer adds a model pass
  that proposes drafts for the review queue: contradictions between active bullets, stale claims, missing
  cross-links, and gaps. It never writes directly. The owner's accept and reject decisions are kept as curator
  training and eval data, so this is the curator's first stage (Phase 6).
- **Current state.** First in code: `read --active` (and a UI toggle) shows a note with superseded bullets left
  out. Later, if the benchmark favours it, a generated `## Current state` section is regenerated (never edited) by
  the lint role. Each of its lines links the active bullets it summarises by block ID, and the engine refuses it if a
  cited block is missing or superseded. This needs block IDs (owner decision 2).
- **When.** These are separate tasks after Phase 2, alongside Phases 3–5. Sources and `read --active` come first,
  in Phase 3 (3i and 3j since the 2026-12-09 renumbering; owner decision 2026-12-06), then `praetorium lint`, then the lint
  role. The generated section waits for the benchmark (see Testing).

## Changes on the legion side (wire-legion)
1. Launch sets the `PRAETORIUM_*` variables for every legionnaire.
2. A guardrail hook (standard library, reads hook JSON on stdin, like the others) denies Read, Edit, Write, Grep
   and shell access to the vault path, with a message pointing at `praetorium search` and `praetorium read`.
3. The `vault` loop template switches to `praetorium append` and `praetorium supersede`, and stops committing.
4. The foreman writes reports and escalations with `praetorium create --type report`, and reads answers back.
5. `legion doctor` checks that `praetoriumd` is reachable and that the token works.
6. Legion exports its agent graph definition (roles and handoffs) as JSON for the Agents screen.
7. The `research` and `plan` loops save settled reports as sources, and a lint role runs on a timer, proposing
   drafts only (see "Sources, lint and current state").

## Repo layout
```
praetorium/
  src/praetorium/        parse, frontmatter, links, index, query (grammar), search, store (ops), leases,
                     events, history, schema, gitsync, server, client, cli, mcp
  src/praetorium/ui_dist/  built UI, packaged so `uv tool install` ships everything
  ui/                Vite + React + TypeScript source
  tests/             unit, round-trip, concurrency, Obsidian-compatibility fixtures
  eval/              retrieval queries with expected bullets; CI fails on regressions
  docs/
```

## Phases
Each phase ends with a check on the real legion, not just tests. The tasks in "Sources, lint and current state"
run alongside Phases 3–5, once Phase 2 is done.

1. **Contract.**
   - Create the repo and move this plan into it.
   - Write the HTTP and CLI specs, the event schema, and `schema.toml` for the current vault.
   - Ship `praetorium` in direct mode with `search`, `read`, `append` and `supersede`, writes guarded by a file lock.
     Once the engine exists (Phase 2), direct mode becomes the read-only fallback described under Engine.
   - Legion: `PRAETORIUM_*` at launch; the `vault` loop uses the CLI.
   - **Done when** a real `vault` loop run writes its bullets through `praetorium`. **Done 2026-11-24**, on the hub.
2. **Engine.**
   - Build the parser, cache, index, link resolution, query grammar and ranked search, read tiers, every write
     operation with schema checks and history, leases, events, git sync, HTTP server, MCP server, and the recall
     hook on `/search`.
   - Migrations add note `id`s and block IDs, each run only after you approve it.
   - Legion: the guardrail hook goes live.
   - Built in slices, each reviewed before the next starts:
     - **2a, cache and search** (built 2026-11-25): parser with positioned links, tags, callouts and fences; Obsidian
       link resolution; the persistent SQLite index with incremental refresh; the full query grammar; `^block`
       reads, `neighbors`, `backlinks`. Plus the quality gate (ruff, mypy, warnings as errors, coverage floor, CI).
     - **2b, writes and history** (built 2026-11-25): `set-props`, `create`, `draft`, `rename` (with link
       rewriting), `write` (replace a section); whole-note schema checks that refuse only new violations; the
       review policy table; versions and events in `.praetorium/history.db`, kept apart from the disposable
       index; `agent:` search; `versions` and `events` commands.
     - **2c, leases** (built 2026-11-25): note, section and block scopes (the frontmatter its own); expiry
       and renewal, 30 minutes at most per lease; FIFO wait queues with `--wait`, one ticket per operation;
       leases held by agent and session (3 at most), none for guests, tokens shown only to their holder;
       automatic leases on the short writes, a held lease for `write`, checked against the section's hash;
       `Note#A#B` heading paths; `read --wait` and the "being edited" notice; `lease`, `renew`, `release` and
       `leases` commands; leases and waits in `history.db`; an injectable clock for tests. Audit:
       `docs/reviews/2026-11-25-phase-2c-audit*.md`.
     - **2d, server:** `praetoriumd` HTTP API with token auth, SSE events, the CLI's client mode, the file watcher.
     - **2e, remote MCP and git sync** (built 2026-12-02): the CLI's commands as MCP tools, over the stdio bridge
       (`prae mcp`) and at the engine's `/mcp`, serving both protocol eras (2026-07-28 stateless and the
       2025-11-25/06-18 handshake); opt-in git sync (`praetoriumd serve --git-sync`): batch commits naming each
       file's agents with `Praetorium-Agent:` trailers, pull and merge under the vault lock, conflicts found before
       merging and halted until merged by hand, a final commit and push on stop. Audit:
       `docs/reviews/2026-12-01-phase-2e-audit*.md`.
     - **2f, migrations, recall hook on `/search`, the retrieval eval, the legion guardrail hook** (built
       2026-12-04): `prae migrate note-ids|block-ids` (dry run, then apply by plan hash; insertions only), run on the
       real vault (16 note IDs, 434 block IDs); `search --recall`, the hook's attach rule in the vault's schema;
       `prae eval` with the made-up set in `eval/` and the real-vault set in the vault's repo; `append`/`supersede
       --file`; `create` from Obsidian templates; block IDs on every new bullet; the done-when checks on the real hub
       (the engine natively on its Windows). The legion side (the vault guardrail, Praetorium's MCP tools for
       agents) is in wire-legion PRs #7 and #8. Audit: `docs/reviews/2026-12-03-phase-2f-audit*.md`.
     - **2g, shared names** (added 2026-12-03, owner decision, from 2f's Obsidian check; built 2026-12-05):
       `rename`, `create` and `draft` refuse a name another note already has, saying which notes have it and which
       links it would capture or make ambiguous (`--json` lists every link); `--shared-name` (MCP and HTTP
       `shared_name`) goes ahead and gives every ambiguous link its note's full vault path, as Obsidian does,
       checked against Obsidian 1.15.1. Each rewritten note is schema-checked first and versioned as it is
       written; a write that stops partway says what it rewrote. Issue #9. Audit:
       `docs/reviews/2026-12-05-phase-2g-audit*.md`.
     - **2h, the hub's engine native on Windows** (built 2026-12-06): `praetoriumd autostart install|status|remove`
       registers a Task Scheduler task (at boot with your stored password, or at sign-in; a watchdog every 5
       minutes); `praetoriumd stop` is the clean stop, with git sync's last commit and push (Task Scheduler's End
       and a reboot are hard kills); one engine per vault through an OS lock; a tailnet address that comes up late is
       bound when it appears; `GET /health`; `serve --log-file` with rotation; owner-only token, log and state
       folders made atomically, and a warning for existing ones others may write. The vault fence for the agents'
       account is documented in `docs/windows-hub.md`. Checked on the real hub: a reboot (serving on the tailnet 36 s
       after boot, nobody signed in), sleep and resume, a Tailscale restart, the fence. Issue #10. Audit:
       `docs/reviews/2026-12-05-phase-2h-audit*.md`.
   - **Done when** (all met at the Phase 2 gate, 2026-12-06; audit: `docs/reviews/2026-12-06-phase-2-gate-audit*.md`):
     - the retrieval eval matches or beats today's recall tests, with the median answer under 200 tokens: recall
       beats the old recall hook on the same messages, with no false attaches (the bar as settled on 2026-12-02,
       below);
     - 8 processes making 50 appends each lose nothing and leave no invalid note;
     - lease expiry and queue order pass under test;
     - the Obsidian fixtures resolve and rename identically.
3. **Hub UI, watch mode.**
   - Build the app shell, live graph with presence, search, the reading view (backlinks, outline, hover preview,
     callouts, embeds), quick switcher, command palette, split panes, the Agents list (read-only), and Logs.
   - Built in tasks, in this order (planned 2026-12-06, milestone "Phase 3 — Hub UI", on the branch
     `phase-3-hub-ui`):
     - **3a, app shell, browser sign-in and the UI toolchain** (issue #24, built 2026-12-08): `ui/` with Vite,
       React and TypeScript; the engine serves the committed build in `src/praetorium/ui_dist/`; a token-for-cookie
       sign-in, good for reads and the event stream only; the rail, breadcrumb bar, panes and dark design tokens
       from the concept art; one event client; a Playwright harness on a recorded event stream.
     - **3b, agent profiles (read-only) and vault files** (issue #25, built 2026-12-08): `type: agent` profiles,
       matched to seen agents by name, else by a role only one active profile has, and marked when matched by role;
       `/agents` gives them with checked values; `/files` serves vault images (avatars, images in notes) behind an
       allowlist and a re-check of the resolved path; avatars or initials badges on the activity and agents screens,
       refreshed live; profiles take plain bullets.
     - **3c, the live graph with presence** (issue #26, built 2026-12-10).
     - **3d, the Synapse palette, presets, type and mark** (issue #43; added 2026-12-09, owner decision; built
       2026-12-10): presets as six seed colors (ground, text, accent and the three presence colors) and a heading
       font, with every color token derived from them (`ui/src/theme/`) and 107 readability checks enforced in code;
       Synapse, Grey Matter and Brainbow, picked for a visit with `?theme=`; a neuron mark and favicon.
     - **3e, notes: the folder tree, the reading view and the quick switcher** (issue #27, built 2026-12-13): the
       folder tree, a reading view rendered as Obsidian renders it (callouts, embeds, footnotes, tags, highlights,
       code in colour by Shiki, Mermaid diagrams drawn lazily and locked down), properties read-only, the outline,
       backlinks and hover previews, kept live as agents write, rename and delete; the quick switcher (Ctrl+O) with
       recent notes; the page budget split into two (owner decision 2026-12-13); `set-props` refuses values written
       over several lines (#50).
     - **3f, the search screen and the recall inspector** (issue #28, built 2026-12-14): search as an agent searches,
       through the engine's own `GET /search` (the hub's answer is the agent's plus `match`, `printed` and the recall
       explanation, never logged), with why each result matched, strongest field first; filter menus that write
       grammar terms into the query; the unit, budget and superseded options; a preview; what an agent would get, as
       `prae search` prints it. The recall inspector shows a message's search words, the vault's rule, what recall
       attaches and its first 8 near misses, each with the engine's own checks and verdict (`over_budget` included);
       the top bar shows the agents active now.
     - **3g, agents, the activity log and the command palette** (issue #29, built 2026-12-14): the activity log, the
       vault's events in words, filtered by agent, note, kind and time through the engine's own `GET /events`
       (`until`, `before`, a list of kinds, ISO times in any offset, agent names in any letter case), a page at a
       time and live, with each event's revision and links out to legion's run records and Grafana (`serve --link`);
       agent pages (profile, what it is doing, its locks, sessions and edits, a lent profile shown as such) and the
       agents list; the command palette (Ctrl+P) with a live edit-locks dialog; screens other than the graph loaded
       when first opened (owner decision 2026-12-14). The engine's refused connections found in its re-check are #51,
       to be fixed next.
     - **3h, the living graph: agent trails, afterglow, flash on save and zero gravity** (issue #44; added
       2026-12-09, owner decision; built 2026-12-16): each agent's badge rides the links it walks, hop or jump, and
       leaves a five-step trail that fades over five minutes; touched notes glow and cool; a save flashes once; zero
       gravity drag after Obsidian (neighbours follow on springs, a release glides to rest, places saved; d3-force
       loaded on the first drag); hover focus; folder regions as a soft density tint with names placed clear of
       notes on screen; memory strength (brightness from links, `active` on `GET /graph` by one active-status rule
       shared with search and `/agents`). Watched live through a real legion run on a copy of the real vault.
     - **3i, Sources** (issue #30, built 2026-12-17), from "Sources, lint and current state": a `source` type in
       `Sources/` whose body is fixed once created (only `status` may change, by `editable_props`), required
       properties and value rules for `url`, `kind` and `retrieved`, cited from other notes' bullets as
       `Source: [[<date> <title>]]` so its backlinks show what was learned from it; a card in the reading view (kind,
       retrieved date, link). It also built the generic property-rules framework (`required`, `[types.<type>.props]`
       with `format` and `one_of`; owner decision 2026-12-16) that 3k extends, and promotion out of the drafts folder
       now requires a type's required properties (owner decision 2026-12-17). Skipping sources in vault recall is
       to be benchmarked (#58).
     - **3j, `read --active` and the current-state toggle** (issue #31), from "Sources, lint and current state".
     - **3k, property rules in the schema** (issue #40; added 2026-12-08, owner decision during 3b): writes check
       property values, agent profiles first.
     - **3l, Settings › Appearance: presets, a palette builder and motion settings** (issue #45; added 2026-12-09,
       owner decision).
   - **Done when** you can watch a real legion run move through the vault, live, from a desktop browser and a phone
     over the tailnet.
4. **Fleet screens.**
   - Profile editing (avatar, color, reports-to; profiles are shown read-only from Task 3b), the foreman inbox wired
     to legion's decision state, the review
     queue with diff, accept and revert, per-bullet history, and saved views (drafts, stale notes, superseded
     bullets).
   - Engine tokens bound to the agents they may act as (issue #7, scheduled 2026-12-08). Once profiles can be edited
     from the hub, who may act as whom matters, and it is the prerequisite for role permissions (#37, a draft idea
     that isn't scope yet).
   - **Done when** you answer a real escalation and revert a real agent edit from the hub.
5. **Editor.**
   - CodeMirror 6 source mode, then Live Preview; wikilink autocomplete; the properties panel; code blocks; rename
     with link updates from the UI; owner leases.
   - The properties panel takes Obsidian's look (owner, 2026-12-13): a "Properties" heading that folds, an icon per
     property type, "Add property", tags as chips removed with ×, values edited in place. Ticking a task's checkbox
     in the reading view comes with the editor too; until then both stay read-only and Obsidian edits them.
   - **Done when** you go a week without opening Obsidian.
6. **Later.**
   - Hybrid search with embeddings, as the `semantic` extra: vectors in SQLite, a plain scan first and turbovec at
     4 bits once the vault passes about 250k chunks, fused with BM25. It can start any time after Phase 2, when its
     trigger is met (see Search and reads).
   - A "manager" built from small single-purpose models with Claude as the teacher; code decides when each runs,
     and they only propose or rank:
     - a **curator** for the vault graph: engine rules for hygiene, embeddings for candidates, and a model only for
       the short judgment calls (duplicate, supersede, which section). It proposes into the review queue and never
       writes. It grows out of the lint role, trained on the owner's accept and reject decisions there. Skill files first; a fine-tuned small model once the event log holds enough decisions;
     - a **reranker and pruner** that orders and trims results for the asker, using the asker's role and task. It is
       trained on Claude's relevance labels;
     - an **update matcher** that tells running agents about new bullets relevant to their task. Updates come with
       the agent's next call by default and are capped; only blocking cases (a freed lease, a changed note) are
       pushed.
     Needs: search events with block IDs and ranks, a short task description per session (`PRAETORIUM_TASK` from
     legion), Claude-labelled eval sets, and legion's per-loop model setting. Benchmarked against the planned
     search without a model (`docs/research/scale-and-small-models.md`, sections 4–5).
   - **The installable app**: the Tauri wrapper, plus an installer and a first-run setup wizard (see "Owner
     decisions", 2026-12-01). It can start once Phase 3's UI exists.
   - Canvas, OTel export to legion's Grafana, more than one vault.

## Testing
- **Engine:** pytest, standard library only, like the legion. Golden files for the parser; round-trip byte checks;
  multi-process concurrency tests; lease timing with an injectable clock.
- **Obsidian compatibility:** a fixture vault with link, rename, callout and embed cases whose expected results
  were checked by hand in Obsidian.
- **Retrieval eval:** queries, each with the bullet that should come first, plus queries that should return nothing.
  It runs in CI and reports hit@1 and tokens per answer.
- **LLM Wiki benchmark** (after the retrieval eval exists, reusing its harness): a compiled, pattern-style wiki built
  from a frozen copy of a real vault, against the vault's bullets. Same questions for both: precise facts, synthesis,
  cross-project, and "not in the vault". Measures: correctness, tokens and time per answer, freshness after a
  superseding source, drift after N ingests, and upkeep tokens per ingest. It decides whether the generated
  current-state section is built. Design: `docs/research/llm-wiki.md`, section 4.
- **UI:** Playwright smoke tests driven by a recorded event stream, so the graph and presence can be tested without
  live agents.

## Risks
| Risk | Mitigation |
|---|---|
| Live Preview is a large job | It's the last phase; Obsidian stays the editor until it's done |
| Link resolution drifts from Obsidian's | Compatibility fixtures in CI; the vault must keep opening cleanly in Obsidian |
| YAML edge cases | A restricted subset; anything unknown is kept as text and never rewritten |
| The engine as a single point of failure | Read-only direct mode when it's down; it runs as a user service with restart; the index rebuilds from files |
| You edit in Obsidian on the desktop while agents write on the hub | Git sync with hash checks catches it; the hub UI becomes the main editor over time |
| Scope creep in the UI | The phase exit checks; the fleet relies on the engine only, never on the UI |

## Owner decisions
Settled 2026-11-24:
- **Name:** Praetorium. Open-sourcing comes later, so the repo stays free of personal details from the start, like
  the legion.
- **One engine on the manager's host, reached remotely:** agents on every machine call it through remote MCP (or
  the CLI). Only the engine commits, and it pushes the vault to GitHub. The rejected alternative was each agent
  pushing to the vault repo itself.
- **Phase 1 done:** a real `vault` loop run on the hub wrote its bullets through `prae`.
- **Dependencies:** the core engine and the CLI stay standard-library only, but optional extras may add
  dependencies when they make the system much better (first candidate: `semantic`, for hybrid search). The vault
  is expected to grow large over years of use, so search is planned for that scale.

Settled 2026-11-30:
- **LLM Wiki pattern:** don't switch to it, but take four pieces from it: sources, saving answers back, lint and a
  current-state view. Benchmark compiled pages against bullets before building a generated summary. Bullets stay
  append-and-supersede. Why: `docs/research/llm-wiki.md`.
- **Source bodies:** a summary and the link, not the full clipped text. Why: the vault stays small and can be
  shared or open-sourced without copyright problems. The cost is that anything the summary leaves out has to be
  fetched again from the link.

Settled 2026-12-01:
- **An installable app, not just a web UI.** Praetorium and the legion will ship as one desktop app (Tauri) with an
  installer, so someone can set up a server or a spare laptop as the hub by installing one thing, then watch it in
  the app.
  - **First run is a setup wizard.** It creates the WSL distro (or skips that on Linux), installs the agent tools,
    `legion` and `praetorium`, waits at each sign-in (Claude, GitHub, Tailscale) with instructions, and ends with
    `legion doctor` shown as a checklist.
  - **After that, the window is the hub UI**, the same React app the engine serves. Other devices keep using the
    browser over the tailnet.
  - **Setup steps live in scripts, not in the app.** The wizard runs the legion's rerunnable host bootstrap, so a
    headless server can run the same steps over SSH and there is one setup path to maintain.
  - **Order:** the bootstrap script first (needed for new machines anyway), the UI in Phase 3, then the app wraps
    both.
  - Why: a hub usually runs unattended, and the owner wants installing it to be one step, with a UI to look at while
    it runs.
  - Still open: whether the app lives in this repo or a small packaging repo (it installs both projects; it should
    not live in the `legion` CLI).

Settled 2026-12-02:
- **Phase 2's recall bar:** the done-when "matches or beats today's recall tests" means recall through `search
  --recall` beats the old recall hook on the same messages, with no false attaches and the median answer under 200
  tokens. It doesn't mean 18 of 18 on a new set: the old hook's own 25 test messages were never saved, and on the
  real-vault set drafted for Task 2f it gets 9 of 19 first with 1 false attach, against recall's 12 first, 16 found
  and none. Why: the misses left are word mismatches (a message and its bullet share almost no words), which BM25
  can't reach; they are the trigger for the `semantic` extra (Phases, item 6), not a reason to hold Phase 2.

Settled 2026-12-09 (owner decision, from a review of the Phase 3 UI):
- **A look of its own, Synapse by default:** the concept art's palette (near-black, soft purple accent) reads as
  Obsidian, so the UI moves to the Synapse palette (ink-navy ground, ion-teal accent, coral for editing), with
  Grey Matter and Brainbow as further presets. The art still sets the layout. The graph gains brain-like behaviour
  (signals along links, afterglow, flash on save, zero-gravity dragging), and an appearance builder lets the owner
  make a custom theme that must pass readability checks. The idea is issue #42.
- **Scheduled in three slices, with the later tasks renumbered:** 3d, palette, presets, type and mark (#43), right
  after 3c, so Notes, Search and Agents are built in the final look; 3h, the living graph (#44), after the screens,
  as it builds on 3c's graph code; 3l, the appearance builder (#45), last. Notes, Search and Agents moved to 3e–3g,
  Sources and `read --active` to 3i and 3j, property rules to 3k. The task letters in `ui/src` and the concept
  README are updated in 3d, since 3c's work on those files is in progress.

Settled 2026-12-06 (owner decisions, from Phase 3's planning):
- **The built UI is committed** under `src/praetorium/ui_dist/`, and CI fails if a fresh build differs. Why:
  Praetorium is installed with `uv tool install git+…`, so the bundle must be in the tree; the hub then needs no
  Node. Rejected: wheels on releases only (git installs would get no UI), a build at install (Node on every host).
- **Devices:** built for a desktop browser; on a phone the screens stack and stay usable for watching (graph,
  agents, activity), without split panes.
- **The concept art** (six screens) is committed in `docs/design/concept/` and sets the look. Written behaviour
  wins over it.
- **Dark theme first**, from the art, with colors as design tokens; light is a later task (issue #32).
- **Agent profiles move up, read-only:** Phase 3 reads `Agents/<Name>.md` (Task 3b), because every screen in the
  art shows agents by avatar, title and color. Editing them stays in Phase 4.
- **Sources and `read --active`** are Phase 3's last two tasks (3g, 3h), after the UI. (Renumbered 3i and 3j on
  2026-12-09; property rules, 3k, and the appearance builder, 3l, now follow them.)

Settled 2026-12-06 (owner decision, from Phase 2's gate):
- **One `nothing` case in the real-vault eval is replaced.** The vault has since gained a note on that case's topic,
  so recall now attaches one of its bullets. The new case is a message nothing in the vault answers. Why: as with
  G2, the vault grew; the case no longer tests what it was written to test.
- **Phase 2's eval gate is the vault's last commit** (of 2026-12-05, with the new case): 13 of 19 first, 15 found, no
  false attaches, median answer 125 tokens. One case sits on the attach threshold (strength 1.603 against
  `min_strength` 1.6) and drops below it on the working tree, whose eight new bullets make one of its words slightly
  more common. `min_strength` stays as it is (issue #20). Why: search didn't change; tuning a threshold to pass a
  gate would hide the drift. The drift is the word-mismatch limit that triggers the `semantic` extra.

Settled 2026-12-04 (owner decision, from Task 2f's gate, G2):
- **The real-vault eval:** its 27 cases keep their labels as drafted, and its gate is the result on the migrated vault:
  13 of 19 first, 15 found, no false attaches, median answer under 200 tokens. Why: bullets added since the draft
  now outrank a few expected ones, which is the vault growing, not search getting worse. The file lives in the
  vault's own repository as `eval/recall.toml`.

Settled 2026-12-03 (owner decision, from Task 2f's increment 6):
- **The engine runs natively, not in WSL.** On the hub (the laptop), `praetoriumd` runs on Windows, with the vault on
  Windows' own disk next to Obsidian. The Tauri app installs it natively: Windows first, macOS and Linux later. The
  legion's foreman, coordinator and Linux worker stay in the laptop's `legion` distro, and Windows projects keep going
  to Windows workers.
  - Why:
    - the engine is standard-library Python that passes its tests on Windows, and it isn't an agent, so the Linux
      sandbox gives it nothing;
    - a product people install should run natively where they keep their vaults;
    - Obsidian and the engine then share one disk, and nothing crosses WSL's `/mnt/c`, which is slow and passes no
      file-change events.
  - **Reaching it:**
    - Tailscale on the laptop moves from the distro to Windows, as on the desktop;
    - the engine listens on loopback and Windows' tailnet address;
    - agents in the distro and on other workers reach it by the hub's tailnet name, on port 7341 (the address
      itself belongs in the private config);
    - a Task Scheduler task starts it at boot; the laptop already signs in automatically.
  - **The vault fence moves below the agent tools.** It no longer depends on one agent CLI's hooks:
    - the `legion` Windows account is denied the vault folder in its NTFS permissions;
    - Linux agents can't see `C:` (automount is off in the distro);
    - other workers hold no copy.
    - The legion's vault guardrail hook (Task 2f) stays as a second layer, with its message pointing to `prae`.
  - **Costs:**
    - each `prae` call gains one hop, on the machine or over the tailnet: milliseconds, to be measured at 2f's gate;
    - phone SSH into the distro goes through `tailscale serve`: SSH works, mosh doesn't, as on the desktop.
  - **What this changes:**
    - the "Engine host" default this replaced (removed);
    - Task 2f's gate runs the engine on the laptop's Windows;
    - wire-legion's `docs/host-setup.md`;
    - the legion plan's hosts section (§1).

Defaults in use until the owner says otherwise:
- **UI stack:** React.

Still open:
1. **Who writes:** do roles other than `vault` get `append` and `supersede` directly, or only drafts?
2. **Migrations:** add a stable `id` to every note and block IDs to every bullet. Each is a one-time write across
   the whole vault.
3. **Editing on the desktop:** keep using Obsidian through git sync until Phase 5, or move to the hub UI as soon as
   Phase 3 lands?
4. **Manager models:** build the curator, reranker and update matcher as in `docs/research/scale-and-small-models.md`
   (taught by Claude, each shipped only when its benchmark beats the version without a model), and rule out direct
   weight editing?
5. **Instructions to the foreman:** the manager-inbox concept has a box for giving the foreman an instruction, which
   goes beyond Phase 4's "your replies". Settle it when Phase 4 is planned.
