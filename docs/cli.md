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
- a note `id` from its frontmatter, such as `n-7f3a09c2` (checked first);
- a vault path, with or without `.md`, such as `Knowledge/Vault recall`;
- a note title (the file name), such as `Vault recall`;
- an alias from the note's frontmatter.

If more than one note matches, the command fails and lists the candidates. Add `#<heading>` to address a section.

## Reading
**P1** `search "<query>" [--unit bullet|section|note] [--limit 8] [--budget TOKENS] [--all] [--json]`
- Ranked BM25 search. The default unit is `bullet`: each list item, with its nested children, or paragraph.
  Code in fenced blocks belongs to no bullet; it is found at `--unit section` or `--unit note`.
- Each result shows `note › section`, its score, its token cost and its full text.
- `--budget` stops adding results once their tokens would pass the budget; the first result is always shown.
- By default, only notes whose `status` is active are searched, and superseded bullets are skipped. `--all`
  includes both.
- Query syntax (Obsidian's grammar plus fleet filters; `src/praetorium/query.py`):
  - `word` and `"exact phrase"`. In a plain list of words, the words **rank**: a result needs at least one of
    them, and BM25 orders results by how many match and how well. **This differs from Obsidian**, which requires
    every word; it suits agents, who ask in many words. Words in parentheses or in an `OR` must match, as in
    Obsidian, even a single word: `sqlite (wal)` requires "wal".
  - `-x` excludes anything: a word, a phrase, a filter or a parenthesized group.
  - `a b OR c d` (upper-case `OR`) means (a b) OR (c d): the implicit AND binds tighter, as in Obsidian. A query
    with an `OR` at its top level is evaluated strictly, every word of the chosen branch required.
  - Words that must or mustn't match are checked against the result's own text. Words that only rank also match
    the note's title and aliases, which give a bullet its context.
  - `/regex/` matches the result's text (Python syntax, case-sensitive; `(?i)` ignores case). A leading `/`
    with no closing `/` before a space or the end, such as `/etc/hosts`, is an ordinary word.
  - Note filters: `path:<text>`, `file:<text>`, `type:<type>`, `status:<status>`, `tag:<tag>` (frontmatter and
    inline `#tags`; `tag:area` also matches `area/storage`), `repo:<name>` (`Projects/<name>.md`, anything under
    `Projects/<name>/`, or a `repo` property), `[property:value]` and `[property]`. Quote values with spaces:
    `path:"Old trick"`.
  - `agent:<name>`: notes that agent read or wrote in the last 30 days, from the event log.
  - Content scopes: `line:(…)`, `block:(…)` and `section:(…)` match when one line, block or section of the result
    satisfies the inner query. Inside a scope, words and quoted text match as case-insensitive substrings,
    punctuation and stopwords included (`line:("busy_timeout = 5000")`), as in Obsidian. Note filters can't go
    inside a scope.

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

**P2** `neighbors <note> [--hops 1] [--in] [--out] [--limit 50] [--json]`
- Notes within `--hops` links, nearest first, with how each was first reached (`→` out, `←` in; `↔` for notes one
  hop away in both directions), type, status, token cost and summary. Unresolved link targets of the note itself
  are listed too. Without `--in` or `--out`, both directions. At most `--limit` notes (a hub can have thousands).

**P2** `backlinks <note> [--unlinked] [--json]`
- Every link to the note from another note (frontmatter links included), with the block around it.
- `--unlinked` adds blocks that name the note's title or an alias outside a link, as Obsidian's unlinked mentions.

Phase 2, later:
- `inbox [--answered]`.

**Index:** commands keep a disposable index at `<vault>/.praetorium/index.db` and refresh it from the files before
each command, re-reading only files whose modification time or size changed. Deleting it is always safe. Several
processes may use it at once (`src/praetorium/index.py` says how). A same-size edit within the file system's
timestamp resolution (FAT, some network shares) can be missed until the next change; the engine's file watcher
(slice 2d) closes that gap.

## Writing
Every write:
- takes the vault write lock (an OS lock on `.praetorium/write.lock`, 10 s timeout). The OS releases it when
  its holder exits, so a crashed writer never blocks the next one, and a slow one is never pushed aside;
- re-reads the note under the lock;
- checks the result against the schema, refusing only violations the write **adds** (a note that broke a rule
  before the engine existed can still take new bullets; see [schema](schema.md));
- writes atomically, and bumps `updated` in the frontmatter (all but `rename`);
- stores a version in the history (`.praetorium/history.db`), flagged for review when the review policy says so;
- refreshes the index and records an event.

A refused write exits with code 2 and a message saying how to fix it. `--if-match HASH` refuses the write if the
note changed since you read it: `read --json` and every write print the note's `hash`.

**Review policy** (in code: `REVIEW_POLICY` in `store.py`): `write`, `create` and `rename` are flagged for a
person to review; `append`, `supersede`, `set-props` and `draft` are not (promoting a draft is its review). The
flag is stored on each version and event; Phase 4's review queue reads it.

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

**P2** `set-props <note> key=value… [--unset KEY]… [--if-match HASH]`
- Changes frontmatter keys, editing only their lines; every other byte, comments included, stays as it was.
- `key=[a, b]` is a list; a key written as a block list stays a block list. New keys go at the end.
- `id` and `updated` are the engine's and can't be set. Schema checks apply: a `summary` over the limit, or a
  `type` whose folders don't include the note's, is refused.

**P2** `create --type T --title "…" [--folder F] [--prop key=value]… [--body TEXT | --stdin]`
- Writes `<folder>/<title>.md`. The folder is the type's only folder, or `--folder` when the type allows several
  (such as `Projects/*`).
- Starts from the type's template (`template` in the schema, else `Templates/<type>.md`, with `{{title}}` and
  `{{date}}` filled in), or from the type's fixed headings when there is none. `--body` replaces the template's body.
