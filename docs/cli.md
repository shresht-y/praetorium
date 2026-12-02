# CLI

`praetorium` (alias `prae`) is the agents' main interface. It prints compact text by default and JSON with `--json`.
Commands marked **P1** arrived in Phase 1 and **P2** in Phase 2; all of them work in direct and client mode (below).
Commands listed under "later" are the contract for later slices: their names and flags are fixed now so agents and
the legion can be written against them.

## Environment
| Variable | Meaning | Default |
|---|---|---|
| `PRAETORIUM_VAULT` | Vault root, for direct mode and for reads when the engine is down | none; `--vault` overrides |
| `PRAETORIUM_URL`, `PRAETORIUM_TOKEN` | Engine address (`http://127.0.0.1:7341`) and token. When `PRAETORIUM_URL` is set, the CLI talks to the engine (client mode) | unset: direct mode |
| `PRAETORIUM_AGENT` | Profile name, e.g. `Finch`. `external` (changes made outside Praetorium) and `praetorium` (its git sync) are reserved and refused (exit 1). The agent, role and session must be printable (no line breaks), at most 128 characters each, else exit 1 | `guest` |
| `PRAETORIUM_ROLE` | Legion role, e.g. `vault` | empty |
| `PRAETORIUM_SESSION` | One run: task and iteration | empty |

## Direct mode and client mode
- **Direct mode** (`PRAETORIUM_URL` unset): the CLI runs the library in-process on the vault's files. Writes take
  the same vault lock, leases and history as the engine's, so they are safe next to a running engine. Tests,
  first-time setup and a machine without an engine use it.
- **Client mode** (`PRAETORIUM_URL` set; `PRAETORIUM_TOKEN` is then required): every command is sent to the engine
  ([HTTP API](http-api.md)), with the identity variables as `X-Praetorium-*` headers. Text and `--json` output and
  exit codes are the same as in direct mode.
- **When the engine is down** in client mode:
  - reads (`search`, `read`, `neighbors`, `backlinks`, `leases`, `versions`, `events`) fall back to direct mode,
    with a notice on stderr; they need `PRAETORIUM_VAULT` or `--vault`, else they fail with exit code 4;
  - writes (`append`, `supersede`, `set-props`, `create`, `draft`, `write`, `rename`, `lease`, `renew`,
    `release`) fail with exit code 4 and never go around the engine. If the engine stopped answering after the
    request was sent, the message says the write may have landed: read the note before retrying.
  - On Windows, finding out that nothing listens takes about 2 seconds (the OS retries the connection).

## Addressing notes
`<note>` is any of these, case-insensitive:
- a note `id` from its frontmatter, such as `n-7f3a09c2` (checked first);
- a vault path, with or without `.md`, such as `Knowledge/Vault recall`;
- a note title (the file name), such as `Vault recall`;
- an alias from the note's frontmatter.

If more than one note matches, the command fails and lists the candidates. Add `#<heading>` to address a section.
When two sections share a name (say `### Notes` under both `## Alpha` and `## Beta`), `#<heading>` finds the first;
a heading path names the other, as Obsidian does: `Note#Beta#Notes`. Each heading in the path must be a section
around the next, in that order, but needn't be its direct parent.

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
- `section` is the default with a heading: that section, including its subsections. With `--json` it also gives
  `section_hash`, the hash of that section's text, for `write --if-match`.
