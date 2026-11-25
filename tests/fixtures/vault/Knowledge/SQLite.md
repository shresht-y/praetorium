---
type: knowledge
status: active
summary: SQLite lessons: WAL mode, busy timeouts, FTS5 ranking and Windows file locking.
aliases: [sqlite3, FTS5]
tags: [knowledge, database]
related: ["[[demo-app]]", "[[Home|the catalog]]"]
created: 2026-11-01
updated: 2026-11-01
applies_to:
  - all
---
# SQLite

Lessons that apply to any project using SQLite.

## Gotchas
- 2026-11-01: SQLite "database is locked" under parallel writers: the default busy timeout is 0. Set `PRAGMA busy_timeout = 5000`. Source: [[demo-app]]
- 2026-11-02: WAL mode leaves `-wal` and `-shm` files next to the database; copying only the main file loses recent writes.
  - Fix: run `PRAGMA wal_checkpoint(TRUNCATE)` before copying.

## Reference
- 2026-11-03: FTS5 `bm25()` returns negative scores; smaller is better. ^b-bm25

```sql
- 2026-01-01: this line is inside a code fence and is not a bullet
```
