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
| `PRAETORIUM_AGENT` | Profile name, e.g. `Finch`. `external` (changes made outside Praetorium), `praetorium` (its git sync) and `hub` (the hub's browser sign-in) are reserved and refused (exit 1). The agent, role and session must be printable (no line breaks), at most 128 characters each, else exit 1 | `guest` |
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
  - When the engine's host name doesn't resolve, the message says so, for reads and writes alike. If the name is
    right, that most likely means the command ran without a network, as in an agent's sandbox: use the Praetorium MCP
    tools there, or run `prae` outside the sandbox (a backtick anywhere in a command keeps it inside: pass a write's
    text with `--file`, and leave backticks out of a query).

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
**P1** `search "<query>" [--unit bullet|section|note] [--limit 8] [--budget TOKENS] [--all] [--recall] [--json]`
- Ranked BM25 search. The default unit is `bullet`: each list item, with its nested children, or paragraph.
  Code in fenced blocks belongs to no bullet; it is found at `--unit section` or `--unit note`.
- Each result shows `note › section`, its score, its token cost and its full text.
- `--budget` stops adding results once their tokens would pass the budget; the first result is always shown.
- By default, only notes whose `status` is active are searched, and superseded bullets are skipped. `--all`
  includes both.
- **P2** `--recall`: the query is a message someone typed, and the result is the bullets worth attaching to it, or
  none (what the per-message recall hook asks). The message is plain words, never the grammar below: chat words
  ("the", "please", "fix", "file") are dropped, and only list items of active notes count, never paragraphs,
  superseded bullets or the types in the vault's `[recall] skip_types` (catalogs). A bullet is attached when its own
  text holds at least `min_words` of the message's words and their strength (summed IDF over ln(1 + bullets), about
  1 per rare word, the same in any vault size) reaches `min_strength`; a runner-up also needs `relative` of the
  best one's score. Each result carries its `strength`. `--limit` defaults to `[recall] limit` (2). It takes no
  `--unit` or `--all`. The rule is the vault's `[recall]` table ([schema](schema.md)), tuned with the retrieval eval
  ([eval](eval.md)).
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
  fix. Over HTTP, the error also says where (`position`, `length`; [HTTP API](http-api.md)).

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
- On a [source](schema.md#sources), these are the bullets that cite it (`Source: [[<date> <title>]]`, by name or
  path, with or without an alias), each with its whole bullet, a superseded one included: what was learned from it.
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
- re-reads the note under the lock. A write that rewrites links in other notes (`rename`, `create --shared-name`)
  makes its plan from one consistent view of the index, then compares every note it will change with the file on
  disk:
  - if an outside editor changed one since the index last saw it, the write re-reads it and plans again, so the
    edit is kept. It is recorded as an `external_change` when Praetorium has a record of the note (see the exception
    under [events](events.md)). A note deleted meanwhile drops out of the plan; if it is the note being renamed, the
    rename is refused. A note still changing, or unreadable, after three plans is refused, with nothing written;
  - just before the first change, every note is compared again, and an edit made since refuses the write with
    nothing written; just before each later note is rewritten, that note is compared again, and an edit made since
    is recorded and stops the write partway, as a failed write does. Outside editors don't take the vault lock, so
    an edit in the instant between that last read and the write can still be lost;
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
person to review; `append`, `supersede`, `set-props` and `draft` are not (promoting a draft is its review), nor
is a `migration` (its dry run, approved before it could run, is its review). The flag is stored on each version and
event; Phase 4's review queue reads it.

**P1** `append <note> --section <heading> ("<bullet>" | --file PATH) [--if-match HASH]`
- Adds one bullet at the end of the section.
- **P2** `--file PATH` reads the bullet from a UTF-8 file instead (`-`: standard input, read as UTF-8 too);
  trailing line breaks and a byte-order mark are dropped. In client mode the CLI reads the file and sends its text. A file keeps the
  text off the command line, so nothing in it is shell syntax: an agent in Claude Code's sandbox needs it for text
  holding backticks, since a backtick anywhere in a command keeps the command inside the sandbox, with no
  network. Give the text or `--file`, not both (exit 1).
