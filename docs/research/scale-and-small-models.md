# Research: search at scale, grep vs BM25 vs embeddings, and small models for curating the vault (2026-11-24)

Four questions, all looking past v1 (section 4 is the benchmark that should settle them):

1. The vault will grow for years. What does search need once keyword search (FTS5 with BM25 ranking) stops being
   enough, and is turbovec the right vector index?
2. Could a small, cheap model, taught by a frontier model, do one narrow job such as curating the vault graph and
   save tokens across the fleet?
3. Is the search grep, and is it better or faster than matching embeddings?
4. Could a small model taught by Claude also rank and trim results for the asker, and tell agents about new
   data they need?

Short answers:
- Yes to hybrid search, built as an optional extra that is turned on when the retrieval eval says so. turbovec is
  the right index for the large end. Below a few hundred thousand vectors a plain scan is enough.
- Yes to a curator, but in stages:
  1. a cheaper hosted model per role;
  2. skill files measured on that model;
  3. a fine-tuned small model only once the event log holds enough real decisions to train and test it.

  Direct weight editing is not worth it here.
- Not grep: search is BM25 over an inverted index (FTS5), ranked and token-budgeted. With embeddings it becomes
  one of two equal signals, fused by rank and weighted by the kind of query (section 3).
- Yes to a manager that ranks, trims and sends updates, built as small single-purpose models trained on
  Claude's labels (a reranker and pruner, and an update matcher). Code still decides who is told, when, and how
  much (section 5).

## 1. Search at scale

### How big the vault gets
Today's vault is about 18 notes, 16,000 words and 420 bullets. Retrieval is by bullet, so the number that matters
is how many chunks (bullets plus sections) the index holds:

| Chunks | Raw vectors, 768 dimensions, float32 | At 256 dimensions | turbovec at 4 bits, 768 dimensions | Plain scan per query |
|---|---|---|---|---|
| 10k | 31 MB | 10 MB | 4 MB | about 1 ms |
| 100k (heavy use for years) | 307 MB | 102 MB | 38 MB | about 10–30 ms |
| 1M (if run records or transcripts are indexed too) | 3.1 GB | 1 GB | 384 MB | about 100–300 ms |

The scan times are rough NumPy estimates, not measurements. The point is that only at the 1M end does compression
become necessary rather than nice to have.

