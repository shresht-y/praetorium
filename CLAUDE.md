# Praetorium: notes for Claude working on this repo

Praetorium is a knowledge hub for agent fleets: an engine and web UI over an Obsidian-compatible markdown vault.
It is meant to be open-sourced: no personal paths, names or project details in code, docs, tests or fixtures.

- **Workflow:** read `docs/engineering/workflow.md` before planning or editing. Tasks are issues on the repo's
  GitHub project board (`python tools/board/board.py next` names the next one). Plan in increments and wait for
  approval; after each increment verify, report on the issue and stop for review. A task closes after a live check
  on a copy of a real vault (report in the git-ignored `local/`), an independent review, and the owner's review.
- Plan of record: `PLAN.md`. Phases 1 (contract) and 2 (engine) are done; Phase 3 (hub UI) is next. Check the phase list before
  adding scope. Research behind later phases is in `docs/research/`.
- The engine is Python 3.11+, **standard library only at runtime** for the core and the CLI. Optional extras
  (such as `semantic`) may add dependencies; the core must keep working without them.
  Tests: `uv run --group dev pytest`.
  The UI (Phase 3) is the only part allowed a JavaScript toolchain, and it lives in `ui/`.
- **Quality gate** (run it all before every commit, Windows included: CI runs it all on Linux, Python 3.11 and 3.13, and
  on Windows only what depends on the platform: mypy and pytest on 3.11 without coverage, and the UI's types, unit
  tests and build):
  `uv run --group dev ruff check && uv run --group dev ruff format --check && uv run --group dev mypy && uv run --group dev pytest --cov`.
  - The UI (`ui/`, Node 22.18+): `npm ci` and `npx playwright install chromium` once, then `npm run check` in `ui/`
    (lint, types, Vitest, the build into `src/praetorium/ui_dist/`, licence and size checks, Playwright). Commit the rebuilt `ui_dist` with the source that
    made it: CI fails if a fresh build differs.
  - ruff: the rule set in `pyproject.toml`. Fix findings rather than adding `noqa`; a `noqa` needs a reason on the line.
  - mypy must pass on `src/`. New and changed functions get type annotations.
  - pytest treats warnings as errors (unclosed files and SQLite connections included), and branch coverage must
    stay at or above `fail_under`. Every bug fix comes with a test that fails without it.
  - Close what you open: SQLite connections and the index through `with` or `close()`. Read every row of a query
    (`fetchall`), since a half-read statement pins a WAL connection to an old snapshot.
- **Review:** every task gets an independent code review before it is called done; each finding is fixed or
  answered in `docs/reviews/`, never dropped.
- Markdown files are the source of truth. Anything under a vault's `.praetorium/` must be rebuildable or disposable.
- Writes change only the bytes they mean to: never re-serialize a whole note or its frontmatter.
- Anything that limits agents (schema rules, lock timeouts, caps, review policy) is enforced in code and covered
  by a test, never left to prompts or docs.
- Interfaces are specified in `docs/` (CLI, HTTP API, events, schema). Change the spec in the same commit as the code.
- Keep link resolution and markdown syntax compatible with Obsidian, so a vault always opens cleanly there.
