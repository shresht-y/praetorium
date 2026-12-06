# Phase 2f audit: migrations, recall on `/search`, the retrieval eval, and the gate fixes

Date: 2026-12-03. Scope: slice 2f, uncommitted in the working tree of `phase-2-engine` on top of `11b14b4` (issue #6,
increments 1–8 and the live check on the hub). That covers:
- the new `migrate.py` and `evaluation.py`, and the changes to `store.py`, `parse.py`, `checks.py`, `schema.py`,
  `default_schema.toml`, `search.py`, `api.py`, `server.py`, `client.py`, `cli.py`, `mcp.py` and `sync.py`;
- increments 7 and 8: `append`/`supersede --file`, the exit-4 message for a host name that doesn't resolve, the
  Git 2.38 test guard and `--git-sync` warning, `create` from templates (frontmatter and headings, `{{date:FORMAT}}`),
  and block IDs on the bullets `create`, `draft` and `write` add;
- the tests (`test_migrate.py`, `test_recall.py`, `test_eval.py`, `test_obsidian.py`, and the changes to `test_cli.py`,
  `test_client.py`, `test_ops.py`, `test_store.py`, `test_leases.py`, `test_mcp.py`, `test_sync.py`, `test_links.py`),
  `eval/`, `tests/fixtures/obsidian/`, `tools/obsidian_probe/`;
- the specs: `docs/eval.md` (new), and the changes to `docs/cli.md`, `docs/events.md`, `docs/http-api.md`,
  `docs/mcp.md`, `docs/schema.md`, `docs/sync.md`, `PLAN.md` and the 2a audit response.

The wire-legion side (the guardrail hook, the per-task MCP config, G3–G5, G9) is in that repository's PRs and is not
audited here.

Every `file:line` refers to that working tree. I copied it to a snapshot outside the repo at the start, and before
writing checked that `src/`, `tests/`, `docs/`, `eval/`, `tools/` and `PLAN.md` were still identical to it. They
were, and the branch was still on `11b14b4`.

**Method.**
- I read every new and changed file, the issue's approved plan and increment reports, and the live-check report
  (`local/task2f/report/report.md`, findings G1–G9). I formed my view from the code first.
- I ran the gate from the repo root: `ruff check`, `ruff format --check` and `mypy` are clean. `pytest --cov` (with
  `--basetemp` outside the repo): see "Gate" below.
- I reproduced each CONFIRMED finding with the CLI (`python -c "from praetorium.cli import main; …"`, `PYTHONPATH`
  on this tree) on fresh copies of `tests/fixtures/vault` outside the repo, with `PRAETORIUM_URL`,
  `PRAETORIUM_TOKEN` and `PRAETORIUM_VAULT` unset unless a step set them. For L4 I added 2,000 generated notes to
  such a copy. Nothing touched a real vault, the engine on the hub or any remote. Timings are from a Windows 11
  machine with Python 3.13.
- I made no change to the repository except this file.

**Summary.** 9 findings: **0 high, 3 medium, 6 low**. Each is CONFIRMED by a reproduction or by reading the code;
one sub-point of L1 (how Obsidian reads the misplaced IDs) is SUSPECTED and marked as such.

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## Gate
- `ruff check`, `ruff format --check`, `mypy`: clean.
- `pytest --cov`: **566 passed, 1 failed, 1 skipped, coverage 94.35 %** (the floor is 88 %), 271 s. One skip, as in
  every increment report.
- The one failure is `tests/test_server.py::test_the_refuser_keeps_going_after_an_error` (2d code, unchanged by 2f):
  it reads `refuser._count` right after the socket's `fileno()` turns -1, before the refuser thread has counted the
  close (`assert 1 == 0`). It failed in both of my runs. It is a timing race in the test, not a 2f regression, so it
  is not numbered below; it should get a `bug` issue, with the watcher test increment 4 saw fail once.

## What holds
Checked rather than taken from the issue:
- **Migrations only insert, and only what the owner saw.** The plan hash covers the kind and, per note, its path, its
  file's hash and every change (`migrate.py:79-82`). `Store.migrate` plans again under the vault lock and refuses on
  any difference (`store.py:559-565`): I added a line to a note after a dry run and the apply was refused with nothing
  written. `_apply` raises if a line isn't what the plan read (`migrate.py:183-184`). A re-run finds nothing, and the
  old plan is refused. Every note is schema-checked before the first write (`store.py:569-570`).