### turbovec
[turbovec](https://github.com/RyanCodrai/turbovec) is a third-party Rust library with Python bindings. It
implements Google Research's TurboQuant (ICLR 2026) for vector search. MIT licence.

What fits:
- It stores vectors at 2 or 4 bits per dimension, with no training step. It searches the compressed vectors
  directly.
- `IdMapIndex` takes our own uint64 IDs. Its `remove(id)` is O(1).
- `search(..., allowlist=)` covers the "active notes only" filter.
- `sync(path)` appends changes to the index file incrementally. Only one process may sync a given file, which is
  fine because the engine is the vault's only writer.
- Recall@1 on OpenAI embeddings: 0.96–0.98 at 4 bits and 0.90–0.93 at 2 bits. For comparison, Qdrant, which ships
  its own TurboQuant, reports 4-bit within about 1–2 points of int8 scalar quantization, and 2-bit 9–24 points
  better than binary quantization at the same size.
- It is fast. The project reports 0.5–2 ms per query for 100k vectors of 1536–3072 dimensions on one thread.

What to watch:
- **It is young.** The first PyPI release was April 2026. Stars are high, but the API is still moving.
- **Corruption isn't caught.** Index files have no payload checksums, so a damaged file can load silently. The
  index must always be rebuildable from SQLite.
- **Lower dimensions lose more recall.** On 200-dimensional GloVe, recall@1 falls to 0.86 at 4 bits and 0.57 at
  2 bits. Truncated or small embeddings need exact rescoring.
- **Some constraints.** Dimensions must be a multiple of 8, and it scans every vector, so cost grows linearly. It
  only becomes a bottleneck far past the sizes above.
- **Wheels are unconfirmed for Windows.** The engine runs on the Linux hub, so this only matters for running it
  natively on Windows.

Other options considered:
- **[sqlite-vec](https://github.com/asg017/sqlite-vec):** vectors live in the same SQLite database, with metadata
  and partition columns, and float32, int8 and binary storage. It is pre-v1 ("expect breaking changes"), and
  Python's `sqlite3` must allow loading extensions.
- **A plain NumPy scan:** the simplest baseline, and enough up to roughly 100k–250k chunks.

### Design
1. **Embeddings live in SQLite.** A `vectors` table (`block_id`, `model`, `dim`, `vector`) is the source of truth.
   It is rebuilt from the files with the same model, and a model change triggers a reindex.
2. **Embedding is incremental.** Every write re-embeds only the bullets and sections it changed, on the hub, with
   a local CPU model. Candidates go to the retrieval eval:
   - EmbeddingGemma 300M, which can be cut to 512, 256 or 128 dimensions;
   - a smaller English model such as granite-embedding-small or bge-small.
3. **The vector index is pluggable.** It is a NumPy scan by default, and turbovec at 4 bits once the vault passes
   about 250k chunks or memory gets tight. Either way it returns a shortlist of about 50, which is rescored exactly
   against the stored vectors.
4. **Fusion.** BM25 and vector search each return their top 50, which are merged by weighted reciprocal rank
   fusion, with weights that depend on the kind of query (section 3). Then the existing filters (status, type,
   path) apply, followed by the token-budget packing. Bullets stay the unit, so answers stay small.
5. **Packaging.** An optional extra (`praetorium[semantic]`) holds NumPy, the embedding runtime and turbovec. Only
   the engine on the hub needs it. Direct mode and the CLI stay standard-library only and fall back to keyword
   search.
6. **When to turn it on.** Either of two conditions:
   - the retrieval eval shows word-mismatch misses;
   - the vault passes a few thousand bullets.

   A real vault's recall hook has already hit one such miss: "laptop sleep" did not find a bullet that says "Modern
   Standby".

## 2. Small models for one narrow job

### The idea
A frontier model teaches a small model one task: a "Distill" style skill, fine-tuning, or editing the weights
directly. The small model then does that task cheaply. The proposed first job is curating the vault graph.

### What curating the graph involves
| Job | Best done by |
|---|---|
| Orphans, broken links, stale notes, notes past ~250 lines, missing summaries | **Engine code.** These are rules, not judgment |
| Candidate notes for a lesson, near-duplicate bullets, link suggestions | **Embeddings** (comes with hybrid search) |
| "Is this already said?", "does it replace bullet X?", "which note and section?", writing a one-line summary | **A model**, as short structured decisions over a handful of candidates |

Once the first two rows are handled by code and embeddings, what the model has to do is small, bounded and
checkable. That is the kind of task small models can learn.

### Ways to teach a small model, cheapest first
1. **A cheaper hosted model per role.** No training at all. Legion launches every role on the same model today. A
   per-loop model setting would let the `vault` role, and a future curator, run on a small Claude model.
2. **Distill into a skill file, not into weights.** Two published examples:
   - Hugging Face's [upskill](https://huggingface.co/blog/upskill): the teacher (Claude Opus) writes a SKILL.md and
     test cases from its own trace. Each student is scored with and without the skill. One 4-bit local model went
     from 40% to 85% on the task. The gain depends on the model, though: some got no better or used more tokens.
   - [skill-distill](https://alphasignal.ai/repo/skill-distill-turns-claude-s-agent-traces-into-cheap-local-ai-playbooks):
     the same idea, run in a loop until the student matches the teacher's result three times.

   This fits legion's design already: learned rules are text, managed by the retro loop. The new part is checking
   them against the cheaper model before they ship.
3. **Distill into weights.** The usual recipe is a LoRA adapter on a 1–8B open model, trained on the teacher's
   traces. For example, AWS uses rank 64 on a 4B model. On narrow tasks the student gets close to the teacher (one
   2026 paper reports 86–94% against 50–80% for a baseline), but results depend heavily on the teacher.

   It needs a few thousand real decisions to train on, a GPU for training (rented is fine), a runtime on the hub
   (llama.cpp or Ollama), and retraining whenever the vault's conventions change.
4. **Direct weight editing** (ROME/MEMIT-style). This writes individual facts into the weights, not skills. Edits
   degrade as they pile up, can't be reviewed or superseded, and duplicate what the vault already does better.
   **Not recommended.**

### Where a curator fits
- **It is an engine feature, not an agent.** The engine decides when it runs: after writes, or on a timer.
- **It proposes and never writes.** Each decision goes into the review queue as a draft, or as a suggested
  `supersede` or link, until the curator eval shows it agrees with the teacher often enough. Accepting and
  reverting in the queue then become new labelled data.

### What has to exist first
1. **Data.** Events now carry the text of every write, and searches already carry their query and results (see
   `docs/events.md`). Legion's run records hold the lessons that went in, so each `vault` run's input and decisions
   can be replayed.
2. **A curator eval.** It needs lessons paired with the right decision (skip, append to which note and section, or
   supersede which bullet), built from past `vault` runs. It sits next to the retrieval eval.
3. **A per-loop model setting in legion** (a legion change, step 1 above).

## 3. Grep, BM25 or embeddings?

### What runs today
None of today's searches is grep:

| Searcher | How it works | Returns |
|---|---|---|
| An agent's own Grep tool (ripgrep) | Reads every file on every query and matches a pattern exactly. No index, no ranking | Every matching line or file, unranked. The agent then has to read and judge them |
| The recall hook (a per-message hook in Claude Code) | Pure-Python BM25 over bullets, plus a little title, alias and heading context. Cached index | The top 2 bullets above a fixed score threshold, or nothing |
| `prae search` | SQLite FTS5 (an inverted index) with BM25 and field weights (title and aliases > heading or summary > body), over bullets, sections or notes | The top-k units, each with breadcrumb, score and token cost, packed to `--budget` |
| Embeddings (not built) | Each chunk becomes a vector; the query is embedded and matched by cosine similarity | Top-k by meaning, even when no words are shared |

BM25 *is* "grep with top-k", done properly. Like grep it is lexical: a query term has to appear in the text. Unlike
grep it ranks:
- rare words count more than common ones (inverse document frequency);
- repeating a word helps less and less (term-frequency saturation);
- long chunks don't win just by being long.

FTS5 also keeps an inverted index, so a query reads only the posting lists for its own terms instead of scanning
every file.

### Measured on a real 18-note vault (2026-11-24, Windows, warm cache)
| Step | Time |
|---|---|
| `prae search` end to end | about 165 ms |
| of which: parsing every note | about 4 ms |
| of which: building the in-memory FTS5 index | about 7 ms |
| of which: Python starting and importing | about 150 ms |
| `rg -i -c` over the same files | about 37 ms, unranked |

The query itself takes well under a millisecond. At this size the cost is starting Python, not searching. Phase 2's
long-running engine removes that, and its persistent index removes the rebuild. Published figures agree: FTS5
queries take about 0.1–5 ms and grow with query length rather than corpus size, while grep over a 10,000-note
folder was about 400 ms against about 3 ms for FTS5.

### Embeddings, compared with BM25
- **Accuracy.** BM25 is a strong zero-shot baseline. On BEIR, trained dense retrievers often do worse than BM25 on
  out-of-domain data. Fusing the two by reciprocal rank fusion beat each alone in Google's study: 9.5% more recall
  than BM25 and 20% more than the dense model, on three out-of-domain sets.

  Embeddings win on paraphrase and synonyms. Keywords win on exact names, error strings, flags and IDs, which is
  much of what this vault holds.
- **Speed.** Embedding the query on a CPU takes about 10–100 ms, and loading the model takes seconds. A short-lived
  CLI can't keep a model loaded, so embeddings belong in the engine. The vector match is a few ms at vault scale,
  growing linearly with a plain scan (section 1). One small-corpus benchmark found that adding vectors doubled
  latency without improving ranking.
- **Freshness.** Coding agents moved from vector indexes to grep partly because indexes go stale as code changes.
  Here the engine is the only writer and re-embeds what it writes, so staleness is limited to edits made outside
  it, such as Obsidian or a git pull. The file watcher catches those.
- **Tokens.** This matters more than speed. Grep hands back unranked lines, and the agent spends tokens reading and
  judging them. Ranked bullets with a budget hand back about 100–300 tokens. In the test run, three hits came to
  about 310 tokens.

**Conclusion:** grep stays what agents use for code, not for the vault. For the vault, BM25 and embeddings fail in
opposite ways, so run both and fuse them, weighted by the kind of query. Neither replaces the other.

### How often do exact words decide a search?
It depends on who is asking:
- **People** (the recall hook, the hub's search box) ask in everyday words, so wording mismatches are common. Example:
  "laptop sleep" against a bullet that says "Modern Standby".
- **Agents** often search with what they hold: an error string, a file name, a command, a version, a task ID.
- **The bullets themselves** are full of exact names. In a real 412-bullet vault, 68% contain backticked code, a CLI
  flag, an x.y.z version or a file name, and more name tools and acronyms.

Each method fails where the other is strong:
- **Embeddings blur identifiers.** "hcom 0.7.31" and "hcom 0.7.30", or "Task 031" and "Task 013", embed almost
  the same.
- **BM25 can't bridge synonyms.** It finds nothing when the query and the bullet share no words.

The vault may also hold more prose over time (plans, research, the foreman's reports and your replies), which
would shift the balance further towards embeddings. So the weights are a setting the eval decides, not a belief.

### The combination
1. **Each chunk is embedded with its context:** note title, then section, then bullet text, the same "contextual
   chunk" the recall hook already scores.
2. **Every query runs both searches** after the filters (status, type, path). Each returns its top 50.
3. **Weighted reciprocal rank fusion.** A chunk scores `w_bm25 / (60 + rank_bm25) + w_vec / (60 + rank_vec)`.
   Being ranked by rank, not raw score, means BM25 scores and cosine similarities never have to be put on one
   scale.
4. **The weights follow the kind of query.**
   - A query with exact tokens (backticks, paths, flags, versions, error text, IDs such as `D-035` or `Task 031`)
     leans on BM25.
   - A plain-language query leans on embeddings.
   - The split starts even and is tuned on the eval, by kind of query.
5. **Deciding when nothing matches** can't use fused scores, because ranks always exist. The best chunk has to
   clear an absolute bar: cosine similarity at least τ_vec, or BM25 at least τ_bm25. Both bars are set from the
   eval's "should return nothing" queries. This keeps the recall hook's rule of attaching nothing when nothing
   fits.
6. **An optional reranker.** A small cross-encoder rescores the fused top 20. It is usually the most accurate
   step, but costs roughly 50–200 ms on a CPU. It goes in only if the benchmark shows it pays for itself.

## 4. Benchmark plan (to run before choosing)
Build it on the retrieval eval, which today has 18 queries with known hits and 5 that should return nothing. Grow
it from real `search` events and recall-hook logs. Report results separately for three kinds of query:
- plain-language questions;
- paraphrases of real bullets, written so they share few of the bullet's words;
- exact-token queries (error strings, file names, versions, IDs).

The recall hook logs only what it attached. Logging every message's best score, including those with nothing
attached, would show how often keyword search misses today.

| Compare | Measures |
|---|---|
| ripgrep plus an agent reading the results | Tokens to the right answer, misses |
| BM25 (FTS5, today's weights) | hit@1, hit@5, false attaches, tokens per answer, p50/p95 latency |
| Embeddings alone, for each candidate model and size (256, 512 or 768 dimensions) | Same, plus index size and time to embed the vault |
| BM25 + embeddings (weighted reciprocal rank fusion, with and without a reranker) | Same, plus the best weights for each kind of query |
| Vector index: plain scan, turbovec at 4 and 2 bits with rescoring, sqlite-vec (float32 and int8) | Recall against the exact scan, latency and memory at 10k, 100k and 1M chunks (synthetic copies of real bullets) |
| Curator: hosted small model, the same model with a skill file, a fine-tuned small model | Agreement with the teacher's decisions on past `vault` runs, tokens or cost per decision |
| Serving (section 5): fused search alone; plus an off-the-shelf reranker; plus a reranker and pruner trained on Claude's labels; plus a small chat model with a skill file; plus Claude Haiku | hit@1, nDCG@5, tokens served, whether the served text holds what the asker needed (judged by Claude), latency |
| Updates (section 5): none; rules only; embedding threshold; a trained matcher; Claude Haiku | Precision and recall of updates against Claude's labels, updates per agent-hour, tokens added |

Run it once now as a baseline, and again whenever a trigger in section 1 fires.

## 5. A manager that serves results and updates agents
The idea: a lightweight model, taught by Claude, sitting in the engine. It would:
1. sort the search results and decide what to hand the asker;
2. tell agents, including waiting ones, about new data they need.

### Short answer
Both are good ideas, and teaching a small model from Claude's judgments is a proven way to build the first one. Two
things change, though:
- **It's several small models, not one manager agent.** Each has one job and the engine calls it.
- **The control flow stays in code:** who gets told, when, and how much.

### 1. Sorting and serving results
This job already has a name: reranking, plus context pruning (keeping only the sentences that matter). There is
good evidence that small models learn it from a big teacher:
- **RankZephyr** (7B) was trained on GPT-4's rankings and beat its teacher on standard benchmarks.
- **LiT5** passed that ranking skill on to models as small as 220M parameters, and they stayed competitive.
- **Provence** prunes retrieved text sentence by sentence. It was trained on labels from an 8B model and runs as
  part of the reranker, at almost no extra cost. Its authors report a negligible drop in answer quality.

The student should be a small **reranking model** (about 100M–600M parameters) that scores and trims, not a chat
model that writes an answer:
- **It's faster.** One benchmark had a 0.3B reranking model at about 130 ms against about 830 ms for a 0.6B
  chat-style model on the same GPU. On a CPU the gap matters more.
- **It can't invent text.** It only picks and trims real bullets, so provenance (note, section, block ID) survives.
- **Training it is the "distill" step.** Claude labels (query, bullet) pairs from real searches as relevant or
  not, and marks which sentences matter. That trains the student, and the eval decides whether it ships.

"Serving the asker" also means knowing who is asking. The query can carry the agent's role and task, as an
instruction to the reranker, for example "the asker is the build role, fixing a failing Windows test". Remembering
what the session has already seen, so it isn't repeated, stays in code.

### 2. Updating agents that need new data
This splits into two halves.

**The mechanics are code**, and most of them are already planned for Phase 2:
- the wait queue on leases, which hands the lease to the next agent when it is released;
- a "changed since you read it" check on every read and write, which uses note hashes.

**Deciding relevance is the model's half.** When a bullet is written, which running agents should hear about it?
It's the same matcher as serving, run the other way round. The new bullet is the query, and each active session's
task is a candidate; Claude's labels train it.

Guardrails, all in code:
- **Pull before push.** By default an update rides along with the agent's next `prae` call, as a short "1 update
  since your last call" header with the bullet. It is pushed as a message (hcom) only for blocking cases, such as a
  lease the agent waits on being freed, or a change to a note it holds open.
- **Caps and a bar.** At most a few updates per agent per hour, each above a relevance bar, and never the same one
  twice. Irrelevant context lowers model accuracy (Shi et al., ICML 2023), so an update costs something even when
  it is ignored. This is why the recall hook attaches at most 2 bullets.
- **The agent decides what to do with an update.** Blackboard-style systems, where agents pick what is relevant
  from a shared board, beat coordinator-routed ones in recent work (13–57% better end-to-end in one study). So an
  update informs the agent; it never redirects it.

How much this is worth grows with how many agents run in parallel. Each legion agent is fresh and lives for one
task, so updates matter most when a new gotcha lands while another task is in flight.

### What it needs first
- Search events should record the **block IDs and ranks** of the results, and the engine should log what the agent
  opened or wrote next. That is free feedback for training the reranker. Planned for Phase 2's event schema.
- Each session needs a **short task description**, so it can be matched against. Legion could pass one at launch,
  as `PRAETORIUM_TASK` next to `PRAETORIUM_SESSION`.
- Claude-labelled sets for both jobs, kept next to the retrieval eval.

### How this changes section 2
The curator, the reranker and pruner, and the update matcher together make up the "manager". They share the same
training loop, with Claude as the teacher, and the same rule: they propose or rank, and code decides.

## Sources
- [turbovec on GitHub](https://github.com/RyanCodrai/turbovec), its
  [README](https://raw.githubusercontent.com/RyanCodrai/turbovec/main/README.md) and
  [API docs](https://raw.githubusercontent.com/RyanCodrai/turbovec/main/docs/api.md)
- [Google Research: TurboQuant](https://research.google/blog/turboquant-redefining-ai-efficiency-with-extreme-compression/)
- [Qdrant: TurboQuant quantization](https://qdrant.tech/articles/turboquant-quantization/)
- [sqlite-vec](https://github.com/asg017/sqlite-vec)
- [Embedding model comparisons, 2026](https://mixpeek.com/curated-lists/best-self-hosted-embedding-models)
- [Hugging Face: upskill](https://huggingface.co/blog/upskill)
- [skill-distill summary](https://alphasignal.ai/repo/skill-distill-turns-claude-s-agent-traces-into-cheap-local-ai-playbooks)
- [Agentic knowledge distillation (arXiv 2602.10869)](https://arxiv.org/abs/2602.10869)
- [Distilling LLM agents into small models with tools (arXiv 2505.17612)](https://arxiv.org/abs/2505.17612)
- [AWS: agents with knowledge distillation](https://aws.amazon.com/blogs/machine-learning/build-efficient-agents-with-knowledge-distillation-on-amazon-sagemaker-ai/)
- [Harness-aware distillation (arXiv 2610.02858)](https://arxiv.org/abs/2610.02858)
- [Survey of agent distillation (arXiv 2609.36630)](https://arxiv.org/abs/2609.36630)
- [BEIR / hybrid retrieval with RRF (arXiv 2201.10582)](https://arxiv.org/abs/2201.10582)
- [Elastic: benchmarking passage retrieval](https://www.elastic.co/search-labs/blog/improving-information-retrieval-elastic-stack-benchmarking-passage-retrieval)
- [SQLite is Enough: lexical, semantic and hybrid search (arXiv 2608.24060)](https://arxiv.org/pdf/2608.24060)
- [gnosis-mcp benchmarks](https://raw.githubusercontent.com/nicholasglazer/gnosis-mcp/main/docs/benchmarks.md)
- [FTS5 vs vector search latency](https://docs.bswen.com/blog/2026-03-17-fts5-vs-vector-search)
- [How FTS5 works (inverted index, BM25)](https://dev.to/vahid_aghajani_60ce9dbec9/sqlite-fts5-how-full-text-search-actually-works-inverted-index-bm25-2kl8)
- [Why coding agents don't use RAG for code](https://labuladong.online/en/interview/agent/coding-agent-rag/)
- [Agent retrieval is a cost-curve problem](https://dev.to/harrisonsec/agent-retrieval-is-a-cost-curve-problem-why-claude-code-doesnt-use-rag-5c6m)
- [RankZephyr (arXiv 2312.02724)](https://arxiv.org/abs/2312.02724)
- [Distilling LLMs into cross-encoders for re-ranking (arXiv 2405.07920)](https://arxiv.org/html/2405.07920v1)
- [LiT5](https://manveertamber.github.io/assets/pdf/LiT5.pdf)
- [Provence: context pruning for RAG (arXiv 2501.16214)](https://arxiv.org/abs/2501.16214)
- [Qwen3-Reranker 0.6B](https://superlinked.com/models/qwen-qwen3-reranker-0-6b)
- [MemReranker (arXiv 2605.06132)](https://arxiv.org/pdf/2605.06132)
- [LLMs can be easily distracted by irrelevant context (Shi et al., ICML 2023)](https://arxiv.org/abs/2302.00093)
- [Blackboard LLM multi-agent system (arXiv 2507.01701)](https://arxiv.org/abs/2507.01701)
- [Blackboard system for information discovery (arXiv 2510.01285)](https://arxiv.org/abs/2510.01285)