- The bullet must:
  - start with a date or task ID (`2026-11-24:` or `Task 033:`), unless the note's type sets `dated_bullets = false`
    (catalogs and agent profiles, [schema](schema.md#default-types));
  - be one line;
  - stay within the schema's word limit (a block ID isn't a word).
- If the section is missing but is one of the note type's fixed headings, it is created in its schema position.
- **P2** The bullet gets a block ID, `^b-` and 4 hex digits, unique in the note, so it can be linked
  (`[[Note#^b-7f3a]]`) and read (`read 'Note#^b-7f3a'`). The output and `--json` (`block`) name it. A bullet that
  already ends in a block ID keeps it, unless the note has that ID already (refused, code 2).

**P1** `supersede <note> --match "<text>" ("<what is true now>" | --file PATH) [--if-match HASH]`
- Appends ` **Superseded YYYY-MM-DD:** <what is true now>` to the one bullet containing `<text>`.
- It fails if no bullet or more than one matches, or if the bullet is already superseded.
- Bullets are never deleted or rewritten.
- **P2** `--file PATH` gives what is true now from a file, as for `append`.

**P2** `set-props <note> key=value… [--unset KEY]… [--if-match HASH]`
- Changes frontmatter keys, editing only their lines; every other byte, comments included, stays as it was.
- `key=[a, b]` is a list; a key written as a block list stays a block list. New keys go at the end.
- A key whose value is written over several lines (a string or `[ … ]` list continued on the next lines, a `>` or `|`
  block, a nested mapping) is refused, code 2, nothing written: the engine reads only its first line, so rewriting it
  would leave the rest behind and break the frontmatter. Change it in an editor (Task 3e; reading those forms is
  issue #50). The note's other keys can still be set.
- `id` and `updated` are the engine's and can't be set. Schema checks apply: a `summary` over the limit, a
  `type` whose folders don't include the note's, or a value a [property rule](schema.md#property-rules) refuses is
  refused.
- A type with `editable_props` limits the keys it may change (code 2 otherwise): on a source, only `status`
  ([schema](schema.md#fixed-bodies)).

**P2** `create --type T --title "…" [--folder F] [--prop key=value]… [--body TEXT | --stdin] [--shared-name]`
- Writes `<folder>/<title>.md`. The folder is the type's only folder, or `--folder` when the type allows several
  (such as `Projects/*`).
- Starts from the type's template (`template` in the schema, else `Templates/<type>.md`), or from the type's fixed
  headings when there is none. From a template it takes the frontmatter and the headings, with `{{title}}`,
  `{{date}}` and Obsidian's `{{date:FORMAT}}` filled in (`YYYY`, `YY`, `MM`, `M`, `DD`, `D`). The template's other
  body text (placeholders, example bullets, comments) is guidance for people and is left out. `--body` gives the
  body instead.
- **P2** Each bullet in the body gets a block ID, as `append` gives one. A bullet that has one keeps it; a nested
  item gets none, as with `migrate block-ids`.
- Sets a new `id` (`n-` and 8 hex digits), `type`, `status: active`, `created` and `updated`. Needs a `summary`,
  and the type's `required` properties, with values its [property rules](schema.md#property-rules) accept.
- A type whose body is fixed once created (`source`) needs the body now, `--body` or `--stdin` (code 2 otherwise);
  after that, `append`, `supersede` and `write` to it are refused with code 2 ([schema](schema.md#fixed-bodies)).
- Refused if `type` is given with `--prop` (use `--type`), if the note exists, the title holds
  `\ / : * ? " < > | # ^ [ ]` or starts with `.`, or the schema fails.
- **P2** Refused (code 2) if another note already has the title as its name; see [Shared names](#shared-names).

**P2** `draft --type T --title "…" [--prop key=value]… [--body TEXT | --stdin] [--shared-name]`
- Like `create`, but in the drafts folder (`Inbox/drafts` by default), with `status: draft`, no summary or other
  required property needed (values given are still checked; a type whose body is fixed, `source`, needs its required
  properties anyway), and no folder rule. A person promotes it with `rename`, which is refused (code 2) while a
  required property is missing ([schema](schema.md#drafts-and-required-properties)). A name another note has is
  refused as for `create`.

**P2** `write <note>#<heading> --if-match HASH (--body TEXT | --stdin)`
- Replaces everything under the heading, subsections included; the heading line stays.
- `--if-match` is required: the `section_hash` from your last `read '<note>#<heading>' --json`, or the note's
  `hash`. With the section's hash, other writers' changes elsewhere in the note (appends to other sections,
  properties) don't make your write stale; only a change to the section itself does.
- The new text may hold only subsections of the heading (deeper `#` levels).
- Each bullet in the new text gets a block ID, as with `create`; bullets elsewhere in the note are left as they are.
- It also needs `--lease TOKEN`: a live lease on that section, a section around it, or the whole note.

**P2** `rename <note> <new path> [--shared-name]`
- Moves the note (`.md` optional) and rewrites every link that would otherwise change where it points: links to
  the note, relative links inside it, and links elsewhere that the new name would capture. Only each link's target
  changes; headings, block references, aliases, embeds and escaped `\|` stay as written.
- Wikilinks get the shortest target that still resolves (the bare name when it is unique); markdown links get the
  vault path, with spaces as `%20`. The note's history follows it.
- Refused if the path exists, leaves the vault, is in a skipped folder, or breaks the type's folder rule; **P2**
  also if another note already has the new name ([Shared names](#shared-names)). Changing only the letter case of
  a note's own name is allowed, even when the name is already shared, unless it would change which note a link
  reaches. Links that already depended on the tie-break are then left as they are.
- Every note it would change is checked against the schema before anything moves; a rewritten link is longer, and
  may push a summary past its limit. Each note is versioned as soon as it is written. If a rewrite fails after the
  move (a file another program holds open), the refusal says where the note now is and which notes were and
  weren't rewritten, and to rename it back: the links already rewritten follow it back.

### Shared names
**P2** (Task 2g) `create`, `draft` and `rename` refuse (code 2, nothing written) to give a note a name another
note already has. (A write that fails partway through its rewrites is described below.) Names are compared ignoring case, as Obsidian does, over the notes the index sees: notes in
skipped folders (`Templates/`), attachments and aliases don't count. A shared name makes every short link
(`[[Notes]]`) depend on Obsidian's tie-break, so a later deletion or move can retarget it with no sign. The write is
refused even when no link would change today.
- The refusal names the notes that have the name. It counts the links to them that the write would **capture**
  (reach the new note instead) or leave **ambiguous** (still reaching their note, only through the tie-break), per
  note the links are written in: the first ten such notes, then how many more. With `--json` it is one JSON line on
  stderr, shaped as the engine's error body, and lists every link:
  `{"error": "refused", "message", "path", "shared_with": [notes], "links": [{note, line, target, dest, change}]}`.
  `note` is the note the link is written in, `dest` the note it reaches now, and `change` is `captured` or
  `ambiguous`.
- A note at the vault root is reached by its path from anywhere, so `[[name]]` always means it and never becomes
  ambiguous. When no link would change and one of the notes is at the root, the refusal says which note `[[name]]`
  keeps reaching (or will reach) and that a link to the other note will need its full path. When the new note is the
  one at the root, the `[[name]]` links to the others are captured, and the refusal lists them.
- Moving a note that already shares its name to another folder is refused too, since it can change which note the
  tie-break picks. The refusal says the move keeps the name shared and lists only the links it would capture (JSON:
  `moved_from`). With `--shared-name`, the move qualifies every ambiguous link to those notes, which tidies the clash
  up.
- `--shared-name` goes ahead, as Obsidian does: every link to a note with that name that would name more than one
  note gets the note's full vault path (`[[Notes]]` → `[[Archive/Notes]]`, `[[Notes#Part|x]]` →
  `[[Archive/Notes#Part|x]]`), so every link reaches the same note as before. Only the target changes. Links
  already written with a path that names one note (`[[Old/Notes]]`), relative links and unresolved links are left
  alone. `create` and `draft` rewrite those links before the note is written: the new note is checked against the
  schema first, and every note to rewrite must be free of other agents' leases (code 3 otherwise; neither takes
  `--wait`). The output names the notes sharing the name and how many links were qualified (`--json`:
  `shared_with`, `rewritten`, `links`); the event records `shared_name: true` ([events](events.md)).
- Every note to rewrite is checked against the schema before anything is written: a qualified link is longer, and
  may push a summary past its limit. Then nothing is written, and the refusal names the note and the rule. A
  bullet that already broke a rule (`- [[Notes]]`, with no date) doesn't stop it.
- Each rewritten note is versioned as soon as it is written. If a write fails partway (a file another program holds
  open), the refusal names the notes already rewritten. Their links still reach the same notes, and the new note
  wasn't written, so running the command again is safe: it qualifies only the links still to do.
- `create` and `draft` with `--shared-name` also qualify the new note's own links, in its body or properties, that
  reached a note with the name before the write: otherwise `[[name]]` written into the new note would reach the new
  note itself, or reach its note only through the tie-break. The output says how many (`--json` and the event:
  `own_links`).
- On a name no other note has, `--shared-name` changes nothing.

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
- The note's versions, newest first: revision, time, operation, hash, agent, session and the review flag. A
  `baseline` version records the text the engine found before its first write, or after an edit made outside it.
- The revision (`r12` in the text, `revision` with `--json`) is the version's place in the note's whole history,
  1 for the first version stored, counted across renames and over every version, not only those listed. (Task 3g)
- `--show HASH` prints the note's text at that version.

**P2** `events [--agent A] [--note N] [--kind K[,K…]] [--since ISO-TIME] [--until ISO-TIME] [--before SEQ] [--limit 50]`
- Recent events, newest first ([events](events.md)). With `--json`, each carries its `seq`.
- `--agent` matches in any letter case (`łukasz` finds `Łukasz`). `--kind` takes one kind or several,
  comma-separated (`append,supersede`).
- `--since` (included) and `--until` (not included) are ISO times: a time with an offset is converted to UTC, one
  without is taken as UTC, and a date alone is its midnight. Anything else is a usage error (exit 1). (Task 3g)
- `--before SEQ` lists only events older than that one: the next page back, after the oldest `seq` shown.
- `--limit` is 1 to 5000 and `--before` at least 1, with or without an engine; anything else is a usage error.

## Eval
**P2** `eval <cases.toml> [--vault PATH] [--json]`
- Runs a retrieval eval's cases through `search`, as an agent's call would, and reports each case's verdict, hits,
  false attaches, tokens per answer and latency, then checks the file's gate ([eval](eval.md)). Exit `5` when the
  gate is missed. Each search is logged as a `search` event, like any other. Not an MCP tool: it reads a local file.

## Migrations
**P2** `migrate note-ids|block-ids [--apply --plan HASH] [--vault PATH] [--json]`
- One-time changes across the vault (PLAN.md, owner decision 2): `note-ids` gives every note without one an `id`
  (`n-` and 8 hex digits), as the first frontmatter key, and a note without frontmatter a frontmatter block holding
  it; `block-ids` gives every list item without one a block ID (`^b-` and 4 hex digits, unique in the note), at the
  end of the item's own last line, before any child items, superseded and archived bullets included. Empty list
  items, child items and paragraphs get none.
- Without `--apply` it is a dry run that writes nothing: each note, then each line it would change with the line
  as it is (`before`) and as it would be (`after`), then the counts and the plan's hash. `--json` gives the same as
  `{kind, plan, applied, counts: {notes, changes, done, skipped}, notes: [{note, hash, changes: [{line, before,
  after}]}], skipped: [{note, why}], duplicates}`. A change's `line` is 1-based in the file as it is; `before` is
  `null` when the change inserts lines there.
- IDs come from each note's path and text, so the same files always give the same plan and the same hash.
- `--apply --plan HASH` plans again under the vault write lock and writes only if that gives the same hash: a note
  changed since the dry run, or one that now needs a change, refuses the whole migration (code 2), and nothing is
  written. It also refuses while someone else holds or awaits a lease on a note it would change (code 3), and before
  writing anything if a note would break a schema rule it doesn't break now. Each note is then written, stored as a
  version and logged as a `migration` event, neither flagged for review, one note after the other.
- If a write fails partway (on Windows, a file another program holds open), the migration stops (code 2). The notes
  before it stay migrated, each with its version and event, and the message names them. Run the dry run again: its
  new plan covers only the notes still to do.
- Changes only insert: an `id:` line, or ` ^b-…` at the end of a line. Every other byte of the file stays as it was.
  A file that isn't valid UTF-8 is skipped and named; so is a note whose `id:` is empty or a list. An `id` that
  several notes carry is reported (`duplicates`) and left for a person to settle.
- Running it again finds nothing to change. Always on the vault's files, never through the engine, even with
  `PRAETORIUM_URL` set (it says so): it takes the same vault write lock as the engine's writes. Not an MCP tool.
- It holds that lock for the whole apply, so every other write waits, then fails `busy` (code 3), until it ends:
  well under a second on a vault of a few dozen notes, but tens of seconds on thousands. Run it while agents are
  idle.

## MCP
**P2** `mcp [--vault PATH]`
- Serves these commands as MCP tools over stdio, for clients that speak MCP: one tool per command, with the same
  arguments, output and exit codes ([MCP](mcp.md)). Client or direct mode as for any command.

## Exit codes
| Code | Meaning |
|---|---|
| `0` | ok |
| `1` | usage error or note not found |
| `2` | write refused (schema, mismatch, ambiguity, a shared name) |
| `3` | busy: someone else holds a lease on the target or is queued for it ahead of you (and `--wait` ran out), or the vault write lock or a database stayed locked |
| `4` | client mode: the engine isn't answering (or failed, or its host name doesn't resolve), so a write wasn't made, or a read had no vault to fall back to |
| `5` | `eval`: the run missed its gate |