- **Leases are honoured across the client/engine boundary.** `migrate` never goes through the engine, but leases and
  waits live in `history.db`, so the CLI process's `leases.admit` (`store.py:568`) sees the engine's agents' leases.
  `test_a_lease_on_a_note_it_changes_refuses_it` covers a lease by another agent.
- **Templates aren't migrated.** A `note-ids` dry run on the fixture vault lists its 4 notes and not
  `Templates/Knowledge.md`, so notes a person creates from a template in Obsidian won't copy a template's `id`.
- **Existing IDs stay usable.** `supersede` puts its marker before a trailing `^id` (`store.py:366-369`), so a
  migrated bullet keeps its ID last. `write` gives IDs only inside the section it replaces: on a note whose
  frontmatter had no `updated` (the case where `shift` is 1), the new bullets got IDs and the next section's bullets
  didn't.
- **`file` never reaches a tool call.** `to_argv` refuses it at run time (`append has no argument 'file'`), not just
  in the schema. A bullet of `--file=C:/x` stays a positional value after `--`. `bullet` and `now_true` stay required
  for tools (`mcp.py:54-55`, `:103-104`). `eval` and `migrate` aren't tools.
- **The CLI reads `--file`, the engine gets text.** `cmd_append`/`cmd_supersede` resolve the text before calling the
  API (`cli.py:246-257`), so in client mode only the text is sent (by reading; see L5 for the missing test).
- **Recall can't be steered by the message.** `WORD` (`search.py:47`) admits no quote, colon or parenthesis, and each
  word is sent quoted, so `-type:`, `OR` or `"…"` in a message stay words. The BM25 sign is handled: `_candidates`
  negates SQLite's score (`search.py:227`), so `relative` keeps strong runners-up and drops weak ones, as documented.
  A `[recall]` table with `relative = nan` is refused.
- **Git version.** `parse_git_version` reads `2.37.3.windows.1`; the L1 test is skipped below 2.38 with its reason.
- **Repository rules.** The runtime imports of the new modules are standard library (`tomllib`, `statistics`,
  `hashlib`, …). No personal paths, names or hosts in code, tests, fixtures, `eval/` or `tools/` (but see L6 for
  `PLAN.md`).

Where 2f falls short is at the edges of its new paths: a migration that fails partway (M1), text read from standard
input on Windows (M2), and the new exit-4 hint on the path agents use most, reads (M3).

Fix first, in this order:
1. M1: record each note's `migration` event as it is written, and say exactly what was written when one fails.
2. M2: read `--file -` as UTF-8 bytes.
3. M3: keep `unresolved` through the read fallback.
4. L5: the tests that pass for the wrong reason or don't exist.

---

## Medium

### M1. A migration that fails partway leaves notes written and versioned with no `migration` events, and says "nothing was written". CONFIRMED
`store.py:572-575` (each note is written and versioned in turn), `store.py:578-589` (the events are recorded only after
every note is written), `store.py:57-68` (`atomic_write` raises `WriteRefused("… stayed locked by another program;
nothing was written.")`), `docs/cli.md:296-299`.

- **What goes wrong.** `Store.migrate` writes and versions note after note, and records the events in a second loop.
  If any write fails (on Windows, `os.replace` fails while another program holds the file open: an indexer,
  antivirus, a sync client), the notes before it are already migrated and versioned, but none has a `migration`
  event. The error then says "nothing was written", and `docs/cli.md:297-298` says a refused migration writes
  nothing.
  - The live graph and `prae events` never show those notes' migration.
  - Git sync names a batch's agents from events (audit 2e M2's fix), so those notes would go out as "no change
    recorded by Praetorium".
  - The owner, told nothing was written, may restore from git or re-plan without knowing part of the plan landed.
- **Evidence.** A fresh fixture copy with one extra note (5 notes), `prae migrate note-ids` (plan `fcc068d45c48`),
  then `Knowledge/SQLite.md` held open by another Python process while `--apply --plan fcc068d45c48` ran:

  ```
  refused: SQLite.md stayed locked by another program; nothing was written.   (exit 2, after about 7 s)
  files with an id: line now: Home.md, Knowledge/Edge.md, Knowledge/Old trick.md
  events: one `refused` (op migration); no `migration` event at all
  versions of Home: [('migration', 'auditor'), ('baseline', '')]
  ```
- **Why the tests pass.** No test makes a write fail after the first note.
- **Fix.**
  - Record each note's `migration` event right after its version, inside the write loop, as `_finish` does.
  - On a failure after the first write, raise an error that lists the notes already written and says to run the
    dry run again for the rest (a new plan; the written notes need nothing now).
  - Regression test: `test_m1_a_migration_that_fails_partway_logs_what_it_wrote`, with `atomic_write` patched to
    fail on the third note.

