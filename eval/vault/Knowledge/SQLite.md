---
type: knowledge
status: active
summary: SQLite lessons: WAL mode, busy timeouts, FTS5 ranking, backups and Windows file locking.
aliases: [sqlite3, FTS5, database]
tags: [knowledge, database]
created: 2026-10-01
updated: 2026-11-20
---
# SQLite

## Gotchas
- 2026-10-01: SQLite "database is locked" when two processes write at once: the default busy timeout is 0, so the second writer fails at once. Set `PRAGMA busy_timeout = 5000` on every connection.
- 2026-10-03: copying a WAL-mode database file alone loses recent writes, because they still sit in the `-wal` file. Run `PRAGMA wal_checkpoint(TRUNCATE)` first, or use the backup API.
- 2026-10-09: a half-read SELECT keeps a WAL reader on an old snapshot, so it never sees newer commits. Read every row (`fetchall`) or close the cursor.
- 2026-10-15: on Windows a database file stays locked after the script ends if a connection was never closed; tests then fail to delete their temp folder. Close connections with `with` blocks.
- 2026-11-02: `ALTER TABLE ... DROP COLUMN` needs SQLite 3.35 or newer; older Python builds bundle 3.31 and fail with a syntax error.

## Reference
- 2026-10-20: FTS5 `bm25()` returns negative numbers where smaller means more relevant; negate it before showing scores.
- 2026-10-21: FTS5 column weights go in the `bm25()` call in column order, e.g. `bm25(t, 10.0, 1.0)` makes a title match ten times a body match.
- 2026-11-20: JSON functions (`json_extract`, `->>`) are built in since SQLite 3.38; no extension needed.
