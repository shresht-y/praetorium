# Praetorium: notes for Claude working on this repo

Praetorium is a knowledge hub for agent fleets: an engine and web UI over an Obsidian-compatible markdown vault.
It is meant to be open-sourced: no personal paths, names or project details in code, docs, tests or fixtures.

- Plan of record: `PLAN.md`. Phase 1 (contract) is done; Phase 2 (engine) is next. Check the phase list before
  adding scope. Research behind later phases is in `docs/research/`.
- The engine is Python 3.11+, **standard library only at runtime** for the core and the CLI. Optional extras
  (such as `semantic`) may add dependencies; the core must keep working without them.
  Tests: `uv run --group dev pytest`.
  The UI (Phase 3) is the only part allowed a JavaScript toolchain, and it lives in `ui/`.
- Markdown files are the source of truth. Anything under a vault's `.praetorium/` must be rebuildable or disposable.
- Writes change only the bytes they mean to: never re-serialize a whole note or its frontmatter.
- Anything that limits agents (schema rules, lock timeouts, caps, review policy) is enforced in code and covered
  by a test, never left to prompts or docs.
- Interfaces are specified in `docs/` (CLI, HTTP API, events, schema). Change the spec in the same commit as the code.
- Keep link resolution and markdown syntax compatible with Obsidian, so a vault always opens cleanly there.
