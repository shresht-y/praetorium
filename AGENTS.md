# AGENTS.md

Praetorium is a knowledge hub for agent fleets: a Python engine (`praetoriumd`, CLI `prae`) plus a React web UI over
an Obsidian-compatible markdown vault. Agents read and write the vault only through the engine. Wire Legion,
its sister project, is the fleet that uses it.

The rules for every coding agent in this repo are in `CLAUDE.md` and `docs/engineering/workflow.md`; read both. A
break of those rules is a review finding.

## Code Review Rules

### How to review
- Report **P0** and **P1** only.
  - **P0:** a documented guarantee fails under ordinary use; notes can be lost or corrupted; a security hole (see
    `SECURITY.md`).
  - **P1:** wrong behaviour in plausible cases, or a break of a rule below.
- Every comment names the file and line, says what goes wrong and in what case, and suggests the fix **and the
  regression test** it needs. A bug fix without a test that fails without it is itself P1.
- Read the code a change relies on, not just the diff, and the matching spec in `docs/`.
- Plain, direct English. No praise, no summary of what the PR does, no style nits.

### Rules to check
- **Standard library only at runtime** (Python 3.11+) for the core and the CLI. A new runtime import or
  `[project] dependencies` entry is P1. Optional extras may add dependencies; the core must still work without them.
  The UI in `ui/` is the only JavaScript.
- **Limits live in code:** lease caps and timeouts, schema rules, review policy, request limits. A limit enforced only
  in docs, or with no test that fails when it is removed, is P1.
- **Python 3.11 and 3.13, Windows and Linux.** Watch argparse differences on 3.11, file locks, signals,
  `os.replace` races, subprocess trees, CRLF and ACLs.
- **Markdown files are the source of truth.** Everything under a vault's `.praetorium/` must be rebuildable, except
  `history.db` (who wrote what).
- **Minimal writes:** a write changes only the bytes it means to. Re-serialising a whole note or its frontmatter is P1.
- **SQLite:** connections and the index are closed through `with` or `close()`, and every query is read to the end
  (`fetchall`). A half-read statement pins a WAL connection to an old snapshot, and other processes' writes go
  missing.
- **One engine writes the vault:** leases, the vault write lock and the file watcher must never admit two writers or
  miss an outside edit.
- **Obsidian compatibility:** link resolution and markdown handling match Obsidian's.
- **Specs:** a behaviour change to the CLI, HTTP API, MCP tools, events or schema changes its spec in `docs/`
  (`cli.md`, `http-api.md`, `mcp.md`, `events.md`, `schema.md`, `sync.md`) in the same PR.
- **UI build:** a change under `ui/` comes with the rebuilt `src/praetorium/ui_dist/` (CI rebuilds and compares).
- **Quality gate:** a `noqa` needs a reason on its line; coverage `fail_under` never goes down.
- **No personal data** in code, docs, tests or fixtures: names, email addresses, home paths, hostnames, IPs, tokens.

### Don't flag
- Formatting in `ui/`: it is hand-wrapped and has no formatter. Never suggest prettier.
- Function complexity counts (`PLR0911`–`PLR0915` are ignored on purpose).
- Choices under "Owner decisions" in `PLAN.md`, or findings already answered in `docs/reviews/*-audit-response.md`,
  unless the change breaks them.