- `full` is the whole file.
- `<note>#^<id>` (or `<note>^<id>`) reads one block by its block ID.
- `--json` output carries `tier`: which read it was (`summary`, `section`, `full` or `block`).
- If someone else holds a write lease on what you read (the block, the section, or for summary and full reads
  any part of the note), you get the last saved version, with a notice on stderr ("note: … is being edited by
  Finch …") and the lease in `--json` output (`lease`, else `null`).
- `--wait SECONDS` waits for that lease to be released first (P2). Readers don't join the writers' queue. If it
  is still held when the time is up, the read fails with exit code 3.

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

**Leases** (P2, [below](#leases)): `append`, `supersede`, `set-props` and `rename` take theirs automatically. They
go through only when nobody else holds a lease on what they change, or is queued for it ahead of them; otherwise
they exit with code 3. Your own leases (same agent and session) never block them. `--wait SECONDS` queues them
(first in, first out) until it is free.

What each one needs free: `append` its section (the whole note when it creates the section), `supersede` the
section of the bullet, `set-props` the frontmatter (only a whole-note lease contains it), and `rename` the whole of
the note and of every note whose links it rewrites. `write` needs a lease of its own.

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
- `--if-match` is required: the `section_hash` from your last `read '<note>#<heading>' --json`, or the note's
  `hash`. With the section's hash, other writers' changes elsewhere in the note (appends to other sections,
  properties) don't make your write stale; only a change to the section itself does.
- The new text may hold only subsections of the heading (deeper `#` levels).
- It also needs `--lease TOKEN`: a live lease on that section, a section around it, or the whole note.

**P2** `rename <note> <new path>`
- Moves the note (`.md` optional) and rewrites every link that would otherwise change where it points: links to
  the note, relative links inside it, and links elsewhere that the new name would capture. Only each link's target
  changes; headings, block references, aliases, embeds and escaped `\|` stay as written.
- Wikilinks get the shortest target that still resolves (the bare name when it is unique); markdown links get the
  vault path, with spaces as `%20`. The note's history follows it.
- Refused if the path exists, leaves the vault, is in a skipped folder, or breaks the type's folder rule.

Phase 2, later:
- `events --follow`.

## Leases
A lease says "I am editing this; wait for me" (PLAN.md, "Leases"; the code is `src/praetorium/leases.py`).
- **Scope:** a whole note, a section (its subsections included), or one block. Two scopes conflict when one
  contains the other. The frontmatter is a scope of its own, inside the note but outside every section.
- **Expiry:** 120 seconds by default, 1 to 600 allowed. Renew while you work; a crashed agent's lease lapses.
  One lease is held for 30 minutes at most, renewals included, so a holder that keeps renewing can't starve the
  writers queued behind it. Take a new lease (and re-read) to keep going.
- **Queue:** writers that pass `--wait` queue first in, first out. Each gets a ticket for everything its
  operation touches (a `rename`: every note whose links it rewrites), and tickets are served in order. A writer
  gets in only when nothing conflicting is leased and no conflicting ticket is older than its own.
  - Writers queued for a lease you hold don't block your own writes under it.
  - A short write keeps its ticket until its write lands, so nobody queued behind it slips in while it waits for
    the vault write lock.
  - Strict order has a cost: a writer queued for a whole note (a `rename`, or `lease Note --wait`) also holds back
    writes to that note's other sections until it has had its turn.
  - A ticket whose process has died leaves the queue at the next check. A live waiter keeps its place however
    long it stalls. (A waiter on another machine, through the engine, leaves after 60 seconds without polling.)
- **Caps:** at most 3 live leases per agent and session, checked before you queue, and a wait lasts at most 600
  seconds. A holder waiting for another holder therefore can't deadlock: one of them times out.
- **`--wait` is a bound** on the whole wait: the queue, the database and the vault write lock together. A command
  gives up within 2 seconds of it (exit 3).
- **Granting a lease takes the vault write lock** for a moment, so a lease never appears halfway through a write
  or a rename. A lease asked for on a note that a rename has just moved is refused (exit 2): look it up again.
- **Ownership:**
  - A lease belongs to the agent and session that took it: the same `PRAETORIUM_AGENT` and `PRAETORIUM_SESSION`,
    in any process. Both must match, because legion gives every loop working on one issue the same session.
  - Without both set (a guest), you can't take a lease. Your short writes still work, and still respect
    everyone's leases.
  - The token names the lease for `write --lease`, `renew` and `release`, and each of these also checks that you
    are its holder, so a copied token is useless.
  - Only the holder ever sees the token: other people's rows in `leases`, events and error messages show `lease`,
    a short one-way digest of it.

**P2** `lease <note>[#heading | #^block] [--ttl 120] [--wait SECONDS] [--json]`
- Prints the token and when it expires. Exit code 3 if someone else holds a conflicting lease (and `--wait` ran
  out). Exit code 2 for:
  - a bad TTL;
  - a missing section or block;
  - a fourth lease for one agent and session;
  - a guest.

**P2** `renew TOKEN [--ttl 120]`
- Sets the expiry to `--ttl` seconds from now, but never past 30 minutes after the lease was taken (the message
  says when that limit applies; `--json` gives `limit: true`). Refused (exit 2) once the lease has lapsed: take a new one and re-read the note,
  since someone else may have written in between.

**P2** `release TOKEN`
- Gives the lease back; the next writer in the queue gets in. Only its holder can renew or release it.

**P2** `leases [--note N] [--json]`
- Live leases and queued writers, oldest first; a writer queued on several notes is listed once per note, with
  its `ticket`. Tokens appear only on your own leases.

## History
**P2** `versions <note> [--limit 20] [--show HASH]`
- The note's versions, newest first: time, operation, hash, agent, session and the review flag. A `baseline`
  version records the text the engine found before its first write, or after an edit made outside it.
- `--show HASH` prints the note's text at that version.

**P2** `events [--agent A] [--note N] [--kind K] [--since ISO-TIME] [--limit 50]`
- Recent events, newest first ([events](events.md)). With `--json`, each carries its `seq`.

## MCP
**P2** `mcp [--vault PATH]`
- Serves these commands as MCP tools over stdio, for clients that speak MCP: one tool per command, with the same
  arguments, output and exit codes ([MCP](mcp.md)). Client or direct mode as for any command.

## Exit codes
| Code | Meaning |
|---|---|
| `0` | ok |
| `1` | usage error or note not found |
| `2` | write refused (schema, mismatch, ambiguity) |
| `3` | busy: someone else holds a lease on the target or is queued for it ahead of you (and `--wait` ran out), or the vault write lock or a database stayed locked |
| `4` | client mode: the engine isn't answering (or failed), so a write wasn't made, or a read had no vault to fall back to |
