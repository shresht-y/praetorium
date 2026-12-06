# Phase 2a audit: parser, index, links, query and search

Date: 2026-11-25. Scope: the Phase 2a commit `4752ebf` on `phase-2-engine`, focused on
`src/praetorium/{parse,links,index,query,search,store,cli,vault}.py` and their tests. Every `file:line` refers to
`4752ebf`.

Slice 2b (`ba3fe1f`, the branch tip) landed while the audit ran, and changed `store.py`, `search.py`, `query.py`
and `events.py`. Each finding in code that 2b touched ends with a **Branch tip** line. None of the findings is
fixed at the tip. 2b adds three more `self.index.refresh()` calls inside the write lock (`store.py:402`, `462` and
`483` at the tip), which widens H5.

**Method.** Read every focus file and test. Ran the quality gate without writing to the repo (pytest with
`--basetemp` outside the repo and `-p no:cacheprovider`, ruff `--no-cache`, mypy with an outside cache dir):
**93 passed, ruff clean, mypy clean.**

Each CONFIRMED finding was reproduced with a script against a fresh copy of `tests/fixtures/vault` in a temp
folder. The scripts (`repro.py`, `repro2.py`, `bench.py`) are kept outside the repo. The reproductions were run on
detached worktrees of both `4752ebf` and `ba3fe1f`, outside the repo, and gave identical results on both.
Scale numbers come from a synthetic vault of 20,001 notes (10 bullets, 5 to 6 links and frontmatter each) on
this Windows 11 machine. Obsidian's search rules were checked against its help page (obsidian.md/help/Plugins/Search).

**Summary.** 31 findings: **6 high, 12 medium, 13 low**. The efficiency findings E1-E8 each carry their own
severity. 25 are CONFIRMED by a reproduction or a measurement, and 6 are SUSPECTED.

The most important is a single root cause. Rows in the FTS5 tables can only be found by note through
`WHERE path = ?`, and `path` is an UNINDEXED column, so every such statement scans the whole table: about 45 ms at
20k notes. That makes:
- the first build **quadratic** (H1): 1k notes take 5 s, 4k take 48 s, and 20k did not finish in 10 minutes;
- every edited note cost about 100 ms to refresh;
- a regex-only search take about **15 minutes** at 20k notes (E5).

It also combines badly with H5: the build runs inside the vault write lock, which other writers break after 60 s.

Fix first, in this order:
1. H1 and E5: make FTS rows addressable by note. This is one change and removes the worst costs.
2. H5: refresh outside the lock, and only ever release your own lock.
3. H4: never delete the database on `OperationalError`.
4. H2 and H3: check `PRAGMA data_version` on every read, and make `rebuild()` atomic.

All four should land before 2d's server is built on the index.

Severity: **High** = wrong results, lost data or unusable at the target scale; **Medium** = wrong results in
plausible cases, or a large avoidable cost; **Low** = edge cases, maintainability, rule breaches.

---

## High

### H1. First build and bulk refresh are quadratic (FTS5 deletes scan the whole table). CONFIRMED
`index.py:248-252` (`_delete`), called from `refresh()` at `index.py:234` for every stale note.

- **What goes wrong.** `DELETE FROM bullet|section|note WHERE path = ?` cannot use an index: `path` is an
  UNINDEXED FTS5 column, so each statement scans every row of the table. `refresh()` calls `_delete` before every
  `_insert`, including for notes the index has never seen. On a first build, note *k* scans the rows of the *k-1*
  notes before it: O(N²).
- **Evidence** (synthetic vault, first `open_index`):

  | notes | as written | with `_delete` skipped for notes not yet in `meta` |
  |---:|---:|---:|
  | 1,000 | 5.2 s | 1.5 s |
  | 2,000 | 15.0 s | 3.7 s |
  | 4,000 | 48.4 s | 9.7 s |
  | 20,000 | did not finish in 10 min (WAL at 150 MB, no commit yet); about 20 min extrapolated | 67 s |

  The same scan is paid on every edit: see the "edit 200 notes" row in the scale table below. PLAN.md promises a
  rebuild "in well under a second at today's size"; that holds only for small vaults.
