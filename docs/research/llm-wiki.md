# Research: the LLM Wiki pattern compared with Praetorium's vault (2026-11-30)

Question: Andrej Karpathy's "LLM Wiki" (a widely used method for an LLM-maintained second brain in Obsidian):
does our design already follow it, should we switch to it, and how would we know which works better?

Short answers:
- About half of the pattern is already in the design, mostly on purpose: a schema file, a generated catalog, a
  log, a git repo of plain markdown, Obsidian as the viewer, and hybrid search once the vault is large.
- Don't switch. The pattern is built for one person reading sources they collected; Praetorium serves a fleet of
  agents that write without supervision and pay for every token they read. Two of our choices go against the
  pattern on purpose (see "Where we differ on purpose").
- Borrow four pieces: a sources layer, saving answers back as sources, a lint pass, and a current-state view
  (section 3).
- Measure the main difference (compiled pages vs bullets with supersede) with a benchmark once the retrieval
  eval exists (section 4). The pattern is popular, not measured: its author offers no benchmark, and at least one
  public report says a compiled wiki answered precise factual questions worse than plain retrieval.

## 1. The pattern
Source: the "LLM Wiki" idea file, a GitHub gist created 2026-04-04
(https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f). It is meant to be pasted into a coding agent,
which builds the details with the user.

- **Three layers.** Raw sources (articles, papers, images, data) that the LLM reads but never changes; the wiki,
  markdown pages the LLM owns entirely (summaries, entity and concept pages, comparisons, an overview); and a schema
  file (`CLAUDE.md` or `AGENTS.md`) holding the conventions and workflows, which the human and the LLM evolve
  together.
- **Two special files.** `index.md` lists every page with a one-line summary, by category, and is updated on every
  ingest; queries read it first. `log.md` is an append-only record of ingests, queries and lint passes, with a
  fixed prefix per entry so it can be grepped.
- **Ingest.** The user adds one source; the LLM reads it, discusses it with the user, writes a summary page,
  updates the index and every related entity and concept page (often 10–15 pages), flags contradictions with
  older claims, and appends to the log. One source at a time with the user involved is preferred.
- **Query.** The LLM reads the index, then the pages it needs, and answers with citations. Good answers are filed
  back into the wiki as new pages so explorations compound instead of vanishing into chat history.
- **Lint.** Periodically, the LLM health-checks the wiki: contradictions, claims superseded by newer sources,
  orphan pages, concepts without a page, missing cross-links, and gaps a web search could fill.
- **Scale.** The index alone is said to work up to about 100 sources and a few hundred pages; beyond that, a
  local hybrid search engine (BM25 plus vectors plus reranking).
- **Why it works, per the author.** Wikis die because upkeep grows faster than value; an LLM does the upkeep
  (cross-links, summaries, contradiction tracking) for almost nothing. The human curates sources and asks
  questions; the LLM does the rest.
- **Not addressed:** errors introduced by LLM rewrites, cost per ingest, staleness beyond the lint pass,
  several writers at once, and retrieval quality beyond the scale note.

## 2. How the vault design lines up

| Pattern | Praetorium and the vault today | Verdict |
|---|---|---|
| Schema file | `Schema.md` for readers, `.praetorium/schema.toml` enforced on every write | Matched, and stronger: rules are code, not prompt |
| `index.md` catalog | Generated `Home.md`, one line per note with its `summary` | Matched (the recall design already cites this pattern as the router) |
| `log.md` | Event log and version history in `.praetorium/history.db`, plus git | Matched, stronger, but not readable as a note |
| Git repo of markdown, Obsidian as viewer | Same | Matched |
| Hybrid search at scale | Bullet-level BM25 with token budgets and per-message recall; hybrid search as the `semantic` extra | Matched, and finer-grained |
| LLM rewrites pages to fold in new knowledge | Append and supersede only; a bullet is never rewritten | Differs on purpose |
| One curator working with the human | One engine, many agent writers, leases, review queue | Differs on purpose |
| Raw sources plus ingest | Nothing for outside sources. Digests track repo docs by fingerprint, but web research ends up in repo docs or is lost | Gap |
| Good answers filed back | Only when an agent or the owner records a lesson by hand, or the `vault` role harvests run records | Partial |
| Lint for meaning | Format checks only; the curator (Phase 6) is the planned answer | Gap, planned late |
| Pages that read as current understanding | A hub note collects chains of superseded bullets and gets harder to read | Gap |