### M2. `--file -` decodes standard input with the system code page on Windows, so non-ASCII text lands as mojibake. CONFIRMED
`cli.py:237` (`sys.stdin.read()`; the file branch uses `encoding="utf-8-sig"`), `docs/cli.md:152` ("reads the bullet
from a UTF-8 file instead (`-`: standard input)"). Same cause, older code: `create --stdin` and `write --stdin`
(`cli.py:274-275`).

- **What goes wrong.** On Windows, Python decodes a piped standard input with the locale's code page (cp1252 here),
  not UTF-8, unless UTF-8 mode is on. UTF-8 bytes piped into `prae append … --file -` are decoded byte by byte, and
  the wrong characters are written to the vault. Bullets are never rewritten, so undoing it takes a `supersede` and a
  new bullet. Windows workers and the hub (the engine and the owner's shell are on Windows now) are where this runs.
- **Evidence.** The same UTF-8 file, once through a pipe and once by path, into a fixture copy:

  ```
  python -c "import sys,locale; print(sys.stdin.encoding, …)"  ->  cp1252 cp1252 0
  cat bullet.txt | prae append SQLite --section Gotchas --file -
      line 21: - 2026-12-03: cafÃ© â†' naÃ¯ve âœ" ^b-1b6a
  prae append SQLite --section Gotchas --file bullet.txt
      line 22: - 2026-12-03: café → naïve ✓ ^b-335f
  ```
- **Why the tests pass.** `test_text_from_standard_input` (`tests/test_cli.py:85-89`) replaces `sys.stdin` with an
  `io.StringIO` holding already-decoded ASCII text, and only checks the exit code and the first words of the output,
  not what was written.
- **Fix.** Read `sys.stdin.buffer.read().decode("utf-8-sig")` (refusing invalid UTF-8 as the file branch does), in
  `_given_text` and in the `--stdin` reader. Regression test: `test_m2_text_from_standard_input_is_utf8`, which feeds
  UTF-8 bytes through a `TextIOWrapper(BytesIO(…), encoding="cp1252")` and checks the bytes in the note.

### M3. The new exit-4 hint is lost on reads: `prae search` and `prae read` with an unresolved engine name say "start praetoriumd serve". CONFIRMED
`cli.py:75-80` (`Remote._fallback` re-raises `EngineDown(…, sent=False)` without `unresolved`), `cli.py:604-611`,
`docs/cli.md:31-33`.

- **What goes wrong.** In client mode a read falls back to the vault's files when the engine is down. With no
  `PRAETORIUM_VAULT` (every agent in the distro: it holds no vault), `_fallback` raises a new `EngineDown` that
  drops `unresolved=True`. `failure()` then picks the generic hint, which is about writes and tells the agent to
  start the engine. That is the G6 case itself: the live check's failing command was a `prae search` holding a
  backtick. Increment 7's promise, "exit 4 when the engine's name doesn't resolve says so … and names the likely
  cause", holds only for writes.
- **Evidence** (`PRAETORIUM_URL=http://no-such-host.invalid:7341`, a token, no vault):

  ```
  prae append Home --section Notes "2026-12-03: x"
    error: the engine's host name 'no-such-host.invalid' … doesn't resolve (…). Check the name in PRAETORIUM_URL. If
    it is right, this command most likely ran without a network, as in an agent's sandbox: use the Praetorium MCP
    tools instead, …                                                                          exit 4
  prae search sqlite      (and prae read Home: the same)
    error: the engine's host name 'no-such-host.invalid' … doesn't resolve (…), and no PRAETORIUM_VAULT is set to
    read from directly. With PRAETORIUM_URL set, writes go through the engine: start it (praetoriumd serve) or retry
    later.                                                                                    exit 4
  ```
- Also: the hint says "pass that text with --file", but only `append` and `supersede` have `--file`. For a `search`
  holding a backtick, the way out is the MCP tool, or a query without the backtick.
- **Why the tests pass.** `test_an_engine_name_that_does_not_resolve_says_so_and_names_the_sandbox`
  (`tests/test_client.py:147-162`) runs only `append`.
- **Fix.** Pass `unresolved=exc.unresolved` in `_fallback`, and word the hint per command (writes: MCP tools or
  `--file`; reads: MCP tools, or the query without backticks). Regression test:
  `test_m3_a_read_with_an_unresolved_engine_names_the_sandbox`, for `search` and `read` with no vault set.

## Low

### L1. Block IDs land where Obsidian can't read them, in three list-item shapes. CONFIRMED (placement); SUSPECTED (Obsidian's reading)
`parse.py:383` (a line that isn't indented starts a new block, so a lazy continuation isn't part of the bullet),
`parse.py:341` (any continuation line that looks like a list item ends the item's own lines), `migrate.py:150-156`.
It applies to `migrate block-ids` and to `create`/`write` through `with_block_ids`.

A `block-ids` dry run on a note holding these items (fixture copy, `Knowledge/Edge.md`):

```
- 2026-12-01: lazy continuation, wrapped by hand          -> ID here (line 9), mid-paragraph
without an indent, as CommonMark allows.
- 2026-12-01: a bullet whose continuation looks like a number   -> ID here (line 11), mid-paragraph
  2024. was the year it started.
- 2026-12-01: a bullet with a table under it
  | a | b |
  |---|---|
  | 1 | 2 |                                               -> "  | 1 | 2 | ^b-51a6" (line 20)
```

- In CommonMark, the unindented line is a lazy continuation of the item's paragraph, and an ordered item can
  interrupt a paragraph only when it starts at 1, so `2024.` is text too. In both, the ID ends up mid-paragraph. In
  the third, it becomes an extra table cell. Praetorium resolves `#^b-…` to the bullet in all three, but by
  CommonMark's rules Obsidian would show the ID as text and not link to it. That last part is SUSPECTED: I couldn't
  run Obsidian here, and the real vault had none of these shapes (increment 5 read all 428 IDs).
- **Fix.** In the plan, skip items whose own text ends in a table row or is followed by an unindented,
  non-blank line, and report them as `skipped` ("place its ID by hand"). A test with the three shapes.

### L2. `{{date:FORMAT}}` fills unsupported tokens wrongly, and silently. CONFIRMED
`store.py:663-676`, `docs/cli.md:183-185`.

`DATE_TOKENS` replaces `YYYY|YY|MM|M|DD|D` anywhere in the format, so moment.js formats that Obsidian's templates
accept come out wrong instead of being refused:

```
{{date:MMMM D, YYYY}} -> '0303 5, 2026'      {{date:Do MMM}} -> '5o 033'
{{date:[Day] D}}      -> '[5ay] 5'           {{date:YYYY-MM-DDTHH:mm}} -> '2026-03-05THH:mm'
{{date:dddd}}         -> 'dddd'              {{time}} -> left as '{{time}}'
```

These go into a new note's frontmatter or headings without any message. A title holding `{{date:YYYY}}` (titles may
contain braces) is also expanded in the `# {{title}}` heading, though not in the file name. **Fix.** Accept a format
only if it consists entirely of the supported tokens and `-/._ ` separators. Otherwise, refuse the template with a
message naming the placeholder, as an unknown `{{…}}` already would after G7. Fill `{{title}}` last, so a title is
never read as a template. Add a test.

### L3. `write` and `create` keep a duplicate block ID that `append` refuses; `append` counts a given ID as a word. CONFIRMED
`migrate.py:143-156` (`_id_changes` only adds IDs to bullets that have none and never checks the ones they bring),
`store.py:283-287` (append refuses a duplicate), `store.py:85` (`check_bullet` counts words with the ID still in the
text), `docs/cli.md:160`, `:162`.

- A `write` whose new text holds `^b-9e94`, already on a bullet in another section, was accepted: two bullets in the
  note now end in `^b-9e94`, and `read 'NoUpd#^b-9e94'` silently returns the first. An `append` with the same ID is
  refused. `docs/cli.md` says IDs are "unique in the note".
- A 60-word bullet (the limit) appends fine without an ID. With ` ^b-own1` added, the append is refused as "61
  words", although `docs/cli.md:160` says "a block ID isn't a word" and `checks.py:78` doesn't count it.
- **Fix.** Make `with_block_ids` refuse an ID that occurs twice in the resulting note (or is already elsewhere in it
  for `write`), with `append`'s message. In `check_bullet`, strip a trailing `BLOCK_ID` before counting words. Add a
  test for each.

### L4. `migrate --apply` holds the vault write lock for the whole run, so every other write fails `busy` while a large vault migrates. CONFIRMED (measured)
`store.py:559-590` (plan, check, write, version, reindex and log every note inside one `_op`), `docs/cli.md:305`.

On a fixture copy with 2,000 generated notes (20,008 bullets), the dry run took 0.6 s and the apply 44.3 s. An
`append` from another agent started 3 s into the apply failed after 11.2 s with `busy: The vault write lock is held`
(exit 3). Each note opens its own `History` connection (`_version`, `_report_outside`) and its own event write. On the
owner's vault (16 notes) this is under a second. A Praetorium vault of a few thousand notes would block every agent's
writes, including MCP tool calls to the engine, for most of a minute. The docs only say that the apply "takes the same
vault write lock". **Fix.**
- Write the versions in one `History` transaction for the whole run.
- Or apply in batches of notes, each under its own lock hold with its own re-plan check.
- Either way, `docs/cli.md` should say that writes wait or fail `busy` during an apply, so the owner runs it when
  agents are idle.

### L5. Test gaps: tests that pass for the wrong reason, and paths with no test. CONFIRMED (by reading)
- `test_text_from_standard_input` (`tests/test_cli.py:85-89`) uses an `io.StringIO` and checks neither the encoding
  nor the written text (M2).
- `test_append_and_supersede_take_their_text_from_a_file`'s docstring says "in client mode the CLI reads the file and
  sends its text; the engine never sees the path", but the test runs in direct mode (`PRAETORIUM_VAULT` only). No
  test runs `--file` against an engine (`tests/test_client.py` has none), and the live check filed through MCP, not
  `--file`. Add one with the `daemon` fixture that checks the request body holds the text and no path.
- No test makes a migration fail after its first write (M1), or runs a read with an unresolved engine name (M3).
- The `--git-sync` warning (`server.py:1116-1117`) has no test: `test_g1_*` call `Sync.old_git()` directly, and
  nothing checks that `_serve` prints it. It is also only a line on standard error at start, and on the hub the
  engine runs as a scheduled task whose standard error nobody reads. `GET /sync` (and `praetoriumd sync status`)
  could carry it, as they carry the sync state.
- `tests/test_ops.py`'s G8 `write` test uses a note whose frontmatter already has `updated` (`shift` 0). The `shift`
  1 case, where an off-by-one would give IDs to the line after the section, is untested (it is correct today; I
  checked it by hand).

### L6. Docs and plan that disagree with the code, or with the repository's rules. CONFIRMED (by reading)
- `PLAN.md:370-371`: Phase 2's done-when still says "18 of 18 intended hits, 0 of 5 false attaches". The owner's
  decision of 2026-12-02 (`PLAN.md:472-478`) changed that bar, but the done-when line wasn't updated or pointed at
  it.
- `PLAN.md:505`: "What this changes: 'Engine host' below", but this change deleted the "Engine host" default it
  points to.
- `PLAN.md:494`: the engine's address on the owner's tailnet (a machine name), in a file of a repository meant
  to be public. Write "the hub's tailnet name" instead; the address belongs in the private config.
- `docs/cli.md:152`: "one trailing line break … is dropped". `cli.py:241` strips every trailing CR and LF. That is
  harmless for one-line text, but the doc should say "trailing line breaks".
- `docs/cli.md:160`: "a block ID isn't a word" is true for the schema check but not for `append`'s own check (L3).
- `docs/cli.md:296-299` ("nothing is written") and `:305` (the lock): see M1 and L4.
- `docs/eval.md:5`: "the eval measures exactly what the hook would attach". Increment 3 found the hook's
  900-character cap changes 3 of the 27 real messages, and its session dedupe drops repeats. Say "what search
  returns to the hook, before the hook's own caps and dedupe".

---

## Verdict

**Not ready to commit until M1–M3 are fixed. Nothing blocks the design.** The guarantees the task is built on held
when I probed them:
- a migration inserts only, plans again under the lock, refuses on any change or lease, and skips templates;
- `file` can't reach a tool call;
- the recall rule can't be steered by the message, and compares scores the way it's documented;
- the runtime stays standard library.

The gate is green apart from a pre-existing timing race in a 2d test.

Must change first:
1. **M1**: a `migration` event per note as it is written, and an error that names what was written, with the test.
2. **M2**: standard input read as UTF-8, for `--file -` and `--stdin`, with a test that feeds bytes.
3. **M3**: `unresolved` kept through the read fallback, and the hint worded per command, with the test.
4. **L5**: the client-mode `--file` test and the others listed there.

L1–L4 and L6 can land with these fixes, or go to the Backlog with the owner's agreement. The owner's open items from
the live check stand apart from this audit: confirming the real-vault eval labels (G2: found 15 against a gate of 16
on the hub) and upgrading Git on the hub before git sync runs on the real vault (G1).