- **Fix.**
  1. Now, one line: skip `_delete`'s FTS statements when `path not in self.meta` (the "with fix" column).
  2. Properly: make unit rows addressable by note. Either give each note a contiguous rowid range (store
     `first_rowid` and `n_units` per table in `notes`, delete with `WHERE rowid BETWEEN ? AND ?`, which uses the
     rowid B-tree), or switch to external-content FTS5 tables backed by ordinary `bullets`/`sections` tables with
     an index on `path`, deleting through FTS5's `'delete'` command. Either makes a note's delete cost proportional
     to its own rows. Rough work: half a day, plus a `LAYOUT` bump.
  3. Even with the fix the build is about 3.3 ms per note and slightly super-linear. Worth profiling once (parse
     versus FTS segment merges; `INSERT … VALUES` via `executemany` per table is already fine).
- Add a test that times or counts statements for building N notes, so this cannot come back.

### H2. A long-lived index serves stale `meta` and parse caches after another process commits. CONFIRMED
`index.py:325-341` (`note`), `search.py:84-97`, and the `meta` dict generally; only `refresh()` checks the generation.

**Branch tip (`ba3fe1f`):** still applies, reproduced (`IndexError` from the same search). The loop is now at `search.py:96`.

- **What goes wrong.** FTS rows are read live from SQLite, but `meta` and the parse cache only update in
  `refresh()`. When another process commits between refreshes (the engine refreshes on a timer; the HTTP server in
  2d will be long-lived), `search` pairs a *new* FTS row index with an *old* cached parse.
