# Response to the Phase 2a audit

Answers `2026-11-25-phase-2a-audit.md`, finding by finding. Each fix has a regression test named after its finding
(`test_h1_…`, `test_m7_…` and so on) unless the line says otherwise.

## Measured after the fixes
A synthetic vault of notes with 10 bullets and 10 links each, on the same Windows machine:

| Notes | First build | No-op refresh | Add one note | `/quokka/` (regex only) | `sqlite type:nope` |
|---:|---:|---:|---:|---:|---:|
| 1,000 | 3.3 s | 2 ms | 7 ms | 4 ms | 2 ms |
| 4,000 | 13.2 s | 9 ms | 10 ms | 14 ms | 5 ms |

The build is linear now (about 3.3 ms per note); 4,000 notes took 48 s before.

## High
| Finding | Status | What changed |
|---|---|---|
| H1 quadratic build | Fixed | Units live in a regular `units` table indexed by `path`; its rowids key the FTS rows, so a note's rows are deleted by rowid. New notes skip the delete. Test counts the SQL statements. |
| H2 stale `meta` and parse cache | Fixed | Every read calls `sync()`: one `PRAGMA data_version`, and on change a reload of only the notes stamped with a newer generation (`notes.gen`). `note()` keys its cache by the hash read from the database. Search runs in one read transaction (`snapshot()`). |
| H3 `rebuild()` race | Fixed | Wipe and re-index in one `BEGIN IMMEDIATE`, bumping the generation. |
| H4 busy index deleted | Fixed | Only `SQLITE_NOTADB` and `SQLITE_CORRUPT` delete the file; every other error is raised. |
| H5 two writers in the lock | Fixed | `locks.py`: an OS lock (`msvcrt.locking` / `fcntl.flock`) on a file that is never deleted, so there is no staleness guess. The index is refreshed before the lock is taken, and operations only `sync()` inside it (create and rename still refresh, which is cheap by then). Tests: a dead holder releases; a slow holder is waited for, never broken. |

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 stale listing deletes a new note | Fixed | If the generation moved during the scan, `refresh()` scans again under the lock. |
| M2 failed read records new mtime | Fixed | The `files` row is written only after a successful read. |
| M3 racing layout upgrades | Fixed | `_setup` re-checks the layout under `BEGIN IMMEDIATE`, and drops and creates in that one transaction (no `executescript`). Test runs it twice; the two-process interleaving itself is not replayed. |
| M4 `OR` precedence | Fixed, follows Obsidian | `a b OR c d` is (a b) OR (c d). A top-level `OR` is evaluated strictly. The soft-ranking rule for a plain word list is kept, and documented as the one deliberate difference from Obsidian. |
| M5 `(word)` stays soft | Fixed | Groups are always constraints. |
| M6 scope phrases lose punctuation | Fixed | Inside a scope, words and quoted text are raw lower-case substrings; no tokenising, no stopwords. |
| M7 supersede breaks block IDs | Fixed | The marker goes before a trailing `^id`. |
| M8 BOM hides frontmatter | Fixed | The parser ignores a leading BOM for structure but keeps it in `lines`, so writes stay byte-exact; adding frontmatter to a BOM note keeps the BOM first. |
| M9 resolution unchecked in Obsidian | **Done 2026-12-03** (Task 2f) | Checked in Obsidian 1.15.1 by `tools/obsidian_probe/probe.py`: all 32 link cases (the audit's doubtful ones among them: equal lengths go alphabetically, the shorter path beats the shallower one, `sub/Rel` resolves relative to the source) give Obsidian's answer, and every rename reaches the same notes. Obsidian's answers are test expectations (`tests/fixtures/obsidian/`, `tests/test_obsidian.py`), with the link texts Praetorium writes differently on purpose listed there. The `..notes.md` edge case is fixed. |

## Efficiency
| Finding | Status | What changed |
|---|---|---|
| E1 full relink | Fixed | `links.name` (the target's last segment) is indexed; adding or removing files re-resolves only links naming those files, plus links that pointed at removed ones. |
| E2 O(N) start-up | Partly | `scan()` uses `os.scandir` (about 2× faster on Windows). `meta` is still loaded whole at start; the 2d engine is long-lived, so that cost is paid once there. |
| E3 term posting lists | Fixed | `Query.plan()` turns every word-only part of the query (soft words, groups, ORs, exclusions) into the FTS5 expression. Anything left is checked for one rowid at a time. |
| E4 filters after ranking | Fixed | Allowed notes (status rule plus top-level note filters) are computed first and passed to FTS5 through a temp table. |
| E5 regex-only scans | Fixed | Scans read units through the `path` index and skip notes whose text can't match a top-level regex or scope before parsing them. |
| E6 `resolve` scans | Fixed | Dictionaries per tier, rebuilt only when `meta` changes. |
| E7 `neighbors` | Fixed | Frontier queries are batched, `--limit` (default 50) caps the output, and "both" now means only one hop away in both directions. |
| E8 `unlinked_mentions` | Fixed | Reads the indexed block text and line with the FTS row (no parsing), matches whole words, and stops at `limit`. |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 exclusion matches the title | Fixed | Words that must or mustn't match are checked against `body` only. |
| L2 `/etc/hosts` | Fixed | A leading `/` without a proper closing `/` is a word. |
| L3 filters inside scopes | Fixed | Refused at parse time. |
| L4 half-read cursor | Fixed | Candidates are read with `fetchmany` and the cursor is closed in `finally`. |
| L5 mtime-and-size detection | Documented | `docs/cli.md`; the 2d file watcher closes the gap. |
| L6 busy SQLite traceback | Fixed | `sqlite3.OperationalError` exits with code 3 and a message. |
| L7 dead and duplicated code | Partly | `vault.resolve`, `load_all`, `load_note` and `note_paths` are gone, and their tests go through the index. `split_ref` and `split_subpath` stay (different inputs: `Note^id` without `#`); `_unit`/`_hit` stay parallel for now. |
| L8 smaller gaps | Fixed | Block IDs on their own line name the block before; `Props` declares `path`; the bullet regex compiles once; `id` addressing is in the docs; code in fences is documented as section- and note-level only. |
| L9 thread safety | Decided | One `VaultIndex` per thread; documented in `index.py` for the 2d server. |