### Where we differ on purpose
- **No rewriting.** Rewriting whole pages makes the vault drift: each rewrite can drop or bend a fact, and the
  loss is invisible in the next version. Append-and-supersede keeps every claim with its date and source, so a
  wrong bullet can be found and marked, and agents read small self-contained units. This is the same reason the
  legion's retro uses ADD/EDIT/RETIRE deltas instead of rewriting its playbooks.
- **Many writers, rules in code.** The pattern trusts one LLM guided by a prompt. A fleet needs leases, schema
  checks and review in code, because no prompt holds across many unsupervised runs.

## 3. What to borrow

1. **Sources.** A `Sources/` folder of `type: source` notes for an article, paper, gist or research report: a
   faithful summary plus its URL (or repo path) and date. Unlike the pattern, the note doesn't keep the full
   clipped text, so the vault stays small and shareable (owner decision 2026-11-30). A source's body is fixed once created, and the engine refuses edits to it (frontmatter
   status can still change). Bullets cite it with `Source: [[<source note>]]`, so backlinks answer "what did we learn
   from this", and lint can find sources nobody cites. Ingest is the existing write path: create the source, then
   `append` or `supersede` bullets that cite it; nothing is rewritten.
2. **Saving answers back.** A research or planning run that settles a question saves its report as a source
   (`kind: report`) and distils its lasting facts into bullets. One mechanism covers outside sources and the fleet's
   own findings.
3. **A lint pass**, earlier than the Phase 6 curator and its first stage. Code checks in the engine
   (`praetorium lint`): orphan notes, dead links, notes past the size limit, long supersede chains, bullets citing
   missing sources, sources nobody cites. A model pass on a timer proposes, as drafts for the review queue, fixes for
   contradictions between active bullets, stale claims, missing cross-links and gaps. It never writes directly. The
   owner's accept and reject decisions become training and eval data for the curator.
4. **A current-state view.** First, in code: a read option and UI view that show a note with superseded bullets
   left out, so the current picture costs no model and cannot drift. Later, optionally: a generated
   `## Current state` section, regenerated (never edited) by the lint role, where every line links the active
   bullets it summarises by block ID, and the engine refuses it if a cited block is missing or superseded. This
   part needs block IDs (the migrations decision).

Not borrowed: an LLM-maintained `index.md` (ours is generated by code), and entity and concept pages rewritten on
every ingest.

## 4. Benchmark: compiled wiki vs bullets
Run after the Phase 2 retrieval eval exists, reusing its harness and reporting (hit@1, tokens per answer).

- **Setup.** Freeze a copy of a real vault and the repo docs it digests. Build a pattern-style wiki from the same
  material with a coding agent, using the idea file as its schema. Both systems get the same model and budget.
- **Questions**, each with an expected answer:
  - precise facts (a gotcha's fix, a version, a flag);
  - synthesis (the current state of a project's setup);
  - questions spanning projects;
  - questions that should get "not in the vault".
- **Measures:**
  - correctness, scored against the expected answers by a judge model with spot checks by hand;
  - tokens read and time per answer;
  - freshness: add a source that supersedes an older fact, then ask about it;
  - drift: after N ingests, the share of the original facts each system still states correctly (the cost of
    rewriting);
  - upkeep: tokens spent per ingest and per lint pass.
- **What would change the plan.** If the compiled wiki wins on synthesis without losing on precise facts or
  drift, make the generated current-state section the default view. If it loses on drift or precise facts,
  keep bullets as the only source of truth and the current-state view in code.