- Sets a new `id` (`n-` and 8 hex digits), `type`, `status: active`, `created` and `updated`. Needs a `summary`.
- Refused if the note exists, the title holds `\ / : * ? " < > | # ^ [ ]` or starts with `.`, or the schema fails.

**P2** `draft --type T --title "…" [--prop key=value]… [--body TEXT | --stdin]`
- Like `create`, but in the drafts folder (`Inbox/drafts` by default), with `status: draft`, no summary needed, and
  no folder rule. A person promotes it.

**P2** `write <note>#<heading> --if-match HASH (--body TEXT | --stdin)`
- Replaces everything under the heading, subsections included; the heading line stays.
- `--if-match` is required. The new text may hold only subsections of the heading (deeper `#` levels).
- From slice 2c it also needs a lease: `--lease TOKEN`.

**P2** `rename <note> <new path>`
- Moves the note (`.md` optional) and rewrites every link that would otherwise change where it points: links to
  the note, relative links inside it, and links elsewhere that the new name would capture. Only each link's target
  changes; headings, block references, aliases, embeds and escaped `\|` stay as written.
- Wikilinks get the shortest target that still resolves (the bare name when it is unique); markdown links get the
  vault path, with spaces as `%20`. The note's history follows it.
- Refused if the path exists, leaves the vault, is in a skipped folder, or breaks the type's folder rule.

Phase 2, later:
- `lease <note>[#heading] [--ttl 120]`;
- `release TOKEN`;
- `events --follow`.

## History
**P2** `versions <note> [--limit 20] [--show HASH]`
- The note's versions, newest first: time, operation, hash, agent, session and the review flag. A `baseline`
  version records the text the engine found before its first write, or after an edit made outside it.
- `--show HASH` prints the note's text at that version.

**P2** `events [--agent A] [--note N] [--kind K] [--since ISO-TIME] [--limit 50]`
- Recent events, newest first ([events](events.md)).

## Exit codes
| Code | Meaning |
|---|---|
| `0` | ok |
| `1` | usage error or note not found |
| `2` | write refused (schema, mismatch, ambiguity) |
| `3` | lock timeout: the vault write lock, or the index or history database, stayed busy |
