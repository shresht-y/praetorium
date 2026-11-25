# CLI

`praetorium` (alias `prae`) is the agents' main interface. It prints compact text by default and JSON with `--json`.
Commands marked **P1** work today in direct mode; the rest are the contract for later phases. Their names and flags
are fixed now so agents and the legion can be written against them.

## Environment
| Variable | Meaning | Default |
|---|---|---|
| `PRAETORIUM_VAULT` | Vault root (direct mode) | none; `--vault` overrides |
| `PRAETORIUM_URL`, `PRAETORIUM_TOKEN` | Engine address and token (Phase 2). When set, the CLI talks to the engine | unset: direct mode |
| `PRAETORIUM_AGENT` | Profile name, e.g. `Finch` | `guest` |
| `PRAETORIUM_ROLE` | Legion role, e.g. `vault` | empty |
| `PRAETORIUM_SESSION` | One run: task and iteration | empty |

## Addressing notes
`<note>` is any of these, case-insensitive:
- a vault path, with or without `.md`, such as `Knowledge/Vault recall`;
- a note title (the file name), such as `Vault recall`;
- an alias from the note's frontmatter.

If more than one note matches, the command fails and lists the candidates. Add `#<heading>` to address a section.

## Reading
**P1** `search "<query>" [--unit bullet|section|note] [--limit 8] [--budget TOKENS] [--all] [--json]`
- Ranked BM25 search. The default unit is `bullet`: each list item, with its nested children, or paragraph.
- Each result shows `note › section`, its score, its token cost and its full text.
- `--budget` stops adding results once their tokens would pass the budget; the first result is always shown.
- By default, only notes whose `status` is active are searched, and superseded bullets are skipped. `--all`
  includes both.
- Query syntax (Obsidian's grammar plus fleet filters; `src/praetorium/query.py`):
  - `word` and `"exact phrase"`. Top-level words **rank**: a result needs at least one of them, and BM25 orders
    results by how many match and how well. Inside parentheses or an `OR`, words must match.
  - `-x` excludes anything: a word, a phrase, a filter or a parenthesized group.
  - `a OR b` (upper case) and `( … )`. `OR` binds tighter than the implicit AND, so `sqlite wal OR journal` means
    sqlite, and wal or journal.
  - `/regex/` matches the result's text (Python syntax, case-sensitive; `(?i)` ignores case).
  - Note filters: `path:<text>`, `file:<text>`, `type:<type>`, `status:<status>`, `tag:<tag>` (frontmatter and
    inline `#tags`; `tag:area` also matches `area/storage`), `repo:<name>` (`Projects/<name>.md`, anything under
    `Projects/<name>/`, or a `repo` property), `[property:value]` and `[property]`. Quote values with spaces:
    `path:"Old trick"`.
  - Content scopes: `line:(…)`, `block:(…)` and `section:(…)` match when one line, block or section of the result
    satisfies the inner query. Inside a scope, words match as case-insensitive substrings, as in Obsidian.
  - `agent:` is reserved; it arrives with the engine's event store.

  A query with only note filters lists the matching notes, newest first. A query with regexes or scopes but no
  words checks every unit of the matching notes, newest note first. Bad syntax exits with code 1 and says what to
  fix.

**P1** `read <note>[#heading] [--tier summary|section|full] [--json]`
- `summary` is the default without a heading: type, status, updated, token cost, summary, aliases, outgoing links,
  and the outline with each section's token cost.
- `section` is the default with a heading: that section, including its subsections.
- `full` is the whole file.
- `<note>#^<id>` (or `<note>^<id>`) reads one block by its block ID.
- Phase 2 (engine) adds `--wait SECONDS`, which waits for a write lease to clear.

**P2** `neighbors <note> [--hops 1] [--in] [--out] [--json]`
- Notes within `--hops` links, nearest first, with direction (`→` out, `←` in, `↔` both), type, status, token
  cost and summary. Unresolved link targets are listed too. Without `--in` or `--out`, both directions.

**P2** `backlinks <note> [--unlinked] [--json]`
- Every link to the note from another note (frontmatter links included), with the block around it.
- `--unlinked` adds blocks that name the note's title or an alias outside a link, as Obsidian's unlinked mentions.

Phase 2, later:
- `inbox [--answered]`.

**Index:** commands keep a disposable index at `<vault>/.praetorium/index.db` and refresh it from the files before
each command, re-reading only files whose modification time or size changed. Deleting it is always safe.

## Writing
Every write:
- takes the vault write lock (`.praetorium/write.lock`, 10 s timeout);
- re-reads the note under the lock;
- checks the result against the schema;
- writes atomically and bumps `updated` in the frontmatter;
- records an event.

A refused write exits with code 2 and a message saying how to fix it. `--if-match HASH` refuses the write if the
note changed since you read it: `read --json` and every write print the note's `hash`.

**P1** `append <note> --section <heading> "<bullet>" [--if-match HASH]`
- Adds one bullet at the end of the section.
- The bullet must:
  - start with a date or task ID (`2026-11-24:` or `Task 033:`);
  - be one line;
  - stay within the schema's word limit.
- If the section is missing but is one of the note type's fixed headings, it is created in its schema position.

**P1** `supersede <note> --match "<text>" "<what is true now>" [--if-match HASH]`
- Appends ` **Superseded YYYY-MM-DD:** <what is true now>` to the one bullet containing `<text>`.
- It fails if no bullet or more than one matches, or if the bullet is already superseded.
- Bullets are never deleted or rewritten.

Phase 2:
- `set-props <note> key=value…`;
- `create --type T --title "…"`;
- `draft --title "…" --type T`;
- `rename <note> <new path>`;
- `lease <note>[#heading] [--ttl 120]`;
- `write <note> --lease TOKEN --if-match HASH` (body on stdin);
- `release TOKEN`;
- `events [--follow] [--agent A] [--note N]`.

## Exit codes
| Code | Meaning |
|---|---|
| `0` | ok |
| `1` | usage error or note not found |
| `2` | write refused (schema, mismatch, ambiguity) |
| `3` | lock timeout |
