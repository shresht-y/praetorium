---
type: project
status: active
summary: Demo web app used by the tests: Python backend, SQLite storage.
aliases: ["demo"]
tags: [project]
updated: 2026-11-01
---
# demo-app

## Summary
A small web app.

## Decisions
- 2026-11-01: Storage → SQLite, because one file is easy to back up. **Superseded 2026-11-05:** storage moved to Postgres.
- 2026-11-06: Storage → Postgres for concurrent writers.

## Related
- [[SQLite]]