- **Evidence.** Process A reads `Knowledge/SQLite.md` (cached). Process B adds three bullets to it and refreshes.
  A runs `search(a, "zebrafish")` without refreshing:
  `IndexError: list index out of range` at `search.py:94` (`_hit(index.note(path), …)` with `idx` past the old
  parse's blocks). With other edits it returns the wrong block instead of crashing.
- **Fix.** Check for other writers at the start of every public read, not only in `refresh()`.
  `PRAGMA data_version` is built for this: one cheap call that changes whenever another connection commits. When
  it moves, reload `meta` (ideally only for the changed paths: see M9). Also make `note()` read
  `SELECT hash, text` and key the cache by the hash from the database, so a parse can never disagree with the rows
  read in the same snapshot. Better still for the server: run each request inside one read transaction
  (`BEGIN` … `COMMIT`) so FTS rows, link rows and note text come from one snapshot.

### H3. `rebuild()` racing another process's `refresh()` leaves the index permanently empty. CONFIRMED
`index.py:315-322` (`rebuild`), with the skip at `index.py:231-233`.

- **What goes wrong.** `rebuild()` deletes every row and commits **without bumping `generation`**, then calls
  `refresh()` in a second transaction. If another process takes the write lock in between, it sees an unchanged
  generation, keeps its old `meta`, finds every file "stale" (the `files` table is empty), and skips every note
  because `old.hash == note.hash`. It writes all `files` rows but no `notes` or FTS rows, and commits. The first
  process then reloads an empty `meta`, finds every file up to date, and returns.
- **Evidence.** Replaying that interleaving: `b.refresh() -> []`, `a.refresh() -> []`, then `notes` has 0 rows and
  `files` 4; a new process sees 0 notes and `search("sqlite")` returns nothing. It stays empty until each file
  changes again.
- **Fix.** Do the wipe and the re-index in one `BEGIN IMMEDIATE` transaction, and bump `generation` in it. More
  generally, the hash skip trusts in-memory `meta` as a mirror of the database; that is only true if *every*
  mutation bumps `generation`. Add an assertion-style test: any method that writes must bump it. `rebuild()` has no
  test today.

### H4. A busy or briefly unreadable index is treated as corrupt and deleted. CONFIRMED
`index.py:106-117` (`_connect`).

- **What goes wrong.** `except sqlite3.DatabaseError` also catches `sqlite3.OperationalError` (its subclass):
  "database is locked", "disk I/O error", "unable to open database file". The handler then removes `index.db`,
  `-wal` and `-shm`. On Windows the removal fails while others hold the file (and `open_index` falls back to a
  full in-memory index). On Linux, where the engine host runs, the unlink **succeeds**: processes that have the
  file open keep writing to an orphaned inode, new processes create a fresh file, and deleting a live `-wal` can
  lose committed transactions.
- **Evidence.** One connection holds `BEGIN EXCLUSIVE` (with `locking_mode = EXCLUSIVE`) on a healthy index;
  `open_index` with a short busy timeout prints
  `open_index fell back to: :memory: | os.remove called on: ['index.db']`.
- **Fix.** Delete only on real corruption: `exc.sqlite_errorname in {"SQLITE_NOTADB", "SQLITE_CORRUPT"}`
  (available on Python 3.11+), and re-raise anything else. Consider `PRAGMA quick_check` before deciding a file
  is damaged. Test it with a locked database.

### H5. The write lock can be held by two writers at once. CONFIRMED (the mechanism; triggering needs a hold over 60 s)
`store.py:44-76` (`vault_lock`), with `store.py:148-151` refreshing the index inside the lock.

**Branch tip (`ba3fe1f`):** still applies, reproduced. The lock is at `store.py:45-76`, and `_locked_note` refreshes inside it at `store.py:167-168`, with more refreshes under the lock at `402`, `462` and `483`.

- **What goes wrong.**
  1. A lock older than `LOCK_STALE_S` (60 s) is broken by renaming it away, judged by file mtime only, even if
     its holder is alive and working.
  2. The original holder's `finally` then unlinks `write.lock` unconditionally, which is now the *new* holder's
     lock, so a third writer gets in while the second is still inside.
  3. Holds over 60 s are realistic: `_locked_note` calls `self.index.refresh()` under the lock, and the first
     refresh of a large vault takes minutes (H1; 67 s for 20k notes even with the quick fix), as does a large
     `git pull`.
- **Evidence.** A enters; B enters with `stale=-1` (what any writer does after 60 s); A exits; the lock file is
  gone (`lock file exists: False`) and C enters while B is still inside. Two writers on the same note can then lose
  a bullet: both read, A writes, B writes over A.
- **Fix.**
  - Refresh the index *before* taking the lock. Only the forced single-note refresh needs to run inside.
  - In `finally`, delete the lock only if it still holds this writer's token (write a UUID into it and compare).
  - Better, use an OS lock that dies with its process and needs no staleness guess: `msvcrt.locking` on Windows,
    `fcntl.flock` on POSIX, on a file that is never deleted. Both are in the standard library.
  - Add a test with two writers and a slow holder.

---

## Medium

### M1. `refresh()` scans before taking the write lock, so a stale listing deletes notes another process just indexed. CONFIRMED
`index.py:201-209`.

- **What goes wrong.** `scan()` runs before `BEGIN IMMEDIATE`. If another process adds a note and commits in
  between, the first process (after reloading `meta` for the new generation) sees a row in `files` that its old
  listing lacks, and deletes the note.
- **Evidence.** A scans; `New.md` is created and B indexes it; A refreshes with its old listing:
  `a.refresh() -> ['New.md']`, after which the index has no `New.md` and `search("quokkas")` finds nothing. It heals
  at the next refresh, but until then backlinks and search miss the note, and the delete-and-re-add triggers two
  full `_relink` passes (see E1). Similarly, a file changed between the scan and the read gets its *old* mtime
  stored with its *new* content, costing an extra re-read later.
- **Fix.** After acquiring the lock, if the generation (or `PRAGMA data_version`) changed since the scan, scan
  again. That keeps the slow walk outside the lock in the common case.

### M2. A failed read still records the file's new mtime, so the note never refreshes. CONFIRMED
`index.py:221-229`.

- **What goes wrong.** The `files` row is written *before* the file is read. If `read_text` raises (on Windows, a
  sharing violation from an editor, sync client or antivirus scanner), the loop `continue`s. The new mtime is then
  stored, so later refreshes consider the file current and the index keeps the old text indefinitely.
- **Evidence.** Edit `Home.md`, make `read_text` raise `PermissionError` once: `refresh() -> []`, the next
  `refresh() -> []`, and the indexed text never contains the edit.
- **Fix.** Write the `files` row only after a successful read (and keep the old row on failure), so the next
  refresh retries.

### M3. Racing layout upgrades make one process fall back to a full in-memory index. CONFIRMED (interleaving replayed)
`index.py:118-135`.

- **What goes wrong.** The layout is read before any lock, the drop runs in one transaction, and
  `executescript(TABLES)` runs in another, with `CREATE TABLE` lacking `IF NOT EXISTS`. Two processes starting
  after a `LAYOUT` bump (a fleet restarting after an upgrade) can interleave so that the second fails with
  `OperationalError: table meta already exists`. `open_index` then silently builds an in-memory index: a full
  parse of the vault, per command.
- **Fix.** In one `BEGIN IMMEDIATE`: re-read the layout (another process may have finished the upgrade), drop,
  create, write the layout, commit. FTS5 `CREATE VIRTUAL TABLE` works inside a transaction.

### M4. `OR` binds the opposite way from Obsidian. CONFIRMED against Obsidian's help page
`query.py:6-7`, `query.py:164-188`; `docs/cli.md:35-36`.

**Branch tip (`ba3fe1f`):** still applies, reproduced. The new `agent:` filter doesn't change the parser.

- **What goes wrong.** Obsidian's search help gives `meeting work OR meetup personal` as returning "work meetings
  and personal meetups", i.e. `(meeting work) OR (meetup personal)`: implicit AND binds tighter than `OR`.
  Praetorium parses it as `meeting, personal, (work OR meetup)`
  (`soft: [meeting, personal]  hard: [Or(work, meetup)]`). The module and docs call the grammar "Obsidian's search
  grammar".
- **Fix.** Decide deliberately. Either follow Obsidian (an `or_expr` of `and_expr`s, with the soft-ranking rule
  applied per branch), or keep the current rule and state in `docs/cli.md` that it **differs** from Obsidian, so
  humans and agents who know Obsidian aren't surprised. The top-level "soft words" rule is already a documented
  divergence (Obsidian ANDs all words); say both in one place.

### M5. A single word in parentheses stays soft. CONFIRMED
`query.py:221-223`, `query.py:301`.

**Branch tip (`ba3fe1f`):** still applies, reproduced (`query.py:228`).

- **What goes wrong.** `primary()` unwraps a one-element group into the bare `Term`, so at the top level it
  becomes a soft (ranking-only) word. The docs say "Inside parentheses or an `OR`, words must match".
- **Evidence.** `parse_query("sqlite (zebrafish)")` gives `soft: [sqlite, zebrafish]`, `hard: []`. The search
  returns 6 results, none containing "zebrafish".
- **Fix.** Unwrap single-element groups only when not at the top level, or keep the `And` wrapper (it already
  evaluates correctly as a hard node). Add the case to `test_query.py`.

### M6. Scope groups strip punctuation from phrases, so many literal searches can't match. CONFIRMED
`query.py:224-225` and `query.py:276-282`, used inside `line:/block:/section:` groups; `_eval_text` at `query.py:397-398`.

**Branch tip (`ba3fe1f`):** still applies, reproduced (`_words` at `query.py:281`).

- **What goes wrong.** Inside a scope, words are matched as substrings of the raw text. But inside a scope
  *group*, quoted phrases and hyphenated words still go through `_words`, which keeps only `\w+` runs and joins
  them with spaces.
- **Evidence.**
  - `line:"busy_timeout = 5000"` finds line 18, but `line:("busy_timeout = 5000")` finds nothing: it looks for
    `busy_timeout 5000`.
  - Likewise `line:(busy-timeout)` looks for `busy timeout` and can't match the text `busy-timeout`.
  - Stopwords are also dropped inside scopes: `line:(the)` is an "Empty parentheses" error.
- **Fix.** Give the parser a "scope" mode in which bare words and quoted text become lower-cased raw substrings,
  with no tokenising and no stopwords.

### M7. `supersede` appends the marker after a block ID, which destroys the ID. CONFIRMED
`store.py:247-250`.

**Branch tip (`ba3fe1f`):** still applies, reproduced (`store.py:309`).

- **What goes wrong.** The marker is appended at the end of the bullet's first line. When that line ends with
  `^block-id`, the ID is no longer at the end of the block, so Obsidian and `Note.block()` stop finding it, and
  every `[[Note#^id]]` link to the bullet breaks.
- **Evidence.** Superseding the fixture bullet `… smaller is better. ^b-bm25` produces
  `… smaller is better. ^b-bm25 **Superseded 2026-11-25:** use rank instead`, and `note.block("b-bm25")` is `None`.
- **Fix.** If `BLOCK_ID` matches the line (or the block's last line, for multi-line bullets), insert the marker
  before the match. Add the fixture case to `test_store.py`.

### M8. A UTF-8 byte-order mark hides the whole frontmatter. CONFIRMED
`parse.py:206-210`; `vault.py:27-29` reads with `utf-8`, not `utf-8-sig`.

- **What goes wrong.** A file starting with `﻿---` has no frontmatter as far as the parser is concerned
  (`fm: {}`, `fm_close: -1`).
  - Its `status: archived` is ignored, so it is searched as active.
  - Its type, tags and aliases vanish.
  - `append` can't bump `updated`, and `_new_section` refuses for a typeless note.
  - Windows PowerShell 5.1's `Out-File` and `Set-Content -Encoding utf8` write a BOM by default, so agents on
    Windows will produce such files.
- **Fix.** In `_parse_frontmatter`, compare `lines[0].lstrip("﻿")`. Keep the BOM in `lines` so writes stay
  byte-exact. Add a fixture note with a BOM.

### M9. Link-resolution expectations have not been checked in Obsidian. SUSPECTED
`links.py:25-62`; `tests/test_links.py:69-91`.

- **What goes wrong.** The test comment cites "Obsidian 1.13's resolution rules (docs/research and PLAN.md)", but
  `docs/research/` has nothing on resolution, and PLAN.md's "fixture set … resolved by hand in Obsidian" doesn't
  exist yet. Obsidian's help page on internal links doesn't document tie-breaking either. Cases I would not trust
  without checking:
  - `("SQLite", "Home.md") -> "Projects/SQLite.md"`. The tie-break is by **character length**
    (`Projects/SQLite.md` is one character shorter than `Knowledge/SQLite.md`). If Obsidian ranks by folder depth
    or alphabetically for equal depth, the answer is `Knowledge/SQLite.md`.
  - `("sub/Deep", "Projects/app/Notes.md")`. `links.py` step 2 resolves *any* path relative to the source folder,
    not only `./` and `../`. Obsidian resolves non-dotted paths from the vault root and then by suffix match, as
    far as I know. The fixture can't tell the two apart (both give the same answer); add a case where they differ,
    e.g. both `Projects/app/sub/Deep.md` and `X/sub/Deep.md`.
  - Minor: `rel.startswith("..")` (`links.py:52`) also rejects a real file named `..notes.md`.
- **Fix.** Open a vault holding the resolver fixture's files in Obsidian, run
  `app.metadataCache.getFirstLinkpathDest("SQLite", "Home.md")?.path` (and so on) in the developer console for
  each case, and commit the outputs as the expected values. That is the compatibility fixture PLAN.md's risk
  table relies on.

---

## Efficiency at scale

Measured on the 20,001-note synthetic vault (220,202 bullet rows, 106,668 links), with H1's quick fix applied so
the build could finish. The synthetic text draws on a 30-word vocabulary, so any one word appears in about a
third of all bullets. Search timings are therefore pessimistic. The structural costs (scans, relinks, start-up)
are not affected by this.

| Operation | Time |
|---|---:|
| First build (with H1's quick fix; without it, about 20 min) | 67.0 s |
| CLI start: `VaultIndex()` (connect + `_load_meta`) | 96 ms |
| `scan()` (`os.walk` + `os.stat`) / the same with `os.scandir` + `DirEntry.stat()` | 267 ms / 139 ms |
| No-op `refresh()` | 279 ms |
| `refresh()` after editing 1 note | 373 ms |
| `refresh()` after adding 1 note (full `_relink`) | 617 ms |
| `refresh()` after editing 200 notes (a `git pull`) | 20.3 s (about 100 ms per note) |
| One `… FROM bullet WHERE path = ?` (UNINDEXED column) | 41-51 ms |
| `resolve("Topic 777")` | 7.7 ms |
| search `sqlite wal` | 274 ms |
| search `2026 wal` (word in every bullet) | 529 ms |
| search `sqlite (wal OR busy)` | 433 ms |
| search `sqlite type:nope` (no result passes) | 352 ms |
| search `/quokka/` (regex only) | stopped after 15 min; about 20k × 45 ms |
| `neighbors("Hub.md")`, linked from 6,667 notes | 21 ms, 6,667 items |
| `unlinked_mentions("Hub.md")` | 895 ms, 0 results |

### E1 (Medium). `_relink` re-resolves every link in the vault whenever any path is added, removed or renamed. CONFIRMED
`index.py:310-313`, triggered at `index.py:237-238`.

- **Cost.** Every link row is loaded and resolved in Python: about 250 ms per added note at 107k links (617 ms
  versus 373 ms for an edit). Agents creating notes (2b's `create`, `draft`,
  `rename`) pay this on every write.
- **Fix.**
  - Add a `name` column to `links`: the lower-cased last path segment of the target, normalised to end in `.md`
    when it has no extension. Index it.
  - When paths are added or removed, re-resolve only links whose `name` matches the basenames of those paths,
    plus links whose `dest` was a removed path (`links_dest` already indexes that).
  - The cost becomes proportional to the links that could change, usually a handful.
- `Resolver(on_disk)` (a sort of all paths) is rebuilt on every changed refresh too. It is cheap next to `_relink`,
  but in the engine it should be kept and updated incrementally.

### E2 (Low). Every CLI command pays O(N) start-up: load all `meta`, walk and stat every file, load the `files` table. CONFIRMED
`index.py:150-154`, `index.py:171-188`, `index.py:207`.

- **What it costs.** About 0.4 s per command at 20k notes (96 ms to load `meta`, then a 279 ms no-op refresh).
  This is inherent to stat-based direct mode, and the engine's file watcher will replace it. Until then:
- **Fixes.**
  - Use `os.scandir` recursively with `DirEntry.stat()`. On Windows the directory listing already carries mtime and
    size, so it saves one syscall per file; measured about 2× faster.
  - Load `meta` lazily, or keep only the columns filters need.
  - Store `fm` as JSON already parsed per key in a side table if filters move to SQL (E4).

### E3 (Medium). Term checks materialise each term's full posting list. CONFIRMED (about 255 ms added: `2026 wal` takes 529 ms versus 274 ms for `sqlite wal`)
`search.py:74-81`, `query.py:343-347`.

**Branch tip (`ba3fe1f`):** still applies (`has_term` at `search.py:86`).

- **What goes wrong.** `has_term` runs `SELECT path, idx FROM <unit> WHERE <unit> MATCH term` once per term per
  query and builds a Python set of every matching unit. The soft check calls it even when there are no hard terms,
  where it is redundant, because every candidate already contains a soft or group term. A query whose first word is
  common (`2026` starts every bullet) builds a set of about 200k tuples.
- **Fix.**
  - Translate the boolean term structure (top-level soft terms as `(a OR b)`, `AND` hard groups, `NOT`) into the
    FTS5 MATCH expression itself. FTS5 supports `AND`, `OR`, `NOT` and parentheses. Then candidates already satisfy
    the term logic, and Python only checks filters, regexes and scopes.
  - Short of that, skip the soft check when `hard` contains no terms, and check membership only for the
    candidate's rowid (`… MATCH ? AND rowid = ?`).

### E4 (Medium). Note filters run in Python after BM25 has ranked every match. CONFIRMED (352 ms to return nothing)
`search.py:84-97`, `search.py:100-112`.

**Branch tip (`ba3fe1f`):** still applies (`search.py:96`). The new `agent:` filter is also checked only after ranking.

- **What goes wrong.** A selective filter with a common word (`sqlite type:nope`, `wal path:Projects/x`) makes
  FTS5 score and sort every match. Python then rejects them one by one; when nothing passes, that is the whole
  match set.
- **Fix.** Compute the allowed paths from `meta` first (O(N) in memory, but cheap), then either add
  `AND path IN (SELECT path FROM allowed)` using a temp table, or stop after the first `limit` accepted hits, as
  today. For the default status rule this matters too: most of a mature vault may be archived.

### E5 (High). A query with only a regex or scope takes about 15 minutes at 20k notes. CONFIRMED
`search.py:113-118`.

**Branch tip (`ba3fe1f`):** still applies (the per-note query is at `search.py:129`).

- **What goes wrong.** `_candidates` runs `SELECT idx, superseded FROM <unit> WHERE path = ?` once per note.
  That is H1's full-table scan, about 45 ms each, so about 15 minutes for 20k notes. The run was stopped after
  15 minutes without finishing. On top of that, `index.note()` parses each candidate note, and the parse cache
  holds only 256 entries, so a full scan thrashes it. Any `/regex/`, `line:(…)` or `-word`-only query pays this
  whenever few units match, and a regex that matches nothing scans and parses the whole vault.
- **Fix.**
  - H1's addressing fix (rowid ranges or a regular table indexed by `path`) removes the per-note scan.
  - Better, read all candidate units in one pass: `SELECT path, idx, superseded FROM <unit>`, ordered in Python. Pre-filter on `notes.text`: run the regex (or the scope's literal substrings) over the stored text
  column, through a Python loop over `SELECT path, text` or a registered `REGEXP` function. Parse only the notes
  that pass.

### E6 (Low). `VaultIndex.resolve` scans all metadata four times, eagerly. CONFIRMED
`index.py:343-358`.

- **What goes wrong.** It takes 7.7 ms per call at 20k notes: fine for the CLI, wasteful for a server. All four tiers are built as full lists before the first one is checked, and `m.title` and
  `prop_list("aliases")` are recomputed for each note. The `notes_id` SQL index exists but is unused.
- **Fix.** Build dictionaries (id, path, title and alias, each lower-cased, mapping to a list of paths) when
  loading `meta`, and evaluate the tiers lazily. This makes resolve O(1), which matters for the server.

### E7 (Low). `neighbors` has no cap and a quadratic corner. Unbounded output CONFIRMED; the quadratic case is SUSPECTED
`index.py:403-447`.

- **What goes wrong.**
  - At 20k notes it is fast (21 ms), but it returned **6,667 items** for a hub at `--hops 1`, which is far too
    much for an agent's context.
  - Each repeated edge at the same depth scans the whole `out` list to upgrade the direction to "both":
    O(repeated edges × results). The synthetic vault had few repeats, so this didn't show.
  - There is one SQL query per frontier node, so `--hops 2` from a hub runs thousands of queries.
- **Fix.**
  - Keep a `dict` from path to item.
  - Batch the frontier: `WHERE src IN (…)` and `WHERE dest IN (…)`.
  - Add `--limit`.
  - Note that "both" at hop 2 currently means "reached outbound from one frontier note and inbound to another",
    which is not a meaningful relation. Define direction relative to the parent edge, or drop it beyond hop 1.

### E8 (Low). `unlinked_mentions` parses every candidate note and overshoots its limit. CONFIRMED
`index.py:381-401`.

- **What goes wrong.**
  - For each FTS hit it calls `self.note(src)`, a full parse, only to read one block. Common titles or aliases
    produce thousands of hits, and so do *linked* mentions, which FTS can't tell apart. `Hub.md` took 895 ms to
    return 0 results, after parsing the 6,667 notes that link to it.
  - `break` leaves only the inner loop, so the result can exceed `limit`: with `limit=2` it returned 3.
- **Fix.**
  - The `bullet` table's `body` column already holds the block text (marker and ID stripped). Select it with the
    row and test `mask_links(body)` directly.
  - Store the block's start line in the row, so no parse is needed.
  - Stop the outer loop at `limit`.
  - Also consider word-boundary matching: today `demo` matches inside `demolition`'s blocks whenever FTS stemming
    lets the row through.

---

## Low

### L1. Negating a word removes every bullet of a note whose title or aliases contain it. CONFIRMED
`index.py:270-276` (title, aliases and heading are columns of every unit) with `query.py:374-379`.

**Branch tip (`ba3fe1f`):** still applies, reproduced.

- **What goes wrong.** `wal` finds the WAL bullet in `Knowledge/SQLite.md`; `wal -sqlite` finds nothing, although
  the bullet doesn't say "sqlite". The note's title counts as part of every bullet. That helps ranking but is
  surprising for exclusion.
- **Fix.** Restrict negated and hard terms to the `body` column (`body : term`), or document it.

### L2. A query starting with a path fails as an unclosed regex. CONFIRMED
`query.py:233-234`, `query.py:257-273`.

**Branch tip (`ba3fe1f`):** still applies, reproduced (`query.py:262`).

- **What goes wrong.** `prae search "/etc/hosts"` raises `Missing closing '/' for the regular expression`.
- **Fix.** Treat a leading `/` as a regex only when a closing `/` is followed by whitespace, `)` or the end;
  otherwise read a bare word.

### L3. Note filters inside a scope fail late, or not at all. SUSPECTED (read)
`query.py:401`.

**Branch tip (`ba3fe1f`):** still applies (`query.py:410`).

- **What goes wrong.** `line:(path:x)` raises only when a candidate is evaluated. With no candidates the query
  silently returns nothing.
- **Fix.** Validate scope contents at parse time.

### L4. A half-read cursor breaks the repo's fetch-everything rule. SUSPECTED (read)
`search.py:100-112`.

**Branch tip (`ba3fe1f`):** still applies (`_candidates` at `search.py:112`).

- **What goes wrong.** `_candidates` streams a cursor, and `search` stops reading at `limit`. CLAUDE.md says to
  read every row because a half-read statement pins the WAL snapshot. CPython's reference counting releases the
  cursor when the generator dies, so the snapshot is not pinned in practice. But the code relies on that, and an
  exception whose traceback holds the frame keeps the snapshot pinned.
- **Fix.** Close the cursor explicitly in a `try/finally`, or fetch in pages with `fetchmany`.

### L5. Change detection by mtime and size misses some edits. SUSPECTED (read)
`index.py:209`.

- **What goes wrong.** A same-size edit within the file system's timestamp granularity is missed (FAT and SMB
  shares; NTFS itself is fine). The engine's watcher will cover it.
- **Fix.** In direct mode, consider comparing `st_ctime_ns` too, and running a periodic hash sweep.

### L6. The CLI shows a traceback when SQLite stays busy. SUSPECTED (read)
`cli.py:338-357`.

- **What goes wrong.** After the 30 s busy timeout, `sqlite3.OperationalError` ("database is locked") is not
  caught, so the user gets a traceback and an exit code outside the documented ones.
- **Fix.** Map it to `EXIT_LOCK`.

### L7. Dead and duplicated code. CONFIRMED (grep)
- `vault.resolve`, `vault.load_all` and `vault.note_paths` are used only by `tests/test_parse.py`. `vault.resolve`
  has different rules from `VaultIndex.resolve` (no `id` tier), so the two can drift. Delete them or route the
  tests through the index.
- `vault.split_ref` and `parse.split_subpath` overlap.
- `NoteMeta.title` duplicates `Note.title`.
- `_unit` and `_hit` in search.py branch on the unit type in parallel.
- The `notes_id` index is unused (see E6).

### L8. Smaller gaps. CONFIRMED (read)
- **Block IDs on their own line.** A block ID on its own line (`^table-id` after a table or quote, which Obsidian
  supports) is not recognised: `BLOCK_ID` needs whitespace before the caret, and the line becomes its own para.
- **Code in fences isn't searchable as bullets.** Code inside fences is in no bullet unit, so code in gotchas is
  only searchable at section or note level. That may be intended; document it.
- **Untyped access in `Filter.matches`.** It uses `note.path` behind a `type: ignore`. Add `path: str` to `Props`.
- **Regex recompiled on every access.** `Schema.bullet_pattern` recompiles the regex each time; use
  `functools.cached_property` (the dataclass is frozen, so precompute it in `__post_init__` via
  `object.__setattr__`).
- **Missing doc for `id` addressing.** `docs/cli.md`'s "Addressing notes" doesn't mention `id`, which
  `VaultIndex.resolve` accepts first.

### L9. Thread-safety needs settling before the 2d server. SUSPECTED (design)
`index.py:139`.

- **What goes wrong.** `check_same_thread=False` lets threads share one connection, and `meta` is a plain dict
  that `refresh()` mutates. A threaded HTTP server would see "dictionary changed size during iteration" in
  `resolve` and `search`, and would interleave transactions on one connection.
- **Fix.** Decide now: one connection per thread plus a read-write lock around `meta`, or a single-threaded event
  loop. Document why the flag is set.

### Tests worth adding
These match the findings above:
- `rebuild()`, including a concurrent `refresh()`.
- A locked index at open.
- A two-writer lock with a slow holder.
- A read failure during refresh.
- `supersede` on a bullet with a block ID.
- A BOM note.
- `sqlite (word)` strictness.
- Scope phrases with punctuation.
- `unlinked_mentions(limit=…)`.
- A resolver case where the relative-path and suffix rules differ.
- A statement-count or time bound on building N notes.

---

## Strengths worth keeping

- **The parser keeps positions.** Links carry line and column, sections know `own_end` and `end`, fences and
  inline code are masked by column. That is the right base for minimal edits and for 2b's `rename`.
- **Writes are byte-exact and checked.** Writes re-read the note under the lock, refuse on `--if-match`, edit only
  the lines they mean to, keep the file's newline style, and replace atomically with a Windows retry.
- **Multi-process safety is designed in, not bolted on.** WAL, `BEGIN IMMEDIATE` for writers, a generation
  counter, `_one()` reading whole result sets, and dropping tables in place rather than deleting the file (which
  Windows refuses). The bugs above are in the edges of this design, not its shape.
- **`Resolver` is a small pure class with table-driven tests.** It is easy to correct once the expected values
  come from a real Obsidian.
- **The query module is clean.** A real AST, a small recursive-descent parser, and clear error messages that say
  how to fix the query. Pushing term logic into FTS5 (E3) fits that design directly.
- **The quality gate is strict and green.** It treats warnings as errors and runs on Linux and Windows, and tests
  run on a fresh fixture copy each time.
